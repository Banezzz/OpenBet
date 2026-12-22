//! Core 1v1 and Pool end-to-end, security and DoS-immunity tests.

mod common;

use common::*;
use openbet_solana::{
    error::OpenBetSolanaError,
    pda::{derive_pool_pda, derive_tally_pda},
    state::{ResolverSpec, MAX_POOL_OUTCOMES},
    token_utils::SPL_TOKEN_PROGRAM_ID,
};
use solana_program::{
    instruction::{AccountMeta, Instruction},
    program_error::ProgramError,
    pubkey::Pubkey,
    system_program,
};

const NOW: i64 = 1_000_000;
const SPL_TOKEN_2022_PROGRAM_ID: Pubkey =
    solana_program::pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

fn err_code(error: OpenBetSolanaError) -> ProgramError {
    ProgramError::Custom(error as u32)
}

/// Default resolver: 1-of-1 inline witness (`witness`).
fn single_witness_resolver(witness: Pubkey, allow_early: bool) -> ResolverSpec {
    inline_config(vec![witness], 1, allow_early, false)
}

fn default_bet_params(resolver: ResolverSpec) -> BetParams {
    BetParams {
        bet_seed: 1,
        designated_taker: Pubkey::default(),
        maker_stake: 300,
        taker_stake: 700,
        accept_deadline: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 10_000,
        terms_hash: [9u8; 32],
        resolver,
    }
}

struct BetWorld {
    env: Env,
    maker: TestKey,
    maker_ata: Pubkey,
    pdas: BetPdas,
}

fn setup_bet(params: &BetParams, maker_funds: u64, optional: Option<AccountMeta>) -> BetWorld {
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let maker_ata = env.fund_token_account(maker.pubkey(), maker_funds);
    let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
    let result = env.svm.execute(
        &create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, params, optional),
        &[&maker],
    );
    assert!(result.is_ok(), "create_bet failed: {result:?}");
    BetWorld {
        env,
        maker,
        maker_ata,
        pdas,
    }
}

fn accept(world: &mut BetWorld, taker: &TestKey, taker_ata: Pubkey) -> Result<usize, ProgramError> {
    let ix = accept_bet_ix(taker.pubkey(), &world.pdas, world.env.mint, taker_ata);
    world.env.svm.execute(&ix, &[taker])
}

// ---------------------------------------------------------------------------
// Core 1v1 tests
// ---------------------------------------------------------------------------

#[test]
fn core_full_lifecycle_designated_taker_asymmetric_stakes() {
    let witness = TestKey::new(21);
    let taker = TestKey::new(12);
    let params = BetParams {
        designated_taker: taker.pubkey(),
        ..default_bet_params(single_witness_resolver(witness.pubkey(), false))
    };
    let mut world = setup_bet(&params, 1_000, None);

    // Maker stake locked in the vault.
    assert_eq!(world.env.svm.token_amount(&world.pdas.vault), 300);
    assert_eq!(world.env.svm.owner(&world.pdas.bet), openbet_solana::id());
    let bet = world.env.svm.account(&world.pdas.bet).unwrap();
    assert_eq!(&bet.data[0..8], b"OBBET1v1");
    assert_eq!(bet.data[11], 1); // status == Open
                                 // taker field is populated with the designated taker at creation
    let taker_field = Pubkey::new_from_array(bet.data[71..103].try_into().unwrap());
    assert_eq!(taker_field, taker.pubkey());

    // Non-designated taker cannot accept.
    let stranger = TestKey::new(13);
    let stranger_ata = world.env.fund_token_account(stranger.pubkey(), 10_000);
    assert_eq!(
        accept(&mut world, &stranger, stranger_ata),
        Err(err_code(OpenBetSolanaError::UnauthorizedCaller))
    );

    // Maker cannot accept their own bet.
    let maker_accept_ata = world.env.fund_token_account(world.maker.pubkey(), 10_000);
    let maker_key = world.maker.clone();
    assert_eq!(
        accept(&mut world, &maker_key, maker_accept_ata),
        Err(err_code(OpenBetSolanaError::SelfBetForbidden))
    );

    // Designated taker accepts.
    let taker_ata = world.env.fund_token_account(taker.pubkey(), 1_000);
    accept(&mut world, &taker, taker_ata).expect("accept");
    assert_eq!(world.env.svm.token_amount(&world.pdas.vault), 1_000);
    {
        let bet = world.env.svm.account(&world.pdas.bet).unwrap();
        assert_eq!(bet.data[11], 2); // Locked
        assert_eq!(
            i64::from_le_bytes(bet.data[191..199].try_into().unwrap()),
            NOW
        ); // locked_at
    }

    // Early resolution is rejected when allow_early_resolve == false.
    let tally = tally_pda(&world.pdas.bet, 1).0;
    let payer = TestKey::new(30);
    world
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let vote_ix = record_witness_votes_ix(
        payer.pubkey(),
        world.pdas.bet,
        tally,
        1,
        1,
        None,
        vec![signer(witness.pubkey())],
    );
    assert_eq!(
        world.env.svm.execute(&vote_ix, &[&payer, &witness]),
        Err(err_code(OpenBetSolanaError::EarlyResolveNotAllowed))
    );

    // After expiry the witness votes and anyone resolves.
    world.env.svm.advance(6_000);
    world
        .env
        .svm
        .execute(&vote_ix, &[&payer, &witness])
        .expect("vote");
    let resolve_ix = resolve_bet_ix(world.pdas.bet, tally, 1);
    world
        .env
        .svm
        .execute(&resolve_ix, &[&payer])
        .expect("resolve");

    // Unauthorized claim is rejected.
    let stranger_recipient = world.env.fund_token_account(stranger.pubkey(), 0);
    assert_eq!(
        world.env.svm.execute(
            &claim_bet_ix(
                stranger.pubkey(),
                &world.pdas,
                world.env.mint,
                stranger_recipient
            ),
            &[&stranger]
        ),
        Err(err_code(OpenBetSolanaError::UnauthorizedCaller))
    );

    // Maker claims the full pot to an alternate recipient token account.
    let alt_recipient = world.env.fund_token_account(TestKey::new(99).pubkey(), 0);
    world
        .env
        .svm
        .execute(
            &claim_bet_ix(
                world.maker.pubkey(),
                &world.pdas,
                world.env.mint,
                alt_recipient,
            ),
            &[&world.maker],
        )
        .expect("maker claim");
    assert_eq!(world.env.svm.token_amount(&alt_recipient), 1_000);
    assert_eq!(world.env.svm.token_amount(&world.pdas.vault), 0);

    // Double claim is rejected.
    assert_eq!(
        world.env.svm.execute(
            &claim_bet_ix(
                world.maker.pubkey(),
                &world.pdas,
                world.env.mint,
                alt_recipient
            ),
            &[&world.maker],
        ),
        Err(err_code(OpenBetSolanaError::AlreadyClaimed))
    );

    // Loser has nothing to claim.
    let taker_recipient = world.env.fund_token_account(taker.pubkey(), 0);
    assert_eq!(
        world.env.svm.execute(
            &claim_bet_ix(taker.pubkey(), &world.pdas, world.env.mint, taker_recipient),
            &[&taker],
        ),
        Err(err_code(OpenBetSolanaError::NothingToClaim))
    );
}

#[test]
fn core_validation_errors() {
    let witness = TestKey::new(21);
    let maker = TestKey::new(11);
    let mut env = Env::new();
    let maker_ata = env.fund_token_account(maker.pubkey(), 100_000);
    let resolver = single_witness_resolver(witness.pubkey(), false);

    fn mk(
        env: &mut Env,
        maker: &TestKey,
        maker_ata: Pubkey,
        params: &BetParams,
    ) -> Result<usize, ProgramError> {
        let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
        let instruction = create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, params, None);
        env.svm.execute(&instruction, &[maker])
    }

    // Zero stakes.
    let mut params = default_bet_params(resolver.clone());
    params.maker_stake = 0;
    assert_eq!(
        mk(&mut env, &maker, maker_ata, &params),
        Err(err_code(OpenBetSolanaError::ZeroAmount))
    );
    let mut params = default_bet_params(resolver.clone());
    params.taker_stake = 0;
    assert_eq!(
        mk(&mut env, &maker, maker_ata, &params),
        Err(err_code(OpenBetSolanaError::ZeroAmount))
    );

    // u64 maker_stake + taker_stake overflow.
    let mut params = default_bet_params(resolver.clone());
    params.maker_stake = u64::MAX;
    params.taker_stake = 1;
    assert_eq!(
        mk(&mut env, &maker, maker_ata, &params),
        Err(err_code(OpenBetSolanaError::AmountOverflow))
    );

    // Self-bet as designated taker.
    let mut params = default_bet_params(resolver.clone());
    params.designated_taker = maker.pubkey();
    assert_eq!(
        mk(&mut env, &maker, maker_ata, &params),
        Err(err_code(OpenBetSolanaError::SelfBetForbidden))
    );

    // Deadline ordering: now < accept < expiry < resolve.
    for (accept_deadline, expiry, resolve_deadline) in [
        (NOW, NOW + 5_000, NOW + 10_000),
        (NOW - 1, NOW + 5_000, NOW + 10_000),
        (NOW + 6_000, NOW + 5_000, NOW + 10_000),
        (NOW + 1_000, NOW + 5_000, NOW + 5_000),
        (NOW + 1_000, NOW + 5_000, NOW + 4_000),
    ] {
        let mut params = default_bet_params(resolver.clone());
        params.accept_deadline = accept_deadline;
        params.expiry = expiry;
        params.resolve_deadline = resolve_deadline;
        assert_eq!(
            mk(&mut env, &maker, maker_ata, &params),
            Err(err_code(OpenBetSolanaError::InvalidDeadlines))
        );
    }

    // Open link creation + wrong signer.
    let params = default_bet_params(resolver.clone());
    let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
    let ix_ok = create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, &params, None);
    // A rogue signer cannot substitute for the maker (the harness rejects missing signer metas).
    let rogue = TestKey::new(55);
    assert_eq!(
        env.svm.execute(&ix_ok, &[&rogue]),
        Err(ProgramError::MissingRequiredSignature)
    );
    // Maker builds the bet for real.
    env.svm.execute(&ix_ok, &[&maker]).expect("create open bet");
    // Maker cannot accept own open bet.
    let maker_accept_ata = env.fund_token_account(maker.pubkey(), 10_000);
    assert_eq!(
        env.svm.execute(
            &accept_bet_ix(maker.pubkey(), &pdas, env.mint, maker_accept_ata),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::SelfBetForbidden))
    );
    // After accept_deadline, another taker cannot accept.
    env.svm.advance(2_000);
    let taker = TestKey::new(14);
    let taker_ata = env.fund_token_account(taker.pubkey(), 10_000);
    assert_eq!(
        env.svm.execute(
            &accept_bet_ix(taker.pubkey(), &pdas, env.mint, taker_ata),
            &[&taker],
        ),
        Err(err_code(OpenBetSolanaError::AcceptDeadlinePassed))
    );
}

