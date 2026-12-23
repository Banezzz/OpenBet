//! Account discriminators, constants and Borsh account layouts.
//!
//! All layouts follow `solana/SPEC.md` §2 byte-for-byte. Large accounts are
//! always decoded onto the heap (`Box<T>`) via the `try_from_account_box`
//! helpers to keep SBF stack frames well below the 4096-byte limit.

use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::{
    account_info::AccountInfo, entrypoint::ProgramResult, program_error::ProgramError,
    pubkey::Pubkey,
};

use crate::error::OpenBetSolanaError;

/// `WitnessSetAccount` discriminator.
pub const WITNESS_SET_DISCRIMINATOR: [u8; 8] = *b"OBWSETv1";
/// `BetAccount` discriminator.
pub const BET_DISCRIMINATOR: [u8; 8] = *b"OBBET1v1";
/// `PoolAccount` discriminator.
pub const POOL_DISCRIMINATOR: [u8; 8] = *b"OBPOOLv1";
/// `PoolPositionAccount` discriminator.
pub const POOL_POSITION_DISCRIMINATOR: [u8; 8] = *b"OBPOS1v1";
/// `VoteTallyAccount` discriminator.
pub const VOTE_TALLY_DISCRIMINATOR: [u8; 8] = *b"OBTALYv1";
/// `OptimisticStateAccount` discriminator.
pub const OPTIMISTIC_STATE_DISCRIMINATOR: [u8; 8] = *b"OBOPTIv1";
/// `OptimisticTallyAccount` discriminator.
pub const OPTIMISTIC_TALLY_DISCRIMINATOR: [u8; 8] = *b"OBOTALv1";
/// `OrderAccount` discriminator.
pub const ORDER_DISCRIMINATOR: [u8; 8] = *b"OBORDRv1";
/// `OrderFillAccount` discriminator.
pub const ORDER_FILL_DISCRIMINATOR: [u8; 8] = *b"OBFILLv1";
/// Tombstone discriminator written to closed main-market PDAs.
pub const CLOSED_MARKET_DISCRIMINATOR: [u8; 8] = *b"OBCLOSED";
/// Serialized length of a closed-market tombstone (`[u8; 8]` + market kind).
pub const CLOSED_MARKET_TOMBSTONE_LEN: usize = 9;

/// Maximum number of outcomes in a pool (`2..=32`).
pub const MAX_POOL_OUTCOMES: usize = 32;
/// Maximum number of witnesses stored in a `WitnessSetAccount`.
pub const MAX_WITNESSES: usize = 32;
/// Maximum number of inline witnesses in `MultisigInlineConfig`.
pub const MAX_INLINE_WITNESSES: usize = 16;
/// Maximum number of inline arbiters in `OptimisticArbiterSpec::Inline`.
pub const MAX_INLINE_ARBITERS: usize = 12;
/// Minimum `challenge_window` for `OptimisticBond` (seconds).
pub const MIN_OPTIMISTIC_CHALLENGE_WINDOW: u64 = 3600;
/// Minimum `settlement_buffer` for `OptimisticBond` (seconds).
pub const MIN_OPTIMISTIC_SETTLEMENT_BUFFER: u64 = 3600;
/// Minimum `touch_challenge_window` for `Touch*` price modes (seconds).
pub const MIN_TOUCH_CHALLENGE_WINDOW: u64 = 3600;
/// Minimum `max_staleness` for `PythConfig` (seconds).
pub const MIN_MAX_STALENESS: u64 = 60;

/// `BetAccount.status`: open for a taker.
pub const BET_STATUS_OPEN: u8 = 1;
/// `BetAccount.status`: both sides locked.
pub const BET_STATUS_LOCKED: u8 = 2;
/// `BetAccount.status`: cancelled by the maker.
pub const BET_STATUS_CANCELLED: u8 = 3;
/// `BetAccount.status`: settled, awaiting pull claims.
pub const BET_STATUS_RESOLVED: u8 = 4;

/// `PoolAccount.status`: accepting bets.
pub const POOL_STATUS_OPEN: u8 = 1;
/// `PoolAccount.status`: settled, awaiting pull claims.
pub const POOL_STATUS_RESOLVED: u8 = 2;

/// `final_outcome` sentinel for `VOID`.
pub const OUTCOME_VOID: u8 = 0;

/// Mutual-resolution "no approval recorded" sentinel.
pub const MUTUAL_NONE: u8 = 255;

/// `VoteTallyAccount.market_kind`: 1v1 Core bet.
pub const MARKET_KIND_CORE: u8 = 1;
/// `VoteTallyAccount.market_kind`: multi-outcome Pool.
pub const MARKET_KIND_POOL: u8 = 2;
/// `VoteTallyAccount.market_kind`: partial-fill fixed-odds Order.
pub const MARKET_KIND_ORDER: u8 = 3;

