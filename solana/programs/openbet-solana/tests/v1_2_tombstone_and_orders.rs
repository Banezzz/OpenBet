//! v1.2 tombstone closure, rent reclamation and partial-fill order tests.

mod common;

use borsh::BorshDeserialize;
use common::*;
use openbet_solana::{
    ed25519::{build_ed25519_instruction_for_signatures, format_order_invite_message},
    error::OpenBetSolanaError,
    instruction::OpenBetInstruction,
    state::{
        OptimisticArbiterSpec, OrderAccount, OrderFillAccount, ResolverSpec, BET_STATUS_CANCELLED,
        BET_STATUS_OPEN, BET_STATUS_RESOLVED, CLOSED_MARKET_TOMBSTONE_LEN, MARKET_KIND_CORE,
        MARKET_KIND_ORDER, MARKET_KIND_POOL, OUTCOME_VOID,
    },
};
use solana_program::{
    instruction::Instruction, program_error::ProgramError, pubkey::Pubkey, rent::Rent,
};

const NOW: i64 = 1_000_000;

fn err_code(error: OpenBetSolanaError) -> ProgramError {
    ProgramError::Custom(error as u32)
}

fn inline_single(witness: Pubkey, allow_early: bool) -> ResolverSpec {
    inline_config(vec![witness], 1, allow_early, false)
}

fn order_params(order_seed: u64, resolver: ResolverSpec) -> OrderParams {
    OrderParams {
        order_seed,
        gate_signer: Pubkey::default(),
        total_maker_stake: 100,
        total_taker_stake: 200,
        min_fill_amount: 25,
        max_fill_per_user: 100,
        fill_close_time: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 10_000,
        terms_hash: [7u8; 32],
        resolver,
    }
}

fn read_order(env: &Env, order: &Pubkey) -> OrderAccount {
    let data = &env.svm.account(order).expect("order exists").data;
    let mut slice = data.as_slice();
    OrderAccount::deserialize(&mut slice).expect("decode OrderAccount")
}

fn read_fill(env: &Env, fill: &Pubkey) -> OrderFillAccount {
    let data = &env.svm.account(fill).expect("fill exists").data;
    let mut slice = data.as_slice();
    OrderFillAccount::deserialize(&mut slice).expect("decode OrderFillAccount")
}

fn setup_order(params: &OrderParams, maker_funds: u64) -> (Env, TestKey, Pubkey, OrderPdas) {
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let maker_ata = env.fund_token_account(maker.pubkey(), maker_funds);
    let pdas = order_pdas(&maker.pubkey(), params.order_seed);
    env.svm
        .execute(
            &create_order_ix(env.mint, maker.pubkey(), &pdas, maker_ata, params, None),
            &[&maker],
        )
        .expect("create order");
    (env, maker, maker_ata, pdas)
}

fn bet_params(resolver: ResolverSpec) -> BetParams {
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

#[test]
fn close_bet_tombstone_anti_resurrection_and_tally_after_close() {
    let witness = TestKey::new(21);
    let maker = TestKey::new(11);
    let taker = TestKey::new(12);
    let mut env = Env::new();
    let maker_ata = env.fund_token_account(maker.pubkey(), 1_000);
    let taker_ata = env.fund_token_account(taker.pubkey(), 1_000);
    let pdas = bet_pdas(&maker.pubkey(), 1);
    let params = bet_params(inline_single(witness.pubkey(), true));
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

    let payer = TestKey::new(60);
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

    let dust_recipient = env.fund_token_account(maker.pubkey(), 0);
    let destination = TestKey::new(90);
    env.svm.add_system_account(destination.pubkey(), 1);
    assert_eq!(
        env.svm.execute(
            &close_bet_ix(
                maker.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                None,
            ),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::MarketPayoutsUnclaimed))
    );

    let maker_recipient = env.fund_token_account(maker.pubkey(), 0);
    env.svm
        .execute(
            &claim_bet_ix(maker.pubkey(), &pdas, env.mint, maker_recipient),
            &[&maker],
        )
        .expect("claim bet");
    assert_eq!(env.svm.token_amount(&maker_recipient), 1_000);

    // Unsolicited SPL dust is swept to the dust recipient.
    let attacker = TestKey::new(77);
    let attacker_ata = env.fund_token_account(attacker.pubkey(), 10);
    env.svm
        .execute(
            &spl_transfer_ix(attacker_ata, pdas.vault, attacker.pubkey(), 1),
            &[&attacker],
        )
        .expect("dust donation");

    let bet_lamports = env.svm.lamports(&pdas.bet);
    let vault_lamports = env.svm.lamports(&pdas.vault);
    let dest_before = env.svm.lamports(&destination.pubkey());
    env.svm
        .execute(
            &close_bet_ix(
                maker.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                None,
            ),
            &[&maker],
        )
        .expect("close bet");
    assert_eq!(env.svm.token_amount(&dust_recipient), 1);
    assert!(env.svm.account(&pdas.vault).is_none());
    let tombstone = env.svm.account(&pdas.bet).expect("tombstone exists");
    assert_eq!(tombstone.owner, openbet_solana::id());
    assert_eq!(tombstone.data.len(), CLOSED_MARKET_TOMBSTONE_LEN);
    assert_eq!(&tombstone.data[0..8], b"OBCLOSED");
    assert_eq!(tombstone.data[8], MARKET_KIND_CORE);
    let min_rent = Rent::default().minimum_balance(CLOSED_MARKET_TOMBSTONE_LEN);
    assert_eq!(tombstone.lamports, min_rent);
    assert_eq!(
        env.svm.lamports(&destination.pubkey()),
        dest_before + vault_lamports + bet_lamports - min_rent
    );

    // Anti-resurrection: the same (maker, bet_seed) PDA cannot be recreated.
    let maker_ata2 = env.fund_token_account(maker.pubkey(), 1_000);
    assert_eq!(
        env.svm.execute(
            &create_bet_ix(env.mint, maker.pubkey(), &pdas, maker_ata2, &params, None),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::InvalidPda))
    );

    // Third-party tally payer can close their tally after the bet tombstone.
    let tally_dest = TestKey::new(91);
    env.svm.add_system_account(tally_dest.pubkey(), 1);
    let tally_lamports = env.svm.lamports(&tally);
    env.svm
        .execute(
            &close_vote_tally_ix(payer.pubkey(), pdas.bet, tally, tally_dest.pubkey()),
            &[&payer],
        )
        .expect("close tally after tombstone");
    assert!(env.svm.account(&tally).is_none());
    assert_eq!(env.svm.lamports(&tally_dest.pubkey()), 1 + tally_lamports);
}

