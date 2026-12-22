//! Cross-market replay protection and `proptest` pool payout invariants.

mod common;

use std::collections::BTreeMap;

use common::*;
use openbet_solana::{
    ed25519::{build_ed25519_instruction_for_signatures, format_witness_vote_message},
    error::OpenBetSolanaError,
    state::ResolverSpec,
};
use proptest::prelude::*;
use solana_program::{program_error::ProgramError, pubkey::Pubkey};

const NOW: i64 = 1_000_000;
const BETTING_CLOSE: i64 = NOW + 1_000;
const EXPIRY: i64 = NOW + 5_000;
const RESOLVE_DEADLINE: i64 = NOW + 20_000;

fn err_code(error: OpenBetSolanaError) -> ProgramError {
    ProgramError::Custom(error as u32)
}

// ---------------------------------------------------------------------------
// Cross-market replay protection
// ---------------------------------------------------------------------------

struct ReplayWorld {
    env: Env,
    maker: TestKey,
    taker: TestKey,
    creator: TestKey,
    bet: BetPdas,
    pool: PoolPdas,
    bet_created_slot: u64,
    pool_created_slot: u64,
    witness: TestKey,
}

fn setup_replay_world() -> ReplayWorld {
    let mut env = Env::new();
    let witness = TestKey::new(100);
    let maker = TestKey::new(11);
    let taker = TestKey::new(12);
    let creator = TestKey::new(41);
    let resolver = inline_config(vec![witness.pubkey()], 1, true, false);

    let maker_ata = env.fund_token_account(maker.pubkey(), 1_000);
    let taker_ata = env.fund_token_account(taker.pubkey(), 1_000);
    let bet = bet_pdas(&maker.pubkey(), 5);
    let bet_params = BetParams {
        bet_seed: 5,
        designated_taker: taker.pubkey(),
        maker_stake: 300,
        taker_stake: 700,
        accept_deadline: NOW + 1_000,
        expiry: EXPIRY,
        resolve_deadline: RESOLVE_DEADLINE,
        terms_hash: [1u8; 32],
        resolver: resolver.clone(),
    };
    env.svm
        .execute(
            &create_bet_ix(env.mint, maker.pubkey(), &bet, maker_ata, &bet_params, None),
            &[&maker],
        )
        .expect("create core bet");
    env.svm
        .execute(
            &accept_bet_ix(taker.pubkey(), &bet, env.mint, taker_ata),
            &[&taker],
        )
        .expect("accept core bet");

    let pool = pool_pdas(&creator.pubkey(), 7);
    let pool_params = PoolParams {
        pool_seed: 7,
        gate_signer: Pubkey::default(),
        betting_close_time: BETTING_CLOSE,
        expiry: EXPIRY,
        resolve_deadline: RESOLVE_DEADLINE,
        num_outcomes: 3,
        max_stake_per_user: 0,
        terms_hash: [2u8; 32],
        resolver,
    };
    env.svm
        .execute(
            &create_pool_ix(env.mint, creator.pubkey(), &pool, &pool_params, None),
            &[&creator],
        )
        .expect("create pool");
    let bettor_ata = env.fund_token_account(taker.pubkey(), 1_000);
    let (position, _) = position_pda(&pool.pool, &taker.pubkey());
    env.svm
        .execute(
            &place_bet_ix(
                taker.pubkey(),
                &pool,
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
            &[&taker],
        )
        .expect("pool bet");
    // Move past betting close so pool voting is allowed.
    env.svm.unix_timestamp = BETTING_CLOSE + 1;

    let bet_created_slot = u64::from_le_bytes(
        env.svm.account(&bet.bet).unwrap().data[23..31]
            .try_into()
            .unwrap(),
    );
    let pool_created_slot = u64::from_le_bytes(
        env.svm.account(&pool.pool).unwrap().data[23..31]
            .try_into()
            .unwrap(),
    );
    ReplayWorld {
        env,
        maker,
        taker,
        creator,
        bet,
        pool,
        bet_created_slot,
        pool_created_slot,
        witness,
    }
}

#[test]
fn cross_market_witness_vote_replay_is_rejected() {
    let mut world = setup_replay_world();
    let payer = TestKey::new(60);
    world
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let witness = world.witness.clone();

    // --- Core signature replayed against the Pool ---
    let core_msg = format_witness_vote_message(
        &openbet_solana::id(),
        "core",
        &world.bet.bet,
        world.bet_created_slot,
        1,
    );
    let core_ed = build_ed25519_instruction_for_signatures(
        &[(witness.pubkey(), witness.sign(core_msg.as_bytes()))],
        core_msg.as_bytes(),
    );
    let pool_tally = tally_pda(&world.pool.pool, 1).0;
    let pool_vote_ix = record_witness_votes_ix(
        payer.pubkey(),
        world.pool.pool,
        pool_tally,
        2,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    assert_eq!(
        world
            .env
            .svm
            .execute_tx(&[core_ed, pool_vote_ix], &[&payer]),
        Err(err_code(OpenBetSolanaError::InvalidSignature))
    );
    assert!(world.env.svm.account(&pool_tally).is_none());

    // --- Pool signature replayed against the Core bet ---
    let pool_msg = format_witness_vote_message(
        &openbet_solana::id(),
        "pool",
        &world.pool.pool,
        world.pool_created_slot,
        1,
    );
    let pool_ed = build_ed25519_instruction_for_signatures(
        &[(witness.pubkey(), witness.sign(pool_msg.as_bytes()))],
        pool_msg.as_bytes(),
    );
    let bet_tally = tally_pda(&world.bet.bet, 1).0;
    let bet_vote_ix = record_witness_votes_ix(
        payer.pubkey(),
        world.bet.bet,
        bet_tally,
        1,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    assert_eq!(
        world.env.svm.execute_tx(&[pool_ed, bet_vote_ix], &[&payer]),
        Err(err_code(OpenBetSolanaError::InvalidSignature))
    );
    assert!(world.env.svm.account(&bet_tally).is_none());

    // --- Same market, different created_slot ---
    let mut wrong_slot_msg = format_witness_vote_message(
        &openbet_solana::id(),
        "core",
        &world.bet.bet,
        world.bet_created_slot + 1,
        1,
    );
    let wrong_slot_ed = build_ed25519_instruction_for_signatures(
        &[(witness.pubkey(), witness.sign(wrong_slot_msg.as_bytes()))],
        wrong_slot_msg.as_bytes(),
    );
    let bet_vote_ix2 = record_witness_votes_ix(
        payer.pubkey(),
        world.bet.bet,
        bet_tally,
        1,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    assert_eq!(
        world
            .env
            .svm
            .execute_tx(&[wrong_slot_ed, bet_vote_ix2], &[&payer]),
        Err(err_code(OpenBetSolanaError::InvalidSignature))
    );

    // --- Same market, different program_id ---
    let other_program = Pubkey::new_from_array([0x5Au8; 32]);
    wrong_slot_msg = format_witness_vote_message(
        &other_program,
        "core",
        &world.bet.bet,
        world.bet_created_slot,
        1,
    );
    let wrong_program_ed = build_ed25519_instruction_for_signatures(
        &[(witness.pubkey(), witness.sign(wrong_slot_msg.as_bytes()))],
        wrong_slot_msg.as_bytes(),
    );
    let bet_vote_ix3 = record_witness_votes_ix(
        payer.pubkey(),
        world.bet.bet,
        bet_tally,
        1,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    assert_eq!(
        world
            .env
            .svm
            .execute_tx(&[wrong_program_ed, bet_vote_ix3], &[&payer]),
        Err(err_code(OpenBetSolanaError::InvalidSignature))
    );

    // --- Same market, different outcome (vote for 1 replayed against tally for 2) ---
    let outcome2_tally = tally_pda(&world.bet.bet, 2).0;
    let wrong_outcome_ed = build_ed25519_instruction_for_signatures(
        &[(witness.pubkey(), witness.sign(core_msg.as_bytes()))],
        core_msg.as_bytes(),
    );
    let bet_vote_ix4 = record_witness_votes_ix(
        payer.pubkey(),
        world.bet.bet,
        outcome2_tally,
        1,
        2,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    assert_eq!(
        world
            .env
            .svm
            .execute_tx(&[wrong_outcome_ed, bet_vote_ix4], &[&payer]),
        Err(err_code(OpenBetSolanaError::InvalidSignature))
    );

    // --- Legitimate core vote works, and its tally cannot be used to resolve the pool ---
    let good_ed = build_ed25519_instruction_for_signatures(
        &[(witness.pubkey(), witness.sign(core_msg.as_bytes()))],
        core_msg.as_bytes(),
    );
    let good_vote_ix = record_witness_votes_ix(
        payer.pubkey(),
        world.bet.bet,
        bet_tally,
        1,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    world
        .env
        .svm
        .execute_tx(&[good_ed, good_vote_ix], &[&payer])
        .expect("legit core vote");
    // A core tally cannot be passed as a pool proof.
    assert_eq!(
        world
            .env
            .svm
            .execute(&resolve_pool_ix(world.pool.pool, bet_tally, 1), &[&payer]),
        Err(err_code(OpenBetSolanaError::InvalidPda))
    );
    // And a pool tally cannot be passed as a core proof.
    let pool_vote_good = {
        let pool_msg = format_witness_vote_message(
            &openbet_solana::id(),
            "pool",
            &world.pool.pool,
            world.pool_created_slot,
            1,
        );
        let pool_ed = build_ed25519_instruction_for_signatures(
            &[(witness.pubkey(), witness.sign(pool_msg.as_bytes()))],
            pool_msg.as_bytes(),
        );
        let pool_vote_ix = record_witness_votes_ix(
            payer.pubkey(),
            world.pool.pool,
            pool_tally,
            2,
            1,
            Some(0),
            vec![instructions_sysvar_meta()],
        );
        world
            .env
            .svm
            .execute_tx(&[pool_ed, pool_vote_ix], &[&payer])
            .expect("legit pool vote");
        pool_tally
    };
    assert_eq!(
        world
            .env
            .svm
            .execute(&resolve_bet_ix(world.bet.bet, pool_vote_good, 1), &[&payer]),
        Err(err_code(OpenBetSolanaError::InvalidPda))
    );
    // Legit resolutions still work.
    world
        .env
        .svm
        .execute(&resolve_bet_ix(world.bet.bet, bet_tally, 1), &[&payer])
        .expect("resolve core");
    world
        .env
        .svm
        .execute(
            &resolve_pool_ix(world.pool.pool, pool_vote_good, 1),
            &[&payer],
        )
        .expect("resolve pool");
    let _ = (
        world.maker.clone(),
        world.taker.clone(),
        world.creator.clone(),
    );
}

#[test]
fn cross_pool_replay_and_wrong_market_checks() {
    // Two pools by the same creator with identical terms: witness votes for pool A
    // must not resolve pool B.
    let mut env = Env::new();
    let creator = TestKey::new(41);
    let witness = TestKey::new(100);
    let resolver = inline_config(vec![witness.pubkey()], 1, true, false);
    let mut pools = Vec::new();
    for seed in [1u64, 2u64] {
        let pdas = pool_pdas(&creator.pubkey(), seed);
        let params = PoolParams {
            pool_seed: seed,
            gate_signer: Pubkey::default(),
            betting_close_time: BETTING_CLOSE,
            expiry: EXPIRY,
            resolve_deadline: RESOLVE_DEADLINE,
            num_outcomes: 2,
            max_stake_per_user: 0,
            terms_hash: [3u8; 32],
            resolver: resolver.clone(),
        };
        env.svm
            .execute(
                &create_pool_ix(env.mint, creator.pubkey(), &pdas, &params, None),
                &[&creator],
            )
            .expect("create pool");
        let bettor = TestKey::new(51);
        let ata = env.fund_token_account(bettor.pubkey(), 1_000);
        let (pos, _) = position_pda(&pdas.pool, &bettor.pubkey());
        env.svm
            .execute(
                &place_bet_ix(
                    bettor.pubkey(),
                    &pdas,
                    pos,
                    env.mint,
                    ata,
                    1,
                    100,
                    None,
                    0,
                    None,
                    vec![],
                ),
                &[&bettor],
            )
            .expect("bet");
        pools.push(pdas);
    }
    env.svm.unix_timestamp = BETTING_CLOSE + 1;
    let payer = TestKey::new(60);
    env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);

    // Vote for pool A, replay to pool B.
    let slot_a = u64::from_le_bytes(
        env.svm.account(&pools[0].pool).unwrap().data[23..31]
            .try_into()
            .unwrap(),
    );
    let msg_a =
        format_witness_vote_message(&openbet_solana::id(), "pool", &pools[0].pool, slot_a, 1);
    let ed_a = build_ed25519_instruction_for_signatures(
        &[(witness.pubkey(), witness.sign(msg_a.as_bytes()))],
        msg_a.as_bytes(),
    );
    let tally_b = tally_pda(&pools[1].pool, 1).0;
    let vote_b = record_witness_votes_ix(
        payer.pubkey(),
        pools[1].pool,
        tally_b,
        2,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    assert_eq!(
        env.svm.execute_tx(&[ed_a.clone(), vote_b], &[&payer]),
        Err(err_code(OpenBetSolanaError::InvalidSignature))
    );
    let tally_a = tally_pda(&pools[0].pool, 1).0;
    let vote_a = record_witness_votes_ix(
        payer.pubkey(),
        pools[0].pool,
        tally_a,
        2,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    env.svm
        .execute_tx(&[ed_a, vote_a], &[&payer])
        .expect("vote for pool A");
    // Pool A tally cannot resolve pool B (different derived tally PDA).
    assert_eq!(
        env.svm
            .execute(&resolve_pool_ix(pools[1].pool, tally_a, 1), &[&payer]),
        Err(err_code(OpenBetSolanaError::InvalidPda))
    );
    env.svm
        .execute(&resolve_pool_ix(pools[0].pool, tally_a, 1), &[&payer])
        .expect("resolve pool A");
    // Re-using a tally from an already-resolved pool is blocked by InvalidStatus.
    assert_eq!(
        env.svm
            .execute(&resolve_pool_ix(pools[0].pool, tally_a, 1), &[&payer]),
        Err(err_code(OpenBetSolanaError::InvalidStatus))
    );
}

// ---------------------------------------------------------------------------
// Proptest: pool claim invariants (256 cases)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct PoolScenario {
    num_outcomes: u8,
    num_bettors: usize,
    bets: Vec<(usize, u8, u64)>,
    raw_outcome_choice: u8,
    mode: ScenarioMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScenarioMode {
    Resolve,
    ResolveEmptyWinner,
    TimeoutVoid,
    UnmatchedVoid,
}

fn scenario_strategy() -> impl Strategy<Value = PoolScenario> {
    (2u8..=8, 1usize..=12, 0u8..=3, 0u8..=255).prop_flat_map(
        |(num_outcomes, num_bettors, mode_bits, raw_outcome_choice)| {
            let bets = prop::collection::vec(
                (
                    0usize..num_bettors,
                    1u8..=num_outcomes,
                    1u64..=1_000_000_000u64,
                ),
                1..=20,
            );
            (
                Just(num_outcomes),
                Just(num_bettors),
                bets,
                Just(raw_outcome_choice),
                Just(mode_bits),
            )
                .prop_map(
                    move |(num_outcomes, num_bettors, bets, raw_outcome_choice, mode_bits)| {
                        let mode = match mode_bits {
                            0 => ScenarioMode::Resolve,
                            1 => ScenarioMode::ResolveEmptyWinner,
                            2 => ScenarioMode::TimeoutVoid,
                            _ => ScenarioMode::UnmatchedVoid,
                        };
                        PoolScenario {
                            num_outcomes,
                            num_bettors,
                            bets,
                            raw_outcome_choice,
                            mode,
                        }
                    },
                )
        },
    )
}

fn run_pool_scenario(scenario: &PoolScenario) {
    let mut env = Env::new();
    let witness = TestKey::new(21);
    let creator = TestKey::new(41);
    let pdas = pool_pdas(&creator.pubkey(), 99);
    let resolver: ResolverSpec = inline_config(vec![witness.pubkey()], 1, false, false);
    let params = PoolParams {
        pool_seed: 99,
        gate_signer: Pubkey::default(),
        betting_close_time: BETTING_CLOSE,
        expiry: EXPIRY,
        resolve_deadline: RESOLVE_DEADLINE,
        num_outcomes: scenario.num_outcomes,
        max_stake_per_user: 0,
        terms_hash: [7u8; 32],
        resolver,
    };
    env.svm
        .execute(
            &create_pool_ix(env.mint, creator.pubkey(), &pdas, &params, None),
            &[&creator],
        )
        .expect("create pool");

    // Fund each bettor for the sum of their bets and place all bets.
    let mut totals: BTreeMap<usize, u64> = BTreeMap::new();
    for (bettor, _, amount) in &scenario.bets {
        *totals.entry(*bettor).or_insert(0) += *amount;
    }
    let mut bettors: Vec<(usize, TestKey, Pubkey, Pubkey)> = Vec::new();
    for bettor_index in 0..scenario.num_bettors {
        let key = TestKey::new(30 + bettor_index as u8);
        let funds = totals.get(&bettor_index).copied().unwrap_or(0);
        let ata = env.fund_token_account(key.pubkey(), funds);
        let (position, _) = position_pda(&pdas.pool, &key.pubkey());
        bettors.push((bettor_index, key, ata, position));
    }
    for (bettor_index, outcome_id, amount) in &scenario.bets {
        let (_, key, ata, position) = &bettors[*bettor_index];
        env.svm
            .execute(
                &place_bet_ix(
                    key.pubkey(),
                    &pdas,
                    *position,
                    env.mint,
                    *ata,
                    *outcome_id,
                    *amount,
                    None,
                    0,
                    None,
                    vec![],
                ),
                &[key],
            )
            .expect("place bet");
    }

    let total_pool = totals.values().sum::<u64>();
    let vault_balance = env.svm.token_amount(&pdas.vault);
    assert_eq!(vault_balance, total_pool, "vault == total_pool");

    // Determine the final outcome through real program transitions.
    let payer = TestKey::new(60);
    env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let final_outcome: u8;
    match scenario.mode {
        ScenarioMode::UnmatchedVoid => {
            // Only valid when fewer than 2 distinct outcomes were staked; otherwise
            // fall back to timeout so every generated scenario is realizable.
            let staked_outcomes = scenario
                .bets
                .iter()
                .map(|(_, outcome, _)| *outcome)
                .collect::<std::collections::BTreeSet<_>>()
                .len();
            env.svm.unix_timestamp = BETTING_CLOSE + 1;
            if staked_outcomes < 2 {
                env.svm
                    .execute(&void_unmatched_pool_ix(pdas.pool), &[&payer])
                    .expect("void unmatched");
                final_outcome = 0;
            } else {
                assert_eq!(
                    env.svm
                        .execute(&void_unmatched_pool_ix(pdas.pool), &[&payer]),
                    Err(err_code(OpenBetSolanaError::PoolNotUnmatched))
                );
                env.svm.unix_timestamp = RESOLVE_DEADLINE + 1;
                env.svm
                    .execute(&trigger_timeout_void_pool_ix(pdas.pool), &[&payer])
                    .expect("timeout void");
                final_outcome = 0;
            }
        }
        ScenarioMode::TimeoutVoid => {
            env.svm.unix_timestamp = RESOLVE_DEADLINE + 1;
            env.svm
                .execute(&trigger_timeout_void_pool_ix(pdas.pool), &[&payer])
                .expect("timeout void");
            final_outcome = 0;
        }
        ScenarioMode::Resolve | ScenarioMode::ResolveEmptyWinner => {
            env.svm.unix_timestamp = EXPIRY;
            let raw_outcome = if scenario.mode == ScenarioMode::ResolveEmptyWinner {
                // Pick an outcome with zero stake when one exists (auto-downgrade case).
                let empty = (1..=scenario.num_outcomes).find(|candidate| {
                    !scenario
                        .bets
                        .iter()
                        .any(|(_, outcome, _)| outcome == candidate)
                });
                empty.unwrap_or((scenario.raw_outcome_choice % scenario.num_outcomes) + 1)
            } else {
                (scenario.raw_outcome_choice % scenario.num_outcomes) + 1
            };
            let tally = tally_pda(&pdas.pool, raw_outcome).0;
            env.svm
                .execute(
                    &record_witness_votes_ix(
                        payer.pubkey(),
                        pdas.pool,
                        tally,
                        2,
                        raw_outcome,
                        None,
                        vec![signer(witness.pubkey())],
                    ),
                    &[&payer, &witness],
                )
                .expect("witness vote");
            env.svm
                .execute(&resolve_pool_ix(pdas.pool, tally, raw_outcome), &[&payer])
                .expect("resolve pool");
            let expected_final = if scenario
                .bets
                .iter()
                .any(|(_, outcome, _)| *outcome == raw_outcome)
            {
                raw_outcome
            } else {
                0
            };
            final_outcome = expected_final;
        }
    }
    let pool_account = env.svm.account(&pdas.pool).unwrap();
    assert_eq!(pool_account.data[11], 2, "pool resolved");
    assert_eq!(pool_account.data[14], final_outcome, "final outcome");

    // Compute stake bookkeeping from the generated bets.
    let mut outcome_pools = vec![0u64; scenario.num_outcomes as usize];
    let mut user_outcome: BTreeMap<usize, Vec<u64>> = BTreeMap::new();
    let mut user_total: BTreeMap<usize, u64> = BTreeMap::new();
    for (bettor, outcome, amount) in &scenario.bets {
        outcome_pools[(*outcome - 1) as usize] += *amount;
        user_outcome
            .entry(*bettor)
            .or_insert_with(|| vec![0u64; scenario.num_outcomes as usize])
            [(*outcome - 1) as usize] += *amount;
        *user_total.entry(*bettor).or_insert(0) += *amount;
    }
    assert_eq!(
        outcome_pools.iter().sum::<u64>(),
        total_pool,
        "outcome pools sum == total_pool"
    );

    // Claim for every bettor (eligible or not) and assert invariants.
    let mut sum_claimed: u64 = 0;
    for (bettor_index, key, _, position) in &bettors {
        let total_stake = user_total.get(bettor_index).copied().unwrap_or(0);
        if total_stake == 0 {
            // Bettor without any position: claim must fail cleanly.
            let recipient = env.fund_token_account(key.pubkey(), 0);
            assert!(
                env.svm
                    .execute(
                        &claim_pool_ix(key.pubkey(), &pdas, *position, env.mint, recipient),
                        &[key],
                    )
                    .is_err(),
                "claim without position must fail"
            );
            continue;
        }
        let expected_payout = if final_outcome == 0 {
            total_stake
        } else {
            let win_index = (final_outcome - 1) as usize;
            let win_stake = user_outcome[bettor_index][win_index];
            if win_stake == 0 {
                0
            } else {
                ((win_stake as u128 * total_pool as u128) / (outcome_pools[win_index] as u128))
                    as u64
            }
        };
        let recipient = env.fund_token_account(key.pubkey(), 0);
        let claim_ix = claim_pool_ix(key.pubkey(), &pdas, *position, env.mint, recipient);
        if expected_payout == 0 {
            assert_eq!(
                env.svm.execute(&claim_ix, &[key]),
                Err(err_code(OpenBetSolanaError::NothingToClaim)),
                "losing bettor must have nothing to claim"
            );
        } else {
            env.svm
                .execute(&claim_ix, &[key])
                .unwrap_or_else(|e| panic!("eligible claim failed: {e:?}"));
            assert_eq!(
                env.svm.token_amount(&recipient),
                expected_payout,
                "payout mismatch"
            );
            sum_claimed += expected_payout;
            // Double claim must be rejected.
            assert_eq!(
                env.svm.execute(&claim_ix, &[key]),
                Err(err_code(OpenBetSolanaError::AlreadyClaimed))
            );
        }
    }

    let vault_remaining = env.svm.token_amount(&pdas.vault);
    assert!(sum_claimed <= total_pool, "claims exceed total pool");
    assert_eq!(
        vault_remaining,
        total_pool - sum_claimed,
        "vault remaining == total_pool - sum_claimed"
    );
    if final_outcome == 0 {
        assert_eq!(sum_claimed, total_pool, "VOID: dust must be zero");
        assert_eq!(vault_remaining, 0);
    } else {
        let win_index = (final_outcome - 1) as usize;
        let winner_count = bettors
            .iter()
            .filter(|(index, _, _, _)| {
                user_outcome
                    .get(index)
                    .map(|stakes| stakes[win_index] > 0)
                    .unwrap_or(false)
            })
            .count() as u64;
        let dust = total_pool - sum_claimed;
        assert!(
            dust < winner_count,
            "non-VOID dust {dust} must be < winner_count {winner_count}"
        );
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 256, .. ProptestConfig::default() })]

    #[test]
    fn pool_claim_invariants(scenario in scenario_strategy()) {
        run_pool_scenario(&scenario);
    }
}