/// `OptimisticStateAccount.status`: outcome proposed, challenge window active.
pub const OPTIMISTIC_STATUS_PROPOSED: u8 = 1;
/// `OptimisticStateAccount.status`: challenged, awaiting arbitration.
pub const OPTIMISTIC_STATUS_CHALLENGED: u8 = 2;
/// `OptimisticStateAccount.status`: arbitrated by the arbiter threshold.
pub const OPTIMISTIC_STATUS_ARBITRATED: u8 = 3;

/// Fixed prefix length of `BetAccount` before the variable-length `resolver`.
pub const BET_ACCOUNT_FIXED_LEN: usize = 8 // discriminator
    + 3 // bump, auth_bump, vault_bump
    + 1 // status
    + 1 // final_outcome
    + 2 // maker_claimed, taker_claimed
    + 8 // bet_seed
    + 8 // created_slot
    + 8 // created_at
    + 32 * 4 // maker, taker, mint, vault
    + 8 * 2 // maker_stake, taker_stake
    + 8 * 4 // accept_deadline, locked_at, expiry, resolve_deadline
    + 32 // terms_hash
    + 1 // maker_mutual_outcome
    + 8 // maker_mutual_deadline
    + 1 // taker_mutual_outcome
    + 8; // taker_mutual_deadline

/// Fixed prefix length of `PoolAccount` before the variable-length `resolver`.
pub const POOL_ACCOUNT_FIXED_LEN: usize = 8 // discriminator
    + 3 // bump, auth_bump, vault_bump
    + 1 // status
    + 1 // num_outcomes
    + 1 // active_outcomes_count
    + 1 // final_outcome
    + 8 // pool_seed
    + 8 // created_slot
    + 8 // created_at
    + 32 * 4 // creator, mint, vault, gate_signer
    + 8 * 4 // betting_close_time, expiry, resolve_deadline, max_stake_per_user
    + 8 // total_pool
    + 8 * MAX_POOL_OUTCOMES // outcome_pools
    + 32; // terms_hash

/// Serialized length of the v1.1 `PoolAccount` (without the v1.2 claim tail).
pub const POOL_ACCOUNT_V1_1_LEN: usize = POOL_ACCOUNT_FIXED_LEN + RESOLVER_SPEC_MAX_LEN;
/// Offset of the trailing `claimed_eligible_stake: u64` in a v1.2 `PoolAccount`.
pub const POOL_ACCOUNT_CLAIM_TAIL_OFFSET: usize = POOL_ACCOUNT_V1_1_LEN;

/// Fixed prefix length of `OrderAccount` before the variable-length `resolver`.
pub const ORDER_ACCOUNT_FIXED_LEN: usize = 8 // discriminator
    + 3 // bump, auth_bump, vault_bump
    + 1 // status
    + 1 // final_outcome
    + 2 // maker_claimed, unmatched_withdrawn
    + 4 // filler_count
    + 8 // order_seed
    + 8 // created_slot
    + 8 // created_at
    + 32 * 4 // maker, mint, vault, gate_signer
    + 8 * 5 // total_maker_stake, total_taker_stake, filled_taker_stake, matched_maker_stake, claimed_filler_stake
    + 8 * 2 // min_fill_amount, max_fill_per_user
    + 8 * 3 // fill_close_time, expiry, resolve_deadline
    + 32; // terms_hash

/// Serialized length of `OrderFillAccount`.
pub const ORDER_FILL_ACCOUNT_LEN: usize = 8 // discriminator
    + 1 // bump
    + 1 // claimed
    + 32 // order
    + 32 // filler
    + 8 // taker_stake
    + 8; // matched_maker_stake

/// Serialized length of `PoolPositionAccount`.
pub const POOL_POSITION_ACCOUNT_LEN: usize = 8 // discriminator
    + 1 // bump
    + 1 // claimed
    + 32 // pool
    + 32 // bettor
    + 8 // total_stake
    + 8 * MAX_POOL_OUTCOMES; // outcome_stakes

/// Fixed prefix length of `WitnessSetAccount` before the `witnesses` vector.
pub const WITNESS_SET_ACCOUNT_FIXED_LEN: usize = 8 // discriminator
    + 1 // bump
    + 1 // frozen
    + 8 // set_seed
    + 32; // creator

/// Serialized length of `VoteTallyAccount`.
pub const VOTE_TALLY_ACCOUNT_LEN: usize = 8 // discriminator
    + 1 // bump
    + 1 // market_kind
    + 1 // outcome
    + 32 // payer
    + 32 // market
    + 4; // seen_mask

/// Serialized length of `OptimisticStateAccount`.
pub const OPTIMISTIC_STATE_ACCOUNT_LEN: usize = 8 // discriminator
    + 11 // bump, auth_bump, vault_bump, market_kind, status, proposed_outcome, final_outcome, refund_both_bonds, proposer_claimed, challenger_claimed, reserved
    + 32 * 3 // market, proposer, challenger
    + 8 * 3; // bond_amount, proposed_at, challenge_deadline