#[test]
fn open_link_accept_and_cancel_refund_to_alternate_account() {
    let witness = TestKey::new(21);
    let params = default_bet_params(single_witness_resolver(witness.pubkey(), false));
    let mut world = setup_bet(&params, 1_000, None);

    // Not yet accepted: claim/cancel paths behave as documented.
    let alt_recipient = world.env.fund_token_account(TestKey::new(77).pubkey(), 0);
    // Non-maker cannot cancel.
    let rogue = TestKey::new(78);
    assert_eq!(
        world.env.svm.execute(
            &cancel_bet_ix(rogue.pubkey(), &world.pdas, world.env.mint, alt_recipient),
            &[&rogue],
        ),
        Err(err_code(OpenBetSolanaError::UnauthorizedCaller))
    );
    // Cancel after accept_deadline is still allowed while Open, refunds to alternate recipient.
    world.env.svm.advance(2_000);
    world
        .env
        .svm
        .execute(
            &cancel_bet_ix(
                world.maker.pubkey(),
                &world.pdas,
                world.env.mint,
                alt_recipient,
            ),
            &[&world.maker],
        )
        .expect("cancel");
    assert_eq!(world.env.svm.token_amount(&alt_recipient), 300);
    assert_eq!(world.env.svm.token_amount(&world.pdas.vault), 0);
    assert_eq!(world.env.svm.token_amount(&world.maker_ata), 700);
    {
        let bet = world.env.svm.account(&world.pdas.bet).unwrap();
        assert_eq!(bet.data[11], 3); // Cancelled
    }
    // Cannot cancel twice or accept a cancelled bet.
    assert_eq!(
        world.env.svm.execute(
            &cancel_bet_ix(
                world.maker.pubkey(),
                &world.pdas,
                world.env.mint,
                alt_recipient
            ),
            &[&world.maker],
        ),
        Err(err_code(OpenBetSolanaError::InvalidStatus))
    );
    let taker = TestKey::new(15);
    let taker_ata = world.env.fund_token_account(taker.pubkey(), 1_000);
    assert_eq!(
        accept(&mut world, &taker, taker_ata),
        Err(err_code(OpenBetSolanaError::InvalidStatus))
    );

    // Open-link accept by any non-maker taker.
    let params = BetParams {
        bet_seed: 2,
        ..default_bet_params(single_witness_resolver(witness.pubkey(), false))
    };
    let mut world2 = setup_bet(&params, 1_000, None);
    let taker_ata2 = world2.env.fund_token_account(taker.pubkey(), 1_000);
    accept(&mut world2, &taker, taker_ata2).expect("open-link accept");
    let bet = world2.env.svm.account(&world2.pdas.bet).unwrap();
    assert_eq!(bet.data[11], 2); // Locked
    let taker_field = Pubkey::new_from_array(bet.data[71..103].try_into().unwrap());
    assert_eq!(taker_field, taker.pubkey());
}

#[test]
fn mutual_resolve_offchain_ed25519_post_resolve_deadline() {
    let witness = TestKey::new(21);
    let taker = TestKey::new(12);
    let params = default_bet_params(single_witness_resolver(witness.pubkey(), false));
    let mut world = setup_bet(&params, 1_000, None);
    let taker_ata = world.env.fund_token_account(taker.pubkey(), 1_000);
    accept(&mut world, &taker, taker_ata).expect("accept");

    // Creator creates records the slot at creation; clock currently slot 100.
    let bet = world.env.svm.account(&world.pdas.bet).unwrap().data.clone();
    let created_slot = u64::from_le_bytes(bet[23..31].try_into().unwrap());

    // Advance far beyond resolve_deadline: mutual resolution stays available while Locked.
    world.env.svm.advance(50_000);
    let deadline = NOW + 100_000;

    // Wrong outcome message is rejected (both signatures are over a different outcome).
    let wrong_msg = openbet_solana::ed25519::format_mutual_resolve_message(
        &openbet_solana::id(),
        &world.pdas.bet,
        created_slot,
        1,
        deadline,
    );
    let wrong_ix = openbet_solana::ed25519::build_ed25519_instruction_for_signatures(
        &[
            (world.maker.pubkey(), world.maker.sign(wrong_msg.as_bytes())),
            (taker.pubkey(), taker.sign(wrong_msg.as_bytes())),
        ],
        wrong_msg.as_bytes(),
    );
    assert_eq!(
        world.env.svm.execute_tx(
            &[wrong_ix, mutual_resolve_ix(world.pdas.bet, 2, deadline, 0)],
            &[&world.maker, &taker],
        ),
        Err(err_code(OpenBetSolanaError::InvalidSignature))
    );

    // Only maker signed -> invalid.
    let msg = openbet_solana::ed25519::format_mutual_resolve_message(
        &openbet_solana::id(),
        &world.pdas.bet,
        created_slot,
        2,
        deadline,
    );
    let one_sig = openbet_solana::ed25519::build_ed25519_instruction_for_signatures(
        &[(world.maker.pubkey(), world.maker.sign(msg.as_bytes()))],
        msg.as_bytes(),
    );
    assert_eq!(
        world.env.svm.execute_tx(
            &[one_sig, mutual_resolve_ix(world.pdas.bet, 2, deadline, 0)],
            &[&world.maker],
        ),
        Err(err_code(OpenBetSolanaError::InvalidSignature))
    );

    // Expired deadline.
    let expired_deadline = world.env.svm.unix_timestamp - 1;
    let expired_msg = openbet_solana::ed25519::format_mutual_resolve_message(
        &openbet_solana::id(),
        &world.pdas.bet,
        created_slot,
        2,
        expired_deadline,
    );
    let expired_ix = openbet_solana::ed25519::build_ed25519_instruction_for_signatures(
        &[
            (
                world.maker.pubkey(),
                world.maker.sign(expired_msg.as_bytes()),
            ),
            (taker.pubkey(), taker.sign(expired_msg.as_bytes())),
        ],
        expired_msg.as_bytes(),
    );
    assert_eq!(
        world.env.svm.execute_tx(
            &[
                expired_ix,
                mutual_resolve_ix(world.pdas.bet, 2, expired_deadline, 0)
            ],
            &[&world.maker, &taker],
        ),
        Err(err_code(OpenBetSolanaError::SignatureExpired))
    );

    // Valid dual-signed mutual resolution (outcome 2 = taker wins), after resolve_deadline.
    let valid_ix = openbet_solana::ed25519::build_ed25519_instruction_for_signatures(
        &[
            (world.maker.pubkey(), world.maker.sign(msg.as_bytes())),
            (taker.pubkey(), taker.sign(msg.as_bytes())),
        ],
        msg.as_bytes(),
    );
    world
        .env
        .svm
        .execute_tx(
            &[valid_ix, mutual_resolve_ix(world.pdas.bet, 2, deadline, 0)],
            &[&world.maker, &taker],
        )
        .expect("mutual resolve");
    {
        let bet = world.env.svm.account(&world.pdas.bet).unwrap();
        assert_eq!(bet.data[11], 4); // Resolved
        assert_eq!(bet.data[12], 2); // TakerWins
    }
    // Maker has nothing to claim, taker claims the full pot.
    let maker_recipient = world.env.fund_token_account(world.maker.pubkey(), 0);
    assert_eq!(
        world.env.svm.execute(
            &claim_bet_ix(
                world.maker.pubkey(),
                &world.pdas,
                world.env.mint,
                maker_recipient
            ),
            &[&world.maker],
        ),
        Err(err_code(OpenBetSolanaError::NothingToClaim))
    );
    let taker_recipient = world.env.fund_token_account(taker.pubkey(), 0);
    world
        .env
        .svm
        .execute(
            &claim_bet_ix(taker.pubkey(), &world.pdas, world.env.mint, taker_recipient),
            &[&taker],
        )
        .expect("taker claim");
    assert_eq!(world.env.svm.token_amount(&taker_recipient), 1_000);
}

#[test]
fn approve_mutual_resolve_sequential_and_post_deadline() {
    let witness = TestKey::new(21);
    let taker = TestKey::new(12);
    let params = default_bet_params(single_witness_resolver(witness.pubkey(), false));
    let mut world = setup_bet(&params, 1_000, None);
    let taker_ata = world.env.fund_token_account(taker.pubkey(), 1_000);
    accept(&mut world, &taker, taker_ata).expect("accept");

    let rogue = TestKey::new(66);
    assert_eq!(
        world.env.svm.execute(
            &approve_mutual_resolve_ix(rogue.pubkey(), world.pdas.bet, 1, NOW + 100_000),
            &[&rogue],
        ),
        Err(err_code(OpenBetSolanaError::UnauthorizedCaller))
    );
    // Expired approval deadline rejected.
    assert_eq!(
        world.env.svm.execute(
            &approve_mutual_resolve_ix(world.maker.pubkey(), world.pdas.bet, 1, NOW - 1),
            &[&world.maker],
        ),
        Err(err_code(OpenBetSolanaError::SignatureExpired))
    );
    // Invalid outcome rejected.
    assert_eq!(
        world.env.svm.execute(
            &approve_mutual_resolve_ix(world.maker.pubkey(), world.pdas.bet, 3, NOW + 100_000),
            &[&world.maker],
        ),
        Err(err_code(OpenBetSolanaError::InvalidOutcome))
    );

    // Advance beyond resolve_deadline while still Locked: sequential approvals still work.
    world.env.svm.advance(50_000);
    let deadline = NOW + 100_000;

    // Conflicting approvals do not resolve the bet.
    world
        .env
        .svm
        .execute(
            &approve_mutual_resolve_ix(world.maker.pubkey(), world.pdas.bet, 1, deadline),
            &[&world.maker],
        )
        .expect("maker approve 1");
    world
        .env
        .svm
        .execute(
            &approve_mutual_resolve_ix(taker.pubkey(), world.pdas.bet, 2, deadline),
            &[&taker],
        )
        .expect("taker approve 2");
    assert_eq!(
        world.env.svm.account(&world.pdas.bet).unwrap().data[11],
        2 // still Locked
    );
    // Maker switches to outcome 2: now both approvals agree -> immediate resolution.
    world
        .env
        .svm
        .execute(
            &approve_mutual_resolve_ix(world.maker.pubkey(), world.pdas.bet, 2, deadline),
            &[&world.maker],
        )
        .expect("maker approve 2");
    {
        let bet = world.env.svm.account(&world.pdas.bet).unwrap();
        assert_eq!(bet.data[11], 4); // Resolved
        assert_eq!(bet.data[12], 2); // TakerWins
    }
    // Post-resolution approvals are rejected.
    assert_eq!(
        world.env.svm.execute(
            &approve_mutual_resolve_ix(taker.pubkey(), world.pdas.bet, 2, deadline),
            &[&taker],
        ),
        Err(err_code(OpenBetSolanaError::InvalidStatus))
    );
    // Taker claims.
    let taker_recipient = world.env.fund_token_account(taker.pubkey(), 0);
    world
        .env
        .svm
        .execute(
            &claim_bet_ix(taker.pubkey(), &world.pdas, world.env.mint, taker_recipient),
            &[&taker],
        )
        .expect("taker claim");
    assert_eq!(world.env.svm.token_amount(&taker_recipient), 1_000);
}

