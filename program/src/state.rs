use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::{account_info::AccountInfo, program_error::ProgramError, pubkey::Pubkey};

use crate::error::PulseError;

pub const TAG_CONFIG: [u8; 8] = *b"PPMCFG02";
pub const TAG_USER: [u8; 8] = *b"PPMUSR02";
pub const TAG_MARKET: [u8; 8] = *b"PPMMKT02";
pub const TAG_SPOT: [u8; 8] = *b"PPMSPT02";
pub const TAG_PERP: [u8; 8] = *b"PPMPRP02";

pub const SEED_CONFIG: &[u8] = b"config";
pub const SEED_USER: &[u8] = b"user";
pub const SEED_MARKET: &[u8] = b"market";
pub const SEED_SPOT: &[u8] = b"spot";
pub const SEED_PERP: &[u8] = b"perp";

pub const STATUS_ACTIVE: u8 = 0;
pub const STATUS_RESOLVED_YES: u8 = 1;
pub const STATUS_RESOLVED_NO: u8 = 2;

pub const OUTCOME_YES: u8 = 0;
pub const OUTCOME_NO: u8 = 1;

pub const DIR_LONG_YES: u8 = 0;
pub const DIR_SHORT_YES: u8 = 1;

/// Initial Devnet protocol insurance & perp counterparty reserve: 100,000 Test-USDC.
pub const INITIAL_INSURANCE_RESERVE_E6: u64 = 100_000_000_000;
/// Default ADL threshold when 0 passed to InitConfig: 20,000 Test-USDC (20% of initial insurance).
pub const DEFAULT_ADL_THRESHOLD_USDC: u64 = 20_000_000_000;
/// Default insurance penalty on partial liquidation: 100 bps (1.00%).
pub const DEFAULT_LIQ_INS_PENALTY_BPS: u16 = 100;
/// Default post-partial-liquidation target margin ratio: 1,200 bps (12.00%).
pub const DEFAULT_TARGET_PARTIAL_MARGIN_BPS: u16 = 1_200;
/// Default global net perp OI cap as bps of insurance vault: 5,000 bps (50.00%).
pub const DEFAULT_MAX_SKEW_INS_BPS: u16 = 5_000;
/// Admin emergency fallback grace window on Pyth-backed markets: 24 hours post-expiry.
pub const EMERGENCY_GRACE_SECS: i64 = 86_400;
/// Maximum Test-USDC minted per InitAndFaucet call: 10,000 Test-USDC.
pub const MAX_FAUCET_PER_CALL_E6: u64 = 10_000_000_000;
/// Minimum initial L_0 when creating a market: 10 Test-USDC.
pub const MIN_INITIAL_L0_E6: u64 = 10_000_000;
/// Minimum residual active liquidity while market is open: 0.10 USDC.
pub const MIN_ACTIVE_L_E6: u64 = 100_000;
/// Minimum collateral for a perp open/modify/residual: 1.00 USDC.
pub const MIN_PERP_COLLATERAL_E6: u64 = 1_000_000;

/// ProtocolConfig — 105 bytes fixed Borsh layout (`PPMCFG02`).
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct ProtocolConfig {
    pub tag: [u8; 8],
    pub admin: [u8; 32],
    pub market_count: u64,
    pub insurance_vault_usdc: u64,
    pub total_locked_perp_collateral_e6: u64,
    pub bad_debt_e6: u64,
    pub adl_threshold_usdc: u64,
    pub global_net_perp_oi_e6: u64,
    pub swap_fee_bps: u16,
    pub perp_fee_bps: u16,
    pub max_leverage_x: u8,
    pub maintenance_margin_bps: u16,
    pub liquidation_bounty_bps: u16,
    pub liq_ins_penalty_bps: u16,
    pub target_partial_margin_bps: u16,
    pub max_skew_ins_bps: u16,
    pub paused: u8,
    pub bump: u8,
}

impl ProtocolConfig {
    pub const LEN: usize = 8 + 32 + (6 * 8) + (7 * 2) + 3; // 105

    pub fn pda(program_id: &Pubkey) -> (Pubkey, u8) {
        Pubkey::find_program_address(&[SEED_CONFIG], program_id)
    }