/// Serialized length of `OptimisticTallyAccount`.
pub const OPTIMISTIC_TALLY_ACCOUNT_LEN: usize = 8 // discriminator
    + 4 // bump, market_kind, ruling_outcome, refund_both_bonds
    + 32 * 2 // payer, market
    + 4; // seen_mask

/// Maximum serialized length of `ResolverSpec` (`SocialMultisigInline` with 16 witnesses).
pub const RESOLVER_SPEC_MAX_LEN: usize = 1 // enum tag
    + 4 // witnesses vec length
    + MAX_INLINE_WITNESSES * 32
    + 1 // threshold
    + 1 // allow_early_resolve
    + 1; // forbid_staked_witness

/// Price resolution mode for `PythConfig`.
#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[borsh(use_discriminant = true)]
#[repr(u8)]
pub enum PriceMode {
    /// Expiry settlement: `price >= target_price` selects outcome 1, else outcome 2.
    ExpiryGte = 0,
    /// Expiry settlement: `price <= target_price` selects outcome 1, else outcome 2.
    ExpiryLte = 1,
    /// Touch settlement: `price >= target_price` at any point in `[observation_start, expiry]`.
    TouchGte = 2,
    /// Touch settlement: `price <= target_price` at any point in `[observation_start, expiry]`.
    TouchLte = 3,
}

impl PriceMode {
    /// True for `TouchGte` / `TouchLte`.
    pub fn is_touch(self) -> bool {
        matches!(self, PriceMode::TouchGte | PriceMode::TouchLte)
    }

    /// True for `TouchGte` / `ExpiryGte`.
    pub fn is_gte(self) -> bool {
        matches!(self, PriceMode::TouchGte | PriceMode::ExpiryGte)
    }
}

/// Inline social multisig configuration (`1..=16` witnesses).
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct MultisigInlineConfig {
    /// Unique non-default witness pubkeys.
    pub witnesses: Vec<Pubkey>,
    /// Required distinct witness votes (`1..=witnesses.len()`).
    pub threshold: u8,
    /// Whether resolution is allowed before `expiry`.
    pub allow_early_resolve: bool,
    /// Whether witnesses with stake in the market are forbidden from voting.
    pub forbid_staked_witness: bool,
}

/// Reusable frozen witness-set configuration (`1..=32` witnesses).
#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct MultisigSetConfig {
    /// Frozen `WitnessSetAccount` PDA.
    pub witness_set: Pubkey,
    /// Cached frozen witness count (`1..=32`).
    pub witness_count: u8,
    /// Required distinct witness votes (`1..=witness_count`).
    pub threshold: u8,
    /// Whether resolution is allowed before `expiry`.
    pub allow_early_resolve: bool,
    /// Whether witnesses with stake in the market are forbidden from voting.
    pub forbid_staked_witness: bool,
}

/// Arbiter set for `OptimisticBond` escalation arbitration.
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub enum OptimisticArbiterSpec {
    /// Variant 0: Inline arbiter pubkeys (`1..=12` unique non-default pubkeys).
    Inline(Vec<Pubkey>),
    /// Variant 1: Reusable frozen `WitnessSetAccount` (`1..=32` unique non-default pubkeys).
    Set {
        witness_set: Pubkey,
        witness_count: u8,
    },
}

/// Bonded optimistic-proposal resolution configuration.
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct OptimisticConfig {
    /// Bond amount in the market's Classic SPL `mint` (`0 < bond_amount <= u64::MAX / 2`).
    pub bond_amount: u64,
    /// Challenge window in seconds (`>= 3600`).
    pub challenge_window: u64,
    /// Mandatory settlement/arbitration buffer after `challenge_window` before
    /// `resolve_deadline` (`>= 3600`).
    pub settlement_buffer: u64,
    /// Escalation M-of-N arbiter set (`Inline` `1..=12` or frozen `WitnessSetAccount` `1..=32`).
    pub arbiters: OptimisticArbiterSpec,
    /// Required distinct arbiter signatures (`1..=arbiter_count`).
    pub arbiter_threshold: u8,
    /// Whether proposals may be submitted before `expiry` (still ALWAYS requires
    /// `clock >= observation_start`).
    pub allow_early_propose: bool,
    /// Whether arbiters holding stake in the market are forbidden from signing rulings.
    pub forbid_staked_arbiter: bool,
}

