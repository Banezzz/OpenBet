//! Ed25519 precompile, inline multisig, 20-of-32 witness-set batching and
//! hostile offset-spoofing tests.

mod common;

use common::*;
use openbet_solana::{
    ed25519::{
        build_ed25519_instruction_for_signatures, extract_verified_ed25519_signers,
        format_witness_vote_message,
    },
    error::OpenBetSolanaError,
    state::{ResolverSpec, MAX_WITNESSES},
    token_utils::SPL_TOKEN_PROGRAM_ID,
};
use solana_program::{
    account_info::AccountInfo,
    instruction::Instruction,
    program_error::ProgramError,
    pubkey::Pubkey,
    sysvar::instructions::{
        construct_instructions_data, store_current_index, BorrowedAccountMeta, BorrowedInstruction,
        ID as INSTRUCTIONS_SYSVAR_ID,
    },
};

const NOW: i64 = 1_000_000;

fn err_code(error: OpenBetSolanaError) -> ProgramError {
    ProgramError::Custom(error as u32)
}

fn with_early_resolve(resolver: ResolverSpec) -> ResolverSpec {
    match resolver {
        ResolverSpec::SocialMultisigInline(mut config) => {
            config.allow_early_resolve = true;
            ResolverSpec::SocialMultisigInline(config)
        }
        ResolverSpec::SocialMultisigSet(mut config) => {
            config.allow_early_resolve = true;
            ResolverSpec::SocialMultisigSet(config)
        }
        other => other,
    }
}

fn bet_params(designated_taker: Pubkey, resolver: ResolverSpec) -> BetParams {
    BetParams {
        bet_seed: 5,
        designated_taker,
        maker_stake: 400,
        taker_stake: 600,
        accept_deadline: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 20_000,
        terms_hash: [4u8; 32],
        resolver: with_early_resolve(resolver),
    }
}

struct CoreFixture {
    env: Env,
    maker: TestKey,
    taker: TestKey,
    pdas: BetPdas,
    created_slot: u64,
}

fn setup_core(resolver: ResolverSpec) -> CoreFixture {
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let taker = TestKey::new(12);
    let maker_ata = env.fund_token_account(maker.pubkey(), 1_000);
    let taker_ata = env.fund_token_account(taker.pubkey(), 1_000);
    let pdas = bet_pdas(&maker.pubkey(), 5);
    let params = bet_params(taker.pubkey(), resolver);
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
    let created_slot = u64::from_le_bytes(
        env.svm.account(&pdas.bet).unwrap().data[23..31]
            .try_into()
            .unwrap(),
    );
    CoreFixture {
        env,
        maker,
        taker,
        pdas,
        created_slot,
    }
}

/// Resolve and claim a settled Core bet (`outcome` 0 = VOID, 1 = maker, 2 = taker).
fn assert_core_settled(fixture: &mut CoreFixture, outcome: u8) {
    let bet = fixture.env.svm.account(&fixture.pdas.bet).unwrap();
    assert_eq!(bet.data[11], 4, "bet should be Resolved");
    assert_eq!(bet.data[12], outcome, "unexpected final outcome");
    let (maker_payout, taker_payout) = match outcome {
        0 => (400u64, 600u64),
        1 => (1_000, 0),
        2 => (0, 1_000),
        _ => unreachable!(),
    };
    for (key, payout) in [
        (fixture.maker.clone(), maker_payout),
        (fixture.taker.clone(), taker_payout),
    ] {
        let recipient = fixture.env.fund_token_account(key.pubkey(), 0);
        if payout == 0 {
            assert_eq!(
                fixture.env.svm.execute(
                    &claim_bet_ix(key.pubkey(), &fixture.pdas, fixture.env.mint, recipient),
                    &[&key],
                ),
                Err(err_code(OpenBetSolanaError::NothingToClaim))
            );
        } else {
            fixture
                .env
                .svm
                .execute(
                    &claim_bet_ix(key.pubkey(), &fixture.pdas, fixture.env.mint, recipient),
                    &[&key],
                )
                .expect("claim");
            assert_eq!(fixture.env.svm.token_amount(&recipient), payout);
        }
    }
    assert_eq!(fixture.env.svm.token_amount(&fixture.pdas.vault), 0);
}

// ---------------------------------------------------------------------------
// Single-transaction settlement (2-of-3 and 3-of-5) within 1232 bytes
// ---------------------------------------------------------------------------

fn single_tx_settlement(num_witnesses: u8, threshold: u8, outcome: u8) {
    let witnesses: Vec<TestKey> = (0..num_witnesses).map(|i| TestKey::new(100 + i)).collect();
    let witness_keys: Vec<Pubkey> = witnesses.iter().map(|w| w.pubkey()).collect();
    let resolver = inline_config(witness_keys, threshold, true, false);
    let mut fixture = setup_core(resolver);

    let message = format_witness_vote_message(
        &openbet_solana::id(),
        "core",
        &fixture.pdas.bet,
        fixture.created_slot,
        outcome,
    );
    let entries: Vec<(Pubkey, [u8; 64])> = witnesses[..threshold as usize]
        .iter()
        .map(|w| (w.pubkey(), w.sign(message.as_bytes())))
        .collect();
    let ed25519_ix = build_ed25519_instruction_for_signatures(&entries, message.as_bytes());
    let tally = tally_pda(&fixture.pdas.bet, outcome).0;
    let payer = TestKey::new(60);
    fixture
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);

    let vote_ix = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        tally,
        1,
        outcome,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    let resolve_ix = resolve_bet_ix(fixture.pdas.bet, tally, outcome);
    let packet_len = fixture
        .env
        .svm
        .execute_tx(&[ed25519_ix, vote_ix, resolve_ix], &[&payer])
        .expect("single-tx settlement");
    assert!(
        packet_len <= MAX_TRANSACTION_PACKET_BYTES,
        "{num_witnesses}-witness settlement packet too large: {packet_len}"
    );
    assert_core_settled(&mut fixture, outcome);

    // Once resolved, the tally can be closed by its payer.
    let dest = TestKey::new(70);
    fixture.env.svm.add_system_account(dest.pubkey(), 1);
    fixture
        .env
        .svm
        .execute(
            &close_vote_tally_ix(payer.pubkey(), fixture.pdas.bet, tally, dest.pubkey()),
            &[&payer],
        )
        .expect("close tally");
    assert!(fixture.env.svm.account(&tally).is_none());
}

