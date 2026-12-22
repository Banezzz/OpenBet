//! `OptimisticBond` resolver integration tests: proposal/challenge lifecycle,
//! escalation arbitration via inline and 20-of-32 witness sets, bond claims,
//! dust-proof closure, prefunded-PDA immunity and all boundary rejections.

mod common;

use common::*;
use openbet_solana::{
    ed25519::{
        build_ed25519_instruction_for_signatures, format_arbitrate_vote_message,
        format_mutual_resolve_message,
    },
    error::OpenBetSolanaError,
    instruction::OpenBetInstruction,
    state::{
        OptimisticArbiterSpec, OptimisticStateAccount, OptimisticTallyAccount, ResolverSpec,
        BET_STATUS_LOCKED, BET_STATUS_OPEN, BET_STATUS_RESOLVED, OPTIMISTIC_STATUS_ARBITRATED,
        OPTIMISTIC_STATUS_CHALLENGED, OPTIMISTIC_STATUS_PROPOSED, OUTCOME_VOID, POOL_STATUS_OPEN,
        POOL_STATUS_RESOLVED,
    },
    token_utils::SPL_TOKEN_PROGRAM_ID,
};
use solana_program::{instruction::AccountMeta, program_error::ProgramError, pubkey::Pubkey};

const NOW: i64 = 1_000_000;
const BOND: u64 = 500;
const CHALLENGE_WINDOW: u64 = 3_600;
const SETTLEMENT_BUFFER: u64 = 3_600;

fn err_code(error: OpenBetSolanaError) -> ProgramError {
    ProgramError::Custom(error as u32)
}

fn core_resolver(
    arbiters: OptimisticArbiterSpec,
    threshold: u8,
    allow_early_propose: bool,
    forbid_staked_arbiter: bool,
) -> ResolverSpec {
    optimistic_config(
        BOND,
        CHALLENGE_WINDOW,
        SETTLEMENT_BUFFER,
        arbiters,
        threshold,
        allow_early_propose,
        forbid_staked_arbiter,
    )
}

fn core_bet_params(resolver: ResolverSpec) -> BetParams {
    BetParams {
        bet_seed: 1,
        designated_taker: Pubkey::default(),
        maker_stake: 300,
        taker_stake: 700,
        accept_deadline: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 100_000,
        terms_hash: [9u8; 32],
        resolver,
    }
}

struct LockedCore {
    env: Env,
    maker: TestKey,
    taker: TestKey,
    pdas: BetPdas,
    opt: OptimisticPdas,
}

fn setup_locked_core(resolver: ResolverSpec, optional: Option<AccountMeta>) -> LockedCore {
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let taker = TestKey::new(12);
    let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
    let taker_ata = env.fund_token_account(taker.pubkey(), 10_000);
    let pdas = bet_pdas(&maker.pubkey(), 1);
    let params = core_bet_params(resolver);
    env.svm
        .execute(
            &create_bet_ix(
                env.mint,
                maker.pubkey(),
                &pdas,
                maker_ata,
                &params,
                optional,
            ),
            &[&maker],
        )
        .expect("create bet");
    env.svm
        .execute(
            &accept_bet_ix(taker.pubkey(), &pdas, env.mint, taker_ata),
            &[&taker],
        )
        .expect("accept bet");
    let opt = optimistic_pdas(&pdas.bet);
    LockedCore {
        env,
        maker,
        taker,
        pdas,
        opt,
    }
}

struct PoolWorld {
    env: Env,
    pdas: PoolPdas,
    opt: OptimisticPdas,
}

fn setup_core_with_deadlines(
    resolver: ResolverSpec,
    expiry: i64,
    resolve_deadline: i64,
) -> LockedCore {
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let taker = TestKey::new(12);
    let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
    let taker_ata = env.fund_token_account(taker.pubkey(), 10_000);
    let pdas = bet_pdas(&maker.pubkey(), 1);
    let params = BetParams {
        expiry,
        resolve_deadline,
        ..core_bet_params(resolver)
    };
    env.svm
        .execute(
            &create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, &params, None),
            &[&maker],
        )
        .expect("create bet");
    env.svm
        .execute(
            &accept_bet_ix(taker.pubkey(), &pdas, env.mint, taker_ata),
            &[&taker],
        )
        .expect("accept bet");
    let opt = optimistic_pdas(&pdas.bet);
    LockedCore {
        env,
        maker,
        taker,
        pdas,
        opt,
    }
}

fn pool_params(resolver: ResolverSpec) -> PoolParams {
    PoolParams {
        pool_seed: 7,
        gate_signer: Pubkey::default(),
        betting_close_time: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 100_000,
        num_outcomes: 3,
        max_stake_per_user: 0,
        terms_hash: [3u8; 32],
        resolver,
    }
}

fn setup_optimistic_pool(resolver: ResolverSpec, optional: Option<AccountMeta>) -> PoolWorld {
    let mut env = Env::new();
    let creator = TestKey::new(41);
    let pdas = pool_pdas(&creator.pubkey(), 7);
    let params = pool_params(resolver);
    env.svm
        .execute(
            &create_pool_ix(env.mint, creator.pubkey(), &pdas, &params, optional),
            &[&creator],
        )
        .expect("create pool");
    let opt = optimistic_pdas(&pdas.pool);
    PoolWorld { env, pdas, opt }
}

fn place_pool_bet(
    env: &mut Env,
    pool: &PoolPdas,
    bettor: &TestKey,
    outcome_id: u8,
    amount: u64,
) -> (Pubkey, Pubkey) {
    let ata = env.fund_token_account(bettor.pubkey(), amount);
    let (position, _) = position_pda(&pool.pool, &bettor.pubkey());
    env.svm
        .execute(
            &place_bet_ix(
                bettor.pubkey(),
                pool,
                position,
                env.mint,
                ata,
                outcome_id,
                amount,
                None,
                0,
                None,
                vec![],
            ),
            &[bettor],
        )
        .expect("place pool bet");
    (ata, position)
}

fn market_created_slot(env: &Env, market: &Pubkey) -> u64 {
    let data = &env.svm.account(market).expect("market exists").data;
    u64::from_le_bytes(data[23..31].try_into().unwrap())
}

fn read_state(env: &Env, state: &Pubkey) -> OptimisticStateAccount {
    let data = &env
        .svm
        .account(state)
        .expect("optimistic state exists")
        .data;
    borsh::from_slice(data).expect("decode OptimisticStateAccount")
}

fn read_tally(env: &Env, tally: &Pubkey) -> OptimisticTallyAccount {
    let data = &env
        .svm
        .account(tally)
        .expect("optimistic tally exists")
        .data;
    borsh::from_slice(data).expect("decode OptimisticTallyAccount")
}

fn vote_message(
    env: &Env,
    market_kind: u8,
    market: &Pubkey,
    ruling_outcome: u8,
    refund_both_bonds: bool,
) -> String {
    format_arbitrate_vote_message(
        &openbet_solana::id(),
        market_kind,
        market,
        market_created_slot(env, market),
        ruling_outcome,
        refund_both_bonds,
    )
    .expect("format arbitrate vote message")
}

#[allow(clippy::too_many_arguments)]
fn try_propose(
    env: &mut Env,
    proposer: &TestKey,
    proposer_token_account: Pubkey,
    market: Pubkey,
    opt: &OptimisticPdas,
    market_kind: u8,
    outcome: u8,
) -> Result<usize, ProgramError> {
    env.svm.execute(
        &propose_optimistic_outcome_ix(
            proposer.pubkey(),
            market,
            opt,
            env.mint,
            proposer_token_account,
            market_kind,
            outcome,
        ),
        &[proposer],
    )
}

#[allow(clippy::too_many_arguments)]
fn try_challenge(
    env: &mut Env,
    challenger: &TestKey,
    challenger_token_account: Pubkey,
    market: Pubkey,
    opt: &OptimisticPdas,
    market_kind: u8,
) -> Result<usize, ProgramError> {
    env.svm.execute(
        &challenge_optimistic_outcome_ix(
            challenger.pubkey(),
            market,
            opt,
            env.mint,
            challenger_token_account,
            market_kind,
        ),
        &[challenger],
    )
}

#[allow(clippy::too_many_arguments)]
fn try_claim_bond(
    env: &mut Env,
    claimant: &TestKey,
    market: Pubkey,
    opt: &OptimisticPdas,
    market_kind: u8,
) -> (Pubkey, Result<usize, ProgramError>) {
    let recipient = env.fund_token_account(claimant.pubkey(), 0);
    let result = env.svm.execute(
        &claim_optimistic_bond_ix(
            claimant.pubkey(),
            market,
            opt,
            env.mint,
            recipient,
            market_kind,
        ),
        &[claimant],
    );
    (recipient, result)
}

#[allow(clippy::too_many_arguments)]
fn try_close_state(
    env: &mut Env,
    proposer: &TestKey,
    market: Pubkey,
    opt: &OptimisticPdas,
    market_kind: u8,
    dust_recipient: Pubkey,
    destination: Pubkey,
) -> Result<usize, ProgramError> {
    env.svm.execute(
        &close_optimistic_state_ix(
            proposer.pubkey(),
            market,
            opt,
            env.mint,
            dust_recipient,
            destination,
            market_kind,
        ),
        &[proposer],
    )
}

#[allow(clippy::too_many_arguments)]
fn try_close_tally(
    env: &mut Env,
    payer: &TestKey,
    market: Pubkey,
    state: Pubkey,
    tally: Pubkey,
    destination: Pubkey,
    market_kind: u8,
    ruling_outcome: u8,
    refund_both_bonds: bool,
) -> Result<usize, ProgramError> {
    env.svm.execute(
        &close_optimistic_tally_ix(
            payer.pubkey(),
            market,
            state,
            tally,
            destination,
            market_kind,
            ruling_outcome,
            refund_both_bonds,
        ),
        &[payer],
    )
}

#[allow(clippy::too_many_arguments)]
fn execute_ed25519_votes(
    env: &mut Env,
    payer: &TestKey,
    market: Pubkey,
    state: Pubkey,
    tally: Pubkey,
    market_kind: u8,
    ruling_outcome: u8,
    refund_both_bonds: bool,
    signers: &[&TestKey],
    remaining_before_sysvar: Vec<AccountMeta>,
    remaining_after_sysvar: Vec<AccountMeta>,
) -> Result<usize, ProgramError> {
    let message = vote_message(env, market_kind, &market, ruling_outcome, refund_both_bonds);
    let entries: Vec<(Pubkey, [u8; 64])> = signers
        .iter()
        .map(|signer| (signer.pubkey(), signer.sign(message.as_bytes())))
        .collect();
    let ed25519_ix = build_ed25519_instruction_for_signatures(&entries, message.as_bytes());
    let mut remaining = remaining_before_sysvar;
    remaining.push(instructions_sysvar_meta());
    remaining.extend(remaining_after_sysvar);
    let vote_ix = record_arbitrate_votes_ix(
        payer.pubkey(),
        market,
        state,
        tally,
        market_kind,
        ruling_outcome,
        refund_both_bonds,
        Some(0),
        remaining,
    );
    env.svm.execute_tx(&[ed25519_ix, vote_ix], &[payer])
}