/// Pyth `PriceUpdateV2` resolution configuration.
#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct PythConfig {
    /// Pyth feed id.
    pub feed_id: [u8; 32],
    /// Target price (`> 0`).
    pub target_price: i64,
    /// Required Pyth exponent at creation and resolution.
    pub expected_expo: i32,
    /// Maximum accepted confidence interval (`> 0`).
    pub max_conf: u64,
    /// Resolution price mode.
    pub mode: PriceMode,
    /// Maximum accepted publish-time staleness (`>= 60` seconds).
    pub max_staleness: u64,
    /// Touch challenge window (`0` for `Expiry*`, `>= 3600` for `Touch*`).
    pub touch_challenge_window: u64,
}

/// Resolution mechanism configured for a market.
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub enum ResolverSpec {
    /// Inline social multisig (variant 0).
    SocialMultisigInline(MultisigInlineConfig),
    /// Reusable frozen witness set (variant 1).
    SocialMultisigSet(MultisigSetConfig),
    /// Pyth `PriceUpdateV2` oracle (variant 2).
    PythPrice(PythConfig),
    /// Bonded optimistic proposal with challenge window and arbiter escalation (variant 3).
    OptimisticBond(OptimisticConfig),
}

/// 1v1 fixed-odds bet account (`["bet", maker, &bet_seed_le_u64]`).
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct BetAccount {
    /// `*b"OBBET1v1"`.
    pub discriminator: [u8; 8],
    /// Canonical bump of the bet PDA.
    pub bump: u8,
    /// Canonical bump of the bet vault authority PDA.
    pub auth_bump: u8,
    /// Canonical bump of the bet vault token account PDA.
    pub vault_bump: u8,
    /// `1 = Open, 2 = Locked, 3 = Cancelled, 4 = Resolved`.
    pub status: u8,
    /// `0 = Void, 1 = MakerWins, 2 = TakerWins`.
    pub final_outcome: u8,
    /// Whether the maker already claimed or cancelled.
    pub maker_claimed: bool,
    /// Whether the taker already claimed.
    pub taker_claimed: bool,
    /// User-chosen seed.
    pub bet_seed: u64,
    /// Slot at creation (binds off-chain signatures).
    pub created_slot: u64,
    /// Unix timestamp at creation.
    pub created_at: i64,
    /// Maker pubkey.
    pub maker: Pubkey,
    /// Designated taker at creation (`Pubkey::default()` for an open link), actual taker once locked.
    pub taker: Pubkey,
    /// Classic SPL Token mint.
    pub mint: Pubkey,
    /// Classic SPL Token vault token account.
    pub vault: Pubkey,
    /// Maker stake (`> 0`).
    pub maker_stake: u64,
    /// Taker stake (`> 0`).
    pub taker_stake: u64,
    /// Accept deadline (`created_at < accept_deadline`).
    pub accept_deadline: i64,
    /// Timestamp when the taker locked the bet (`observation_start` for `Touch*`).
    pub locked_at: i64,
    /// Expiry timestamp.
    pub expiry: i64,
    /// Resolution deadline.
    pub resolve_deadline: i64,
    /// Hash of the off-chain terms.
    pub terms_hash: [u8; 32],
    /// Maker mutual-resolution approval (`255 = none`, `0..=2 = outcome`).
    pub maker_mutual_outcome: u8,
    /// Maker mutual-resolution deadline.
    pub maker_mutual_deadline: i64,
    /// Taker mutual-resolution approval (`255 = none`, `0..=2 = outcome`).
    pub taker_mutual_outcome: u8,
    /// Taker mutual-resolution deadline.
    pub taker_mutual_deadline: i64,
    /// Resolution configuration.
    pub resolver: ResolverSpec,
}

impl BetAccount {
    /// Maximum serialized account size reserved for a `BetAccount`.
    pub const LEN: usize = BET_ACCOUNT_FIXED_LEN + RESOLVER_SPEC_MAX_LEN;

