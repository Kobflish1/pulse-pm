use solana_program::{
    account_info::AccountInfo, program_error::ProgramError, pubkey, pubkey::Pubkey,
};

use crate::{error::PulseError, pm_amm_math::ceil_div_u128};

/// Official Pyth Solana Receiver Program ID (identical on Devnet & Mainnet-Beta).
pub const PYTH_RECEIVER_PROGRAM_ID: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

/// Official Pyth Push Oracle Program ID (derives canonical shard-0 sponsored PriceUpdateV2 PDAs).
pub const PYTH_PUSH_ORACLE_PROGRAM_ID: Pubkey =
    pubkey!("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

/// Anchor 8-byte discriminator for `PriceUpdateV2`.
pub const PRICE_UPDATE_V2_DISC: [u8; 8] = [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];

/// Minimum valid byte length for `PriceUpdateV2` (live Devnet accounts are 134 bytes with 1 trailing pad byte).
pub const PRICE_UPDATE_V2_MIN_LEN: usize = 133;

/// `VerificationLevel::Full` discriminant byte (offset 40). Rejects `Partial == 0`.
pub const VERIFICATION_LEVEL_FULL: u8 = 1;

/// Maximum allowed oracle confidence interval relative to price: 200 bps (2.00%).
pub const MAX_ORACLE_CONF_BPS: u128 = 200;

/// Maximum allowed forward clock skew between oracle `publish_time` and Solana `Clock::unix_timestamp`.
pub const MAX_FORWARD_CLOCK_SKEW_SECS: i64 = 30;

/// Tier-1 post-expiry settlement window: `[expiry_ts, expiry_ts + 600]`.
pub const SETTLEMENT_TIER1_WINDOW_SECS: i64 = 600;

/// Tier-2 liveness staleness ceiling when settling after `expiry_ts + 600`: `now_ts - publish_time <= 30`.
pub const SETTLEMENT_TIER2_MAX_AGE_SECS: i64 = 30;

/// Derive the canonical sponsored shard-0 Pyth Push Oracle `PriceUpdateV2` PDA for `feed_id`.
pub fn derive_pyth_push_shard0_pda(feed_id: &[u8; 32]) -> Pubkey {
    let shard_bytes = 0u16.to_le_bytes();
    Pubkey::find_program_address(&[&shard_bytes, feed_id], &PYTH_PUSH_ORACLE_PROGRAM_ID).0
}

/// Parsed and validated zero-copy Pyth `PriceUpdateV2` observation scaled to 6-decimal USDC units.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VerifiedPythPrice {
    pub feed_id: [u8; 32],
    pub price_e6: u64,
    pub conf_e6: u64,
    pub raw_price: i64,
    pub raw_conf: u64,
    pub expo: i32,
    pub publish_time: i64,
    pub prev_publish_time: i64,
    pub posted_slot: u64,
}

#[inline]
fn read_le_i64(data: &[u8], offset: usize) -> Result<i64, ProgramError> {
    let slice = data
        .get(offset..offset + 8)
        .ok_or(PulseError::InvalidOracleAccount)?;
    let mut arr = [0u8; 8];
    arr.copy_from_slice(slice);
    Ok(i64::from_le_bytes(arr))
}

#[inline]
fn read_le_u64(data: &[u8], offset: usize) -> Result<u64, ProgramError> {
    let slice = data
        .get(offset..offset + 8)
        .ok_or(PulseError::InvalidOracleAccount)?;
    let mut arr = [0u8; 8];
    arr.copy_from_slice(slice);
    Ok(u64::from_le_bytes(arr))
}

#[inline]
fn read_le_i32(data: &[u8], offset: usize) -> Result<i32, ProgramError> {
    let slice = data
        .get(offset..offset + 4)
        .ok_or(PulseError::InvalidOracleAccount)?;
    let mut arr = [0u8; 4];
    arr.copy_from_slice(slice);
    Ok(i32::from_le_bytes(arr))
}

/// Dynamic `u128` exponent scaling from Pyth integer `(raw, expo)` to `e6` (`10^-6`) scale.
/// Supports `expo in [-12, 0]` without overflow or floating-point operations.
pub fn scale_pyth_to_e6(raw: u128, expo: i32, round_up: bool) -> Result<u64, ProgramError> {
    if !(-12..=0).contains(&expo) {
        return Err(PulseError::InvalidOracleAccount.into());
    }
    let scaled = if expo <= -6 {
        let div_pow = (-6 - expo) as u32;
        let divisor = 10u128.pow(div_pow);
        if round_up {
            ceil_div_u128(raw, divisor)?
        } else {
            raw / divisor
        }
    } else {
        let mul_pow = (6 + expo) as u32;
        let mult = 10u128.pow(mul_pow);
        raw.checked_mul(mult).ok_or(PulseError::MathOverflow)?
    };
    u64::try_from(scaled).map_err(|_| PulseError::MathOverflow.into())
}

