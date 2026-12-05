use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::log::sol_log_data;

/// 8-byte ASCII event prefix for all PulsePM v2 structured `sol_log_data` telemetry.
pub const EVENT_MAGIC: [u8; 8] = *b"PPMEVT02";

pub const EVENT_KIND_SWAP: u8 = 1;
pub const EVENT_KIND_PERP: u8 = 2;
pub const EVENT_KIND_RESOLVE: u8 = 3;

pub const PERP_ACTION_OPEN: u8 = 0;
pub const PERP_ACTION_CLOSE: u8 = 1;
pub const PERP_ACTION_PARTIAL_LIQ: u8 = 2;
pub const PERP_ACTION_FULL_LIQ: u8 = 3;
pub const PERP_ACTION_ADL: u8 = 4;
pub const PERP_ACTION_RESOLVED_SWEEP: u8 = 5;

/// Fixed 98-byte zero-allocation `SwapEvent` (`PPMEVT02`, `kind = 1`).
/// `flags`: bit 0 = `outcome` (`0=YES, 1=NO`), bit 1 = `is_buy` (`0=Sell, 1=Buy`).
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, Copy, PartialEq, Eq)]
pub struct SwapEvent {
    pub magic: [u8; 8],
    pub kind: u8,
    pub market_id: u64,
    pub trader: [u8; 32],
    pub flags: u8,
    pub amount_in_e6: u64,
    pub amount_out_e6: u64,
    pub fee_e6: u64,
    pub spot_prob_e9: u64,
    pub ewma_prob_e9: u64,
    pub ts: i64,
}

impl SwapEvent {
    pub const LEN: usize = 8 + 1 + 8 + 32 + 1 + (6 * 8); // 98

    #[inline]
    pub fn pack_flags(is_buy: u8, outcome: u8) -> u8 {
        ((is_buy & 1) << 1) | (outcome & 1)
    }

    pub fn emit(&self) {
        let mut buf = [0u8; Self::LEN];
        let mut cursor: &mut [u8] = &mut buf[..];
        if self.serialize(&mut cursor).is_ok() {
            sol_log_data(&[&buf]);
        }
    }
}

/// Fixed 90-byte zero-allocation `PerpEvent` (`PPMEVT02`, `kind = 2`).
/// `action_dir`: bits 1..7 = `action` (`0..5`), bit 0 = `direction` (`0=Long, 1=Short`).
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, Copy, PartialEq, Eq)]
pub struct PerpEvent {
    pub magic: [u8; 8],
    pub kind: u8,
    pub market_id: u64,
    pub trader: [u8; 32],
    pub action_dir: u8,
    pub size_delta_e6: u64,
    pub fill_prob_e9: u64,
    pub ewma_prob_e9: u64,
    pub pnl_or_bounty_e6: i64,
    pub ts: i64,
}

impl PerpEvent {
    pub const LEN: usize = 8 + 1 + 8 + 32 + 1 + (5 * 8); // 90

    #[inline]
    pub fn pack_action_dir(action: u8, direction: u8) -> u8 {
        (action << 1) | (direction & 1)
    }

    pub fn emit(&self) {
        let mut buf = [0u8; Self::LEN];
        let mut cursor: &mut [u8] = &mut buf[..];
        if self.serialize(&mut cursor).is_ok() {
            sol_log_data(&[&buf]);
        }
    }
}

/// Fixed 59-byte zero-allocation `ResolveEvent` (`PPMEVT02`, `kind = 3`).
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolveEvent {
    pub magic: [u8; 8],
    pub kind: u8,
    pub market_id: u64,
    pub outcome: u8,
    pub is_pyth: u8,
    pub settled_spot_e6: u64,
    pub settled_conf_e6: u64,
    pub pyth_slot: u64,
    pub bounty_e6: u64,
    pub ts: i64,
}

impl ResolveEvent {
    pub const LEN: usize = 8 + 1 + 8 + 1 + 1 + (5 * 8); // 59

    pub fn emit(&self) {
        let mut buf = [0u8; Self::LEN];
        let mut cursor: &mut [u8] = &mut buf[..];
        if self.serialize(&mut cursor).is_ok() {
            sol_log_data(&[&buf]);
        }
    }
}