    /// Decode a program-owned `BetAccount` onto the heap, verifying owner + discriminator.
    #[inline(never)]
    pub fn try_from_account_box(
        account_info: &AccountInfo,
        program_id: &Pubkey,
    ) -> Result<Box<Self>, ProgramError> {
        let account = decode_account_boxed::<Self>(account_info, program_id)?;
        if account.discriminator != BET_DISCRIMINATOR {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        Ok(account)
    }

    /// Serialize the account back into its on-chain data buffer.
    pub fn save(&self, account_info: &AccountInfo) -> ProgramResult {
        save_account(self, account_info)
    }
}

/// Multi-outcome pari-mutuel pool account (`["pool", creator, &pool_seed_le_u64]`).
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct PoolAccount {
    /// `*b"OBPOOLv1"`.
    pub discriminator: [u8; 8],
    /// Canonical bump of the pool PDA.
    pub bump: u8,
    /// Canonical bump of the pool vault authority PDA.
    pub auth_bump: u8,
    /// Canonical bump of the pool vault token account PDA.
    pub vault_bump: u8,
    /// `1 = Open, 2 = Resolved`.
    pub status: u8,
    /// Number of outcomes (`2..=32`).
    pub num_outcomes: u8,
    /// Number of outcomes with nonzero stake.
    pub active_outcomes_count: u8,
    /// `0 = Void, 1..=num_outcomes = winning outcome`.
    pub final_outcome: u8,
    /// User-chosen seed.
    pub pool_seed: u64,
    /// Slot at creation (binds off-chain signatures).
    pub created_slot: u64,
    /// Unix timestamp at creation.
    pub created_at: i64,
    /// Creator pubkey.
    pub creator: Pubkey,
    /// Classic SPL Token mint.
    pub mint: Pubkey,
    /// Classic SPL Token vault token account.
    pub vault: Pubkey,
    /// Invite gate signer (`Pubkey::default()` for a public pool).
    pub gate_signer: Pubkey,
    /// Betting close timestamp.
    pub betting_close_time: i64,
    /// Expiry timestamp.
    pub expiry: i64,
    /// Resolution deadline.
    pub resolve_deadline: i64,
    /// Per-user stake cap (`0` = unlimited).
    pub max_stake_per_user: u64,
    /// Total staked across all outcomes.
    pub total_pool: u64,
    /// Staked per outcome, indexed by `(outcome_id - 1) as usize`.
    pub outcome_pools: [u64; MAX_POOL_OUTCOMES],
    /// Hash of the off-chain terms.
    pub terms_hash: [u8; 32],
    /// Resolution configuration.
    pub resolver: ResolverSpec,
}

impl PoolAccount {
    /// Maximum serialized account size reserved for a `PoolAccount`
    /// (v1.1 payload plus the 8-byte `claimed_eligible_stake` tail).
    pub const LEN: usize = POOL_ACCOUNT_V1_1_LEN + 8;

    /// Decode a program-owned `PoolAccount` onto the heap, verifying owner + discriminator.
    #[inline(never)]
    pub fn try_from_account_box(
        account_info: &AccountInfo,
        program_id: &Pubkey,
    ) -> Result<Box<Self>, ProgramError> {
        let account = decode_account_boxed::<Self>(account_info, program_id)?;
        if account.discriminator != POOL_DISCRIMINATOR {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        Ok(account)
    }

    /// Serialize the account back into its on-chain data buffer, preserving the
    /// trailing `claimed_eligible_stake` bytes on v1.2 accounts.
    pub fn save(&self, account_info: &AccountInfo) -> ProgramResult {
        let tail = if account_info.data_len() >= Self::LEN {
            let data = account_info.try_borrow_data()?;
            let mut tail = [0u8; 8];
            tail.copy_from_slice(
                &data[POOL_ACCOUNT_CLAIM_TAIL_OFFSET..POOL_ACCOUNT_CLAIM_TAIL_OFFSET + 8],
            );
            Some(tail)
        } else {
            None
        };
        save_account(self, account_info)?;
        if let Some(tail) = tail {
            let mut data = account_info.try_borrow_mut_data()?;
            data[POOL_ACCOUNT_CLAIM_TAIL_OFFSET..POOL_ACCOUNT_CLAIM_TAIL_OFFSET + 8]
                .copy_from_slice(&tail);
        }
        Ok(())
    }

    /// Read the v1.2 trailing `claimed_eligible_stake` value, or `None` for a
    /// legacy 1015-byte v1.1 account.
    pub fn read_claimed_eligible_stake(account_info: &AccountInfo) -> Option<u64> {
        if account_info.data_len() < Self::LEN {
            return None;
        }
        let data = account_info.try_borrow_data().ok()?;
        let mut bytes = [0u8; 8];
        bytes.copy_from_slice(
            &data[POOL_ACCOUNT_CLAIM_TAIL_OFFSET..POOL_ACCOUNT_CLAIM_TAIL_OFFSET + 8],
        );
        Some(u64::from_le_bytes(bytes))
    }

    /// Write the v1.2 trailing `claimed_eligible_stake` value.
    pub fn write_claimed_eligible_stake(account_info: &AccountInfo, value: u64) -> ProgramResult {
        if account_info.data_len() < Self::LEN {
            return Err(ProgramError::AccountDataTooSmall);
        }
        let mut data = account_info.try_borrow_mut_data()?;
        data[POOL_ACCOUNT_CLAIM_TAIL_OFFSET..POOL_ACCOUNT_CLAIM_TAIL_OFFSET + 8]
            .copy_from_slice(&value.to_le_bytes());
        Ok(())
    }
}

/// Per-bettor pool position (`["position", pool_pda, bettor]`).
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct PoolPositionAccount {
    /// `*b"OBPOS1v1"`.
    pub discriminator: [u8; 8],
    /// Canonical bump of the position PDA.
    pub bump: u8,
    /// Whether the position payout was already claimed.
    pub claimed: bool,
    /// Parent pool PDA.
    pub pool: Pubkey,
    /// Bettor pubkey.
    pub bettor: Pubkey,
    /// Total staked by this bettor across all outcomes.
    pub total_stake: u64,
    /// Staked per outcome, indexed by `(outcome_id - 1) as usize`.
    pub outcome_stakes: [u64; MAX_POOL_OUTCOMES],
}

impl PoolPositionAccount {
    /// Serialized account size reserved for a `PoolPositionAccount`.
    pub const LEN: usize = POOL_POSITION_ACCOUNT_LEN;