// ---------------------------------------------------------------------------
// Unchallenged lifecycles & dust-proof closure
// ---------------------------------------------------------------------------

#[test]
fn core_unchallenged_lifecycle_and_close_rent_reclaim() {
    let arbiter = TestKey::new(31);
    let resolver = core_resolver(
        OptimisticArbiterSpec::Inline(vec![arbiter.pubkey()]),
        1,
        false,
        false,
    );
    let mut world = setup_locked_core(resolver, None);
    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);

    // Missing optimistic state proof -> OptimisticNotFinalized.
    assert_eq!(
        world.env.svm.execute(
            &resolve_bet_ix(world.pdas.bet, world.opt.state, 1),
            &[&proposer],
        ),
        Err(err_code(OpenBetSolanaError::OptimisticNotFinalized))
    );

    // Proposing before expiry is rejected when allow_early_propose == false.
    assert_eq!(
        try_propose(
            &mut world.env,
            &proposer,
            proposer_ata,
            world.pdas.bet,
            &world.opt,
            1,
            1,
        ),
        Err(err_code(OpenBetSolanaError::EarlyResolveNotAllowed))
    );

    // Propose at exactly expiry.
    world.env.svm.advance(5_000);
    try_propose(
        &mut world.env,
        &proposer,
        proposer_ata,
        world.pdas.bet,
        &world.opt,
        1,
        1,
    )
    .expect("propose at expiry");
    assert_eq!(world.env.svm.token_amount(&proposer_ata), 1_000 - BOND);
    assert_eq!(world.env.svm.token_amount(&world.opt.vault), BOND);
    assert_eq!(world.env.svm.owner(&world.opt.state), openbet_solana::id());
    assert_eq!(world.env.svm.owner(&world.opt.vault), SPL_TOKEN_PROGRAM_ID);
    let state = read_state(&world.env, &world.opt.state);
    assert_eq!(state.status, OPTIMISTIC_STATUS_PROPOSED);
    assert_eq!(state.proposed_outcome, 1);
    assert_eq!(state.challenger, Pubkey::default());
    assert_eq!(state.bond_amount, BOND);
    assert_eq!(state.proposed_at, NOW + 5_000);
    assert_eq!(state.challenge_deadline, NOW + 5_000 + 3_600);
    assert_eq!(state.reserved, 0);

    // Self-challenge is forbidden while the window is active.
    let self_challenge_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);
    assert_eq!(
        try_challenge(
            &mut world.env,
            &proposer,
            self_challenge_ata,
            world.pdas.bet,
            &world.opt,
            1,
        ),
        Err(err_code(OpenBetSolanaError::SelfChallengeForbidden))
    );

    // Second proposal is rejected with ProposalAlreadyExists.
    let proposer_ata2 = world.env.fund_token_account(proposer.pubkey(), 1_000);
    assert_eq!(
        try_propose(
            &mut world.env,
            &proposer,
            proposer_ata2,
            world.pdas.bet,
            &world.opt,
            1,
            2,
        ),
        Err(err_code(OpenBetSolanaError::ProposalAlreadyExists))
    );

    // Challenge window still active -> resolve and claim are blocked.
    assert_eq!(
        world.env.svm.execute(
            &resolve_bet_ix(world.pdas.bet, world.opt.state, 1),
            &[&proposer],
        ),
        Err(err_code(OpenBetSolanaError::ChallengeWindowActive))
    );
    let (_, claim_early) = try_claim_bond(&mut world.env, &proposer, world.pdas.bet, &world.opt, 1);
    assert_eq!(
        claim_early,
        Err(err_code(OpenBetSolanaError::ChallengeWindowActive))
    );

    // Just past challenge_deadline: challenge is rejected, close is blocked by status.
    world.env.svm.advance(3_601);
    let challenger = TestKey::new(22);
    let challenger_ata = world.env.fund_token_account(challenger.pubkey(), 1_000);
    assert_eq!(
        try_challenge(
            &mut world.env,
            &challenger,
            challenger_ata,
            world.pdas.bet,
            &world.opt,
            1,
        ),
        Err(err_code(OpenBetSolanaError::ChallengeWindowActive))
    );

    // Wrong outcome_or_flag is rejected.
    assert_eq!(
        world.env.svm.execute(
            &resolve_bet_ix(world.pdas.bet, world.opt.state, 2),
            &[&proposer],
        ),
        Err(err_code(OpenBetSolanaError::InvalidOutcome))
    );

    // Resolve with the proposed outcome.
    world
        .env
        .svm
        .execute(
            &resolve_bet_ix(world.pdas.bet, world.opt.state, 1),
            &[&proposer],
        )
        .expect("resolve unchallenged");
    let bet = world.env.svm.account(&world.pdas.bet).unwrap();
    assert_eq!(bet.data[11], BET_STATUS_RESOLVED);
    assert_eq!(bet.data[12], 1);

    // Close before claiming the bond is rejected.
    let dust_recipient = world.env.fund_token_account(proposer.pubkey(), 0);
    let destination = TestKey::new(90);
    world.env.svm.add_system_account(destination.pubkey(), 1);
    assert_eq!(
        try_close_state(
            &mut world.env,
            &proposer,
            world.pdas.bet,
            &world.opt,
            1,
            dust_recipient,
            destination.pubkey(),
        ),
        Err(err_code(OpenBetSolanaError::OptimisticBondsUnclaimed))
    );

    // Stranger cannot claim; proposer claims back their bond.
    let stranger = TestKey::new(23);
    let (_, stranger_claim) =
        try_claim_bond(&mut world.env, &stranger, world.pdas.bet, &world.opt, 1);
    assert_eq!(
        stranger_claim,
        Err(err_code(OpenBetSolanaError::UnauthorizedCaller))
    );
    let (recipient, claim) =
        try_claim_bond(&mut world.env, &proposer, world.pdas.bet, &world.opt, 1);
    claim.expect("proposer claims bond");
    assert_eq!(world.env.svm.token_amount(&recipient), BOND);
    assert_eq!(world.env.svm.token_amount(&world.opt.vault), 0);
    let (_, duplicate_claim) =
        try_claim_bond(&mut world.env, &proposer, world.pdas.bet, &world.opt, 1);
    assert_eq!(
        duplicate_claim,
        Err(err_code(OpenBetSolanaError::AlreadyClaimed))
    );

    // Non-proposer cannot close the optimistic state.
    let stranger_close = TestKey::new(24);
    assert_eq!(
        try_close_state(
            &mut world.env,
            &stranger_close,
            world.pdas.bet,
            &world.opt,
            1,
            dust_recipient,
            destination.pubkey(),
        ),
        Err(err_code(OpenBetSolanaError::UnauthorizedCaller))
    );

    // Close state + vault and reclaim both rents.
    let vault_lamports = world.env.svm.lamports(&world.opt.vault);
    let state_lamports = world.env.svm.lamports(&world.opt.state);
    let dest_before = world.env.svm.lamports(&destination.pubkey());
    try_close_state(
        &mut world.env,
        &proposer,
        world.pdas.bet,
        &world.opt,
        1,
        dust_recipient,
        destination.pubkey(),
    )
    .expect("close optimistic state");
    assert!(world.env.svm.account(&world.opt.vault).is_none());
    assert!(world.env.svm.account(&world.opt.state).is_none());
    assert_eq!(
        world.env.svm.lamports(&destination.pubkey()),
        dest_before + vault_lamports + state_lamports
    );
    assert_eq!(world.env.svm.token_amount(&dust_recipient), 0);
}

#[test]
fn pool_unchallenged_empty_winner_downgrade_and_close() {
    let arbiter = TestKey::new(31);
    let resolver = core_resolver(
        OptimisticArbiterSpec::Inline(vec![arbiter.pubkey()]),
        1,
        false,
        false,
    );
    let mut world = setup_optimistic_pool(resolver, None);
    let bettor1 = TestKey::new(51);
    let bettor2 = TestKey::new(52);
    let (_ata1, pos1) = place_pool_bet(&mut world.env, &world.pdas, &bettor1, 1, 100);
    let (_ata2, pos2) = place_pool_bet(&mut world.env, &world.pdas, &bettor2, 2, 200);

    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);

    // Before betting_close_time -> BettingNotClosed.
    assert_eq!(
        try_propose(
            &mut world.env,
            &proposer,
            proposer_ata,
            world.pdas.pool,
            &world.opt,
            2,
            3,
        ),
        Err(err_code(OpenBetSolanaError::BettingNotClosed))
    );

    // At betting_close_time with allow_early_propose == false -> EarlyResolveNotAllowed.
    world.env.svm.advance(1_000);
    assert_eq!(
        try_propose(
            &mut world.env,
            &proposer,
            proposer_ata,
            world.pdas.pool,
            &world.opt,
            2,
            3,
        ),
        Err(err_code(OpenBetSolanaError::EarlyResolveNotAllowed))
    );

    // Move to expiry; invalid outcome is rejected.
    world.env.svm.advance(4_000);
    assert_eq!(
        try_propose(
            &mut world.env,
            &proposer,
            proposer_ata,
            world.pdas.pool,
            &world.opt,
            2,
            4,
        ),
        Err(err_code(OpenBetSolanaError::InvalidOutcome))
    );
    // Propose empty winner outcome 3.
    try_propose(
        &mut world.env,
        &proposer,
        proposer_ata,
        world.pdas.pool,
        &world.opt,
        2,
        3,
    )
    .expect("propose empty winner");
    assert_eq!(world.env.svm.token_amount(&world.opt.vault), BOND);

    // Still in challenge window -> ResolvePool is rejected.
    assert_eq!(
        world.env.svm.execute(
            &resolve_pool_ix(world.pdas.pool, world.opt.state, 3),
            &[&proposer],
        ),
        Err(err_code(OpenBetSolanaError::ChallengeWindowActive))
    );

    // Past challenge_deadline: wrong outcome is rejected, correct outcome auto-downgrades.
    world.env.svm.advance(3_601);
    assert_eq!(
        world.env.svm.execute(
            &resolve_pool_ix(world.pdas.pool, world.opt.state, 2),
            &[&proposer],
        ),
        Err(err_code(OpenBetSolanaError::InvalidOutcome))
    );
    world
        .env
        .svm
        .execute(
            &resolve_pool_ix(world.pdas.pool, world.opt.state, 3),
            &[&proposer],
        )
        .expect("resolve pool empty winner");
    let pool = world.env.svm.account(&world.pdas.pool).unwrap();
    assert_eq!(pool.data[11], POOL_STATUS_RESOLVED);
    assert_eq!(pool.data[14], OUTCOME_VOID);

    // VOID bettors get refunds, proposer claims bond, state closes.
    let refund1 = world.env.fund_token_account(bettor1.pubkey(), 0);
    let refund2 = world.env.fund_token_account(bettor2.pubkey(), 0);
    world
        .env
        .svm
        .execute(
            &claim_pool_ix(bettor1.pubkey(), &world.pdas, pos1, world.env.mint, refund1),
            &[&bettor1],
        )
        .expect("bettor1 refund");
    world
        .env
        .svm
        .execute(
            &claim_pool_ix(bettor2.pubkey(), &world.pdas, pos2, world.env.mint, refund2),
            &[&bettor2],
        )
        .expect("bettor2 refund");
    assert_eq!(world.env.svm.token_amount(&refund1), 100);
    assert_eq!(world.env.svm.token_amount(&refund2), 200);

    let (recipient, claim) =
        try_claim_bond(&mut world.env, &proposer, world.pdas.pool, &world.opt, 2);
    claim.expect("proposer claims bond");
    assert_eq!(world.env.svm.token_amount(&recipient), BOND);

    let dust_recipient = world.env.fund_token_account(proposer.pubkey(), 0);
    let destination = TestKey::new(91);
    world.env.svm.add_system_account(destination.pubkey(), 1);
    try_close_state(
        &mut world.env,
        &proposer,
        world.pdas.pool,
        &world.opt,
        2,
        dust_recipient,
        destination.pubkey(),
    )
    .expect("close pool optimistic state");
    assert!(world.env.svm.account(&world.opt.vault).is_none());
    assert!(world.env.svm.account(&world.opt.state).is_none());
}

