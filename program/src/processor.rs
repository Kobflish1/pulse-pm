#[allow(deprecated)]
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint::ProgramResult,
    msg,
    program::invoke_signed,
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction, system_program,
    sysvar::Sysvar,
};

use crate::{
    error::PulseError,
    events::{
        PerpEvent, ResolveEvent, SwapEvent, EVENT_KIND_PERP, EVENT_KIND_RESOLVE, EVENT_KIND_SWAP,
        EVENT_MAGIC, PERP_ACTION_ADL, PERP_ACTION_CLOSE, PERP_ACTION_FULL_LIQ, PERP_ACTION_OPEN,
        PERP_ACTION_PARTIAL_LIQ, PERP_ACTION_RESOLVED_SWEEP,
    },
    instruction::PulseInstruction,
    pm_amm_math::{
        ceil_div_u64, compute_dynamic_l_target, compute_dynamic_swap_fee_bps, eval_f_and_cdf_q40,
        inv_cdf_e9, quote_buy_no_warm, quote_buy_yes_warm, quote_sell_no, quote_sell_yes,
        reserves_from_z_l, FP_SCALE, ONE_Q40, PROB_MAX_E9, PROB_MIN_E9, Q40_SHIFT,
        Z_SOLVER_BOUND_Q40,
    },
    pyth_oracle::{
        derive_pyth_push_shard0_pda, load_verified_pyth_settlement, parse_price_update_v2_bytes,
        PYTH_RECEIVER_PROGRAM_ID,
    },
    risk_engine::{
        absorb_bad_debt_if_flat, apply_market_oi_delta, compute_dual_fill_prob,
        compute_maint_margin_e6, compute_perp_equity, div_floor_i128, is_adl_active,
        plan_active_liquidation, sync_ewma_mark_prob, validate_perp_open_risk_caps,
        LiquidationPlan,
    },
    state::{
        Market, PerpPosition, ProtocolConfig, SpotPosition, UserAccount,
        DEFAULT_ADL_THRESHOLD_USDC, DEFAULT_LIQ_INS_PENALTY_BPS, DEFAULT_MAX_SKEW_INS_BPS,
        DEFAULT_TARGET_PARTIAL_MARGIN_BPS, DIR_LONG_YES, DIR_SHORT_YES, EMERGENCY_GRACE_SECS,
        INITIAL_INSURANCE_RESERVE_E6, MIN_ACTIVE_L_E6, MIN_INITIAL_L0_E6, MIN_PERP_COLLATERAL_E6,
        OUTCOME_NO, OUTCOME_YES, SEED_CONFIG, SEED_MARKET, SEED_PERP, SEED_SPOT, SEED_USER,
        STATUS_ACTIVE, STATUS_RESOLVED_NO, STATUS_RESOLVED_YES, TAG_CONFIG, TAG_MARKET, TAG_PERP,
        TAG_SPOT, TAG_USER,
    },
};

#[cfg(feature = "devnet-faucet")]
use crate::state::MAX_FAUCET_PER_CALL_E6;

/// Max funding rate: +-50 bps / hour = +-5_000_000 at 1e9 scale per 3600 seconds.
pub const MAX_FUNDING_RATE_E9_PER_HOUR: i128 = 5_000_000;
/// Minimum freshness interval for permissionless non-authority oracle telemetry updates (seconds).
pub const ORACLE_KEEPER_COOLDOWN_SECS: i64 = 5;
/// Minimum allowed EWMA half-life (10 seconds).
pub const MIN_EWMA_HALF_LIFE_SECS: u32 = 10;
/// Maximum allowed EWMA half-life (24 hours).
pub const MAX_EWMA_HALF_LIFE_SECS: u32 = 86_400;
/// Maximum allowed EWMA velocity clamp (10%/sec = 100_000_000 e9/s).
pub const MAX_MARK_VEL_E9_PER_SEC: u32 = 100_000_000;
/// Maximum allowed market duration from open to expiry (365 days).
pub const MAX_MARKET_DURATION_SECS: i64 = 365 * 86_400;

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    let instruction = PulseInstruction::unpack(instruction_data)?;
    match instruction {
        PulseInstruction::InitConfig {
            swap_fee_bps,
            perp_fee_bps,
            max_leverage_x,
            maintenance_margin_bps,
            liquidation_bounty_bps,
            adl_threshold_usdc,
        } => process_init_config(
            program_id,
            accounts,
            swap_fee_bps,
            perp_fee_bps,
            max_leverage_x,
            maintenance_margin_bps,
            liquidation_bounty_bps,
            adl_threshold_usdc,
        ),
        PulseInstruction::InitAndFaucet { amount_e6 } => {
            process_init_and_faucet(program_id, accounts, amount_e6)
        }
        PulseInstruction::CreateMarket {
            market_id,
            symbol,
            question,
            asset_code,
            strike_price_e6,
            expiry_ts,
            min_tau_secs,
            initial_l0_e6,
            initial_prob_e9,
            pyth_feed_id,
            ewma_half_life_secs,
            max_mark_vel_e9_per_sec,
            settlement_bounty_e6,
        } => process_create_market(
            program_id,
            accounts,
            market_id,
            symbol,
            question,
            asset_code,
            strike_price_e6,
            expiry_ts,
            min_tau_secs,
            initial_l0_e6,
            initial_prob_e9,
            pyth_feed_id,
            ewma_half_life_secs,
            max_mark_vel_e9_per_sec,
            settlement_bounty_e6,
        ),
        PulseInstruction::SwapSpot {
            is_buy,
            outcome,
            amount_in_e6,
            min_amount_out_e6,
        } => process_swap_spot(
            program_id,
            accounts,
            is_buy,
            outcome,
            amount_in_e6,
            min_amount_out_e6,
        ),
        PulseInstruction::AddLiquidity {
            usdc_amount_e6,
            min_lp_shares,
        } => process_add_liquidity(program_id, accounts, usdc_amount_e6, min_lp_shares),
        PulseInstruction::RemoveLiquidity {
            lp_shares_burn,
            min_usdc_out_e6,
        } => process_remove_liquidity(program_id, accounts, lp_shares_burn, min_usdc_out_e6),
        PulseInstruction::OpenOrModifyPerp {
            direction,
            collateral_e6,
            leverage_bps,
            limit_prob_e9,
        } => process_open_or_modify_perp(
            program_id,
            accounts,
            direction,
            collateral_e6,
            leverage_bps,
            limit_prob_e9,
        ),
        PulseInstruction::ClosePerp { min_payout_e6 } => {
            process_close_perp(program_id, accounts, min_payout_e6)
        }
        PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6,
            oracle_fair_prob_e9,
        } => process_crank_funding_and_oracle(
            program_id,
            accounts,
            oracle_spot_e6,
            oracle_fair_prob_e9,
        ),
        PulseInstruction::LiquidatePerp => process_liquidate_perp(program_id, accounts),
        PulseInstruction::ResolveMarket {
            outcome,
            settled_spot_e6,
        } => process_resolve_market(program_id, accounts, outcome, settled_spot_e6),
        PulseInstruction::ClaimSettled => process_claim_settled(program_id, accounts),
        PulseInstruction::MintMergeCompleteSet { is_mint, amount_e6 } => {
            process_mint_merge_complete_set(program_id, accounts, is_mint, amount_e6)
        }
        PulseInstruction::HarvestShelteredUsdc => {
            process_harvest_sheltered_usdc(program_id, accounts)
        }
        PulseInstruction::ResolveMarketPyth => process_resolve_market_pyth(program_id, accounts),
        PulseInstruction::AdlDeleveragePerp => process_adl_deleverage_perp(program_id, accounts),
        PulseInstruction::SetProtocolPaused { paused } => {
            process_set_protocol_paused(program_id, accounts, paused)
        }
    }
}

#[inline]
fn require_signer(account: &AccountInfo) -> ProgramResult {
    if !account.is_signer {
        return Err(PulseError::MissingRequiredSigner.into());
    }
    Ok(())
}

#[inline]
fn require_writable(account: &AccountInfo) -> ProgramResult {
    if !account.is_writable {
        return Err(PulseError::AccountNotWritable.into());
    }
    Ok(())
}

#[inline]
fn require_system_program(account: &AccountInfo) -> ProgramResult {
    if !system_program::check_id(account.key) {
        return Err(PulseError::InvalidSystemProgram.into());
    }
    Ok(())
}

/// Create and assign a PDA account safely (handles zero-lamport and pre-funded dust cases).
fn create_pda_account<'a>(
    payer: &AccountInfo<'a>,
    pda: &AccountInfo<'a>,
    system_prog: &AccountInfo<'a>,
    program_id: &Pubkey,
    space: usize,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_system_program(system_prog)?;
    if pda.data_len() != 0 {
        return Err(PulseError::AccountAlreadyInitialized.into());
    }
    let rent = Rent::get()?;
    let required_lamports = rent.minimum_balance(space);
    let current_lamports = pda.lamports();

    if current_lamports == 0 {
        invoke_signed(
            &system_instruction::create_account(
                payer.key,
                pda.key,
                required_lamports,
                space as u64,
                program_id,
            ),
            &[payer.clone(), pda.clone(), system_prog.clone()],
            &[signer_seeds],
        )
    } else {
        if pda.owner != &system_program::ID {
            return Err(PulseError::InvalidAccountOwner.into());
        }
        if current_lamports < required_lamports {
            let diff = required_lamports
                .checked_sub(current_lamports)
                .ok_or(PulseError::MathUnderflow)?;
            invoke_signed(
                &system_instruction::transfer(payer.key, pda.key, diff),
                &[payer.clone(), pda.clone(), system_prog.clone()],
                &[],
            )?;
        }
        invoke_signed(
            &system_instruction::allocate(pda.key, space as u64),
            &[pda.clone(), system_prog.clone()],
            &[signer_seeds],
        )?;
        invoke_signed(
            &system_instruction::assign(pda.key, program_id),
            &[pda.clone(), system_prog.clone()],
            &[signer_seeds],
        )
    }
}

/// Credit newly generated LVR-sheltered USDC or LP swap fees into `market.sheltered_usdc_e6`
/// and advance the Q40 MasterChef accumulator `market.acc_sheltered_per_lp_q40`.
pub fn credit_sheltered_usdc(market: &mut Market, delta_sh_e6: u64) -> ProgramResult {
    if delta_sh_e6 == 0 {
        return Ok(());
    }
    market.sheltered_usdc_e6 = market
        .sheltered_usdc_e6
        .checked_add(delta_sh_e6)
        .ok_or(PulseError::MathOverflow)?;
    if market.total_lp_shares > 0 {
        let delta_acc = ((delta_sh_e6 as u128)
            .checked_shl(Q40_SHIFT)
            .ok_or(PulseError::MathOverflow)?)
            / (market.total_lp_shares as u128);
        market.acc_sheltered_per_lp_q40 = market
            .acc_sheltered_per_lp_q40
            .checked_add(delta_acc)
            .ok_or(PulseError::MathOverflow)?;
    }
    Ok(())
}

/// Compute pending unharvested MasterChef sheltered USDC for `spot`.
pub fn compute_pending_sheltered_e6(
    market: &Market,
    spot: &SpotPosition,
) -> Result<u64, ProgramError> {
    if spot.lp_shares == 0 {
        return Ok(0);
    }
    let accrued_u128 = ((spot.lp_shares as u128)
        .checked_mul(market.acc_sheltered_per_lp_q40)
        .ok_or(PulseError::MathOverflow)?)
        >> Q40_SHIFT;
    let accrued = u64::try_from(accrued_u128).map_err(|_| PulseError::MathOverflow)?;
    Ok(accrued
        .saturating_sub(spot.sheltered_debt_e6)
        .min(market.sheltered_usdc_e6))
}

/// Harvest pending MasterChef sheltered USDC into `user_acct` and update `spot.sheltered_debt_e6`.
/// Preserves exact `vault_usdc_e6 == sheltered_usdc_e6 + total_yes == sheltered_usdc_e6 + total_no`.
fn harvest_pending_sheltered(
    market: &mut Market,
    spot: &mut SpotPosition,
    user_acct: &mut UserAccount,
) -> Result<u64, ProgramError> {
    if spot.lp_shares == 0 {
        return Ok(0);
    }
    let accrued_u128 = ((spot.lp_shares as u128)
        .checked_mul(market.acc_sheltered_per_lp_q40)
        .ok_or(PulseError::MathOverflow)?)
        >> Q40_SHIFT;
    let accrued = u64::try_from(accrued_u128).map_err(|_| PulseError::MathOverflow)?;
    let pending = accrued
        .saturating_sub(spot.sheltered_debt_e6)
        .min(market.sheltered_usdc_e6);
    if pending > 0 {
        if market.vault_usdc_e6 < pending {
            return Err(PulseError::InsufficientLiquidity.into());
        }
        market.sheltered_usdc_e6 -= pending;
        market.vault_usdc_e6 -= pending;
        user_acct.usdc_balance = user_acct
            .usdc_balance
            .checked_add(pending)
            .ok_or(PulseError::MathOverflow)?;
        spot.sheltered_debt_e6 = spot
            .sheltered_debt_e6
            .checked_add(pending)
            .ok_or(PulseError::MathOverflow)?;
    }
    Ok(pending)
}

/// Set conservative ceiling MasterChef debt after changing `spot.lp_shares`,
/// guaranteeing zero pre-deposit harvest and zero double-harvest.
fn reset_sheltered_debt_ceil(market: &Market, spot: &mut SpotPosition) -> ProgramResult {
    if spot.lp_shares == 0 {
        spot.sheltered_debt_e6 = 0;
        return Ok(());
    }
    let prod = (spot.lp_shares as u128)
        .checked_mul(market.acc_sheltered_per_lp_q40)
        .ok_or(PulseError::MathOverflow)?;
    spot.sheltered_debt_e6 = ceil_div_u64(prod, ONE_Q40)?;
    Ok(())
}

/// Dynamically decay `L(t) = L_0 * sqrt(tau / T_total)` at constant `z` (zero price impact),
/// strictly clamped at `eff_ts = now_ts.min(market.expiry_ts)`.
/// Enforces 25 bps relative decay hysteresis before expiry and ceiling-safe reserve scaling
/// so `F(x_new, y_new; L_new) <= 0` strictly on every decay step.
/// Shelters matched complete sets into `sheltered_usdc_e6` via Q40 MasterChef accumulator.
pub fn sync_dynamic_liquidity(market: &mut Market, now_ts: i64) -> ProgramResult {
    if market.status != STATUS_ACTIVE || market.l_active_e6 == 0 {
        return Ok(());
    }
    let eff_ts = now_ts.min(market.expiry_ts);
    let l_target = compute_dynamic_l_target(
        market.l0_e6,
        market.open_ts,
        market.expiry_ts,
        market.min_tau_secs,
        eff_ts,
    )?;

    if l_target >= market.l_active_e6 {
        return Ok(());
    }

    let l_old = market.l_active_e6 as u128;
    let l_new = l_target as u128;
    let decay_bps = ((l_old - l_new)
        .checked_mul(10_000)
        .ok_or(PulseError::MathOverflow)?)
        / l_old;
    if decay_bps < 25 && eff_ts < market.expiry_ts {
        return Ok(());
    }

    let x_new = ceil_div_u64(
        (market.x_yes_e6 as u128)
            .checked_mul(l_new)
            .ok_or(PulseError::MathOverflow)?,
        l_old,
    )?
    .min(market.x_yes_e6);
    let y_new = ceil_div_u64(
        (market.y_no_e6 as u128)
            .checked_mul(l_new)
            .ok_or(PulseError::MathOverflow)?,
        l_old,
    )?
    .min(market.y_no_e6);

    let dx = market
        .x_yes_e6
        .checked_sub(x_new)
        .ok_or(PulseError::MathUnderflow)?;
    let dy = market
        .y_no_e6
        .checked_sub(y_new)
        .ok_or(PulseError::MathUnderflow)?;

    let matched = dx.min(dy);
    let rem_yes = dx - matched;
    let rem_no = dy - matched;

    market.x_yes_e6 = x_new;
    market.y_no_e6 = y_new;
    market.l_active_e6 = l_target;
    market.sheltered_yes_e6 = market
        .sheltered_yes_e6
        .checked_add(rem_yes)
        .ok_or(PulseError::MathOverflow)?;
    market.sheltered_no_e6 = market
        .sheltered_no_e6
        .checked_add(rem_no)
        .ok_or(PulseError::MathOverflow)?;

    // Merge any overlapping sheltered YES + NO shares immediately into sheltered USDC.
    let mergeable = market.sheltered_yes_e6.min(market.sheltered_no_e6);
    if mergeable > 0 {
        market.sheltered_yes_e6 -= mergeable;
        market.sheltered_no_e6 -= mergeable;
    }

    let total_sheltered_added = matched
        .checked_add(mergeable)
        .ok_or(PulseError::MathOverflow)?;
    credit_sheltered_usdc(market, total_sheltered_added)?;

    Ok(())
}

