use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::program_error::ProgramError;

use crate::error::PulseError;

/// Canonical PulsePM v2 instruction enum — single `u8` tag (0..16) + little-endian Borsh fields.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub enum PulseInstruction {
    /// Tag 0 (18 B): Initialize global protocol configuration PDA (`PPMCFG02`).
    InitConfig {
        swap_fee_bps: u16,
        perp_fee_bps: u16,
        max_leverage_x: u8,
        maintenance_margin_bps: u16,
        liquidation_bounty_bps: u16,
        adl_threshold_usdc: u64,
    },
    /// Tag 1 (9 B): Create UserAccount PDA if needed and mint Devnet Test-USDC (<= 10,000 USDC/call).
    InitAndFaucet {
        amount_e6: u64,
    },
    /// Tag 2 (210 B): Create a new dynamic pm-AMM prediction market + creator LP + escrowed Pyth bounty.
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
        pyth_feed_id: [u8; 32],
        ewma_half_life_secs: u32,
        max_mark_vel_e9_per_sec: u32,
        settlement_bounty_e6: u64,
    },
    /// Tag 3 (19 B): Spot buy/sell YES or NO shares on the dynamic pm-AMM curve with dynamic toxicity fee.
    SwapSpot {
        is_buy: u8,
        outcome: u8,
        amount_in_e6: u64,
        min_amount_out_e6: u64,
    },
    /// Tag 4 (17 B): Add liquidity proportionally at current probability (zero price impact, zero dead-cash dilution).
    AddLiquidity {
        usdc_amount_e6: u64,
        min_lp_shares: u64,
    },
    /// Tag 5 (17 B): Auto-harvest MasterChef yield and burn LP shares for pro-rata reserves.
    RemoveLiquidity {
        lp_shares_burn: u64,
        min_usdc_out_e6: u64,
    },
    /// Tag 6 (22 B): Open or add to an isolated-margin linear probability perp (1x..5x) with Dual-Price fill & EWMA health guard.
    OpenOrModifyPerp {
        direction: u8,
        collateral_e6: u64,
        leverage_bps: u32,
        limit_prob_e9: u64,
    },
    /// Tag 7 (9 B): Close user's open linear probability perp position with slippage guard.
    ClosePerp {
        min_payout_e6: u64,
    },
    /// Tag 8 (17 B): Permissionless decoupled L(t) decay, EWMA sync, funding accrual, and oracle telemetry update.
    CrankFundingAndOracle {
        oracle_spot_e6: u64,
        oracle_fair_prob_e9: u64,
    },
    /// Tag 9 (1 B): Permissionless closed-form partial/full liquidation (active) or losing-perp sweep (resolved).
    LiquidatePerp,
    /// Tag 10 (10 B): Admin emergency fallback resolution (blocked on Pyth markets for 24h post-expiry).
    ResolveMarket {
        outcome: u8,
        settled_spot_e6: u64,
    },
    /// Tag 11 (1 B): Claim winning spot shares, LP reserves, and settled perp (losers swept before winning perp profit).
    ClaimSettled,
    /// Tag 12 (10 B): Zero-fee complete-set Mint (`is_mint=1`, frozen at expiry) or Merge (`is_mint=0`, allowed pre-resolution).
    MintMergeCompleteSet {
        is_mint: u8,
        amount_e6: u64,
    },
    /// Tag 13 (1 B): Harvest accrued Q40 MasterChef LP swap fees + LVR-sheltered USDC with zero curve impact.
    HarvestShelteredUsdc,
    /// Tag 14 (1 B): Permissionless trustless settlement reading zero-copy Pyth PriceUpdateV2 (`VerificationLevel::Full`).
    ResolveMarketPyth,
    /// Tag 15 (1 B): Permissionless O(1) Auto-Deleveraging of profitable heavy-side perp when ADL is active.
    AdlDeleveragePerp,
    /// Tag 16 (2 B): Admin pause switch (`paused = 0|1`) blocking new risk while allowing closes, merges, harvests, and claims.
    SetProtocolPaused {
        paused: u8,
    },
}

impl PulseInstruction {
    pub fn unpack(input: &[u8]) -> Result<Self, ProgramError> {
        Self::try_from_slice(input).map_err(|_| PulseError::InvalidInstructionData.into())
    }
}