    pub fn load(account: &AccountInfo, program_id: &Pubkey) -> Result<Self, ProgramError> {
        check_initialized_account(account, program_id, Self::LEN, &TAG_CONFIG)?;
        let data = account.try_borrow_data()?;
        let cfg = Self::try_from_slice(&data[..Self::LEN])
            .map_err(|_| PulseError::InvalidAccountTag)?;
        let expected = Pubkey::create_program_address(&[SEED_CONFIG, &[cfg.bump]], program_id)
            .map_err(|_| PulseError::InvalidPda)?;
        if account.key != &expected {
            return Err(PulseError::InvalidPda.into());
        }
        Ok(cfg)
    }

    pub fn save(&self, account: &AccountInfo) -> Result<(), ProgramError> {
        let mut data = account.try_borrow_mut_data()?;
        if data.len() < Self::LEN {
            return Err(PulseError::AccountNotInitialized.into());
        }
        let mut slice = &mut data[..Self::LEN];
        self.serialize(&mut slice)
            .map_err(|_| PulseError::InvalidInstructionData.into())
    }
}

/// UserAccount — 81 bytes fixed Borsh layout (`PPMUSR02`).
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct UserAccount {
    pub tag: [u8; 8],
    pub owner: [u8; 32],
    pub usdc_balance: u64,
    pub total_faucet_claimed: u64,
    pub total_trades: u64,
    pub total_liquidations: u64,
    pub total_adl_events: u64,
    pub bump: u8,
}

impl UserAccount {
    pub const LEN: usize = 8 + 32 + (5 * 8) + 1; // 81

    pub fn pda(program_id: &Pubkey, user: &Pubkey) -> (Pubkey, u8) {
        Pubkey::find_program_address(&[SEED_USER, user.as_ref()], program_id)
    }

    pub fn load(account: &AccountInfo, program_id: &Pubkey) -> Result<Self, ProgramError> {
        check_initialized_account(account, program_id, Self::LEN, &TAG_USER)?;
        let data = account.try_borrow_data()?;
        let u = Self::try_from_slice(&data[..Self::LEN])
            .map_err(|_| PulseError::InvalidAccountTag)?;
        let expected =
            Pubkey::create_program_address(&[SEED_USER, &u.owner, &[u.bump]], program_id)
                .map_err(|_| PulseError::InvalidPda)?;
        if account.key != &expected {
            return Err(PulseError::InvalidPda.into());
        }
        Ok(u)
    }

    pub fn save(&self, account: &AccountInfo) -> Result<(), ProgramError> {
        let mut data = account.try_borrow_mut_data()?;
        if data.len() < Self::LEN {
            return Err(PulseError::AccountNotInitialized.into());
        }
        let mut slice = &mut data[..Self::LEN];
        self.serialize(&mut slice)
            .map_err(|_| PulseError::InvalidInstructionData.into())
    }
}

/// Market — 475 bytes fixed Borsh layout (`PPMMKT02`).
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct Market {
    pub tag: [u8; 8],
    pub market_id: u64,
    pub authority: [u8; 32],
    pub symbol: [u8; 16],
    pub question: [u8; 96],
    pub asset_code: u8,
    pub strike_price_e6: u64,
    pub open_ts: i64,
    pub expiry_ts: i64,
    pub min_tau_secs: i64,
    pub l0_e6: u64,
    pub l_active_e6: u64,
    pub x_yes_e6: u64,
    pub y_no_e6: u64,
    pub sheltered_usdc_e6: u64,
    pub sheltered_yes_e6: u64,
    pub sheltered_no_e6: u64,
    pub total_lp_shares: u64,
    pub vault_usdc_e6: u64,
    pub cumulative_volume_e6: u64,
    pub cumulative_fees_e6: u64,
    pub last_prob_e9: u64,
    pub long_oi_e6: u64,
    pub short_oi_e6: u64,
    pub cum_funding_e9: i128,
    pub last_funding_ts: i64,
    pub oracle_spot_e6: u64,
    pub oracle_fair_prob_e9: u64,
    pub oracle_updated_ts: i64,
    // v2 fields (120 bytes):
    pub pyth_feed_id: [u8; 32],
    pub ewma_mark_prob_e9: u64,
    pub last_mark_ts: i64,
    pub ewma_half_life_secs: u32,
    pub max_mark_vel_e9_per_sec: u32,
    pub acc_sheltered_per_lp_q40: u128,
    pub total_swaps: u32,
    pub total_perp_trades: u32,
    pub last_trade_ts: i64,
    pub settled_pyth_conf_e6: u64,
    pub settled_pyth_slot: u64,
    pub unresolved_losing_oi_e6: u64,
    pub settlement_bounty_e6: u64,
    // tail fields (offsets 473 and 474):
    pub status: u8,
    pub bump: u8,
}