#[test]
fn single_tx_2_of_3_settlement() {
    single_tx_settlement(3, 2, 1);
    single_tx_settlement(3, 2, 2);
}

#[test]
fn single_tx_3_of_5_settlement() {
    single_tx_settlement(5, 3, 1);
    single_tx_settlement(5, 3, 0);
}

#[test]
fn insufficient_ed25519_votes_rejected() {
    let witnesses: Vec<TestKey> = (0..3).map(|i| TestKey::new(100 + i)).collect();
    let witness_keys: Vec<Pubkey> = witnesses.iter().map(|w| w.pubkey()).collect();
    let mut fixture = setup_core(inline_config(witness_keys, 2, true, false));
    let message = format_witness_vote_message(
        &openbet_solana::id(),
        "core",
        &fixture.pdas.bet,
        fixture.created_slot,
        1,
    );
    let ed25519_ix = build_ed25519_instruction_for_signatures(
        &[(witnesses[0].pubkey(), witnesses[0].sign(message.as_bytes()))],
        message.as_bytes(),
    );
    let tally = tally_pda(&fixture.pdas.bet, 1).0;
    let payer = TestKey::new(60);
    fixture
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let vote_ix = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        tally,
        1,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    let resolve_ix = resolve_bet_ix(fixture.pdas.bet, tally, 1);

    // 1-of-2 vote is recorded, but resolution fails with InsufficientSignatures.
    assert!(fixture
        .env
        .svm
        .execute_tx(&[ed25519_ix.clone(), vote_ix.clone()], &[&payer])
        .is_ok());
    assert_eq!(
        fixture.env.svm.execute(&resolve_ix, &[&payer]),
        Err(err_code(OpenBetSolanaError::InsufficientSignatures))
    );

    // Re-submitting the same witness in a new tx is DuplicateSigner.
    assert_eq!(
        fixture
            .env
            .svm
            .execute_tx(&[ed25519_ix, vote_ix], &[&payer]),
        Err(err_code(OpenBetSolanaError::DuplicateSigner))
    );

    // A non-witness signer is rejected with NotAWitness.
    let outsider = TestKey::new(200);
    let outsider_msg = message.clone();
    let outsider_ix = build_ed25519_instruction_for_signatures(
        &[(outsider.pubkey(), outsider.sign(outsider_msg.as_bytes()))],
        outsider_msg.as_bytes(),
    );
    let vote_ix_outsider = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        tally,
        1,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    assert_eq!(
        fixture
            .env
            .svm
            .execute_tx(&[outsider_ix, vote_ix_outsider], &[&payer]),
        Err(err_code(OpenBetSolanaError::NotAWitness))
    );
}

#[test]
fn record_witness_votes_direct_signers_dedup_and_role_checks() {
    let witnesses: Vec<TestKey> = (0..3).map(|i| TestKey::new(100 + i)).collect();
    let witness_keys: Vec<Pubkey> = witnesses.iter().map(|w| w.pubkey()).collect();
    let mut fixture = setup_core(inline_config(witness_keys, 2, true, false));
    let tally = tally_pda(&fixture.pdas.bet, 1).0;
    let payer = TestKey::new(60);
    fixture
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);

    // Same witness listed twice in one call -> DuplicateSigner.
    let dup_ix = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        tally,
        1,
        1,
        None,
        vec![signer(witnesses[0].pubkey()), signer(witnesses[0].pubkey())],
    );
    assert_eq!(
        fixture.env.svm.execute(&dup_ix, &[&payer, &witnesses[0]]),
        Err(err_code(OpenBetSolanaError::DuplicateSigner))
    );

    // Non-witness signer -> NotAWitness.
    let stranger = TestKey::new(201);
    let stray_ix = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        tally,
        1,
        1,
        None,
        vec![signer(stranger.pubkey())],
    );
    assert_eq!(
        fixture.env.svm.execute(&stray_ix, &[&payer, &stranger]),
        Err(err_code(OpenBetSolanaError::NotAWitness))
    );

    // Zero witnesses submitted -> DuplicateSigner (no new bit added).
    let empty_ix =
        record_witness_votes_ix(payer.pubkey(), fixture.pdas.bet, tally, 1, 1, None, vec![]);
    assert_eq!(
        fixture.env.svm.execute(&empty_ix, &[&payer]),
        Err(err_code(OpenBetSolanaError::DuplicateSigner))
    );

    // Invalid outcome.
    let bad_outcome_tally = tally_pda(&fixture.pdas.bet, 3).0;
    let bad_outcome_ix = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        bad_outcome_tally,
        1,
        3,
        None,
        vec![signer(witnesses[0].pubkey())],
    );
    assert_eq!(
        fixture
            .env
            .svm
            .execute(&bad_outcome_ix, &[&payer, &witnesses[0]]),
        Err(err_code(OpenBetSolanaError::InvalidOutcome))
    );

    // Wrong market kind (Core bet passed as Pool).
    let wrong_kind_ix = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        tally,
        2,
        1,
        None,
        vec![signer(witnesses[0].pubkey())],
    );
    assert_eq!(
        fixture
            .env
            .svm
            .execute(&wrong_kind_ix, &[&payer, &witnesses[0]]),
        Err(err_code(OpenBetSolanaError::InvalidPda))
    );

    // Valid incremental voting: witness 0 then witness 1, then resolve.
    let vote0 = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        tally,
        1,
        1,
        None,
        vec![signer(witnesses[0].pubkey())],
    );
    fixture
        .env
        .svm
        .execute(&vote0, &[&payer, &witnesses[0]])
        .expect("witness 0 vote");
    assert_eq!(
        fixture
            .env
            .svm
            .execute(&resolve_bet_ix(fixture.pdas.bet, tally, 1), &[&payer]),
        Err(err_code(OpenBetSolanaError::InsufficientSignatures))
    );
    let vote1 = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        tally,
        1,
        1,
        None,
        vec![signer(witnesses[1].pubkey())],
    );
    fixture
        .env
        .svm
        .execute(&vote1, &[&payer, &witnesses[1]])
        .expect("witness 1 vote");
    // Witness 2 is not needed once threshold is reached.
    fixture
        .env
        .svm
        .execute(&resolve_bet_ix(fixture.pdas.bet, tally, 1), &[&payer])
        .expect("resolve");
    assert_core_settled(&mut fixture, 1);
}

