use solana_program::program_error::ProgramError;

use crate::{
    error::PulseError,
    pm_amm_math::{
        ceil_div_u128, exp_neg_q40, FP_SCALE, HALF_Q40, LN2_Q40, PROB_MAX_E9, PROB_MIN_E9,
        Q40_SHIFT,
    },
    state::{
        Market, PerpPosition, ProtocolConfig, DIR_LONG_YES, MIN_PERP_COLLATERAL_E6, STATUS_ACTIVE,
    },
};

/// Maximum skew spread added by the Dual-Price Adverse-Selection fill rule (2.5% = 25_000_000 e9).
pub const MAX_SKEW_SPREAD_E9: u64 = 25_000_000;
/// Skew spread scale factor (`1.0%` at `new_skew == l_active`, capped at `2.5%`).
pub const SKEW_SPREAD_SCALE_E9: u128 = 10_000_000;

/// Floor division for signed `i128` with positive denominator `den > 0`.
/// Conservatively rounds down so trader PnL and funding calculations never over-credit.
#[inline]
pub fn div_floor_i128(num: i128, den: i128) -> Result<i128, ProgramError> {
    if den <= 0 {
        return Err(PulseError::DivisionByZero.into());
    }
    let q = num / den;
    let r = num % den;
    if r < 0 {
        q.checked_sub(1).ok_or_else(|| PulseError::MathUnderflow.into())
    } else {
        Ok(q)
    }
}

/// Pure post-decay velocity-clamped Q40 EWMA transition.
/// Clamps observation time to `min(now_ts, expiry_ts)`; when `dt == 0`, returns `ewma_mark_prob_e9`
/// unchanged (`delta == 0` strictly, defeating same-slot flash-swap manipulation).
/// Computes exponential decay FIRST toward raw `last_prob_e9`, then applies `+-max_vel * dt`
/// clamp to `|new_mark - old_mark|`, making EWMA time-subdivision invariant against 1s crank spam.
pub fn compute_ewma_mark_prob(
    last_prob_e9: u64,
    ewma_mark_prob_e9: u64,
    last_mark_ts: i64,
    expiry_ts: i64,
    now_ts: i64,
    ewma_half_life_secs: u32,
    max_mark_vel_e9_per_sec: u32,
) -> Result<(u64, i64), ProgramError> {
    let eff_ts = now_ts.min(expiry_ts);
    if eff_ts <= last_mark_ts {
        return Ok((ewma_mark_prob_e9, last_mark_ts));
    }
    let dt = eff_ts
        .checked_sub(last_mark_ts)
        .ok_or(PulseError::MathUnderflow)? as u128;

    let ewma = ewma_mark_prob_e9 as u128;
    let obs = last_prob_e9 as u128;

    // 1. Exact Q40 exponential decay FIRST toward raw spot `last_prob_e9`:
    //    decay_q40 = 2^(-dt / half_life) = exp(-dt * ln(2) / half_life).
    let half_life = (ewma_half_life_secs.max(1)) as u128;
    let u_q40 = dt
        .checked_mul(LN2_Q40)
        .ok_or(PulseError::MathOverflow)?
        / half_life;
    let decay_q40 = exp_neg_q40(u_q40);

    let raw_new = if ewma >= obs {
        let diff = ewma - obs;
        let decayed = (diff
            .checked_mul(decay_q40)
            .ok_or(PulseError::MathOverflow)?
            + HALF_Q40)
            >> Q40_SHIFT;
        obs.checked_add(decayed).ok_or(PulseError::MathOverflow)?
    } else {
        let diff = obs - ewma;
        let decayed = (diff
            .checked_mul(decay_q40)
            .ok_or(PulseError::MathOverflow)?
            + HALF_Q40)
            >> Q40_SHIFT;
        obs.saturating_sub(decayed)
    };

    // 2. Post-decay velocity clamp: |ewma_new - ewma| <= max_vel * dt.
    let max_step = (max_mark_vel_e9_per_sec as u128)
        .checked_mul(dt)
        .ok_or(PulseError::MathOverflow)?;
    let lo = ewma.saturating_sub(max_step);
    let hi = ewma.saturating_add(max_step);
    let clamped_new = (raw_new.clamp(lo, hi) as u64).clamp(PROB_MIN_E9, PROB_MAX_E9);
    Ok((clamped_new, eff_ts))
}