#[test]
fn unmatched_pool_proposal_rejected() {
    let arbiter = TestKey::new(31);
    let resolver = core_resolver(
        OptimisticArbiterSpec::Inline(vec![arbiter.pubkey()]),
        1,
        false,
        false,
    );
    let mut world = setup_optimistic_pool(resolver, None);
    let bettor = TestKey::new(51);
    place_pool_bet(&mut world.env, &world.pdas, &bettor, 1, 100);
    world.env.svm.advance(1_000);

    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);
    assert_eq!(
        try_propose(
            &mut world.env,
            &proposer,
            proposer_ata,
            world.pdas.pool,
            &world.opt,
            2,
            1,
        ),
        Err(err_code(OpenBetSolanaError::PoolNotUnmatched))
    );
}

#[test]
fn dust_donation_swept_on_close_optimistic_state() {
    let arbiter = TestKey::new(31);
    let resolver = core_resolver(
        OptimisticArbiterSpec::Inline(vec![arbiter.pubkey()]),
        1,
        false,
        false,
    );
    let mut world = setup_locked_core(resolver, None);
    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);
    world.env.svm.advance(5_000);
    try_propose(
        &mut world.env,
        &proposer,
        proposer_ata,
        world.pdas.bet,
        &world.opt,
        1,
        1,
    )
    .expect("propose");
    world.env.svm.advance(3_601);
    world
        .env
        .svm
        .execute(
            &resolve_bet_ix(world.pdas.bet, world.opt.state, 1),
            &[&proposer],
        )
        .expect("resolve");
    let (_, claim) = try_claim_bond(&mut world.env, &proposer, world.pdas.bet, &world.opt, 1);
    claim.expect("claim bond");
    assert_eq!(world.env.svm.token_amount(&world.opt.vault), 0);

    // Attacker donates 1 unit of SPL dust directly into the optimistic vault.
    let attacker = TestKey::new(77);
    let attacker_ata = world.env.fund_token_account(attacker.pubkey(), 10);
    world
        .env
        .svm
        .execute(
            &spl_transfer_ix(attacker_ata, world.opt.vault, attacker.pubkey(), 1),
            &[&attacker],
        )
        .expect("dust donation");
    assert_eq!(world.env.svm.token_amount(&world.opt.vault), 1);
    assert_eq!(world.env.svm.token_amount(&attacker_ata), 9);

    let dust_recipient = world.env.fund_token_account(proposer.pubkey(), 0);
    let destination = TestKey::new(92);
    world.env.svm.add_system_account(destination.pubkey(), 1);
    let vault_lamports = world.env.svm.lamports(&world.opt.vault);
    let state_lamports = world.env.svm.lamports(&world.opt.state);
    let dest_before = world.env.svm.lamports(&destination.pubkey());
    // Using the vault itself as the dust recipient is rejected.
    assert_eq!(
        try_close_state(
            &mut world.env,
            &proposer,
            world.pdas.bet,
            &world.opt,
            1,
            world.opt.vault,
            destination.pubkey(),
        ),
        Err(err_code(OpenBetSolanaError::InvalidTokenAccount))
    );
    try_close_state(
        &mut world.env,
        &proposer,
        world.pdas.bet,
        &world.opt,
        1,
        dust_recipient,
        destination.pubkey(),
    )
    .expect("close with dust donation");
    assert_eq!(world.env.svm.token_amount(&dust_recipient), 1);
    assert!(world.env.svm.account(&world.opt.vault).is_none());
    assert!(world.env.svm.account(&world.opt.state).is_none());
    assert_eq!(
        world.env.svm.lamports(&destination.pubkey()),
        dest_before + vault_lamports + state_lamports
    );
}

// ---------------------------------------------------------------------------
// Creation-time config & arbiter validation
// ---------------------------------------------------------------------------

fn try_create_core_with(
    resolver: ResolverSpec,
    optional: Option<AccountMeta>,
    expiry: i64,
    resolve_deadline: i64,
) -> Result<usize, ProgramError> {
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
    let pdas = bet_pdas(&maker.pubkey(), 1);
    let params = BetParams {
        bet_seed: 1,
        designated_taker: Pubkey::default(),
        maker_stake: 300,
        taker_stake: 700,
        accept_deadline: NOW + 1_000,
        expiry,
        resolve_deadline,
        terms_hash: [1u8; 32],
        resolver,
    };
    env.svm.execute(
        &create_bet_ix(
            env.mint,
            maker.pubkey(),
            &pdas,
            maker_ata,
            &params,
            optional,
        ),
        &[&maker],
    )
}

#[test]
fn creation_optimistic_config_bounds_rejected() {
    let arbiter = TestKey::new(30).pubkey();
    let inline = || OptimisticArbiterSpec::Inline(vec![arbiter]);

    let scalar_cases = [
        (0u64, 3_600u64, 3_600u64, NOW + 5_000, NOW + 100_000),
        (u64::MAX / 2 + 1, 3_600, 3_600, NOW + 5_000, NOW + 100_000),
        (BOND, 3599, 3_600, NOW + 5_000, NOW + 100_000),
        (BOND, 3_600, 3599, NOW + 5_000, NOW + 100_000),
        (BOND, u64::MAX, 3_600, NOW + 5_000, NOW + 100_000),
        (BOND, 3_600, u64::MAX, NOW + 5_000, NOW + 100_000),
        // expiry + challenge_window + settlement_buffer > resolve_deadline
        (BOND, 3_600, 3_600, NOW + 5_000, NOW + 12_199),
        // checked_add overflow inside expiry + challenge_window
        (BOND, 3_600, 3_600, i64::MAX - 1_000, i64::MAX),
    ];
    for (bond, cw, sb, expiry, resolve_deadline) in scalar_cases {
        let resolver = optimistic_config(bond, cw, sb, inline(), 1, false, false);
        assert_eq!(
            try_create_core_with(resolver, None, expiry, resolve_deadline),
            Err(err_code(OpenBetSolanaError::InvalidOptimisticConfig)),
            "case bond={bond} cw={cw} sb={sb} expiry={expiry} rd={resolve_deadline}"
        );
    }

    // Exact boundary `expiry + cw + sb == resolve_deadline` and max bond are valid.
    let max_bond = u64::MAX / 2;
    let valid_resolver = optimistic_config(max_bond, 3_600, 3_600, inline(), 1, false, false);
    try_create_core_with(valid_resolver, None, NOW + 5_000, NOW + 5_000 + 7_200)
        .expect("exact optimistic deadline boundary is valid");

    // Pool creation enforces the same optimistic config bounds.
    let mut env = Env::new();
    let creator = TestKey::new(41);
    let pdas = pool_pdas(&creator.pubkey(), 7);
    let bad_resolver = optimistic_config(BOND, 3_599, 3_600, inline(), 1, false, false);
    let params = PoolParams {
        pool_seed: 7,
        gate_signer: Pubkey::default(),
        betting_close_time: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 100_000,
        num_outcomes: 3,
        max_stake_per_user: 0,
        terms_hash: [3u8; 32],
        resolver: bad_resolver,
    };
    assert_eq!(
        env.svm.execute(
            &create_pool_ix(env.mint, creator.pubkey(), &pdas, &params, None),
            &[&creator],
        ),
        Err(err_code(OpenBetSolanaError::InvalidOptimisticConfig))
    );

    // Inline arbiter list validation.
    let unique: Vec<Pubkey> = (0..13u8)
        .map(|index| TestKey::new(200 + index).pubkey())
        .collect();
    let bad_lists: [(Vec<Pubkey>, OpenBetSolanaError); 4] = [
        (vec![], OpenBetSolanaError::InvalidWitnessList),
        (
            unique[..13].to_vec(),
            OpenBetSolanaError::InvalidWitnessList,
        ),
        (
            vec![unique[0], unique[0]],
            OpenBetSolanaError::InvalidWitnessList,
        ),
        (
            vec![Pubkey::default()],
            OpenBetSolanaError::InvalidWitnessList,
        ),
    ];
    for (arbiters, expected) in bad_lists {
        let resolver = core_resolver(OptimisticArbiterSpec::Inline(arbiters), 1, false, false);
        assert_eq!(
            try_create_core_with(resolver, None, NOW + 5_000, NOW + 100_000),
            Err(err_code(expected))
        );
    }
    // Threshold validation.
    let one = OptimisticArbiterSpec::Inline(vec![unique[0]]);
    assert_eq!(
        try_create_core_with(
            core_resolver(one.clone(), 0, false, false),
            None,
            NOW + 5_000,
            NOW + 100_000,
        ),
        Err(err_code(OpenBetSolanaError::InvalidThreshold))
    );
    assert_eq!(
        try_create_core_with(
            core_resolver(one, 2, false, false),
            None,
            NOW + 5_000,
            NOW + 100_000,
        ),
        Err(err_code(OpenBetSolanaError::InvalidThreshold))
    );
    // Max 12 inline arbiters is valid.
    try_create_core_with(
        core_resolver(
            OptimisticArbiterSpec::Inline(unique[..12].to_vec()),
            12,
            false,
            false,
        ),
        None,
        NOW + 5_000,
        NOW + 100_000,
    )
    .expect("12 inline arbiters valid");
}

