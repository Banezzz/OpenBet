//! Deterministic golden vectors (`solana/golden-vectors.json`) for TypeScript
//! parity verification, plus exact account layout offset assertions.

use std::path::PathBuf;

use openbet_solana::{
    instruction::OpenBetInstruction,
    pda::{
        derive_bet_auth_pda, derive_bet_pda, derive_bet_vault_pda, derive_optimistic_auth_pda,
        derive_optimistic_state_pda, derive_optimistic_tally_pda, derive_optimistic_vault_pda,
        derive_order_auth_pda, derive_order_fill_pda, derive_order_pda, derive_order_vault_pda,
        derive_pool_auth_pda, derive_pool_pda, derive_pool_vault_pda, derive_position_pda,
        derive_tally_pda, derive_witness_set_pda,
    },
    pyth::PRICE_UPDATE_V2_DISCRIMINATOR,
    state::{
        BetAccount, MultisigInlineConfig, OptimisticArbiterSpec, OptimisticConfig,
        OptimisticStateAccount, OptimisticTallyAccount, OrderAccount, OrderFillAccount,
        PoolAccount, PoolPositionAccount, PriceMode, PythConfig, ResolverSpec, VoteTallyAccount,
        WitnessSetAccount, BET_DISCRIMINATOR, BET_STATUS_LOCKED, BET_STATUS_OPEN,
        CLOSED_MARKET_DISCRIMINATOR, CLOSED_MARKET_TOMBSTONE_LEN, MAX_POOL_OUTCOMES, MUTUAL_NONE,
        OPTIMISTIC_STATE_DISCRIMINATOR, OPTIMISTIC_STATUS_CHALLENGED,
        OPTIMISTIC_TALLY_DISCRIMINATOR, ORDER_DISCRIMINATOR, ORDER_FILL_DISCRIMINATOR,
        POOL_DISCRIMINATOR, POOL_POSITION_DISCRIMINATOR, POOL_STATUS_OPEN,
        VOTE_TALLY_DISCRIMINATOR, WITNESS_SET_DISCRIMINATOR,
    },
};
use serde_json::{json, Value};
use solana_program::pubkey::Pubkey;

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn b58(pubkey: &Pubkey) -> String {
    pubkey.to_string()
}

fn fixed(byte: u8) -> Pubkey {
    Pubkey::new_from_array([byte; 32])
}

fn pda_json(pda: &(Pubkey, u8)) -> Value {
    json!({ "address": b58(&pda.0), "bump": pda.1 })
}

fn ix_json(instruction: &OpenBetInstruction, tag: u8) -> Value {
    let bytes = instruction.pack();
    assert_eq!(
        bytes.first().copied(),
        Some(tag),
        "instruction tag mismatch for {instruction:?}"
    );
    json!({ "tag": tag, "borshHex": hex(&bytes) })
}