    /// Decode a program-owned `PoolPositionAccount` onto the heap, verifying owner + discriminator.
    #[inline(never)]
    pub fn try_from_account_box(
        account_info: &AccountInfo,
        program_id: &Pubkey,
    ) -> Result<Box<Self>, ProgramError> {
        let account = decode_account_boxed::<Self>(account_info, program_id)?;
        if account.discriminator != POOL_POSITION_DISCRIMINATOR {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        Ok(account)
    }

    /// Serialize the account back into its on-chain data buffer.
    pub fn save(&self, account_info: &AccountInfo) -> ProgramResult {
        save_account(self, account_info)
    }
}

/// Reusable witness set (`["witness_set", creator, &set_seed_le_u64]`).
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct WitnessSetAccount {
    /// `*b"OBWSETv1"`.
    pub discriminator: [u8; 8],
    /// Canonical bump of the witness set PDA.
    pub bump: u8,
    /// Whether the set is frozen (immutable once `true`).
    pub frozen: bool,
    /// User-chosen seed.
    pub set_seed: u64,
    /// Creator pubkey.
    pub creator: Pubkey,
    /// Witness pubkeys (`1..=32` unique non-default once frozen).
    pub witnesses: Vec<Pubkey>,
}

impl WitnessSetAccount {
    /// Maximum serialized account size reserved for a `WitnessSetAccount`.
    pub const LEN: usize =
        WITNESS_SET_ACCOUNT_FIXED_LEN + 4 + MAX_WITNESSES * core::mem::size_of::<Pubkey>();

    /// Decode a program-owned `WitnessSetAccount` onto the heap, verifying owner + discriminator.
    #[inline(never)]
    pub fn try_from_account_box(
        account_info: &AccountInfo,
        program_id: &Pubkey,
    ) -> Result<Box<Self>, ProgramError> {
        let account = decode_account_boxed::<Self>(account_info, program_id)?;
        if account.discriminator != WITNESS_SET_DISCRIMINATOR {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        Ok(account)
    }

    /// Serialize the account back into its on-chain data buffer.
    pub fn save(&self, account_info: &AccountInfo) -> ProgramResult {
        save_account(self, account_info)
    }
}

/// Accumulated witness votes for one market outcome (`["tally", market_pda, &[outcome]]`).
#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct VoteTallyAccount {
    /// `*b"OBTALYv1"`.
    pub discriminator: [u8; 8],
    /// Canonical bump of the tally PDA.
    pub bump: u8,
    /// `1 = Core, 2 = Pool`.
    pub market_kind: u8,
    /// Target outcome this tally counts votes for (`0..=num_outcomes`).
    pub outcome: u8,
    /// Rent payer recorded at creation (only this signer may close the tally).
    pub payer: Pubkey,
    /// Market PDA.
    pub market: Pubkey,
    /// Bit `i` is set once `witnesses[i]` voted for `outcome`.
    pub seen_mask: u32,
}

impl VoteTallyAccount {
    /// Serialized account size reserved for a `VoteTallyAccount`.
    pub const LEN: usize = VOTE_TALLY_ACCOUNT_LEN;