// ---------------------------------------------------------------------------
// WitnessSetAccount lifecycle & 20-of-32 batched pool settlement
// ---------------------------------------------------------------------------

#[test]
fn witness_set_lifecycle_and_validation() {
    let mut env = Env::new();
    let creator = TestKey::new(41);
    let (set_pda, _) = witness_set_pda(&creator.pubkey(), 3);
    let witnesses: Vec<Pubkey> = (0..MAX_WITNESSES)
        .map(|i| TestKey::new(100 + i as u8).pubkey())
        .collect();

    // More than 16 initial witnesses rejected, empty initial is allowed.
    assert_eq!(
        env.svm.execute(
            &init_witness_set_ix(creator.pubkey(), set_pda, 3, witnesses[..17].to_vec()),
            &[&creator],
        ),
        Err(err_code(OpenBetSolanaError::InvalidWitnessList))
    );
    // Duplicate in initial list rejected.
    assert_eq!(
        env.svm.execute(
            &init_witness_set_ix(
                creator.pubkey(),
                set_pda,
                3,
                vec![witnesses[0], witnesses[0]]
            ),
            &[&creator],
        ),
        Err(err_code(OpenBetSolanaError::InvalidWitnessList))
    );
    // Default pubkey rejected.
    assert_eq!(
        env.svm.execute(
            &init_witness_set_ix(creator.pubkey(), set_pda, 3, vec![Pubkey::default()]),
            &[&creator],
        ),
        Err(err_code(OpenBetSolanaError::InvalidWitnessList))
    );
    // Freezing an empty witness set rejected.
    env.svm
        .execute(
            &init_witness_set_ix(creator.pubkey(), set_pda, 3, vec![]),
            &[&creator],
        )
        .expect("init empty set");
    assert_eq!(
        env.svm.execute(
            &freeze_witness_set_ix(creator.pubkey(), set_pda),
            &[&creator]
        ),
        Err(err_code(OpenBetSolanaError::InvalidWitnessList))
    );
    // Append 12 + 12 + 8 to reach 32.
    env.svm
        .execute(
            &append_witnesses_ix(creator.pubkey(), set_pda, witnesses[0..12].to_vec()),
            &[&creator],
        )
        .expect("append 12");
    let rogue = TestKey::new(77);
    assert_eq!(
        env.svm.execute(
            &append_witnesses_ix(rogue.pubkey(), set_pda, witnesses[12..24].to_vec()),
            &[&rogue],
        ),
        Err(err_code(OpenBetSolanaError::UnauthorizedCaller))
    );
    assert_eq!(
        env.svm.execute(
            &append_witnesses_ix(creator.pubkey(), set_pda, witnesses[0..1].to_vec()),
            &[&creator],
        ),
        Err(err_code(OpenBetSolanaError::InvalidWitnessList))
    );
    env.svm
        .execute(
            &append_witnesses_ix(creator.pubkey(), set_pda, witnesses[12..24].to_vec()),
            &[&creator],
        )
        .expect("append 12 more");
    env.svm
        .execute(
            &append_witnesses_ix(creator.pubkey(), set_pda, witnesses[24..32].to_vec()),
            &[&creator],
        )
        .expect("append 8 more");
    // Over capacity rejected.
    assert_eq!(
        env.svm.execute(
            &append_witnesses_ix(creator.pubkey(), set_pda, vec![TestKey::new(240).pubkey()]),
            &[&creator],
        ),
        Err(err_code(OpenBetSolanaError::InvalidWitnessList))
    );
    env.svm
        .execute(
            &freeze_witness_set_ix(creator.pubkey(), set_pda),
            &[&creator],
        )
        .expect("freeze");
    // Frozen set is immutable.
    assert_eq!(
        env.svm.execute(
            &append_witnesses_ix(creator.pubkey(), set_pda, vec![TestKey::new(240).pubkey()]),
            &[&creator],
        ),
        Err(err_code(OpenBetSolanaError::WitnessSetAlreadyFrozen))
    );
    assert_eq!(
        env.svm.execute(
            &freeze_witness_set_ix(creator.pubkey(), set_pda),
            &[&creator]
        ),
        Err(err_code(OpenBetSolanaError::WitnessSetAlreadyFrozen))
    );
}