#[test]
fn trigger_timeout_void_bet_refunds_both_sides() {
    let witness = TestKey::new(21);
    let taker = TestKey::new(12);
    let params = default_bet_params(single_witness_resolver(witness.pubkey(), false));
    let mut world = setup_bet(&params, 1_000, None);
    let taker_ata = world.env.fund_token_account(taker.pubkey(), 1_000);
    accept(&mut world, &taker, taker_ata).expect("accept");

    // Before resolve_deadline the timeout is rejected.
    assert_eq!(
        world.env.svm.execute(
            &trigger_timeout_void_bet_ix(world.pdas.bet),
            &[&world.maker]
        ),
        Err(err_code(OpenBetSolanaError::ResolveDeadlineNotReached))
    );
    world.env.svm.unix_timestamp = NOW + 10_001;
    world
        .env
        .svm
        .execute(
            &trigger_timeout_void_bet_ix(world.pdas.bet),
            &[&world.maker],
        )
        .expect("timeout void");
    {
        let bet = world.env.svm.account(&world.pdas.bet).unwrap();
        assert_eq!(bet.data[11], 4); // Resolved
        assert_eq!(bet.data[12], 0); // Void
    }
    let maker_recipient = world.env.fund_token_account(world.maker.pubkey(), 0);
    let taker_recipient = world.env.fund_token_account(taker.pubkey(), 0);
    world
        .env
        .svm
        .execute(
            &claim_bet_ix(
                world.maker.pubkey(),
                &world.pdas,
                world.env.mint,
                maker_recipient,
            ),
            &[&world.maker],
        )
        .expect("maker refund");
    world
        .env
        .svm
        .execute(
            &claim_bet_ix(taker.pubkey(), &world.pdas, world.env.mint, taker_recipient),
            &[&taker],
        )
        .expect("taker refund");
    assert_eq!(world.env.svm.token_amount(&maker_recipient), 300);
    assert_eq!(world.env.svm.token_amount(&taker_recipient), 700);
    assert_eq!(world.env.svm.token_amount(&world.pdas.vault), 0);
}

// ---------------------------------------------------------------------------
// Pool tests
// ---------------------------------------------------------------------------

fn default_pool_params(resolver: ResolverSpec) -> PoolParams {
    PoolParams {
        pool_seed: 7,
        gate_signer: Pubkey::default(),
        betting_close_time: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 10_000,
        num_outcomes: 3,
        max_stake_per_user: 0,
        terms_hash: [3u8; 32],
        resolver,
    }
}

fn setup_pool(params: &PoolParams, optional: Option<AccountMeta>) -> (Env, TestKey, PoolPdas) {
    let mut env = Env::new();
    let creator = TestKey::new(41);
    let pdas = pool_pdas(&creator.pubkey(), params.pool_seed);
    env.svm
        .execute(
            &create_pool_ix(env.mint, creator.pubkey(), &pdas, params, optional),
            &[&creator],
        )
        .expect("create pool");
    (env, creator, pdas)
}

struct Bettor {
    key: TestKey,
    ata: Pubkey,
    position: Pubkey,
}

fn add_bettor(env: &mut Env, pool: &Pubkey, seed: u8, funds: u64) -> Bettor {
    let key = TestKey::new(seed);
    let ata = env.fund_token_account(key.pubkey(), funds);
    let (position, _) = position_pda(pool, &key.pubkey());
    Bettor { key, ata, position }
}

#[allow(clippy::too_many_arguments)]
fn place(
    env: &mut Env,
    pool: &PoolPdas,
    mint: Pubkey,
    bettor: &Bettor,
    outcome_id: u8,
    amount: u64,
    expected_before: Option<u64>,
    gate_deadline: i64,
    ed25519_ix_index: Option<u8>,
    extra: Vec<AccountMeta>,
    signers: &[&TestKey],
) -> Result<usize, ProgramError> {
    let ix = place_bet_ix(
        bettor.key.pubkey(),
        pool,
        bettor.position,
        mint,
        bettor.ata,
        outcome_id,
        amount,
        expected_before,
        gate_deadline,
        ed25519_ix_index,
        extra,
    );
    env.svm.execute(&ix, signers)
}

#[test]
fn pool_multi_outcome_split_bets_cas_max_stake_and_claims() {
    let witness = TestKey::new(21);
    let params = PoolParams {
        num_outcomes: 3,
        resolver: single_witness_resolver(witness.pubkey(), false),
        ..default_pool_params(single_witness_resolver(witness.pubkey(), false))
    };
    let (mut env, _creator, pdas) = setup_pool(&params, None);
    let mint = env.mint;

    let b1 = add_bettor(&mut env, &pdas.pool, 51, 10_000);
    let b2 = add_bettor(&mut env, &pdas.pool, 52, 10_000);
    let b3 = add_bettor(&mut env, &pdas.pool, 53, 10_000);

    // Invalid input validation.
    assert_eq!(
        place(
            &mut env,
            &pdas,
            mint,
            &b1,
            0,
            100,
            None,
            0,
            None,
            vec![],
            &[&b1.key]
        ),
        Err(err_code(OpenBetSolanaError::InvalidOutcome))
    );
    assert_eq!(
        place(
            &mut env,
            &pdas,
            mint,
            &b1,
            4,
            100,
            None,
            0,
            None,
            vec![],
            &[&b1.key]
        ),
        Err(err_code(OpenBetSolanaError::InvalidOutcome))
    );
    assert_eq!(
        place(
            &mut env,
            &pdas,
            mint,
            &b1,
            1,
            0,
            None,
            0,
            None,
            vec![],
            &[&b1.key]
        ),
        Err(err_code(OpenBetSolanaError::ZeroAmount))
    );

    // Incremental + split-outcome betting.
    place(
        &mut env,
        &pdas,
        mint,
        &b1,
        1,
        100,
        Some(0),
        0,
        None,
        vec![],
        &[&b1.key],
    )
    .expect("b1 o1");
    place(
        &mut env,
        &pdas,
        mint,
        &b1,
        2,
        50,
        Some(100),
        0,
        None,
        vec![],
        &[&b1.key],
    )
    .expect("b1 o2");
    place(
        &mut env,
        &pdas,
        mint,
        &b2,
        2,
        150,
        Some(0),
        0,
        None,
        vec![],
        &[&b2.key],
    )
    .expect("b2 o2");
    place(
        &mut env,
        &pdas,
        mint,
        &b3,
        1,
        10,
        Some(0),
        0,
        None,
        vec![],
        &[&b3.key],
    )
    .expect("b3 o1");

    // CAS guard: stale expectation rejected, current expectation accepted.
    assert_eq!(
        place(
            &mut env,
            &pdas,
            mint,
            &b1,
            1,
            10,
            Some(149),
            0,
            None,
            vec![],
            &[&b1.key]
        ),
        Err(err_code(OpenBetSolanaError::CasStakeMismatch))
    );
    place(
        &mut env,
        &pdas,
        mint,
        &b1,
        1,
        10,
        Some(150),
        0,
        None,
        vec![],
        &[&b1.key],
    )
    .expect("b1 cas");

    // Position and pool accounting.
    {
        let pos = env.svm.account(&b1.position).unwrap();
        assert_eq!(&pos.data[0..8], b"OBPOS1v1");
        assert_eq!(
            u64::from_le_bytes(pos.data[74..82].try_into().unwrap()),
            160
        ); // total_stake
        let pool = env.svm.account(&pdas.pool).unwrap();
        assert_eq!(
            u64::from_le_bytes(pool.data[199..207].try_into().unwrap()),
            320
        ); // total_pool
    }
    assert_eq!(env.svm.token_amount(&b1.ata), 10_000 - 160);
    assert_eq!(env.svm.token_amount(&pdas.vault), 320);

    // Betting closes after betting_close_time.
    env.svm.advance(1_000);
    assert_eq!(
        place(
            &mut env,
            &pdas,
            mint,
            &b1,
            3,
            10,
            None,
            0,
            None,
            vec![],
            &[&b1.key]
        ),
        Err(err_code(OpenBetSolanaError::BettingClosed))
    );
    // Pool is not unmatched: voidUnmatchedPool rejected.
    assert_eq!(
        env.svm
            .execute(&void_unmatched_pool_ix(pdas.pool), &[&b1.key]),
        Err(err_code(OpenBetSolanaError::PoolNotUnmatched))
    );

    // Early resolve rejected (allow_early_resolve == false, clock < expiry).
    let payer = TestKey::new(60);
    env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally2 = tally_pda(&pdas.pool, 2).0;
    let vote_ix = record_witness_votes_ix(
        payer.pubkey(),
        pdas.pool,
        tally2,
        2,
        2,
        None,
        vec![signer(witness.pubkey())],
    );
    assert_eq!(
        env.svm.execute(&vote_ix, &[&payer, &witness]),
        Err(err_code(OpenBetSolanaError::EarlyResolveNotAllowed))
    );

    // After expiry: vote outcome 2 and resolve.
    env.svm.advance(5_000);
    env.svm
        .execute(&vote_ix, &[&payer, &witness])
        .expect("vote");
    env.svm
        .execute(&resolve_pool_ix(pdas.pool, tally2, 2), &[&payer])
        .expect("resolve pool");
    {
        let pool = env.svm.account(&pdas.pool).unwrap();
        assert_eq!(pool.data[11], 2); // Resolved status (8+3 = 11)
        assert_eq!(pool.data[14], 2); // final_outcome
    }

    // Outcome pools: [120, 200, 0]; total_pool = 320.
    // b1: win_stake 50 / win_pool 200 -> floor(50*320/200) = 80
    // b2: win_stake 150 / 200 -> floor(150*320/200) = 240; dust = 0 < 2 winners
    let b1_recipient = env.fund_token_account(b1.key.pubkey(), 0);
    env.svm
        .execute(
            &claim_pool_ix(b1.key.pubkey(), &pdas, b1.position, mint, b1_recipient),
            &[&b1.key],
        )
        .expect("b1 claim");
    assert_eq!(env.svm.token_amount(&b1_recipient), 80);
    // Double claim rejected.
    assert_eq!(
        env.svm.execute(
            &claim_pool_ix(b1.key.pubkey(), &pdas, b1.position, mint, b1_recipient),
            &[&b1.key],
        ),
        Err(err_code(OpenBetSolanaError::AlreadyClaimed))
    );
    let b2_recipient = env.fund_token_account(b2.key.pubkey(), 0);
    env.svm
        .execute(
            &claim_pool_ix(b2.key.pubkey(), &pdas, b2.position, mint, b2_recipient),
            &[&b2.key],
        )
        .expect("b2 claim");
    assert_eq!(env.svm.token_amount(&b2_recipient), 240);
    // Losing bettor has nothing to claim.
    let b3_recipient = env.fund_token_account(b3.key.pubkey(), 0);
    assert_eq!(
        env.svm.execute(
            &claim_pool_ix(b3.key.pubkey(), &pdas, b3.position, mint, b3_recipient),
            &[&b3.key],
        ),
        Err(err_code(OpenBetSolanaError::NothingToClaim))
    );
    assert_eq!(env.svm.token_amount(&pdas.vault), 0); // floor-division dust < winner_count

    // Close claimed positions and reclaim rent.
    let dest = TestKey::new(70);
    env.svm.add_system_account(dest.pubkey(), 1);
    let dest_before = env.svm.lamports(&dest.pubkey());
    let pos_lamports = env.svm.lamports(&b1.position);
    env.svm
        .execute(
            &close_claimed_position_ix(b1.key.pubkey(), pdas.pool, b1.position, dest.pubkey()),
            &[&b1.key],
        )
        .expect("close position");
    assert_eq!(env.svm.lamports(&dest.pubkey()), dest_before + pos_lamports);
    assert!(env.svm.account(&b1.position).is_none());
    // b3 never claimed, but payout == 0 -> allowed to close and reclaim rent.
    let b3_lamports = env.svm.lamports(&b3.position);
    let dest_before_b3 = env.svm.lamports(&dest.pubkey());
    env.svm
        .execute(
            &close_claimed_position_ix(b3.key.pubkey(), pdas.pool, b3.position, dest.pubkey()),
            &[&b3.key],
        )
        .expect("close losing position");
    assert_eq!(
        env.svm.lamports(&dest.pubkey()),
        dest_before_b3 + b3_lamports
    );
    assert_eq!(env.svm.lamports(&b3.position), 0);
    assert!(env.svm.account(&b3.position).is_none());
    // Destination == source rejected.
    assert_eq!(
        env.svm.execute(
            &close_claimed_position_ix(b2.key.pubkey(), pdas.pool, b2.position, b2.position),
            &[&b2.key],
        ),
        Err(ProgramError::InvalidArgument)
    );

    // Close the settled tally.
    let tally_dest = TestKey::new(71);
    env.svm.add_system_account(tally_dest.pubkey(), 1);
    let tally_lamports = env.svm.lamports(&tally2);
    env.svm
        .execute(
            &close_vote_tally_ix(payer.pubkey(), pdas.pool, tally2, tally_dest.pubkey()),
            &[&payer],
        )
        .expect("close tally");
    assert_eq!(env.svm.lamports(&tally_dest.pubkey()), 1 + tally_lamports);
    assert!(env.svm.account(&tally2).is_none());
}