/// Pre-mutation velocity-clamped Q40 EWMA sync on `Market`.
/// Must be invoked BEFORE mutating `market.last_prob_e9` in `SwapSpot` and at entry of all perp handlers.
pub fn sync_ewma_mark_prob(market: &mut Market, now_ts: i64) -> Result<u64, ProgramError> {
    if market.status != STATUS_ACTIVE {
        return Ok(market.ewma_mark_prob_e9);
    }
    let (new_ewma, new_ts) = compute_ewma_mark_prob(
        market.last_prob_e9,
        market.ewma_mark_prob_e9,
        market.last_mark_ts,
        market.expiry_ts,
        now_ts,
        market.ewma_half_life_secs,
        market.max_mark_vel_e9_per_sec,
    )?;
    market.ewma_mark_prob_e9 = new_ewma;
    market.last_mark_ts = new_ts;
    Ok(new_ewma)
}

/// Dual-Price Adverse-Selection Fill Probability:
/// - `is_buy_side = true` (Open Long / Close Short): `min(PROB_MAX, max(spot, ewma) + skew_spread)`
/// - `is_buy_side = false` (Open Short / Close Long): `max(PROB_MIN, min(spot, ewma) - skew_spread)`
/// Defeats BOTH single-slot flash-swap theft AND cross-slot lagging-EWMA arbitrage.
pub fn compute_dual_fill_prob(
    last_prob_e9: u64,
    ewma_mark_prob_e9: u64,
    l_active_e6: u64,
    is_buy_side: bool,
    increases_skew: bool,
    new_skew_e6: u64,
) -> Result<u64, ProgramError> {
    let skew_spread_e9 = if increases_skew {
        let denom = (l_active_e6.max(1)) as u128;
        let raw = (new_skew_e6 as u128)
            .checked_mul(SKEW_SPREAD_SCALE_E9)
            .ok_or(PulseError::MathOverflow)?
            / denom;
        raw.min(MAX_SKEW_SPREAD_E9 as u128) as u64
    } else {
        0
    };

    if is_buy_side {
        Ok(last_prob_e9
            .max(ewma_mark_prob_e9)
            .saturating_add(skew_spread_e9)
            .min(PROB_MAX_E9))
    } else {
        Ok(last_prob_e9
            .min(ewma_mark_prob_e9)
            .saturating_sub(skew_spread_e9)
            .max(PROB_MIN_E9))
    }
}

/// Compute linear probability perp equity (micro-USDC) at `mark_prob_e9`.
/// Returns `(equity_e6, raw_pnl_e6, funding_pnl_e6)`.
pub fn compute_perp_equity(
    pos: &PerpPosition,
    mark_prob_e9: u64,
    cum_funding_e9: i128,
) -> Result<(i128, i128, i128), ProgramError> {
    let size = pos.size_e6 as i128;
    let prob_diff = if pos.direction == DIR_LONG_YES {
        (mark_prob_e9 as i128) - (pos.entry_prob_e9 as i128)
    } else {
        (pos.entry_prob_e9 as i128) - (mark_prob_e9 as i128)
    };
    let raw_pnl = div_floor_i128(
        size.checked_mul(prob_diff)
            .ok_or(PulseError::MathOverflow)?,
        FP_SCALE,
    )?;

    let funding_delta = cum_funding_e9
        .checked_sub(pos.entry_cum_funding_e9)
        .ok_or(PulseError::MathUnderflow)?;
    let signed_funding_num = if pos.direction == DIR_LONG_YES {
        let neg_delta = funding_delta
            .checked_neg()
            .ok_or(PulseError::MathOverflow)?;
        size.checked_mul(neg_delta)
            .ok_or(PulseError::MathOverflow)?
    } else {
        size.checked_mul(funding_delta)
            .ok_or(PulseError::MathOverflow)?
    };
    let funding_pnl = div_floor_i128(signed_funding_num, FP_SCALE)?;

    let equity = (pos.collateral_e6 as i128)
        .checked_add(raw_pnl)
        .and_then(|v| v.checked_add(funding_pnl))
        .ok_or(PulseError::MathOverflow)?;

    Ok((equity, raw_pnl, funding_pnl))
}

/// Compute maintenance margin required (micro-USDC) for a perp position.
#[inline]
pub fn compute_maint_margin_e6(size_e6: u64, maint_margin_bps: u16) -> Result<i128, ProgramError> {
    let num = (size_e6 as u128)
        .checked_mul(maint_margin_bps as u128)
        .ok_or(PulseError::MathOverflow)?;
    Ok((num / 10_000) as i128)
}