#[test]
fn full_20_of_32_multisig_batched_pool_settlement() {
    let mut env = Env::new();
    let creator = TestKey::new(41);
    let witnesses: Vec<TestKey> = (0..32).map(|i| TestKey::new(100 + i as u8)).collect();
    let witness_keys: Vec<Pubkey> = witnesses.iter().map(|w| w.pubkey()).collect();
    let (set_pda, _) = witness_set_pda(&creator.pubkey(), 9);

    // Build the frozen 32-witness set across multiple transactions.
    env.svm
        .execute(
            &init_witness_set_ix(creator.pubkey(), set_pda, 9, witness_keys[0..12].to_vec()),
            &[&creator],
        )
        .expect("init witness set");
    env.svm
        .execute(
            &append_witnesses_ix(creator.pubkey(), set_pda, witness_keys[12..24].to_vec()),
            &[&creator],
        )
        .expect("append 12");
    env.svm
        .execute(
            &append_witnesses_ix(creator.pubkey(), set_pda, witness_keys[24..32].to_vec()),
            &[&creator],
        )
        .expect("append 8");
    env.svm
        .execute(
            &freeze_witness_set_ix(creator.pubkey(), set_pda),
            &[&creator],
        )
        .expect("freeze");

    // Create the pool bound to the witness set (20-of-32).
    let resolver = set_config(set_pda, 32, 20, false, false);
    let pdas = pool_pdas(&creator.pubkey(), 55);
    let params = PoolParams {
        pool_seed: 55,
        gate_signer: Pubkey::default(),
        betting_close_time: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 50_000,
        num_outcomes: 3,
        max_stake_per_user: 0,
        terms_hash: [6u8; 32],
        resolver: resolver.clone(),
    };
    env.svm
        .execute(
            &create_pool_ix(
                env.mint,
                creator.pubkey(),
                &pdas,
                &params,
                Some(readonly(set_pda)),
            ),
            &[&creator],
        )
        .expect("create pool with witness set");

    // Pool with a mismatched witness count is rejected.
    let mut bad_params = PoolParams {
        pool_seed: 56,
        resolver: set_config(set_pda, 31, 20, false, false),
        ..params.clone()
    };
    let bad_pdas = pool_pdas(&creator.pubkey(), 56);
    assert_eq!(
        env.svm.execute(
            &create_pool_ix(
                env.mint,
                creator.pubkey(),
                &bad_pdas,
                &bad_params,
                Some(readonly(set_pda))
            ),
            &[&creator],
        ),
        Err(err_code(OpenBetSolanaError::InvalidWitnessList))
    );
    // Threshold > witness_count is rejected.
    bad_params.resolver = set_config(set_pda, 32, 33, false, false);
    assert_eq!(
        env.svm.execute(
            &create_pool_ix(
                env.mint,
                creator.pubkey(),
                &bad_pdas,
                &bad_params,
                Some(readonly(set_pda))
            ),
            &[&creator],
        ),
        Err(err_code(OpenBetSolanaError::InvalidThreshold))
    );

    // Two bettors stake on outcomes 1 and 2.
    let bettor_a = TestKey::new(51);
    let ata_a = env.fund_token_account(bettor_a.pubkey(), 10_000);
    let (pos_a, _) = position_pda(&pdas.pool, &bettor_a.pubkey());
    let bettor_b = TestKey::new(52);
    let ata_b = env.fund_token_account(bettor_b.pubkey(), 10_000);
    let (pos_b, _) = position_pda(&pdas.pool, &bettor_b.pubkey());
    env.svm
        .execute(
            &place_bet_ix(
                bettor_a.pubkey(),
                &pdas,
                pos_a,
                env.mint,
                ata_a,
                1,
                300,
                None,
                0,
                None,
                vec![],
            ),
            &[&bettor_a],
        )
        .expect("bet a");
    env.svm
        .execute(
            &place_bet_ix(
                bettor_b.pubkey(),
                &pdas,
                pos_b,
                env.mint,
                ata_b,
                2,
                100,
                None,
                0,
                None,
                vec![],
            ),
            &[&bettor_b],
        )
        .expect("bet b");

    // Close betting and move past expiry.
    env.svm.advance(6_000);
    let payer = TestKey::new(60);
    env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally = tally_pda(&pdas.pool, 1).0;
    let message = format_witness_vote_message(
        &openbet_solana::id(),
        "pool",
        &pdas.pool,
        u64::from_le_bytes(
            env.svm.account(&pdas.pool).unwrap().data[23..31]
                .try_into()
                .unwrap(),
        ),
        1,
    );

    // 20 witnesses in one instruction would exceed the 1232-byte packet limit.
    let all_entries: Vec<(Pubkey, [u8; 64])> = witnesses[..20]
        .iter()
        .map(|w| (w.pubkey(), w.sign(message.as_bytes())))
        .collect();
    let huge_ix = build_ed25519_instruction_for_signatures(&all_entries, message.as_bytes());
    assert_eq!(
        env.svm.execute_tx(
            &[
                huge_ix,
                record_witness_votes_ix(
                    payer.pubkey(),
                    pdas.pool,
                    tally,
                    2,
                    1,
                    Some(0),
                    vec![readonly(set_pda), instructions_sysvar_meta()],
                )
            ],
            &[&payer],
        ),
        Err(ProgramError::Custom(PACKET_TOO_LARGE_CUSTOM))
    );

    // Record 20 votes in 5 batches of 4 (every tx must fit in 1232 bytes).
    let mut max_packet = 0usize;
    for batch in 0..5 {
        let entries: Vec<(Pubkey, [u8; 64])> = witnesses[batch * 4..batch * 4 + 4]
            .iter()
            .map(|w| (w.pubkey(), w.sign(message.as_bytes())))
            .collect();
        let ed_ix = build_ed25519_instruction_for_signatures(&entries, message.as_bytes());
        let vote_ix = record_witness_votes_ix(
            payer.pubkey(),
            pdas.pool,
            tally,
            2,
            1,
            Some(0),
            vec![readonly(set_pda), instructions_sysvar_meta()],
        );
        let packet_len = env
            .svm
            .execute_tx(&[ed_ix, vote_ix], &[&payer])
            .unwrap_or_else(|e| panic!("batch {batch} failed: {e:?}"));
        assert!(
            packet_len <= MAX_TRANSACTION_PACKET_BYTES,
            "batch {batch} packet too large: {packet_len}"
        );
        max_packet = max_packet.max(packet_len);

        if batch < 4 {
            // Fewer than 20 distinct votes so far -> cannot resolve.
            assert_eq!(
                env.svm
                    .execute(&resolve_pool_ix(pdas.pool, tally, 1), &[&payer]),
                Err(err_code(OpenBetSolanaError::InsufficientSignatures))
            );
        }
    }
    assert!(
        max_packet <= MAX_TRANSACTION_PACKET_BYTES,
        "max batch packet {max_packet}"
    );

    // 21st vote (witness index 20) is fine; re-voting witness 0 is DuplicateSigner.
    let entries: Vec<(Pubkey, [u8; 64])> = witnesses[0..1]
        .iter()
        .map(|w| (w.pubkey(), w.sign(message.as_bytes())))
        .collect();
    let dup_ix = build_ed25519_instruction_for_signatures(&entries, message.as_bytes());
    assert_eq!(
        env.svm.execute_tx(
            &[
                dup_ix,
                record_witness_votes_ix(
                    payer.pubkey(),
                    pdas.pool,
                    tally,
                    2,
                    1,
                    Some(0),
                    vec![readonly(set_pda), instructions_sysvar_meta()],
                )
            ],
            &[&payer],
        ),
        Err(err_code(OpenBetSolanaError::DuplicateSigner))
    );

    // 20-of-32 quorum reached -> resolve outcome 1.
    env.svm
        .execute(&resolve_pool_ix(pdas.pool, tally, 1), &[&payer])
        .expect("resolve 20-of-32 pool");
    assert_eq!(env.svm.account(&pdas.pool).unwrap().data[14], 1);

    let recipient = env.fund_token_account(bettor_a.pubkey(), 0);
    env.svm
        .execute(
            &claim_pool_ix(bettor_a.pubkey(), &pdas, pos_a, env.mint, recipient),
            &[&bettor_a],
        )
        .expect("winner claim");
    assert_eq!(env.svm.token_amount(&recipient), 400);

    // Close the tally.
    let dest = TestKey::new(71);
    env.svm.add_system_account(dest.pubkey(), 1);
    env.svm
        .execute(
            &close_vote_tally_ix(payer.pubkey(), pdas.pool, tally, dest.pubkey()),
            &[&payer],
        )
        .expect("close tally");
    assert!(env.svm.account(&tally).is_none());
    let _ = SPL_TOKEN_PROGRAM_ID;
}