#[test]
fn close_pool_tracks_eligible_claims_and_tombstones_with_child_closes_after() {
    let witness = TestKey::new(21);
    let creator = TestKey::new(41);
    let mut env = Env::new();
    let pdas = pool_pdas(&creator.pubkey(), 7);
    let params = PoolParams {
        pool_seed: 7,
        gate_signer: Pubkey::default(),
        betting_close_time: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 10_000,
        num_outcomes: 2,
        max_stake_per_user: 0,
        terms_hash: [3u8; 32],
        resolver: inline_single(witness.pubkey(), true),
    };
    env.svm
        .execute(
            &create_pool_ix(env.mint, creator.pubkey(), &pdas, &params, None),
            &[&creator],
        )
        .expect("create pool");
    let winner = TestKey::new(51);
    let loser = TestKey::new(52);
    let winner_ata = env.fund_token_account(winner.pubkey(), 100);
    let loser_ata = env.fund_token_account(loser.pubkey(), 100);
    let (winner_pos, _) = position_pda(&pdas.pool, &winner.pubkey());
    let (loser_pos, _) = position_pda(&pdas.pool, &loser.pubkey());
    env.svm
        .execute(
            &place_bet_ix(
                winner.pubkey(),
                &pdas,
                winner_pos,
                env.mint,
                winner_ata,
                1,
                100,
                None,
                0,
                None,
                vec![],
            ),
            &[&winner],
        )
        .expect("winner bet");
    env.svm
        .execute(
            &place_bet_ix(
                loser.pubkey(),
                &pdas,
                loser_pos,
                env.mint,
                loser_ata,
                2,
                100,
                None,
                0,
                None,
                vec![],
            ),
            &[&loser],
        )
        .expect("loser bet");

    env.svm.advance(1_001);
    let payer = TestKey::new(60);
    let tally = tally_pda(&pdas.pool, 1).0;
    env.svm
        .execute(
            &record_witness_votes_ix(
                payer.pubkey(),
                pdas.pool,
                tally,
                2,
                1,
                None,
                vec![signer(witness.pubkey())],
            ),
            &[&payer, &witness],
        )
        .expect("vote");
    env.svm
        .execute(&resolve_pool_ix(pdas.pool, tally, 1), &[&payer])
        .expect("resolve pool");

    let pool_data = env.svm.account(&pdas.pool).unwrap().data.clone();
    assert_eq!(pool_data.len(), 1023);
    assert_eq!(
        u64::from_le_bytes(pool_data[1015..1023].try_into().unwrap()),
        0
    );

    let dust_recipient = env.fund_token_account(creator.pubkey(), 0);
    let destination = TestKey::new(90);
    env.svm.add_system_account(destination.pubkey(), 1);
    assert_eq!(
        env.svm.execute(
            &close_pool_ix(
                creator.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                None,
            ),
            &[&creator],
        ),
        Err(err_code(OpenBetSolanaError::MarketPayoutsUnclaimed))
    );

    let winner_recipient = env.fund_token_account(winner.pubkey(), 0);
    env.svm
        .execute(
            &claim_pool_ix(
                winner.pubkey(),
                &pdas,
                winner_pos,
                env.mint,
                winner_recipient,
            ),
            &[&winner],
        )
        .expect("claim winner");
    assert_eq!(env.svm.token_amount(&winner_recipient), 200);
    let pool_data = env.svm.account(&pdas.pool).unwrap().data.clone();
    assert_eq!(
        u64::from_le_bytes(pool_data[1015..1023].try_into().unwrap()),
        100
    );

    let attacker = TestKey::new(77);
    let attacker_ata = env.fund_token_account(attacker.pubkey(), 10);
    env.svm
        .execute(
            &spl_transfer_ix(attacker_ata, pdas.vault, attacker.pubkey(), 5),
            &[&attacker],
        )
        .expect("dust donation");
    let pool_lamports = env.svm.lamports(&pdas.pool);
    let vault_lamports = env.svm.lamports(&pdas.vault);
    let dest_before = env.svm.lamports(&destination.pubkey());
    env.svm
        .execute(
            &close_pool_ix(
                creator.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                None,
            ),
            &[&creator],
        )
        .expect("close pool");
    assert_eq!(env.svm.token_amount(&dust_recipient), 5);
    assert!(env.svm.account(&pdas.vault).is_none());
    let tombstone = env.svm.account(&pdas.pool).expect("tombstone exists");
    assert_eq!(tombstone.owner, openbet_solana::id());
    assert_eq!(tombstone.data.len(), CLOSED_MARKET_TOMBSTONE_LEN);
    assert_eq!(&tombstone.data[0..8], b"OBCLOSED");
    assert_eq!(tombstone.data[8], MARKET_KIND_POOL);
    let min_rent = Rent::default().minimum_balance(CLOSED_MARKET_TOMBSTONE_LEN);
    assert_eq!(tombstone.lamports, min_rent);
    assert_eq!(
        env.svm.lamports(&destination.pubkey()),
        dest_before + vault_lamports + pool_lamports - min_rent
    );

    // Losing bettor closes position in any order after the pool tombstone.
    let loser_dest = TestKey::new(92);
    env.svm.add_system_account(loser_dest.pubkey(), 1);
    let loser_lamports = env.svm.lamports(&loser_pos);
    env.svm
        .execute(
            &close_claimed_position_ix(loser.pubkey(), pdas.pool, loser_pos, loser_dest.pubkey()),
            &[&loser],
        )
        .expect("close loser after tombstone");
    assert!(env.svm.account(&loser_pos).is_none());
    assert_eq!(env.svm.lamports(&loser_dest.pubkey()), 1 + loser_lamports);

    let winner_dest = TestKey::new(94);
    env.svm.add_system_account(winner_dest.pubkey(), 1);
    env.svm
        .execute(
            &close_claimed_position_ix(
                winner.pubkey(),
                pdas.pool,
                winner_pos,
                winner_dest.pubkey(),
            ),
            &[&winner],
        )
        .expect("close claimed winner after tombstone");
    assert!(env.svm.account(&winner_pos).is_none());

    // Third-party tally payer closes their tally after the pool tombstone.
    let tally_dest = TestKey::new(93);
    env.svm.add_system_account(tally_dest.pubkey(), 1);
    env.svm
        .execute(
            &close_vote_tally_ix(payer.pubkey(), pdas.pool, tally, tally_dest.pubkey()),
            &[&payer],
        )
        .expect("close tally after tombstone");
    assert!(env.svm.account(&tally).is_none());

    // Anti-resurrection: cannot recreate the tombstoned pool PDA.
    let now = env.svm.unix_timestamp;
    let retry_params = PoolParams {
        betting_close_time: now + 1_000,
        expiry: now + 5_000,
        resolve_deadline: now + 10_000,
        ..params.clone()
    };
    assert_eq!(
        env.svm.execute(
            &create_pool_ix(env.mint, creator.pubkey(), &pdas, &retry_params, None),
            &[&creator],
        ),
        Err(err_code(OpenBetSolanaError::InvalidPda))
    );
}

