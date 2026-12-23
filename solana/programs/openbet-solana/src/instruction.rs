//! Wire instruction set (`OpenBetInstruction`, tags `0..=38`).
//!
//! Every instruction is Borsh-encoded: a 1-byte variant index followed by the
//! payload fields in declaration order (see `solana/SPEC.md` §5).

use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::pubkey::Pubkey;

use crate::state::ResolverSpec;

/// All instructions accepted by the OpenBet Solana program.
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub enum OpenBetInstruction {
    /// Tag 0 — Initialize a `WitnessSetAccount` PDA `["witness_set", creator, &set_seed_le_u64]`.
    /// Accounts: `[0]` creator (signer, writable), `[1]` witness_set_pda (writable), `[2]` system_program.
    InitWitnessSet {
        set_seed: u64,
        initial_witnesses: Vec<Pubkey>,
    },

    /// Tag 1 — Append unique non-default pubkeys to an unfrozen `WitnessSetAccount`.
    /// Accounts: `[0]` creator (signer), `[1]` witness_set_pda (writable).
    AppendWitnesses { witnesses: Vec<Pubkey> },

    /// Tag 2 — Freeze a `WitnessSetAccount` (requires `1..=32` witnesses).
    /// Accounts: `[0]` creator (signer), `[1]` witness_set_pda (writable).
    FreezeWitnessSet,

    /// Tag 3 — Create a 1v1 fixed-odds bet (`BetAccount` + SPL `BetVault`).
    /// Accounts: maker, bet_pda, vault_auth, vault, mint, maker_token_account,
    /// token_program, system_program, rent_sysvar, optional witness_set / pyth account.
    CreateBet {
        bet_seed: u64,
        designated_taker: Pubkey,
        maker_stake: u64,
        taker_stake: u64,
        accept_deadline: i64,
        expiry: i64,
        resolve_deadline: i64,
        terms_hash: [u8; 32],
        resolver: ResolverSpec,
    },

    /// Tag 4 — Cancel an Open 1v1 bet (Maker only; refunds `maker_stake`).
    /// Accounts: maker, bet_pda, vault_auth, vault, mint, recipient_token_account, token_program.
    CancelBet,

    /// Tag 5 — Accept an Open 1v1 bet (locks `taker_stake`, `Open -> Locked`).
    /// Accounts: taker, bet_pda, vault, mint, taker_token_account, token_program.
    AcceptBet,

    /// Tag 6 — Record witness votes into the `VoteTallyAccount` `["tally", market_pda, &[outcome]]`.
    /// Accounts: payer, market_pda, tally_pda, system_program, then remaining accounts.
    RecordWitnessVotes {
        market_kind: u8,
        outcome: u8,
        ed25519_ix_index: Option<u8>,
    },

    /// Tag 7 — Resolve a Locked 1v1 bet (SocialMultisig or PythPrice, `clock <= resolve_deadline`).
    /// Accounts: bet_pda, proof_account.
    ResolveBet { outcome_or_flag: u8 },

    /// Tag 8 — Sequential on-chain mutual resolution consent (smart-wallet / Squads friendly).
    /// Accounts: participant (signer), bet_pda (writable).
    ApproveMutualResolveBet { outcome: u8, deadline: i64 },

    /// Tag 9 — Single-transaction off-chain Ed25519 dual-signature mutual resolution.
    /// Accounts: bet_pda, instructions_sysvar.
    MutualResolveBet {
        outcome: u8,
        deadline: i64,
        ed25519_ix_index: u8,
    },

    /// Tag 10 — Trigger timeout void on a 1v1 bet (`status == Locked && clock > resolve_deadline`).
    /// Accounts: bet_pda (writable).
    TriggerTimeoutVoidBet,

    /// Tag 11 — Pull-payment claim on a resolved 1v1 bet.
    /// Accounts: claimant, bet_pda, vault_auth, vault, mint, recipient_token_account, token_program.
    ClaimBet,

    /// Tag 12 — Create a multi-outcome pari-mutuel pool (`PoolAccount` + SPL `PoolVault`).
    /// Accounts: creator, pool_pda, vault_auth, vault, mint, token_program, system_program,
    /// rent_sysvar, optional witness_set / pyth account.
    CreatePool {
        pool_seed: u64,
        gate_signer: Pubkey,
        betting_close_time: i64,
        expiry: i64,
        resolve_deadline: i64,
        num_outcomes: u8,
        max_stake_per_user: u64,
        terms_hash: [u8; 32],
        resolver: ResolverSpec,
    },

    /// Tag 13 — Place a bet into an Open pool (with CAS guard and optional `PoolInvite` gate).
    /// Accounts: bettor, pool_pda, position_pda, vault, mint, bettor_token_account,
    /// token_program, system_program, optional instructions_sysvar / direct gate signer.
    PlaceBet {
        outcome_id: u8,
        amount: u64,
        expected_user_total_before: Option<u64>,
        gate_deadline: i64,
        ed25519_ix_index: Option<u8>,
    },

    /// Tag 14 — Void an unmatched pool (`status == Open && clock >= betting_close_time && active < 2`).
    /// Accounts: pool_pda (writable).
    VoidUnmatchedPool,

    /// Tag 15 — Resolve a pool (`status == Open && betting_close_time <= clock <= resolve_deadline`).
    /// Accounts: pool_pda, proof_account.
    ResolvePool { outcome_or_flag: u8 },

    /// Tag 16 — Trigger timeout void on a pool (`status == Open && clock > resolve_deadline`).
    /// Accounts: pool_pda (writable).
    TriggerTimeoutVoidPool,

    /// Tag 17 — Pull-payment claim on a resolved pool.
    /// Accounts: bettor, pool_pda, position_pda, vault_auth, vault, mint, recipient, token_program.
    ClaimPool,

    /// Tag 18 — Close a claimed `PoolPositionAccount` to reclaim rent.
    /// Accounts: bettor (signer), pool_pda, position_pda (writable), destination (writable).
    CloseClaimedPosition,

    /// Tag 19 — Close a settled `VoteTallyAccount` to reclaim rent.
    /// Accounts: payer (signer), market_pda, tally_pda (writable), destination (writable).
    CloseVoteTally,

    /// Tag 20 — Propose an outcome for an `OptimisticBond` market (pulls `bond_amount` into the optimistic vault).
    /// Accounts: proposer (signer, writable), market_pda, optimistic_state_pda (writable),
    /// optimistic_auth_pda, optimistic_vault_pda (writable), mint, proposer_token_account (writable),
    /// token_program, system_program, rent_sysvar.
    ProposeOptimisticOutcome { market_kind: u8, outcome: u8 },

    /// Tag 21 — Challenge an unchallenged optimistic proposal (pulls matching bond into the vault).
    /// Accounts: challenger (signer, writable), market_pda, optimistic_state_pda (writable),
    /// optimistic_vault_pda (writable), mint, challenger_token_account (writable), token_program.
    ChallengeOptimisticOutcome { market_kind: u8 },

    /// Tag 22 — Record arbiter votes into the `OptimisticTallyAccount` for one ruling.
    /// Accounts: payer (signer, writable), market_pda, optimistic_state_pda, opt_tally_pda (writable),
    /// system_program, then remaining accounts (witness_set if Set, instructions_sysvar if Ed25519,
    /// direct arbiter signers, and PoolPosition proofs for staked-arbiter checks).
    RecordArbitrateVotes {
        market_kind: u8,
        ruling_outcome: u8,
        refund_both_bonds: bool,
        ed25519_ix_index: Option<u8>,
    },

    /// Tag 23 — Finalize arbitration once the tally has reached `arbiter_threshold`.
    /// Accounts: market_pda, optimistic_state_pda (writable), opt_tally_pda.
    ArbitrateOptimisticOutcome {
        market_kind: u8,
        ruling_outcome: u8,
        refund_both_bonds: bool,
    },

    /// Tag 24 — Claim a proposer or challenger bond entitlement.
    /// Accounts: claimant (signer), market_pda, optimistic_state_pda (writable), optimistic_auth_pda,
    /// optimistic_vault_pda (writable), mint, recipient_token_account (writable), token_program.
    ClaimOptimisticBond { market_kind: u8 },

    /// Tag 25 — Close a settled `OptimisticStateAccount` and its vault (sweeping unsolicited dust first).
    /// Accounts: caller (signer), market_pda, optimistic_state_pda (writable), optimistic_auth_pda,
    /// optimistic_vault_pda (writable), mint, dust_recipient_token_account (writable),
    /// destination (writable), token_program. If `caller != state.proposer`, `destination` MUST equal
    /// `state.proposer` so the proposer always receives the account + vault rent.
    CloseOptimisticState { market_kind: u8 },

    /// Tag 26 — Close a settled `OptimisticTallyAccount` to reclaim rent.
    /// Accounts: payer (signer, matches `tally.payer`), market_pda, [optimistic_state_pda],
    /// opt_tally_pda (writable), destination (writable).
    CloseOptimisticTally {
        market_kind: u8,
        ruling_outcome: u8,
        refund_both_bonds: bool,
    },

    /// Tag 27 — Close a fully settled 1v1 `BetAccount` into a 9-byte `OBCLOSED` tombstone.
    /// Accounts: maker (signer), bet_pda (writable), vault_auth_pda, vault_pda (writable), mint,
    /// dust_recipient_token_account (writable), destination (writable), token_program,
    /// optional optimistic_state_pda (required when `OptimisticBond`).
    CloseBet,

    /// Tag 28 — Close a fully settled `PoolAccount` into a 9-byte `OBCLOSED` tombstone.
    /// Accounts: creator (signer), pool_pda (writable), vault_auth_pda, vault_pda (writable), mint,
    /// dust_recipient_token_account (writable), destination (writable), token_program,
    /// optional optimistic_state_pda (required when `OptimisticBond`).
    ClosePool,

    /// Tag 29 — Create a partial-fill fixed-odds order (`OrderAccount` + SPL `OrderVault`).
    /// Accounts: maker (signer, writable), order_pda (writable), vault_auth_pda, vault_pda (writable),
    /// mint, maker_token_account (writable), token_program, system_program, rent_sysvar,
    /// optional witness_set / pyth account.
    CreateOrder {
        order_seed: u64,
        gate_signer: Pubkey,
        total_maker_stake: u64,
        total_taker_stake: u64,
        min_fill_amount: u64,
        max_fill_per_user: u64,
        fill_close_time: i64,
        expiry: i64,
        resolve_deadline: i64,
        terms_hash: [u8; 32],
        resolver: ResolverSpec,
    },

    /// Tag 30 — Fill an Open order (deposits `amount` into the order vault and records a per-filler fill).
    /// Accounts: filler (signer, writable), order_pda (writable), order_fill_pda (writable),
    /// vault_pda (writable), mint, filler_token_account (writable), token_program, system_program,
    /// optional instructions_sysvar / direct gate_signer signer.
    FillOrder {
        amount: u64,
        expected_user_fill_before: Option<u64>,
        gate_deadline: i64,
        ed25519_ix_index: Option<u8>,
    },

    /// Tag 31 — Cancel an Open order with zero fills (refunds `total_maker_stake`).
    /// Accounts: maker (signer), order_pda (writable), vault_auth_pda, vault_pda (writable), mint,
    /// recipient_token_account (writable), token_program.
    CancelOrder,

    /// Tag 32 — Permissionlessly void an Open order after `fill_close_time` when unfilled.
    /// Accounts: order_pda (writable).
    VoidUnmatchedOrder,

    /// Tag 33 — Maker withdraws unmatched maker stake on a partially/fully filled order.
    /// Accounts: maker (signer), order_pda (writable), vault_auth_pda, vault_pda (writable), mint,
    /// recipient_token_account (writable), token_program.
    WithdrawUnmatchedOrder,

    /// Tag 34 — Resolve a filled Open order (`SocialMultisig*`, `PythPrice`, or `OptimisticBond`).
    /// Accounts: order_pda (writable), proof_account.
    ResolveOrder { outcome_or_flag: u8 },

    /// Tag 35 — Permissionlessly timeout-void an Open order past `resolve_deadline`.
    /// Accounts: order_pda (writable).
    TriggerTimeoutVoidOrder,

    /// Tag 36 — Pull-payment claim for the maker or a filler on a resolved order.
    /// Accounts: claimant (signer), order_pda (writable), vault_auth_pda, vault_pda (writable), mint,
    /// recipient_token_account (writable), token_program, optional order_fill_pda (writable, required
    /// when `claimant != order.maker`).
    ClaimOrder,

    /// Tag 37 — Close a fully settled order into a 9-byte `OBCLOSED` tombstone.
    /// Accounts: maker (signer), order_pda (writable), vault_auth_pda, vault_pda (writable), mint,
    /// dust_recipient_token_account (writable), destination (writable), token_program,
    /// optional optimistic_state_pda (required when `OptimisticBond`).
    CloseOrder,

    /// Tag 38 — Close a filler's `OrderFillAccount` to reclaim rent.
    /// Accounts: filler (signer), order_pda, order_fill_pda (writable), destination (writable).
    CloseOrderFill,
}

impl OpenBetInstruction {
    /// Borsh-serialize this instruction into the on-wire instruction data.
    pub fn pack(&self) -> Vec<u8> {
        borsh::to_vec(self).unwrap_or_default()
    }
}