/// Zero-copy parser for Pyth Solana Receiver `PriceUpdateV2` bytes.
/// Validates discriminator, `VerificationLevel::Full == 1`, exact `feed_id`, `price > 0`,
/// `expo in [-12, 0]`, `prev_publish_time <= publish_time`, confidence guard
/// `conf * 10_000 <= price * 200`, and forward clock-skew `<= +30s`.
pub fn parse_price_update_v2_bytes(
    data: &[u8],
    expected_feed_id: &[u8; 32],
    now_ts: i64,
) -> Result<VerifiedPythPrice, ProgramError> {
    if *expected_feed_id == [0u8; 32] {
        return Err(PulseError::InvalidOracleAccount.into());
    }
    if data.len() < PRICE_UPDATE_V2_MIN_LEN {
        return Err(PulseError::InvalidOracleAccount.into());
    }
    let disc = data.get(0..8).ok_or(PulseError::InvalidOracleAccount)?;
    if disc != PRICE_UPDATE_V2_DISC {
        return Err(PulseError::InvalidOracleAccount.into());
    }
    let verification_level = *data.get(40).ok_or(PulseError::InvalidOracleAccount)?;
    if verification_level != VERIFICATION_LEVEL_FULL {
        return Err(PulseError::InvalidOracleAccount.into());
    }
    let feed_slice = data.get(41..73).ok_or(PulseError::InvalidOracleAccount)?;
    if feed_slice != expected_feed_id {
        return Err(PulseError::InvalidOracleAccount.into());
    }

    let raw_price = read_le_i64(data, 73)?;
    if raw_price <= 0 {
        return Err(PulseError::InvalidOracleAccount.into());
    }
    let raw_conf = read_le_u64(data, 81)?;
    let expo = read_le_i32(data, 89)?;
    if !(-12..=0).contains(&expo) {
        return Err(PulseError::InvalidOracleAccount.into());
    }
    let publish_time = read_le_i64(data, 93)?;
    let prev_publish_time = read_le_i64(data, 101)?;
    if prev_publish_time > publish_time {
        return Err(PulseError::InvalidOracleAccount.into());
    }
    let posted_slot = read_le_u64(data, 125)?;

    // Forward clock-skew guard: reject oracle timestamps more than 30 seconds in the future.
    if publish_time > now_ts.saturating_add(MAX_FORWARD_CLOCK_SKEW_SECS) {
        return Err(PulseError::OraclePriceStale.into());
    }

    // Confidence guard: conf / price <= 200 bps (2.00%) in exact u128 arithmetic.
    let conf_lhs = (raw_conf as u128)
        .checked_mul(10_000)
        .ok_or(PulseError::MathOverflow)?;
    let conf_rhs = (raw_price as u128)
        .checked_mul(MAX_ORACLE_CONF_BPS)
        .ok_or(PulseError::MathOverflow)?;
    if conf_lhs > conf_rhs {
        return Err(PulseError::OracleConfidenceTooWide.into());
    }

    let price_e6 = scale_pyth_to_e6(raw_price as u128, expo, false)?;
    if price_e6 == 0 {
        return Err(PulseError::InvalidOracleAccount.into());
    }
    let conf_e6 = scale_pyth_to_e6(raw_conf as u128, expo, true)?;

    Ok(VerifiedPythPrice {
        feed_id: *expected_feed_id,
        price_e6,
        conf_e6,
        raw_price,
        raw_conf,
        expo,
        publish_time,
        prev_publish_time,
        posted_slot,
    })
}

/// Two-tier Pyth settlement validation with cryptographically unique expiry-crossing Tier-1:
/// - Must be at or after `expiry_ts` (`now_ts >= expiry_ts`) with forward skew `<= +30s`.
/// - Unique expiry crossing (`prev_publish_time < expiry_ts && publish_time >= expiry_ts`) is
///   ALWAYS accepted for any `now_ts >= expiry_ts`.
/// - Tier-1 (`now_ts <= expiry_ts + 600`): EXCLUSIVELY accepts the unique expiry-crossing update,
///   completely eliminating historical VAA cherry-picking.
/// - Tier-2 (`now_ts > expiry_ts + 600`): accepts either the unique expiry-crossing update OR a
///   fresh live update (`publish_time >= expiry_ts && prev_publish_time <= publish_time && now_ts - publish_time <= 30`).
pub fn validate_settlement_window(
    publish_time: i64,
    prev_publish_time: i64,
    expiry_ts: i64,
    now_ts: i64,
) -> Result<(), ProgramError> {
    if now_ts < expiry_ts {
        return Err(PulseError::MarketNotExpired.into());
    }
    if publish_time > now_ts.saturating_add(MAX_FORWARD_CLOCK_SKEW_SECS) {
        return Err(PulseError::OraclePriceStale.into());
    }
    if publish_time < expiry_ts || prev_publish_time > publish_time {
        return Err(PulseError::InvalidSettlementWindow.into());
    }

    let is_unique_expiry_crossing = prev_publish_time < expiry_ts && publish_time >= expiry_ts;
    if is_unique_expiry_crossing {
        return Ok(());
    }

    let tier1_end = expiry_ts.saturating_add(SETTLEMENT_TIER1_WINDOW_SECS);
    if now_ts <= tier1_end {
        return Err(PulseError::InvalidSettlementWindow.into());
    }

    let age = now_ts.saturating_sub(publish_time);
    if age > SETTLEMENT_TIER2_MAX_AGE_SECS {
        return Err(PulseError::OraclePriceStale.into());
    }
    Ok(())
}

/// Load and verify a live Pyth `PriceUpdateV2` account for settlement.
pub fn load_verified_pyth_settlement(
    pyth_account: &AccountInfo,
    expected_feed_id: &[u8; 32],
    expiry_ts: i64,
    now_ts: i64,
) -> Result<VerifiedPythPrice, ProgramError> {
    if pyth_account.owner != &PYTH_RECEIVER_PROGRAM_ID {
        return Err(PulseError::InvalidOracleAccount.into());
    }
    let data = pyth_account.try_borrow_data()?;
    let verified = parse_price_update_v2_bytes(&data, expected_feed_id, now_ts)?;
    validate_settlement_window(
        verified.publish_time,
        verified.prev_publish_time,
        expiry_ts,
        now_ts,
    )?;
    Ok(verified)
}