#[test]
fn legacy_1015_pool_and_readonly_claim_pool_still_claim_without_tail() {
    let witness = TestKey::new(21);
    let creator = TestKey::new(41);
    let mut env = Env::new();
    let pdas = pool_pdas(&creator.pubkey(), 7);
    let params = PoolParams {
        pool_seed: 7,
        gate_signer: Pubkey::default(),
        betting_close_time: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 10_000,
        num_outcomes: 2,
        max_stake_per_user: 0,
        terms_hash: [3u8; 32],
        resolver: inline_single(witness.pubkey(), true),
    };
    env.svm
        .execute(
            &create_pool_ix(env.mint, creator.pubkey(), &pdas, &params, None),
            &[&creator],
        )
        .expect("create pool");
    let bettor = TestKey::new(51);
    let bettor_ata = env.fund_token_account(bettor.pubkey(), 100);
    let (position, _) = position_pda(&pdas.pool, &bettor.pubkey());
    env.svm
        .execute(
            &place_bet_ix(
                bettor.pubkey(),
                &pdas,
                position,
                env.mint,
                bettor_ata,
                1,
                100,
                None,
                0,
                None,
                vec![],
            ),
            &[&bettor],
        )
        .expect("place bet");
    env.svm.advance(1_001);
    let payer = TestKey::new(60);
    let tally = tally_pda(&pdas.pool, 1).0;
    env.svm
        .execute(
            &record_witness_votes_ix(
                payer.pubkey(),
                pdas.pool,
                tally,
                2,
                1,
                None,
                vec![signer(witness.pubkey())],
            ),
            &[&payer, &witness],
        )
        .expect("vote");
    env.svm
        .execute(&resolve_pool_ix(pdas.pool, tally, 1), &[&payer])
        .expect("resolve pool");

    // Shrink the pool account to its legacy v1.1 1015-byte size.
    let legacy_data = env.svm.account(&pdas.pool).unwrap().data[..1015].to_vec();
    env.svm.set_data(&pdas.pool, legacy_data);
    let recipient = env.fund_token_account(bettor.pubkey(), 0);
    let readonly_legacy_claim = Instruction {
        program_id: openbet_solana::id(),
        accounts: vec![
            signer(bettor.pubkey()),
            readonly(pdas.pool),
            writable(position),
            readonly(pdas.vault_auth),
            writable(pdas.vault),
            readonly(env.mint),
            writable(recipient),
            readonly(openbet_solana::token_utils::SPL_TOKEN_PROGRAM_ID),
        ],
        data: OpenBetInstruction::ClaimPool.pack(),
    };
    env.svm
        .execute(&readonly_legacy_claim, &[&bettor])
        .expect("legacy 1015 readonly pool claim");
    assert_eq!(env.svm.token_amount(&recipient), 100);
    assert_eq!(env.svm.account(&pdas.pool).unwrap().data.len(), 1015);
    let dust_recipient = env.fund_token_account(creator.pubkey(), 0);
    let destination = TestKey::new(90);
    env.svm.add_system_account(destination.pubkey(), 1);
    assert_eq!(
        env.svm.execute(
            &close_pool_ix(
                creator.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                None,
            ),
            &[&creator],
        ),
        Err(err_code(OpenBetSolanaError::MarketPayoutsUnclaimed))
    );
}

#[test]
fn v1_2_pool_rejects_readonly_claim_pool_preserving_close_pool() {
    let witness = TestKey::new(21);
    let creator = TestKey::new(41);
    let mut env = Env::new();
    let pdas = pool_pdas(&creator.pubkey(), 7);
    let params = PoolParams {
        pool_seed: 7,
        gate_signer: Pubkey::default(),
        betting_close_time: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 10_000,
        num_outcomes: 2,
        max_stake_per_user: 0,
        terms_hash: [3u8; 32],
        resolver: inline_single(witness.pubkey(), true),
    };
    env.svm
        .execute(
            &create_pool_ix(env.mint, creator.pubkey(), &pdas, &params, None),
            &[&creator],
        )
        .expect("create pool");
    let bettor = TestKey::new(51);
    let bettor_ata = env.fund_token_account(bettor.pubkey(), 100);
    let (position, _) = position_pda(&pdas.pool, &bettor.pubkey());
    env.svm
        .execute(
            &place_bet_ix(
                bettor.pubkey(),
                &pdas,
                position,
                env.mint,
                bettor_ata,
                1,
                100,
                None,
                0,
                None,
                vec![],
            ),
            &[&bettor],
        )
        .expect("place bet");
    env.svm.advance(1_001);
    let payer = TestKey::new(60);
    let tally = tally_pda(&pdas.pool, 1).0;
    env.svm
        .execute(
            &record_witness_votes_ix(
                payer.pubkey(),
                pdas.pool,
                tally,
                2,
                1,
                None,
                vec![signer(witness.pubkey())],
            ),
            &[&payer, &witness],
        )
        .expect("vote");
    env.svm
        .execute(&resolve_pool_ix(pdas.pool, tally, 1), &[&payer])
        .expect("resolve pool");
    let recipient = env.fund_token_account(bettor.pubkey(), 0);
    let readonly_claim = Instruction {
        program_id: openbet_solana::id(),
        accounts: vec![
            signer(bettor.pubkey()),
            readonly(pdas.pool),
            writable(position),
            readonly(pdas.vault_auth),
            writable(pdas.vault),
            readonly(env.mint),
            writable(recipient),
            readonly(openbet_solana::token_utils::SPL_TOKEN_PROGRAM_ID),
        ],
        data: OpenBetInstruction::ClaimPool.pack(),
    };
    assert_eq!(
        env.svm.execute(&readonly_claim, &[&bettor]),
        Err(err_code(OpenBetSolanaError::InvalidPda))
    );
    assert_eq!(env.svm.token_amount(&recipient), 0);
    let pool_data = env.svm.account(&pdas.pool).unwrap().data.clone();
    assert_eq!(pool_data.len(), 1023);
    assert_eq!(
        u64::from_le_bytes(pool_data[1015..1023].try_into().unwrap()),
        0
    );

    env.svm
        .execute(
            &claim_pool_ix(bettor.pubkey(), &pdas, position, env.mint, recipient),
            &[&bettor],
        )
        .expect("writable v1.2 pool claim");
    assert_eq!(env.svm.token_amount(&recipient), 100);
    let pool_data = env.svm.account(&pdas.pool).unwrap().data.clone();
    assert_eq!(
        u64::from_le_bytes(pool_data[1015..1023].try_into().unwrap()),
        100
    );

    let dust_recipient = env.fund_token_account(creator.pubkey(), 0);
    let destination = TestKey::new(90);
    env.svm.add_system_account(destination.pubkey(), 1);
    env.svm
        .execute(
            &close_pool_ix(
                creator.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                None,
            ),
            &[&creator],
        )
        .expect("close pool after claims");
    assert!(env.svm.account(&pdas.vault).is_none());
    let tombstone = env.svm.account(&pdas.pool).expect("pool tombstone exists");
    assert_eq!(tombstone.data.len(), CLOSED_MARKET_TOMBSTONE_LEN);
    assert_eq!(&tombstone.data[0..8], b"OBCLOSED");
    assert_eq!(tombstone.data[8], MARKET_KIND_POOL);
}