impl Market {
    pub const LEN: usize = 8   // tag
        + 8                    // market_id
        + 32                   // authority
        + 16                   // symbol
        + 96                   // question
        + 1                    // asset_code
        + 8                    // strike_price_e6
        + 8                    // open_ts
        + 8                    // expiry_ts
        + 8                    // min_tau_secs
        + 8                    // l0_e6
        + 8                    // l_active_e6
        + 8                    // x_yes_e6
        + 8                    // y_no_e6
        + 8                    // sheltered_usdc_e6
        + 8                    // sheltered_yes_e6
        + 8                    // sheltered_no_e6
        + 8                    // total_lp_shares
        + 8                    // vault_usdc_e6
        + 8                    // cumulative_volume_e6
        + 8                    // cumulative_fees_e6
        + 8                    // last_prob_e9
        + 8                    // long_oi_e6
        + 8                    // short_oi_e6
        + 16                   // cum_funding_e9
        + 8                    // last_funding_ts
        + 8                    // oracle_spot_e6
        + 8                    // oracle_fair_prob_e9
        + 8                    // oracle_updated_ts
        + 32                   // pyth_feed_id
        + 8                    // ewma_mark_prob_e9
        + 8                    // last_mark_ts
        + 4                    // ewma_half_life_secs
        + 4                    // max_mark_vel_e9_per_sec
        + 16                   // acc_sheltered_per_lp_q40
        + 4                    // total_swaps
        + 4                    // total_perp_trades
        + 8                    // last_trade_ts
        + 8                    // settled_pyth_conf_e6
        + 8                    // settled_pyth_slot
        + 8                    // unresolved_losing_oi_e6
        + 8                    // settlement_bounty_e6
        + 1                    // status
        + 1; // bump = 475

    pub fn pda(program_id: &Pubkey, market_id: u64) -> (Pubkey, u8) {
        Pubkey::find_program_address(&[SEED_MARKET, &market_id.to_le_bytes()], program_id)
    }

    pub fn load(account: &AccountInfo, program_id: &Pubkey) -> Result<Self, ProgramError> {
        check_initialized_account(account, program_id, Self::LEN, &TAG_MARKET)?;
        let data = account.try_borrow_data()?;
        let m = Self::try_from_slice(&data[..Self::LEN])
            .map_err(|_| PulseError::InvalidAccountTag)?;
        let id_bytes = m.market_id.to_le_bytes();
        let expected =
            Pubkey::create_program_address(&[SEED_MARKET, &id_bytes, &[m.bump]], program_id)
                .map_err(|_| PulseError::InvalidPda)?;
        if account.key != &expected {
            return Err(PulseError::InvalidPda.into());
        }
        Ok(m)
    }

    pub fn save(&self, account: &AccountInfo) -> Result<(), ProgramError> {
        let mut data = account.try_borrow_mut_data()?;
        if data.len() < Self::LEN {
            return Err(PulseError::AccountNotInitialized.into());
        }
        let mut slice = &mut data[..Self::LEN];
        self.serialize(&mut slice)
            .map_err(|_| PulseError::InvalidInstructionData.into())
    }
}

/// SpotPosition — 105 bytes fixed Borsh layout (`PPMSPT02`).
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct SpotPosition {
    pub tag: [u8; 8],
    pub market: [u8; 32],
    pub owner: [u8; 32],
    pub yes_shares_e6: u64,
    pub no_shares_e6: u64,
    pub lp_shares: u64,
    pub sheltered_debt_e6: u64,
    pub bump: u8,
}

