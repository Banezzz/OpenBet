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

/// Maximum number of outcomes in a pool (`2..=32`).
pub const MAX_POOL_OUTCOMES: usize = 32;
/// Maximum number of witnesses stored in a `WitnessSetAccount`.
pub const MAX_WITNESSES: usize = 32;
/// Maximum number of inline witnesses in `MultisigInlineConfig`.
pub const MAX_INLINE_WITNESSES: usize = 16;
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
    /// Maximum serialized account size reserved for a `PoolAccount`.
    pub const LEN: usize = POOL_ACCOUNT_FIXED_LEN + RESOLVER_SPEC_MAX_LEN;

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

    /// Serialize the account back into its on-chain data buffer.
    pub fn save(&self, account_info: &AccountInfo) -> ProgramResult {
        save_account(self, account_info)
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