/// Build the complete deterministic golden-vector document.
fn build_golden_vectors() -> Value {
    let program_id = openbet_solana::id();
    let maker = fixed(1);
    let creator = fixed(2);
    let bettor = fixed(3);
    let mint = fixed(4);
    let taker = fixed(5);
    let witness_a = fixed(6);
    let witness_b = fixed(7);
    let witness_c = fixed(8);
    let gate_signer = fixed(9);
    let recipient = fixed(10);
    let destination = fixed(11);
    let other_witness_set = fixed(12);
    let terms_hash = [0xAAu8; 32];
    let feed_id = [0x42u8; 32];

    let bet_seed = 1u64;
    let pool_seed = 7u64;
    let set_seed = 3u64;
    let order_seed = 9u64;
    let outcome = 1u8;
    let filler = bettor;

    // --- PDAs ---
    let witness_set = derive_witness_set_pda(&program_id, &creator, set_seed);
    let bet = derive_bet_pda(&program_id, &maker, bet_seed);
    let bet_auth = derive_bet_auth_pda(&program_id, &bet.0);
    let bet_vault = derive_bet_vault_pda(&program_id, &bet.0);
    let pool = derive_pool_pda(&program_id, &creator, pool_seed);
    let pool_auth = derive_pool_auth_pda(&program_id, &pool.0);
    let pool_vault = derive_pool_vault_pda(&program_id, &pool.0);
    let position = derive_position_pda(&program_id, &pool.0, &bettor);
    let tally = derive_tally_pda(&program_id, &bet.0, outcome);
    let opt_state = derive_optimistic_state_pda(&program_id, &bet.0);
    let opt_auth = derive_optimistic_auth_pda(&program_id, &bet.0);
    let opt_vault = derive_optimistic_vault_pda(&program_id, &bet.0);
    let opt_tally = derive_optimistic_tally_pda(&program_id, &bet.0, outcome, false);
    let order = derive_order_pda(&program_id, &maker, order_seed);
    let order_auth = derive_order_auth_pda(&program_id, &order.0);
    let order_vault = derive_order_vault_pda(&program_id, &order.0);
    let order_fill = derive_order_fill_pda(&program_id, &order.0, &filler);

    let pdas = json!({
        "inputs": {
            "maker": b58(&maker),
            "creator": b58(&creator),
            "bettor": b58(&bettor),
            "betSeed": bet_seed.to_string(),
            "poolSeed": pool_seed.to_string(),
            "setSeed": set_seed.to_string(),
            "outcome": outcome,
            "optimisticRulingOutcome": outcome,
            "optimisticRefundBothBonds": false,
            "orderSeed": order_seed.to_string(),
            "filler": b58(&filler),
        },
        "witnessSet": pda_json(&witness_set),
        "bet": pda_json(&bet),
        "betAuth": pda_json(&bet_auth),
        "betVault": pda_json(&bet_vault),
        "pool": pda_json(&pool),
        "poolAuth": pda_json(&pool_auth),
        "poolVault": pda_json(&pool_vault),
        "position": pda_json(&position),
        "tally": pda_json(&tally),
        "optimisticState": pda_json(&opt_state),
        "optimisticAuth": pda_json(&opt_auth),
        "optimisticVault": pda_json(&opt_vault),
        "optimisticTally": pda_json(&opt_tally),
        "order": pda_json(&order),
        "orderAuth": pda_json(&order_auth),
        "orderVault": pda_json(&order_vault),
        "orderFill": pda_json(&order_fill),
    });

    // --- Messages ---
    let mutual_slot = 123_456u64;
    let mutual_outcome = 2u8;
    let mutual_deadline = 1_800_000_000i64;
    let mutual_text = openbet_solana::ed25519::format_mutual_resolve_message(
        &program_id,
        &bet.0,
        mutual_slot,
        mutual_outcome,
        mutual_deadline,
    );

    let invite_slot = 234_567u64;
    let invite_deadline = 1_800_000_000i64;
    let invite_text = openbet_solana::ed25519::format_pool_invite_message(
        &program_id,
        &pool.0,
        invite_slot,
        &bettor,
        invite_deadline,
    );

    let vote_core_text = openbet_solana::ed25519::format_witness_vote_message(
        &program_id,
        "core",
        &bet.0,
        mutual_slot,
        outcome,
    );
    let vote_pool_text = openbet_solana::ed25519::format_witness_vote_message(
        &program_id,
        "pool",
        &pool.0,
        invite_slot,
        outcome,
    );
    let arbitrate_core_text = openbet_solana::ed25519::format_arbitrate_vote_message(
        &program_id,
        1,
        &bet.0,
        mutual_slot,
        outcome,
        false,
    )
    .expect("format arbitrate core message");
    let arbitrate_pool_text = openbet_solana::ed25519::format_arbitrate_vote_message(
        &program_id,
        2,
        &pool.0,
        invite_slot,
        outcome,
        true,
    )
    .expect("format arbitrate pool message");
    let order_invite_text = openbet_solana::ed25519::format_order_invite_message(
        &program_id,
        &order.0,
        invite_slot,
        &filler,
        invite_deadline,
    );
    let vote_order_text = openbet_solana::ed25519::format_witness_vote_message(
        &program_id,
        "order",
        &order.0,
        mutual_slot,
        outcome,
    );
    let arbitrate_order_text = openbet_solana::ed25519::format_arbitrate_vote_message(
        &program_id,
        3,
        &order.0,
        mutual_slot,
        outcome,
        false,
    )
    .expect("format arbitrate order message");

    let messages = json!({
        "mutualResolve": {
            "inputs": {
                "programId": b58(&program_id),
                "bet": b58(&bet.0),
                "createdSlot": mutual_slot.to_string(),
                "outcome": mutual_outcome,
                "deadline": mutual_deadline.to_string(),
            },
            "utf8": mutual_text,
            "hex": hex(mutual_text.as_bytes()),
        },
        "poolInvite": {
            "inputs": {
                "programId": b58(&program_id),
                "pool": b58(&pool.0),
                "createdSlot": invite_slot.to_string(),
                "bettor": b58(&bettor),
                "deadline": invite_deadline.to_string(),
            },
            "utf8": invite_text,
            "hex": hex(invite_text.as_bytes()),
        },
        "witnessVoteCore": {
            "inputs": {
                "programId": b58(&program_id),
                "kind": "core",
                "market": b58(&bet.0),
                "createdSlot": mutual_slot.to_string(),
                "outcome": outcome,
            },
            "utf8": vote_core_text,
            "hex": hex(vote_core_text.as_bytes()),
        },
        "witnessVotePool": {
            "inputs": {
                "programId": b58(&program_id),
                "kind": "pool",
                "market": b58(&pool.0),
                "createdSlot": invite_slot.to_string(),
                "outcome": outcome,
            },
            "utf8": vote_pool_text,
            "hex": hex(vote_pool_text.as_bytes()),
        },
        "arbitrateVoteCore": {
            "inputs": {
                "programId": b58(&program_id),
                "marketKind": 1,
                "market": b58(&bet.0),
                "createdSlot": mutual_slot.to_string(),
                "rulingOutcome": outcome,
                "refundBothBonds": false,
            },
            "utf8": arbitrate_core_text,
            "hex": hex(arbitrate_core_text.as_bytes()),
        },
        "arbitrateVotePool": {
            "inputs": {
                "programId": b58(&program_id),
                "marketKind": 2,
                "market": b58(&pool.0),
                "createdSlot": invite_slot.to_string(),
                "rulingOutcome": outcome,
                "refundBothBonds": true,
            },
            "utf8": arbitrate_pool_text,
            "hex": hex(arbitrate_pool_text.as_bytes()),
        },
        "orderInvite": {
            "inputs": {
                "programId": b58(&program_id),
                "order": b58(&order.0),
                "createdSlot": invite_slot.to_string(),
                "filler": b58(&filler),
                "deadline": invite_deadline.to_string(),
            },
            "utf8": order_invite_text,
            "hex": hex(order_invite_text.as_bytes()),
        },
        "witnessVoteOrder": {
            "inputs": {
                "programId": b58(&program_id),
                "kind": "order",
                "market": b58(&order.0),
                "createdSlot": mutual_slot.to_string(),
                "outcome": outcome,
            },
            "utf8": vote_order_text,
            "hex": hex(vote_order_text.as_bytes()),
        },
        "arbitrateVoteOrder": {
            "inputs": {
                "programId": b58(&program_id),
                "marketKind": 3,
                "market": b58(&order.0),
                "createdSlot": mutual_slot.to_string(),
                "rulingOutcome": outcome,
                "refundBothBonds": false,
            },
            "utf8": arbitrate_order_text,
            "hex": hex(arbitrate_order_text.as_bytes()),
        },
    });

    // --- Instructions ---
    let inline_resolver = ResolverSpec::SocialMultisigInline(MultisigInlineConfig {
        witnesses: vec![witness_a, witness_b, witness_c],
        threshold: 2,
        allow_early_resolve: false,
        forbid_staked_witness: true,
    });
    let pyth_resolver = ResolverSpec::PythPrice(PythConfig {
        feed_id,
        target_price: 100_00000000,
        expected_expo: -8,
        max_conf: 50,
        mode: PriceMode::ExpiryGte,
        max_staleness: 120,
        touch_challenge_window: 0,
    });
    let created_at = 1_000_000i64;
    let created_slot = 123_456u64;
    let accept_deadline = created_at + 1_000;
    let betting_close_time = created_at + 1_000;
    let expiry = created_at + 5_000;
    let resolve_deadline = created_at + 10_000;
    let sig_deadline = 1_800_000_000i64;

    let init_witness_set = OpenBetInstruction::InitWitnessSet {
        set_seed,
        initial_witnesses: vec![witness_a, witness_b],
    };
    let append_witnesses = OpenBetInstruction::AppendWitnesses {
        witnesses: vec![witness_c],
    };
    let freeze_witness_set = OpenBetInstruction::FreezeWitnessSet;
    let create_bet_inline = OpenBetInstruction::CreateBet {
        bet_seed,
        designated_taker: taker,
        maker_stake: 300,
        taker_stake: 700,
        accept_deadline,
        expiry,
        resolve_deadline,
        terms_hash,
        resolver: inline_resolver.clone(),
    };
    let create_bet_pyth = OpenBetInstruction::CreateBet {
        bet_seed,
        designated_taker: Pubkey::default(),
        maker_stake: 300,
        taker_stake: 700,
        accept_deadline,
        expiry,
        resolve_deadline,
        terms_hash,
        resolver: pyth_resolver.clone(),
    };
    let optimistic_config_inline = OptimisticConfig {
        bond_amount: 500,
        challenge_window: 3_600,
        settlement_buffer: 3_600,
        arbiters: OptimisticArbiterSpec::Inline(vec![witness_a, witness_b, witness_c]),
        arbiter_threshold: 2,
        allow_early_propose: true,
        forbid_staked_arbiter: true,
    };
    let optimistic_config_set = OptimisticConfig {
        bond_amount: 500,
        challenge_window: 7_200,
        settlement_buffer: 3_600,
        arbiters: OptimisticArbiterSpec::Set {
            witness_set: witness_set.0,
            witness_count: 3,
        },
        arbiter_threshold: 2,
        allow_early_propose: false,
        forbid_staked_arbiter: false,
    };
    let optimistic_expiry = created_at + 2_000;
    let create_bet_optimistic = OpenBetInstruction::CreateBet {
        bet_seed,
        designated_taker: taker,
        maker_stake: 300,
        taker_stake: 700,
        accept_deadline,
        expiry: optimistic_expiry,
        resolve_deadline,
        terms_hash,
        resolver: ResolverSpec::OptimisticBond(optimistic_config_inline.clone()),
    };
    let cancel_bet = OpenBetInstruction::CancelBet;
    let accept_bet = OpenBetInstruction::AcceptBet;
    let record_witness_votes = OpenBetInstruction::RecordWitnessVotes {
        market_kind: 1,
        outcome,
        ed25519_ix_index: Some(0),
    };
    let resolve_bet = OpenBetInstruction::ResolveBet {
        outcome_or_flag: outcome,
    };
    let approve_mutual_resolve_bet = OpenBetInstruction::ApproveMutualResolveBet {
        outcome: mutual_outcome,
        deadline: mutual_deadline,
    };
    let mutual_resolve_bet = OpenBetInstruction::MutualResolveBet {
        outcome: mutual_outcome,
        deadline: mutual_deadline,
        ed25519_ix_index: 0,
    };
    let trigger_timeout_void_bet = OpenBetInstruction::TriggerTimeoutVoidBet;
    let claim_bet = OpenBetInstruction::ClaimBet;
    let create_pool = OpenBetInstruction::CreatePool {
        pool_seed,
        gate_signer,
        betting_close_time,
        expiry,
        resolve_deadline,
        num_outcomes: 3,
        max_stake_per_user: 0,
        terms_hash,
        resolver: inline_resolver.clone(),
    };
    let place_bet = OpenBetInstruction::PlaceBet {
        outcome_id: outcome,
        amount: 100,
        expected_user_total_before: Some(0),
        gate_deadline: sig_deadline,
        ed25519_ix_index: None,
    };
    let void_unmatched_pool = OpenBetInstruction::VoidUnmatchedPool;
    let resolve_pool = OpenBetInstruction::ResolvePool {
        outcome_or_flag: outcome,
    };
    let trigger_timeout_void_pool = OpenBetInstruction::TriggerTimeoutVoidPool;
    let claim_pool = OpenBetInstruction::ClaimPool;
    let close_claimed_position = OpenBetInstruction::CloseClaimedPosition;
    let close_vote_tally = OpenBetInstruction::CloseVoteTally;
    let propose_optimistic_outcome = OpenBetInstruction::ProposeOptimisticOutcome {
        market_kind: 1,
        outcome,
    };
    let challenge_optimistic_outcome =
        OpenBetInstruction::ChallengeOptimisticOutcome { market_kind: 1 };
    let record_arbitrate_votes = OpenBetInstruction::RecordArbitrateVotes {
        market_kind: 1,
        ruling_outcome: outcome,
        refund_both_bonds: false,
        ed25519_ix_index: Some(0),
    };
    let arbitrate_optimistic_outcome = OpenBetInstruction::ArbitrateOptimisticOutcome {
        market_kind: 1,
        ruling_outcome: outcome,
        refund_both_bonds: false,
    };
    let claim_optimistic_bond = OpenBetInstruction::ClaimOptimisticBond { market_kind: 1 };
    let close_optimistic_state = OpenBetInstruction::CloseOptimisticState { market_kind: 1 };
    let close_optimistic_tally = OpenBetInstruction::CloseOptimisticTally {
        market_kind: 1,
        ruling_outcome: outcome,
        refund_both_bonds: false,
    };
    let close_bet = OpenBetInstruction::CloseBet;
    let close_pool = OpenBetInstruction::ClosePool;
    let create_order = OpenBetInstruction::CreateOrder {
        order_seed,
        gate_signer,
        total_maker_stake: 300,
        total_taker_stake: 700,
        min_fill_amount: 50,
        max_fill_per_user: 250,
        fill_close_time: accept_deadline,
        expiry,
        resolve_deadline,
        terms_hash,
        resolver: inline_resolver.clone(),
    };
    let fill_order = OpenBetInstruction::FillOrder {
        amount: 100,
        expected_user_fill_before: Some(0),
        gate_deadline: sig_deadline,
        ed25519_ix_index: None,
    };
    let cancel_order = OpenBetInstruction::CancelOrder;
    let void_unmatched_order = OpenBetInstruction::VoidUnmatchedOrder;
    let withdraw_unmatched_order = OpenBetInstruction::WithdrawUnmatchedOrder;
    let resolve_order = OpenBetInstruction::ResolveOrder {
        outcome_or_flag: outcome,
    };
    let trigger_timeout_void_order = OpenBetInstruction::TriggerTimeoutVoidOrder;
    let claim_order = OpenBetInstruction::ClaimOrder;
    let close_order = OpenBetInstruction::CloseOrder;
    let close_order_fill = OpenBetInstruction::CloseOrderFill;

    let instructions = json!({
        "InitWitnessSet": ix_json(&init_witness_set, 0),
        "AppendWitnesses": ix_json(&append_witnesses, 1),
        "FreezeWitnessSet": ix_json(&freeze_witness_set, 2),
        "CreateBet": {
            "SocialMultisigInline": ix_json(&create_bet_inline, 3),
            "PythPrice": ix_json(&create_bet_pyth, 3),
            "OptimisticBond": ix_json(&create_bet_optimistic, 3),
        },
        "CancelBet": ix_json(&cancel_bet, 4),
        "AcceptBet": ix_json(&accept_bet, 5),
        "RecordWitnessVotes": ix_json(&record_witness_votes, 6),
        "ResolveBet": ix_json(&resolve_bet, 7),
        "ApproveMutualResolveBet": ix_json(&approve_mutual_resolve_bet, 8),
        "MutualResolveBet": ix_json(&mutual_resolve_bet, 9),
        "TriggerTimeoutVoidBet": ix_json(&trigger_timeout_void_bet, 10),
        "ClaimBet": ix_json(&claim_bet, 11),
        "CreatePool": ix_json(&create_pool, 12),
        "PlaceBet": ix_json(&place_bet, 13),
        "VoidUnmatchedPool": ix_json(&void_unmatched_pool, 14),
        "ResolvePool": ix_json(&resolve_pool, 15),
        "TriggerTimeoutVoidPool": ix_json(&trigger_timeout_void_pool, 16),
        "ClaimPool": ix_json(&claim_pool, 17),
        "CloseClaimedPosition": ix_json(&close_claimed_position, 18),
        "CloseVoteTally": ix_json(&close_vote_tally, 19),
        "ProposeOptimisticOutcome": ix_json(&propose_optimistic_outcome, 20),
        "ChallengeOptimisticOutcome": ix_json(&challenge_optimistic_outcome, 21),
        "RecordArbitrateVotes": ix_json(&record_arbitrate_votes, 22),
        "ArbitrateOptimisticOutcome": ix_json(&arbitrate_optimistic_outcome, 23),
        "ClaimOptimisticBond": ix_json(&claim_optimistic_bond, 24),
        "CloseOptimisticState": ix_json(&close_optimistic_state, 25),
        "CloseOptimisticTally": ix_json(&close_optimistic_tally, 26),
        "CloseBet": ix_json(&close_bet, 27),
        "ClosePool": ix_json(&close_pool, 28),
        "CreateOrder": ix_json(&create_order, 29),
        "FillOrder": ix_json(&fill_order, 30),
        "CancelOrder": ix_json(&cancel_order, 31),
        "VoidUnmatchedOrder": ix_json(&void_unmatched_order, 32),
        "WithdrawUnmatchedOrder": ix_json(&withdraw_unmatched_order, 33),
        "ResolveOrder": ix_json(&resolve_order, 34),
        "TriggerTimeoutVoidOrder": ix_json(&trigger_timeout_void_order, 35),
        "ClaimOrder": ix_json(&claim_order, 36),
        "CloseOrder": ix_json(&close_order, 37),
        "CloseOrderFill": ix_json(&close_order_fill, 38),
    });

    // --- Sample accounts ---
    let bet_account = BetAccount {
        discriminator: BET_DISCRIMINATOR,
        bump: bet.1,
        auth_bump: bet_auth.1,
        vault_bump: bet_vault.1,
        status: BET_STATUS_LOCKED,
        final_outcome: 2,
        maker_claimed: false,
        taker_claimed: false,
        bet_seed,
        created_slot,
        created_at,
        maker,
        taker,
        mint,
        vault: bet_vault.0,
        maker_stake: 300,
        taker_stake: 700,
        accept_deadline,
        locked_at: created_at + 10,
        expiry,
        resolve_deadline,
        terms_hash,
        maker_mutual_outcome: MUTUAL_NONE,
        maker_mutual_deadline: 0,
        taker_mutual_outcome: MUTUAL_NONE,
        taker_mutual_deadline: 0,
        resolver: ResolverSpec::SocialMultisigInline(MultisigInlineConfig {
            witnesses: vec![witness_a, witness_b, witness_c],
            threshold: 2,
            allow_early_resolve: false,
            forbid_staked_witness: true,
        }),
    };
    let mut outcome_pools = [0u64; MAX_POOL_OUTCOMES];
    outcome_pools[0] = 300;
    outcome_pools[1] = 700;
    let pool_account = PoolAccount {
        discriminator: POOL_DISCRIMINATOR,
        bump: pool.1,
        auth_bump: pool_auth.1,
        vault_bump: pool_vault.1,
        status: POOL_STATUS_OPEN,
        num_outcomes: 3,
        active_outcomes_count: 2,
        final_outcome: 0,
        pool_seed,
        created_slot,
        created_at,
        creator,
        mint,
        vault: pool_vault.0,
        gate_signer,
        betting_close_time,
        expiry,
        resolve_deadline,
        max_stake_per_user: 1_000,
        total_pool: 1_000,
        outcome_pools,
        terms_hash,
        resolver: pyth_resolver,
    };
    let mut outcome_stakes = [0u64; MAX_POOL_OUTCOMES];
    outcome_stakes[0] = 300;
    outcome_stakes[1] = 200;
    let position_account = PoolPositionAccount {
        discriminator: POOL_POSITION_DISCRIMINATOR,
        bump: position.1,
        claimed: false,
        pool: pool.0,
        bettor,
        total_stake: 500,
        outcome_stakes,
    };
    let tally_account = VoteTallyAccount {
        discriminator: VOTE_TALLY_DISCRIMINATOR,
        bump: tally.1,
        market_kind: 1,
        outcome,
        payer: creator,
        market: bet.0,
        seen_mask: 0b101,
    };
    let witness_set_account = WitnessSetAccount {
        discriminator: WITNESS_SET_DISCRIMINATOR,
        bump: witness_set.1,
        frozen: true,
        set_seed,
        creator,
        witnesses: vec![witness_a, witness_b, witness_c],
    };
    let optimistic_state_account = OptimisticStateAccount {
        discriminator: OPTIMISTIC_STATE_DISCRIMINATOR,
        bump: opt_state.1,
        auth_bump: opt_auth.1,
        vault_bump: opt_vault.1,
        market_kind: 1,
        status: OPTIMISTIC_STATUS_CHALLENGED,
        proposed_outcome: 1,
        final_outcome: 2,
        refund_both_bonds: false,
        proposer_claimed: false,
        challenger_claimed: false,
        reserved: 0,
        market: bet.0,
        proposer: maker,
        challenger: taker,
        bond_amount: 500,
        proposed_at: created_at + 100,
        challenge_deadline: created_at + 3_700,
    };
    let optimistic_tally_account = OptimisticTallyAccount {
        discriminator: OPTIMISTIC_TALLY_DISCRIMINATOR,
        bump: opt_tally.1,
        market_kind: 1,
        ruling_outcome: outcome,
        refund_both_bonds: false,
        payer: creator,
        market: bet.0,
        seen_mask: 0b101,
    };
    let order_account = OrderAccount {
        discriminator: ORDER_DISCRIMINATOR,
        bump: order.1,
        auth_bump: order_auth.1,
        vault_bump: order_vault.1,
        status: BET_STATUS_OPEN,
        final_outcome: 0,
        maker_claimed: false,
        unmatched_withdrawn: false,
        filler_count: 2,
        order_seed,
        created_slot,
        created_at,
        maker,
        mint,
        vault: order_vault.0,
        gate_signer,
        total_maker_stake: 300,
        total_taker_stake: 700,
        filled_taker_stake: 400,
        matched_maker_stake: 171,
        claimed_filler_stake: 100,
        min_fill_amount: 50,
        max_fill_per_user: 250,
        fill_close_time: accept_deadline,
        expiry,
        resolve_deadline,
        terms_hash,
        resolver: inline_resolver,
    };
    let order_fill_account = OrderFillAccount {
        discriminator: ORDER_FILL_DISCRIMINATOR,
        bump: order_fill.1,
        claimed: false,
        order: order.0,
        filler,
        taker_stake: 100,
        matched_maker_stake: 42,
    };

    let bet_bytes = borsh::to_vec(&bet_account).unwrap();
    let pool_bytes = borsh::to_vec(&pool_account).unwrap();
    let position_bytes = borsh::to_vec(&position_account).unwrap();
    let tally_bytes = borsh::to_vec(&tally_account).unwrap();
    let witness_set_bytes = borsh::to_vec(&witness_set_account).unwrap();
    let optimistic_state_bytes = borsh::to_vec(&optimistic_state_account).unwrap();
    let optimistic_tally_bytes = borsh::to_vec(&optimistic_tally_account).unwrap();
    let order_bytes = borsh::to_vec(&order_account).unwrap();
    let order_fill_bytes = borsh::to_vec(&order_fill_account).unwrap();
    let optimistic_config_inline_bytes = borsh::to_vec(&optimistic_config_inline).unwrap();
    let optimistic_config_set_bytes = borsh::to_vec(&optimistic_config_set).unwrap();

    let accounts = json!({
        "BetAccount": { "borshHex": hex(&bet_bytes), "len": bet_bytes.len() },
        "PoolAccount": { "borshHex": hex(&pool_bytes), "len": pool_bytes.len() },
        "PoolPositionAccount": { "borshHex": hex(&position_bytes), "len": position_bytes.len() },
        "VoteTallyAccount": { "borshHex": hex(&tally_bytes), "len": tally_bytes.len() },
        "WitnessSetAccount": { "borshHex": hex(&witness_set_bytes), "len": witness_set_bytes.len() },
        "OptimisticStateAccount": { "borshHex": hex(&optimistic_state_bytes), "len": optimistic_state_bytes.len() },
        "OptimisticTallyAccount": { "borshHex": hex(&optimistic_tally_bytes), "len": optimistic_tally_bytes.len() },
        "OrderAccount": { "borshHex": hex(&order_bytes), "len": order_bytes.len() },
        "OrderFillAccount": { "borshHex": hex(&order_fill_bytes), "len": order_fill_bytes.len() },
    });

    json!({
        "programId": program_id.to_string(),
        "discriminators": {
            "WitnessSetAccount": hex(&WITNESS_SET_DISCRIMINATOR),
            "BetAccount": hex(&BET_DISCRIMINATOR),
            "PoolAccount": hex(&POOL_DISCRIMINATOR),
            "PoolPositionAccount": hex(&POOL_POSITION_DISCRIMINATOR),
            "VoteTallyAccount": hex(&VOTE_TALLY_DISCRIMINATOR),
            "OptimisticStateAccount": hex(&OPTIMISTIC_STATE_DISCRIMINATOR),
            "OptimisticTallyAccount": hex(&OPTIMISTIC_TALLY_DISCRIMINATOR),
            "OrderAccount": hex(&ORDER_DISCRIMINATOR),
            "OrderFillAccount": hex(&ORDER_FILL_DISCRIMINATOR),
            "ClosedMarketTombstone": hex(&CLOSED_MARKET_DISCRIMINATOR),
            "PriceUpdateV2": hex(&PRICE_UPDATE_V2_DISCRIMINATOR),
        },
        "tombstone": {
            "discriminator": hex(&CLOSED_MARKET_DISCRIMINATOR),
            "len": CLOSED_MARKET_TOMBSTONE_LEN,
            "marketKinds": { "core": 1, "pool": 2, "order": 3 },
        },
        "optimisticConfig": {
            "inline": { "borshHex": hex(&optimistic_config_inline_bytes), "len": optimistic_config_inline_bytes.len() },
            "set": { "borshHex": hex(&optimistic_config_set_bytes), "len": optimistic_config_set_bytes.len() },
        },
        "pdas": pdas,
        "messages": messages,
        "instructions": instructions,
        "accounts": accounts,
        "_inputs": {
            "maker": b58(&maker),
            "creator": b58(&creator),
            "bettor": b58(&bettor),
            "taker": b58(&taker),
            "mint": b58(&mint),
            "witnessA": b58(&witness_a),
            "witnessB": b58(&witness_b),
            "witnessC": b58(&witness_c),
            "gateSigner": b58(&gate_signer),
            "recipient": b58(&recipient),
            "destination": b58(&destination),
            "otherWitnessSet": b58(&other_witness_set),
            "termsHash": hex(&terms_hash),
            "feedId": hex(&feed_id),
        }
    })
}