struct LockedCore {
    env: Env,
    maker: TestKey,
    pdas: BetPdas,
    opt: OptimisticPdas,
}

fn setup_locked_core_optimistic(arbiter: Pubkey) -> LockedCore {
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let taker = TestKey::new(12);
    let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
    let taker_ata = env.fund_token_account(taker.pubkey(), 10_000);
    let pdas = bet_pdas(&maker.pubkey(), 1);
    let resolver = optimistic_config(
        500,
        3_600,
        3_600,
        OptimisticArbiterSpec::Inline(vec![arbiter]),
        1,
        true,
        false,
    );
    let params = BetParams {
        resolve_deadline: NOW + 100_000,
        ..bet_params(resolver)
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
        pdas,
        opt,
    }
}

#[test]
fn close_optimistic_state_by_maker_redirects_rents_to_proposer_then_close_bet() {
    let arbiter = TestKey::new(31);
    let mut world = setup_locked_core_optimistic(arbiter.pubkey());
    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);
    world
        .env
        .svm
        .execute(
            &propose_optimistic_outcome_ix(
                proposer.pubkey(),
                world.pdas.bet,
                &world.opt,
                world.env.mint,
                proposer_ata,
                1,
                1,
            ),
            &[&proposer],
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

    let dust_recipient = world.env.fund_token_account(world.maker.pubkey(), 0);
    let destination = TestKey::new(90);
    world.env.svm.add_system_account(destination.pubkey(), 1);

    let maker_recipient = world.env.fund_token_account(world.maker.pubkey(), 0);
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
        .expect("maker claim");
    assert_eq!(world.env.svm.token_amount(&maker_recipient), 1_000);

    // Main close blocked until optimistic state is closed.
    assert_eq!(
        world.env.svm.execute(
            &close_bet_ix(
                world.maker.pubkey(),
                &world.pdas,
                world.env.mint,
                dust_recipient,
                destination.pubkey(),
                Some(world.opt.state),
            ),
            &[&world.maker],
        ),
        Err(err_code(OpenBetSolanaError::OptimisticBondsUnclaimed))
    );

    let proposer_recipient = world.env.fund_token_account(proposer.pubkey(), 0);
    world
        .env
        .svm
        .execute(
            &claim_optimistic_bond_ix(
                proposer.pubkey(),
                world.pdas.bet,
                &world.opt,
                world.env.mint,
                proposer_recipient,
                1,
            ),
            &[&proposer],
        )
        .expect("proposer claims bond");
    assert_eq!(world.env.svm.token_amount(&proposer_recipient), 500);
    assert_eq!(
        world.env.svm.execute(
            &close_bet_ix(
                world.maker.pubkey(),
                &world.pdas,
                world.env.mint,
                dust_recipient,
                destination.pubkey(),
                Some(world.opt.state),
            ),
            &[&world.maker],
        ),
        Err(err_code(OpenBetSolanaError::OptimisticNotFinalized))
    );

    // Maker (not proposer) closes the optimistic state, sending rents to proposer.
    let proposer_lamports = world.env.svm.lamports(&proposer.pubkey());
    let state_lamports = world.env.svm.lamports(&world.opt.state);
    let vault_lamports = world.env.svm.lamports(&world.opt.vault);
    world
        .env
        .svm
        .execute(
            &close_optimistic_state_ix(
                world.maker.pubkey(),
                world.pdas.bet,
                &world.opt,
                world.env.mint,
                dust_recipient,
                proposer.pubkey(),
                1,
            ),
            &[&world.maker],
        )
        .expect("maker closes optimistic state to proposer");
    assert!(world.env.svm.account(&world.opt.state).is_none());
    assert!(world.env.svm.account(&world.opt.vault).is_none());
    assert_eq!(
        world.env.svm.lamports(&proposer.pubkey()),
        proposer_lamports + state_lamports + vault_lamports
    );

    // Now the main bet can be closed and tombstoned.
    world
        .env
        .svm
        .execute(
            &close_bet_ix(
                world.maker.pubkey(),
                &world.pdas,
                world.env.mint,
                dust_recipient,
                destination.pubkey(),
                Some(world.opt.state),
            ),
            &[&world.maker],
        )
        .expect("close bet after optimistic state closed");
    let tombstone = world.env.svm.account(&world.pdas.bet).unwrap();
    assert_eq!(tombstone.data.len(), CLOSED_MARKET_TOMBSTONE_LEN);
    assert_eq!(&tombstone.data[0..8], b"OBCLOSED");
    assert_eq!(tombstone.data[8], MARKET_KIND_CORE);
}