#[test]
fn pool_close_position_blocks_unclaimed_winner_and_lets_loser_reclaim_rent() {
    let witness = TestKey::new(21);
    let params = PoolParams {
        num_outcomes: 2,
        pool_seed: 16,
        resolver: single_witness_resolver(witness.pubkey(), false),
        ..default_pool_params(single_witness_resolver(witness.pubkey(), false))
    };
    let (mut env, _creator, pdas) = setup_pool(&params, None);
    let mint = env.mint;

    let winner = add_bettor(&mut env, &pdas.pool, 91, 1_000);
    let loser = add_bettor(&mut env, &pdas.pool, 92, 1_000);
    place(
        &mut env,
        &pdas,
        mint,
        &winner,
        1,
        300,
        None,
        0,
        None,
        vec![],
        &[&winner.key],
    )
    .expect("winner bet");
    place(
        &mut env,
        &pdas,
        mint,
        &loser,
        2,
        700,
        None,
        0,
        None,
        vec![],
        &[&loser.key],
    )
    .expect("loser bet");

    // Resolve to outcome 1 after expiry via the single witness.
    env.svm.advance(5_000);
    let payer = TestKey::new(60);
    env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally1 = tally_pda(&pdas.pool, 1).0;
    env.svm
        .execute(
            &record_witness_votes_ix(
                payer.pubkey(),
                pdas.pool,
                tally1,
                2,
                1,
                None,
                vec![signer(witness.pubkey())],
            ),
            &[&payer, &witness],
        )
        .expect("vote");
    env.svm
        .execute(&resolve_pool_ix(pdas.pool, tally1, 1), &[&payer])
        .expect("resolve pool");
    {
        let pool = env.svm.account(&pdas.pool).unwrap();
        assert_eq!(pool.data[11], 2); // Resolved
        assert_eq!(pool.data[14], 1); // final_outcome = 1
    }

    let dest = TestKey::new(70);
    env.svm.add_system_account(dest.pubkey(), 1);

    // 1. Unclaimed winner A (payout 1_000 > 0) cannot close yet.
    let winner_lamports = env.svm.lamports(&winner.position);
    assert!(winner_lamports > 0);
    assert_eq!(
        env.svm.execute(
            &close_claimed_position_ix(
                winner.key.pubkey(),
                pdas.pool,
                winner.position,
                dest.pubkey(),
            ),
            &[&winner.key],
        ),
        Err(err_code(OpenBetSolanaError::InvalidStatus))
    );
    assert_eq!(env.svm.lamports(&winner.position), winner_lamports);

    // 2. Loser B has payout 0, remains unclaimed after NothingToClaim, and can close.
    let loser_recipient = env.fund_token_account(loser.key.pubkey(), 0);
    assert_eq!(
        env.svm.execute(
            &claim_pool_ix(
                loser.key.pubkey(),
                &pdas,
                loser.position,
                mint,
                loser_recipient,
            ),
            &[&loser.key],
        ),
        Err(err_code(OpenBetSolanaError::NothingToClaim))
    );
    let loser_lamports = env.svm.lamports(&loser.position);
    assert!(loser_lamports > 0);
    let dest_before_loser = env.svm.lamports(&dest.pubkey());
    env.svm
        .execute(
            &close_claimed_position_ix(
                loser.key.pubkey(),
                pdas.pool,
                loser.position,
                dest.pubkey(),
            ),
            &[&loser.key],
        )
        .expect("close losing position");
    assert_eq!(
        env.svm.lamports(&dest.pubkey()),
        dest_before_loser + loser_lamports
    );
    assert_eq!(env.svm.lamports(&loser.position), 0);
    assert!(env.svm.account(&loser.position).is_none());

    // 3. Winner A claims the full pool, then closes to reclaim rent.
    let winner_recipient = env.fund_token_account(winner.key.pubkey(), 0);
    env.svm
        .execute(
            &claim_pool_ix(
                winner.key.pubkey(),
                &pdas,
                winner.position,
                mint,
                winner_recipient,
            ),
            &[&winner.key],
        )
        .expect("winner claim");
    assert_eq!(env.svm.token_amount(&winner_recipient), 1_000);
    assert_eq!(env.svm.token_amount(&pdas.vault), 0);
    let dest_before_winner = env.svm.lamports(&dest.pubkey());
    env.svm
        .execute(
            &close_claimed_position_ix(
                winner.key.pubkey(),
                pdas.pool,
                winner.position,
                dest.pubkey(),
            ),
            &[&winner.key],
        )
        .expect("winner close");
    assert_eq!(
        env.svm.lamports(&dest.pubkey()),
        dest_before_winner + winner_lamports
    );
    assert_eq!(env.svm.lamports(&winner.position), 0);
    assert!(env.svm.account(&winner.position).is_none());
}