#[test]
fn golden_vectors_are_deterministic_and_match_file() {
    let first = build_golden_vectors();
    // Deterministic across invocations.
    assert_eq!(first, build_golden_vectors());
    let expected_json = serde_json::to_string_pretty(&first).unwrap() + "\n";

    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../golden-vectors.json");
    if path.exists() {
        let existing = std::fs::read_to_string(&path).expect("read golden-vectors.json");
        assert_eq!(
            existing, expected_json,
            "solana/golden-vectors.json does not match the generated golden vectors"
        );
    } else {
        std::fs::write(&path, &expected_json).expect("write golden-vectors.json");
    }

    // Sanity-check a few externally meaningful fields.
    assert_eq!(
        first["programId"],
        json!("Bet1111111111111111111111111111111111111111")
    );
    assert_eq!(
        first["discriminators"]["PriceUpdateV2"],
        json!("22f123639d7ef4cd")
    );
    assert_eq!(
        first["discriminators"]["BetAccount"],
        json!("4f42424554317631")
    );
    assert_eq!(
        first["discriminators"]["PoolAccount"],
        json!("4f42504f4f4c7631")
    );
    assert_eq!(
        first["discriminators"]["PoolPositionAccount"],
        json!("4f42504f53317631")
    );
    assert_eq!(
        first["discriminators"]["VoteTallyAccount"],
        json!("4f4254414c597631")
    );
    assert_eq!(
        first["discriminators"]["WitnessSetAccount"],
        json!("4f42575345547631")
    );
    assert_eq!(
        first["discriminators"]["OptimisticStateAccount"],
        json!("4f424f5054497631")
    );
    assert_eq!(
        first["discriminators"]["OptimisticTallyAccount"],
        json!("4f424f54414c7631")
    );
    assert_eq!(
        first["accounts"]["OptimisticStateAccount"]["len"],
        json!(139)
    );
    assert_eq!(
        first["accounts"]["OptimisticTallyAccount"]["len"],
        json!(80)
    );
    assert_eq!(
        first["instructions"]["ProposeOptimisticOutcome"]["tag"],
        json!(20)
    );
    assert_eq!(
        first["instructions"]["CloseOptimisticTally"]["tag"],
        json!(26)
    );
    assert_eq!(first["instructions"]["CloseBet"]["tag"], json!(27));
    assert_eq!(first["instructions"]["ClosePool"]["tag"], json!(28));
    assert_eq!(first["instructions"]["CreateOrder"]["tag"], json!(29));
    assert_eq!(first["instructions"]["CloseOrder"]["tag"], json!(37));
    assert_eq!(first["instructions"]["CloseOrderFill"]["tag"], json!(38));
    assert_eq!(
        first["discriminators"]["OrderAccount"],
        json!("4f424f5244527631")
    );
    assert_eq!(
        first["discriminators"]["OrderFillAccount"],
        json!("4f4246494c4c7631")
    );
    assert_eq!(
        first["discriminators"]["ClosedMarketTombstone"],
        json!("4f42434c4f534544")
    );
    assert_eq!(first["tombstone"]["len"], json!(9));
    assert_eq!(first["accounts"]["OrderAccount"]["len"], json!(387));
    assert_eq!(first["accounts"]["OrderFillAccount"]["len"], json!(90));
}

