//! Exact Pyth `PriceUpdateV2` oracle verification (`solana/SPEC.md` §4).

use solana_program::{
    account_info::AccountInfo, program_error::ProgramError, pubkey, pubkey::Pubkey,
};

use crate::{
    error::OpenBetSolanaError,
    state::{PriceMode, PythConfig, MIN_MAX_STALENESS, MIN_TOUCH_CHALLENGE_WINDOW},
};

/// Trusted Pyth Receiver program ID (production).
pub const PYTH_RECEIVER_PROGRAM_ID: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

/// Deterministic test oracle program ID, accepted ONLY under `--features test-oracle`.
#[cfg(feature = "test-oracle")]
pub const PYTH_TEST_ORACLE_PROGRAM_ID: Pubkey =
    pubkey!("PythTest11111111111111111111111111111111111");

/// `sha256("account:PriceUpdateV2")[..8]`.
pub const PRICE_UPDATE_V2_DISCRIMINATOR: [u8; 8] = [34, 241, 35, 99, 157, 126, 244, 205];

/// Minimum length of a valid `PriceUpdateV2` account: 8 (disc) + 32 (write authority) +
/// 1 (verification level) + 32 (feed id) + 8 (price) + 8 (conf) + 4 (expo) +
/// 8 (publish time) + 8 (prev publish time) + 8 (ema price) + 8 (ema conf) + 8 (posted slot) = 133.
pub const PRICE_UPDATE_V2_MIN_LEN: usize = 133;

/// `VerificationLevel::Full` tag byte.
const VERIFICATION_LEVEL_FULL: u8 = 1;

/// Parsed and config-validated `PriceUpdateV2`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PriceUpdateV2 {
    /// Pyth feed id.
    pub feed_id: [u8; 32],
    /// Published price.
    pub price: i64,
    /// Confidence interval.
    pub conf: u64,
    /// Price exponent.
    pub expo: i32,
    /// Publish timestamp.
    pub publish_time: i64,
    /// Previous publish timestamp.
    pub prev_publish_time: i64,
}

#[cfg(feature = "test-oracle")]
fn is_trusted_oracle_owner(owner: &Pubkey) -> bool {
    owner == &PYTH_RECEIVER_PROGRAM_ID || owner == &PYTH_TEST_ORACLE_PROGRAM_ID
}

#[cfg(not(feature = "test-oracle"))]
fn is_trusted_oracle_owner(owner: &Pubkey) -> bool {
    owner == &PYTH_RECEIVER_PROGRAM_ID
}

fn duration_u64_to_i64(seconds: u64) -> Result<i64, ProgramError> {
    i64::try_from(seconds).map_err(|_| OpenBetSolanaError::InvalidPythConfig.into())
}

/// Validate static `PythConfig` invariants at market creation.
pub fn validate_pyth_config(config: &PythConfig) -> Result<(), ProgramError> {
    let _ = duration_u64_to_i64(config.max_staleness)?;
    let _ = duration_u64_to_i64(config.touch_challenge_window)?;
    if config.target_price <= 0 || config.max_conf == 0 || config.max_staleness < MIN_MAX_STALENESS
    {
        return Err(OpenBetSolanaError::InvalidPythConfig.into());
    }
    if config.mode.is_touch() {
        if config.touch_challenge_window < MIN_TOUCH_CHALLENGE_WINDOW {
            return Err(OpenBetSolanaError::InvalidPythConfig.into());
        }
    } else if config.touch_challenge_window != 0 {
        return Err(OpenBetSolanaError::InvalidPythConfig.into());
    }
    Ok(())
}

/// Parse a `PriceUpdateV2` account, enforcing owner, discriminator,
/// `VerificationLevel::Full`, feed id, exponent, price and confidence bounds.
pub fn parse_price_update_v2(
    oracle_info: &AccountInfo,
    config: &PythConfig,
) -> Result<PriceUpdateV2, ProgramError> {
    if !is_trusted_oracle_owner(oracle_info.owner) {
        return Err(OpenBetSolanaError::InvalidPythAccount.into());
    }
    let data = oracle_info.try_borrow_data()?;
    if data.len() < PRICE_UPDATE_V2_MIN_LEN {
        return Err(OpenBetSolanaError::InvalidPythAccount.into());
    }
    if data[0..8] != PRICE_UPDATE_V2_DISCRIMINATOR {
        return Err(OpenBetSolanaError::InvalidPythAccount.into());
    }
    // `data[8..40]` is the write authority; `data[40]` is the verification level tag.
    if data[40] != VERIFICATION_LEVEL_FULL {
        return Err(OpenBetSolanaError::InvalidPythAccount.into());
    }
    let feed_id: [u8; 32] = data[41..73]
        .try_into()
        .map_err(|_| OpenBetSolanaError::InvalidPythAccount)?;
    if feed_id != config.feed_id {
        return Err(OpenBetSolanaError::InvalidPythAccount.into());
    }
    let price = i64::from_le_bytes(
        data[73..81]
            .try_into()
            .map_err(|_| OpenBetSolanaError::InvalidPythAccount)?,
    );
    let conf = u64::from_le_bytes(
        data[81..89]
            .try_into()
            .map_err(|_| OpenBetSolanaError::InvalidPythAccount)?,
    );
    let expo = i32::from_le_bytes(
        data[89..93]
            .try_into()
            .map_err(|_| OpenBetSolanaError::InvalidPythAccount)?,
    );
    let publish_time = i64::from_le_bytes(
        data[93..101]
            .try_into()
            .map_err(|_| OpenBetSolanaError::InvalidPythAccount)?,
    );
    let prev_publish_time = i64::from_le_bytes(
        data[101..109]
            .try_into()
            .map_err(|_| OpenBetSolanaError::InvalidPythAccount)?,
    );
    if price <= 0
        || conf > config.max_conf
        || expo != config.expected_expo
        || prev_publish_time <= 0
    {
        return Err(OpenBetSolanaError::InvalidPythAccount.into());
    }
    Ok(PriceUpdateV2 {
        feed_id,
        price,
        conf,
        expo,
        publish_time,
        prev_publish_time,
    })
}