#[test]
fn pool_eight_outcomes_rounding_and_multi_winner_dust() {
    let witness = TestKey::new(21);
    let params = PoolParams {
        num_outcomes: 8,
        pool_seed: 15,
        resolver: single_witness_resolver(witness.pubkey(), false),
        ..default_pool_params(single_witness_resolver(witness.pubkey(), false))
    };
    let (mut env, _creator, pdas) = setup_pool(&params, None);
    let mint = env.mint;

    // 3 winners on outcome 8 split the pool with floor rounding:
    // pools: outcome 1 = 1, outcome 8 = 1 + 2 + 100 = 103; total = 104.
    let b1 = add_bettor(&mut env, &pdas.pool, 81, 1_000);
    let b2 = add_bettor(&mut env, &pdas.pool, 82, 1_000);
    let b3 = add_bettor(&mut env, &pdas.pool, 83, 1_000);
    let b4 = add_bettor(&mut env, &pdas.pool, 84, 1_000);
    place(
        &mut env,
        &pdas,
        mint,
        &b1,
        8,
        1,
        None,
        0,
        None,
        vec![],
        &[&b1.key],
    )
    .expect("b1");
    place(
        &mut env,
        &pdas,
        mint,
        &b2,
        8,
        2,
        None,
        0,
        None,
        vec![],
        &[&b2.key],
    )
    .expect("b2");
    place(
        &mut env,
        &pdas,
        mint,
        &b3,
        8,
        100,
        None,
        0,
        None,
        vec![],
        &[&b3.key],
    )
    .expect("b3");
    place(
        &mut env,
        &pdas,
        mint,
        &b4,
        1,
        1,
        None,
        0,
        None,
        vec![],
        &[&b4.key],
    )
    .expect("b4");

    env.svm.advance(6_000);
    let payer = TestKey::new(60);
    env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally8 = tally_pda(&pdas.pool, 8).0;
    env.svm
        .execute(
            &record_witness_votes_ix(
                payer.pubkey(),
                pdas.pool,
                tally8,
                2,
                8,
                None,
                vec![signer(witness.pubkey())],
            ),
            &[&payer, &witness],
        )
        .expect("vote 8");
    env.svm
        .execute(&resolve_pool_ix(pdas.pool, tally8, 8), &[&payer])
        .expect("resolve 8");
    assert_eq!(env.svm.account(&pdas.pool).unwrap().data[14], 8);

    // floor(1 * 104 / 103) = 1, floor(2 * 104 / 103) = 2, floor(100 * 104 / 103) = 100.
    for (bettor, expected) in [(&b1, 1u64), (&b2, 2), (&b3, 100)] {
        let recipient = env.fund_token_account(bettor.key.pubkey(), 0);
        env.svm
            .execute(
                &claim_pool_ix(bettor.key.pubkey(), &pdas, bettor.position, mint, recipient),
                &[&bettor.key],
            )
            .expect("winner claim");
        assert_eq!(env.svm.token_amount(&recipient), expected);
    }
    // Dust = 104 - 103 = 1 < 3 winners.
    assert_eq!(env.svm.token_amount(&pdas.vault), 1);
}

#[test]
fn pool_max_stake_per_user_enforced() {
    let witness = TestKey::new(21);
    let params = PoolParams {
        num_outcomes: 2,
        max_stake_per_user: 100,
        pool_seed: 8,
        resolver: single_witness_resolver(witness.pubkey(), true),
        ..default_pool_params(single_witness_resolver(witness.pubkey(), true))
    };
    let (mut env, _creator, pdas) = setup_pool(&params, None);
    let mint = env.mint;
    let b1 = add_bettor(&mut env, &pdas.pool, 51, 10_000);

    assert_eq!(
        place(
            &mut env,
            &pdas,
            mint,
            &b1,
            1,
            101,
            None,
            0,
            None,
            vec![],
            &[&b1.key]
        ),
        Err(err_code(OpenBetSolanaError::MaxStakeExceeded))
    );
    place(
        &mut env,
        &pdas,
        mint,
        &b1,
        1,
        60,
        None,
        0,
        None,
        vec![],
        &[&b1.key],
    )
    .expect("bet 60");
    assert_eq!(
        place(
            &mut env,
            &pdas,
            mint,
            &b1,
            2,
            41,
            None,
            0,
            None,
            vec![],
            &[&b1.key]
        ),
        Err(err_code(OpenBetSolanaError::MaxStakeExceeded))
    );
    place(
        &mut env,
        &pdas,
        mint,
        &b1,
        2,
        40,
        None,
        0,
        None,
        vec![],
        &[&b1.key],
    )
    .expect("bet 40");
    assert_eq!(env.svm.token_amount(&pdas.vault), 100);
}

#[test]
fn pool_void_unmatched_zero_or_one_outcome() {
    let witness = TestKey::new(21);
    let params = PoolParams {
        num_outcomes: 3,
        pool_seed: 9,
        resolver: single_witness_resolver(witness.pubkey(), false),
        ..default_pool_params(single_witness_resolver(witness.pubkey(), false))
    };
    // Single-sided pool.
    let (mut env, _creator, pdas) = setup_pool(&params, None);
    let mint = env.mint;
    let b1 = add_bettor(&mut env, &pdas.pool, 51, 10_000);
    place(
        &mut env,
        &pdas,
        mint,
        &b1,
        1,
        250,
        None,
        0,
        None,
        vec![],
        &[&b1.key],
    )
    .expect("bet");
    // Before close -> BettingNotClosed.
    assert_eq!(
        env.svm
            .execute(&void_unmatched_pool_ix(pdas.pool), &[&b1.key]),
        Err(err_code(OpenBetSolanaError::BettingNotClosed))
    );
    env.svm.advance(1_000);
    env.svm
        .execute(&void_unmatched_pool_ix(pdas.pool), &[&b1.key])
        .expect("void unmatched");
    {
        let pool = env.svm.account(&pdas.pool).unwrap();
        assert_eq!(pool.data[11], 2); // Resolved
        assert_eq!(pool.data[14], 0); // Void
    }
    let recipient = env.fund_token_account(b1.key.pubkey(), 0);
    env.svm
        .execute(
            &claim_pool_ix(b1.key.pubkey(), &pdas, b1.position, mint, recipient),
            &[&b1.key],
        )
        .expect("claim refund");
    assert_eq!(env.svm.token_amount(&recipient), 250);
    assert_eq!(env.svm.token_amount(&pdas.vault), 0);

    // Completely empty pool also voids.
    let params2 = PoolParams {
        pool_seed: 10,
        ..params
    };
    let (mut env2, _creator2, pdas2) = setup_pool(&params2, None);
    env2.svm.advance(1_000);
    env2.svm
        .execute(&void_unmatched_pool_ix(pdas2.pool), &[&b1.key])
        .expect("void empty");
    assert_eq!(env2.svm.account(&pdas2.pool).unwrap().data[14], 0);
}

#[test]
fn pool_empty_winner_auto_downgrades_to_void() {
    let witness = TestKey::new(21);
    let params = PoolParams {
        num_outcomes: 3,
        pool_seed: 11,
        resolver: single_witness_resolver(witness.pubkey(), false),
        ..default_pool_params(single_witness_resolver(witness.pubkey(), false))
    };
    let (mut env, _creator, pdas) = setup_pool(&params, None);
    let mint = env.mint;
    let b1 = add_bettor(&mut env, &pdas.pool, 51, 10_000);
    let b2 = add_bettor(&mut env, &pdas.pool, 52, 10_000);
    place(
        &mut env,
        &pdas,
        mint,
        &b1,
        1,
        100,
        None,
        0,
        None,
        vec![],
        &[&b1.key],
    )
    .expect("bet1");
    place(
        &mut env,
        &pdas,
        mint,
        &b2,
        2,
        200,
        None,
        0,
        None,
        vec![],
        &[&b2.key],
    )
    .expect("bet2");

    // Resolve outcome 3 (nobody staked on it) -> auto-downgrade to VOID.
    env.svm.advance(6_000);
    let payer = TestKey::new(60);
    env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally3 = tally_pda(&pdas.pool, 3).0;
    env.svm
        .execute(
            &record_witness_votes_ix(
                payer.pubkey(),
                pdas.pool,
                tally3,
                2,
                3,
                None,
                vec![signer(witness.pubkey())],
            ),
            &[&payer, &witness],
        )
        .expect("vote 3");
    env.svm
        .execute(&resolve_pool_ix(pdas.pool, tally3, 3), &[&payer])
        .expect("resolve 3");
    assert_eq!(env.svm.account(&pdas.pool).unwrap().data[14], 0); // downgraded to VOID

    let r1 = env.fund_token_account(b1.key.pubkey(), 0);
    let r2 = env.fund_token_account(b2.key.pubkey(), 0);
    env.svm
        .execute(
            &claim_pool_ix(b1.key.pubkey(), &pdas, b1.position, mint, r1),
            &[&b1.key],
        )
        .expect("b1 refund");
    env.svm
        .execute(
            &claim_pool_ix(b2.key.pubkey(), &pdas, b2.position, mint, r2),
            &[&b2.key],
        )
        .expect("b2 refund");
    assert_eq!(env.svm.token_amount(&r1), 100);
    assert_eq!(env.svm.token_amount(&r2), 200);
    assert_eq!(env.svm.token_amount(&pdas.vault), 0);
}

#[test]
fn pool_void_resolution_by_witnesses() {
    let witness = TestKey::new(21);
    let params = PoolParams {
        num_outcomes: 3,
        pool_seed: 14,
        resolver: single_witness_resolver(witness.pubkey(), false),
        ..default_pool_params(single_witness_resolver(witness.pubkey(), false))
    };
    let (mut env, _creator, pdas) = setup_pool(&params, None);
    let mint = env.mint;
    let b1 = add_bettor(&mut env, &pdas.pool, 51, 10_000);
    let b2 = add_bettor(&mut env, &pdas.pool, 52, 10_000);
    place(
        &mut env,
        &pdas,
        mint,
        &b1,
        1,
        100,
        None,
        0,
        None,
        vec![],
        &[&b1.key],
    )
    .expect("bet1");
    place(
        &mut env,
        &pdas,
        mint,
        &b2,
        2,
        200,
        None,
        0,
        None,
        vec![],
        &[&b2.key],
    )
    .expect("bet2");

    env.svm.advance(6_000);
    let payer = TestKey::new(60);
    env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);

    // Outcome above num_outcomes is rejected.
    assert_eq!(
        env.svm
            .execute(&resolve_pool_ix(pdas.pool, pdas.pool, 4), &[&payer]),
        Err(err_code(OpenBetSolanaError::InvalidOutcome))
    );

    // Witnesses vote outcome 0 (VOID) -> resolves directly to VOID.
    let tally0 = tally_pda(&pdas.pool, 0).0;
    env.svm
        .execute(
            &record_witness_votes_ix(
                payer.pubkey(),
                pdas.pool,
                tally0,
                2,
                0,
                None,
                vec![signer(witness.pubkey())],
            ),
            &[&payer, &witness],
        )
        .expect("vote void");
    env.svm
        .execute(&resolve_pool_ix(pdas.pool, tally0, 0), &[&payer])
        .expect("resolve void");
    assert_eq!(env.svm.account(&pdas.pool).unwrap().data[14], 0);

    let r1 = env.fund_token_account(b1.key.pubkey(), 0);
    let r2 = env.fund_token_account(b2.key.pubkey(), 0);
    env.svm
        .execute(
            &claim_pool_ix(b1.key.pubkey(), &pdas, b1.position, mint, r1),
            &[&b1.key],
        )
        .expect("b1 refund");
    env.svm
        .execute(
            &claim_pool_ix(b2.key.pubkey(), &pdas, b2.position, mint, r2),
            &[&b2.key],
        )
        .expect("b2 refund");
    assert_eq!(env.svm.token_amount(&r1), 100);
    assert_eq!(env.svm.token_amount(&r2), 200);
    assert_eq!(env.svm.token_amount(&pdas.vault), 0);
}