#[test]
fn account_layout_offsets_match_spec() {
    let vectors = build_golden_vectors();
    let decode = |name: &str| -> Vec<u8> {
        let hex_str = vectors["accounts"][name]["borshHex"].as_str().unwrap();
        let mut out = Vec::with_capacity(hex_str.len() / 2);
        let bytes = hex_str.as_bytes();
        for pair in bytes.chunks(2) {
            let byte = u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap();
            out.push(byte);
        }
        out
    };
    let parse = |value: &Value| -> Pubkey { value.as_str().unwrap().parse::<Pubkey>().unwrap() };
    let bet_pda = parse(&vectors["pdas"]["bet"]["address"]);
    let bet_bump = vectors["pdas"]["bet"]["bump"].as_u64().unwrap() as u8;
    let pool_pda = parse(&vectors["pdas"]["pool"]["address"]);
    let pool_bump = vectors["pdas"]["pool"]["bump"].as_u64().unwrap() as u8;
    let position_bump = vectors["pdas"]["position"]["bump"].as_u64().unwrap() as u8;
    let tally_bump = vectors["pdas"]["tally"]["bump"].as_u64().unwrap() as u8;
    let witness_set_pda = parse(&vectors["pdas"]["witnessSet"]["address"]);
    let witness_set_bump = vectors["pdas"]["witnessSet"]["bump"].as_u64().unwrap() as u8;
    let opt_state_pda = parse(&vectors["pdas"]["optimisticState"]["address"]);
    let opt_state_bump = vectors["pdas"]["optimisticState"]["bump"].as_u64().unwrap() as u8;
    let opt_auth_bump = vectors["pdas"]["optimisticAuth"]["bump"].as_u64().unwrap() as u8;
    let opt_vault_bump = vectors["pdas"]["optimisticVault"]["bump"].as_u64().unwrap() as u8;
    let opt_tally_bump = vectors["pdas"]["optimisticTally"]["bump"].as_u64().unwrap() as u8;

    // --- BetAccount offsets (SPEC §2.2) ---
    let bet = decode("BetAccount");
    assert_eq!(&bet[0..8], b"OBBET1v1");
    assert_eq!(bet[8], bet_bump);
    assert_eq!(bet[11], BET_STATUS_LOCKED);
    assert_eq!(bet[12], 2); // final_outcome
    assert_eq!(bet[13], 0); // maker_claimed
    assert_eq!(bet[14], 0); // taker_claimed
    assert_eq!(u64::from_le_bytes(bet[15..23].try_into().unwrap()), 1); // bet_seed
    assert_eq!(u64::from_le_bytes(bet[23..31].try_into().unwrap()), 123_456); // created_slot
    assert_eq!(
        i64::from_le_bytes(bet[31..39].try_into().unwrap()),
        1_000_000
    ); // created_at
    assert_eq!(&bet[39..71], fixed(1).as_ref()); // maker
    assert_eq!(&bet[71..103], fixed(5).as_ref()); // taker
    assert_eq!(&bet[103..135], fixed(4).as_ref()); // mint
    assert_eq!(u64::from_le_bytes(bet[167..175].try_into().unwrap()), 300); // maker_stake
    assert_eq!(u64::from_le_bytes(bet[175..183].try_into().unwrap()), 700); // taker_stake
    assert_eq!(
        i64::from_le_bytes(bet[183..191].try_into().unwrap()),
        1_001_000
    ); // accept_deadline
    assert_eq!(
        i64::from_le_bytes(bet[191..199].try_into().unwrap()),
        1_000_010
    ); // locked_at
    assert_eq!(
        i64::from_le_bytes(bet[199..207].try_into().unwrap()),
        1_005_000
    ); // expiry
    assert_eq!(
        i64::from_le_bytes(bet[207..215].try_into().unwrap()),
        1_010_000
    ); // resolve_deadline
    assert_eq!(&bet[215..247], [0xAAu8; 32].as_ref()); // terms_hash
    assert_eq!(bet[247], MUTUAL_NONE); // maker_mutual_outcome
    assert_eq!(bet[256], MUTUAL_NONE); // taker_mutual_outcome
    assert_eq!(bet[265], 0); // resolver variant tag (SocialMultisigInline)
    assert_eq!(bet.len(), 265 + 1 + 4 + 3 * 32 + 3);

    // --- PoolAccount offsets ---
    let pool = decode("PoolAccount");
    assert_eq!(&pool[0..8], b"OBPOOLv1");
    assert_eq!(pool[8], pool_bump);
    assert_eq!(pool[11], POOL_STATUS_OPEN);
    assert_eq!(pool[12], 3); // num_outcomes
    assert_eq!(pool[13], 2); // active_outcomes_count
    assert_eq!(pool[14], 0); // final_outcome
    assert_eq!(u64::from_le_bytes(pool[15..23].try_into().unwrap()), 7); // pool_seed
    assert_eq!(
        u64::from_le_bytes(pool[23..31].try_into().unwrap()),
        123_456
    ); // created_slot
    assert_eq!(&pool[39..71], fixed(2).as_ref()); // creator
    assert_eq!(&pool[71..103], fixed(4).as_ref()); // mint
    assert_eq!(&pool[135..167], fixed(9).as_ref()); // gate_signer
    assert_eq!(
        i64::from_le_bytes(pool[167..175].try_into().unwrap()),
        1_001_000
    ); // betting_close
    assert_eq!(
        i64::from_le_bytes(pool[175..183].try_into().unwrap()),
        1_005_000
    ); // expiry
    assert_eq!(
        i64::from_le_bytes(pool[183..191].try_into().unwrap()),
        1_010_000
    ); // resolve_deadline
    assert_eq!(
        u64::from_le_bytes(pool[191..199].try_into().unwrap()),
        1_000
    ); // max_stake_per_user
    assert_eq!(
        u64::from_le_bytes(pool[199..207].try_into().unwrap()),
        1_000
    ); // total_pool
    assert_eq!(u64::from_le_bytes(pool[207..215].try_into().unwrap()), 300); // outcome_pools[0]
    assert_eq!(u64::from_le_bytes(pool[215..223].try_into().unwrap()), 700); // outcome_pools[1]
    assert_eq!(u64::from_le_bytes(pool[223..231].try_into().unwrap()), 0); // outcome_pools[2]
    assert_eq!(u64::from_le_bytes(pool[455..463].try_into().unwrap()), 0); // outcome_pools[31]
    assert_eq!(&pool[463..495], [0xAAu8; 32].as_ref()); // terms_hash
    assert_eq!(pool[495], 2); // resolver variant tag (PythPrice)
    assert_eq!(pool.len(), 495 + 1 + 32 + 8 + 4 + 8 + 1 + 8 + 8);

    // --- PoolPositionAccount offsets ---
    let position = decode("PoolPositionAccount");
    assert_eq!(&position[0..8], b"OBPOS1v1");
    assert_eq!(position[8], position_bump);
    assert_eq!(position[9], 0); // claimed
    assert_eq!(&position[10..42], pool_pda.as_ref()); // pool
    assert_eq!(&position[42..74], fixed(3).as_ref()); // bettor
    assert_eq!(
        u64::from_le_bytes(position[74..82].try_into().unwrap()),
        500
    ); // total_stake
    assert_eq!(
        u64::from_le_bytes(position[82..90].try_into().unwrap()),
        300
    ); // outcome_stakes[0]
    assert_eq!(
        u64::from_le_bytes(position[90..98].try_into().unwrap()),
        200
    ); // outcome_stakes[1]
    assert_eq!(position.len(), 338);

    // --- VoteTallyAccount offsets ---
    let tally = decode("VoteTallyAccount");
    assert_eq!(&tally[0..8], b"OBTALYv1");
    assert_eq!(tally[8], tally_bump);
    assert_eq!(tally[9], 1); // market_kind Core
    assert_eq!(tally[10], 1); // outcome
    assert_eq!(&tally[11..43], fixed(2).as_ref()); // payer
    assert_eq!(&tally[43..75], bet_pda.as_ref()); // market
    assert_eq!(u32::from_le_bytes(tally[75..79].try_into().unwrap()), 0b101); // seen_mask
    assert_eq!(tally.len(), 79);

    // --- WitnessSetAccount offsets ---
    let witness_set = decode("WitnessSetAccount");
    assert_eq!(&witness_set[0..8], b"OBWSETv1");
    assert_eq!(witness_set[8], witness_set_bump);
    assert_eq!(witness_set[9], 1); // frozen
    assert_eq!(
        u64::from_le_bytes(witness_set[10..18].try_into().unwrap()),
        3
    ); // set_seed
    assert_eq!(&witness_set[18..50], fixed(2).as_ref()); // creator
    assert_eq!(
        u32::from_le_bytes(witness_set[50..54].try_into().unwrap()),
        3
    ); // witnesses len
    assert_eq!(&witness_set[54..86], fixed(6).as_ref());
    assert_eq!(&witness_set[86..118], fixed(7).as_ref());
    assert_eq!(&witness_set[118..150], fixed(8).as_ref());
    assert_eq!(witness_set.len(), 54 + 3 * 32);
    let _ = witness_set_pda;

    // --- OptimisticStateAccount offsets ---
    let optimistic_state = decode("OptimisticStateAccount");
    assert_eq!(&optimistic_state[0..8], b"OBOPTIv1");
    assert_eq!(optimistic_state[8], opt_state_bump);
    assert_eq!(optimistic_state[9], opt_auth_bump);
    assert_eq!(optimistic_state[10], opt_vault_bump);
    assert_eq!(optimistic_state[11], 1); // market_kind Core
    assert_eq!(optimistic_state[12], OPTIMISTIC_STATUS_CHALLENGED);
    assert_eq!(optimistic_state[13], 1); // proposed_outcome
    assert_eq!(optimistic_state[14], 2); // final_outcome
    assert_eq!(optimistic_state[15], 0); // refund_both_bonds
    assert_eq!(optimistic_state[16], 0); // proposer_claimed
    assert_eq!(optimistic_state[17], 0); // challenger_claimed
    assert_eq!(optimistic_state[18], 0); // reserved
    assert_eq!(&optimistic_state[19..51], bet_pda.as_ref()); // market
    assert_eq!(&optimistic_state[51..83], fixed(1).as_ref()); // proposer
    assert_eq!(&optimistic_state[83..115], fixed(5).as_ref()); // challenger
    assert_eq!(
        u64::from_le_bytes(optimistic_state[115..123].try_into().unwrap()),
        500
    ); // bond_amount
    assert_eq!(
        i64::from_le_bytes(optimistic_state[123..131].try_into().unwrap()),
        1_000_100
    ); // proposed_at
    assert_eq!(
        i64::from_le_bytes(optimistic_state[131..139].try_into().unwrap()),
        1_003_700
    ); // challenge_deadline
    assert_eq!(optimistic_state.len(), 139);
    let _ = opt_state_pda;

    // --- OptimisticTallyAccount offsets ---
    let optimistic_tally = decode("OptimisticTallyAccount");
    assert_eq!(&optimistic_tally[0..8], b"OBOTALv1");
    assert_eq!(optimistic_tally[8], opt_tally_bump);
    assert_eq!(optimistic_tally[9], 1); // market_kind Core
    assert_eq!(optimistic_tally[10], 1); // ruling_outcome
    assert_eq!(optimistic_tally[11], 0); // refund_both_bonds
    assert_eq!(&optimistic_tally[12..44], fixed(2).as_ref()); // payer
    assert_eq!(&optimistic_tally[44..76], bet_pda.as_ref()); // market
    assert_eq!(
        u32::from_le_bytes(optimistic_tally[76..80].try_into().unwrap()),
        0b101
    ); // seen_mask
    assert_eq!(optimistic_tally.len(), 80);

    // --- OrderAccount offsets ---
    let order_bump = vectors["pdas"]["order"]["bump"].as_u64().unwrap() as u8;
    let order_auth_bump = vectors["pdas"]["orderAuth"]["bump"].as_u64().unwrap() as u8;
    let order_vault_bump = vectors["pdas"]["orderVault"]["bump"].as_u64().unwrap() as u8;
    let order_fill_bump = vectors["pdas"]["orderFill"]["bump"].as_u64().unwrap() as u8;
    let order_pda = parse(&vectors["pdas"]["order"]["address"]);
    let order = decode("OrderAccount");
    assert_eq!(&order[0..8], b"OBORDRv1");
    assert_eq!(order[8], order_bump);
    assert_eq!(order[9], order_auth_bump);
    assert_eq!(order[10], order_vault_bump);
    assert_eq!(order[11], BET_STATUS_OPEN);
    assert_eq!(order[12], 0); // final_outcome
    assert_eq!(order[13], 0); // maker_claimed
    assert_eq!(order[14], 0); // unmatched_withdrawn
    assert_eq!(u32::from_le_bytes(order[15..19].try_into().unwrap()), 2); // filler_count
    assert_eq!(u64::from_le_bytes(order[19..27].try_into().unwrap()), 9); // order_seed
    assert_eq!(
        u64::from_le_bytes(order[27..35].try_into().unwrap()),
        123_456
    ); // created_slot
    assert_eq!(
        i64::from_le_bytes(order[35..43].try_into().unwrap()),
        1_000_000
    ); // created_at
    assert_eq!(&order[43..75], fixed(1).as_ref()); // maker
    assert_eq!(&order[75..107], fixed(4).as_ref()); // mint
    assert_eq!(&order[139..171], fixed(9).as_ref()); // gate_signer
    assert_eq!(u64::from_le_bytes(order[171..179].try_into().unwrap()), 300);
    assert_eq!(u64::from_le_bytes(order[179..187].try_into().unwrap()), 700);
    assert_eq!(u64::from_le_bytes(order[187..195].try_into().unwrap()), 400);
    assert_eq!(u64::from_le_bytes(order[195..203].try_into().unwrap()), 171);
    assert_eq!(u64::from_le_bytes(order[203..211].try_into().unwrap()), 100);
    assert_eq!(u64::from_le_bytes(order[211..219].try_into().unwrap()), 50);
    assert_eq!(u64::from_le_bytes(order[219..227].try_into().unwrap()), 250);
    assert_eq!(
        i64::from_le_bytes(order[227..235].try_into().unwrap()),
        1_001_000
    ); // fill_close_time
    assert_eq!(
        i64::from_le_bytes(order[235..243].try_into().unwrap()),
        1_005_000
    ); // expiry
    assert_eq!(
        i64::from_le_bytes(order[243..251].try_into().unwrap()),
        1_010_000
    ); // resolve_deadline
    assert_eq!(&order[251..283], [0xAAu8; 32].as_ref()); // terms_hash
    assert_eq!(order[283], 0); // resolver variant tag (SocialMultisigInline)
    assert_eq!(order.len(), 283 + 1 + 4 + 3 * 32 + 3);

    // --- OrderFillAccount offsets ---
    let order_fill = decode("OrderFillAccount");
    assert_eq!(&order_fill[0..8], b"OBFILLv1");
    assert_eq!(order_fill[8], order_fill_bump);
    assert_eq!(order_fill[9], 0); // claimed
    assert_eq!(&order_fill[10..42], order_pda.as_ref()); // order
    assert_eq!(&order_fill[42..74], fixed(3).as_ref()); // filler
    assert_eq!(
        u64::from_le_bytes(order_fill[74..82].try_into().unwrap()),
        100
    ); // taker_stake
    assert_eq!(
        u64::from_le_bytes(order_fill[82..90].try_into().unwrap()),
        42
    ); // matched_maker_stake
    assert_eq!(order_fill.len(), 90);
}