impl SpotPosition {
    pub const LEN: usize = 8 + 32 + 32 + (4 * 8) + 1; // 105

    pub fn pda(program_id: &Pubkey, market: &Pubkey, user: &Pubkey) -> (Pubkey, u8) {
        Pubkey::find_program_address(&[SEED_SPOT, market.as_ref(), user.as_ref()], program_id)
    }

    pub fn load(account: &AccountInfo, program_id: &Pubkey) -> Result<Self, ProgramError> {
        check_initialized_account(account, program_id, Self::LEN, &TAG_SPOT)?;
        let data = account.try_borrow_data()?;
        let s = Self::try_from_slice(&data[..Self::LEN])
            .map_err(|_| PulseError::InvalidAccountTag)?;
        let expected = Pubkey::create_program_address(
            &[SEED_SPOT, &s.market, &s.owner, &[s.bump]],
            program_id,
        )
        .map_err(|_| PulseError::InvalidPda)?;
        if account.key != &expected {
            return Err(PulseError::InvalidPda.into());
        }
        Ok(s)
    }

    pub fn save(&self, account: &AccountInfo) -> Result<(), ProgramError> {
        let mut data = account.try_borrow_mut_data()?;
        if data.len() < Self::LEN {
            return Err(PulseError::AccountNotInitialized.into());
        }
        let mut slice = &mut data[..Self::LEN];
        self.serialize(&mut slice)
            .map_err(|_| PulseError::InvalidInstructionData.into())
    }
}

/// PerpPosition — 139 bytes fixed Borsh layout (`PPMPRP02`).
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct PerpPosition {
    pub tag: [u8; 8],
    pub market: [u8; 32],
    pub owner: [u8; 32],
    pub is_open: u8,
    pub direction: u8,
    pub size_e6: u64,
    pub entry_prob_e9: u64,
    pub collateral_e6: u64,
    pub entry_cum_funding_e9: i128,
    pub opened_ts: i64,
    pub realized_pnl_e6: i64,
    pub partial_liq_count: u32,
    pub adl_count: u32,
    pub bump: u8,
}

impl PerpPosition {
    pub const LEN: usize = 8 + 32 + 32 + 1 + 1 + 8 + 8 + 8 + 16 + 8 + 8 + 4 + 4 + 1; // 139

    pub fn pda(program_id: &Pubkey, market: &Pubkey, user: &Pubkey) -> (Pubkey, u8) {
        Pubkey::find_program_address(&[SEED_PERP, market.as_ref(), user.as_ref()], program_id)
    }

    pub fn load(account: &AccountInfo, program_id: &Pubkey) -> Result<Self, ProgramError> {
        check_initialized_account(account, program_id, Self::LEN, &TAG_PERP)?;
        let data = account.try_borrow_data()?;
        let p = Self::try_from_slice(&data[..Self::LEN])
            .map_err(|_| PulseError::InvalidAccountTag)?;
        let expected = Pubkey::create_program_address(
            &[SEED_PERP, &p.market, &p.owner, &[p.bump]],
            program_id,
        )
        .map_err(|_| PulseError::InvalidPda)?;
        if account.key != &expected {
            return Err(PulseError::InvalidPda.into());
        }
        Ok(p)
    }

    pub fn save(&self, account: &AccountInfo) -> Result<(), ProgramError> {
        let mut data = account.try_borrow_mut_data()?;
        if data.len() < Self::LEN {
            return Err(PulseError::AccountNotInitialized.into());
        }
        let mut slice = &mut data[..Self::LEN];
        self.serialize(&mut slice)
            .map_err(|_| PulseError::InvalidInstructionData.into())
    }
}

pub fn check_initialized_account(
    account: &AccountInfo,
    program_id: &Pubkey,
    expected_len: usize,
    expected_tag: &[u8; 8],
) -> Result<(), ProgramError> {
    if account.owner != program_id {
        return Err(PulseError::InvalidAccountOwner.into());
    }
    let data = account.try_borrow_data()?;
    if data.len() != expected_len {
        return Err(PulseError::AccountNotInitialized.into());
    }
    if &data[..8] != expected_tag {
        return Err(PulseError::InvalidAccountTag.into());
    }
    Ok(())
}