#[test]
fn creation_optimistic_set_arbiter_validation() {
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
    let pdas = bet_pdas(&maker.pubkey(), 1);
    let creator = TestKey::new(41);
    let arbiters: Vec<TestKey> = (0..3).map(|i| TestKey::new(100 + i)).collect();
    let arbiter_keys: Vec<Pubkey> = arbiters.iter().map(|key| key.pubkey()).collect();
    let (set_pda, _) = witness_set_pda(&creator.pubkey(), 5);
    env.svm
        .execute(
            &init_witness_set_ix(creator.pubkey(), set_pda, 5, arbiter_keys[..2].to_vec()),
            &[&creator],
        )
        .expect("init witness set");

    let params_for = |resolver: ResolverSpec| BetParams {
        bet_seed: 1,
        designated_taker: Pubkey::default(),
        maker_stake: 300,
        taker_stake: 700,
        accept_deadline: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 100_000,
        terms_hash: [1u8; 32],
        resolver,
    };

    // Unfrozen set -> InvalidWitnessList.
    let unfrozen = core_resolver(
        OptimisticArbiterSpec::Set {
            witness_set: set_pda,
            witness_count: 2,
        },
        1,
        false,
        false,
    );
    assert_eq!(
        env.svm.execute(
            &create_bet_ix(
                env.mint,
                maker.pubkey(),
                &pdas,
                maker_ata,
                &params_for(unfrozen),
                Some(readonly(set_pda)),
            ),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::InvalidWitnessList))
    );

    env.svm
        .execute(
            &freeze_witness_set_ix(creator.pubkey(), set_pda),
            &[&creator],
        )
        .expect("freeze witness set");

    // Missing optional witness-set account.
    let valid_set = core_resolver(
        OptimisticArbiterSpec::Set {
            witness_set: set_pda,
            witness_count: 2,
        },
        2,
        false,
        false,
    );
    assert_eq!(
        env.svm.execute(
            &create_bet_ix(
                env.mint,
                maker.pubkey(),
                &pdas,
                maker_ata,
                &params_for(valid_set.clone()),
                None,
            ),
            &[&maker],
        ),
        Err(ProgramError::NotEnoughAccountKeys)
    );

    // Witness count mismatch, threshold 0 and threshold > count.
    let mismatched = core_resolver(
        OptimisticArbiterSpec::Set {
            witness_set: set_pda,
            witness_count: 3,
        },
        2,
        false,
        false,
    );
    assert_eq!(
        env.svm.execute(
            &create_bet_ix(
                env.mint,
                maker.pubkey(),
                &pdas,
                maker_ata,
                &params_for(mismatched),
                Some(readonly(set_pda)),
            ),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::InvalidWitnessList))
    );
    for threshold in [0u8, 3u8] {
        let bad_threshold = core_resolver(
            OptimisticArbiterSpec::Set {
                witness_set: set_pda,
                witness_count: 2,
            },
            threshold,
            false,
            false,
        );
        assert_eq!(
            env.svm.execute(
                &create_bet_ix(
                    env.mint,
                    maker.pubkey(),
                    &pdas,
                    maker_ata,
                    &params_for(bad_threshold),
                    Some(readonly(set_pda)),
                ),
                &[&maker],
            ),
            Err(err_code(OpenBetSolanaError::InvalidThreshold))
        );
    }

    // Valid frozen set create succeeds.
    env.svm
        .execute(
            &create_bet_ix(
                env.mint,
                maker.pubkey(),
                &pdas,
                maker_ata,
                &params_for(valid_set),
                Some(readonly(set_pda)),
            ),
            &[&maker],
        )
        .expect("valid optimistic set create");
}

// ---------------------------------------------------------------------------
// Proposal gates & proposal window boundary
// ---------------------------------------------------------------------------

#[test]
fn proposal_rejects_open_core_before_lock_and_pre_lock_timestamp() {
    let arbiter = TestKey::new(31);
    let resolver = core_resolver(
        OptimisticArbiterSpec::Inline(vec![arbiter.pubkey()]),
        1,
        true,
        false,
    );

    // Open (unaccepted) bet -> InvalidStatus.
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
    let pdas = bet_pdas(&maker.pubkey(), 1);
    let params = core_bet_params(resolver.clone());
    env.svm
        .execute(
            &create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, &params, None),
            &[&maker],
        )
        .expect("create bet");
    let opt = optimistic_pdas(&pdas.bet);
    let proposer = TestKey::new(21);
    let proposer_ata = env.fund_token_account(proposer.pubkey(), 1_000);
    assert_eq!(
        try_propose(&mut env, &proposer, proposer_ata, pdas.bet, &opt, 1, 1,),
        Err(err_code(OpenBetSolanaError::InvalidStatus))
    );
    let bet = env.svm.account(&pdas.bet).unwrap();
    assert_eq!(bet.data[11], BET_STATUS_OPEN);

    // Locked bet but clock moved before observation_start (`locked_at`).
    let mut world = setup_locked_core(resolver, None);
    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);
    world.env.svm.set_clock(101, NOW - 1);
    assert_eq!(
        try_propose(
            &mut world.env,
            &proposer,
            proposer_ata,
            world.pdas.bet,
            &world.opt,
            1,
            1,
        ),
        Err(err_code(OpenBetSolanaError::EarlyResolveNotAllowed))
    );
    assert_eq!(
        world.env.svm.account(&world.pdas.bet).unwrap().data[11],
        BET_STATUS_LOCKED
    );
}

#[test]
fn proposal_window_boundary_and_allow_early_propose() {
    let arbiter = TestKey::new(31).pubkey();
    let resolver = core_resolver(OptimisticArbiterSpec::Inline(vec![arbiter]), 1, true, false);
    let expiry = NOW + 5_000;
    let resolve_deadline = expiry + 7_200;

    // `clock + cw + sb > resolve_deadline` fails with ProposalWindowClosed.
    let mut over = setup_core_with_deadlines(resolver.clone(), expiry, resolve_deadline);
    let proposer = TestKey::new(21);
    let proposer_ata = over.env.fund_token_account(proposer.pubkey(), 1_000);
    over.env.svm.set_clock(101, expiry + 1);
    assert_eq!(
        try_propose(
            &mut over.env,
            &proposer,
            proposer_ata,
            over.pdas.bet,
            &over.opt,
            1,
            1,
        ),
        Err(err_code(OpenBetSolanaError::ProposalWindowClosed))
    );

    // Exact boundary (`clock + cw + sb == resolve_deadline`) is accepted, and
    // `allow_early_propose = true` permits proposing before expiry.
    let mut exact = setup_core_with_deadlines(resolver, expiry, resolve_deadline);
    let proposer = TestKey::new(21);
    let proposer_ata = exact.env.fund_token_account(proposer.pubkey(), 1_000);
    exact.env.svm.set_clock(101, expiry);
    try_propose(
        &mut exact.env,
        &proposer,
        proposer_ata,
        exact.pdas.bet,
        &exact.opt,
        1,
        1,
    )
    .expect("proposal at exact window boundary");
    assert_eq!(
        read_state(&exact.env, &exact.opt.state).challenge_deadline,
        expiry + 3_600
    );

    // Early proposal before expiry succeeds when allow_early_propose = true.
    let mut early = setup_core_with_deadlines(
        core_resolver(OptimisticArbiterSpec::Inline(vec![arbiter]), 1, true, false),
        expiry,
        NOW + 100_000,
    );
    let proposer = TestKey::new(21);
    let proposer_ata = early.env.fund_token_account(proposer.pubkey(), 1_000);
    early.env.svm.set_clock(101, NOW + 4_000);
    try_propose(
        &mut early.env,
        &proposer,
        proposer_ata,
        early.pdas.bet,
        &early.opt,
        1,
        1,
    )
    .expect("early proposal allowed");
}

// ---------------------------------------------------------------------------
// Challenged proposal -> 20-of-32 witness-set multi-tx arbitration
// ---------------------------------------------------------------------------