#[test]
fn order_partial_fill_maker_wins_claim_tombstone_and_close_fill_after() {
    let witness = TestKey::new(31);
    let params = order_params(1, inline_single(witness.pubkey(), true));
    let (mut env, maker, _maker_ata, pdas) = setup_order(&params, 1_000);
    assert_eq!(env.svm.token_amount(&pdas.vault), 100);
    let order = read_order(&env, &pdas.order);
    assert_eq!(order.status, BET_STATUS_OPEN);
    assert_eq!(order.total_maker_stake, 100);
    assert_eq!(order.total_taker_stake, 200);

    let filler1 = TestKey::new(51);
    let filler1_ata = env.fund_token_account(filler1.pubkey(), 500);
    let (fill_pda, fill_bump) = order_fill_pda(&pdas.order, &filler1.pubkey());
    env.svm
        .execute(
            &fill_order_ix(
                filler1.pubkey(),
                &pdas,
                fill_pda,
                env.mint,
                filler1_ata,
                50,
                Some(0),
                0,
                None,
                vec![],
            ),
            &[&filler1],
        )
        .expect("fill 50");
    let order = read_order(&env, &pdas.order);
    assert_eq!(order.filled_taker_stake, 50);
    assert_eq!(order.matched_maker_stake, 25);
    assert_eq!(order.filler_count, 1);
    let fill = read_fill(&env, &fill_pda);
    assert_eq!(fill.bump, fill_bump);
    assert_eq!(fill.taker_stake, 50);
    assert_eq!(fill.matched_maker_stake, 25);
    assert_eq!(env.svm.token_amount(&pdas.vault), 150);

    // CAS mismatch, BelowMinFill, per-user cap and total capacity errors.
    assert_eq!(
        env.svm.execute(
            &fill_order_ix(
                filler1.pubkey(),
                &pdas,
                fill_pda,
                env.mint,
                filler1_ata,
                25,
                Some(0),
                0,
                None,
                vec![],
            ),
            &[&filler1],
        ),
        Err(err_code(OpenBetSolanaError::CasStakeMismatch))
    );
    assert_eq!(
        env.svm.execute(
            &fill_order_ix(
                filler1.pubkey(),
                &pdas,
                fill_pda,
                env.mint,
                filler1_ata,
                24,
                Some(50),
                0,
                None,
                vec![],
            ),
            &[&filler1],
        ),
        Err(err_code(OpenBetSolanaError::BelowMinFill))
    );
    assert_eq!(
        env.svm.execute(
            &fill_order_ix(
                filler1.pubkey(),
                &pdas,
                fill_pda,
                env.mint,
                filler1_ata,
                51,
                Some(50),
                0,
                None,
                vec![],
            ),
            &[&filler1],
        ),
        Err(err_code(OpenBetSolanaError::OrderCapacityExceeded))
    );
    let filler2 = TestKey::new(52);
    let filler2_ata = env.fund_token_account(filler2.pubkey(), 500);
    let (fill2_pda, _) = order_fill_pda(&pdas.order, &filler2.pubkey());
    assert_eq!(
        env.svm.execute(
            &fill_order_ix(
                filler2.pubkey(),
                &pdas,
                fill2_pda,
                env.mint,
                filler2_ata,
                151,
                Some(0),
                0,
                None,
                vec![],
            ),
            &[&filler2],
        ),
        Err(err_code(OpenBetSolanaError::OrderCapacityExceeded))
    );

    let maker_recipient = env.fund_token_account(maker.pubkey(), 0);
    assert_eq!(
        env.svm.execute(
            &cancel_order_ix(maker.pubkey(), &pdas, env.mint, maker_recipient),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::OrderAlreadyFilled))
    );

    // Advance to fill_close_time, vote MakerWins and resolve.
    env.svm.advance(1_001);
    let payer = TestKey::new(60);
    let tally = tally_pda(&pdas.order, 1).0;
    env.svm
        .execute(
            &record_witness_votes_ix(
                payer.pubkey(),
                pdas.order,
                tally,
                MARKET_KIND_ORDER,
                1,
                None,
                vec![signer(witness.pubkey())],
            ),
            &[&payer, &witness],
        )
        .expect("order vote");
    env.svm
        .execute(&resolve_order_ix(pdas.order, tally, 1), &[&payer])
        .expect("resolve order");
    let order = read_order(&env, &pdas.order);
    assert_eq!(order.status, BET_STATUS_RESOLVED);
    assert_eq!(order.final_outcome, 1);

    let filler_recipient = env.fund_token_account(filler1.pubkey(), 0);
    assert_eq!(
        env.svm.execute(
            &claim_order_ix(
                filler1.pubkey(),
                &pdas,
                env.mint,
                filler_recipient,
                Some(fill_pda),
            ),
            &[&filler1],
        ),
        Err(err_code(OpenBetSolanaError::NothingToClaim))
    );

    let dust_recipient = env.fund_token_account(maker.pubkey(), 0);
    let destination = TestKey::new(90);
    env.svm.add_system_account(destination.pubkey(), 1);
    assert_eq!(
        env.svm.execute(
            &close_order_ix(
                maker.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                None,
            ),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::MarketPayoutsUnclaimed))
    );

    env.svm
        .execute(
            &claim_order_ix(maker.pubkey(), &pdas, env.mint, maker_recipient, None),
            &[&maker],
        )
        .expect("maker claim");
    assert_eq!(env.svm.token_amount(&maker_recipient), 150);
    let order = read_order(&env, &pdas.order);
    assert!(order.maker_claimed);
    assert!(order.unmatched_withdrawn);

    let attacker = TestKey::new(77);
    let attacker_ata = env.fund_token_account(attacker.pubkey(), 10);
    env.svm
        .execute(
            &spl_transfer_ix(attacker_ata, pdas.vault, attacker.pubkey(), 1),
            &[&attacker],
        )
        .expect("dust donation");
    let order_lamports = env.svm.lamports(&pdas.order);
    let vault_lamports = env.svm.lamports(&pdas.vault);
    let dest_before = env.svm.lamports(&destination.pubkey());
    env.svm
        .execute(
            &close_order_ix(
                maker.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                None,
            ),
            &[&maker],
        )
        .expect("close order");
    assert_eq!(env.svm.token_amount(&dust_recipient), 1);
    assert!(env.svm.account(&pdas.vault).is_none());
    let tombstone = env.svm.account(&pdas.order).expect("order tombstone");
    assert_eq!(tombstone.owner, openbet_solana::id());
    assert_eq!(tombstone.data.len(), CLOSED_MARKET_TOMBSTONE_LEN);
    assert_eq!(&tombstone.data[0..8], b"OBCLOSED");
    assert_eq!(tombstone.data[8], MARKET_KIND_ORDER);
    let min_rent = Rent::default().minimum_balance(CLOSED_MARKET_TOMBSTONE_LEN);
    assert_eq!(tombstone.lamports, min_rent);
    assert_eq!(
        env.svm.lamports(&destination.pubkey()),
        dest_before + vault_lamports + order_lamports - min_rent
    );

    // Filler closes OrderFillAccount after the order tombstone even though
    // `fill.claimed` is false (MakerWins yields zero filler payout).
    let fill_dest = TestKey::new(91);
    env.svm.add_system_account(fill_dest.pubkey(), 1);
    let fill_lamports = env.svm.lamports(&fill_pda);
    env.svm
        .execute(
            &close_order_fill_ix(filler1.pubkey(), pdas.order, fill_pda, fill_dest.pubkey()),
            &[&filler1],
        )
        .expect("close fill after tombstone");
    assert!(env.svm.account(&fill_pda).is_none());
    assert_eq!(env.svm.lamports(&fill_dest.pubkey()), 1 + fill_lamports);

    let now = env.svm.unix_timestamp;
    let retry_params = OrderParams {
        fill_close_time: now + 1_000,
        expiry: now + 5_000,
        resolve_deadline: now + 10_000,
        ..params.clone()
    };
    let maker_ata2 = env.fund_token_account(maker.pubkey(), 1_000);
    assert_eq!(
        env.svm.execute(
            &create_order_ix(
                env.mint,
                maker.pubkey(),
                &pdas,
                maker_ata2,
                &retry_params,
                None,
            ),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::InvalidPda))
    );
}