// ---------------------------------------------------------------------------
// Anti-DoS `forbid_staked_witness`
// ---------------------------------------------------------------------------

#[test]
fn forbid_staked_witness_antidos_pool_and_core() {
    // --- Pool: staked witness blocked, honest witnesses still reach quorum ---
    let mut env = Env::new();
    let witnesses: Vec<TestKey> = (0..3).map(|i| TestKey::new(100 + i)).collect();
    let witness_keys: Vec<Pubkey> = witnesses.iter().map(|w| w.pubkey()).collect();
    let creator = TestKey::new(41);
    let pdas = pool_pdas(&creator.pubkey(), 77);
    let params = PoolParams {
        pool_seed: 77,
        gate_signer: Pubkey::default(),
        betting_close_time: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 20_000,
        num_outcomes: 3,
        max_stake_per_user: 0,
        terms_hash: [8u8; 32],
        resolver: inline_config(witness_keys, 2, false, true),
    };
    env.svm
        .execute(
            &create_pool_ix(env.mint, creator.pubkey(), &pdas, &params, None),
            &[&creator],
        )
        .expect("create gated pool");

    // Witness #1 bets 1 token into the pool (creates a staked position).
    let w1_ata = env.fund_token_account(witnesses[1].pubkey(), 100);
    let (w1_pos, _) = position_pda(&pdas.pool, &witnesses[1].pubkey());
    env.svm
        .execute(
            &place_bet_ix(
                witnesses[1].pubkey(),
                &pdas,
                w1_pos,
                env.mint,
                w1_ata,
                1,
                1,
                None,
                0,
                None,
                vec![],
            ),
            &[&witnesses[1]],
        )
        .expect("staked witness bet");
    // Honest bettor on outcome 2.
    let bettor = TestKey::new(52);
    let bettor_ata = env.fund_token_account(bettor.pubkey(), 1_000);
    let (pos, _) = position_pda(&pdas.pool, &bettor.pubkey());
    env.svm
        .execute(
            &place_bet_ix(
                bettor.pubkey(),
                &pdas,
                pos,
                env.mint,
                bettor_ata,
                2,
                500,
                None,
                0,
                None,
                vec![],
            ),
            &[&bettor],
        )
        .expect("honest bet");

    env.svm.advance(6_000);
    let payer = TestKey::new(60);
    env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally = tally_pda(&pdas.pool, 2).0;

    // Witness #1's own vote is rejected when the position proof is provided...
    let vote_w1 = record_witness_votes_ix(
        payer.pubkey(),
        pdas.pool,
        tally,
        2,
        2,
        None,
        vec![signer(witnesses[1].pubkey()), readonly(w1_pos)],
    );
    assert_eq!(
        env.svm.execute(&vote_w1, &[&payer, &witnesses[1]]),
        Err(err_code(OpenBetSolanaError::StakedWitnessForbidden))
    );
    // ...and when the required position proof is missing entirely.
    let vote_w1_no_proof = record_witness_votes_ix(
        payer.pubkey(),
        pdas.pool,
        tally,
        2,
        2,
        None,
        vec![signer(witnesses[1].pubkey())],
    );
    assert_eq!(
        env.svm.execute(&vote_w1_no_proof, &[&payer, &witnesses[1]]),
        Err(err_code(OpenBetSolanaError::StakedWitnessForbidden))
    );
    // Staked witness voting via Ed25519 is also rejected.
    let w1_msg = format_witness_vote_message(
        &openbet_solana::id(),
        "pool",
        &pdas.pool,
        u64::from_le_bytes(
            env.svm.account(&pdas.pool).unwrap().data[23..31]
                .try_into()
                .unwrap(),
        ),
        2,
    );
    let w1_ed = build_ed25519_instruction_for_signatures(
        &[(witnesses[1].pubkey(), witnesses[1].sign(w1_msg.as_bytes()))],
        w1_msg.as_bytes(),
    );
    assert_eq!(
        env.svm.execute_tx(
            &[
                w1_ed,
                record_witness_votes_ix(
                    payer.pubkey(),
                    pdas.pool,
                    tally,
                    2,
                    2,
                    Some(0),
                    vec![instructions_sysvar_meta(), readonly(w1_pos)],
                ),
            ],
            &[&payer],
        ),
        Err(err_code(OpenBetSolanaError::StakedWitnessForbidden))
    );

    // Honest unstaked witnesses #0 and #2 still reach 2-of-3 quorum, each
    // providing their (uninitialized) position PDA as proof.
    let (w0_pos, _) = position_pda(&pdas.pool, &witnesses[0].pubkey());
    let (w2_pos, _) = position_pda(&pdas.pool, &witnesses[2].pubkey());
    let vote_w0 = record_witness_votes_ix(
        payer.pubkey(),
        pdas.pool,
        tally,
        2,
        2,
        None,
        vec![signer(witnesses[0].pubkey()), readonly(w0_pos)],
    );
    env.svm
        .execute(&vote_w0, &[&payer, &witnesses[0]])
        .expect("honest witness 0");
    let vote_w2 = record_witness_votes_ix(
        payer.pubkey(),
        pdas.pool,
        tally,
        2,
        2,
        None,
        vec![signer(witnesses[2].pubkey()), readonly(w2_pos)],
    );
    env.svm
        .execute(&vote_w2, &[&payer, &witnesses[2]])
        .expect("honest witness 2");
    env.svm
        .execute(&resolve_pool_ix(pdas.pool, tally, 2), &[&payer])
        .expect("honest quorum resolves despite staked witness");
    assert_eq!(env.svm.account(&pdas.pool).unwrap().data[14], 2);

    // --- Core: maker/taker as witness forbidden, honest witnesses succeed ---
    let witnesses_core: Vec<TestKey> = (0..3).map(|i| TestKey::new(120 + i)).collect();
    let core_keys: Vec<Pubkey> = witnesses_core.iter().map(|w| w.pubkey()).collect();
    let mut fixture = setup_core(inline_config(core_keys.clone(), 2, true, true));
    let maker_key = fixture.maker.pubkey();
    let taker_key = fixture.taker.pubkey();
    // Witness list includes the maker: taker as witness is also staked.
    assert_ne!(maker_key, core_keys[0]);
    let tally_core = tally_pda(&fixture.pdas.bet, 1).0;
    let payer_core = TestKey::new(61);
    fixture
        .env
        .svm
        .add_system_account(payer_core.pubkey(), DEFAULT_LAMPORTS);
    let vote_honest = record_witness_votes_ix(
        payer_core.pubkey(),
        fixture.pdas.bet,
        tally_core,
        1,
        1,
        None,
        vec![
            signer(witnesses_core[0].pubkey()),
            signer(witnesses_core[1].pubkey()),
        ],
    );
    fixture
        .env
        .svm
        .execute(
            &vote_honest,
            &[&payer_core, &witnesses_core[0], &witnesses_core[1]],
        )
        .expect("honest core witnesses");
    fixture
        .env
        .svm
        .execute(
            &resolve_bet_ix(fixture.pdas.bet, tally_core, 1),
            &[&payer_core],
        )
        .expect("resolve core");
    assert_eq!(
        fixture.env.svm.account(&fixture.pdas.bet).unwrap().data[12],
        1
    );

    // Core market where maker and taker are witnesses: both votes are rejected
    // with StakedWitnessForbidden, while a third honest witness can still vote.
    let mut fixture2 = setup_core(inline_config(
        vec![
            TestKey::new(11).pubkey(),
            TestKey::new(12).pubkey(),
            core_keys[1],
        ],
        2,
        true,
        true,
    ));
    let tally2 = tally_pda(&fixture2.pdas.bet, 2).0;
    let maker_vote = record_witness_votes_ix(
        payer_core.pubkey(),
        fixture2.pdas.bet,
        tally2,
        1,
        2,
        None,
        vec![signer(fixture2.maker.pubkey())],
    );
    let maker_clone = fixture2.maker.clone();
    assert_eq!(
        fixture2
            .env
            .svm
            .execute(&maker_vote, &[&payer_core, &maker_clone]),
        Err(err_code(OpenBetSolanaError::StakedWitnessForbidden))
    );
    let taker_vote = record_witness_votes_ix(
        payer_core.pubkey(),
        fixture2.pdas.bet,
        tally2,
        1,
        2,
        None,
        vec![signer(fixture2.taker.pubkey())],
    );
    let taker_clone = fixture2.taker.clone();
    assert_eq!(
        fixture2
            .env
            .svm
            .execute(&taker_vote, &[&payer_core, &taker_clone]),
        Err(err_code(OpenBetSolanaError::StakedWitnessForbidden))
    );
    // Honest witness (index 2) still votes; threshold is 2, so one more is needed.
    let honest_vote = record_witness_votes_ix(
        payer_core.pubkey(),
        fixture2.pdas.bet,
        tally2,
        1,
        2,
        None,
        vec![signer(core_keys[1])],
    );
    let honest_key = TestKey::new(121);
    assert_eq!(honest_key.pubkey(), core_keys[1]);
    fixture2
        .env
        .svm
        .execute(&honest_vote, &[&payer_core, &honest_key])
        .expect("honest witness votes");
    assert_eq!(
        fixture2.env.svm.execute(
            &resolve_bet_ix(fixture2.pdas.bet, tally2, 2),
            &[&payer_core]
        ),
        Err(err_code(OpenBetSolanaError::InsufficientSignatures))
    );
    let _ = (taker_key, pos);
}