/// Accrue OI-skew funding into `market.cum_funding_e9` (capped at +-50 bps/hour),
/// strictly clamped at `eff_ts = now_ts.min(market.expiry_ts)`.
/// Fuses scaling into a single `i128` division and ALWAYS advances `market.last_funding_ts`.
pub fn accrue_funding(market: &mut Market, now_ts: i64) -> ProgramResult {
    let eff_ts = now_ts.min(market.expiry_ts);
    if eff_ts <= market.last_funding_ts {
        return Ok(());
    }
    let dt = eff_ts
        .checked_sub(market.last_funding_ts)
        .ok_or(PulseError::MathUnderflow)? as i128;
    market.last_funding_ts = eff_ts;

    if market.status != STATUS_ACTIVE {
        return Ok(());
    }
    let oi_diff = (market.long_oi_e6 as i128) - (market.short_oi_e6 as i128);
    if oi_diff == 0 {
        return Ok(());
    }

    let denom = (market.l_active_e6.max(1)) as i128;
    let raw_skew = oi_diff
        .checked_mul(FP_SCALE)
        .ok_or(PulseError::MathOverflow)?
        / denom;
    let skew_e9 = raw_skew.clamp(-FP_SCALE, FP_SCALE);

    let funding_denom = FP_SCALE
        .checked_mul(3600)
        .ok_or(PulseError::MathOverflow)?;
    let delta_funding_e9 = skew_e9
        .checked_mul(MAX_FUNDING_RATE_E9_PER_HOUR)
        .and_then(|v| v.checked_mul(dt))
        .ok_or(PulseError::MathOverflow)?
        / funding_denom;

    market.cum_funding_e9 = market
        .cum_funding_e9
        .checked_add(delta_funding_e9)
        .ok_or(PulseError::MathOverflow)?;
    Ok(())
}

/// Helper: settle accrued funding on an open perp position directly into `pos.collateral_e6`,
/// updating `cfg.insurance_vault_usdc` and `cfg.total_locked_perp_collateral_e6` with 0 drift.
/// Never forgives unpaid funding debt or inflates `cfg.bad_debt_e6`.
fn settle_funding_into_collateral(
    pos: &mut PerpPosition,
    market: &Market,
    cfg: &mut ProtocolConfig,
) -> Result<i128, ProgramError> {
    let (_, _, funding_pnl) = compute_perp_equity(pos, pos.entry_prob_e9, market.cum_funding_e9)?;
    if funding_pnl > 0 {
        let gain = (funding_pnl as u64).min(cfg.insurance_vault_usdc);
        cfg.insurance_vault_usdc -= gain;
        pos.collateral_e6 = pos
            .collateral_e6
            .checked_add(gain)
            .ok_or(PulseError::MathOverflow)?;
        cfg.total_locked_perp_collateral_e6 = cfg
            .total_locked_perp_collateral_e6
            .checked_add(gain)
            .ok_or(PulseError::MathOverflow)?;
        pos.realized_pnl_e6 = pos.realized_pnl_e6.saturating_add(gain as i64);
    } else if funding_pnl < 0 {
        let neg_pnl = funding_pnl
            .checked_neg()
            .ok_or(PulseError::MathOverflow)?;
        let loss = u64::try_from(neg_pnl).map_err(|_| PulseError::MathOverflow)?;
        if loss > pos.collateral_e6 {
            return Err(PulseError::InsufficientBalance.into());
        }
        pos.collateral_e6 -= loss;
        cfg.total_locked_perp_collateral_e6 = cfg
            .total_locked_perp_collateral_e6
            .checked_sub(loss)
            .ok_or(PulseError::MathUnderflow)?;
        cfg.insurance_vault_usdc = cfg
            .insurance_vault_usdc
            .checked_add(loss)
            .ok_or(PulseError::MathOverflow)?;
        pos.realized_pnl_e6 = pos.realized_pnl_e6.saturating_sub(loss as i64);
    }
    pos.entry_cum_funding_e9 = market.cum_funding_e9;
    Ok(funding_pnl)
}

/// Helper: load or initialize `UserAccount` PDA for `payer`.
fn load_or_create_user<'a>(
    program_id: &Pubkey,
    payer: &AccountInfo<'a>,
    user_pda: &AccountInfo<'a>,
    system_prog: &AccountInfo<'a>,
) -> Result<UserAccount, ProgramError> {
    if user_pda.data_len() == 0 {
        let (expected_user, bump) = UserAccount::pda(program_id, payer.key);
        if user_pda.key != &expected_user {
            return Err(PulseError::InvalidPda.into());
        }
        create_pda_account(
            payer,
            user_pda,
            system_prog,
            program_id,
            UserAccount::LEN,
            &[SEED_USER, payer.key.as_ref(), &[bump]],
        )?;
        Ok(UserAccount {
            tag: TAG_USER,
            owner: payer.key.to_bytes(),
            usdc_balance: 0,
            total_faucet_claimed: 0,
            total_trades: 0,
            total_liquidations: 0,
            total_adl_events: 0,
            bump,
        })
    } else {
        let loaded = UserAccount::load(user_pda, program_id)?;
        if loaded.owner != payer.key.to_bytes() {
            return Err(PulseError::AccountMismatch.into());
        }
        Ok(loaded)
    }
}

/// Helper: load or initialize `SpotPosition` PDA for `(market, payer)`.
fn load_or_create_spot<'a>(
    program_id: &Pubkey,
    payer: &AccountInfo<'a>,
    market_pda: &AccountInfo<'a>,
    spot_pda: &AccountInfo<'a>,
    system_prog: &AccountInfo<'a>,
) -> Result<SpotPosition, ProgramError> {
    if spot_pda.data_len() == 0 {
        let (expected_spot, bump) = SpotPosition::pda(program_id, market_pda.key, payer.key);
        if spot_pda.key != &expected_spot {
            return Err(PulseError::InvalidPda.into());
        }
        let seeds: &[&[u8]] = &[
            SEED_SPOT,
            market_pda.key.as_ref(),
            payer.key.as_ref(),
            &[bump],
        ];
        create_pda_account(
            payer,
            spot_pda,
            system_prog,
            program_id,
            SpotPosition::LEN,
            seeds,
        )?;
        Ok(SpotPosition {
            tag: TAG_SPOT,
            market: market_pda.key.to_bytes(),
            owner: payer.key.to_bytes(),
            yes_shares_e6: 0,
            no_shares_e6: 0,
            lp_shares: 0,
            sheltered_debt_e6: 0,
            bump,
        })
    } else {
        let spot = SpotPosition::load(spot_pda, program_id)?;
        if spot.market != market_pda.key.to_bytes() || spot.owner != payer.key.to_bytes() {
            return Err(PulseError::AccountMismatch.into());
        }
        Ok(spot)
    }
}

/// Tag 0: InitConfig
#[allow(clippy::too_many_arguments)]
fn process_init_config(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    swap_fee_bps: u16,
    perp_fee_bps: u16,
    max_leverage_x: u8,
    maintenance_margin_bps: u16,
    liquidation_bounty_bps: u16,
    adl_threshold_usdc: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let admin = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;
    let system_prog = next_account_info(acc_iter)?;

    require_signer(admin)?;
    require_writable(config_pda)?;

    if swap_fee_bps > 500 || perp_fee_bps > 500 {
        return Err(PulseError::InvalidParameter.into());
    }
    if max_leverage_x == 0 || max_leverage_x > 10 {
        return Err(PulseError::InvalidParameter.into());
    }
    let init_margin_bps = 10_000u16 / (max_leverage_x as u16);
    let liq_ins_penalty_bps = DEFAULT_LIQ_INS_PENALTY_BPS;
    let target_partial_margin_bps = DEFAULT_TARGET_PARTIAL_MARGIN_BPS.min(init_margin_bps);

    if maintenance_margin_bps < 200 || maintenance_margin_bps >= target_partial_margin_bps {
        return Err(PulseError::InvalidParameter.into());
    }
    let total_pen_bps = liquidation_bounty_bps
        .checked_add(liq_ins_penalty_bps)
        .ok_or(PulseError::MathOverflow)?;
    if total_pen_bps >= maintenance_margin_bps {
        return Err(PulseError::InvalidParameter.into());
    }

    let resolved_adl_threshold = if adl_threshold_usdc == 0 {
        DEFAULT_ADL_THRESHOLD_USDC
    } else {
        adl_threshold_usdc
    };
    if resolved_adl_threshold > INITIAL_INSURANCE_RESERVE_E6 {
        return Err(PulseError::InvalidParameter.into());
    }

    let (expected_config, bump) = ProtocolConfig::pda(program_id);
    if config_pda.key != &expected_config {
        return Err(PulseError::InvalidPda.into());
    }

    create_pda_account(
        admin,
        config_pda,
        system_prog,
        program_id,
        ProtocolConfig::LEN,
        &[SEED_CONFIG, &[bump]],
    )?;

    let cfg = ProtocolConfig {
        tag: TAG_CONFIG,
        admin: admin.key.to_bytes(),
        market_count: 0,
        insurance_vault_usdc: INITIAL_INSURANCE_RESERVE_E6,
        total_locked_perp_collateral_e6: 0,
        bad_debt_e6: 0,
        adl_threshold_usdc: resolved_adl_threshold,
        global_net_perp_oi_e6: 0,
        swap_fee_bps,
        perp_fee_bps,
        max_leverage_x,
        maintenance_margin_bps,
        liquidation_bounty_bps,
        liq_ins_penalty_bps,
        target_partial_margin_bps,
        max_skew_ins_bps: DEFAULT_MAX_SKEW_INS_BPS,
        paused: 0,
        bump,
    };
    cfg.save(config_pda)?;
    msg!("PulsePM v2: InitConfig complete");
    Ok(())
}

/// Tag 1: InitAndFaucet (enabled under `devnet-faucet` feature)
#[cfg(feature = "devnet-faucet")]
fn process_init_and_faucet(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    amount_e6: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let user = next_account_info(acc_iter)?;
    let user_pda = next_account_info(acc_iter)?;
    let system_prog = next_account_info(acc_iter)?;

    require_signer(user)?;
    require_writable(user_pda)?;

    if amount_e6 == 0 {
        return Err(PulseError::ZeroAmount.into());
    }
    if amount_e6 > MAX_FAUCET_PER_CALL_E6 {
        return Err(PulseError::FaucetLimitExceeded.into());
    }

    let mut acct = load_or_create_user(program_id, user, user_pda, system_prog)?;
    acct.usdc_balance = acct
        .usdc_balance
        .checked_add(amount_e6)
        .ok_or(PulseError::MathOverflow)?;
    acct.total_faucet_claimed = acct
        .total_faucet_claimed
        .checked_add(amount_e6)
        .ok_or(PulseError::MathOverflow)?;
    acct.save(user_pda)?;
    Ok(())
}

/// Tag 1: InitAndFaucet (disabled when `devnet-faucet` feature is off)
#[cfg(not(feature = "devnet-faucet"))]
fn process_init_and_faucet(
    _program_id: &Pubkey,
    _accounts: &[AccountInfo],
    _amount_e6: u64,
) -> ProgramResult {
    Err(PulseError::Unauthorized.into())
}