#[test]
fn order_withdraw_unmatched_takers_win_claims_and_close_gating() {
    let witness = TestKey::new(31);
    let params = OrderParams {
        max_fill_per_user: 0,
        ..order_params(2, inline_single(witness.pubkey(), true))
    };
    let (mut env, maker, _maker_ata, pdas) = setup_order(&params, 1_000);
    let filler = TestKey::new(51);
    let filler_ata = env.fund_token_account(filler.pubkey(), 100);
    let (fill_pda, _) = order_fill_pda(&pdas.order, &filler.pubkey());
    env.svm
        .execute(
            &fill_order_ix(
                filler.pubkey(),
                &pdas,
                fill_pda,
                env.mint,
                filler_ata,
                50,
                Some(0),
                0,
                None,
                vec![],
            ),
            &[&filler],
        )
        .expect("fill 50");

    let maker_recipient = env.fund_token_account(maker.pubkey(), 0);
    assert_eq!(
        env.svm.execute(
            &withdraw_unmatched_order_ix(maker.pubkey(), &pdas, env.mint, maker_recipient),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::BettingNotClosed))
    );
    env.svm.advance(1_001);
    env.svm
        .execute(
            &withdraw_unmatched_order_ix(maker.pubkey(), &pdas, env.mint, maker_recipient),
            &[&maker],
        )
        .expect("withdraw unmatched");
    assert_eq!(env.svm.token_amount(&maker_recipient), 75);
    assert_eq!(env.svm.token_amount(&pdas.vault), 75);
    assert_eq!(
        env.svm.execute(
            &withdraw_unmatched_order_ix(maker.pubkey(), &pdas, env.mint, maker_recipient),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::AlreadyClaimed))
    );

    let payer = TestKey::new(60);
    let tally = tally_pda(&pdas.order, 2).0;
    env.svm
        .execute(
            &record_witness_votes_ix(
                payer.pubkey(),
                pdas.order,
                tally,
                MARKET_KIND_ORDER,
                2,
                None,
                vec![signer(witness.pubkey())],
            ),
            &[&payer, &witness],
        )
        .expect("order vote");
    env.svm
        .execute(&resolve_order_ix(pdas.order, tally, 2), &[&payer])
        .expect("resolve takers win");
    assert_eq!(read_order(&env, &pdas.order).final_outcome, 2);

    let dust_recipient = env.fund_token_account(maker.pubkey(), 0);
    let destination = TestKey::new(90);
    env.svm.add_system_account(destination.pubkey(), 1);
    assert_eq!(
        env.svm.execute(
            &close_order_ix(
                maker.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                None,
            ),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::MarketPayoutsUnclaimed))
    );
    assert_eq!(
        env.svm.execute(
            &claim_order_ix(maker.pubkey(), &pdas, env.mint, maker_recipient, None),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::NothingToClaim))
    );

    let filler_recipient = env.fund_token_account(filler.pubkey(), 0);
    env.svm
        .execute(
            &claim_order_ix(
                filler.pubkey(),
                &pdas,
                env.mint,
                filler_recipient,
                Some(fill_pda),
            ),
            &[&filler],
        )
        .expect("filler claim");
    assert_eq!(env.svm.token_amount(&filler_recipient), 75);
    assert_eq!(read_order(&env, &pdas.order).claimed_filler_stake, 50);

    env.svm
        .execute(
            &close_order_ix(
                maker.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                None,
            ),
            &[&maker],
        )
        .expect("close order after all claims");
    assert_eq!(
        env.svm.account(&pdas.order).unwrap().data.len(),
        CLOSED_MARKET_TOMBSTONE_LEN
    );
}

#[test]
fn order_cancel_void_unmatched_and_timeout_paths() {
    let witness = TestKey::new(31);

    // --- CancelOrder withdraws full maker stake and permits CloseOrder ---
    let cancel_params = order_params(3, inline_single(witness.pubkey(), true));
    let (mut env, maker, _maker_ata, pdas) = setup_order(&cancel_params, 1_000);
    let maker_recipient = env.fund_token_account(maker.pubkey(), 0);
    env.svm
        .execute(
            &cancel_order_ix(maker.pubkey(), &pdas, env.mint, maker_recipient),
            &[&maker],
        )
        .expect("cancel order");
    assert_eq!(env.svm.token_amount(&maker_recipient), 100);
    let order = read_order(&env, &pdas.order);
    assert_eq!(order.status, BET_STATUS_CANCELLED);
    assert!(order.maker_claimed);
    let dust_recipient = env.fund_token_account(maker.pubkey(), 0);
    let destination = TestKey::new(90);
    env.svm.add_system_account(destination.pubkey(), 1);
    env.svm
        .execute(
            &close_order_ix(
                maker.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                None,
            ),
            &[&maker],
        )
        .expect("close cancelled order");
    assert_eq!(
        env.svm.account(&pdas.order).unwrap().data.len(),
        CLOSED_MARKET_TOMBSTONE_LEN
    );

    // --- VoidUnmatchedOrder after fill_close_time, claim and close ---
    let void_params = order_params(4, inline_single(witness.pubkey(), true));
    let (mut env, maker, _maker_ata, pdas) = setup_order(&void_params, 1_000);
    let payer = TestKey::new(60);
    assert_eq!(
        env.svm
            .execute(&void_unmatched_order_ix(pdas.order), &[&payer]),
        Err(err_code(OpenBetSolanaError::BettingNotClosed))
    );
    env.svm.advance(1_001);
    env.svm
        .execute(&void_unmatched_order_ix(pdas.order), &[&payer])
        .expect("void unmatched");
    let order = read_order(&env, &pdas.order);
    assert_eq!(order.status, BET_STATUS_RESOLVED);
    assert_eq!(order.final_outcome, OUTCOME_VOID);
    let dust_recipient = env.fund_token_account(maker.pubkey(), 0);
    let destination = TestKey::new(90);
    env.svm.add_system_account(destination.pubkey(), 1);
    assert_eq!(
        env.svm.execute(
            &close_order_ix(
                maker.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                None,
            ),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::MarketPayoutsUnclaimed))
    );
    let maker_recipient = env.fund_token_account(maker.pubkey(), 0);
    env.svm
        .execute(
            &claim_order_ix(maker.pubkey(), &pdas, env.mint, maker_recipient, None),
            &[&maker],
        )
        .expect("void maker claim");
    assert_eq!(env.svm.token_amount(&maker_recipient), 100);
    env.svm
        .execute(
            &close_order_ix(
                maker.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                None,
            ),
            &[&maker],
        )
        .expect("close voided order");

    // --- TriggerTimeoutVoidOrder past resolve_deadline ---
    let timeout_params = order_params(5, inline_single(witness.pubkey(), true));
    let (mut env, _maker, _maker_ata, pdas) = setup_order(&timeout_params, 1_000);
    let payer = TestKey::new(60);
    assert_eq!(
        env.svm
            .execute(&trigger_timeout_void_order_ix(pdas.order), &[&payer]),
        Err(err_code(OpenBetSolanaError::ResolveDeadlineNotReached))
    );
    env.svm.advance(timeout_params.resolve_deadline - NOW + 1);
    env.svm
        .execute(&trigger_timeout_void_order_ix(pdas.order), &[&payer])
        .expect("timeout void order");
    let order = read_order(&env, &pdas.order);
    assert_eq!(order.status, BET_STATUS_RESOLVED);
    assert_eq!(order.final_outcome, OUTCOME_VOID);
}