#[test]
fn challenged_20_of_32_multitx_arbitration_winner_takes_bond() {
    let mut env = Env::new();
    let creator = TestKey::new(41);
    let arbiters: Vec<TestKey> = (0..32).map(|i| TestKey::new(100 + i)).collect();
    let arbiter_keys: Vec<Pubkey> = arbiters.iter().map(|key| key.pubkey()).collect();
    let (set_pda, _) = witness_set_pda(&creator.pubkey(), 9);
    env.svm
        .execute(
            &init_witness_set_ix(creator.pubkey(), set_pda, 9, arbiter_keys[0..12].to_vec()),
            &[&creator],
        )
        .expect("init arbiter set");
    env.svm
        .execute(
            &append_witnesses_ix(creator.pubkey(), set_pda, arbiter_keys[12..24].to_vec()),
            &[&creator],
        )
        .expect("append 12");
    env.svm
        .execute(
            &append_witnesses_ix(creator.pubkey(), set_pda, arbiter_keys[24..32].to_vec()),
            &[&creator],
        )
        .expect("append 8");
    env.svm
        .execute(
            &freeze_witness_set_ix(creator.pubkey(), set_pda),
            &[&creator],
        )
        .expect("freeze arbiter set");

    let resolver = core_resolver(
        OptimisticArbiterSpec::Set {
            witness_set: set_pda,
            witness_count: 32,
        },
        20,
        true,
        false,
    );
    let maker = TestKey::new(11);
    let taker = TestKey::new(12);
    let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
    let taker_ata = env.fund_token_account(taker.pubkey(), 10_000);
    let pdas = bet_pdas(&maker.pubkey(), 1);
    let params = core_bet_params(resolver);
    env.svm
        .execute(
            &create_bet_ix(
                env.mint,
                maker.pubkey(),
                &pdas,
                maker_ata,
                &params,
                Some(readonly(set_pda)),
            ),
            &[&maker],
        )
        .expect("create bet with 32-arbiter set");
    env.svm
        .execute(
            &accept_bet_ix(taker.pubkey(), &pdas, env.mint, taker_ata),
            &[&taker],
        )
        .expect("accept");
    let opt = optimistic_pdas(&pdas.bet);

    // Propose early (allow_early_propose = true).
    env.svm.advance(100);
    let proposer = TestKey::new(21);
    let proposer_ata = env.fund_token_account(proposer.pubkey(), 1_000);
    try_propose(&mut env, &proposer, proposer_ata, pdas.bet, &opt, 1, 1).expect("propose");

    // Challenge within the window.
    let challenger = TestKey::new(22);
    let challenger_ata = env.fund_token_account(challenger.pubkey(), 1_000);
    try_challenge(&mut env, &challenger, challenger_ata, pdas.bet, &opt, 1).expect("challenge");
    assert_eq!(env.svm.token_amount(&opt.vault), BOND * 2);
    let state = read_state(&env, &opt.state);
    assert_eq!(state.status, OPTIMISTIC_STATUS_CHALLENGED);
    assert_eq!(state.challenger, challenger.pubkey());

    // Challenged but not arbitrated -> ResolveBet returns OptimisticNotFinalized.
    assert_eq!(
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, opt.state, 2), &[&proposer]),
        Err(err_code(OpenBetSolanaError::OptimisticNotFinalized))
    );

    let payer = TestKey::new(60);
    env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally = optimistic_tally_pda(&pdas.bet, 2, false).0;
    let dest = TestKey::new(71);

    // Record 20 votes in 5 batches of 4 (all must fit inside 1232 bytes).
    let mut max_packet = 0usize;
    for batch in 0..5 {
        let batch_signers: Vec<&TestKey> = arbiters[batch * 4..batch * 4 + 4].iter().collect();
        let packet_len = execute_ed25519_votes(
            &mut env,
            &payer,
            pdas.bet,
            opt.state,
            tally,
            1,
            2,
            false,
            &batch_signers,
            vec![readonly(set_pda)],
            vec![],
        )
        .unwrap_or_else(|error| panic!("batch {batch} failed: {error:?}"));
        assert!(packet_len <= MAX_TRANSACTION_PACKET_BYTES);
        max_packet = max_packet.max(packet_len);
        if batch < 4 {
            assert_eq!(
                env.svm.execute(
                    &arbitrate_optimistic_outcome_ix(pdas.bet, opt.state, tally, 1, 2, false),
                    &[&payer],
                ),
                Err(err_code(OpenBetSolanaError::InsufficientSignatures))
            );
        }
    }
    assert!(max_packet <= MAX_TRANSACTION_PACKET_BYTES);
    assert_eq!(
        read_tally(&env, &tally).seen_mask.count_ones(),
        20,
        "expected 20 distinct arbiter votes"
    );

    // Premature CloseOptimisticTally while state is still Challenged and market unresolved.
    env.svm.add_system_account(dest.pubkey(), 1);
    assert_eq!(
        try_close_tally(
            &mut env,
            &payer,
            pdas.bet,
            opt.state,
            tally,
            dest.pubkey(),
            1,
            2,
            false,
        ),
        Err(err_code(OpenBetSolanaError::InvalidStatus))
    );

    // Attacker cannot bind arbiters' `refund_both_bonds = false` signatures to `true`.
    let tally_refund = optimistic_tally_pda(&pdas.bet, 2, true).0;
    // Arbitrate with the wrong tally PDA (or uninitialized true tally) fails.
    assert_eq!(
        env.svm.execute(
            &arbitrate_optimistic_outcome_ix(pdas.bet, opt.state, tally, 1, 2, true),
            &[&payer],
        ),
        Err(err_code(OpenBetSolanaError::InvalidPda))
    );
    assert_eq!(
        env.svm.execute(
            &arbitrate_optimistic_outcome_ix(pdas.bet, opt.state, tally_refund, 1, 2, true),
            &[&payer],
        ),
        Err(err_code(OpenBetSolanaError::InvalidPda))
    );
    // Reusing an Ed25519 precompile signed for `refund_both_bonds = false`
    // while the instruction claims `true` fails signature-message binding.
    let false_message = vote_message(&env, 1, &pdas.bet, 2, false);
    let signer = arbiters[0].clone();
    let stale_ed = build_ed25519_instruction_for_signatures(
        &[(signer.pubkey(), signer.sign(false_message.as_bytes()))],
        false_message.as_bytes(),
    );
    let stale_vote = record_arbitrate_votes_ix(
        payer.pubkey(),
        pdas.bet,
        opt.state,
        tally_refund,
        1,
        2,
        true,
        Some(0),
        vec![readonly(set_pda), instructions_sysvar_meta()],
    );
    assert_eq!(
        env.svm.execute_tx(&[stale_ed, stale_vote], &[&payer]),
        Err(err_code(OpenBetSolanaError::InvalidSignature))
    );

    // Valid arbitration.
    env.svm
        .execute(
            &arbitrate_optimistic_outcome_ix(pdas.bet, opt.state, tally, 1, 2, false),
            &[&payer],
        )
        .expect("arbitrate");
    let state = read_state(&env, &opt.state);
    assert_eq!(state.status, OPTIMISTIC_STATUS_ARBITRATED);
    assert_eq!(state.final_outcome, 2);
    assert!(!state.refund_both_bonds);

    // Resolve requires matching outcome; wrong outcome is rejected.
    assert_eq!(
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, opt.state, 1), &[&proposer]),
        Err(err_code(OpenBetSolanaError::InvalidOutcome))
    );
    env.svm
        .execute(&resolve_bet_ix(pdas.bet, opt.state, 2), &[&proposer])
        .expect("resolve arbitrated outcome");
    assert_eq!(env.svm.account(&pdas.bet).unwrap().data[12], 2);

    // Challenger wins 2 * bond; proposer has nothing to claim.
    let (proposer_recipient, proposer_claim) =
        try_claim_bond(&mut env, &proposer, pdas.bet, &opt, 1);
    assert_eq!(
        proposer_claim,
        Err(err_code(OpenBetSolanaError::NothingToClaim))
    );
    assert_eq!(env.svm.token_amount(&proposer_recipient), 0);
    let (challenger_recipient, challenger_claim) =
        try_claim_bond(&mut env, &challenger, pdas.bet, &opt, 1);
    challenger_claim.expect("challenger claims 2x bond");
    assert_eq!(env.svm.token_amount(&challenger_recipient), BOND * 2);
    assert_eq!(env.svm.token_amount(&opt.vault), 0);
    let (_, duplicate) = try_claim_bond(&mut env, &challenger, pdas.bet, &opt, 1);
    assert_eq!(duplicate, Err(err_code(OpenBetSolanaError::AlreadyClaimed)));

    // Close state then tally.
    let dust = env.fund_token_account(proposer.pubkey(), 0);
    let dest2 = TestKey::new(72);
    env.svm.add_system_account(dest2.pubkey(), 1);
    try_close_state(&mut env, &proposer, pdas.bet, &opt, 1, dust, dest2.pubkey())
        .expect("close state");
    assert!(env.svm.account(&opt.state).is_none());

    // Non-payer cannot close the tally.
    let other = TestKey::new(61);
    env.svm.add_system_account(other.pubkey(), DEFAULT_LAMPORTS);
    assert_eq!(
        try_close_tally(
            &mut env,
            &other,
            pdas.bet,
            opt.state,
            tally,
            dest.pubkey(),
            1,
            2,
            false,
        ),
        Err(err_code(OpenBetSolanaError::UnauthorizedCaller))
    );
    // Payer closes the tally after state is already closed.
    let dest_before = env.svm.lamports(&dest.pubkey());
    let tally_rent = env.svm.lamports(&tally);
    try_close_tally(
        &mut env,
        &payer,
        pdas.bet,
        opt.state,
        tally,
        dest.pubkey(),
        1,
        2,
        false,
    )
    .expect("close tally");
    assert!(env.svm.account(&tally).is_none());
    assert_eq!(env.svm.lamports(&dest.pubkey()), dest_before + tally_rent);
}

#[test]
fn single_tx_challenged_settlement_with_ed25519_and_claim() {
    let arbiters: Vec<TestKey> = (0..3).map(|i| TestKey::new(100 + i)).collect();
    let arbiter_keys: Vec<Pubkey> = arbiters.iter().map(|key| key.pubkey()).collect();
    let resolver = core_resolver(OptimisticArbiterSpec::Inline(arbiter_keys), 2, true, false);
    let mut world = setup_locked_core(resolver, None);
    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);
    world.env.svm.advance(100);
    try_propose(
        &mut world.env,
        &proposer,
        proposer_ata,
        world.pdas.bet,
        &world.opt,
        1,
        1,
    )
    .expect("propose");
    let challenger = TestKey::new(22);
    let challenger_ata = world.env.fund_token_account(challenger.pubkey(), 1_000);
    try_challenge(
        &mut world.env,
        &challenger,
        challenger_ata,
        world.pdas.bet,
        &world.opt,
        1,
    )
    .expect("challenge");

    let payer = TestKey::new(60);
    world
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally = optimistic_tally_pda(&world.pdas.bet, 2, false).0;
    let challenger_recipient = world.env.fund_token_account(challenger.pubkey(), 0);
    let message = vote_message(&world.env, 1, &world.pdas.bet, 2, false);
    let entries: Vec<(Pubkey, [u8; 64])> = arbiters[..2]
        .iter()
        .map(|signer| (signer.pubkey(), signer.sign(message.as_bytes())))
        .collect();
    let ed_ix = build_ed25519_instruction_for_signatures(&entries, message.as_bytes());
    let vote_ix = record_arbitrate_votes_ix(
        payer.pubkey(),
        world.pdas.bet,
        world.opt.state,
        tally,
        1,
        2,
        false,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    let arbitrate_ix =
        arbitrate_optimistic_outcome_ix(world.pdas.bet, world.opt.state, tally, 1, 2, false);
    let resolve_ix = resolve_bet_ix(world.pdas.bet, world.opt.state, 2);
    let claim_ix = claim_optimistic_bond_ix(
        challenger.pubkey(),
        world.pdas.bet,
        &world.opt,
        world.env.mint,
        challenger_recipient,
        1,
    );
    let packet_len = world
        .env
        .svm
        .execute_tx(
            &[ed_ix, vote_ix, arbitrate_ix, resolve_ix, claim_ix],
            &[&payer, &challenger],
        )
        .expect("single-tx challenged settlement");
    assert!(packet_len <= MAX_TRANSACTION_PACKET_BYTES);
    assert_eq!(read_tally(&world.env, &tally).seen_mask.count_ones(), 2);
    let state = read_state(&world.env, &world.opt.state);
    assert_eq!(state.status, OPTIMISTIC_STATUS_ARBITRATED);
    assert!(state.challenger_claimed);
    assert_eq!(world.env.svm.account(&world.pdas.bet).unwrap().data[12], 2);
    assert_eq!(world.env.svm.token_amount(&challenger_recipient), BOND * 2);
    assert_eq!(world.env.svm.token_amount(&world.opt.vault), 0);
}

