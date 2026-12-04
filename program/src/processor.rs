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
    instruction::PulseInstruction,
    pm_amm_math::{
        ceil_div_u64, compute_dynamic_l_target, inv_cdf_e9, quote_buy_no, quote_buy_yes,
        quote_sell_no, quote_sell_yes, reserves_from_z_l, FP_SCALE, PROB_MAX_E9, PROB_MIN_E9,
    },
    state::{
        Market, PerpPosition, ProtocolConfig, SpotPosition, UserAccount, DIR_LONG_YES,
        DIR_SHORT_YES, INITIAL_INSURANCE_RESERVE_E6, MAX_FAUCET_PER_CALL_E6, MIN_ACTIVE_L_E6,
        MIN_INITIAL_L0_E6, MIN_PERP_COLLATERAL_E6, OUTCOME_NO, OUTCOME_YES, SEED_CONFIG,
        SEED_MARKET, SEED_PERP, SEED_SPOT, SEED_USER, STATUS_ACTIVE, STATUS_RESOLVED_NO,
        STATUS_RESOLVED_YES, TAG_CONFIG, TAG_MARKET, TAG_PERP, TAG_SPOT, TAG_USER,
    },
};

/// Max funding rate: ±50 bps / hour = ±5_000_000 at 1e9 scale per 3600 seconds.
pub const MAX_FUNDING_RATE_E9_PER_HOUR: i128 = 5_000_000;
/// Minimum freshness interval for permissionless non-authority oracle telemetry updates (seconds).
pub const ORACLE_KEEPER_COOLDOWN_SECS: i64 = 5;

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
        } => process_init_config(
            program_id,
            accounts,
            swap_fee_bps,
            perp_fee_bps,
            max_leverage_x,
            maintenance_margin_bps,
            liquidation_bounty_bps,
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
        } => process_open_or_modify_perp(
            program_id,
            accounts,
            direction,
            collateral_e6,
            leverage_bps,
        ),
        PulseInstruction::ClosePerp => process_close_perp(program_id, accounts),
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

/// Floor division for signed `i128` with positive denominator `den > 0`.
/// Conservatively rounds down so trader PnL / funding calculations never over-credit.
#[inline]
fn div_floor_i128(num: i128, den: i128) -> Result<i128, ProgramError> {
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

/// Dynamically decay `L(t) = L_0 * sqrt(tau / T_total)` at constant `z` (zero price impact).
/// Withdraws matched complete sets into `sheltered_usdc_e6` (immune to expiry LVR)
/// and records unmatched residual outcome tokens in `sheltered_yes_e6` / `sheltered_no_e6`.
pub fn sync_dynamic_liquidity(market: &mut Market, now_ts: i64) -> ProgramResult {
    if market.status != STATUS_ACTIVE || market.l_active_e6 == 0 {
        return Ok(());
    }
    let l_target = compute_dynamic_l_target(
        market.l0_e6,
        market.open_ts,
        market.expiry_ts,
        market.min_tau_secs,
        now_ts,
    )?;

    if l_target >= market.l_active_e6 {
        return Ok(());
    }

    let l_old = market.l_active_e6 as u128;
    let l_new = l_target as u128;

    let x_new = ((market.x_yes_e6 as u128)
        .checked_mul(l_new)
        .ok_or(PulseError::MathOverflow)?
        / l_old) as u64;
    let y_new = ((market.y_no_e6 as u128)
        .checked_mul(l_new)
        .ok_or(PulseError::MathOverflow)?
        / l_old) as u64;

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
    market.sheltered_usdc_e6 = market
        .sheltered_usdc_e6
        .checked_add(matched)
        .ok_or(PulseError::MathOverflow)?;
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
        market.sheltered_usdc_e6 = market
            .sheltered_usdc_e6
            .checked_add(mergeable)
            .ok_or(PulseError::MathOverflow)?;
    }

    Ok(())
}