#[test]
fn order_invite_gate_supports_direct_signer_and_ed25519() {
    let witness = TestKey::new(31);
    let gate = TestKey::new(41);
    let params = OrderParams {
        gate_signer: gate.pubkey(),
        max_fill_per_user: 0,
        ..order_params(6, inline_single(witness.pubkey(), true))
    };
    let (mut env, _maker, _maker_ata, pdas) = setup_order(&params, 1_000);
    let filler = TestKey::new(51);
    let filler_ata = env.fund_token_account(filler.pubkey(), 500);
    let (fill_pda, _) = order_fill_pda(&pdas.order, &filler.pubkey());
    let gate_deadline = NOW + 500;

    // No gate proof -> UnauthorizedCaller.
    assert_eq!(
        env.svm.execute(
            &fill_order_ix(
                filler.pubkey(),
                &pdas,
                fill_pda,
                env.mint,
                filler_ata,
                50,
                Some(0),
                gate_deadline,
                None,
                vec![],
            ),
            &[&filler],
        ),
        Err(err_code(OpenBetSolanaError::UnauthorizedCaller))
    );

    // Direct gate signer.
    env.svm
        .execute(
            &fill_order_ix(
                filler.pubkey(),
                &pdas,
                fill_pda,
                env.mint,
                filler_ata,
                50,
                Some(0),
                gate_deadline,
                None,
                vec![signer(gate.pubkey())],
            ),
            &[&filler, &gate],
        )
        .expect("direct gated fill");

    // Off-chain Ed25519 OrderInvite signature.
    let order = read_order(&env, &pdas.order);
    let message = format_order_invite_message(
        &openbet_solana::id(),
        &pdas.order,
        order.created_slot,
        &filler.pubkey(),
        gate_deadline,
    );
    let ed_ix = build_ed25519_instruction_for_signatures(
        &[(gate.pubkey(), gate.sign(message.as_bytes()))],
        message.as_bytes(),
    );
    let fill_ix = fill_order_ix(
        filler.pubkey(),
        &pdas,
        fill_pda,
        env.mint,
        filler_ata,
        50,
        Some(50),
        gate_deadline,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    env.svm
        .execute_tx(&[ed_ix, fill_ix], &[&filler])
        .expect("ed25519 gated fill");
    assert_eq!(read_order(&env, &pdas.order).filled_taker_stake, 100);
}

#[test]
fn order_forbid_staked_witness_checks_maker_and_order_fill_proof() {
    let filler_witness = TestKey::new(51);
    let clean_witness = TestKey::new(32);
    let resolver = inline_config(
        vec![filler_witness.pubkey(), clean_witness.pubkey()],
        1,
        true,
        true,
    );
    let params = order_params(7, resolver);
    let (mut env, _maker, _maker_ata, pdas) = setup_order(&params, 1_000);
    let filler_ata = env.fund_token_account(filler_witness.pubkey(), 100);
    let (fill_pda, _) = order_fill_pda(&pdas.order, &filler_witness.pubkey());
    env.svm
        .execute(
            &fill_order_ix(
                filler_witness.pubkey(),
                &pdas,
                fill_pda,
                env.mint,
                filler_ata,
                50,
                Some(0),
                0,
                None,
                vec![],
            ),
            &[&filler_witness],
        )
        .expect("fill");
    env.svm.advance(1_001);

    let payer = TestKey::new(60);
    let tally = tally_pda(&pdas.order, 1).0;
    // Staked filler witness is rejected even with a fill proof.
    assert_eq!(
        env.svm.execute(
            &record_witness_votes_ix(
                payer.pubkey(),
                pdas.order,
                tally,
                MARKET_KIND_ORDER,
                1,
                None,
                vec![signer(filler_witness.pubkey()), readonly(fill_pda)],
            ),
            &[&payer, &filler_witness],
        ),
        Err(err_code(OpenBetSolanaError::StakedWitnessForbidden))
    );
    // Clean witness with an empty fill PDA proof is accepted.
    let (clean_fill_pda, _) = order_fill_pda(&pdas.order, &clean_witness.pubkey());
    env.svm
        .execute(
            &record_witness_votes_ix(
                payer.pubkey(),
                pdas.order,
                tally,
                MARKET_KIND_ORDER,
                1,
                None,
                vec![signer(clean_witness.pubkey()), readonly(clean_fill_pda)],
            ),
            &[&payer, &clean_witness],
        )
        .expect("clean order witness vote");
    assert!(env.svm.account(&tally).is_some());
}

#[test]
fn order_optimistic_bond_propose_resolve_and_close_optimistic_state_by_maker() {
    let arbiter = TestKey::new(31);
    let resolver = optimistic_config(
        200,
        3_600,
        3_600,
        OptimisticArbiterSpec::Inline(vec![arbiter.pubkey()]),
        1,
        true,
        false,
    );
    let params = OrderParams {
        resolve_deadline: NOW + 100_000,
        ..order_params(8, resolver)
    };
    let (mut env, maker, _maker_ata, pdas) = setup_order(&params, 1_000);
    let filler = TestKey::new(51);
    let filler_ata = env.fund_token_account(filler.pubkey(), 100);
    let (fill_pda, _) = order_fill_pda(&pdas.order, &filler.pubkey());
    env.svm
        .execute(
            &fill_order_ix(
                filler.pubkey(),
                &pdas,
                fill_pda,
                env.mint,
                filler_ata,
                50,
                Some(0),
                0,
                None,
                vec![],
            ),
            &[&filler],
        )
        .expect("fill");
    env.svm.advance(1_001);

    let opt = optimistic_pdas(&pdas.order);
    let proposer = TestKey::new(21);
    let proposer_ata = env.fund_token_account(proposer.pubkey(), 1_000);
    env.svm
        .execute(
            &propose_optimistic_outcome_ix(
                proposer.pubkey(),
                pdas.order,
                &opt,
                env.mint,
                proposer_ata,
                MARKET_KIND_ORDER,
                1,
            ),
            &[&proposer],
        )
        .expect("propose on order");
    env.svm.advance(3_601);
    env.svm
        .execute(&resolve_order_ix(pdas.order, opt.state, 1), &[&proposer])
        .expect("resolve order via optimistic");

    let proposer_recipient = env.fund_token_account(proposer.pubkey(), 0);
    env.svm
        .execute(
            &claim_optimistic_bond_ix(
                proposer.pubkey(),
                pdas.order,
                &opt,
                env.mint,
                proposer_recipient,
                MARKET_KIND_ORDER,
            ),
            &[&proposer],
        )
        .expect("claim optimistic bond");
    assert_eq!(env.svm.token_amount(&proposer_recipient), 200);

    let maker_recipient = env.fund_token_account(maker.pubkey(), 0);
    env.svm
        .execute(
            &claim_order_ix(maker.pubkey(), &pdas, env.mint, maker_recipient, None),
            &[&maker],
        )
        .expect("maker claim");
    assert_eq!(env.svm.token_amount(&maker_recipient), 150);

    let dust_recipient = env.fund_token_account(maker.pubkey(), 0);
    let destination = TestKey::new(90);
    env.svm.add_system_account(destination.pubkey(), 1);
    assert_eq!(
        env.svm.execute(
            &close_order_ix(
                maker.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                Some(opt.state),
            ),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::OptimisticNotFinalized))
    );

    let proposer_lamports = env.svm.lamports(&proposer.pubkey());
    let state_lamports = env.svm.lamports(&opt.state);
    let vault_lamports = env.svm.lamports(&opt.vault);
    env.svm
        .execute(
            &close_optimistic_state_ix(
                maker.pubkey(),
                pdas.order,
                &opt,
                env.mint,
                dust_recipient,
                proposer.pubkey(),
                MARKET_KIND_ORDER,
            ),
            &[&maker],
        )
        .expect("close optimistic state on order");
    assert_eq!(
        env.svm.lamports(&proposer.pubkey()),
        proposer_lamports + state_lamports + vault_lamports
    );

    env.svm
        .execute(
            &close_order_ix(
                maker.pubkey(),
                &pdas,
                env.mint,
                dust_recipient,
                destination.pubkey(),
                Some(opt.state),
            ),
            &[&maker],
        )
        .expect("close order after optimistic state closed");
    assert_eq!(
        env.svm.account(&pdas.order).unwrap().data.len(),
        CLOSED_MARKET_TOMBSTONE_LEN
    );
}