// ---------------------------------------------------------------------------
// Split refund & direct arbiter signers / duplicate rejection
// ---------------------------------------------------------------------------

#[test]
fn split_refund_both_bonds_and_claim_close_gating() {
    let arbiters: Vec<TestKey> = (0..3).map(|i| TestKey::new(100 + i)).collect();
    let arbiter_keys: Vec<Pubkey> = arbiters.iter().map(|key| key.pubkey()).collect();
    let resolver = core_resolver(OptimisticArbiterSpec::Inline(arbiter_keys), 2, true, false);
    let mut world = setup_locked_core(resolver, None);
    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);
    world.env.svm.advance(100);
    try_propose(
        &mut world.env,
        &proposer,
        proposer_ata,
        world.pdas.bet,
        &world.opt,
        1,
        1,
    )
    .expect("propose");
    let challenger = TestKey::new(22);
    let challenger_ata = world.env.fund_token_account(challenger.pubkey(), 1_000);
    try_challenge(
        &mut world.env,
        &challenger,
        challenger_ata,
        world.pdas.bet,
        &world.opt,
        1,
    )
    .expect("challenge");

    let payer = TestKey::new(60);
    world
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally = optimistic_tally_pda(&world.pdas.bet, 2, true).0;
    execute_ed25519_votes(
        &mut world.env,
        &payer,
        world.pdas.bet,
        world.opt.state,
        tally,
        1,
        2,
        true,
        &[&arbiters[0], &arbiters[1]],
        vec![],
        vec![],
    )
    .expect("record refund votes");
    world
        .env
        .svm
        .execute(
            &arbitrate_optimistic_outcome_ix(world.pdas.bet, world.opt.state, tally, 1, 2, true),
            &[&payer],
        )
        .expect("arbitrate split refund");
    let state = read_state(&world.env, &world.opt.state);
    assert!(state.refund_both_bonds);
    assert_eq!(state.final_outcome, 2);

    world
        .env
        .svm
        .execute(
            &resolve_bet_ix(world.pdas.bet, world.opt.state, 2),
            &[&payer],
        )
        .expect("resolve split refund");
    assert_eq!(world.env.svm.account(&world.pdas.bet).unwrap().data[12], 2);

    // Both sides are owed 1 * bond. Closing is blocked until both have claimed.
    let dust = world.env.fund_token_account(proposer.pubkey(), 0);
    let destination = TestKey::new(90);
    world.env.svm.add_system_account(destination.pubkey(), 1);
    let (proposer_recipient, proposer_claim) =
        try_claim_bond(&mut world.env, &proposer, world.pdas.bet, &world.opt, 1);
    proposer_claim.expect("proposer refund");
    assert_eq!(world.env.svm.token_amount(&proposer_recipient), BOND);
    assert_eq!(
        try_close_state(
            &mut world.env,
            &proposer,
            world.pdas.bet,
            &world.opt,
            1,
            dust,
            destination.pubkey(),
        ),
        Err(err_code(OpenBetSolanaError::OptimisticBondsUnclaimed))
    );
    let (challenger_recipient, challenger_claim) =
        try_claim_bond(&mut world.env, &challenger, world.pdas.bet, &world.opt, 1);
    challenger_claim.expect("challenger refund");
    assert_eq!(world.env.svm.token_amount(&challenger_recipient), BOND);
    assert_eq!(world.env.svm.token_amount(&world.opt.vault), 0);
    try_close_state(
        &mut world.env,
        &proposer,
        world.pdas.bet,
        &world.opt,
        1,
        dust,
        destination.pubkey(),
    )
    .expect("close after both claims");

    // Tally is also closeable once market is resolved.
    let tally_dest = TestKey::new(91);
    world.env.svm.add_system_account(tally_dest.pubkey(), 1);
    try_close_tally(
        &mut world.env,
        &payer,
        world.pdas.bet,
        world.opt.state,
        tally,
        tally_dest.pubkey(),
        1,
        2,
        true,
    )
    .expect("close split refund tally");
    assert!(world.env.svm.account(&tally).is_none());
}

#[test]
fn record_arbitrate_votes_direct_signers_dedup_and_non_arbiter() {
    let arbiters: Vec<TestKey> = (0..3).map(|i| TestKey::new(100 + i)).collect();
    let arbiter_keys: Vec<Pubkey> = arbiters.iter().map(|key| key.pubkey()).collect();
    let resolver = core_resolver(OptimisticArbiterSpec::Inline(arbiter_keys), 2, true, false);
    let mut world = setup_locked_core(resolver, None);
    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);
    world.env.svm.advance(100);
    try_propose(
        &mut world.env,
        &proposer,
        proposer_ata,
        world.pdas.bet,
        &world.opt,
        1,
        1,
    )
    .expect("propose");
    let challenger = TestKey::new(22);
    let challenger_ata = world.env.fund_token_account(challenger.pubkey(), 1_000);
    try_challenge(
        &mut world.env,
        &challenger,
        challenger_ata,
        world.pdas.bet,
        &world.opt,
        1,
    )
    .expect("challenge");

    let payer = TestKey::new(60);
    world
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally = optimistic_tally_pda(&world.pdas.bet, 2, false).0;

    // Non-arbiter signer is rejected.
    let stranger = TestKey::new(23);
    let stranger_vote = record_arbitrate_votes_ix(
        payer.pubkey(),
        world.pdas.bet,
        world.opt.state,
        tally,
        1,
        2,
        false,
        None,
        vec![signer(stranger.pubkey())],
    );
    assert_eq!(
        world.env.svm.execute(&stranger_vote, &[&payer, &stranger]),
        Err(err_code(OpenBetSolanaError::NotAWitness))
    );

    // Direct arbiter signer.
    let first_vote = record_arbitrate_votes_ix(
        payer.pubkey(),
        world.pdas.bet,
        world.opt.state,
        tally,
        1,
        2,
        false,
        None,
        vec![signer(arbiters[0].pubkey())],
    );
    world
        .env
        .svm
        .execute(&first_vote, &[&payer, &arbiters[0]])
        .expect("first direct vote");
    assert_eq!(read_tally(&world.env, &tally).seen_mask.count_ones(), 1);

    // Duplicate signer in the same call.
    let duplicate_in_call = record_arbitrate_votes_ix(
        payer.pubkey(),
        world.pdas.bet,
        world.opt.state,
        tally,
        1,
        2,
        false,
        None,
        vec![signer(arbiters[1].pubkey()), signer(arbiters[1].pubkey())],
    );
    assert_eq!(
        world
            .env
            .svm
            .execute(&duplicate_in_call, &[&payer, &arbiters[1]]),
        Err(err_code(OpenBetSolanaError::DuplicateSigner))
    );

    // Re-vote across calls is also DuplicateSigner.
    assert_eq!(
        world.env.svm.execute(&first_vote, &[&payer, &arbiters[0]]),
        Err(err_code(OpenBetSolanaError::DuplicateSigner))
    );

    // Second distinct signer reaches 2-of-3 threshold.
    let second_vote = record_arbitrate_votes_ix(
        payer.pubkey(),
        world.pdas.bet,
        world.opt.state,
        tally,
        1,
        2,
        false,
        None,
        vec![signer(arbiters[2].pubkey())],
    );
    world
        .env
        .svm
        .execute(&second_vote, &[&payer, &arbiters[2]])
        .expect("second direct vote");
    assert_eq!(read_tally(&world.env, &tally).seen_mask.count_ones(), 2);
    world
        .env
        .svm
        .execute(
            &arbitrate_optimistic_outcome_ix(world.pdas.bet, world.opt.state, tally, 1, 2, false),
            &[&payer],
        )
        .expect("arbitrate with direct votes");
    assert_eq!(
        read_state(&world.env, &world.opt.state).status,
        OPTIMISTIC_STATUS_ARBITRATED
    );

    // Once Arbitrated, the tally can be closed before the market itself resolves.
    let tally_dest = TestKey::new(91);
    world.env.svm.add_system_account(tally_dest.pubkey(), 1);
    try_close_tally(
        &mut world.env,
        &payer,
        world.pdas.bet,
        world.opt.state,
        tally,
        tally_dest.pubkey(),
        1,
        2,
        false,
    )
    .expect("close tally while state is arbitrated");
    assert!(world.env.svm.account(&tally).is_none());
}

// ---------------------------------------------------------------------------
// Disabled challenge -> timeout deadlock refunds both bonds
// ---------------------------------------------------------------------------