/// Tag 2: CreateMarket
#[allow(clippy::too_many_arguments)]
fn process_create_market(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_id: u64,
    symbol: [u8; 16],
    question: [u8; 96],
    asset_code: u8,
    strike_price_e6: u64,
    expiry_ts: i64,
    min_tau_secs: i64,
    initial_l0_e6: u64,
    initial_prob_e9: u64,
    pyth_feed_id: [u8; 32],
    ewma_half_life_secs: u32,
    max_mark_vel_e9_per_sec: u32,
    settlement_bounty_e6: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let authority = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;
    let user_pda = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;
    let spot_pda = next_account_info(acc_iter)?;
    let system_prog = next_account_info(acc_iter)?;

    require_signer(authority)?;
    require_writable(config_pda)?;
    require_writable(user_pda)?;
    require_writable(market_pda)?;
    require_writable(spot_pda)?;

    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;
    if cfg.paused != 0 {
        return Err(PulseError::ProtocolPaused.into());
    }
    if authority.key.to_bytes() != cfg.admin {
        return Err(PulseError::Unauthorized.into());
    }

    let mut user_acct = UserAccount::load(user_pda, program_id)?;
    if user_acct.owner != authority.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }

    if market_id != cfg.market_count {
        return Err(PulseError::InvalidMarketId.into());
    }
    if asset_code > 3 {
        return Err(PulseError::InvalidParameter.into());
    }
    if pyth_feed_id != [0u8; 32] && strike_price_e6 == 0 {
        return Err(PulseError::InvalidParameter.into());
    }
    if initial_l0_e6 < MIN_INITIAL_L0_E6 {
        return Err(PulseError::InvalidParameter.into());
    }
    if !(PROB_MIN_E9..=PROB_MAX_E9).contains(&initial_prob_e9) {
        return Err(PulseError::ProbabilityOutOfBounds.into());
    }
    if !(MIN_EWMA_HALF_LIFE_SECS..=MAX_EWMA_HALF_LIFE_SECS).contains(&ewma_half_life_secs) {
        return Err(PulseError::InvalidParameter.into());
    }
    if max_mark_vel_e9_per_sec == 0 || max_mark_vel_e9_per_sec > MAX_MARK_VEL_E9_PER_SEC {
        return Err(PulseError::InvalidParameter.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    if expiry_ts <= now_ts {
        return Err(PulseError::InvalidParameter.into());
    }
    let duration = expiry_ts
        .checked_sub(now_ts)
        .ok_or(PulseError::MathUnderflow)?;
    if duration > MAX_MARKET_DURATION_SECS || min_tau_secs < 60 || min_tau_secs > duration {
        return Err(PulseError::InvalidParameter.into());
    }

    let (expected_market, market_bump) = Market::pda(program_id, market_id);
    if market_pda.key != &expected_market {
        return Err(PulseError::InvalidPda.into());
    }
    let (expected_spot, spot_bump) = SpotPosition::pda(program_id, market_pda.key, authority.key);
    if spot_pda.key != &expected_spot {
        return Err(PulseError::InvalidPda.into());
    }

    // Exact pm-AMM reserves (x0, y0) at (z0, L0).
    // Charge worst-case 1:1 complete-set backing deposit = max(x0, y0) PLUS creator-escrowed settlement bounty.
    // Spot vault stays strictly isolated: vault_usdc_e6 == deposit (excluding settlement_bounty_e6).
    let z0 = inv_cdf_e9(initial_prob_e9)?;
    let (x0, y0) = reserves_from_z_l(z0, initial_l0_e6)?;
    let deposit = x0.max(y0);
    if deposit == 0 {
        return Err(PulseError::InvalidParameter.into());
    }
    let total_creator_debit = deposit
        .checked_add(settlement_bounty_e6)
        .ok_or(PulseError::MathOverflow)?;
    if user_acct.usdc_balance < total_creator_debit {
        return Err(PulseError::InsufficientBalance.into());
    }
    user_acct.usdc_balance -= total_creator_debit;

    let id_bytes = market_id.to_le_bytes();
    create_pda_account(
        authority,
        market_pda,
        system_prog,
        program_id,
        Market::LEN,
        &[SEED_MARKET, &id_bytes, &[market_bump]],
    )?;
    create_pda_account(
        authority,
        spot_pda,
        system_prog,
        program_id,
        SpotPosition::LEN,
        &[
            SEED_SPOT,
            market_pda.key.as_ref(),
            authority.key.as_ref(),
            &[spot_bump],
        ],
    )?;

    let market = Market {
        tag: TAG_MARKET,
        market_id,
        authority: authority.key.to_bytes(),
        symbol,
        question,
        asset_code,
        strike_price_e6,
        open_ts: now_ts,
        expiry_ts,
        min_tau_secs,
        l0_e6: initial_l0_e6,
        l_active_e6: initial_l0_e6,
        x_yes_e6: x0,
        y_no_e6: y0,
        sheltered_usdc_e6: 0,
        sheltered_yes_e6: deposit - x0,
        sheltered_no_e6: deposit - y0,
        total_lp_shares: deposit,
        vault_usdc_e6: deposit,
        cumulative_volume_e6: 0,
        cumulative_fees_e6: 0,
        last_prob_e9: initial_prob_e9,
        long_oi_e6: 0,
        short_oi_e6: 0,
        cum_funding_e9: 0,
        last_funding_ts: now_ts,
        oracle_spot_e6: strike_price_e6,
        oracle_fair_prob_e9: initial_prob_e9,
        oracle_updated_ts: now_ts,
        pyth_feed_id,
        ewma_mark_prob_e9: initial_prob_e9,
        last_mark_ts: now_ts,
        ewma_half_life_secs,
        max_mark_vel_e9_per_sec,
        acc_sheltered_per_lp_q40: 0,
        total_swaps: 0,
        total_perp_trades: 0,
        last_trade_ts: now_ts,
        settled_pyth_conf_e6: 0,
        settled_pyth_slot: 0,
        unresolved_losing_oi_e6: 0,
        settlement_bounty_e6,
        status: STATUS_ACTIVE,
        bump: market_bump,
    };

    let spot = SpotPosition {
        tag: TAG_SPOT,
        market: market_pda.key.to_bytes(),
        owner: authority.key.to_bytes(),
        yes_shares_e6: 0,
        no_shares_e6: 0,
        lp_shares: deposit,
        sheltered_debt_e6: 0,
        bump: spot_bump,
    };

    cfg.market_count = cfg
        .market_count
        .checked_add(1)
        .ok_or(PulseError::MathOverflow)?;

    cfg.save(config_pda)?;
    user_acct.save(user_pda)?;
    market.save(market_pda)?;
    spot.save(spot_pda)?;
    msg!("PulsePM v2: CreateMarket id={}", market_id);
    Ok(())
}

/// Tag 3: SwapSpot
fn process_swap_spot(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    is_buy: u8,
    outcome: u8,
    amount_in_e6: u64,
    min_amount_out_e6: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let user = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;
    let user_pda = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;
    let spot_pda = next_account_info(acc_iter)?;
    let system_prog = next_account_info(acc_iter)?;

    require_signer(user)?;
    require_writable(config_pda)?;
    require_writable(user_pda)?;
    require_writable(market_pda)?;
    require_writable(spot_pda)?;

    if is_buy > 1 || (outcome != OUTCOME_YES && outcome != OUTCOME_NO) {
        return Err(PulseError::InvalidParameter.into());
    }
    if amount_in_e6 == 0 {
        return Err(PulseError::ZeroAmount.into());
    }

    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;
    if cfg.paused != 0 {
        return Err(PulseError::ProtocolPaused.into());
    }

    let mut user_acct = UserAccount::load(user_pda, program_id)?;
    if user_acct.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    if now_ts >= market.expiry_ts {
        return Err(PulseError::MarketExpired.into());
    }

    // Strictly PRE-MUTATION sync: L(t) decay -> EWMA mark using previous last_prob_e9 -> funding.
    sync_dynamic_liquidity(&mut market, now_ts)?;
    let ewma_mark = sync_ewma_mark_prob(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

    let mut spot = if is_buy == 1 {
        load_or_create_spot(program_id, user, market_pda, spot_pda, system_prog)?
    } else {
        let s = SpotPosition::load(spot_pda, program_id)?;
        if s.market != market_pda.key.to_bytes() || s.owner != user.key.to_bytes() {
            return Err(PulseError::AccountMismatch.into());
        }
        s
    };

    let (amount_out_e6, total_fee_e6) = if is_buy == 1 {
        if user_acct.usdc_balance < amount_in_e6 {
            return Err(PulseError::InsufficientBalance.into());
        }
        // Pre-include already-known gamma_bps on Pass 1 so equilibrium swaps finish in 1 pass.
        let pass1_fee_bps = compute_dynamic_swap_fee_bps(
            cfg.swap_fee_bps,
            ewma_mark,
            ewma_mark,
            market.l_active_e6,
            market.l0_e6,
        );
        let pass1_fee = ceil_div_u64(
            (amount_in_e6 as u128)
                .checked_mul(pass1_fee_bps as u128)
                .ok_or(PulseError::MathOverflow)?,
            10_000,
        )?;
        let net_in_pass1 = amount_in_e6
            .checked_sub(pass1_fee)
            .ok_or(PulseError::MathUnderflow)?;
        if net_in_pass1 == 0 {
            return Err(PulseError::ZeroAmount.into());
        }

        // Precompute (f_pre, z_pre_q) ONCE and warm-start Pass 1 from z_pre_q.
        let (f_pre, _, z_pre_q) =
            eval_f_and_cdf_q40(market.x_yes_e6, market.y_no_e6, market.l_active_e6)?;
        let f_target = f_pre.min(0);

        let (q1, z1_or_w1_q) = if outcome == OUTCOME_YES {
            let lo_z = if f_pre <= 0 {
                (z_pre_q - 16).max(-Z_SOLVER_BOUND_Q40)
            } else {
                -Z_SOLVER_BOUND_Q40
            };
            quote_buy_yes_warm(
                market.x_yes_e6,
                market.y_no_e6,
                market.l_active_e6,
                net_in_pass1,
                f_target,
                lo_z,
                Z_SOLVER_BOUND_Q40,
                z_pre_q,
            )?
        } else {
            let w_pre_q = -z_pre_q;
            let lo_w = if f_pre <= 0 {
                (w_pre_q - 16).max(-Z_SOLVER_BOUND_Q40)
            } else {
                -Z_SOLVER_BOUND_Q40
            };
            quote_buy_no_warm(
                market.x_yes_e6,
                market.y_no_e6,
                market.l_active_e6,
                net_in_pass1,
                f_target,
                lo_w,
                Z_SOLVER_BOUND_Q40,
                w_pre_q,
            )?
        };

        // Evaluate dynamic toxicity/gamma fee strictly on POST-trade probability vs EWMA.
        let eff_fee_bps = compute_dynamic_swap_fee_bps(
            cfg.swap_fee_bps,
            q1.prob_new_e9,
            ewma_mark,
            market.l_active_e6,
            market.l0_e6,
        );

        let (total_fee, net_in, quote) = if eff_fee_bps > pass1_fee_bps {
            let dyn_fee = ceil_div_u64(
                (amount_in_e6 as u128)
                    .checked_mul(eff_fee_bps as u128)
                    .ok_or(PulseError::MathOverflow)?,
                10_000,
            )?;
            let dyn_net_in = amount_in_e6
                .checked_sub(dyn_fee)
                .ok_or(PulseError::MathUnderflow)?;
            if dyn_net_in == 0 {
                return Err(PulseError::ZeroOutput.into());
            }
            let (q2, _) = if outcome == OUTCOME_YES {
                let lo_z = if f_pre <= 0 {
                    (z_pre_q - 16).max(-Z_SOLVER_BOUND_Q40)
                } else {
                    -Z_SOLVER_BOUND_Q40
                };
                let hi_z = (z1_or_w1_q + 16).min(Z_SOLVER_BOUND_Q40);
                quote_buy_yes_warm(
                    market.x_yes_e6,
                    market.y_no_e6,
                    market.l_active_e6,
                    dyn_net_in,
                    f_target,
                    lo_z,
                    hi_z,
                    z1_or_w1_q,
                )?
            } else {
                let w_pre_q = -z_pre_q;
                let lo_w = if f_pre <= 0 {
                    (w_pre_q - 16).max(-Z_SOLVER_BOUND_Q40)
                } else {
                    -Z_SOLVER_BOUND_Q40
                };
                let hi_w = (z1_or_w1_q + 16).min(Z_SOLVER_BOUND_Q40);
                quote_buy_no_warm(
                    market.x_yes_e6,
                    market.y_no_e6,
                    market.l_active_e6,
                    dyn_net_in,
                    f_target,
                    lo_w,
                    hi_w,
                    z1_or_w1_q,
                )?
            };
            (dyn_fee, dyn_net_in, q2)
        } else {
            (pass1_fee, net_in_pass1, q1)
        };

        if quote.amount_out_e6 < min_amount_out_e6 {
            return Err(PulseError::SlippageExceeded.into());
        }

        let protocol_fee = ((total_fee as u128) * 20 / 100) as u64;
        let lp_fee = total_fee
            .checked_sub(protocol_fee)
            .ok_or(PulseError::MathUnderflow)?;

        user_acct.usdc_balance -= amount_in_e6;
        cfg.insurance_vault_usdc = cfg
            .insurance_vault_usdc
            .checked_add(protocol_fee)
            .ok_or(PulseError::MathOverflow)?;
        market.vault_usdc_e6 = market
            .vault_usdc_e6
            .checked_add(net_in)
            .and_then(|v| v.checked_add(lp_fee))
            .ok_or(PulseError::MathOverflow)?;
        credit_sheltered_usdc(&mut market, lp_fee)?;

        market.x_yes_e6 = quote.x_new_e6;
        market.y_no_e6 = quote.y_new_e6;
        market.last_prob_e9 = quote.prob_new_e9;
        market.cumulative_volume_e6 = market
            .cumulative_volume_e6
            .checked_add(amount_in_e6)
            .ok_or(PulseError::MathOverflow)?;
        market.cumulative_fees_e6 = market
            .cumulative_fees_e6
            .checked_add(total_fee)
            .ok_or(PulseError::MathOverflow)?;

        if outcome == OUTCOME_YES {
            spot.yes_shares_e6 = spot
                .yes_shares_e6
                .checked_add(quote.amount_out_e6)
                .ok_or(PulseError::MathOverflow)?;
        } else {
            spot.no_shares_e6 = spot
                .no_shares_e6
                .checked_add(quote.amount_out_e6)
                .ok_or(PulseError::MathOverflow)?;
        }

        (quote.amount_out_e6, total_fee)
    } else {
        if outcome == OUTCOME_YES {
            if spot.yes_shares_e6 < amount_in_e6 {
                return Err(PulseError::InsufficientShares.into());
            }
        } else if spot.no_shares_e6 < amount_in_e6 {
            return Err(PulseError::InsufficientShares.into());
        }

        let quote = if outcome == OUTCOME_YES {
            quote_sell_yes(
                market.x_yes_e6,
                market.y_no_e6,
                market.l_active_e6,
                amount_in_e6,
            )?
        } else {
            quote_sell_no(
                market.x_yes_e6,
                market.y_no_e6,
                market.l_active_e6,
                amount_in_e6,
            )?
        };
        let gross_usdc = quote.amount_out_e6;
        let eff_fee_bps = compute_dynamic_swap_fee_bps(
            cfg.swap_fee_bps,
            quote.prob_new_e9,
            ewma_mark,
            market.l_active_e6,
            market.l0_e6,
        );
        // Strictly uncapped ceiling fee; fail closed on dust sells where net_usdc == 0.
        let total_fee = ceil_div_u64(
            (gross_usdc as u128)
                .checked_mul(eff_fee_bps as u128)
                .ok_or(PulseError::MathOverflow)?,
            10_000,
        )?;
        let net_usdc = gross_usdc
            .checked_sub(total_fee)
            .ok_or(PulseError::MathUnderflow)?;
        if net_usdc == 0 {
            return Err(PulseError::ZeroOutput.into());
        }
        let protocol_fee = ((total_fee as u128) * 20 / 100) as u64;
        let lp_fee = total_fee
            .checked_sub(protocol_fee)
            .ok_or(PulseError::MathUnderflow)?;

        if net_usdc < min_amount_out_e6 {
            return Err(PulseError::SlippageExceeded.into());
        }
        let vault_out = net_usdc
            .checked_add(protocol_fee)
            .ok_or(PulseError::MathOverflow)?;
        if market.vault_usdc_e6 < vault_out {
            return Err(PulseError::InsufficientLiquidity.into());
        }

        if outcome == OUTCOME_YES {
            spot.yes_shares_e6 -= amount_in_e6;
        } else {
            spot.no_shares_e6 -= amount_in_e6;
        }
        market.vault_usdc_e6 -= vault_out;
        credit_sheltered_usdc(&mut market, lp_fee)?;
        cfg.insurance_vault_usdc = cfg
            .insurance_vault_usdc
            .checked_add(protocol_fee)
            .ok_or(PulseError::MathOverflow)?;
        user_acct.usdc_balance = user_acct
            .usdc_balance
            .checked_add(net_usdc)
            .ok_or(PulseError::MathOverflow)?;

        market.x_yes_e6 = quote.x_new_e6;
        market.y_no_e6 = quote.y_new_e6;
        market.last_prob_e9 = quote.prob_new_e9;
        market.cumulative_volume_e6 = market
            .cumulative_volume_e6
            .checked_add(gross_usdc)
            .ok_or(PulseError::MathOverflow)?;
        market.cumulative_fees_e6 = market
            .cumulative_fees_e6
            .checked_add(total_fee)
            .ok_or(PulseError::MathOverflow)?;

        (net_usdc, total_fee)
    };

    market.total_swaps = market.total_swaps.saturating_add(1);
    market.last_trade_ts = now_ts;
    user_acct.total_trades = user_acct
        .total_trades
        .checked_add(1)
        .ok_or(PulseError::MathOverflow)?;

    cfg.save(config_pda)?;
    user_acct.save(user_pda)?;
    market.save(market_pda)?;
    spot.save(spot_pda)?;

    SwapEvent {
        magic: EVENT_MAGIC,
        kind: EVENT_KIND_SWAP,
        market_id: market.market_id,
        trader: user.key.to_bytes(),
        flags: SwapEvent::pack_flags(is_buy, outcome),
        amount_in_e6,
        amount_out_e6,
        fee_e6: total_fee_e6,
        spot_prob_e9: market.last_prob_e9,
        ewma_prob_e9: market.ewma_mark_prob_e9,
        ts: now_ts,
    }
    .emit();

    Ok(())
}

/// Tag 4: AddLiquidity (zero price impact, auto-harvests existing MasterChef yield, zero dead-cash dilution)
fn process_add_liquidity(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    usdc_amount_e6: u64,
    min_lp_shares: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let user = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;
    let user_pda = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;
    let spot_pda = next_account_info(acc_iter)?;
    let system_prog = next_account_info(acc_iter)?;

    require_signer(user)?;
    require_writable(user_pda)?;
    require_writable(market_pda)?;
    require_writable(spot_pda)?;

    if usdc_amount_e6 == 0 {
        return Err(PulseError::ZeroAmount.into());
    }

    let cfg = ProtocolConfig::load(config_pda, program_id)?;
    if cfg.paused != 0 {
        return Err(PulseError::ProtocolPaused.into());
    }

    let mut user_acct = UserAccount::load(user_pda, program_id)?;
    if user_acct.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }
    if market.total_lp_shares == 0 {
        return Err(PulseError::InsufficientLiquidity.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    if now_ts >= market.expiry_ts {
        return Err(PulseError::MarketExpired.into());
    }

    sync_dynamic_liquidity(&mut market, now_ts)?;
    sync_ewma_mark_prob(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

    let mut spot = load_or_create_spot(program_id, user, market_pda, spot_pda, system_prog)?;

    // Auto-harvest existing MasterChef yield BEFORE minting new LP shares.
    harvest_pending_sheltered(&mut market, &mut spot, &mut user_acct)?;

    if user_acct.usdc_balance < usdc_amount_e6 {
        return Err(PulseError::InsufficientBalance.into());
    }

    // Ceiling-safe reserve contributions with strictly floored L & LP minting:
    // eliminates 1-micro-USDC split-floor share theft while preserving F(x', y'; L') <= 0.
    let pool_yes = (market.x_yes_e6 as u128)
        .checked_add(market.sheltered_yes_e6 as u128)
        .ok_or(PulseError::MathOverflow)?;
    let pool_no = (market.y_no_e6 as u128)
        .checked_add(market.sheltered_no_e6 as u128)
        .ok_or(PulseError::MathOverflow)?;
    let max_side = pool_yes.max(pool_no);
    if max_side == 0 {
        return Err(PulseError::InsufficientLiquidity.into());
    }

    let deposit = usdc_amount_e6 as u128;
    let add_pool_yes = ceil_div_u64(
        pool_yes
            .checked_mul(deposit)
            .ok_or(PulseError::MathOverflow)?,
        max_side,
    )?
    .min(usdc_amount_e6);
    let add_pool_no = ceil_div_u64(
        pool_no
            .checked_mul(deposit)
            .ok_or(PulseError::MathOverflow)?,
        max_side,
    )?
    .min(usdc_amount_e6);

    let add_x = ceil_div_u64(
        (market.x_yes_e6 as u128)
            .checked_mul(deposit)
            .ok_or(PulseError::MathOverflow)?,
        max_side,
    )?
    .min(add_pool_yes);
    let add_sh_yes = add_pool_yes - add_x;

    let add_y = ceil_div_u64(
        (market.y_no_e6 as u128)
            .checked_mul(deposit)
            .ok_or(PulseError::MathOverflow)?,
        max_side,
    )?
    .min(add_pool_no);
    let add_sh_no = add_pool_no - add_y;

    let add_l_active = ((market.l_active_e6 as u128)
        .checked_mul(deposit)
        .ok_or(PulseError::MathOverflow)?
        / max_side) as u64;
    let add_l0 = ((market.l0_e6 as u128)
        .checked_mul(deposit)
        .ok_or(PulseError::MathOverflow)?
        / max_side) as u64;

    let minted_lp = ((market.total_lp_shares as u128)
        .checked_mul(deposit)
        .ok_or(PulseError::MathOverflow)?
        / max_side) as u64;
    if minted_lp == 0 || add_l_active == 0 || minted_lp < min_lp_shares {
        return Err(PulseError::SlippageExceeded.into());
    }

    let raw_rem_yes = usdc_amount_e6
        .checked_sub(add_pool_yes)
        .ok_or(PulseError::MathUnderflow)?;
    let raw_rem_no = usdc_amount_e6
        .checked_sub(add_pool_no)
        .ok_or(PulseError::MathUnderflow)?;
    let dust_matched = raw_rem_yes.min(raw_rem_no);
    let user_rem_yes = raw_rem_yes - dust_matched;
    let user_rem_no = raw_rem_no - dust_matched;

    user_acct.usdc_balance -= usdc_amount_e6;
    market.vault_usdc_e6 = market
        .vault_usdc_e6
        .checked_add(usdc_amount_e6)
        .ok_or(PulseError::MathOverflow)?;
    // Credit any 1-micro-USDC matched rounding dust to existing LPs BEFORE minting new shares.
    credit_sheltered_usdc(&mut market, dust_matched)?;

    market.x_yes_e6 = market
        .x_yes_e6
        .checked_add(add_x)
        .ok_or(PulseError::MathOverflow)?;
    market.y_no_e6 = market
        .y_no_e6
        .checked_add(add_y)
        .ok_or(PulseError::MathOverflow)?;
    market.sheltered_yes_e6 = market
        .sheltered_yes_e6
        .checked_add(add_sh_yes)
        .ok_or(PulseError::MathOverflow)?;
    market.sheltered_no_e6 = market
        .sheltered_no_e6
        .checked_add(add_sh_no)
        .ok_or(PulseError::MathOverflow)?;
    market.l_active_e6 = market
        .l_active_e6
        .checked_add(add_l_active)
        .ok_or(PulseError::MathOverflow)?;
    market.l0_e6 = market
        .l0_e6
        .checked_add(add_l0)
        .ok_or(PulseError::MathOverflow)?;
    market.total_lp_shares = market
        .total_lp_shares
        .checked_add(minted_lp)
        .ok_or(PulseError::MathOverflow)?;

    spot.lp_shares = spot
        .lp_shares
        .checked_add(minted_lp)
        .ok_or(PulseError::MathOverflow)?;
    spot.yes_shares_e6 = spot
        .yes_shares_e6
        .checked_add(user_rem_yes)
        .ok_or(PulseError::MathOverflow)?;
    spot.no_shares_e6 = spot
        .no_shares_e6
        .checked_add(user_rem_no)
        .ok_or(PulseError::MathOverflow)?;

    // Reset ceiling debt so newly minted shares earn strictly zero pre-deposit sheltered USDC.
    reset_sheltered_debt_ceil(&market, &mut spot)?;

    user_acct.save(user_pda)?;
    market.save(market_pda)?;
    spot.save(spot_pda)?;
    Ok(())
}

/// Tag 5: RemoveLiquidity (auto-harvests MasterChef yield; allowed during pause, frozen at expiry)
fn process_remove_liquidity(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    lp_shares_burn: u64,
    min_usdc_out_e6: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let user = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;
    let user_pda = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;
    let spot_pda = next_account_info(acc_iter)?;

    require_signer(user)?;
    require_writable(user_pda)?;
    require_writable(market_pda)?;
    require_writable(spot_pda)?;

    if lp_shares_burn == 0 {
        return Err(PulseError::ZeroAmount.into());
    }

    // Validate canonical config PDA (exit remains enabled even if protocol is paused).
    let _cfg = ProtocolConfig::load(config_pda, program_id)?;

    let mut user_acct = UserAccount::load(user_pda, program_id)?;
    if user_acct.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    if now_ts >= market.expiry_ts {
        return Err(PulseError::MarketExpired.into());
    }

    let mut spot = SpotPosition::load(spot_pda, program_id)?;
    if spot.market != market_pda.key.to_bytes() || spot.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }
    if spot.lp_shares < lp_shares_burn || lp_shares_burn >= market.total_lp_shares {
        return Err(PulseError::InsufficientLiquidity.into());
    }

    sync_dynamic_liquidity(&mut market, now_ts)?;
    sync_ewma_mark_prob(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

    // Auto-harvest all earned sheltered USDC + LP fees before burning LP shares.
    let harvested = harvest_pending_sheltered(&mut market, &mut spot, &mut user_acct)?;

    let burn = lp_shares_burn as u128;
    let total_lp = market.total_lp_shares as u128;

    let out_x = ((market.x_yes_e6 as u128)
        .checked_mul(burn)
        .ok_or(PulseError::MathOverflow)?
        / total_lp) as u64;
    let out_y = ((market.y_no_e6 as u128)
        .checked_mul(burn)
        .ok_or(PulseError::MathOverflow)?
        / total_lp) as u64;
    let out_sh_yes = ((market.sheltered_yes_e6 as u128)
        .checked_mul(burn)
        .ok_or(PulseError::MathOverflow)?
        / total_lp) as u64;
    let out_sh_no = ((market.sheltered_no_e6 as u128)
        .checked_mul(burn)
        .ok_or(PulseError::MathOverflow)?
        / total_lp) as u64;
    // Ceiling-safe L reduction preserves F(x', y'; L') <= 0 strictly.
    let sub_l_active = ceil_div_u64(
        (market.l_active_e6 as u128)
            .checked_mul(burn)
            .ok_or(PulseError::MathOverflow)?,
        total_lp,
    )?
    .min(market.l_active_e6);
    let sub_l0 = ceil_div_u64(
        (market.l0_e6 as u128)
            .checked_mul(burn)
            .ok_or(PulseError::MathOverflow)?,
        total_lp,
    )?
    .min(market.l0_e6);

    let l_after = market.l_active_e6.saturating_sub(sub_l_active);
    let total_oi = (market.long_oi_e6 as u128)
        .checked_add(market.short_oi_e6 as u128)
        .ok_or(PulseError::MathOverflow)?;
    let net_skew = market.long_oi_e6.abs_diff(market.short_oi_e6) as u128;
    let min_required_l = MIN_ACTIVE_L_E6
        .max(ceil_div_u64(total_oi, 4)?)
        .max(ceil_div_u64(net_skew, 2)?);
    if l_after < min_required_l {
        return Err(PulseError::InsufficientLiquidity.into());
    }

    let tot_yes = out_x
        .checked_add(out_sh_yes)
        .ok_or(PulseError::MathOverflow)?;
    let tot_no = out_y
        .checked_add(out_sh_no)
        .ok_or(PulseError::MathOverflow)?;
    let merged_usdc = tot_yes.min(tot_no);
    let rem_yes = tot_yes - merged_usdc;
    let rem_no = tot_no - merged_usdc;
    let total_usdc_out = harvested
        .checked_add(merged_usdc)
        .ok_or(PulseError::MathOverflow)?;

    if total_usdc_out < min_usdc_out_e6 {
        return Err(PulseError::SlippageExceeded.into());
    }
    if market.vault_usdc_e6 < merged_usdc {
        return Err(PulseError::InsufficientLiquidity.into());
    }

    market.x_yes_e6 -= out_x;
    market.y_no_e6 -= out_y;
    market.sheltered_yes_e6 -= out_sh_yes;
    market.sheltered_no_e6 -= out_sh_no;
    market.l_active_e6 -= sub_l_active;
    market.l0_e6 -= sub_l0;
    market.total_lp_shares -= lp_shares_burn;
    market.vault_usdc_e6 -= merged_usdc;

    spot.lp_shares -= lp_shares_burn;
    spot.yes_shares_e6 = spot
        .yes_shares_e6
        .checked_add(rem_yes)
        .ok_or(PulseError::MathOverflow)?;
    spot.no_shares_e6 = spot
        .no_shares_e6
        .checked_add(rem_no)
        .ok_or(PulseError::MathOverflow)?;
    user_acct.usdc_balance = user_acct
        .usdc_balance
        .checked_add(merged_usdc)
        .ok_or(PulseError::MathOverflow)?;

    reset_sheltered_debt_ceil(&market, &mut spot)?;

    user_acct.save(user_pda)?;
    market.save(market_pda)?;
    spot.save(spot_pda)?;
    Ok(())
}

/// Tag 6: OpenOrModifyPerp
fn process_open_or_modify_perp(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    direction: u8,
    collateral_e6: u64,
    leverage_bps: u32,
    limit_prob_e9: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let user = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;
    let user_pda = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;
    let perp_pda = next_account_info(acc_iter)?;
    let system_prog = next_account_info(acc_iter)?;

    require_signer(user)?;
    require_writable(config_pda)?;
    require_writable(user_pda)?;
    require_writable(market_pda)?;
    require_writable(perp_pda)?;

    if direction != DIR_LONG_YES && direction != DIR_SHORT_YES {
        return Err(PulseError::InvalidParameter.into());
    }
    if collateral_e6 < MIN_PERP_COLLATERAL_E6 {
        return Err(PulseError::InvalidParameter.into());
    }

    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;
    if cfg.paused != 0 {
        return Err(PulseError::ProtocolPaused.into());
    }

    let max_lev_bps = (cfg.max_leverage_x as u32)
        .checked_mul(10_000)
        .ok_or(PulseError::MathOverflow)?;
    if leverage_bps < 10_000 || leverage_bps > max_lev_bps {
        return Err(PulseError::InvalidLeverage.into());
    }

    let mut user_acct = UserAccount::load(user_pda, program_id)?;
    if user_acct.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    if now_ts >= market.expiry_ts {
        return Err(PulseError::MarketExpired.into());
    }

    sync_dynamic_liquidity(&mut market, now_ts)?;
    let ewma_mark = sync_ewma_mark_prob(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

    let add_size_u128 = (collateral_e6 as u128)
        .checked_mul(leverage_bps as u128)
        .ok_or(PulseError::MathOverflow)?
        / 10_000;
    let add_size = u64::try_from(add_size_u128).map_err(|_| PulseError::MathOverflow)?;
    if add_size == 0 {
        return Err(PulseError::ZeroAmount.into());
    }

    // Enforce global skew cap, per-market OI & skew caps, pause & ADL gating.
    let (increases_skew, reduces_skew, new_skew) =
        validate_perp_open_risk_caps(&cfg, &market, direction, add_size)?;

    // Risk-reducing counterbalancing opens earn a 50% perp fee discount!
    let eff_perp_fee_bps = if reduces_skew {
        cfg.perp_fee_bps / 2
    } else {
        cfg.perp_fee_bps
    };
    let fee_e6 = ceil_div_u64(
        (add_size as u128)
            .checked_mul(eff_perp_fee_bps as u128)
            .ok_or(PulseError::MathOverflow)?,
        10_000,
    )?;
    let total_debit = collateral_e6
        .checked_add(fee_e6)
        .ok_or(PulseError::MathOverflow)?;
    if user_acct.usdc_balance < total_debit {
        return Err(PulseError::InsufficientBalance.into());
    }

    // Dual-Price Adverse-Selection fill probability.
    let fill_prob = compute_dual_fill_prob(
        market.last_prob_e9,
        ewma_mark,
        market.l_active_e6,
        direction == DIR_LONG_YES,
        increases_skew,
        new_skew,
    )?;

    if limit_prob_e9 > 0 {
        if direction == DIR_LONG_YES && fill_prob > limit_prob_e9 {
            return Err(PulseError::SlippageExceeded.into());
        }
        if direction == DIR_SHORT_YES && fill_prob < limit_prob_e9 {
            return Err(PulseError::SlippageExceeded.into());
        }
    }

    let mut pos = if perp_pda.data_len() == 0 {
        let (expected_perp, bump) = PerpPosition::pda(program_id, market_pda.key, user.key);
        if perp_pda.key != &expected_perp {
            return Err(PulseError::InvalidPda.into());
        }
        create_pda_account(
            user,
            perp_pda,
            system_prog,
            program_id,
            PerpPosition::LEN,
            &[
                SEED_PERP,
                market_pda.key.as_ref(),
                user.key.as_ref(),
                &[bump],
            ],
        )?;
        PerpPosition {
            tag: TAG_PERP,
            market: market_pda.key.to_bytes(),
            owner: user.key.to_bytes(),
            is_open: 0,
            direction: 0,
            size_e6: 0,
            entry_prob_e9: 0,
            collateral_e6: 0,
            entry_cum_funding_e9: 0,
            opened_ts: 0,
            realized_pnl_e6: 0,
            partial_liq_count: 0,
            adl_count: 0,
            bump,
        }
    } else {
        let loaded = PerpPosition::load(perp_pda, program_id)?;
        if loaded.market != market_pda.key.to_bytes() || loaded.owner != user.key.to_bytes() {
            return Err(PulseError::AccountMismatch.into());
        }
        loaded
    };

    let was_open = pos.is_open == 1;
    let mut pre_eq: i128 = 0;
    let mut old_size: u64 = 0;

    if !was_open {
        pos.is_open = 1;
        pos.direction = direction;
        pos.size_e6 = add_size;
        pos.entry_prob_e9 = fill_prob;
        pos.collateral_e6 = collateral_e6;
        pos.entry_cum_funding_e9 = market.cum_funding_e9;
        pos.opened_ts = now_ts;

        cfg.total_locked_perp_collateral_e6 = cfg
            .total_locked_perp_collateral_e6
            .checked_add(collateral_e6)
            .ok_or(PulseError::MathOverflow)?;
    } else {
        if pos.direction != direction {
            return Err(PulseError::PositionAlreadyOpen.into());
        }
        old_size = pos.size_e6;
        let old_coll = pos.collateral_e6;
        let (eq_before, _, funding_pnl) =
            compute_perp_equity(&pos, ewma_mark, market.cum_funding_e9)?;
        pre_eq = eq_before;

        // Settle accrued funding cleanly against combined collateral (old_coll + collateral_e6).
        // Never forgive unpaid funding debt or inflate cfg.bad_debt_e6!
        let new_coll = if funding_pnl > 0 {
            let gain = (funding_pnl as u64).min(cfg.insurance_vault_usdc);
            cfg.insurance_vault_usdc -= gain;
            let locked_inc = gain
                .checked_add(collateral_e6)
                .ok_or(PulseError::MathOverflow)?;
            cfg.total_locked_perp_collateral_e6 = cfg
                .total_locked_perp_collateral_e6
                .checked_add(locked_inc)
                .ok_or(PulseError::MathOverflow)?;
            pos.realized_pnl_e6 = pos.realized_pnl_e6.saturating_add(gain as i64);
            old_coll
                .checked_add(locked_inc)
                .ok_or(PulseError::MathOverflow)?
        } else if funding_pnl < 0 {
            let loss = u64::try_from(
                funding_pnl
                    .checked_neg()
                    .ok_or(PulseError::MathOverflow)?,
            )
            .map_err(|_| PulseError::MathOverflow)?;
            let combined_coll = old_coll
                .checked_add(collateral_e6)
                .ok_or(PulseError::MathOverflow)?;
            let min_needed = loss
                .checked_add(MIN_PERP_COLLATERAL_E6)
                .ok_or(PulseError::MathOverflow)?;
            if combined_coll < min_needed {
                return Err(PulseError::InsufficientBalance.into());
            }
            let post_coll = combined_coll - loss;
            cfg.insurance_vault_usdc = cfg
                .insurance_vault_usdc
                .checked_add(loss)
                .ok_or(PulseError::MathOverflow)?;
            if post_coll >= old_coll {
                cfg.total_locked_perp_collateral_e6 = cfg
                    .total_locked_perp_collateral_e6
                    .checked_add(post_coll - old_coll)
                    .ok_or(PulseError::MathOverflow)?;
            } else {
                cfg.total_locked_perp_collateral_e6 = cfg
                    .total_locked_perp_collateral_e6
                    .checked_sub(old_coll - post_coll)
                    .ok_or(PulseError::MathUnderflow)?;
            }
            pos.realized_pnl_e6 = pos.realized_pnl_e6.saturating_sub(loss as i64);
            post_coll
        } else {
            cfg.total_locked_perp_collateral_e6 = cfg
                .total_locked_perp_collateral_e6
                .checked_add(collateral_e6)
                .ok_or(PulseError::MathOverflow)?;
            old_coll
                .checked_add(collateral_e6)
                .ok_or(PulseError::MathOverflow)?
        };

        let new_size = old_size
            .checked_add(add_size)
            .ok_or(PulseError::MathOverflow)?;
        let weighted_num = (old_size as u128)
            .checked_mul(pos.entry_prob_e9 as u128)
            .and_then(|a| {
                (add_size as u128)
                    .checked_mul(fill_prob as u128)
                    .and_then(|b| a.checked_add(b))
            })
            .ok_or(PulseError::MathOverflow)?;
        // Conservative weighted entry rounding: ceil for Long, floor for Short!
        let new_entry = if direction == DIR_LONG_YES {
            ceil_div_u64(weighted_num, new_size as u128)?
        } else {
            (weighted_num / (new_size as u128)) as u64
        };

        pos.size_e6 = new_size;
        pos.entry_prob_e9 = new_entry.clamp(PROB_MIN_E9, PROB_MAX_E9);
        pos.collateral_e6 = new_coll;
        pos.entry_cum_funding_e9 = market.cum_funding_e9;
    }

    // Mandatory post-open / post-modify health guard strictly at EWMA mark probability:
    // - Always strictly above maintenance margin (8%).
    // - Fresh opens require >= target_partial_margin_bps (12%, preventing instant partial-liq traps
    //   while remaining compatible with 5x opens under Dual-Price skew spread).
    // - Modifies of existing positions require >= 12% OR strict margin-ratio improvement (rescue top-up).
    let (post_eq, _, _) = compute_perp_equity(&pos, ewma_mark, market.cum_funding_e9)?;
    let maint_req = compute_maint_margin_e6(pos.size_e6, cfg.maintenance_margin_bps)?;
    if post_eq <= maint_req {
        return Err(PulseError::InsufficientBalance.into());
    }
    let meets_target_margin = post_eq > 0 && {
        let lhs = (post_eq as u128)
            .checked_mul(10_000)
            .ok_or(PulseError::MathOverflow)?;
        let rhs = (pos.size_e6 as u128)
            .checked_mul(cfg.target_partial_margin_bps as u128)
            .ok_or(PulseError::MathOverflow)?;
        lhs >= rhs
    };
    let improves_margin_ratio = was_open && {
        let lhs = post_eq
            .checked_mul(old_size as i128)
            .ok_or(PulseError::MathOverflow)?;
        let rhs = pre_eq
            .checked_mul(pos.size_e6 as i128)
            .ok_or(PulseError::MathOverflow)?;
        lhs > rhs
    };
    if !meets_target_margin && !improves_margin_ratio {
        return Err(PulseError::InsufficientBalance.into());
    }

    user_acct.usdc_balance -= total_debit;
    cfg.insurance_vault_usdc = cfg
        .insurance_vault_usdc
        .checked_add(fee_e6)
        .ok_or(PulseError::MathOverflow)?;

    apply_market_oi_delta(&mut cfg, &mut market, direction, add_size, true)?;

    market.cumulative_volume_e6 = market
        .cumulative_volume_e6
        .checked_add(add_size)
        .ok_or(PulseError::MathOverflow)?;
    market.cumulative_fees_e6 = market
        .cumulative_fees_e6
        .checked_add(fee_e6)
        .ok_or(PulseError::MathOverflow)?;
    market.total_perp_trades = market.total_perp_trades.saturating_add(1);
    market.last_trade_ts = now_ts;
    user_acct.total_trades = user_acct
        .total_trades
        .checked_add(1)
        .ok_or(PulseError::MathOverflow)?;

    cfg.save(config_pda)?;
    user_acct.save(user_pda)?;
    market.save(market_pda)?;
    pos.save(perp_pda)?;

    PerpEvent {
        magic: EVENT_MAGIC,
        kind: EVENT_KIND_PERP,
        market_id: market.market_id,
        trader: user.key.to_bytes(),
        action_dir: PerpEvent::pack_action_dir(PERP_ACTION_OPEN, direction),
        size_delta_e6: add_size,
        fill_prob_e9: fill_prob,
        ewma_prob_e9: ewma_mark,
        pnl_or_bounty_e6: -(fee_e6 as i64),
        ts: now_ts,
    }
    .emit();

    Ok(())
}

/// Settle a perp position against `config.insurance_vault_usdc` with explicit `bad_debt_e6`
/// tracking (strictly when `equity < 0`, never from uncollected `close_fee`) and
/// `total_locked_perp_collateral_e6` conservation.
/// Returns `(payout_e6, collected_fee_e6, net_pnl_e6)`.
fn settle_perp_close(
    pos: &mut PerpPosition,
    market: &mut Market,
    cfg: &mut ProtocolConfig,
    fill_prob_e9: u64,
    close_fee_bps: u16,
) -> Result<(u64, u64, i64), ProgramError> {
    let old_coll = pos.collateral_e6;
    let old_size = pos.size_e6;
    let dir = pos.direction;

    let (equity, _, _) = compute_perp_equity(pos, fill_prob_e9, market.cum_funding_e9)?;
    let close_fee = if close_fee_bps > 0 {
        ceil_div_u64(
            (old_size as u128)
                .checked_mul(close_fee_bps as u128)
                .ok_or(PulseError::MathOverflow)?,
            10_000,
        )?
    } else {
        0
    };

    let net_equity = equity
        .checked_sub(close_fee as i128)
        .ok_or(PulseError::MathUnderflow)?;

    let (payout, collected_fee) = if net_equity <= 0 {
        cfg.insurance_vault_usdc = cfg
            .insurance_vault_usdc
            .checked_add(old_coll)
            .ok_or(PulseError::MathOverflow)?;
        if equity < 0 {
            let deficit = u64::try_from(
                equity
                    .checked_neg()
                    .ok_or(PulseError::MathOverflow)?,
            )
            .map_err(|_| PulseError::MathOverflow)?;
            cfg.bad_debt_e6 = cfg
                .bad_debt_e6
                .checked_add(deficit)
                .ok_or(PulseError::MathOverflow)?;
            (0u64, 0u64)
        } else {
            (0u64, equity as u64)
        }
    } else {
        let desired = u64::try_from(net_equity).map_err(|_| PulseError::MathOverflow)?;
        let out = if desired <= old_coll {
            let loss_plus_fee = old_coll - desired;
            cfg.insurance_vault_usdc = cfg
                .insurance_vault_usdc
                .checked_add(loss_plus_fee)
                .ok_or(PulseError::MathOverflow)?;
            desired
        } else {
            let profit = desired - old_coll;
            let payable_profit = profit.min(cfg.insurance_vault_usdc);
            cfg.insurance_vault_usdc -= payable_profit;
            old_coll
                .checked_add(payable_profit)
                .ok_or(PulseError::MathOverflow)?
        };
        (out, close_fee)
    };

    cfg.total_locked_perp_collateral_e6 = cfg
        .total_locked_perp_collateral_e6
        .saturating_sub(old_coll);
    apply_market_oi_delta(cfg, market, dir, old_size, false)?;
    absorb_bad_debt_if_flat(cfg);

    market.cumulative_fees_e6 = market
        .cumulative_fees_e6
        .checked_add(collected_fee)
        .ok_or(PulseError::MathOverflow)?;

    let realized_delta = (payout as i128) - (old_coll as i128);
    let realized_i64 = realized_delta.clamp(i64::MIN as i128, i64::MAX as i128) as i64;
    pos.realized_pnl_e6 = pos.realized_pnl_e6.saturating_add(realized_i64);

    pos.is_open = 0;
    pos.size_e6 = 0;
    pos.collateral_e6 = 0;
    pos.entry_prob_e9 = 0;
    pos.entry_cum_funding_e9 = 0;

    Ok((payout, collected_fee, realized_i64))
}

/// Tag 7: ClosePerp (allowed even when protocol is paused; frozen post-expiry)
fn process_close_perp(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    min_payout_e6: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let user = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;
    let user_pda = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;
    let perp_pda = next_account_info(acc_iter)?;

    require_signer(user)?;
    require_writable(config_pda)?;
    require_writable(user_pda)?;
    require_writable(market_pda)?;
    require_writable(perp_pda)?;

    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;

    let mut user_acct = UserAccount::load(user_pda, program_id)?;
    if user_acct.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    if now_ts >= market.expiry_ts {
        return Err(PulseError::MarketExpired.into());
    }

    let mut pos = PerpPosition::load(perp_pda, program_id)?;
    if pos.market != market_pda.key.to_bytes() || pos.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }
    if pos.is_open != 1 || pos.size_e6 == 0 {
        return Err(PulseError::PositionNotOpen.into());
    }

    sync_dynamic_liquidity(&mut market, now_ts)?;
    let ewma_mark = sync_ewma_mark_prob(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

    let closed_size = pos.size_e6;
    let dir = pos.direction;
    let old_skew = market.long_oi_e6.abs_diff(market.short_oi_e6);
    let (post_long, post_short) = if dir == DIR_LONG_YES {
        (market.long_oi_e6.saturating_sub(closed_size), market.short_oi_e6)
    } else {
        (market.long_oi_e6, market.short_oi_e6.saturating_sub(closed_size))
    };
    let old_signed = (market.long_oi_e6 as i128) - (market.short_oi_e6 as i128);
    let new_signed = (post_long as i128) - (post_short as i128);
    let flips_polarity =
        (old_signed > 0 && new_signed < 0) || (old_signed < 0 && new_signed > 0);
    let new_skew = post_long.abs_diff(post_short);
    let reduces_skew = !flips_polarity && new_skew < old_skew;
    let increases_skew = flips_polarity || new_skew > old_skew;

    // Closing Long sells prob (`is_buy_side = false`); closing Short buys prob (`is_buy_side = true`).
    let fill_prob = compute_dual_fill_prob(
        market.last_prob_e9,
        ewma_mark,
        market.l_active_e6,
        dir == DIR_SHORT_YES,
        increases_skew,
        new_skew,
    )?;

    let close_fee_bps = if reduces_skew {
        cfg.perp_fee_bps / 2
    } else {
        cfg.perp_fee_bps
    };

    let (payout, _, realized_i64) =
        settle_perp_close(&mut pos, &mut market, &mut cfg, fill_prob, close_fee_bps)?;

    if payout < min_payout_e6 {
        return Err(PulseError::SlippageExceeded.into());
    }

    user_acct.usdc_balance = user_acct
        .usdc_balance
        .checked_add(payout)
        .ok_or(PulseError::MathOverflow)?;
    market.cumulative_volume_e6 = market
        .cumulative_volume_e6
        .checked_add(closed_size)
        .ok_or(PulseError::MathOverflow)?;
    market.total_perp_trades = market.total_perp_trades.saturating_add(1);
    market.last_trade_ts = now_ts;
    user_acct.total_trades = user_acct
        .total_trades
        .checked_add(1)
        .ok_or(PulseError::MathOverflow)?;

    cfg.save(config_pda)?;
    user_acct.save(user_pda)?;
    market.save(market_pda)?;
    pos.save(perp_pda)?;

    PerpEvent {
        magic: EVENT_MAGIC,
        kind: EVENT_KIND_PERP,
        market_id: market.market_id,
        trader: user.key.to_bytes(),
        action_dir: PerpEvent::pack_action_dir(PERP_ACTION_CLOSE, dir),
        size_delta_e6: closed_size,
        fill_prob_e9: fill_prob,
        ewma_prob_e9: ewma_mark,
        pnl_or_bounty_e6: realized_i64,
        ts: now_ts,
    }
    .emit();

    Ok(())
}

/// Tag 8: CrankFundingAndOracle (decoupled: L(t), EWMA, and funding NEVER fail on stale Devnet Pyth)
fn process_crank_funding_and_oracle(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    oracle_spot_e6: u64,
    oracle_fair_prob_e9: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let keeper = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;
    let pyth_opt = acc_iter.next();

    require_signer(keeper)?;
    require_writable(market_pda)?;

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    sync_dynamic_liquidity(&mut market, now_ts)?;
    sync_ewma_mark_prob(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

    // Optional Pyth account telemetry update: requires canonical shard-0 Push PDA + strictly
    // monotonic publish_time; decoupled so stale/missing Pyth never reverts L(t)/EWMA/funding.
    let mut updated_from_pyth = false;
    if let Some(pyth_acc) = pyth_opt {
        if pyth_acc.owner == &PYTH_RECEIVER_PROGRAM_ID && market.pyth_feed_id != [0u8; 32] {
            let expected_shard0_pda = derive_pyth_push_shard0_pda(&market.pyth_feed_id);
            if pyth_acc.key == &expected_shard0_pda {
                if let Ok(data) = pyth_acc.try_borrow_data() {
                    if let Ok(verified) =
                        parse_price_update_v2_bytes(&data, &market.pyth_feed_id, now_ts)
                    {
                        if now_ts.saturating_sub(verified.publish_time) <= 120
                            && verified.publish_time > market.oracle_updated_ts
                        {
                            market.oracle_spot_e6 = verified.price_e6;
                            if oracle_fair_prob_e9 > 0 && oracle_fair_prob_e9 <= FP_SCALE as u64 {
                                market.oracle_fair_prob_e9 = oracle_fair_prob_e9;
                            }
                            market.oracle_updated_ts = verified.publish_time;
                            updated_from_pyth = true;
                        }
                    }
                }
            }
        }
    }

    // Fallback manual telemetry applies ONLY to non-Pyth markets and never allows unprivileged
    // callers (or zero placeholders) to overwrite `oracle_fair_prob_e9`.
    if !updated_from_pyth && market.pyth_feed_id == [0u8; 32] && oracle_spot_e6 > 0 {
        let is_authority = keeper.key.to_bytes() == market.authority;
        let is_fresh =
            now_ts >= market.oracle_updated_ts.saturating_add(ORACLE_KEEPER_COOLDOWN_SECS);
        if is_authority || is_fresh {
            market.oracle_spot_e6 = oracle_spot_e6;
            if is_authority && oracle_fair_prob_e9 > 0 && oracle_fair_prob_e9 <= FP_SCALE as u64 {
                market.oracle_fair_prob_e9 = oracle_fair_prob_e9;
            }
            market.oracle_updated_ts = now_ts;
        }
    }

    market.save(market_pda)?;
    Ok(())
}

/// Tag 9: LiquidatePerp
/// - Active market: closed-form scale-invariant partial liquidation (or 100% full fallback) at `ewma_mark_prob_e9`.
/// - Resolved market: permissionless post-resolution losing-perp sweep unlocking winning perp claims.
fn process_liquidate_perp(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let keeper = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;
    let keeper_user_pda = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;
    let target_perp_pda = next_account_info(acc_iter)?;
    let system_prog = next_account_info(acc_iter)?;

    require_signer(keeper)?;
    require_writable(config_pda)?;
    require_writable(keeper_user_pda)?;
    require_writable(market_pda)?;
    require_writable(target_perp_pda)?;

    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;
    let mut market = Market::load(market_pda, program_id)?;

    let mut target_pos = PerpPosition::load(target_perp_pda, program_id)?;
    if target_pos.market != market_pda.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }
    if target_pos.is_open != 1 || target_pos.size_e6 == 0 {
        return Err(PulseError::PositionNotOpen.into());
    }

    // Account aliasing safety: only a single UserAccount (`keeper_user_pda`) is loaded and saved.
    let mut keeper_acct = load_or_create_user(program_id, keeper, keeper_user_pda, system_prog)?;
    let now_ts = Clock::get()?.unix_timestamp;
    let target_owner = target_pos.owner;
    let target_dir = target_pos.direction;

    if market.status == STATUS_ACTIVE {
        if now_ts >= market.expiry_ts {
            return Err(PulseError::MarketExpired.into());
        }

        sync_dynamic_liquidity(&mut market, now_ts)?;
        let ewma_mark = sync_ewma_mark_prob(&mut market, now_ts)?;
        accrue_funding(&mut market, now_ts)?;

        // Check health BEFORE mutating funding/collateral, and handle funding-exceeds-collateral cleanly.
        let (pre_eq, pre_raw_pnl, pre_funding_pnl) =
            compute_perp_equity(&target_pos, ewma_mark, market.cum_funding_e9)?;
        let pre_maint = compute_maint_margin_e6(target_pos.size_e6, cfg.maintenance_margin_bps)?;
        if pre_eq >= pre_maint {
            return Err(PulseError::PositionHealthy.into());
        }

        let funding_exceeds_coll = pre_funding_pnl < 0
            && u64::try_from(
                pre_funding_pnl
                    .checked_neg()
                    .ok_or(PulseError::MathOverflow)?,
            )
            .map_err(|_| PulseError::MathOverflow)?
                > target_pos.collateral_e6;

        let plan = if funding_exceeds_coll {
            let nominal_bounty = ((target_pos.size_e6 as u128)
                .checked_mul(cfg.liquidation_bounty_bps as u128)
                .ok_or(PulseError::MathOverflow)?
                / 10_000) as u64;
            let bounty = if pre_eq > 0 {
                nominal_bounty
                    .min((pre_eq as u64) / 2)
                    .min(target_pos.collateral_e6)
            } else {
                (target_pos.collateral_e6 / 100).min(nominal_bounty)
            };
            let to_ins = target_pos
                .collateral_e6
                .checked_sub(bounty)
                .ok_or(PulseError::MathUnderflow)?;
            let total_pnl = pre_raw_pnl
                .checked_add(pre_funding_pnl)
                .ok_or(PulseError::MathOverflow)?;
            let bad_debt = if total_pnl < 0 {
                let loss = u64::try_from(
                    total_pnl
                        .checked_neg()
                        .ok_or(PulseError::MathOverflow)?,
                )
                .map_err(|_| PulseError::MathOverflow)?;
                loss.saturating_sub(to_ins)
            } else {
                0
            };
            LiquidationPlan::Full {
                close_size_e6: target_pos.size_e6,
                raw_pnl_e6: total_pnl,
                bounty_e6: bounty,
                to_insurance_e6: to_ins,
                bad_debt_e6: bad_debt,
            }
        } else {
            // Settle accrued funding into collateral BEFORE evaluating closed-form partial chunk.
            settle_funding_into_collateral(&mut target_pos, &market, &mut cfg)?;
            plan_active_liquidation(&target_pos, ewma_mark, &cfg)?
        };
        let (event_action, closed_size, bounty_paid) = match plan {
            LiquidationPlan::Partial {
                close_size_e6,
                remaining_size_e6,
                chunk_pnl_e6,
                bounty_e6,
                ins_penalty_e6,
                new_collateral_e6,
                ..
            } => {
                let c_old = target_pos.collateral_e6;
                if chunk_pnl_e6 <= 0 {
                    let chunk_loss = u64::try_from(
                        chunk_pnl_e6
                            .checked_neg()
                            .ok_or(PulseError::MathOverflow)?,
                    )
                    .map_err(|_| PulseError::MathOverflow)?;
                    let to_ins = chunk_loss
                        .checked_add(ins_penalty_e6)
                        .ok_or(PulseError::MathOverflow)?;
                    // Exact 0-drift conservation check: c_rem + to_ins + bounty == c_old.
                    let c_check = new_collateral_e6
                        .checked_add(to_ins)
                        .and_then(|v| v.checked_add(bounty_e6))
                        .ok_or(PulseError::MathOverflow)?;
                    if c_check != c_old {
                        return Err(PulseError::MathUnderflow.into());
                    }
                    cfg.insurance_vault_usdc = cfg
                        .insurance_vault_usdc
                        .checked_add(to_ins)
                        .ok_or(PulseError::MathOverflow)?;
                    cfg.total_locked_perp_collateral_e6 = cfg
                        .total_locked_perp_collateral_e6
                        .saturating_sub(c_old - new_collateral_e6);
                    target_pos.realized_pnl_e6 = target_pos
                        .realized_pnl_e6
                        .saturating_sub((c_old - new_collateral_e6) as i64);
                } else {
                    let gain = (chunk_pnl_e6 as u64).min(cfg.insurance_vault_usdc);
                    cfg.insurance_vault_usdc = cfg
                        .insurance_vault_usdc
                        .checked_sub(gain)
                        .and_then(|v| v.checked_add(ins_penalty_e6))
                        .ok_or(PulseError::MathOverflow)?;
                    if new_collateral_e6 >= c_old {
                        cfg.total_locked_perp_collateral_e6 = cfg
                            .total_locked_perp_collateral_e6
                            .checked_add(new_collateral_e6 - c_old)
                            .ok_or(PulseError::MathOverflow)?;
                    } else {
                        cfg.total_locked_perp_collateral_e6 = cfg
                            .total_locked_perp_collateral_e6
                            .saturating_sub(c_old - new_collateral_e6);
                    }
                    let delta_realized = (gain as i128)
                        - (ins_penalty_e6 as i128)
                        - (bounty_e6 as i128);
                    target_pos.realized_pnl_e6 = target_pos
                        .realized_pnl_e6
                        .saturating_add(delta_realized.clamp(i64::MIN as i128, i64::MAX as i128) as i64);
                }

                target_pos.size_e6 = remaining_size_e6;
                target_pos.collateral_e6 = new_collateral_e6;
                target_pos.partial_liq_count = target_pos.partial_liq_count.saturating_add(1);
                apply_market_oi_delta(&mut cfg, &mut market, target_dir, close_size_e6, false)?;

                (PERP_ACTION_PARTIAL_LIQ, close_size_e6, bounty_e6)
            }
            LiquidationPlan::Full {
                close_size_e6,
                bounty_e6,
                to_insurance_e6,
                bad_debt_e6,
                ..
            } => {
                let c_old = target_pos.collateral_e6;
                cfg.insurance_vault_usdc = cfg
                    .insurance_vault_usdc
                    .checked_add(to_insurance_e6)
                    .ok_or(PulseError::MathOverflow)?;
                cfg.bad_debt_e6 = cfg
                    .bad_debt_e6
                    .checked_add(bad_debt_e6)
                    .ok_or(PulseError::MathOverflow)?;
                cfg.total_locked_perp_collateral_e6 = cfg
                    .total_locked_perp_collateral_e6
                    .saturating_sub(c_old);

                apply_market_oi_delta(&mut cfg, &mut market, target_dir, close_size_e6, false)?;
                absorb_bad_debt_if_flat(&mut cfg);
                target_pos.realized_pnl_e6 = target_pos
                    .realized_pnl_e6
                    .saturating_sub(c_old as i64);
                target_pos.is_open = 0;
                target_pos.size_e6 = 0;
                target_pos.collateral_e6 = 0;
                target_pos.entry_prob_e9 = 0;
                target_pos.entry_cum_funding_e9 = 0;

                (PERP_ACTION_FULL_LIQ, close_size_e6, bounty_e6)
            }
        };

        keeper_acct.usdc_balance = keeper_acct
            .usdc_balance
            .checked_add(bounty_paid)
            .ok_or(PulseError::MathOverflow)?;
        keeper_acct.total_liquidations = keeper_acct
            .total_liquidations
            .checked_add(1)
            .ok_or(PulseError::MathOverflow)?;
        market.total_perp_trades = market.total_perp_trades.saturating_add(1);
        market.last_trade_ts = now_ts;

        cfg.save(config_pda)?;
        keeper_acct.save(keeper_user_pda)?;
        market.save(market_pda)?;
        target_pos.save(target_perp_pda)?;

        PerpEvent {
            magic: EVENT_MAGIC,
            kind: EVENT_KIND_PERP,
            market_id: market.market_id,
            trader: target_owner,
            action_dir: PerpEvent::pack_action_dir(event_action, target_dir),
            size_delta_e6: closed_size,
            fill_prob_e9: ewma_mark,
            ewma_prob_e9: ewma_mark,
            pnl_or_bounty_e6: bounty_paid as i64,
            ts: now_ts,
        }
        .emit();

        msg!(
            "PulsePM v2: LiquidatePerp action={} closed={} bounty={}",
            event_action,
            closed_size,
            bounty_paid
        );
        Ok(())
    } else if market.status == STATUS_RESOLVED_YES || market.status == STATUS_RESOLVED_NO {
        // Post-resolution permissionless losing-perp sweep!
        let resolved_yes = market.status == STATUS_RESOLVED_YES;
        let is_loser = if resolved_yes {
            target_dir == DIR_SHORT_YES
        } else {
            target_dir == DIR_LONG_YES
        };
        if !is_loser {
            return Err(PulseError::PositionHealthy.into());
        }

        let p_final = if resolved_yes { FP_SCALE as u64 } else { 0 };
        let (equity, raw_pnl, funding_pnl) =
            compute_perp_equity(&target_pos, p_final, market.cum_funding_e9)?;
        let maint_req = compute_maint_margin_e6(target_pos.size_e6, cfg.maintenance_margin_bps)?;
        let c_old = target_pos.collateral_e6;
        let size_old = target_pos.size_e6;
        let nominal_bounty = ((size_old as u128)
            .checked_mul(cfg.liquidation_bounty_bps as u128)
            .ok_or(PulseError::MathOverflow)?
            / 10_000) as u64;

        let total_pnl = raw_pnl
            .checked_add(funding_pnl)
            .ok_or(PulseError::MathOverflow)?;
        let total_loss = if total_pnl < 0 {
            u64::try_from(
                total_pnl
                    .checked_neg()
                    .ok_or(PulseError::MathOverflow)?,
            )
            .map_err(|_| PulseError::MathOverflow)?
        } else {
            0
        };

        let bounty = if total_pnl > 0 {
            // Net-profitable losing-direction trader (positive funding exceeded price loss):
            // preserve net profit subject to existing bad_debt_e6 haircut & insurance solvency cap.
            let gain = u64::try_from(total_pnl).map_err(|_| PulseError::MathOverflow)?;
            let haircut = gain.min(cfg.bad_debt_e6);
            cfg.bad_debt_e6 -= haircut;
            let gain_after_haircut = gain - haircut;
            let net_gain = gain_after_haircut.min(cfg.insurance_vault_usdc);

            cfg.insurance_vault_usdc -= net_gain;
            cfg.total_locked_perp_collateral_e6 = cfg
                .total_locked_perp_collateral_e6
                .checked_add(net_gain)
                .ok_or(PulseError::MathOverflow)?;

            let c_rem = c_old
                .checked_add(net_gain)
                .ok_or(PulseError::MathOverflow)?;
            target_pos.size_e6 = 0;
            target_pos.collateral_e6 = c_rem;
            target_pos.is_open = if c_rem > 0 { 1 } else { 0 };
            target_pos.entry_prob_e9 = p_final;
            target_pos.entry_cum_funding_e9 = market.cum_funding_e9;
            target_pos.realized_pnl_e6 = target_pos
                .realized_pnl_e6
                .saturating_add(net_gain as i64);
            0u64
        } else if equity < maint_req {
            // Underwater or insolvent loser: sweep full collateral.
            let b = if equity > 0 {
                nominal_bounty.min((equity as u64) / 2).min(c_old)
            } else {
                (c_old / 100).min(nominal_bounty)
            };
            let to_ins = c_old.checked_sub(b).ok_or(PulseError::MathUnderflow)?;
            let bad_debt_inc = total_loss.saturating_sub(to_ins);

            cfg.insurance_vault_usdc = cfg
                .insurance_vault_usdc
                .checked_add(to_ins)
                .ok_or(PulseError::MathOverflow)?;
            cfg.bad_debt_e6 = cfg
                .bad_debt_e6
                .checked_add(bad_debt_inc)
                .ok_or(PulseError::MathOverflow)?;
            cfg.total_locked_perp_collateral_e6 = cfg
                .total_locked_perp_collateral_e6
                .saturating_sub(c_old);

            target_pos.realized_pnl_e6 = target_pos
                .realized_pnl_e6
                .saturating_sub(c_old as i64);
            target_pos.is_open = 0;
            target_pos.size_e6 = 0;
            target_pos.collateral_e6 = 0;
            target_pos.entry_prob_e9 = 0;
            target_pos.entry_cum_funding_e9 = 0;
            b
        } else {
            // Solvent losing-side trader: sweep strictly realized loss + 1% keeper incentive,
            // preserving remaining collateral on target_pos for owner to withdraw via ClaimSettled.
            let to_ins = total_loss.min(c_old);
            let rem_after_loss = c_old - to_ins;
            let b = (to_ins / 100).min(nominal_bounty).min(rem_after_loss);
            let c_rem = rem_after_loss - b;
            let debited = to_ins.checked_add(b).ok_or(PulseError::MathOverflow)?;

            cfg.insurance_vault_usdc = cfg
                .insurance_vault_usdc
                .checked_add(to_ins)
                .ok_or(PulseError::MathOverflow)?;
            cfg.total_locked_perp_collateral_e6 = cfg
                .total_locked_perp_collateral_e6
                .saturating_sub(debited);

            target_pos.size_e6 = 0;
            target_pos.collateral_e6 = c_rem;
            target_pos.is_open = if c_rem > 0 { 1 } else { 0 };
            target_pos.entry_prob_e9 = p_final;
            target_pos.entry_cum_funding_e9 = market.cum_funding_e9;
            target_pos.realized_pnl_e6 = target_pos
                .realized_pnl_e6
                .saturating_sub(debited as i64);
            b
        };

        market.unresolved_losing_oi_e6 = market.unresolved_losing_oi_e6.saturating_sub(size_old);
        apply_market_oi_delta(&mut cfg, &mut market, target_dir, size_old, false)?;
        absorb_bad_debt_if_flat(&mut cfg);

        keeper_acct.usdc_balance = keeper_acct
            .usdc_balance
            .checked_add(bounty)
            .ok_or(PulseError::MathOverflow)?;
        keeper_acct.total_liquidations = keeper_acct
            .total_liquidations
            .checked_add(1)
            .ok_or(PulseError::MathOverflow)?;

        cfg.save(config_pda)?;
        keeper_acct.save(keeper_user_pda)?;
        market.save(market_pda)?;
        target_pos.save(target_perp_pda)?;

        PerpEvent {
            magic: EVENT_MAGIC,
            kind: EVENT_KIND_PERP,
            market_id: market.market_id,
            trader: target_owner,
            action_dir: PerpEvent::pack_action_dir(PERP_ACTION_RESOLVED_SWEEP, target_dir),
            size_delta_e6: size_old,
            fill_prob_e9: p_final,
            ewma_prob_e9: p_final,
            pnl_or_bounty_e6: bounty as i64,
            ts: now_ts,
        }
        .emit();

        msg!("PulsePM v2: Swept resolved loser oi={} bounty={}", size_old, bounty);
        Ok(())
    } else {
        Err(PulseError::MarketNotActive.into())
    }
}

/// Tag 10: ResolveMarket (Admin emergency fallback; blocked pre-expiry and blocked <24h on Pyth markets)
fn process_resolve_market(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    outcome: u8,
    settled_spot_e6: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let admin = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;

    require_signer(admin)?;
    require_writable(config_pda)?;
    require_writable(market_pda)?;

    if outcome != STATUS_RESOLVED_YES && outcome != STATUS_RESOLVED_NO {
        return Err(PulseError::InvalidParameter.into());
    }

    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;
    if admin.key.to_bytes() != cfg.admin {
        return Err(PulseError::Unauthorized.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    if now_ts < market.expiry_ts {
        return Err(PulseError::MarketNotExpired.into());
    }
    if market.pyth_feed_id != [0u8; 32] {
        let grace_end = market.expiry_ts.saturating_add(EMERGENCY_GRACE_SECS);
        if now_ts < grace_end {
            return Err(PulseError::PythResolutionRequired.into());
        }
    }

    let expiry_ts = market.expiry_ts;
    sync_dynamic_liquidity(&mut market, expiry_ts)?;
    accrue_funding(&mut market, expiry_ts)?;

    // Retire active net skew ONCE on ACTIVE -> RESOLVED transition so resolved sweeps never inflate global OI.
    let retired_skew = market.long_oi_e6.abs_diff(market.short_oi_e6);
    cfg.global_net_perp_oi_e6 = cfg
        .global_net_perp_oi_e6
        .checked_sub(retired_skew)
        .ok_or(PulseError::MathUnderflow)?;

    let p_final = if outcome == STATUS_RESOLVED_YES {
        FP_SCALE as u64
    } else {
        0
    };
    market.status = outcome;
    market.oracle_spot_e6 = settled_spot_e6;
    market.oracle_fair_prob_e9 = p_final;
    market.oracle_updated_ts = now_ts;
    market.last_prob_e9 = p_final;
    market.ewma_mark_prob_e9 = p_final;
    market.last_mark_ts = market.expiry_ts;
    market.unresolved_losing_oi_e6 = if outcome == STATUS_RESOLVED_YES {
        market.short_oi_e6
    } else {
        market.long_oi_e6
    };

    // Sweep any unused creator-escrowed settlement bounty into insurance vault so nothing is stranded.
    let swept_bounty = market.settlement_bounty_e6;
    if swept_bounty > 0 {
        cfg.insurance_vault_usdc = cfg
            .insurance_vault_usdc
            .checked_add(swept_bounty)
            .ok_or(PulseError::MathOverflow)?;
        market.settlement_bounty_e6 = 0;
    }

    cfg.save(config_pda)?;
    market.save(market_pda)?;

    ResolveEvent {
        magic: EVENT_MAGIC,
        kind: EVENT_KIND_RESOLVE,
        market_id: market.market_id,
        outcome,
        is_pyth: 0,
        settled_spot_e6,
        settled_conf_e6: 0,
        pyth_slot: 0,
        bounty_e6: 0,
        ts: now_ts,
    }
    .emit();

    msg!("PulsePM v2: Admin ResolveMarket id={} outcome={}", market.market_id, outcome);
    Ok(())
}

/// Tag 11: ClaimSettled
/// - Spot/LP claims ALWAYS succeed immediately (100% vault-isolated).
/// - Winning perp payouts require `market.unresolved_losing_oi_e6 == 0` (`LosersNotSwept`)
///   and apply O(1) pro-rata ADL haircut strictly to winning profits (never taxing collateral).
fn process_claim_settled(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let user = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;
    let user_pda = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;
    let spot_pda = next_account_info(acc_iter)?;
    let perp_pda_opt = acc_iter.next();

    require_signer(user)?;
    require_writable(config_pda)?;
    require_writable(user_pda)?;
    require_writable(market_pda)?;
    require_writable(spot_pda)?;

    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;

    let mut user_acct = UserAccount::load(user_pda, program_id)?;
    if user_acct.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_RESOLVED_YES && market.status != STATUS_RESOLVED_NO {
        return Err(PulseError::MarketNotResolved.into());
    }
    let resolved_yes = market.status == STATUS_RESOLVED_YES;

    let mut had_claimable = false;
    let mut total_payout: u64 = 0;

    // 1. Settle SpotPosition (winning shares + MasterChef sheltered USDC + LP reserves), 100% isolated.
    if spot_pda.data_len() > 0 {
        let mut spot = SpotPosition::load(spot_pda, program_id)?;
        if spot.market != market_pda.key.to_bytes() || spot.owner != user.key.to_bytes() {
            return Err(PulseError::AccountMismatch.into());
        }
        if spot.yes_shares_e6 > 0 || spot.no_shares_e6 > 0 || spot.lp_shares > 0 {
            had_claimable = true;

            let share_payout = if resolved_yes {
                spot.yes_shares_e6
            } else {
                spot.no_shares_e6
            };

            let mut lp_payout: u64 = 0;
            if spot.lp_shares > 0 && market.total_lp_shares > 0 {
                let is_last_lp = spot.lp_shares == market.total_lp_shares;

                let (dec_sh_usdc, dec_x, dec_sh_yes, dec_y, dec_sh_no) = if is_last_lp {
                    (
                        market.sheltered_usdc_e6,
                        market.x_yes_e6,
                        market.sheltered_yes_e6,
                        market.y_no_e6,
                        market.sheltered_no_e6,
                    )
                } else {
                    let pending_sh = compute_pending_sheltered_e6(&market, &spot)?;
                    let burn = spot.lp_shares as u128;
                    let total_lp = market.total_lp_shares as u128;
                    let dx = ((market.x_yes_e6 as u128)
                        .checked_mul(burn)
                        .ok_or(PulseError::MathOverflow)?
                        / total_lp) as u64;
                    let dsy = ((market.sheltered_yes_e6 as u128)
                        .checked_mul(burn)
                        .ok_or(PulseError::MathOverflow)?
                        / total_lp) as u64;
                    let dy = ((market.y_no_e6 as u128)
                        .checked_mul(burn)
                        .ok_or(PulseError::MathOverflow)?
                        / total_lp) as u64;
                    let dsn = ((market.sheltered_no_e6 as u128)
                        .checked_mul(burn)
                        .ok_or(PulseError::MathOverflow)?
                        / total_lp) as u64;
                    (pending_sh, dx, dsy, dy, dsn)
                };

                lp_payout = if resolved_yes {
                    dec_sh_usdc
                        .checked_add(dec_x)
                        .and_then(|v| v.checked_add(dec_sh_yes))
                        .ok_or(PulseError::MathOverflow)?
                } else {
                    dec_sh_usdc
                        .checked_add(dec_y)
                        .and_then(|v| v.checked_add(dec_sh_no))
                        .ok_or(PulseError::MathOverflow)?
                };

                market.sheltered_usdc_e6 -= dec_sh_usdc;
                market.x_yes_e6 -= dec_x;
                market.sheltered_yes_e6 -= dec_sh_yes;
                market.y_no_e6 -= dec_y;
                market.sheltered_no_e6 -= dec_sh_no;
                market.total_lp_shares -= spot.lp_shares;
            }

            let spot_total = share_payout
                .checked_add(lp_payout)
                .ok_or(PulseError::MathOverflow)?;
            if market.vault_usdc_e6 < spot_total {
                return Err(PulseError::InsufficientLiquidity.into());
            }
            market.vault_usdc_e6 -= spot_total;
            total_payout = total_payout
                .checked_add(spot_total)
                .ok_or(PulseError::MathOverflow)?;

            spot.yes_shares_e6 = 0;
            spot.no_shares_e6 = 0;
            spot.lp_shares = 0;
            spot.sheltered_debt_e6 = 0;
            spot.save(spot_pda)?;
        }
    } else {
        // Still validate expected Spot PDA address when uninitialized.
        let (expected_spot, _) = SpotPosition::pda(program_id, market_pda.key, user.key);
        if spot_pda.key != &expected_spot {
            return Err(PulseError::InvalidPda.into());
        }
    }

    // 2. Settle optional PerpPosition at P_final = 1.0 (YES) or 0.0 (NO).
    if let Some(perp_pda) = perp_pda_opt {
        if perp_pda.data_len() > 0 {
            require_writable(perp_pda)?;
            let mut pos = PerpPosition::load(perp_pda, program_id)?;
            if pos.market != market_pda.key.to_bytes() || pos.owner != user.key.to_bytes() {
                return Err(PulseError::AccountMismatch.into());
            }
            if pos.is_open == 1 {
                had_claimable = true;
                let p_final = if resolved_yes { FP_SCALE as u64 } else { 0 };

                if pos.size_e6 == 0 {
                    // Already swept solvent/funding-profitable loser: release preserved collateral cleanly.
                    let refund = pos.collateral_e6;
                    cfg.total_locked_perp_collateral_e6 = cfg
                        .total_locked_perp_collateral_e6
                        .saturating_sub(refund);
                    absorb_bad_debt_if_flat(&mut cfg);
                    total_payout = total_payout
                        .checked_add(refund)
                        .ok_or(PulseError::MathOverflow)?;
                    pos.is_open = 0;
                    pos.collateral_e6 = 0;
                    pos.entry_prob_e9 = 0;
                    pos.entry_cum_funding_e9 = 0;
                } else {
                    let is_winner = if resolved_yes {
                        pos.direction == DIR_LONG_YES
                    } else {
                        pos.direction == DIR_SHORT_YES
                    };

                    if !is_winner {
                        let old_coll = pos.collateral_e6;
                        let old_size = pos.size_e6;
                        let dir = pos.direction;
                        let (equity, _, _) =
                            compute_perp_equity(&pos, p_final, market.cum_funding_e9)?;

                        let perp_payout = if equity <= old_coll as i128 {
                            // Losing-side user self-settling at <= collateral: always allowed!
                            let (p, _, _) =
                                settle_perp_close(&mut pos, &mut market, &mut cfg, p_final, 0)?;
                            market.unresolved_losing_oi_e6 =
                                market.unresolved_losing_oi_e6.saturating_sub(old_size);
                            p
                        } else {
                            // Losing-direction trader whose positive funding makes them net profitable:
                            // wait until all other losers are swept and apply pro-rata bad_debt_e6 haircut.
                            if market.unresolved_losing_oi_e6 > old_size {
                                return Err(PulseError::LosersNotSwept.into());
                            }
                            let mut desired_profit =
                                u64::try_from(equity - (old_coll as i128))
                                    .map_err(|_| PulseError::MathOverflow)?;
                            let win_oi = if resolved_yes {
                                market.long_oi_e6
                            } else {
                                market.short_oi_e6
                            };
                            let total_profit_oi = (win_oi as u128)
                                .checked_add(old_size as u128)
                                .ok_or(PulseError::MathOverflow)?;
                            if cfg.bad_debt_e6 > 0 && total_profit_oi > 0 && desired_profit > 0 {
                                let debt_share = ceil_div_u64(
                                    (cfg.bad_debt_e6 as u128)
                                        .checked_mul(old_size as u128)
                                        .ok_or(PulseError::MathOverflow)?,
                                    total_profit_oi,
                                )?;
                                let haircut =
                                    desired_profit.min(debt_share).min(cfg.bad_debt_e6);
                                cfg.bad_debt_e6 -= haircut;
                                desired_profit -= haircut;
                            }
                            let actual_profit = desired_profit.min(cfg.insurance_vault_usdc);
                            cfg.insurance_vault_usdc -= actual_profit;
                            cfg.total_locked_perp_collateral_e6 = cfg
                                .total_locked_perp_collateral_e6
                                .saturating_sub(old_coll);
                            market.unresolved_losing_oi_e6 =
                                market.unresolved_losing_oi_e6.saturating_sub(old_size);
                            apply_market_oi_delta(&mut cfg, &mut market, dir, old_size, false)?;
                            absorb_bad_debt_if_flat(&mut cfg);

                            pos.realized_pnl_e6 = pos
                                .realized_pnl_e6
                                .saturating_add(actual_profit as i64);
                            pos.is_open = 0;
                            pos.size_e6 = 0;
                            pos.collateral_e6 = 0;
                            pos.entry_prob_e9 = 0;
                            pos.entry_cum_funding_e9 = 0;

                            old_coll
                                .checked_add(actual_profit)
                                .ok_or(PulseError::MathOverflow)?
                        };

                        total_payout = total_payout
                            .checked_add(perp_payout)
                            .ok_or(PulseError::MathOverflow)?;
                    } else {
                        // Winning-side perp claim requires all losing perps swept first!
                        if market.unresolved_losing_oi_e6 > 0 {
                            return Err(PulseError::LosersNotSwept.into());
                        }
                        let old_coll = pos.collateral_e6;
                        let old_size = pos.size_e6;
                        let dir = pos.direction;
                        let (equity, _, _) =
                            compute_perp_equity(&pos, p_final, market.cum_funding_e9)?;

                        let perp_payout = if equity <= old_coll as i128 {
                            // Breakeven or funding-reduced winning side: settle normally without collateral tax.
                            let (p, _, _) =
                                settle_perp_close(&mut pos, &mut market, &mut cfg, p_final, 0)?;
                            p
                        } else {
                            let mut desired_profit =
                                u64::try_from(equity - (old_coll as i128))
                                    .map_err(|_| PulseError::MathOverflow)?;
                            let win_oi = if resolved_yes {
                                market.long_oi_e6
                            } else {
                                market.short_oi_e6
                            };

                            // O(1) pro-rata ADL haircut applied STRICTLY to winning profit (never collateral).
                            if cfg.bad_debt_e6 > 0 && win_oi > 0 && desired_profit > 0 {
                                let debt_share = ceil_div_u64(
                                    (cfg.bad_debt_e6 as u128)
                                        .checked_mul(old_size as u128)
                                        .ok_or(PulseError::MathOverflow)?,
                                    win_oi as u128,
                                )?;
                                let haircut =
                                    desired_profit.min(debt_share).min(cfg.bad_debt_e6);
                                cfg.bad_debt_e6 -= haircut;
                                desired_profit -= haircut;
                            }

                            let actual_profit = desired_profit.min(cfg.insurance_vault_usdc);
                            cfg.insurance_vault_usdc -= actual_profit;
                            cfg.total_locked_perp_collateral_e6 = cfg
                                .total_locked_perp_collateral_e6
                                .saturating_sub(old_coll);
                            apply_market_oi_delta(&mut cfg, &mut market, dir, old_size, false)?;
                            absorb_bad_debt_if_flat(&mut cfg);

                            pos.realized_pnl_e6 = pos
                                .realized_pnl_e6
                                .saturating_add(actual_profit as i64);
                            pos.is_open = 0;
                            pos.size_e6 = 0;
                            pos.collateral_e6 = 0;
                            pos.entry_prob_e9 = 0;
                            pos.entry_cum_funding_e9 = 0;

                            old_coll
                                .checked_add(actual_profit)
                                .ok_or(PulseError::MathOverflow)?
                        };

                        total_payout = total_payout
                            .checked_add(perp_payout)
                            .ok_or(PulseError::MathOverflow)?;
                    }
                }
                pos.save(perp_pda)?;
            }
        } else {
            let (expected_perp, _) = PerpPosition::pda(program_id, market_pda.key, user.key);
            if perp_pda.key != &expected_perp {
                return Err(PulseError::InvalidPda.into());
            }
        }
    }

    if !had_claimable {
        return Err(PulseError::NothingToClaim.into());
    }

    user_acct.usdc_balance = user_acct
        .usdc_balance
        .checked_add(total_payout)
        .ok_or(PulseError::MathOverflow)?;

    cfg.save(config_pda)?;
    user_acct.save(user_pda)?;
    market.save(market_pda)?;
    Ok(())
}

/// Tag 12: MintMergeCompleteSet
/// - `is_mint == 1`: 0-fee 1 USDC -> 1 YES + 1 NO (frozen at expiry & when paused).
/// - `is_mint == 0`: 0-fee 1 YES + 1 NO -> 1 USDC (allowed post-expiry pre-resolution & when paused).
fn process_mint_merge_complete_set(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    is_mint: u8,
    amount_e6: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let user = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;
    let user_pda = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;
    let spot_pda = next_account_info(acc_iter)?;
    let system_prog = next_account_info(acc_iter)?;

    require_signer(user)?;
    require_writable(user_pda)?;
    require_writable(market_pda)?;
    require_writable(spot_pda)?;

    if is_mint > 1 {
        return Err(PulseError::InvalidParameter.into());
    }
    if amount_e6 == 0 {
        return Err(PulseError::ZeroAmount.into());
    }

    let cfg = ProtocolConfig::load(config_pda, program_id)?;

    let mut user_acct = UserAccount::load(user_pda, program_id)?;
    if user_acct.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;

    if is_mint == 1 {
        if cfg.paused != 0 {
            return Err(PulseError::ProtocolPaused.into());
        }
        if now_ts >= market.expiry_ts {
            return Err(PulseError::MarketExpired.into());
        }
        if user_acct.usdc_balance < amount_e6 {
            return Err(PulseError::InsufficientBalance.into());
        }

        let mut spot = load_or_create_spot(program_id, user, market_pda, spot_pda, system_prog)?;
        user_acct.usdc_balance -= amount_e6;
        market.vault_usdc_e6 = market
            .vault_usdc_e6
            .checked_add(amount_e6)
            .ok_or(PulseError::MathOverflow)?;
        spot.yes_shares_e6 = spot
            .yes_shares_e6
            .checked_add(amount_e6)
            .ok_or(PulseError::MathOverflow)?;
        spot.no_shares_e6 = spot
            .no_shares_e6
            .checked_add(amount_e6)
            .ok_or(PulseError::MathOverflow)?;

        user_acct.save(user_pda)?;
        market.save(market_pda)?;
        spot.save(spot_pda)?;
    } else {
        // Merge: risk-free exit allowed post-expiry (pre-resolution) and even when paused.
        let mut spot = SpotPosition::load(spot_pda, program_id)?;
        if spot.market != market_pda.key.to_bytes() || spot.owner != user.key.to_bytes() {
            return Err(PulseError::AccountMismatch.into());
        }
        if spot.yes_shares_e6 < amount_e6 || spot.no_shares_e6 < amount_e6 {
            return Err(PulseError::InsufficientShares.into());
        }
        if market.vault_usdc_e6 < amount_e6 {
            return Err(PulseError::InsufficientLiquidity.into());
        }

        spot.yes_shares_e6 -= amount_e6;
        spot.no_shares_e6 -= amount_e6;
        market.vault_usdc_e6 -= amount_e6;
        user_acct.usdc_balance = user_acct
            .usdc_balance
            .checked_add(amount_e6)
            .ok_or(PulseError::MathOverflow)?;

        user_acct.save(user_pda)?;
        market.save(market_pda)?;
        spot.save(spot_pda)?;
    }

    Ok(())
}

/// Tag 13: HarvestShelteredUsdc (Q40 MasterChef LP yield + LVR-sheltered USDC withdrawal, zero curve impact)
fn process_harvest_sheltered_usdc(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let user = next_account_info(acc_iter)?;
    let user_pda = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;
    let spot_pda = next_account_info(acc_iter)?;

    require_signer(user)?;
    require_writable(user_pda)?;
    require_writable(market_pda)?;
    require_writable(spot_pda)?;

    let mut user_acct = UserAccount::load(user_pda, program_id)?;
    if user_acct.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }

    let mut spot = SpotPosition::load(spot_pda, program_id)?;
    if spot.market != market_pda.key.to_bytes() || spot.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    sync_dynamic_liquidity(&mut market, now_ts)?;

    let harvested = harvest_pending_sheltered(&mut market, &mut spot, &mut user_acct)?;
    if harvested == 0 {
        return Err(PulseError::NothingToClaim.into());
    }

    user_acct.save(user_pda)?;
    market.save(market_pda)?;
    spot.save(spot_pda)?;
    msg!("PulsePM v2: HarvestShelteredUsdc amount={}", harvested);
    Ok(())
}

/// Tag 14: ResolveMarketPyth (permissionless zero-copy Pyth PriceUpdateV2 settlement + creator-escrowed bounty)
fn process_resolve_market_pyth(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let caller = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;
    let caller_user_pda = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;
    let pyth_price_update = next_account_info(acc_iter)?;
    let system_prog = next_account_info(acc_iter)?;

    require_signer(caller)?;
    require_writable(config_pda)?;
    require_writable(caller_user_pda)?;
    require_writable(market_pda)?;

    // Validate canonical config PDA (settlement remains permissionless even if paused).
    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }
    if market.pyth_feed_id == [0u8; 32] {
        return Err(PulseError::InvalidOracleAccount.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    let verified = load_verified_pyth_settlement(
        pyth_price_update,
        &market.pyth_feed_id,
        market.expiry_ts,
        now_ts,
    )?;

    let expiry_ts = market.expiry_ts;
    sync_dynamic_liquidity(&mut market, expiry_ts)?;
    accrue_funding(&mut market, expiry_ts)?;

    // Retire active net skew ONCE on ACTIVE -> RESOLVED transition so resolved sweeps never inflate global OI.
    let retired_skew = market.long_oi_e6.abs_diff(market.short_oi_e6);
    cfg.global_net_perp_oi_e6 = cfg
        .global_net_perp_oi_e6
        .checked_sub(retired_skew)
        .ok_or(PulseError::MathUnderflow)?;

    let outcome = if verified.price_e6 >= market.strike_price_e6 {
        STATUS_RESOLVED_YES
    } else {
        STATUS_RESOLVED_NO
    };
    let p_final = if outcome == STATUS_RESOLVED_YES {
        FP_SCALE as u64
    } else {
        0
    };

    market.status = outcome;
    market.oracle_spot_e6 = verified.price_e6;
    market.oracle_fair_prob_e9 = p_final;
    market.oracle_updated_ts = verified.publish_time;
    market.settled_pyth_conf_e6 = verified.conf_e6;
    market.settled_pyth_slot = verified.posted_slot;
    market.last_prob_e9 = p_final;
    market.ewma_mark_prob_e9 = p_final;
    market.last_mark_ts = market.expiry_ts;
    market.unresolved_losing_oi_e6 = if outcome == STATUS_RESOLVED_YES {
        market.short_oi_e6
    } else {
        market.long_oi_e6
    };

    let (expected_caller_user, _) = UserAccount::pda(program_id, caller.key);
    if caller_user_pda.key != &expected_caller_user {
        return Err(PulseError::InvalidPda.into());
    }
    let bounty = market.settlement_bounty_e6;
    if bounty > 0 {
        let mut caller_acct =
            load_or_create_user(program_id, caller, caller_user_pda, system_prog)?;
        caller_acct.usdc_balance = caller_acct
            .usdc_balance
            .checked_add(bounty)
            .ok_or(PulseError::MathOverflow)?;
        caller_acct.save(caller_user_pda)?;
        market.settlement_bounty_e6 = 0;
    }

    cfg.save(config_pda)?;
    market.save(market_pda)?;

    ResolveEvent {
        magic: EVENT_MAGIC,
        kind: EVENT_KIND_RESOLVE,
        market_id: market.market_id,
        outcome,
        is_pyth: 1,
        settled_spot_e6: verified.price_e6,
        settled_conf_e6: verified.conf_e6,
        pyth_slot: verified.posted_slot,
        bounty_e6: bounty,
        ts: now_ts,
    }
    .emit();

    msg!(
        "PulsePM v2: ResolveMarketPyth id={} price_e6={} outcome={} bounty={}",
        market.market_id,
        verified.price_e6,
        outcome,
        bounty
    );
    Ok(())
}

/// Tag 15: AdlDeleveragePerp (permissionless O(1) Auto-Deleveraging strictly on net-profitable heavy-side perps)
fn process_adl_deleverage_perp(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let keeper = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;
    let target_perp_pda = next_account_info(acc_iter)?;
    let target_user_pda = next_account_info(acc_iter)?;

    require_signer(keeper)?;
    require_writable(config_pda)?;
    require_writable(market_pda)?;
    require_writable(target_perp_pda)?;
    require_writable(target_user_pda)?;

    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;
    if !is_adl_active(&cfg) {
        return Err(PulseError::AdlNotTriggered.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    if now_ts >= market.expiry_ts {
        return Err(PulseError::MarketExpired.into());
    }

    let mut target_pos = PerpPosition::load(target_perp_pda, program_id)?;
    if target_pos.market != market_pda.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }
    if target_pos.is_open != 1 || target_pos.size_e6 == 0 {
        return Err(PulseError::PositionNotOpen.into());
    }

    // Account aliasing safety: only one UserAccount (`target_user_pda`) is loaded and verified.
    let mut target_user = UserAccount::load(target_user_pda, program_id)?;
    if target_user.owner != target_pos.owner {
        return Err(PulseError::AccountMismatch.into());
    }

    // Target must be on the heavier OI side (if skewed); when bad_debt == 0, skew must be non-zero.
    let old_skew = market.long_oi_e6.abs_diff(market.short_oi_e6);
    if market.long_oi_e6 > market.short_oi_e6 && target_pos.direction != DIR_LONG_YES {
        return Err(PulseError::PositionNotAdlEligible.into());
    }
    if market.short_oi_e6 > market.long_oi_e6 && target_pos.direction != DIR_SHORT_YES {
        return Err(PulseError::PositionNotAdlEligible.into());
    }
    if cfg.bad_debt_e6 == 0 && old_skew == 0 {
        return Err(PulseError::PositionNotAdlEligible.into());
    }

    sync_dynamic_liquidity(&mut market, now_ts)?;
    let ewma_mark = sync_ewma_mark_prob(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

    // Evaluate net profitability strictly BEFORE mutating state (never forgive unpaid funding!).
    let (_, raw_pnl, funding_pnl) =
        compute_perp_equity(&target_pos, ewma_mark, market.cum_funding_e9)?;
    let net_pnl = raw_pnl
        .checked_add(funding_pnl)
        .ok_or(PulseError::MathOverflow)?;
    if raw_pnl <= 0 || net_pnl <= 0 {
        return Err(PulseError::PositionNotAdlEligible.into());
    }

    let prob_diff = if target_pos.direction == DIR_LONG_YES {
        (ewma_mark as i128) - (target_pos.entry_prob_e9 as i128)
    } else {
        (target_pos.entry_prob_e9 as i128) - (ewma_mark as i128)
    };
    let old_coll = target_pos.collateral_e6;
    let old_size = target_pos.size_e6;
    let target_dir = target_pos.direction;
    let target_owner = target_pos.owner;

    let funding_loss = if funding_pnl < 0 {
        u64::try_from(
            funding_pnl
                .checked_neg()
                .ok_or(PulseError::MathOverflow)?,
        )
        .map_err(|_| PulseError::MathOverflow)?
    } else {
        0u64
    };

    let (close_size, payable_profit, debt_haircut, total_user_credit) = if funding_loss > old_coll {
        // Funding debt exceeds collateral: force full close (never flipping skew polarity when bad_debt == 0)
        // and settle unpaid_funding out of chunk_profit BEFORE any haircut or payout.
        if cfg.bad_debt_e6 == 0 && old_size > old_skew {
            return Err(PulseError::PositionNotAdlEligible.into());
        }
        let unpaid_funding = funding_loss - old_coll;
        let raw_profit = u64::try_from(raw_pnl).map_err(|_| PulseError::MathOverflow)?;
        let net_chunk_profit = raw_profit
            .checked_sub(unpaid_funding)
            .ok_or(PulseError::PositionNotAdlEligible)?;
        if net_chunk_profit == 0 {
            return Err(PulseError::PositionNotAdlEligible.into());
        }

        cfg.total_locked_perp_collateral_e6 = cfg
            .total_locked_perp_collateral_e6
            .checked_sub(old_coll)
            .ok_or(PulseError::MathUnderflow)?;
        cfg.insurance_vault_usdc = cfg
            .insurance_vault_usdc
            .checked_add(old_coll)
            .ok_or(PulseError::MathOverflow)?;

        let haircut = net_chunk_profit.min(cfg.bad_debt_e6);
        cfg.bad_debt_e6 -= haircut;
        let profit_after_debt = net_chunk_profit - haircut;
        let paid_profit = profit_after_debt.min(cfg.insurance_vault_usdc);
        cfg.insurance_vault_usdc -= paid_profit;

        target_pos.realized_pnl_e6 = target_pos
            .realized_pnl_e6
            .saturating_sub(old_coll as i64)
            .saturating_add(paid_profit as i64);
        target_pos.is_open = 0;
        target_pos.size_e6 = 0;
        target_pos.collateral_e6 = 0;
        target_pos.entry_prob_e9 = 0;
        target_pos.entry_cum_funding_e9 = 0;

        (old_size, paid_profit, haircut, paid_profit)
    } else {
        let funding_gain = if funding_pnl > 0 {
            (funding_pnl as u64).min(cfg.insurance_vault_usdc)
        } else {
            0u64
        };
        let post_funding_coll = if funding_gain > 0 {
            old_coll
                .checked_add(funding_gain)
                .ok_or(PulseError::MathOverflow)?
        } else {
            old_coll - funding_loss
        };

        let min_double = MIN_PERP_COLLATERAL_E6
            .checked_mul(2)
            .ok_or(PulseError::MathOverflow)?;
        let max_close = if cfg.bad_debt_e6 == 0 {
            old_skew.min(old_size)
        } else {
            old_size
        };
        if max_close == 0 {
            return Err(PulseError::PositionNotAdlEligible.into());
        }

        let close_sz = if old_size <= min_double || post_funding_coll < min_double {
            if max_close == old_size {
                old_size
            } else {
                let max_safe = old_size
                    .saturating_sub(MIN_PERP_COLLATERAL_E6)
                    .min(max_close);
                if max_safe == 0 {
                    return Err(PulseError::PositionNotAdlEligible.into());
                }
                let cand_coll_rel = ((post_funding_coll as u128)
                    .checked_mul(max_safe as u128)
                    .ok_or(PulseError::MathOverflow)?
                    / (old_size as u128)) as u64;
                if post_funding_coll.saturating_sub(cand_coll_rel) < MIN_PERP_COLLATERAL_E6 {
                    return Err(PulseError::PositionNotAdlEligible.into());
                }
                max_safe
            }
        } else {
            (old_size / 2).min(max_close)
        };

        let chunk_profit_i128 = div_floor_i128(
            (close_sz as i128)
                .checked_mul(prob_diff)
                .ok_or(PulseError::MathOverflow)?,
            FP_SCALE,
        )?;
        if chunk_profit_i128 <= 0 {
            return Err(PulseError::PositionNotAdlEligible.into());
        }
        let chunk_profit = u64::try_from(chunk_profit_i128).map_err(|_| PulseError::MathOverflow)?;

        // Settle funding against actual collateral & insurance without minting phantom collateral.
        if funding_gain > 0 {
            cfg.insurance_vault_usdc -= funding_gain;
            cfg.total_locked_perp_collateral_e6 = cfg
                .total_locked_perp_collateral_e6
                .checked_add(funding_gain)
                .ok_or(PulseError::MathOverflow)?;
            target_pos.realized_pnl_e6 = target_pos
                .realized_pnl_e6
                .saturating_add(funding_gain as i64);
        } else if funding_loss > 0 {
            cfg.total_locked_perp_collateral_e6 = cfg
                .total_locked_perp_collateral_e6
                .checked_sub(funding_loss)
                .ok_or(PulseError::MathUnderflow)?;
            cfg.insurance_vault_usdc = cfg
                .insurance_vault_usdc
                .checked_add(funding_loss)
                .ok_or(PulseError::MathOverflow)?;
            target_pos.realized_pnl_e6 = target_pos
                .realized_pnl_e6
                .saturating_sub(funding_loss as i64);
        }
        target_pos.collateral_e6 = post_funding_coll;
        target_pos.entry_cum_funding_e9 = market.cum_funding_e9;

        let coll_release = if close_sz == old_size {
            post_funding_coll
        } else {
            ((post_funding_coll as u128)
                .checked_mul(close_sz as u128)
                .ok_or(PulseError::MathOverflow)?
                / (old_size as u128)) as u64
        };

        // Apply bad-debt haircut & insurance solvency cap STRICTLY to excess profit (NEVER tax collateral!).
        let haircut = chunk_profit.min(cfg.bad_debt_e6);
        cfg.bad_debt_e6 -= haircut;
        let profit_after_debt = chunk_profit - haircut;
        let paid_profit = profit_after_debt.min(cfg.insurance_vault_usdc);
        cfg.insurance_vault_usdc -= paid_profit;

        let credit = coll_release
            .checked_add(paid_profit)
            .ok_or(PulseError::MathOverflow)?;
        cfg.total_locked_perp_collateral_e6 = cfg
            .total_locked_perp_collateral_e6
            .saturating_sub(coll_release);

        target_pos.size_e6 -= close_sz;
        target_pos.collateral_e6 -= coll_release;
        target_pos.realized_pnl_e6 = target_pos
            .realized_pnl_e6
            .saturating_add(paid_profit as i64);
        if target_pos.size_e6 == 0 {
            target_pos.is_open = 0;
            target_pos.entry_prob_e9 = 0;
            target_pos.entry_cum_funding_e9 = 0;
        }

        (close_sz, paid_profit, haircut, credit)
    };

    apply_market_oi_delta(&mut cfg, &mut market, target_dir, close_size, false)?;
    absorb_bad_debt_if_flat(&mut cfg);

    target_pos.adl_count = target_pos.adl_count.saturating_add(1);
    target_user.usdc_balance = target_user
        .usdc_balance
        .checked_add(total_user_credit)
        .ok_or(PulseError::MathOverflow)?;
    target_user.total_adl_events = target_user
        .total_adl_events
        .checked_add(1)
        .ok_or(PulseError::MathOverflow)?;
    market.total_perp_trades = market.total_perp_trades.saturating_add(1);
    market.last_trade_ts = now_ts;

    cfg.save(config_pda)?;
    market.save(market_pda)?;
    target_pos.save(target_perp_pda)?;
    target_user.save(target_user_pda)?;

    PerpEvent {
        magic: EVENT_MAGIC,
        kind: EVENT_KIND_PERP,
        market_id: market.market_id,
        trader: target_owner,
        action_dir: PerpEvent::pack_action_dir(PERP_ACTION_ADL, target_dir),
        size_delta_e6: close_size,
        fill_prob_e9: ewma_mark,
        ewma_prob_e9: ewma_mark,
        pnl_or_bounty_e6: payable_profit as i64,
        ts: now_ts,
    }
    .emit();

    msg!(
        "PulsePM v2: AdlDeleveragePerp closed={} paid_profit={} haircut={}",
        close_size,
        payable_profit,
        debt_haircut
    );
    Ok(())
}

/// Tag 16: SetProtocolPaused (admin pause toggle; unpausing 1 -> 0 absorbs stranded bad debt from surplus insurance)
fn process_set_protocol_paused(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    paused: u8,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let admin = next_account_info(acc_iter)?;
    let config_pda = next_account_info(acc_iter)?;

    require_signer(admin)?;
    require_writable(config_pda)?;

    if paused > 1 {
        return Err(PulseError::InvalidParameter.into());
    }

    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;
    if admin.key.to_bytes() != cfg.admin {
        return Err(PulseError::Unauthorized.into());
    }

    // Explicit admin recovery unpause (1 -> 0): absorb stranded bad debt from surplus insurance above ADL threshold.
    if cfg.paused == 1 && paused == 0 && cfg.bad_debt_e6 > 0 {
        let surplus = cfg
            .insurance_vault_usdc
            .saturating_sub(cfg.adl_threshold_usdc);
        let absorb = cfg.bad_debt_e6.min(surplus);
        cfg.insurance_vault_usdc -= absorb;
        cfg.bad_debt_e6 -= absorb;
    }

    cfg.paused = paused;
    cfg.save(config_pda)?;
    msg!("PulsePM v2: SetProtocolPaused paused={}", paused);
    Ok(())
}