    /// Decode a program-owned `VoteTallyAccount` onto the heap, verifying owner + discriminator.
    #[inline(never)]
    pub fn try_from_account_box(
        account_info: &AccountInfo,
        program_id: &Pubkey,
    ) -> Result<Box<Self>, ProgramError> {
        let account = decode_account_boxed::<Self>(account_info, program_id)?;
        if account.discriminator != VOTE_TALLY_DISCRIMINATOR {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        Ok(account)
    }

    /// Serialize the account back into its on-chain data buffer.
    pub fn save(&self, account_info: &AccountInfo) -> ProgramResult {
        save_account(self, account_info)
    }
}

/// Bonded optimistic proposal state (`["optimistic", market_pda]`).
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct OptimisticStateAccount {
    /// `*b"OBOPTIv1"`.
    pub discriminator: [u8; 8],
    /// Canonical bump of the optimistic state PDA.
    pub bump: u8,
    /// Canonical bump of the optimistic vault authority PDA.
    pub auth_bump: u8,
    /// Canonical bump of the optimistic vault token account PDA.
    pub vault_bump: u8,
    /// `1 = Core, 2 = Pool`.
    pub market_kind: u8,
    /// `1 = Proposed, 2 = Challenged, 3 = Arbitrated`.
    pub status: u8,
    /// Outcome proposed by the proposer (`0..=num_outcomes`).
    pub proposed_outcome: u8,
    /// Final arbitrated ruling outcome (`0..=num_outcomes`).
    pub final_outcome: u8,
    /// Whether arbitration refunds both bonds instead of paying the winner.
    pub refund_both_bonds: bool,
    /// Whether the proposer already claimed their bond entitlement.
    pub proposer_claimed: bool,
    /// Whether the challenger already claimed their bond entitlement.
    pub challenger_claimed: bool,
    /// Reserved byte (always `0`).
    pub reserved: u8,
    /// Market PDA.
    pub market: Pubkey,
    /// Proposal bond payer.
    pub proposer: Pubkey,
    /// Challenger pubkey (`Pubkey::default()` while `Proposed`).
    pub challenger: Pubkey,
    /// Bond amount (cached from `OptimisticConfig`).
    pub bond_amount: u64,
    /// Proposal timestamp.
    pub proposed_at: i64,
    /// Inclusive challenge deadline (`proposed_at + challenge_window`).
    pub challenge_deadline: i64,
}

impl OptimisticStateAccount {
    /// Serialized account size reserved for an `OptimisticStateAccount`.
    pub const LEN: usize = OPTIMISTIC_STATE_ACCOUNT_LEN;

    /// Decode a program-owned `OptimisticStateAccount` onto the heap, verifying owner + discriminator.
    #[inline(never)]
    pub fn try_from_account_box(
        account_info: &AccountInfo,
        program_id: &Pubkey,
    ) -> Result<Box<Self>, ProgramError> {
        let account = decode_account_boxed::<Self>(account_info, program_id)?;
        if account.discriminator != OPTIMISTIC_STATE_DISCRIMINATOR {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        Ok(account)
    }

    /// Serialize the account back into its on-chain data buffer.
    pub fn save(&self, account_info: &AccountInfo) -> ProgramResult {
        save_account(self, account_info)
    }
}

/// Partial-fill fixed-odds order (`["order", maker, &order_seed_le_u64]`).
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct OrderAccount {
    /// `*b"OBORDRv1"`.
    pub discriminator: [u8; 8],
    /// Canonical bump of the order PDA.
    pub bump: u8,
    /// Canonical bump of the order vault authority PDA.
    pub auth_bump: u8,
    /// Canonical bump of the order vault token account PDA.
    pub vault_bump: u8,
    /// `1 = Open, 3 = Cancelled, 4 = Resolved`.
    pub status: u8,
    /// `0 = Void, 1 = MakerWins, 2 = TakersWin`.
    pub final_outcome: u8,
    /// Whether the maker already claimed their entitlement or cancelled.
    pub maker_claimed: bool,
    /// Whether any unmatched maker stake was already withdrawn.
    pub unmatched_withdrawn: bool,
    /// Number of distinct fillers with an `OrderFillAccount`.
    pub filler_count: u32,
    /// User-chosen seed.
    pub order_seed: u64,
    /// Slot at creation (binds off-chain signatures).
    pub created_slot: u64,
    /// Unix timestamp at creation.
    pub created_at: i64,
    /// Maker pubkey.
    pub maker: Pubkey,
    /// Classic SPL Token mint.
    pub mint: Pubkey,
    /// Classic SPL Token vault token account.
    pub vault: Pubkey,
    /// Invite gate signer (`Pubkey::default()` for a public order).
    pub gate_signer: Pubkey,
    /// Total maker stake deposited at creation.
    pub total_maker_stake: u64,
    /// Total taker stake sought across all fills.
    pub total_taker_stake: u64,
    /// Total taker stake filled so far.
    pub filled_taker_stake: u64,
    /// Maker stake matched to filled takers so far.
    pub matched_maker_stake: u64,
    /// Total taker stake claimed by fillers so far.
    pub claimed_filler_stake: u64,
    /// Minimum fill amount (tail-clamped to remaining capacity).
    pub min_fill_amount: u64,
    /// Per-filler cumulative fill cap (`0` = unlimited).
    pub max_fill_per_user: u64,
    /// Fill close timestamp.
    pub fill_close_time: i64,
    /// Expiry timestamp.
    pub expiry: i64,
    /// Resolution deadline.
    pub resolve_deadline: i64,
    /// Hash of the off-chain terms.
    pub terms_hash: [u8; 32],
    /// Resolution configuration.
    pub resolver: ResolverSpec,
}

impl OrderAccount {
    /// Maximum serialized account size reserved for an `OrderAccount`.
    pub const LEN: usize = ORDER_ACCOUNT_FIXED_LEN + RESOLVER_SPEC_MAX_LEN;