#[test]
fn challenged_timeout_refunds_both_bonds_and_closes_accounts() {
    let arbiters: Vec<TestKey> = (0..2).map(|i| TestKey::new(100 + i)).collect();
    let arbiter_keys: Vec<Pubkey> = arbiters.iter().map(|key| key.pubkey()).collect();
    let resolver = core_resolver(OptimisticArbiterSpec::Inline(arbiter_keys), 2, true, false);
    let mut world = setup_locked_core(resolver, None);
    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);
    world.env.svm.advance(100);
    try_propose(
        &mut world.env,
        &proposer,
        proposer_ata,
        world.pdas.bet,
        &world.opt,
        1,
        1,
    )
    .expect("propose");
    let challenger = TestKey::new(22);
    let challenger_ata = world.env.fund_token_account(challenger.pubkey(), 1_000);
    try_challenge(
        &mut world.env,
        &challenger,
        challenger_ata,
        world.pdas.bet,
        &world.opt,
        1,
    )
    .expect("challenge");

    // Before any arbitration, Challenged claim is not finalized.
    let (_, claim_early) = try_claim_bond(&mut world.env, &proposer, world.pdas.bet, &world.opt, 1);
    assert_eq!(
        claim_early,
        Err(err_code(OpenBetSolanaError::OptimisticNotFinalized))
    );

    // Record one partial vote before the deadline so a tally exists.
    let payer = TestKey::new(60);
    world
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally = optimistic_tally_pda(&world.pdas.bet, 2, false).0;
    let vote = record_arbitrate_votes_ix(
        payer.pubkey(),
        world.pdas.bet,
        world.opt.state,
        tally,
        1,
        2,
        false,
        None,
        vec![signer(arbiters[0].pubkey())],
    );
    world
        .env
        .svm
        .execute(&vote, &[&payer, &arbiters[0]])
        .expect("partial vote");

    // Past resolve_deadline: votes and arbitration are rejected, timeout void settles.
    world.env.svm.advance(100_000);
    let late_vote = record_arbitrate_votes_ix(
        payer.pubkey(),
        world.pdas.bet,
        world.opt.state,
        tally,
        1,
        2,
        false,
        None,
        vec![signer(arbiters[1].pubkey())],
    );
    assert_eq!(
        world.env.svm.execute(&late_vote, &[&payer, &arbiters[1]]),
        Err(err_code(OpenBetSolanaError::ResolveDeadlinePassed))
    );
    assert_eq!(
        world.env.svm.execute(
            &arbitrate_optimistic_outcome_ix(world.pdas.bet, world.opt.state, tally, 1, 2, false,),
            &[&payer],
        ),
        Err(err_code(OpenBetSolanaError::ResolveDeadlinePassed))
    );

    world
        .env
        .svm
        .execute(&trigger_timeout_void_bet_ix(world.pdas.bet), &[&payer])
        .expect("timeout void");
    assert_eq!(
        world.env.svm.account(&world.pdas.bet).unwrap().data[11],
        BET_STATUS_RESOLVED
    );
    assert_eq!(
        world.env.svm.account(&world.pdas.bet).unwrap().data[12],
        OUTCOME_VOID
    );

    // Closing before both bond refunds are claimed is rejected.
    let dust = world.env.fund_token_account(proposer.pubkey(), 0);
    let destination = TestKey::new(90);
    world.env.svm.add_system_account(destination.pubkey(), 1);
    assert_eq!(
        try_close_state(
            &mut world.env,
            &proposer,
            world.pdas.bet,
            &world.opt,
            1,
            dust,
            destination.pubkey(),
        ),
        Err(err_code(OpenBetSolanaError::OptimisticBondsUnclaimed))
    );

    // Both proposer and challenger claim 1 * bond.
    let (proposer_recipient, proposer_claim) =
        try_claim_bond(&mut world.env, &proposer, world.pdas.bet, &world.opt, 1);
    proposer_claim.expect("proposer deadlock refund");
    assert_eq!(world.env.svm.token_amount(&proposer_recipient), BOND);
    let (challenger_recipient, challenger_claim) =
        try_claim_bond(&mut world.env, &challenger, world.pdas.bet, &world.opt, 1);
    challenger_claim.expect("challenger deadlock refund");
    assert_eq!(world.env.svm.token_amount(&challenger_recipient), BOND);
    assert_eq!(world.env.svm.token_amount(&world.opt.vault), 0);

    try_close_state(
        &mut world.env,
        &proposer,
        world.pdas.bet,
        &world.opt,
        1,
        dust,
        destination.pubkey(),
    )
    .expect("close deadlocked state");
    assert!(world.env.svm.account(&world.opt.state).is_none());
    assert!(world.env.svm.account(&world.opt.vault).is_none());

    let tally_dest = TestKey::new(91);
    world.env.svm.add_system_account(tally_dest.pubkey(), 1);
    // The optimistic state account may be omitted when market/deadline gating suffices.
    let close_tally_without_state = ix(
        OpenBetInstruction::CloseOptimisticTally {
            market_kind: 1,
            ruling_outcome: 2,
            refund_both_bonds: false,
        },
        vec![
            signer(payer.pubkey()),
            readonly(world.pdas.bet),
            writable(tally),
            writable(tally_dest.pubkey()),
        ],
    );
    world
        .env
        .svm
        .execute(&close_tally_without_state, &[&payer])
        .expect("close deadlocked tally without state account");
    assert!(world.env.svm.account(&tally).is_none());
}

// ---------------------------------------------------------------------------
// Early mutual resolution blocks challenge and refunds bonds immediately
// ---------------------------------------------------------------------------

fn execute_mutual_resolve(
    env: &mut Env,
    bet: Pubkey,
    maker: &TestKey,
    taker: &TestKey,
    outcome: u8,
) -> Result<usize, ProgramError> {
    let slot = market_created_slot(env, &bet);
    let deadline = env.svm.unix_timestamp + 1_000;
    let message =
        format_mutual_resolve_message(&openbet_solana::id(), &bet, slot, outcome, deadline);
    let ed_ix = build_ed25519_instruction_for_signatures(
        &[
            (maker.pubkey(), maker.sign(message.as_bytes())),
            (taker.pubkey(), taker.sign(message.as_bytes())),
        ],
        message.as_bytes(),
    );
    env.svm.execute_tx(
        &[ed_ix, mutual_resolve_ix(bet, outcome, deadline, 0)],
        &[maker, taker],
    )
}

#[test]
fn early_mutual_resolve_while_proposed_blocks_challenge_and_refunds_bond() {
    let arbiter = TestKey::new(31);
    let resolver = core_resolver(
        OptimisticArbiterSpec::Inline(vec![arbiter.pubkey()]),
        1,
        false,
        false,
    );
    let mut world = setup_locked_core(resolver, None);
    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);
    world.env.svm.advance(5_000);
    try_propose(
        &mut world.env,
        &proposer,
        proposer_ata,
        world.pdas.bet,
        &world.opt,
        1,
        1,
    )
    .expect("propose");
    // Challenge window still open; maker+taker mutually resolve to outcome 2.
    execute_mutual_resolve(
        &mut world.env,
        world.pdas.bet,
        &world.maker,
        &world.taker,
        2,
    )
    .expect("mutual resolve while proposed");
    assert_eq!(world.env.svm.account(&world.pdas.bet).unwrap().data[12], 2);

    // Challenge is now blocked by market status.
    let challenger = TestKey::new(22);
    let challenger_ata = world.env.fund_token_account(challenger.pubkey(), 1_000);
    assert_eq!(
        try_challenge(
            &mut world.env,
            &challenger,
            challenger_ata,
            world.pdas.bet,
            &world.opt,
            1,
        ),
        Err(err_code(OpenBetSolanaError::InvalidStatus))
    );
    // Proposer refund is immediately claimable even before challenge_deadline.
    let (recipient, claim) =
        try_claim_bond(&mut world.env, &proposer, world.pdas.bet, &world.opt, 1);
    claim.expect("immediate proposed bond refund");
    assert_eq!(world.env.svm.token_amount(&recipient), BOND);

    // State can be closed even while the original challenge window would be open.
    let dust = world.env.fund_token_account(proposer.pubkey(), 0);
    let destination = TestKey::new(90);
    world.env.svm.add_system_account(destination.pubkey(), 1);
    try_close_state(
        &mut world.env,
        &proposer,
        world.pdas.bet,
        &world.opt,
        1,
        dust,
        destination.pubkey(),
    )
    .expect("close after early mutual resolve while proposed");
    assert!(world.env.svm.account(&world.opt.state).is_none());
}

#[test]
fn early_mutual_resolve_while_challenged_refunds_both_bonds() {
    let arbiter = TestKey::new(31);
    let resolver = core_resolver(
        OptimisticArbiterSpec::Inline(vec![arbiter.pubkey()]),
        1,
        false,
        false,
    );
    let mut world = setup_locked_core(resolver, None);
    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);
    world.env.svm.advance(5_000);
    try_propose(
        &mut world.env,
        &proposer,
        proposer_ata,
        world.pdas.bet,
        &world.opt,
        1,
        1,
    )
    .expect("propose");
    let challenger = TestKey::new(22);
    let challenger_ata = world.env.fund_token_account(challenger.pubkey(), 1_000);
    try_challenge(
        &mut world.env,
        &challenger,
        challenger_ata,
        world.pdas.bet,
        &world.opt,
        1,
    )
    .expect("challenge");
    assert_eq!(world.env.svm.token_amount(&world.opt.vault), BOND * 2);

    // Mutual resolve while Challenged, well before resolve_deadline.
    execute_mutual_resolve(
        &mut world.env,
        world.pdas.bet,
        &world.maker,
        &world.taker,
        2,
    )
    .expect("mutual resolve while challenged");

    // A late challenge is also blocked by market status.
    let late_challenger = TestKey::new(25);
    let late_challenger_ata = world
        .env
        .fund_token_account(late_challenger.pubkey(), 1_000);
    assert_eq!(
        try_challenge(
            &mut world.env,
            &late_challenger,
            late_challenger_ata,
            world.pdas.bet,
            &world.opt,
            1,
        ),
        Err(err_code(OpenBetSolanaError::InvalidStatus))
    );

    // Arbitration is blocked once the market is already resolved.
    let payer = TestKey::new(60);
    world
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally = optimistic_tally_pda(&world.pdas.bet, 2, false).0;
    let vote = record_arbitrate_votes_ix(
        payer.pubkey(),
        world.pdas.bet,
        world.opt.state,
        tally,
        1,
        2,
        false,
        None,
        vec![signer(arbiter.pubkey())],
    );
    assert_eq!(
        world.env.svm.execute(&vote, &[&payer, &arbiter]),
        Err(err_code(OpenBetSolanaError::InvalidStatus))
    );

    // Both sides get immediate bond refunds.
    let (proposer_recipient, proposer_claim) =
        try_claim_bond(&mut world.env, &proposer, world.pdas.bet, &world.opt, 1);
    proposer_claim.expect("proposer refund");
    assert_eq!(world.env.svm.token_amount(&proposer_recipient), BOND);
    let dust = world.env.fund_token_account(proposer.pubkey(), 0);
    let destination = TestKey::new(90);
    world.env.svm.add_system_account(destination.pubkey(), 1);
    assert_eq!(
        try_close_state(
            &mut world.env,
            &proposer,
            world.pdas.bet,
            &world.opt,
            1,
            dust,
            destination.pubkey(),
        ),
        Err(err_code(OpenBetSolanaError::OptimisticBondsUnclaimed))
    );
    let (challenger_recipient, challenger_claim) =
        try_claim_bond(&mut world.env, &challenger, world.pdas.bet, &world.opt, 1);
    challenger_claim.expect("challenger refund");
    assert_eq!(world.env.svm.token_amount(&challenger_recipient), BOND);
    assert_eq!(world.env.svm.token_amount(&world.opt.vault), 0);
    try_close_state(
        &mut world.env,
        &proposer,
        world.pdas.bet,
        &world.opt,
        1,
        dust,
        destination.pubkey(),
    )
    .expect("close after early mutual resolve while challenged");
    assert!(world.env.svm.account(&world.opt.state).is_none());
}