#[test]
fn pool_invite_gate_ed25519_and_direct_signer() {
    let witness = TestKey::new(21);
    let gate = TestKey::new(31);
    let params = PoolParams {
        num_outcomes: 2,
        pool_seed: 12,
        gate_signer: gate.pubkey(),
        resolver: single_witness_resolver(witness.pubkey(), false),
        ..default_pool_params(single_witness_resolver(witness.pubkey(), false))
    };
    let (mut env, _creator, pdas) = setup_pool(&params, None);
    let mint = env.mint;
    let b1 = add_bettor(&mut env, &pdas.pool, 51, 10_000);
    let b2 = add_bettor(&mut env, &pdas.pool, 52, 10_000);
    let created_slot = u64::from_le_bytes(
        env.svm.account(&pdas.pool).unwrap().data[23..31]
            .try_into()
            .unwrap(),
    );
    let deadline = NOW + 500;

    // No invite proof at all -> rejected.
    assert_eq!(
        place(
            &mut env,
            &pdas,
            mint,
            &b1,
            1,
            100,
            None,
            deadline,
            None,
            vec![],
            &[&b1.key]
        ),
        Err(err_code(OpenBetSolanaError::UnauthorizedCaller))
    );

    // Wrong bettor in the message.
    let wrong_bettor_msg = openbet_solana::ed25519::format_pool_invite_message(
        &openbet_solana::id(),
        &pdas.pool,
        created_slot,
        &b2.key.pubkey(),
        deadline,
    );
    let wrong_bettor_ix = openbet_solana::ed25519::build_ed25519_instruction_for_signatures(
        &[(gate.pubkey(), gate.sign(wrong_bettor_msg.as_bytes()))],
        wrong_bettor_msg.as_bytes(),
    );
    assert_eq!(
        env.svm.execute_tx(
            &[
                wrong_bettor_ix,
                place_bet_ix(
                    b1.key.pubkey(),
                    &pdas,
                    b1.position,
                    mint,
                    b1.ata,
                    1,
                    100,
                    None,
                    deadline,
                    Some(0),
                    vec![instructions_sysvar_meta()],
                ),
            ],
            &[&b1.key],
        ),
        Err(err_code(OpenBetSolanaError::InvalidSignature))
    );

    // Wrong pool in the message.
    let (other_pool, _) = derive_pool_pda(&openbet_solana::id(), &TestKey::new(41).pubkey(), 777);
    let wrong_pool_msg = openbet_solana::ed25519::format_pool_invite_message(
        &openbet_solana::id(),
        &other_pool,
        created_slot,
        &b1.key.pubkey(),
        deadline,
    );
    let wrong_pool_ix = openbet_solana::ed25519::build_ed25519_instruction_for_signatures(
        &[(gate.pubkey(), gate.sign(wrong_pool_msg.as_bytes()))],
        wrong_pool_msg.as_bytes(),
    );
    assert_eq!(
        env.svm.execute_tx(
            &[
                wrong_pool_ix,
                place_bet_ix(
                    b1.key.pubkey(),
                    &pdas,
                    b1.position,
                    mint,
                    b1.ata,
                    1,
                    100,
                    None,
                    deadline,
                    Some(0),
                    vec![instructions_sysvar_meta()],
                ),
            ],
            &[&b1.key],
        ),
        Err(err_code(OpenBetSolanaError::InvalidSignature))
    );

    // Valid message signed by a non-gate key.
    let msg = openbet_solana::ed25519::format_pool_invite_message(
        &openbet_solana::id(),
        &pdas.pool,
        created_slot,
        &b1.key.pubkey(),
        deadline,
    );
    let wrong_signer_ix = openbet_solana::ed25519::build_ed25519_instruction_for_signatures(
        &[(b2.key.pubkey(), b2.key.sign(msg.as_bytes()))],
        msg.as_bytes(),
    );
    assert_eq!(
        env.svm.execute_tx(
            &[
                wrong_signer_ix,
                place_bet_ix(
                    b1.key.pubkey(),
                    &pdas,
                    b1.position,
                    mint,
                    b1.ata,
                    1,
                    100,
                    None,
                    deadline,
                    Some(0),
                    vec![instructions_sysvar_meta()],
                ),
            ],
            &[&b1.key],
        ),
        Err(err_code(OpenBetSolanaError::InvalidSignature))
    );

    // Expired invite: advance clock past deadline, then submit valid signature.
    let good_ix = openbet_solana::ed25519::build_ed25519_instruction_for_signatures(
        &[(gate.pubkey(), gate.sign(msg.as_bytes()))],
        msg.as_bytes(),
    );
    env.svm.advance(600);
    assert_eq!(
        env.svm.execute_tx(
            &[
                good_ix.clone(),
                place_bet_ix(
                    b1.key.pubkey(),
                    &pdas,
                    b1.position,
                    mint,
                    b1.ata,
                    1,
                    100,
                    None,
                    deadline,
                    Some(0),
                    vec![instructions_sysvar_meta()],
                ),
            ],
            &[&b1.key],
        ),
        Err(err_code(OpenBetSolanaError::SignatureExpired))
    );

    // Fresh invite with a valid future deadline succeeds.
    let deadline2 = env.svm.unix_timestamp + 100;
    let msg2 = openbet_solana::ed25519::format_pool_invite_message(
        &openbet_solana::id(),
        &pdas.pool,
        created_slot,
        &b1.key.pubkey(),
        deadline2,
    );
    let good_ix2 = openbet_solana::ed25519::build_ed25519_instruction_for_signatures(
        &[(gate.pubkey(), gate.sign(msg2.as_bytes()))],
        msg2.as_bytes(),
    );
    env.svm
        .execute_tx(
            &[
                good_ix2,
                place_bet_ix(
                    b1.key.pubkey(),
                    &pdas,
                    b1.position,
                    mint,
                    b1.ata,
                    1,
                    100,
                    None,
                    deadline2,
                    Some(0),
                    vec![instructions_sysvar_meta()],
                ),
            ],
            &[&b1.key],
        )
        .expect("valid invite bet");

    // Direct on-chain gate signer also works (gate is a transaction signer).
    env.svm
        .execute(
            &place_bet_ix(
                b2.key.pubkey(),
                &pdas,
                b2.position,
                mint,
                b2.ata,
                2,
                50,
                None,
                deadline2,
                None,
                vec![signer(gate.pubkey())],
            ),
            &[&b2.key, &gate],
        )
        .expect("direct gate signer bet");
    assert_eq!(env.svm.token_amount(&pdas.vault), 150);
}

#[test]
fn pool_timeout_void_and_tally_close_permissions() {
    let witness = TestKey::new(21);
    let params = PoolParams {
        num_outcomes: 3,
        pool_seed: 13,
        resolver: single_witness_resolver(witness.pubkey(), false),
        ..default_pool_params(single_witness_resolver(witness.pubkey(), false))
    };
    let (mut env, _creator, pdas) = setup_pool(&params, None);
    let mint = env.mint;
    let b1 = add_bettor(&mut env, &pdas.pool, 51, 10_000);
    place(
        &mut env,
        &pdas,
        mint,
        &b1,
        1,
        100,
        None,
        0,
        None,
        vec![],
        &[&b1.key],
    )
    .expect("bet");
    place(
        &mut env,
        &pdas,
        mint,
        &b1,
        2,
        50,
        None,
        0,
        None,
        vec![],
        &[&b1.key],
    )
    .expect("bet2");

    env.svm.advance(6_000);
    // Vote on outcome 1 (tally for an open pool can be created before resolution).
    let payer = TestKey::new(60);
    env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally1 = tally_pda(&pdas.pool, 1).0;
    env.svm
        .execute(
            &record_witness_votes_ix(
                payer.pubkey(),
                pdas.pool,
                tally1,
                2,
                1,
                None,
                vec![signer(witness.pubkey())],
            ),
            &[&payer, &witness],
        )
        .expect("vote");

    // Before resolve_deadline, timeout is rejected.
    assert_eq!(
        env.svm
            .execute(&trigger_timeout_void_pool_ix(pdas.pool), &[&b1.key]),
        Err(err_code(OpenBetSolanaError::ResolveDeadlineNotReached))
    );
    // Tally of an open pool cannot be closed.
    let dest = TestKey::new(72);
    env.svm.add_system_account(dest.pubkey(), 1);
    assert_eq!(
        env.svm.execute(
            &close_vote_tally_ix(payer.pubkey(), pdas.pool, tally1, dest.pubkey()),
            &[&payer],
        ),
        Err(err_code(OpenBetSolanaError::InvalidStatus))
    );

    env.svm.unix_timestamp = NOW + 10_001;
    env.svm
        .execute(&trigger_timeout_void_pool_ix(pdas.pool), &[&b1.key])
        .expect("timeout void pool");
    let r1 = env.fund_token_account(b1.key.pubkey(), 0);
    env.svm
        .execute(
            &claim_pool_ix(b1.key.pubkey(), &pdas, b1.position, mint, r1),
            &[&b1.key],
        )
        .expect("claim");
    assert_eq!(env.svm.token_amount(&r1), 150);

    // Non-payer cannot close the tally.
    let rogue = TestKey::new(73);
    env.svm.add_system_account(rogue.pubkey(), 1);
    assert_eq!(
        env.svm.execute(
            &close_vote_tally_ix(rogue.pubkey(), pdas.pool, tally1, dest.pubkey()),
            &[&rogue],
        ),
        Err(err_code(OpenBetSolanaError::UnauthorizedCaller))
    );
    // Payer closes the tally after the pool is resolved.
    env.svm
        .execute(
            &close_vote_tally_ix(payer.pubkey(), pdas.pool, tally1, dest.pubkey()),
            &[&payer],
        )
        .expect("close tally");
    assert!(env.svm.account(&tally1).is_none());
}

// ---------------------------------------------------------------------------
// Pre-funded PDA DoS immunity
// ---------------------------------------------------------------------------