    /// Decode a program-owned `OrderAccount` onto the heap, verifying owner + discriminator.
    #[inline(never)]
    pub fn try_from_account_box(
        account_info: &AccountInfo,
        program_id: &Pubkey,
    ) -> Result<Box<Self>, ProgramError> {
        let account = decode_account_boxed::<Self>(account_info, program_id)?;
        if account.discriminator != ORDER_DISCRIMINATOR {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        Ok(account)
    }

    /// Serialize the account back into its on-chain data buffer.
    pub fn save(&self, account_info: &AccountInfo) -> ProgramResult {
        save_account(self, account_info)
    }
}

/// Per-filler order fill (`["order_fill", order_pda, filler]`).
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct OrderFillAccount {
    /// `*b"OBFILLv1"`.
    pub discriminator: [u8; 8],
    /// Canonical bump of the order fill PDA.
    pub bump: u8,
    /// Whether the filler already claimed their payout.
    pub claimed: bool,
    /// Parent order PDA.
    pub order: Pubkey,
    /// Filler pubkey.
    pub filler: Pubkey,
    /// Cumulative taker stake filled by this filler.
    pub taker_stake: u64,
    /// Cumulative maker stake matched to this filler's stake.
    pub matched_maker_stake: u64,
}

impl OrderFillAccount {
    /// Serialized account size reserved for an `OrderFillAccount`.
    pub const LEN: usize = ORDER_FILL_ACCOUNT_LEN;

    /// Decode a program-owned `OrderFillAccount` onto the heap, verifying owner + discriminator.
    #[inline(never)]
    pub fn try_from_account_box(
        account_info: &AccountInfo,
        program_id: &Pubkey,
    ) -> Result<Box<Self>, ProgramError> {
        let account = decode_account_boxed::<Self>(account_info, program_id)?;
        if account.discriminator != ORDER_FILL_DISCRIMINATOR {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        Ok(account)
    }

    /// Serialize the account back into its on-chain data buffer.
    pub fn save(&self, account_info: &AccountInfo) -> ProgramResult {
        save_account(self, account_info)
    }
}

/// Accumulated arbiter votes for one optimistic ruling (`["opt_tally", market_pda, &[ruling_outcome, u8::from(refund_both_bonds)]]`).
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct OptimisticTallyAccount {
    /// `*b"OBOTALv1"`.
    pub discriminator: [u8; 8],
    /// Canonical bump of the optimistic tally PDA.
    pub bump: u8,
    /// `1 = Core, 2 = Pool`.
    pub market_kind: u8,
    /// Ruling outcome this tally counts votes for (`0..=num_outcomes`).
    pub ruling_outcome: u8,
    /// Whether this tally is for a both-bonds refund ruling.
    pub refund_both_bonds: bool,
    /// Rent payer recorded at creation (only this signer may close the tally).
    pub payer: Pubkey,
    /// Market PDA.
    pub market: Pubkey,
    /// Bit `i` is set once `arbiters[i]` voted for this ruling.
    pub seen_mask: u32,
}

impl OptimisticTallyAccount {
    /// Serialized account size reserved for an `OptimisticTallyAccount`.
    pub const LEN: usize = OPTIMISTIC_TALLY_ACCOUNT_LEN;

    /// Decode a program-owned `OptimisticTallyAccount` onto the heap, verifying owner + discriminator.
    #[inline(never)]
    pub fn try_from_account_box(
        account_info: &AccountInfo,
        program_id: &Pubkey,
    ) -> Result<Box<Self>, ProgramError> {
        let account = decode_account_boxed::<Self>(account_info, program_id)?;
        if account.discriminator != OPTIMISTIC_TALLY_DISCRIMINATOR {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        Ok(account)
    }

    /// Serialize the account back into its on-chain data buffer.
    pub fn save(&self, account_info: &AccountInfo) -> ProgramResult {
        save_account(self, account_info)
    }
}

/// Decode any program-owned Borsh account onto the heap, verifying owner + discriminator.
#[inline(never)]
fn decode_account_boxed<T: BorshDeserialize>(
    account_info: &AccountInfo,
    program_id: &Pubkey,
) -> Result<Box<T>, ProgramError> {
    if account_info.owner != program_id {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let data = account_info.try_borrow_data()?;
    let mut slice: &[u8] = &data;
    let value = T::deserialize(&mut slice).map_err(|_| ProgramError::InvalidAccountData)?;
    Ok(Box::new(value))
}

/// Serialize `value` into the account data buffer, zeroing any unused tail bytes.
#[inline(never)]
fn save_account<T: BorshSerialize>(value: &T, account_info: &AccountInfo) -> ProgramResult {
    let mut data = account_info.try_borrow_mut_data()?;
    data.fill(0);
    let mut writer: &mut [u8] = &mut data;
    value
        .serialize(&mut writer)
        .map_err(|_| ProgramError::AccountDataTooSmall)?;
    Ok(())
}