// ---------------------------------------------------------------------------
// forbid_staked_arbiter anti-DoS
// ---------------------------------------------------------------------------

#[test]
fn forbid_staked_arbiter_core_and_pool_antidos() {
    // --- Core: maker is an arbiter, blocked; two honest arbiters still rule ---
    let maker = TestKey::new(11);
    let arbiters: Vec<TestKey> = (0..3).map(|i| TestKey::new(100 + i)).collect();
    let resolver = core_resolver(
        OptimisticArbiterSpec::Inline(vec![
            maker.pubkey(),
            arbiters[0].pubkey(),
            arbiters[1].pubkey(),
        ]),
        2,
        true,
        true,
    );
    let mut world = setup_locked_core(resolver, None);
    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);
    world.env.svm.advance(100);
    try_propose(
        &mut world.env,
        &proposer,
        proposer_ata,
        world.pdas.bet,
        &world.opt,
        1,
        1,
    )
    .expect("propose");
    let challenger = TestKey::new(22);
    let challenger_ata = world.env.fund_token_account(challenger.pubkey(), 1_000);
    try_challenge(
        &mut world.env,
        &challenger,
        challenger_ata,
        world.pdas.bet,
        &world.opt,
        1,
    )
    .expect("challenge");

    let payer = TestKey::new(60);
    world
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally = optimistic_tally_pda(&world.pdas.bet, 2, false).0;

    // Staked maker's own vote is rejected.
    let staked_vote = record_arbitrate_votes_ix(
        payer.pubkey(),
        world.pdas.bet,
        world.opt.state,
        tally,
        1,
        2,
        false,
        None,
        vec![signer(world.maker.pubkey())],
    );
    assert_eq!(
        world.env.svm.execute(&staked_vote, &[&payer, &world.maker]),
        Err(err_code(OpenBetSolanaError::StakedWitnessForbidden))
    );

    // The two honest arbiters reach 2-of-3 quorum despite the staked arbiter.
    let honest_vote = record_arbitrate_votes_ix(
        payer.pubkey(),
        world.pdas.bet,
        world.opt.state,
        tally,
        1,
        2,
        false,
        None,
        vec![signer(arbiters[0].pubkey()), signer(arbiters[1].pubkey())],
    );
    world
        .env
        .svm
        .execute(&honest_vote, &[&payer, &arbiters[0], &arbiters[1]])
        .expect("honest arbiters vote");
    world
        .env
        .svm
        .execute(
            &arbitrate_optimistic_outcome_ix(world.pdas.bet, world.opt.state, tally, 1, 2, false),
            &[&payer],
        )
        .expect("honest arbiters arbitrate");

    // --- Pool: staked arbiter bettor blocked, honest arbiters provide empty position proofs ---
    let stake_arbiters: Vec<TestKey> = (0..3).map(|i| TestKey::new(120 + i)).collect();
    let pool_resolver = core_resolver(
        OptimisticArbiterSpec::Inline(vec![
            stake_arbiters[0].pubkey(),
            stake_arbiters[1].pubkey(),
            stake_arbiters[2].pubkey(),
        ]),
        2,
        true,
        true,
    );
    let mut pool_world = setup_optimistic_pool(pool_resolver, None);
    // staked arbiter #0 bets on outcome 1; honest bettor #1 bets on outcome 2.
    place_pool_bet(
        &mut pool_world.env,
        &pool_world.pdas,
        &stake_arbiters[0],
        1,
        50,
    );
    let honest_bettor = TestKey::new(55);
    place_pool_bet(
        &mut pool_world.env,
        &pool_world.pdas,
        &honest_bettor,
        2,
        100,
    );

    let proposer = TestKey::new(23);
    let proposer_ata = pool_world.env.fund_token_account(proposer.pubkey(), 1_000);
    pool_world.env.svm.advance(1_100);
    try_propose(
        &mut pool_world.env,
        &proposer,
        proposer_ata,
        pool_world.pdas.pool,
        &pool_world.opt,
        2,
        1,
    )
    .expect("propose pool");
    let challenger = TestKey::new(24);
    let challenger_ata = pool_world
        .env
        .fund_token_account(challenger.pubkey(), 1_000);
    try_challenge(
        &mut pool_world.env,
        &challenger,
        challenger_ata,
        pool_world.pdas.pool,
        &pool_world.opt,
        2,
    )
    .expect("challenge pool");

    let payer = TestKey::new(62);
    pool_world
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally = optimistic_tally_pda(&pool_world.pdas.pool, 2, false).0;
    let (staked_position, _) = position_pda(&pool_world.pdas.pool, &stake_arbiters[0].pubkey());
    let (honest0_pos, _) = position_pda(&pool_world.pdas.pool, &stake_arbiters[1].pubkey());
    let (honest1_pos, _) = position_pda(&pool_world.pdas.pool, &stake_arbiters[2].pubkey());

    // Staked arbiter direct vote with position proof -> StakedWitnessForbidden.
    let staked_vote = record_arbitrate_votes_ix(
        payer.pubkey(),
        pool_world.pdas.pool,
        pool_world.opt.state,
        tally,
        2,
        2,
        false,
        None,
        vec![
            signer(stake_arbiters[0].pubkey()),
            readonly(staked_position),
        ],
    );
    assert_eq!(
        pool_world
            .env
            .svm
            .execute(&staked_vote, &[&payer, &stake_arbiters[0]]),
        Err(err_code(OpenBetSolanaError::StakedWitnessForbidden))
    );
    // Staked arbiter Ed25519 vote with position proof -> StakedWitnessForbidden.
    assert_eq!(
        execute_ed25519_votes(
            &mut pool_world.env,
            &payer,
            pool_world.pdas.pool,
            pool_world.opt.state,
            tally,
            2,
            2,
            false,
            &[&stake_arbiters[0]],
            vec![],
            vec![readonly(staked_position)],
        ),
        Err(err_code(OpenBetSolanaError::StakedWitnessForbidden))
    );
    // Missing position proof is also rejected for staked arbiter.
    let no_proof_vote = record_arbitrate_votes_ix(
        payer.pubkey(),
        pool_world.pdas.pool,
        pool_world.opt.state,
        tally,
        2,
        2,
        false,
        None,
        vec![signer(stake_arbiters[0].pubkey())],
    );
    assert_eq!(
        pool_world
            .env
            .svm
            .execute(&no_proof_vote, &[&payer, &stake_arbiters[0]]),
        Err(err_code(OpenBetSolanaError::StakedWitnessForbidden))
    );

    // Honest arbiters #1/#2 supply their empty position PDAs and reach quorum.
    let honest_vote = record_arbitrate_votes_ix(
        payer.pubkey(),
        pool_world.pdas.pool,
        pool_world.opt.state,
        tally,
        2,
        2,
        false,
        None,
        vec![
            signer(stake_arbiters[1].pubkey()),
            signer(stake_arbiters[2].pubkey()),
            readonly(honest0_pos),
            readonly(honest1_pos),
        ],
    );
    pool_world
        .env
        .svm
        .execute(
            &honest_vote,
            &[&payer, &stake_arbiters[1], &stake_arbiters[2]],
        )
        .expect("honest pool arbiters vote");
    pool_world
        .env
        .svm
        .execute(
            &arbitrate_optimistic_outcome_ix(
                pool_world.pdas.pool,
                pool_world.opt.state,
                tally,
                2,
                2,
                false,
            ),
            &[&payer],
        )
        .expect("honest pool arbiters arbitrate");
    let state = read_state(&pool_world.env, &pool_world.opt.state);
    assert_eq!(state.status, OPTIMISTIC_STATUS_ARBITRATED);
    assert_eq!(state.final_outcome, 2);
    assert_eq!(
        pool_world
            .env
            .svm
            .account(&pool_world.pdas.pool)
            .unwrap()
            .data[11],
        POOL_STATUS_OPEN
    );
}

// ---------------------------------------------------------------------------
// Pre-funded PDA 1-lamport DoS immunity
// ---------------------------------------------------------------------------

#[test]
fn prefunded_optimistic_pdas_do_not_block_creation() {
    let arbiter = TestKey::new(31);
    let resolver = core_resolver(
        OptimisticArbiterSpec::Inline(vec![arbiter.pubkey()]),
        1,
        true,
        false,
    );
    let mut world = setup_locked_core(resolver, None);
    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);

    // Attacker pre-funds state and vault PDAs with 1 lamport each.
    world.env.svm.add_system_account(world.opt.state, 1);
    world.env.svm.add_system_account(world.opt.vault, 1);
    world.env.svm.advance(100);
    try_propose(
        &mut world.env,
        &proposer,
        proposer_ata,
        world.pdas.bet,
        &world.opt,
        1,
        1,
    )
    .expect("propose with prefunded state/vault PDAs");
    assert_eq!(world.env.svm.owner(&world.opt.state), openbet_solana::id());
    assert_eq!(world.env.svm.owner(&world.opt.vault), SPL_TOKEN_PROGRAM_ID);
    assert_eq!(
        &world.env.svm.account(&world.opt.state).unwrap().data[0..8],
        b"OBOPTIv1"
    );
    assert_eq!(world.env.svm.token_amount(&world.opt.vault), BOND);

    let challenger = TestKey::new(22);
    let challenger_ata = world.env.fund_token_account(challenger.pubkey(), 1_000);
    try_challenge(
        &mut world.env,
        &challenger,
        challenger_ata,
        world.pdas.bet,
        &world.opt,
        1,
    )
    .expect("challenge");

    // Attacker pre-funds the optimistic tally PDA with 1 lamport.
    let payer = TestKey::new(60);
    world
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally = optimistic_tally_pda(&world.pdas.bet, 2, false).0;
    world.env.svm.add_system_account(tally, 1);
    let vote = record_arbitrate_votes_ix(
        payer.pubkey(),
        world.pdas.bet,
        world.opt.state,
        tally,
        1,
        2,
        false,
        None,
        vec![signer(arbiter.pubkey())],
    );
    world
        .env
        .svm
        .execute(&vote, &[&payer, &arbiter])
        .expect("vote with prefunded optimistic tally");
    assert_eq!(world.env.svm.owner(&tally), openbet_solana::id());
    assert_eq!(
        &world.env.svm.account(&tally).unwrap().data[0..8],
        b"OBOTALv1"
    );
    assert_eq!(read_tally(&world.env, &tally).seen_mask.count_ones(), 1);
}