/// True when protocol ADL mode is active (explicit bad debt present or insurance below threshold).
#[inline]
pub fn is_adl_active(cfg: &ProtocolConfig) -> bool {
    cfg.bad_debt_e6 > 0 || cfg.insurance_vault_usdc < cfg.adl_threshold_usdc
}

/// Auto-absorb stranded bad debt from `insurance_vault_usdc` whenever zero perp collateral remains locked.
#[inline]
pub fn absorb_bad_debt_if_flat(cfg: &mut ProtocolConfig) {
    if cfg.bad_debt_e6 > 0 && cfg.total_locked_perp_collateral_e6 == 0 {
        let absorb = cfg.bad_debt_e6.min(cfg.insurance_vault_usdc);
        cfg.insurance_vault_usdc -= absorb;
        cfg.bad_debt_e6 -= absorb;
    }
}

/// Update `market.long_oi_e6` / `market.short_oi_e6` AND maintain exact telescoping
/// `cfg.global_net_perp_oi_e6 == sum_{m: ACTIVE} |m.long_oi_e6 - m.short_oi_e6|` with 0 drift.
/// Resolved markets retire their skew once at resolution and never mutate `global_net_perp_oi_e6`.
pub fn apply_market_oi_delta(
    cfg: &mut ProtocolConfig,
    market: &mut Market,
    direction: u8,
    delta_e6: u64,
    is_add: bool,
) -> Result<(), ProgramError> {
    let old_skew = market.long_oi_e6.abs_diff(market.short_oi_e6);
    if is_add {
        if direction == DIR_LONG_YES {
            market.long_oi_e6 = market
                .long_oi_e6
                .checked_add(delta_e6)
                .ok_or(PulseError::MathOverflow)?;
        } else {
            market.short_oi_e6 = market
                .short_oi_e6
                .checked_add(delta_e6)
                .ok_or(PulseError::MathOverflow)?;
        }
    } else if direction == DIR_LONG_YES {
        market.long_oi_e6 = market
            .long_oi_e6
            .checked_sub(delta_e6)
            .ok_or(PulseError::MathUnderflow)?;
    } else {
        market.short_oi_e6 = market
            .short_oi_e6
            .checked_sub(delta_e6)
            .ok_or(PulseError::MathUnderflow)?;
    }
    if market.status == STATUS_ACTIVE {
        let new_skew = market.long_oi_e6.abs_diff(market.short_oi_e6);
        cfg.global_net_perp_oi_e6 = cfg
            .global_net_perp_oi_e6
            .checked_sub(old_skew)
            .and_then(|v| v.checked_add(new_skew))
            .ok_or(PulseError::MathOverflow)?;
    }
    Ok(())
}

/// Validate per-market OI cap (`<= 4 * L_active`), per-market net skew cap (`<= 2 * L_active`),
/// global net skew cap (`<= insurance_vault * max_skew_ins_bps / 10_000`), unconditional pause
/// gating, and strict non-polarity-flipping skew-reduction classification.
/// Returns `(increases_skew, reduces_skew, new_skew_e6)`.
pub fn validate_perp_open_risk_caps(
    cfg: &ProtocolConfig,
    market: &Market,
    direction: u8,
    add_size_e6: u64,
) -> Result<(bool, bool, u64), ProgramError> {
    if cfg.paused != 0 {
        return Err(PulseError::ProtocolPaused.into());
    }
    let old_skew = market.long_oi_e6.abs_diff(market.short_oi_e6);
    let (new_long, new_short) = if direction == DIR_LONG_YES {
        (
            market
                .long_oi_e6
                .checked_add(add_size_e6)
                .ok_or(PulseError::MathOverflow)?,
            market.short_oi_e6,
        )
    } else {
        (
            market.long_oi_e6,
            market
                .short_oi_e6
                .checked_add(add_size_e6)
                .ok_or(PulseError::MathOverflow)?,
        )
    };

    let total_oi = (new_long as u128)
        .checked_add(new_short as u128)
        .ok_or(PulseError::MathOverflow)?;
    let max_total_oi = (market.l_active_e6 as u128)
        .checked_mul(4)
        .ok_or(PulseError::MathOverflow)?;
    if total_oi > max_total_oi {
        return Err(PulseError::OiCapExceeded.into());
    }

    let old_signed = (market.long_oi_e6 as i128) - (market.short_oi_e6 as i128);
    let new_signed = (new_long as i128) - (new_short as i128);
    let flips_polarity =
        (old_signed > 0 && new_signed < 0) || (old_signed < 0 && new_signed > 0);
    let new_skew = new_long.abs_diff(new_short);
    let reduces_skew = !flips_polarity && new_skew < old_skew;
    let increases_skew = !reduces_skew;

    if increases_skew {
        if is_adl_active(cfg) {
            return Err(PulseError::AdlModeActive.into());
        }
        let max_market_skew = (market.l_active_e6 as u128)
            .checked_mul(2)
            .ok_or(PulseError::MathOverflow)?;
        if (new_skew as u128) > max_market_skew {
            return Err(PulseError::OiCapExceeded.into());
        }
        let new_global_net_oi = (cfg
            .global_net_perp_oi_e6
            .checked_sub(old_skew)
            .ok_or(PulseError::MathUnderflow)? as u128)
            .checked_add(new_skew as u128)
            .ok_or(PulseError::MathOverflow)?;
        let max_global_net_oi = (cfg.insurance_vault_usdc as u128)
            .checked_mul(cfg.max_skew_ins_bps as u128)
            .ok_or(PulseError::MathOverflow)?
            / 10_000;
        if new_global_net_oi > max_global_net_oi {
            return Err(PulseError::OiCapExceeded.into());
        }
    }

    Ok((increases_skew, reduces_skew, new_skew))
}