#[test]
fn close_optimistic_tally_after_tombstoned_main_market() {
    let arbiter = TestKey::new(31);
    let mut world = setup_locked_core_optimistic(arbiter.pubkey());
    let taker = TestKey::new(12);
    let proposer = TestKey::new(21);
    let proposer_ata = world.env.fund_token_account(proposer.pubkey(), 1_000);
    world
        .env
        .svm
        .execute(
            &propose_optimistic_outcome_ix(
                proposer.pubkey(),
                world.pdas.bet,
                &world.opt,
                world.env.mint,
                proposer_ata,
                1,
                1,
            ),
            &[&proposer],
        )
        .expect("propose");
    let challenger = TestKey::new(22);
    let challenger_ata = world.env.fund_token_account(challenger.pubkey(), 1_000);
    world
        .env
        .svm
        .execute(
            &challenge_optimistic_outcome_ix(
                challenger.pubkey(),
                world.pdas.bet,
                &world.opt,
                world.env.mint,
                challenger_ata,
                1,
            ),
            &[&challenger],
        )
        .expect("challenge");

    let payer = TestKey::new(60);
    let tally = optimistic_tally_pda(&world.pdas.bet, 2, false).0;
    world
        .env
        .svm
        .execute(
            &record_arbitrate_votes_ix(
                payer.pubkey(),
                world.pdas.bet,
                world.opt.state,
                tally,
                1,
                2,
                false,
                None,
                vec![signer(arbiter.pubkey())],
            ),
            &[&payer, &arbiter],
        )
        .expect("arbiter vote");
    world
        .env
        .svm
        .execute(
            &arbitrate_optimistic_outcome_ix(world.pdas.bet, world.opt.state, tally, 1, 2, false),
            &[&payer],
        )
        .expect("arbitrate");
    world
        .env
        .svm
        .execute(
            &resolve_bet_ix(world.pdas.bet, world.opt.state, 2),
            &[&payer],
        )
        .expect("resolve");

    let taker_recipient = world.env.fund_token_account(taker.pubkey(), 0);
    world
        .env
        .svm
        .execute(
            &claim_bet_ix(taker.pubkey(), &world.pdas, world.env.mint, taker_recipient),
            &[&taker],
        )
        .expect("taker claim");
    let challenger_recipient = world.env.fund_token_account(challenger.pubkey(), 0);
    world
        .env
        .svm
        .execute(
            &claim_optimistic_bond_ix(
                challenger.pubkey(),
                world.pdas.bet,
                &world.opt,
                world.env.mint,
                challenger_recipient,
                1,
            ),
            &[&challenger],
        )
        .expect("challenger claims pot");

    let dust_recipient = world.env.fund_token_account(proposer.pubkey(), 0);
    let destination = TestKey::new(90);
    world.env.svm.add_system_account(destination.pubkey(), 1);
    world
        .env
        .svm
        .execute(
            &close_optimistic_state_ix(
                proposer.pubkey(),
                world.pdas.bet,
                &world.opt,
                world.env.mint,
                dust_recipient,
                destination.pubkey(),
                1,
            ),
            &[&proposer],
        )
        .expect("close optimistic state");
    world
        .env
        .svm
        .execute(
            &close_bet_ix(
                world.maker.pubkey(),
                &world.pdas,
                world.env.mint,
                dust_recipient,
                destination.pubkey(),
                Some(world.opt.state),
            ),
            &[&world.maker],
        )
        .expect("close bet");
    assert_eq!(
        world.env.svm.account(&world.pdas.bet).unwrap().data.len(),
        CLOSED_MARKET_TOMBSTONE_LEN
    );

    let tally_dest = TestKey::new(91);
    world.env.svm.add_system_account(tally_dest.pubkey(), 1);
    let tally_lamports = world.env.svm.lamports(&tally);
    world
        .env
        .svm
        .execute(
            &close_optimistic_tally_ix(
                payer.pubkey(),
                world.pdas.bet,
                world.opt.state,
                tally,
                tally_dest.pubkey(),
                1,
                2,
                false,
            ),
            &[&payer],
        )
        .expect("close optimistic tally after tombstone");
    assert!(world.env.svm.account(&tally).is_none());
    assert_eq!(
        world.env.svm.lamports(&tally_dest.pubkey()),
        1 + tally_lamports
    );
}