#[test]
fn prefunded_pda_dos_immunity() {
    let witness = TestKey::new(21);
    let taker = TestKey::new(12);
    let params = BetParams {
        bet_seed: 42,
        designated_taker: Pubkey::default(),
        ..default_bet_params(single_witness_resolver(witness.pubkey(), true))
    };

    let mut env = Env::new();
    let maker = TestKey::new(11);
    let maker_ata = env.fund_token_account(maker.pubkey(), 1_000);
    let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);

    // Attacker pre-funds 1 lamport to bet_pda and the vault PDA.
    env.svm.add_system_account(pdas.bet, 1);
    env.svm.add_system_account(pdas.vault, 1);
    env.svm
        .execute(
            &create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, &params, None),
            &[&maker],
        )
        .expect("create bet with prefunded PDAs");
    assert_eq!(env.svm.owner(&pdas.bet), openbet_solana::id());
    assert_eq!(env.svm.owner(&pdas.vault), SPL_TOKEN_PROGRAM_ID);
    assert_eq!(
        env.svm.token_amount(&pdas.vault),
        300,
        "vault must hold the exact maker stake after prefund-safe init"
    );
    assert_eq!(&env.svm.account(&pdas.bet).unwrap().data[0..8], b"OBBET1v1");

    // Accept.
    let taker_ata = env.fund_token_account(taker.pubkey(), 1_000);
    env.svm
        .execute(
            &accept_bet_ix(taker.pubkey(), &pdas, env.mint, taker_ata),
            &[&taker],
        )
        .expect("accept");

    // Attacker pre-funds the tally PDA with a larger amount (above rent) as well.
    let tally = tally_pda(&pdas.bet, 1).0;
    let rent = Env::rent_min(79) + 5_000;
    env.svm.add_system_account(tally, rent);

    let payer = TestKey::new(30);
    env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    env.svm
        .execute(
            &record_witness_votes_ix(
                payer.pubkey(),
                pdas.bet,
                tally,
                1,
                1,
                None,
                vec![signer(witness.pubkey())],
            ),
            &[&payer, &witness],
        )
        .expect("vote with prefunded tally");
    assert_eq!(env.svm.owner(&tally), openbet_solana::id());
    assert_eq!(&env.svm.account(&tally).unwrap().data[0..8], b"OBTALYv1");

    // Pool position pre-funded with 1 lamport.
    let pool_params = PoolParams {
        pool_seed: 17,
        num_outcomes: 2,
        resolver: single_witness_resolver(witness.pubkey(), true),
        ..default_pool_params(single_witness_resolver(witness.pubkey(), true))
    };
    let creator = TestKey::new(41);
    let ppdas = pool_pdas(&creator.pubkey(), pool_params.pool_seed);
    env.svm.add_system_account(ppdas.pool, 1);
    env.svm
        .execute(
            &create_pool_ix(env.mint, creator.pubkey(), &ppdas, &pool_params, None),
            &[&creator],
        )
        .expect("create pool with prefunded PDA");
    assert_eq!(env.svm.owner(&ppdas.pool), openbet_solana::id());

    let bettor = TestKey::new(61);
    let bettor_ata = env.fund_token_account(bettor.pubkey(), 1_000);
    let (position, _) = position_pda(&ppdas.pool, &bettor.pubkey());
    env.svm.add_system_account(position, 1);
    env.svm
        .execute(
            &place_bet_ix(
                bettor.pubkey(),
                &ppdas,
                position,
                env.mint,
                bettor_ata,
                1,
                50,
                None,
                0,
                None,
                vec![],
            ),
            &[&bettor],
        )
        .expect("place bet with prefunded position");
    assert_eq!(env.svm.owner(&position), openbet_solana::id());
    let pos = env.svm.account(&position).unwrap();
    assert_eq!(u64::from_le_bytes(pos.data[74..82].try_into().unwrap()), 50);

    // Pre-funded witness set PDA.
    let (set_pda, _) = witness_set_pda(&creator.pubkey(), 5);
    env.svm.add_system_account(set_pda, 1);
    env.svm
        .execute(
            &init_witness_set_ix(creator.pubkey(), set_pda, 5, vec![witness.pubkey()]),
            &[&creator],
        )
        .expect("init witness set with prefunded PDA");
    assert_eq!(env.svm.owner(&set_pda), openbet_solana::id());
}

// ---------------------------------------------------------------------------
// Token boundary tests
// ---------------------------------------------------------------------------

#[test]
fn token_2022_and_invalid_token_accounts_rejected() {
    let witness = TestKey::new(21);
    let params = default_bet_params(single_witness_resolver(witness.pubkey(), true));
    let maker = TestKey::new(11);

    // Token-2022 mint owner is rejected.
    {
        let mut env = Env::new();
        let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
        env.svm.set_owner(&env.mint, SPL_TOKEN_2022_PROGRAM_ID);
        let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
        assert_eq!(
            env.svm.execute(
                &create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, &params, None),
                &[&maker],
            ),
            Err(err_code(OpenBetSolanaError::UnsupportedTokenProgram))
        );
    }

    // Token-2022 maker token account is rejected.
    {
        let mut env = Env::new();
        let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
        env.svm.set_owner(&maker_ata, SPL_TOKEN_2022_PROGRAM_ID);
        let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
        assert_eq!(
            env.svm.execute(
                &create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, &params, None),
                &[&maker],
            ),
            Err(err_code(OpenBetSolanaError::UnsupportedTokenProgram))
        );
    }

    // Frozen maker token account is rejected.
    {
        let mut env = Env::new();
        let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
        env.svm.set_token_state(&maker_ata, 2); // Frozen
        let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
        assert_eq!(
            env.svm.execute(
                &create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, &params, None),
                &[&maker],
            ),
            Err(err_code(OpenBetSolanaError::InvalidTokenAccount))
        );
    }

    // Uninitialized maker token account is rejected.
    {
        let mut env = Env::new();
        let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
        env.svm.set_token_state(&maker_ata, 0);
        let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
        assert_eq!(
            env.svm.execute(
                &create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, &params, None),
                &[&maker],
            ),
            Err(err_code(OpenBetSolanaError::InvalidTokenAccount))
        );
    }

    // Token account of a different mint is rejected.
    {
        let mut env = Env::new();
        let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
        let other_mint = Pubkey::new_from_array([0xCD; 32]);
        let record = env.svm.account(&maker_ata).unwrap().clone();
        let mut other_data = record.data.clone();
        other_data[0..32].copy_from_slice(other_mint.as_ref());
        env.svm.set_data(&maker_ata, other_data);
        let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
        assert_eq!(
            env.svm.execute(
                &create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, &params, None),
                &[&maker],
            ),
            Err(err_code(OpenBetSolanaError::InvalidTokenAccount))
        );
    }

    // Token account not owned by the maker is rejected on deposit.
    {
        let mut env = Env::new();
        let maker_ata = env.fund_token_account(TestKey::new(99).pubkey(), 10_000);
        let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
        assert_eq!(
            env.svm.execute(
                &create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, &params, None),
                &[&maker],
            ),
            Err(err_code(OpenBetSolanaError::InvalidTokenAccount))
        );
    }

    // Wrong token program account is rejected.
    {
        let mut env = Env::new();
        let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
        let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
        let mut instruction =
            create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, &params, None);
        instruction.accounts[6] = readonly(SPL_TOKEN_2022_PROGRAM_ID);
        assert_eq!(
            env.svm.execute(&instruction, &[&maker]),
            Err(err_code(OpenBetSolanaError::UnsupportedTokenProgram))
        );
    }

    // Insufficient maker balance -> SPL transfer fails, vault delta rejected.
    {
        let mut env = Env::new();
        let maker_ata = env.fund_token_account(maker.pubkey(), 299);
        let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
        let result = env.svm.execute(
            &create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, &params, None),
            &[&maker],
        );
        assert!(result.is_err(), "insufficient balance must fail");
    }

    // Vault with delegate set: payout rejected; vault with close authority rejected.
    {
        let taker = TestKey::new(12);
        let mut env = Env::new();
        let maker_ata = env.fund_token_account(maker.pubkey(), 1_000);
        let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
        env.svm
            .execute(
                &create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata, &params, None),
                &[&maker],
            )
            .expect("create");
        let taker_ata = env.fund_token_account(taker.pubkey(), 1_000);
        env.svm
            .execute(
                &accept_bet_ix(taker.pubkey(), &pdas, env.mint, taker_ata),
                &[&taker],
            )
            .expect("accept");
        let payer = TestKey::new(30);
        env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
        let tally = tally_pda(&pdas.bet, 1).0;
        env.svm
            .execute(
                &record_witness_votes_ix(
                    payer.pubkey(),
                    pdas.bet,
                    tally,
                    1,
                    1,
                    None,
                    vec![signer(witness.pubkey())],
                ),
                &[&payer, &witness],
            )
            .expect("vote");
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, tally, 1), &[&payer])
            .expect("resolve");

        // Recipient == vault is rejected.
        assert_eq!(
            env.svm.execute(
                &claim_bet_ix(maker.pubkey(), &pdas, env.mint, pdas.vault),
                &[&maker],
            ),
            Err(err_code(OpenBetSolanaError::InvalidTokenAccount))
        );
        // Token-2022 recipient rejected.
        let bad_recipient = env.fund_token_account(maker.pubkey(), 0);
        env.svm.set_owner(&bad_recipient, SPL_TOKEN_2022_PROGRAM_ID);
        assert_eq!(
            env.svm.execute(
                &claim_bet_ix(maker.pubkey(), &pdas, env.mint, bad_recipient),
                &[&maker],
            ),
            Err(err_code(OpenBetSolanaError::UnsupportedTokenProgram))
        );
        // Delegated vault rejected.
        env.svm.set_token_delegate_tag(&pdas.vault, 1);
        let good_recipient = env.fund_token_account(maker.pubkey(), 0);
        assert_eq!(
            env.svm.execute(
                &claim_bet_ix(maker.pubkey(), &pdas, env.mint, good_recipient),
                &[&maker],
            ),
            Err(err_code(OpenBetSolanaError::InvalidTokenAccount))
        );
        env.svm.set_token_delegate_tag(&pdas.vault, 0);
        env.svm.set_token_close_authority_tag(&pdas.vault, 1);
        assert_eq!(
            env.svm.execute(
                &claim_bet_ix(maker.pubkey(), &pdas, env.mint, good_recipient),
                &[&maker],
            ),
            Err(err_code(OpenBetSolanaError::InvalidTokenAccount))
        );
        env.svm.set_token_close_authority_tag(&pdas.vault, 0);
        // Frozen recipient rejected.
        env.svm.set_token_state(&good_recipient, 2);
        assert_eq!(
            env.svm.execute(
                &claim_bet_ix(maker.pubkey(), &pdas, env.mint, good_recipient),
                &[&maker],
            ),
            Err(err_code(OpenBetSolanaError::InvalidTokenAccount))
        );
        env.svm.set_token_state(&good_recipient, 1);
        env.svm
            .execute(
                &claim_bet_ix(maker.pubkey(), &pdas, env.mint, good_recipient),
                &[&maker],
            )
            .expect("claim after restoring invariants");
        assert_eq!(env.svm.token_amount(&good_recipient), 1_000);
    }
}

