use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::program_error::ProgramError;

use crate::error::PulseError;

/// Canonical PulsePM instruction enum — single `u8` tag (0..11) + little-endian Borsh fields.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub enum PulseInstruction {
    /// Tag 0: Initialize global protocol configuration PDA.
    InitConfig {
        swap_fee_bps: u16,
        perp_fee_bps: u16,
        max_leverage_x: u8,
        maintenance_margin_bps: u16,
        liquidation_bounty_bps: u16,
    },
    /// Tag 1: Create UserAccount PDA if needed and mint Devnet Test-USDC (<= 10,000 USDC/call).
    InitAndFaucet {
        amount_e6: u64,
    },
    /// Tag 2: Create a new dynamic pm-AMM prediction market + creator LP position.
    CreateMarket {
        market_id: u64,
        symbol: [u8; 16],
        question: [u8; 96],
        asset_code: u8,
        strike_price_e6: u64,
        expiry_ts: i64,
        min_tau_secs: i64,
        initial_l0_e6: u64,
        initial_prob_e9: u64,
    },
    /// Tag 3: Spot buy/sell YES or NO shares on the dynamic pm-AMM curve.
    SwapSpot {
        is_buy: u8,
        outcome: u8,
        amount_in_e6: u64,
        min_amount_out_e6: u64,
    },
    /// Tag 4: Add liquidity proportionally at current probability (zero price impact).
    AddLiquidity {
        usdc_amount_e6: u64,
        min_lp_shares: u64,
    },
    /// Tag 5: Burn LP shares to withdraw pro-rata sheltered USDC + merged complete sets + residuals.
    RemoveLiquidity {
        lp_shares_burn: u64,
        min_usdc_out_e6: u64,
    },
    /// Tag 6: Open or add to an isolated-margin linear probability perp (1x..5x).
    OpenOrModifyPerp {
        direction: u8,
        collateral_e6: u64,
        leverage_bps: u32,
    },
    /// Tag 7: Close user's open linear probability perp position.
    ClosePerp,
    /// Tag 8: Permissionless L(t) decay, funding accrual, and perp-implied oracle telemetry update.
    CrankFundingAndOracle {
        oracle_spot_e6: u64,
        oracle_fair_prob_e9: u64,
    },
    /// Tag 9: Permissionless liquidation of an undercollateralized perp position for keeper bounty.
    LiquidatePerp,
    /// Tag 10: Resolve market to ResolvedYes (1) or ResolvedNo (2) by market authority.
    ResolveMarket {
        outcome: u8,
        settled_spot_e6: u64,
    },
    /// Tag 11: Claim winning spot shares, remaining LP reserves, and settle open perp after resolution.
    ClaimSettled,
}

impl PulseInstruction {
    pub fn unpack(input: &[u8]) -> Result<Self, ProgramError> {
        Self::try_from_slice(input).map_err(|_| PulseError::InvalidInstructionData.into())
    }
}