// ---------------------------------------------------------------------------
// Hostile Ed25519 offset-spoofing tests
// ---------------------------------------------------------------------------

/// Build an `AccountInfo` for the instructions sysvar from raw instructions.
fn sysvar_account_info<'a>(
    data: &'a mut [u8],
    lamports: &'a mut u64,
    key: &'a Pubkey,
    owner: &'a Pubkey,
) -> AccountInfo<'a> {
    AccountInfo::new(key, false, false, lamports, data, owner, false, 0)
}

fn build_sysvar_data(instructions: &[Instruction], current_index: u16) -> Vec<u8> {
    let borrowed: Vec<BorrowedInstruction> = instructions
        .iter()
        .map(|ix| BorrowedInstruction {
            program_id: &ix.program_id,
            accounts: ix
                .accounts
                .iter()
                .map(|meta| BorrowedAccountMeta {
                    pubkey: &meta.pubkey,
                    is_signer: meta.is_signer,
                    is_writable: meta.is_writable,
                })
                .collect(),
            data: &ix.data,
        })
        .collect();
    let mut data = construct_instructions_data(&borrowed);
    store_current_index(&mut data, current_index);
    data
}

/// Mutate the program_id_instruction_index of entry `k`.
fn set_entry_field(data: &mut [u8], k: usize, field_offset: usize, value: u16) {
    let base = 2 + 14 * k + field_offset;
    data[base..base + 2].copy_from_slice(&value.to_le_bytes());
}