#[test]
fn account_size_constants_match_serialized_layouts() {
    use openbet_solana::state::{
        BetAccount, PoolAccount, PoolPositionAccount, VoteTallyAccount, WitnessSetAccount,
        POOL_ACCOUNT_V1_1_LEN,
    };

    let resolver = inline_config(vec![Pubkey::new_from_array([1u8; 32]); 16], 8, false, false);
    let bet = BetAccount {
        discriminator: *b"OBBET1v1",
        bump: 1,
        auth_bump: 2,
        vault_bump: 3,
        status: 1,
        final_outcome: 0,
        maker_claimed: false,
        taker_claimed: false,
        bet_seed: 1,
        created_slot: 2,
        created_at: 3,
        maker: Pubkey::new_from_array([1u8; 32]),
        taker: Pubkey::new_from_array([2u8; 32]),
        mint: Pubkey::new_from_array([3u8; 32]),
        vault: Pubkey::new_from_array([4u8; 32]),
        maker_stake: 5,
        taker_stake: 6,
        accept_deadline: 7,
        locked_at: 8,
        expiry: 9,
        resolve_deadline: 10,
        terms_hash: [0u8; 32],
        maker_mutual_outcome: 255,
        maker_mutual_deadline: 0,
        taker_mutual_outcome: 255,
        taker_mutual_deadline: 0,
        resolver: resolver.clone(),
    };
    assert_eq!(borsh::to_vec(&bet).unwrap().len(), BetAccount::LEN);

    let pool = PoolAccount {
        discriminator: *b"OBPOOLv1",
        bump: 1,
        auth_bump: 2,
        vault_bump: 3,
        status: 1,
        num_outcomes: 3,
        active_outcomes_count: 0,
        final_outcome: 0,
        pool_seed: 1,
        created_slot: 2,
        created_at: 3,
        creator: Pubkey::new_from_array([1u8; 32]),
        mint: Pubkey::new_from_array([2u8; 32]),
        vault: Pubkey::new_from_array([3u8; 32]),
        gate_signer: Pubkey::default(),
        betting_close_time: 4,
        expiry: 5,
        resolve_deadline: 6,
        max_stake_per_user: 0,
        total_pool: 0,
        outcome_pools: [0u64; MAX_POOL_OUTCOMES],
        terms_hash: [0u8; 32],
        resolver,
    };
    // The Borsh struct payload remains v1.1-sized; the v1.2 account reserves 8
    // trailing bytes for `claimed_eligible_stake`.
    assert_eq!(borsh::to_vec(&pool).unwrap().len(), POOL_ACCOUNT_V1_1_LEN);
    assert_eq!(PoolAccount::LEN, POOL_ACCOUNT_V1_1_LEN + 8);

    let position = PoolPositionAccount {
        discriminator: *b"OBPOS1v1",
        bump: 1,
        claimed: false,
        pool: Pubkey::new_from_array([1u8; 32]),
        bettor: Pubkey::new_from_array([2u8; 32]),
        total_stake: 0,
        outcome_stakes: [0u64; MAX_POOL_OUTCOMES],
    };
    assert_eq!(
        borsh::to_vec(&position).unwrap().len(),
        PoolPositionAccount::LEN
    );

    let mut witness_set = WitnessSetAccount {
        discriminator: *b"OBWSETv1",
        bump: 1,
        frozen: true,
        set_seed: 3,
        creator: Pubkey::new_from_array([1u8; 32]),
        witnesses: vec![Pubkey::new_from_array([2u8; 32]); 32],
    };
    assert_eq!(
        borsh::to_vec(&witness_set).unwrap().len(),
        WitnessSetAccount::LEN
    );
    witness_set.bump = 2;
    assert_eq!(
        borsh::to_vec(&witness_set).unwrap().len(),
        WitnessSetAccount::LEN
    );

    let tally = VoteTallyAccount {
        discriminator: *b"OBTALYv1",
        bump: 1,
        market_kind: 1,
        outcome: 1,
        payer: Pubkey::new_from_array([1u8; 32]),
        market: Pubkey::new_from_array([2u8; 32]),
        seen_mask: 0,
    };
    assert_eq!(borsh::to_vec(&tally).unwrap().len(), VoteTallyAccount::LEN);

    // Discriminators are exact.
    use openbet_solana::state::{
        BET_DISCRIMINATOR, POOL_DISCRIMINATOR, POOL_POSITION_DISCRIMINATOR,
        VOTE_TALLY_DISCRIMINATOR, WITNESS_SET_DISCRIMINATOR,
    };
    assert_eq!(&WITNESS_SET_DISCRIMINATOR, b"OBWSETv1");
    assert_eq!(&BET_DISCRIMINATOR, b"OBBET1v1");
    assert_eq!(&POOL_DISCRIMINATOR, b"OBPOOLv1");
    assert_eq!(&POOL_POSITION_DISCRIMINATOR, b"OBPOS1v1");
    assert_eq!(&VOTE_TALLY_DISCRIMINATOR, b"OBTALYv1");
    let _ = derive_tally_pda(&openbet_solana::id(), &Pubkey::new_unique(), 0);
    let _ = system_program::ID;
    let _ = Instruction {
        program_id: openbet_solana::id(),
        accounts: vec![],
        data: vec![],
    };
    let _ = AccountMeta::new_readonly(system_program::ID, false);
}

#[test]
fn collateral_allowlist_enforces_sol_usdc_usdt_and_rejects_unlisted_mints() {
    use openbet_solana::token_utils::{
        USDC_DEVNET_MINT, USDC_MAINNET_MINT, USDT_DEVNET_MINT, USDT_MAINNET_MINT, WSOL_MINT,
    };

    let mut env = Env::new();
    let maker = TestKey::new(21);
    let creator = TestKey::new(22);
    let witness = TestKey::new(23);
    let auth = Pubkey::new_from_array([0xAB; 32]);

    #[cfg(not(feature = "devnet-mints"))]
    let (allowed_usdc, allowed_usdt, disallowed_other) =
        (USDC_MAINNET_MINT, USDT_MAINNET_MINT, USDC_DEVNET_MINT);
    #[cfg(feature = "devnet-mints")]
    let (allowed_usdc, allowed_usdt, disallowed_other) = (
        USDC_DEVNET_MINT,
        USDT_DEVNET_MINT,
        Pubkey::new_from_array([0xDD; 32]),
    );
    let _ = (USDC_MAINNET_MINT, USDT_DEVNET_MINT, USDT_MAINNET_MINT);

    env.svm.add_mint(WSOL_MINT, 9, auth);
    env.svm.add_mint(allowed_usdt, 6, auth);
    env.svm.add_mint(disallowed_other, 6, auth);
    let random_unlisted = Pubkey::new_from_array([0xEE; 32]);
    env.svm.add_mint(random_unlisted, 6, auth);

    let resolver = inline_config(vec![witness.pubkey()], 1, true, false);
    let now = env.svm.unix_timestamp;
    let bet_params = BetParams {
        bet_seed: 1,
        designated_taker: Pubkey::default(),
        maker_stake: 1_000,
        taker_stake: 1_000,
        accept_deadline: now + 100,
        expiry: now + 200,
        resolve_deadline: now + 300,
        terms_hash: [0x11; 32],
        resolver: resolver.clone(),
    };
    let pool_params = PoolParams {
        pool_seed: 1,
        gate_signer: Pubkey::default(),
        betting_close_time: now + 100,
        expiry: now + 200,
        resolve_deadline: now + 300,
        num_outcomes: 2,
        max_stake_per_user: 0,
        terms_hash: [0x22; 32],
        resolver,
    };

    // Unlisted random Classic SPL mint is rejected on both CreateBet and CreatePool.
    for (idx, bad_mint) in [random_unlisted, disallowed_other].into_iter().enumerate() {
        let bad_ata = env.fresh_key();
        env.svm
            .add_token_account(bad_ata, bad_mint, maker.pubkey(), 10_000);
        let mut p = bet_params.clone();
        p.bet_seed = 900 + idx as u64;
        let b_pdas = bet_pdas(&maker.pubkey(), p.bet_seed);
        assert_eq!(
            env.svm.execute(
                &create_bet_ix(bad_mint, maker.pubkey(), &b_pdas, bad_ata, &p, None),
                &[&maker],
            ),
            Err(err_code(OpenBetSolanaError::UnsupportedMint))
        );

        let mut pp = pool_params.clone();
        pp.pool_seed = 900 + idx as u64;
        let p_pdas = pool_pdas(&creator.pubkey(), pp.pool_seed);
        assert_eq!(
            env.svm.execute(
                &create_pool_ix(bad_mint, creator.pubkey(), &p_pdas, &pp, None),
                &[&creator],
            ),
            Err(err_code(OpenBetSolanaError::UnsupportedMint))
        );
    }

    // All three supported collateral mints (SOL/wSOL, USDC, USDT) succeed.
    for (idx, good_mint) in [WSOL_MINT, allowed_usdc, allowed_usdt]
        .into_iter()
        .enumerate()
    {
        let good_ata = env.fresh_key();
        env.svm
            .add_token_account(good_ata, good_mint, maker.pubkey(), 10_000);
        let mut p = bet_params.clone();
        p.bet_seed = 100 + idx as u64;
        let b_pdas = bet_pdas(&maker.pubkey(), p.bet_seed);
        env.svm
            .execute(
                &create_bet_ix(good_mint, maker.pubkey(), &b_pdas, good_ata, &p, None),
                &[&maker],
            )
            .expect("supported mint accepted for CreateBet");

        let mut pp = pool_params.clone();
        pp.pool_seed = 100 + idx as u64;
        let p_pdas = pool_pdas(&creator.pubkey(), pp.pool_seed);
        env.svm
            .execute(
                &create_pool_ix(good_mint, creator.pubkey(), &p_pdas, &pp, None),
                &[&creator],
            )
            .expect("supported mint accepted for CreatePool");
    }
}