/// Closed-form liquidation execution plan computed strictly at `ewma_mark_prob_e9`
/// AFTER settling accrued funding into `pos.collateral_e6`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiquidationPlan {
    Partial {
        close_size_e6: u64,
        remaining_size_e6: u64,
        chunk_pnl_e6: i128,
        bounty_e6: u64,
        ins_penalty_e6: u64,
        new_collateral_e6: u64,
        post_equity_e6: i128,
    },
    Full {
        close_size_e6: u64,
        raw_pnl_e6: i128,
        bounty_e6: u64,
        to_insurance_e6: u64,
        bad_debt_e6: u64,
    },
}

/// Plan an active-market liquidation using closed-form scale-invariant partial close:
/// `dS = ceil((m_target * S - 10_000 * E + 20_000) / (m_target - p_r))`.
/// Requires `pos.entry_cum_funding_e9 == market.cum_funding_e9` (funding settled first).
/// Falls back cleanly to 100% full liquidation when equity breaches critical floor, residual
/// notional/collateral drops below `MIN_PERP_COLLATERAL_E6`, or post-partial margin check fails.
pub fn plan_active_liquidation(
    pos: &PerpPosition,
    ewma_mark_prob_e9: u64,
    cfg: &ProtocolConfig,
) -> Result<LiquidationPlan, ProgramError> {
    let prob_diff = if pos.direction == DIR_LONG_YES {
        (ewma_mark_prob_e9 as i128) - (pos.entry_prob_e9 as i128)
    } else {
        (pos.entry_prob_e9 as i128) - (ewma_mark_prob_e9 as i128)
    };
    let raw_pnl = div_floor_i128(
        (pos.size_e6 as i128)
            .checked_mul(prob_diff)
            .ok_or(PulseError::MathOverflow)?,
        FP_SCALE,
    )?;
    let equity = (pos.collateral_e6 as i128)
        .checked_add(raw_pnl)
        .ok_or(PulseError::MathOverflow)?;
    let maint_req = compute_maint_margin_e6(pos.size_e6, cfg.maintenance_margin_bps)?;
    if equity >= maint_req {
        return Err(PulseError::PositionHealthy.into());
    }

    let s = pos.size_e6 as u128;
    let p_r = (cfg.liquidation_bounty_bps as u128)
        .checked_add(cfg.liq_ins_penalty_bps as u128)
        .ok_or(PulseError::MathOverflow)?;
    let m_target = cfg.target_partial_margin_bps as u128;
    let crit_floor = ceil_div_u128(
        s.checked_mul(p_r).ok_or(PulseError::MathOverflow)?,
        10_000,
    )? as i128;

    let min_double = MIN_PERP_COLLATERAL_E6
        .checked_mul(2)
        .ok_or(PulseError::MathOverflow)?;

    if m_target > p_r && equity > crit_floor && pos.size_e6 > min_double {
        let e_u128 = equity as u128;
        let lhs = m_target
            .checked_mul(s)
            .ok_or(PulseError::MathOverflow)?;
        let rhs = 10_000u128
            .checked_mul(e_u128)
            .ok_or(PulseError::MathOverflow)?;
        if lhs > rhs {
            let num = (lhs - rhs)
                .checked_add(20_000)
                .ok_or(PulseError::MathOverflow)?;
            let denom = m_target - p_r;
            let ds_u128 = ceil_div_u128(num, denom)?;
            if ds_u128 > 0 && ds_u128 < s {
                let ds = ds_u128 as u64;
                let s_rem = pos.size_e6 - ds;
                if s_rem >= MIN_PERP_COLLATERAL_E6 {
                    let chunk_pnl = div_floor_i128(
                        (ds as i128)
                            .checked_mul(prob_diff)
                            .ok_or(PulseError::MathOverflow)?,
                        FP_SCALE,
                    )?;
                    let bounty = ((ds as u128)
                        .checked_mul(cfg.liquidation_bounty_bps as u128)
                        .ok_or(PulseError::MathOverflow)?
                        / 10_000) as u64;
                    let ins_pen = ((ds as u128)
                        .checked_mul(cfg.liq_ins_penalty_bps as u128)
                        .ok_or(PulseError::MathOverflow)?
                        / 10_000) as u64;

                    let maybe_c_rem = if chunk_pnl <= 0 {
                        let chunk_loss = u64::try_from(
                            chunk_pnl
                                .checked_neg()
                                .ok_or(PulseError::MathOverflow)?,
                        )
                        .map_err(|_| PulseError::MathOverflow)?;
                        let total_deduct = chunk_loss
                            .checked_add(bounty)
                            .and_then(|v| v.checked_add(ins_pen))
                            .ok_or(PulseError::MathOverflow)?;
                        pos.collateral_e6.checked_sub(total_deduct)
                    } else {
                        let gain = (chunk_pnl as u64).min(cfg.insurance_vault_usdc);
                        let c_plus = pos
                            .collateral_e6
                            .checked_add(gain)
                            .ok_or(PulseError::MathOverflow)?;
                        let pen_total = bounty
                            .checked_add(ins_pen)
                            .ok_or(PulseError::MathOverflow)?;
                        c_plus.checked_sub(pen_total)
                    };

                    if let Some(c_rem) = maybe_c_rem {
                        if c_rem >= MIN_PERP_COLLATERAL_E6 {
                            let rem_pnl = div_floor_i128(
                                (s_rem as i128)
                                    .checked_mul(prob_diff)
                                    .ok_or(PulseError::MathOverflow)?,
                                FP_SCALE,
                            )?;
                            let post_equity = (c_rem as i128)
                                .checked_add(rem_pnl)
                                .ok_or(PulseError::MathOverflow)?;
                            if post_equity >= 0 {
                                let post_lhs = (post_equity as u128)
                                    .checked_mul(10_000)
                                    .ok_or(PulseError::MathOverflow)?;
                                let post_rhs = (s_rem as u128)
                                    .checked_mul(m_target)
                                    .ok_or(PulseError::MathOverflow)?;
                                if post_lhs >= post_rhs {
                                    return Ok(LiquidationPlan::Partial {
                                        close_size_e6: ds,
                                        remaining_size_e6: s_rem,
                                        chunk_pnl_e6: chunk_pnl,
                                        bounty_e6: bounty,
                                        ins_penalty_e6: ins_pen,
                                        new_collateral_e6: c_rem,
                                        post_equity_e6: post_equity,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Fallback to 100% full liquidation.
    let nominal_bounty = ((pos.size_e6 as u128)
        .checked_mul(cfg.liquidation_bounty_bps as u128)
        .ok_or(PulseError::MathOverflow)?
        / 10_000) as u64;
    let bounty = if equity > 0 {
        nominal_bounty
            .min((equity as u64) / 2)
            .min(pos.collateral_e6)
    } else {
        (pos.collateral_e6 / 100).min(nominal_bounty)
    };
    let to_insurance = pos
        .collateral_e6
        .checked_sub(bounty)
        .ok_or(PulseError::MathUnderflow)?;
    let bad_debt = if raw_pnl < 0 {
        let loss = u64::try_from(
            raw_pnl
                .checked_neg()
                .ok_or(PulseError::MathOverflow)?,
        )
        .map_err(|_| PulseError::MathOverflow)?;
        loss.saturating_sub(to_insurance)
    } else {
        0
    };

    Ok(LiquidationPlan::Full {
        close_size_e6: pos.size_e6,
        raw_pnl_e6: raw_pnl,
        bounty_e6: bounty,
        to_insurance_e6: to_insurance,
        bad_debt_e6: bad_debt,
    })
}