#[test]
fn hostile_ed25519_message_mutation_rejected() {
    let witnesses: Vec<TestKey> = (0..3).map(|i| TestKey::new(100 + i)).collect();
    let witness_keys: Vec<Pubkey> = witnesses.iter().map(|w| w.pubkey()).collect();
    let mut fixture = setup_core(inline_config(witness_keys, 2, true, false));

    let message = format_witness_vote_message(
        &openbet_solana::id(),
        "core",
        &fixture.pdas.bet,
        fixture.created_slot,
        1,
    );
    // Flip one byte of the message (the outcome digit) and sign the mutated message.
    let mut mutated = message.clone().into_bytes();
    let pos = mutated.len() - 1;
    mutated[pos] = if mutated[pos] == b'1' { b'2' } else { b'1' };
    assert_ne!(mutated, message.as_bytes());
    let mutated_msg = String::from_utf8(mutated).unwrap();
    let ed_ix = build_ed25519_instruction_for_signatures(
        &[
            (
                witnesses[0].pubkey(),
                witnesses[0].sign(mutated_msg.as_bytes()),
            ),
            (
                witnesses[1].pubkey(),
                witnesses[1].sign(mutated_msg.as_bytes()),
            ),
        ],
        mutated_msg.as_bytes(),
    );
    let tally = tally_pda(&fixture.pdas.bet, 1).0;
    let payer = TestKey::new(60);
    fixture
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let vote_ix = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        tally,
        1,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    // Signatures verify against the mutated message, but the program requires
    // the canonical message -> InvalidSignature.
    assert_eq!(
        fixture.env.svm.execute_tx(&[ed_ix, vote_ix], &[&payer]),
        Err(err_code(OpenBetSolanaError::InvalidSignature))
    );
}

#[test]
fn hostile_ed25519_cross_instruction_index_rejected() {
    let witnesses: Vec<TestKey> = (0..3).map(|i| TestKey::new(100 + i)).collect();
    let witness_keys: Vec<Pubkey> = witnesses.iter().map(|w| w.pubkey()).collect();
    let mut fixture = setup_core(inline_config(witness_keys, 2, true, false));
    let message = format_witness_vote_message(
        &openbet_solana::id(),
        "core",
        &fixture.pdas.bet,
        fixture.created_slot,
        1,
    );
    let mut ed_ix = build_ed25519_instruction_for_signatures(
        &[
            (witnesses[0].pubkey(), witnesses[0].sign(message.as_bytes())),
            (witnesses[1].pubkey(), witnesses[1].sign(message.as_bytes())),
        ],
        message.as_bytes(),
    );

    // (b) public_key_instruction_index != 0xFFFF (redirect to another instruction).
    for (entry, field_offset) in [(0usize, 6usize), (1, 6), (0, 2), (1, 2), (0, 12), (1, 12)] {
        let mut crafted = ed_ix.clone();
        set_entry_field(&mut crafted.data, entry, field_offset, 0);
        // Directly exercise the program parser on a real instructions-sysvar data blob.
        let sysvar_data = build_sysvar_data(&[crafted.clone()], 1);
        let key = INSTRUCTIONS_SYSVAR_ID;
        let mut lamports = 1u64;
        let mut data_copy = sysvar_data;
        let info = sysvar_account_info(&mut data_copy, &mut lamports, &key, &key);
        assert_eq!(
            extract_verified_ed25519_signers(&info, 0, message.as_bytes()),
            Err(err_code(OpenBetSolanaError::InvalidSignature)),
            "entry {entry} field {field_offset} spoof must be rejected"
        );
    }

    // (b) Through the whole transaction: harness precompile emulation also rejects it,
    // so the vote tally is never created.
    set_entry_field(&mut ed_ix.data, 0, 6, 0);
    let tally = tally_pda(&fixture.pdas.bet, 1).0;
    let payer = TestKey::new(60);
    fixture
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let vote_ix = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        tally,
        1,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    assert!(fixture
        .env
        .svm
        .execute_tx(&[ed_ix, vote_ix], &[&payer])
        .is_err());
    assert!(fixture.env.svm.account(&tally).is_none());
}