/// Accrue OI-skew funding into `market.cum_funding_e9` (capped at ±50 bps/hour).
pub fn accrue_funding(market: &mut Market, now_ts: i64) -> ProgramResult {
    if now_ts <= market.last_funding_ts {
        return Ok(());
    }
    let dt = now_ts
        .checked_sub(market.last_funding_ts)
        .ok_or(PulseError::MathUnderflow)? as i128;
    market.last_funding_ts = now_ts;

    if market.status != STATUS_ACTIVE {
        return Ok(());
    }
    let oi_diff = (market.long_oi_e6 as i128) - (market.short_oi_e6 as i128);
    if oi_diff == 0 {
        return Ok(());
    }

    let denom = (market.l_active_e6.max(1)) as i128;
    // skew_e9 in [-1e9, +1e9]
    let raw_skew = oi_diff
        .checked_mul(FP_SCALE)
        .ok_or(PulseError::MathOverflow)?
        / denom;
    let skew_e9 = raw_skew.clamp(-FP_SCALE, FP_SCALE);

    // rate_per_hour_e9 = skew_e9 * MAX_FUNDING_RATE_E9_PER_HOUR / 1e9
    let rate_per_hour_e9 = skew_e9
        .checked_mul(MAX_FUNDING_RATE_E9_PER_HOUR)
        .ok_or(PulseError::MathOverflow)?
        / FP_SCALE;

    // delta_funding_e9 = rate_per_hour_e9 * dt / 3600
    let delta_funding_e9 = rate_per_hour_e9
        .checked_mul(dt)
        .ok_or(PulseError::MathOverflow)?
        / 3600;

    market.cum_funding_e9 = market
        .cum_funding_e9
        .checked_add(delta_funding_e9)
        .ok_or(PulseError::MathOverflow)?;
    Ok(())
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
        size.checked_mul(prob_diff).ok_or(PulseError::MathOverflow)?,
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

/// Helper: load or initialize `SpotPosition` PDA for `(market, user)`.
fn load_or_create_spot<'a>(
    program_id: &Pubkey,
    payer: &AccountInfo<'a>,
    market_pda: &AccountInfo<'a>,
    spot_pda: &AccountInfo<'a>,
    system_prog: &AccountInfo<'a>,
) -> Result<SpotPosition, ProgramError> {
    let (expected_spot, bump) = SpotPosition::pda(program_id, market_pda.key, payer.key);
    if spot_pda.key != &expected_spot {
        return Err(PulseError::InvalidPda.into());
    }
    if spot_pda.data_len() == 0 {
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
fn process_init_config(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    swap_fee_bps: u16,
    perp_fee_bps: u16,
    max_leverage_x: u8,
    maintenance_margin_bps: u16,
    liquidation_bounty_bps: u16,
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
    if maintenance_margin_bps < 100 || maintenance_margin_bps >= init_margin_bps {
        return Err(PulseError::InvalidParameter.into());
    }
    if liquidation_bounty_bps > maintenance_margin_bps {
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
        swap_fee_bps,
        perp_fee_bps,
        max_leverage_x,
        maintenance_margin_bps,
        liquidation_bounty_bps,
        bump,
    };
    cfg.save(config_pda)?;
    msg!("PulsePM: InitConfig complete");
    Ok(())
}

/// Tag 1: InitAndFaucet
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

    let (expected_user, bump) = UserAccount::pda(program_id, user.key);
    if user_pda.key != &expected_user {
        return Err(PulseError::InvalidPda.into());
    }

    let mut acct = if user_pda.data_len() == 0 {
        create_pda_account(
            user,
            user_pda,
            system_prog,
            program_id,
            UserAccount::LEN,
            &[SEED_USER, user.key.as_ref(), &[bump]],
        )?;
        UserAccount {
            tag: TAG_USER,
            owner: user.key.to_bytes(),
            usdc_balance: 0,
            total_faucet_claimed: 0,
            total_trades: 0,
            total_liquidations: 0,
            bump,
        }
    } else {
        let loaded = UserAccount::load(user_pda, program_id)?;
        if loaded.owner != user.key.to_bytes() {
            return Err(PulseError::AccountMismatch.into());
        }
        loaded
    };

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

    let (expected_config, _) = ProtocolConfig::pda(program_id);
    if config_pda.key != &expected_config {
        return Err(PulseError::InvalidPda.into());
    }
    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;

    let (expected_user, _) = UserAccount::pda(program_id, authority.key);
    if user_pda.key != &expected_user {
        return Err(PulseError::InvalidPda.into());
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
    if initial_l0_e6 < MIN_INITIAL_L0_E6 {
        return Err(PulseError::InvalidParameter.into());
    }
    if initial_prob_e9 < PROB_MIN_E9 || initial_prob_e9 > PROB_MAX_E9 {
        return Err(PulseError::ProbabilityOutOfBounds.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    if expiry_ts <= now_ts {
        return Err(PulseError::InvalidParameter.into());
    }
    let duration = expiry_ts
        .checked_sub(now_ts)
        .ok_or(PulseError::MathUnderflow)?;
    if min_tau_secs < 60 || min_tau_secs > duration {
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
    // Charge worst-case 1:1 complete-set backing deposit = max(x0, y0) so
    // vault_usdc_e6 == sheltered_usdc_e6 + TOTAL_YES == sheltered_usdc_e6 + TOTAL_NO holds strictly!
    let z0 = inv_cdf_e9(initial_prob_e9)?;
    let (x0, y0) = reserves_from_z_l(z0, initial_l0_e6)?;
    let deposit = x0.max(y0);
    if deposit == 0 {
        return Err(PulseError::InvalidParameter.into());
    }
    if user_acct.usdc_balance < deposit {
        return Err(PulseError::InsufficientBalance.into());
    }
    user_acct.usdc_balance -= deposit;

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
    msg!("PulsePM: CreateMarket id={}", market_id);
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

    let (expected_config, _) = ProtocolConfig::pda(program_id);
    if config_pda.key != &expected_config {
        return Err(PulseError::InvalidPda.into());
    }
    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;

    let (expected_user, _) = UserAccount::pda(program_id, user.key);
    if user_pda.key != &expected_user {
        return Err(PulseError::InvalidPda.into());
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
    sync_dynamic_liquidity(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

    let mut spot = if is_buy == 1 {
        load_or_create_spot(program_id, user, market_pda, spot_pda, system_prog)?
    } else {
        let (expected_spot, _) = SpotPosition::pda(program_id, market_pda.key, user.key);
        if spot_pda.key != &expected_spot {
            return Err(PulseError::InvalidPda.into());
        }
        let s = SpotPosition::load(spot_pda, program_id)?;
        if s.market != market_pda.key.to_bytes() || s.owner != user.key.to_bytes() {
            return Err(PulseError::AccountMismatch.into());
        }
        s
    };

    if is_buy == 1 {
        if user_acct.usdc_balance < amount_in_e6 {
            return Err(PulseError::InsufficientBalance.into());
        }
        let total_fee = ceil_div_u64(
            (amount_in_e6 as u128)
                .checked_mul(cfg.swap_fee_bps as u128)
                .ok_or(PulseError::MathOverflow)?,
            10_000,
        )?;
        let protocol_fee = ((total_fee as u128) * 20 / 100) as u64;
        let lp_fee = total_fee
            .checked_sub(protocol_fee)
            .ok_or(PulseError::MathUnderflow)?;
        let net_in = amount_in_e6
            .checked_sub(total_fee)
            .ok_or(PulseError::MathUnderflow)?;
        if net_in == 0 {
            return Err(PulseError::ZeroAmount.into());
        }

        let quote = if outcome == OUTCOME_YES {
            quote_buy_yes(market.x_yes_e6, market.y_no_e6, market.l_active_e6, net_in)?
        } else {
            quote_buy_no(market.x_yes_e6, market.y_no_e6, market.l_active_e6, net_in)?
        };
        if quote.amount_out_e6 < min_amount_out_e6 {
            return Err(PulseError::SlippageExceeded.into());
        }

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
        market.sheltered_usdc_e6 = market
            .sheltered_usdc_e6
            .checked_add(lp_fee)
            .ok_or(PulseError::MathOverflow)?;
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
    } else {
        // Sell shares for USDC (O(1) closed-form)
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
        let total_fee = ceil_div_u64(
            (gross_usdc as u128)
                .checked_mul(cfg.swap_fee_bps as u128)
                .ok_or(PulseError::MathOverflow)?,
            10_000,
        )?;
        let protocol_fee = ((total_fee as u128) * 20 / 100) as u64;
        let lp_fee = total_fee
            .checked_sub(protocol_fee)
            .ok_or(PulseError::MathUnderflow)?;
        let net_usdc = gross_usdc
            .checked_sub(total_fee)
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
        market.sheltered_usdc_e6 = market
            .sheltered_usdc_e6
            .checked_add(lp_fee)
            .ok_or(PulseError::MathOverflow)?;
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
    }

    user_acct.total_trades = user_acct
        .total_trades
        .checked_add(1)
        .ok_or(PulseError::MathOverflow)?;

    cfg.save(config_pda)?;
    user_acct.save(user_pda)?;
    market.save(market_pda)?;
    spot.save(spot_pda)?;
    Ok(())
}

/// Tag 4: AddLiquidity
fn process_add_liquidity(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    usdc_amount_e6: u64,
    min_lp_shares: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let user = next_account_info(acc_iter)?;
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

    let (expected_user, _) = UserAccount::pda(program_id, user.key);
    if user_pda.key != &expected_user {
        return Err(PulseError::InvalidPda.into());
    }
    let mut user_acct = UserAccount::load(user_pda, program_id)?;
    if user_acct.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }
    if user_acct.usdc_balance < usdc_amount_e6 {
        return Err(PulseError::InsufficientBalance.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }
    if market.total_lp_shares == 0 {
        return Err(PulseError::InsufficientLiquidity.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    sync_dynamic_liquidity(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

    let mut spot = load_or_create_spot(program_id, user, market_pda, spot_pda, system_prog)?;

    let pool_yes = (market.x_yes_e6 as u128)
        .checked_add(market.sheltered_yes_e6 as u128)
        .ok_or(PulseError::MathOverflow)?;
    let pool_no = (market.y_no_e6 as u128)
        .checked_add(market.sheltered_no_e6 as u128)
        .ok_or(PulseError::MathOverflow)?;
    let max_side = pool_yes.max(pool_no);
    let pool_max_cost = (market.sheltered_usdc_e6 as u128)
        .checked_add(max_side)
        .ok_or(PulseError::MathOverflow)?;
    if pool_max_cost == 0 || max_side == 0 {
        return Err(PulseError::InsufficientLiquidity.into());
    }

    let deposit = usdc_amount_e6 as u128;
    let add_sh_usdc = ((market.sheltered_usdc_e6 as u128)
        .checked_mul(deposit)
        .ok_or(PulseError::MathOverflow)?
        / pool_max_cost) as u64;
    let add_sets = usdc_amount_e6
        .checked_sub(add_sh_usdc)
        .ok_or(PulseError::MathUnderflow)?;
    let add_sets_u128 = add_sets as u128;

    // Pro-rata scaling of active + sheltered reserves (zero price impact, zero dilution).
    let add_x = ((market.x_yes_e6 as u128)
        .checked_mul(add_sets_u128)
        .ok_or(PulseError::MathOverflow)?
        / max_side) as u64;
    let add_y = ((market.y_no_e6 as u128)
        .checked_mul(add_sets_u128)
        .ok_or(PulseError::MathOverflow)?
        / max_side) as u64;
    let add_sh_yes = ((market.sheltered_yes_e6 as u128)
        .checked_mul(add_sets_u128)
        .ok_or(PulseError::MathOverflow)?
        / max_side) as u64;
    let add_sh_no = ((market.sheltered_no_e6 as u128)
        .checked_mul(add_sets_u128)
        .ok_or(PulseError::MathOverflow)?
        / max_side) as u64;
    let add_l_active = ((market.l_active_e6 as u128)
        .checked_mul(add_sets_u128)
        .ok_or(PulseError::MathOverflow)?
        / max_side) as u64;
    let add_l0 = ((market.l0_e6 as u128)
        .checked_mul(add_sets_u128)
        .ok_or(PulseError::MathOverflow)?
        / max_side) as u64;

    let lp_by_sets = ((market.total_lp_shares as u128)
        .checked_mul(add_sets_u128)
        .ok_or(PulseError::MathOverflow)?
        / max_side) as u64;
    let lp_by_cost = ((market.total_lp_shares as u128)
        .checked_mul(deposit)
        .ok_or(PulseError::MathOverflow)?
        / pool_max_cost) as u64;
    let minted_lp = lp_by_sets.min(lp_by_cost);
    if minted_lp == 0 || minted_lp < min_lp_shares {
        return Err(PulseError::SlippageExceeded.into());
    }

    // Leftover outcome tokens from single-sided USDC complete-set minting returned to depositor
    // (any matched rounding dust stays in sheltered_usdc_e6 favoring the pool).
    let raw_rem_yes = add_sets
        .checked_sub(add_x.checked_add(add_sh_yes).ok_or(PulseError::MathOverflow)?)
        .ok_or(PulseError::MathUnderflow)?;
    let raw_rem_no = add_sets
        .checked_sub(add_y.checked_add(add_sh_no).ok_or(PulseError::MathOverflow)?)
        .ok_or(PulseError::MathUnderflow)?;
    let dust_matched = raw_rem_yes.min(raw_rem_no);
    let user_rem_yes = raw_rem_yes - dust_matched;
    let user_rem_no = raw_rem_no - dust_matched;

    user_acct.usdc_balance -= usdc_amount_e6;
    market.vault_usdc_e6 = market
        .vault_usdc_e6
        .checked_add(usdc_amount_e6)
        .ok_or(PulseError::MathOverflow)?;
    market.sheltered_usdc_e6 = market
        .sheltered_usdc_e6
        .checked_add(add_sh_usdc)
        .and_then(|v| v.checked_add(dust_matched))
        .ok_or(PulseError::MathOverflow)?;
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

    user_acct.save(user_pda)?;
    market.save(market_pda)?;
    spot.save(spot_pda)?;
    Ok(())
}

/// Tag 5: RemoveLiquidity
fn process_remove_liquidity(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    lp_shares_burn: u64,
    min_usdc_out_e6: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let user = next_account_info(acc_iter)?;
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

    let (expected_user, _) = UserAccount::pda(program_id, user.key);
    if user_pda.key != &expected_user {
        return Err(PulseError::InvalidPda.into());
    }
    let mut user_acct = UserAccount::load(user_pda, program_id)?;
    if user_acct.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }

    let (expected_spot, _) = SpotPosition::pda(program_id, market_pda.key, user.key);
    if spot_pda.key != &expected_spot {
        return Err(PulseError::InvalidPda.into());
    }
    let mut spot = SpotPosition::load(spot_pda, program_id)?;
    if spot.market != market_pda.key.to_bytes() || spot.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }
    if spot.lp_shares < lp_shares_burn || lp_shares_burn >= market.total_lp_shares {
        return Err(PulseError::InsufficientLiquidity.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    sync_dynamic_liquidity(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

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
    let out_sh_usdc = ((market.sheltered_usdc_e6 as u128)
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
    let sub_l_active = ((market.l_active_e6 as u128)
        .checked_mul(burn)
        .ok_or(PulseError::MathOverflow)?
        / total_lp) as u64;
    let sub_l0 = ((market.l0_e6 as u128)
        .checked_mul(burn)
        .ok_or(PulseError::MathOverflow)?
        / total_lp) as u64;

    if market.l_active_e6.saturating_sub(sub_l_active) < MIN_ACTIVE_L_E6 {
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
    let total_usdc_out = out_sh_usdc
        .checked_add(merged_usdc)
        .ok_or(PulseError::MathOverflow)?;

    if total_usdc_out < min_usdc_out_e6 {
        return Err(PulseError::SlippageExceeded.into());
    }
    if market.vault_usdc_e6 < total_usdc_out {
        return Err(PulseError::InsufficientLiquidity.into());
    }

    market.x_yes_e6 -= out_x;
    market.y_no_e6 -= out_y;
    market.sheltered_usdc_e6 -= out_sh_usdc;
    market.sheltered_yes_e6 -= out_sh_yes;
    market.sheltered_no_e6 -= out_sh_no;
    market.l_active_e6 -= sub_l_active;
    market.l0_e6 -= sub_l0;
    market.total_lp_shares -= lp_shares_burn;
    market.vault_usdc_e6 -= total_usdc_out;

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
        .checked_add(total_usdc_out)
        .ok_or(PulseError::MathOverflow)?;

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

    let (expected_config, _) = ProtocolConfig::pda(program_id);
    if config_pda.key != &expected_config {
        return Err(PulseError::InvalidPda.into());
    }
    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;

    let max_lev_bps = (cfg.max_leverage_x as u32)
        .checked_mul(10_000)
        .ok_or(PulseError::MathOverflow)?;
    if leverage_bps < 10_000 || leverage_bps > max_lev_bps {
        return Err(PulseError::InvalidLeverage.into());
    }

    let (expected_user, _) = UserAccount::pda(program_id, user.key);
    if user_pda.key != &expected_user {
        return Err(PulseError::InvalidPda.into());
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
    sync_dynamic_liquidity(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

    let (expected_perp, bump) = PerpPosition::pda(program_id, market_pda.key, user.key);
    if perp_pda.key != &expected_perp {
        return Err(PulseError::InvalidPda.into());
    }

    let mut pos = if perp_pda.data_len() == 0 {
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
            bump,
        }
    } else {
        let loaded = PerpPosition::load(perp_pda, program_id)?;
        if loaded.market != market_pda.key.to_bytes() || loaded.owner != user.key.to_bytes() {
            return Err(PulseError::AccountMismatch.into());
        }
        loaded
    };

    let add_size_u128 = (collateral_e6 as u128)
        .checked_mul(leverage_bps as u128)
        .ok_or(PulseError::MathOverflow)?
        / 10_000;
    let add_size = u64::try_from(add_size_u128).map_err(|_| PulseError::MathOverflow)?;
    if add_size == 0 {
        return Err(PulseError::ZeroAmount.into());
    }

    let fee_e6 = ceil_div_u64(
        (add_size as u128)
            .checked_mul(cfg.perp_fee_bps as u128)
            .ok_or(PulseError::MathOverflow)?,
        10_000,
    )?;
    let total_debit = collateral_e6
        .checked_add(fee_e6)
        .ok_or(PulseError::MathOverflow)?;
    if user_acct.usdc_balance < total_debit {
        return Err(PulseError::InsufficientBalance.into());
    }

    let mark_prob = market.last_prob_e9;

    if pos.is_open == 0 {
        pos.is_open = 1;
        pos.direction = direction;
        pos.size_e6 = add_size;
        pos.entry_prob_e9 = mark_prob;
        pos.collateral_e6 = collateral_e6;
        pos.entry_cum_funding_e9 = market.cum_funding_e9;
        pos.opened_ts = now_ts;
    } else {
        if pos.direction != direction {
            return Err(PulseError::PositionAlreadyOpen.into());
        }
        // Settle accrued funding on existing size cleanly with insurance vault conservation.
        let (_, _, funding_pnl) = compute_perp_equity(&pos, mark_prob, market.cum_funding_e9)?;
        let adjusted_old_coll = if funding_pnl >= 0 {
            let gain = (funding_pnl as u64).min(cfg.insurance_vault_usdc);
            cfg.insurance_vault_usdc -= gain;
            pos.collateral_e6
                .checked_add(gain)
                .ok_or(PulseError::MathOverflow)?
        } else {
            let neg_pnl = funding_pnl
                .checked_neg()
                .ok_or(PulseError::MathOverflow)?;
            let loss = u64::try_from(neg_pnl).map_err(|_| PulseError::MathOverflow)?;
            let paid = loss.min(pos.collateral_e6);
            cfg.insurance_vault_usdc = cfg
                .insurance_vault_usdc
                .checked_add(paid)
                .ok_or(PulseError::MathOverflow)?;
            pos.collateral_e6 - paid
        };

        let new_size = pos
            .size_e6
            .checked_add(add_size)
            .ok_or(PulseError::MathOverflow)?;
        let weighted_num = (pos.size_e6 as u128)
            .checked_mul(pos.entry_prob_e9 as u128)
            .and_then(|a| {
                (add_size as u128)
                    .checked_mul(mark_prob as u128)
                    .and_then(|b| a.checked_add(b))
            })
            .ok_or(PulseError::MathOverflow)?;
        let new_entry = (weighted_num / (new_size as u128)) as u64;

        pos.size_e6 = new_size;
        pos.entry_prob_e9 = new_entry;
        pos.collateral_e6 = adjusted_old_coll
            .checked_add(collateral_e6)
            .ok_or(PulseError::MathOverflow)?;
        pos.entry_cum_funding_e9 = market.cum_funding_e9;

        // Post-modification health check: must be strictly above maintenance margin.
        let (post_eq, _, _) = compute_perp_equity(&pos, mark_prob, market.cum_funding_e9)?;
        let maint_req = compute_maint_margin_e6(pos.size_e6, cfg.maintenance_margin_bps)?;
        if post_eq <= maint_req {
            return Err(PulseError::InsufficientBalance.into());
        }
    }

    user_acct.usdc_balance -= total_debit;
    cfg.insurance_vault_usdc = cfg
        .insurance_vault_usdc
        .checked_add(fee_e6)
        .ok_or(PulseError::MathOverflow)?;

    if direction == DIR_LONG_YES {
        market.long_oi_e6 = market
            .long_oi_e6
            .checked_add(add_size)
            .ok_or(PulseError::MathOverflow)?;
    } else {
        market.short_oi_e6 = market
            .short_oi_e6
            .checked_add(add_size)
            .ok_or(PulseError::MathOverflow)?;
    }
    market.cumulative_volume_e6 = market
        .cumulative_volume_e6
        .checked_add(add_size)
        .ok_or(PulseError::MathOverflow)?;
    market.cumulative_fees_e6 = market
        .cumulative_fees_e6
        .checked_add(fee_e6)
        .ok_or(PulseError::MathOverflow)?;
    user_acct.total_trades = user_acct
        .total_trades
        .checked_add(1)
        .ok_or(PulseError::MathOverflow)?;

    cfg.save(config_pda)?;
    user_acct.save(user_pda)?;
    market.save(market_pda)?;
    pos.save(perp_pda)?;
    Ok(())
}

/// Settle a perp position against `config.insurance_vault_usdc` with strict solvency clamping.
/// Returns USDC payout credited to user.
fn settle_perp_payout(
    pos: &mut PerpPosition,
    market: &mut Market,
    cfg: &mut ProtocolConfig,
    mark_prob_e9: u64,
    charge_close_fee: bool,
) -> Result<(u64, u64), ProgramError> {
    let (equity, _, _) = compute_perp_equity(pos, mark_prob_e9, market.cum_funding_e9)?;
    let close_fee = if charge_close_fee {
        ceil_div_u64(
            (pos.size_e6 as u128)
                .checked_mul(cfg.perp_fee_bps as u128)
                .ok_or(PulseError::MathOverflow)?,
            10_000,
        )?
    } else {
        0
    };

    let net_equity = equity
        .checked_sub(close_fee as i128)
        .ok_or(PulseError::MathUnderflow)?;

    let payout = if net_equity <= 0 {
        // Trader lost >= full collateral; entire locked collateral sweeps to insurance vault.
        cfg.insurance_vault_usdc = cfg
            .insurance_vault_usdc
            .checked_add(pos.collateral_e6)
            .ok_or(PulseError::MathOverflow)?;
        0u64
    } else {
        let desired = u64::try_from(net_equity).map_err(|_| PulseError::MathOverflow)?;
        let max_payable = pos
            .collateral_e6
            .checked_add(cfg.insurance_vault_usdc)
            .ok_or(PulseError::MathOverflow)?;
        let actual = desired.min(max_payable);
        if actual <= pos.collateral_e6 {
            let loss_plus_fee = pos.collateral_e6 - actual;
            cfg.insurance_vault_usdc = cfg
                .insurance_vault_usdc
                .checked_add(loss_plus_fee)
                .ok_or(PulseError::MathOverflow)?;
        } else {
            let profit = actual - pos.collateral_e6;
            cfg.insurance_vault_usdc -= profit;
        }
        actual
    };

    if pos.direction == DIR_LONG_YES {
        market.long_oi_e6 = market.long_oi_e6.saturating_sub(pos.size_e6);
    } else {
        market.short_oi_e6 = market.short_oi_e6.saturating_sub(pos.size_e6);
    }
    market.cumulative_fees_e6 = market
        .cumulative_fees_e6
        .checked_add(close_fee)
        .ok_or(PulseError::MathOverflow)?;

    pos.is_open = 0;
    pos.size_e6 = 0;
    pos.collateral_e6 = 0;
    pos.entry_prob_e9 = 0;
    pos.entry_cum_funding_e9 = 0;

    Ok((payout, close_fee))
}

/// Tag 7: ClosePerp
fn process_close_perp(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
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

    let (expected_config, _) = ProtocolConfig::pda(program_id);
    if config_pda.key != &expected_config {
        return Err(PulseError::InvalidPda.into());
    }
    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;

    let (expected_user, _) = UserAccount::pda(program_id, user.key);
    if user_pda.key != &expected_user {
        return Err(PulseError::InvalidPda.into());
    }
    let mut user_acct = UserAccount::load(user_pda, program_id)?;
    if user_acct.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }

    let (expected_perp, _) = PerpPosition::pda(program_id, market_pda.key, user.key);
    if perp_pda.key != &expected_perp {
        return Err(PulseError::InvalidPda.into());
    }
    let mut pos = PerpPosition::load(perp_pda, program_id)?;
    if pos.market != market_pda.key.to_bytes() || pos.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }
    if pos.is_open != 1 {
        return Err(PulseError::PositionNotOpen.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    sync_dynamic_liquidity(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

    let closed_size = pos.size_e6;
    let mark_prob = market.last_prob_e9;
    let (payout, _) = settle_perp_payout(&mut pos, &mut market, &mut cfg, mark_prob, true)?;

    user_acct.usdc_balance = user_acct
        .usdc_balance
        .checked_add(payout)
        .ok_or(PulseError::MathOverflow)?;
    market.cumulative_volume_e6 = market
        .cumulative_volume_e6
        .checked_add(closed_size)
        .ok_or(PulseError::MathOverflow)?;
    user_acct.total_trades = user_acct
        .total_trades
        .checked_add(1)
        .ok_or(PulseError::MathOverflow)?;

    cfg.save(config_pda)?;
    user_acct.save(user_pda)?;
    market.save(market_pda)?;
    pos.save(perp_pda)?;
    Ok(())
}

/// Tag 8: CrankFundingAndOracle
fn process_crank_funding_and_oracle(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    oracle_spot_e6: u64,
    oracle_fair_prob_e9: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let keeper = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;

    require_signer(keeper)?;
    require_writable(market_pda)?;

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    sync_dynamic_liquidity(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

    if oracle_spot_e6 > 0 && oracle_fair_prob_e9 <= FP_SCALE as u64 {
        let is_authority = keeper.key.to_bytes() == market.authority;
        let is_fresh = now_ts >= market.oracle_updated_ts.saturating_add(ORACLE_KEEPER_COOLDOWN_SECS);
        if is_authority || is_fresh {
            market.oracle_spot_e6 = oracle_spot_e6;
            market.oracle_fair_prob_e9 = oracle_fair_prob_e9;
            market.oracle_updated_ts = now_ts;
        }
    }

    market.save(market_pda)?;
    Ok(())
}

/// Tag 9: LiquidatePerp (Permissionless Keeper Liquidation)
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

    let (expected_config, _) = ProtocolConfig::pda(program_id);
    if config_pda.key != &expected_config {
        return Err(PulseError::InvalidPda.into());
    }
    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }

    let mut target_pos = PerpPosition::load(target_perp_pda, program_id)?;
    if target_pos.market != market_pda.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }
    let target_owner = Pubkey::new_from_array(target_pos.owner);
    let (expected_target_perp, expected_target_bump) =
        PerpPosition::pda(program_id, market_pda.key, &target_owner);
    if target_perp_pda.key != &expected_target_perp || target_pos.bump != expected_target_bump {
        return Err(PulseError::InvalidPda.into());
    }
    if target_pos.is_open != 1 {
        return Err(PulseError::PositionNotOpen.into());
    }

    let (expected_keeper_user, keeper_bump) = UserAccount::pda(program_id, keeper.key);
    if keeper_user_pda.key != &expected_keeper_user {
        return Err(PulseError::InvalidPda.into());
    }
    let mut keeper_acct = if keeper_user_pda.data_len() == 0 {
        create_pda_account(
            keeper,
            keeper_user_pda,
            system_prog,
            program_id,
            UserAccount::LEN,
            &[SEED_USER, keeper.key.as_ref(), &[keeper_bump]],
        )?;
        UserAccount {
            tag: TAG_USER,
            owner: keeper.key.to_bytes(),
            usdc_balance: 0,
            total_faucet_claimed: 0,
            total_trades: 0,
            total_liquidations: 0,
            bump: keeper_bump,
        }
    } else {
        let loaded = UserAccount::load(keeper_user_pda, program_id)?;
        if loaded.owner != keeper.key.to_bytes() {
            return Err(PulseError::AccountMismatch.into());
        }
        loaded
    };

    let now_ts = Clock::get()?.unix_timestamp;
    sync_dynamic_liquidity(&mut market, now_ts)?;
    accrue_funding(&mut market, now_ts)?;

    let (equity, _, _) =
        compute_perp_equity(&target_pos, market.last_prob_e9, market.cum_funding_e9)?;
    let maint_req = compute_maint_margin_e6(target_pos.size_e6, cfg.maintenance_margin_bps)?;
    if equity >= maint_req {
        return Err(PulseError::PositionHealthy.into());
    }

    // Bounty = min(2.5% of notional, 50% of remaining positive equity), strictly <= locked collateral.
    let rem_equity = equity.max(0) as u64;
    let nominal_bounty = ((target_pos.size_e6 as u128)
        .checked_mul(cfg.liquidation_bounty_bps as u128)
        .ok_or(PulseError::MathOverflow)?
        / 10_000) as u64;
    let half_rem = rem_equity / 2;
    let bounty = nominal_bounty.min(half_rem).min(target_pos.collateral_e6);
    let to_insurance = target_pos
        .collateral_e6
        .checked_sub(bounty)
        .ok_or(PulseError::MathUnderflow)?;

    keeper_acct.usdc_balance = keeper_acct
        .usdc_balance
        .checked_add(bounty)
        .ok_or(PulseError::MathOverflow)?;
    keeper_acct.total_liquidations = keeper_acct
        .total_liquidations
        .checked_add(1)
        .ok_or(PulseError::MathOverflow)?;
    cfg.insurance_vault_usdc = cfg
        .insurance_vault_usdc
        .checked_add(to_insurance)
        .ok_or(PulseError::MathOverflow)?;

    if target_pos.direction == DIR_LONG_YES {
        market.long_oi_e6 = market.long_oi_e6.saturating_sub(target_pos.size_e6);
    } else {
        market.short_oi_e6 = market.short_oi_e6.saturating_sub(target_pos.size_e6);
    }

    target_pos.is_open = 0;
    target_pos.size_e6 = 0;
    target_pos.collateral_e6 = 0;
    target_pos.entry_prob_e9 = 0;
    target_pos.entry_cum_funding_e9 = 0;

    cfg.save(config_pda)?;
    keeper_acct.save(keeper_user_pda)?;
    market.save(market_pda)?;
    target_pos.save(target_perp_pda)?;
    msg!("PulsePM: Liquidated perp bounty={}", bounty);
    Ok(())
}

/// Tag 10: ResolveMarket
fn process_resolve_market(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    outcome: u8,
    settled_spot_e6: u64,
) -> ProgramResult {
    let acc_iter = &mut accounts.iter();
    let authority = next_account_info(acc_iter)?;
    let market_pda = next_account_info(acc_iter)?;

    require_signer(authority)?;
    require_writable(market_pda)?;

    if outcome != STATUS_RESOLVED_YES && outcome != STATUS_RESOLVED_NO {
        return Err(PulseError::InvalidParameter.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_ACTIVE {
        return Err(PulseError::MarketNotActive.into());
    }
    if market.authority != authority.key.to_bytes() {
        return Err(PulseError::Unauthorized.into());
    }

    let now_ts = Clock::get()?.unix_timestamp;
    accrue_funding(&mut market, now_ts)?;

    market.status = outcome;
    market.oracle_spot_e6 = settled_spot_e6;
    market.oracle_updated_ts = now_ts;
    market.last_prob_e9 = if outcome == STATUS_RESOLVED_YES {
        FP_SCALE as u64
    } else {
        0
    };
    market.oracle_fair_prob_e9 = market.last_prob_e9;

    market.save(market_pda)?;
    msg!("PulsePM: ResolveMarket id={} outcome={}", market.market_id, outcome);
    Ok(())
}

/// Tag 11: ClaimSettled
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

    let (expected_config, _) = ProtocolConfig::pda(program_id);
    if config_pda.key != &expected_config {
        return Err(PulseError::InvalidPda.into());
    }
    let mut cfg = ProtocolConfig::load(config_pda, program_id)?;

    let (expected_user, _) = UserAccount::pda(program_id, user.key);
    if user_pda.key != &expected_user {
        return Err(PulseError::InvalidPda.into());
    }
    let mut user_acct = UserAccount::load(user_pda, program_id)?;
    if user_acct.owner != user.key.to_bytes() {
        return Err(PulseError::AccountMismatch.into());
    }

    let mut market = Market::load(market_pda, program_id)?;
    if market.status != STATUS_RESOLVED_YES && market.status != STATUS_RESOLVED_NO {
        return Err(PulseError::MarketNotResolved.into());
    }
    let resolved_yes = market.status == STATUS_RESOLVED_YES;

    let (expected_spot, _) = SpotPosition::pda(program_id, market_pda.key, user.key);
    if spot_pda.key != &expected_spot {
        return Err(PulseError::InvalidPda.into());
    }

    let mut had_claimable = false;
    let mut total_payout: u64 = 0;

    // 1. Settle SpotPosition (winning shares + pro-rata LP pool settlement) if initialized.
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
                let burn = spot.lp_shares as u128;
                let total_lp = market.total_lp_shares as u128;

                let dec_sh_usdc = ((market.sheltered_usdc_e6 as u128)
                    .checked_mul(burn)
                    .ok_or(PulseError::MathOverflow)?
                    / total_lp) as u64;
                let dec_x = ((market.x_yes_e6 as u128)
                    .checked_mul(burn)
                    .ok_or(PulseError::MathOverflow)?
                    / total_lp) as u64;
                let dec_sh_yes = ((market.sheltered_yes_e6 as u128)
                    .checked_mul(burn)
                    .ok_or(PulseError::MathOverflow)?
                    / total_lp) as u64;
                let dec_y = ((market.y_no_e6 as u128)
                    .checked_mul(burn)
                    .ok_or(PulseError::MathOverflow)?
                    / total_lp) as u64;
                let dec_sh_no = ((market.sheltered_no_e6 as u128)
                    .checked_mul(burn)
                    .ok_or(PulseError::MathOverflow)?
                    / total_lp) as u64;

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
            spot.save(spot_pda)?;
        }
    }

    // 2. Settle optional PerpPosition at final probability P_final = 1.0 (YES) or 0.0 (NO).
    if let Some(perp_pda) = perp_pda_opt {
        let (expected_perp, _) = PerpPosition::pda(program_id, market_pda.key, user.key);
        if perp_pda.key != &expected_perp {
            return Err(PulseError::InvalidPda.into());
        }
        if perp_pda.data_len() > 0 {
            require_writable(perp_pda)?;
            let mut pos = PerpPosition::load(perp_pda, program_id)?;
            if pos.market != market_pda.key.to_bytes() || pos.owner != user.key.to_bytes() {
                return Err(PulseError::AccountMismatch.into());
            }
            if pos.is_open == 1 {
                had_claimable = true;
                let p_final = if resolved_yes { FP_SCALE as u64 } else { 0 };
                let (perp_payout, _) =
                    settle_perp_payout(&mut pos, &mut market, &mut cfg, p_final, false)?;
                total_payout = total_payout
                    .checked_add(perp_payout)
                    .ok_or(PulseError::MathOverflow)?;
                pos.save(perp_pda)?;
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