/// Creation preflight: static config validation plus a live `Full`
/// `PriceUpdateV2` read proving the feed is configured as advertised.
pub fn validate_pyth_config_and_preflight(
    config: &PythConfig,
    oracle_info: &AccountInfo,
    clock_unix_timestamp: i64,
) -> Result<PriceUpdateV2, ProgramError> {
    validate_pyth_config(config)?;
    let update = parse_price_update_v2(oracle_info, config)?;
    let max_staleness = duration_u64_to_i64(config.max_staleness)?;
    let oldest_allowed = clock_unix_timestamp
        .checked_sub(max_staleness)
        .ok_or(OpenBetSolanaError::InvalidPythConfig)?;
    if update.publish_time < oldest_allowed {
        return Err(OpenBetSolanaError::InvalidPythAccount.into());
    }
    Ok(update)
}

/// Validate creation-time Pyth window invariants:
/// * `Touch*`: `expiry + touch_challenge_window <= resolve_deadline`.
/// * `Expiry*`: `expiry + max_staleness` must fit in `i64` so resolution can
///   always compute the crossing-anchor upper bound.
pub fn validate_touch_window_fits_deadline(
    config: &PythConfig,
    expiry: i64,
    resolve_deadline: i64,
) -> Result<(), ProgramError> {
    if config.mode.is_touch() {
        let touch_challenge_window = duration_u64_to_i64(config.touch_challenge_window)?;
        let window_end = expiry
            .checked_add(touch_challenge_window)
            .ok_or(OpenBetSolanaError::InvalidPythConfig)?;
        if window_end > resolve_deadline {
            return Err(OpenBetSolanaError::InvalidPythConfig.into());
        }
    } else {
        let max_staleness = duration_u64_to_i64(config.max_staleness)?;
        let _ = expiry
            .checked_add(max_staleness)
            .ok_or(OpenBetSolanaError::InvalidPythConfig)?;
    }
    Ok(())
}

fn touch_condition_met(config: &PythConfig, price: i64) -> bool {
    if config.mode.is_gte() {
        price >= config.target_price
    } else {
        price <= config.target_price
    }
}

/// Verify Pyth resolution for a market.
///
/// * `Expiry*`: requires `clock >= expiry` and the unique crossing anchor
///   `prev_publish_time < expiry <= publish_time <= expiry + max_staleness`.
/// * `Touch*` with `is_touch_claim == true`: requires the published price to be
///   inside `[observation_start, expiry]` and to satisfy the touch condition.
/// * `Touch*` with `is_touch_claim == false`: requires `clock >= expiry`
///   and `clock >= expiry + touch_challenge_window` (no oracle read needed).
#[allow(clippy::too_many_arguments)]
pub fn verify_pyth_resolution(
    config: &PythConfig,
    oracle_info: &AccountInfo,
    clock_unix_timestamp: i64,
    expiry: i64,
    observation_start: i64,
    is_touch_claim: bool,
) -> Result<u8, ProgramError> {
    validate_pyth_config(config)?;
    match config.mode {
        PriceMode::ExpiryGte | PriceMode::ExpiryLte => {
            if clock_unix_timestamp < expiry {
                return Err(OpenBetSolanaError::ExpiryNotReached.into());
            }
            let update = parse_price_update_v2(oracle_info, config)?;
            let max_staleness = duration_u64_to_i64(config.max_staleness)?;
            let window_end = expiry
                .checked_add(max_staleness)
                .ok_or(OpenBetSolanaError::InvalidPythConfig)?;
            if !(update.prev_publish_time < expiry
                && expiry <= update.publish_time
                && update.publish_time <= window_end)
            {
                return Err(OpenBetSolanaError::PythPublishTimeInvalid.into());
            }
            Ok(if touch_condition_met(config, update.price) {
                1
            } else {
                2
            })
        }
        PriceMode::TouchGte | PriceMode::TouchLte => {
            if is_touch_claim {
                let update = parse_price_update_v2(oracle_info, config)?;
                if update.publish_time < observation_start || update.publish_time > expiry {
                    return Err(OpenBetSolanaError::PythPublishTimeInvalid.into());
                }
                if !touch_condition_met(config, update.price) {
                    return Err(OpenBetSolanaError::PythPublishTimeInvalid.into());
                }
                Ok(1)
            } else {
                if clock_unix_timestamp < expiry {
                    return Err(OpenBetSolanaError::ExpiryNotReached.into());
                }
                let touch_challenge_window = duration_u64_to_i64(config.touch_challenge_window)?;
                let challenge_end = expiry
                    .checked_add(touch_challenge_window)
                    .ok_or(OpenBetSolanaError::InvalidPythConfig)?;
                if clock_unix_timestamp < challenge_end {
                    return Err(OpenBetSolanaError::TouchChallengeWindowActive.into());
                }
                Ok(2)
            }
        }
    }
}
