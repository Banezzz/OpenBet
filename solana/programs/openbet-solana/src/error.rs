//! Custom program errors (`ProgramError::Custom(code)`).
//!
//! The numeric codes are part of the public interface (see `solana/SPEC.md` §6)
//! and MUST NOT be renumbered.

use solana_program::program_error::ProgramError;
use thiserror::Error;

/// Custom errors returned by the OpenBet Solana program.
#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
#[repr(u32)]
pub enum OpenBetSolanaError {
    /// Pubkey must not be `Pubkey::default()`.
    #[error("pubkey must not be default")]
    ZeroAddress = 0,
    /// Stake or bet amount must be `> 0`.
    #[error("amount must be greater than zero")]
    ZeroAmount = 1,
    /// Checked `u64` / `u128` addition or vault total overflow.
    #[error("amount overflow")]
    AmountOverflow = 2,
    /// Strict deadline ordering violated.
    #[error("invalid deadlines")]
    InvalidDeadlines = 3,
    /// `num_outcomes` not in `2..=32`.
    #[error("invalid number of outcomes")]
    InvalidNumOutcomes = 4,
    /// Outcome outside the valid range for the market.
    #[error("invalid outcome")]
    InvalidOutcome = 5,
    /// Market status does not allow this transition.
    #[error("invalid market status")]
    InvalidStatus = 6,
    /// Required signer missing or unauthorized.
    #[error("unauthorized caller")]
    UnauthorizedCaller = 7,
    /// Maker cannot be designated taker or accept their own bet.
    #[error("self-bet forbidden")]
    SelfBetForbidden = 8,
    /// `clock > accept_deadline`.
    #[error("accept deadline passed")]
    AcceptDeadlinePassed = 9,
    /// `clock >= betting_close_time`.
    #[error("betting closed")]
    BettingClosed = 10,
    /// `clock < betting_close_time`.
    #[error("betting not closed")]
    BettingNotClosed = 11,
    /// `active_outcomes_count >= 2`.
    #[error("pool is not unmatched")]
    PoolNotUnmatched = 12,
    /// Per-user pool stake limit exceeded.
    #[error("max stake per user exceeded")]
    MaxStakeExceeded = 13,
    /// `expected_user_total_before` did not match the current position.
    #[error("CAS stake mismatch")]
    CasStakeMismatch = 14,
    /// `clock > resolve_deadline`.
    #[error("resolve deadline passed")]
    ResolveDeadlinePassed = 15,
    /// `clock <= resolve_deadline`.
    #[error("resolve deadline not reached")]
    ResolveDeadlineNotReached = 16,
    /// `clock > sig_deadline` or `gate_deadline`.
    #[error("signature expired")]
    SignatureExpired = 17,
    /// Ed25519 sysvar introspection or signature mismatch.
    #[error("invalid signature")]
    InvalidSignature = 18,
    /// Account or mint not owned by Classic SPL Token `Tokenkeg...`.
    #[error("unsupported token program")]
    UnsupportedTokenProgram = 19,
    /// Invalid SPL mint, owner, vault authority, delegate, or self-vault destination.
    #[error("invalid token account")]
    InvalidTokenAccount = 20,
    /// Vault balance delta did not equal the exact requested deposit.
    #[error("unsupported token transfer")]
    UnsupportedTokenTransfer = 21,
    /// Payout already claimed.
    #[error("already claimed")]
    AlreadyClaimed = 22,
    /// Computed payout is zero.
    #[error("nothing to claim")]
    NothingToClaim = 23,
    /// Derived PDA address or discriminator mismatch.
    #[error("invalid PDA")]
    InvalidPda = 24,
    /// Empty, `> MAX`, default pubkey, duplicate witness, or unfrozen set.
    #[error("invalid witness list")]
    InvalidWitnessList = 25,
    /// Attempted to mutate a frozen `WitnessSetAccount`.
    #[error("witness set is already frozen")]
    WitnessSetAlreadyFrozen = 26,
    /// `threshold == 0` or `threshold > witness_count`.
    #[error("invalid threshold")]
    InvalidThreshold = 27,
    /// `!allow_early_resolve && clock < expiry`.
    #[error("early resolve not allowed")]
    EarlyResolveNotAllowed = 28,
    /// `seen_mask.count_ones() < threshold`.
    #[error("insufficient signatures")]
    InsufficientSignatures = 29,
    /// Signer is not in the configured witness list.
    #[error("not a witness")]
    NotAWitness = 30,
    /// Witness vote submitted twice in proof/call.
    #[error("duplicate signer")]
    DuplicateSigner = 31,
    /// Signing witness has financial stake (or missing position proof).
    #[error("staked witness forbidden")]
    StakedWitnessForbidden = 32,
    /// `PythPrice` requires `num_outcomes == 2`.
    #[error("unsupported outcome count for pyth resolver")]
    UnsupportedOutcomeCount = 33,
    /// Invalid `target_price`, `max_conf`, `max_staleness`, or `touch_challenge_window`.
    #[error("invalid pyth config")]
    InvalidPythConfig = 34,
    /// Wrong oracle owner, discriminator, verification level, feed, expo, price or conf.
    #[error("invalid pyth account")]
    InvalidPythAccount = 35,
    /// `clock < expiry`.
    #[error("expiry not reached")]
    ExpiryNotReached = 36,
    /// `clock < expiry + touch_challenge_window`.
    #[error("touch challenge window is still active")]
    TouchChallengeWindowActive = 37,
    /// `Expiry*` failed the unique crossing anchor, or `Touch*` publish time / condition invalid.
    #[error("invalid pyth publish time")]
    PythPublishTimeInvalid = 38,
    /// Invalid `OptimisticBond` config (`bond_amount`, windows, overflow, or deadline fit).
    #[error("invalid optimistic config")]
    InvalidOptimisticConfig = 39,
    /// `clock + challenge_window + settlement_buffer > resolve_deadline`.
    #[error("proposal window closed")]
    ProposalWindowClosed = 40,
    /// `OptimisticStateAccount` PDA is already initialized.
    #[error("proposal already exists")]
    ProposalAlreadyExists = 41,
    /// Challenge window is still active (resolve/claim) or already closed (challenge).
    #[error("challenge window active")]
    ChallengeWindowActive = 42,
    /// Challenger cannot equal the proposer.
    #[error("self challenge forbidden")]
    SelfChallengeForbidden = 43,
    /// Optimistic proposal is challenged but not yet arbitrated, or state is missing.
    #[error("optimistic proposal not finalized")]
    OptimisticNotFinalized = 44,
    /// Owed optimistic bond entitlements have not all been claimed.
    #[error("optimistic bonds unclaimed")]
    OptimisticBondsUnclaimed = 45,
    /// SPL mint is not in the `{SOL/wSOL, USDC, USDT}` collateral allowlist.
    #[error("unsupported collateral mint")]
    UnsupportedMint = 46,
    /// Market payouts or rent-settlement preconditions are still outstanding.
    #[error("market payouts unclaimed")]
    MarketPayoutsUnclaimed = 47,
    /// Invalid order fill limits (`min_fill_amount` or `max_fill_per_user`).
    #[error("invalid fill limits")]
    InvalidFillLimits = 48,
    /// Order fill exceeds remaining taker capacity or the per-user cap.
    #[error("order capacity exceeded")]
    OrderCapacityExceeded = 49,
    /// Fill amount is below the effective minimum fill.
    #[error("below minimum fill")]
    BelowMinFill = 50,
    /// Matched maker slice rounds down to zero.
    #[error("fill too small")]
    FillTooSmall = 51,
    /// Order already has fills and cannot be cancelled or voided unmatched.
    #[error("order already filled")]
    OrderAlreadyFilled = 52,
    /// Order has no fills.
    #[error("order unmatched")]
    OrderUnmatched = 53,
}

impl From<OpenBetSolanaError> for ProgramError {
    fn from(error: OpenBetSolanaError) -> Self {
        ProgramError::Custom(error as u32)
    }
}