#[test]
fn hostile_ed25519_pubkey_offset_redirection_rejected() {
    let witnesses: Vec<TestKey> = (0..3).map(|i| TestKey::new(100 + i)).collect();
    let witness_keys: Vec<Pubkey> = witnesses.iter().map(|w| w.pubkey()).collect();
    let mut fixture = setup_core(inline_config(witness_keys, 2, true, false));
    let message = format_witness_vote_message(
        &openbet_solana::id(),
        "core",
        &fixture.pdas.bet,
        fixture.created_slot,
        1,
    );

    // Attacker signs the canonical message, but the entry's public_key_offset points
    // to the attacker key while the real witness pubkey is placed elsewhere in the data.
    let attacker = TestKey::new(250);
    let mut crafted = build_ed25519_instruction_for_signatures(
        &[(attacker.pubkey(), attacker.sign(message.as_bytes()))],
        message.as_bytes(),
    );
    // Append the real witness pubkey at the end (not referenced by pk_offset).
    crafted
        .data
        .extend_from_slice(witnesses[0].pubkey().as_ref());
    // Signature still verifies for the attacker key (harness passes), but the program
    // recovers the attacker as the signer -> NotAWitness.
    let tally = tally_pda(&fixture.pdas.bet, 1).0;
    let payer = TestKey::new(60);
    fixture
        .env
        .svm
        .add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let vote_ix = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        tally,
        1,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    assert_eq!(
        fixture
            .env
            .svm
            .execute_tx(&[crafted.clone(), vote_ix], &[&payer]),
        Err(err_code(OpenBetSolanaError::NotAWitness))
    );

    // Mixing one real witness signature + one spoofed attacker signature still
    // leaves only 1 valid witness -> resolution fails with InsufficientSignatures.
    let mut entries_ix = build_ed25519_instruction_for_signatures(
        &[
            (witnesses[0].pubkey(), witnesses[0].sign(message.as_bytes())),
            (attacker.pubkey(), attacker.sign(message.as_bytes())),
        ],
        message.as_bytes(),
    );
    entries_ix
        .data
        .extend_from_slice(witnesses[1].pubkey().as_ref());
    let vote_ix2 = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        tally,
        1,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    // First tx records witness 0 (attacker part makes the tx fail with NotAWitness).
    assert_eq!(
        fixture
            .env
            .svm
            .execute_tx(&[entries_ix, vote_ix2], &[&payer]),
        Err(err_code(OpenBetSolanaError::NotAWitness))
    );

    // Only the real witness vote is recorded; resolution still lacks quorum.
    let solo_ix = build_ed25519_instruction_for_signatures(
        &[(witnesses[0].pubkey(), witnesses[0].sign(message.as_bytes()))],
        message.as_bytes(),
    );
    let vote_ix3 = record_witness_votes_ix(
        payer.pubkey(),
        fixture.pdas.bet,
        tally,
        1,
        1,
        Some(0),
        vec![instructions_sysvar_meta()],
    );
    fixture
        .env
        .svm
        .execute_tx(&[solo_ix, vote_ix3], &[&payer])
        .expect("record real witness 0");
    assert_eq!(
        fixture
            .env
            .svm
            .execute(&resolve_bet_ix(fixture.pdas.bet, tally, 1), &[&payer]),
        Err(err_code(OpenBetSolanaError::InsufficientSignatures))
    );
}

#[test]
fn core_bet_with_reusable_witness_set() {
    // A 1v1 Core bet bound to a frozen `WitnessSetAccount` (SocialMultisigSet).
    let mut env = Env::new();
    let creator = TestKey::new(41);
    let witnesses: Vec<TestKey> = (0..4).map(|i| TestKey::new(130 + i)).collect();
    let witness_keys: Vec<Pubkey> = witnesses.iter().map(|w| w.pubkey()).collect();
    let (set_pda, _) = witness_set_pda(&creator.pubkey(), 12);
    env.svm
        .execute(
            &init_witness_set_ix(creator.pubkey(), set_pda, 12, witness_keys.clone()),
            &[&creator],
        )
        .expect("init set");
    env.svm
        .execute(
            &freeze_witness_set_ix(creator.pubkey(), set_pda),
            &[&creator],
        )
        .expect("freeze set");

    let maker = TestKey::new(11);
    let taker = TestKey::new(12);
    let maker_ata = env.fund_token_account(maker.pubkey(), 1_000);
    let taker_ata = env.fund_token_account(taker.pubkey(), 1_000);
    let pdas = bet_pdas(&maker.pubkey(), 77);
    let resolver = set_config(set_pda, 4, 2, true, false);
    let params = BetParams {
        bet_seed: 77,
        designated_taker: Pubkey::default(),
        maker_stake: 300,
        taker_stake: 700,
        accept_deadline: NOW + 1_000,
        expiry: NOW + 5_000,
        resolve_deadline: NOW + 20_000,
        terms_hash: [1u8; 32],
        resolver,
    };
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
        .expect("create core bet with witness set");
    env.svm
        .execute(
            &accept_bet_ix(taker.pubkey(), &pdas, env.mint, taker_ata),
            &[&taker],
        )
        .expect("accept");

    let payer = TestKey::new(60);
    env.svm.add_system_account(payer.pubkey(), DEFAULT_LAMPORTS);
    let tally = tally_pda(&pdas.bet, 2).0;
    // The witness set account must be the first remaining account.
    let vote_ix = record_witness_votes_ix(
        payer.pubkey(),
        pdas.bet,
        tally,
        1,
        2,
        None,
        vec![
            readonly(set_pda),
            signer(witnesses[0].pubkey()),
            signer(witnesses[1].pubkey()),
        ],
    );
    env.svm
        .execute(&vote_ix, &[&payer, &witnesses[0], &witnesses[1]])
        .expect("record votes with witness set");
    // Wrong witness set account is rejected.
    let other_set = witness_set_pda(&creator.pubkey(), 13).0;
    env.svm
        .execute(
            &init_witness_set_ix(creator.pubkey(), other_set, 13, witness_keys[..1].to_vec()),
            &[&creator],
        )
        .expect("init other set");
    env.svm
        .execute(
            &freeze_witness_set_ix(creator.pubkey(), other_set),
            &[&creator],
        )
        .expect("freeze other set");
    let wrong_set_vote = record_witness_votes_ix(
        payer.pubkey(),
        pdas.bet,
        tally,
        1,
        2,
        None,
        vec![readonly(other_set), signer(witnesses[2].pubkey())],
    );
    assert_eq!(
        env.svm.execute(&wrong_set_vote, &[&payer, &witnesses[2]]),
        Err(err_code(OpenBetSolanaError::InvalidPda))
    );

    env.svm
        .execute(&resolve_bet_ix(pdas.bet, tally, 2), &[&payer])
        .expect("resolve with witness set");
    {
        let bet = env.svm.account(&pdas.bet).unwrap();
        assert_eq!(bet.data[11], 4);
        assert_eq!(bet.data[12], 2);
    }
    env.svm
        .execute(
            &close_vote_tally_ix(payer.pubkey(), pdas.bet, tally, TestKey::new(70).pubkey()),
            &[&payer],
        )
        .expect("close tally after resolution");
}
