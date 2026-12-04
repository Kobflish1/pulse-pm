# PulsePM — Canonical Solana Protocol & Wire Specification (v1.0)

> **Product**: **PulsePM** — Perp-Calibrated Dynamic `pm-AMM` + 5x Leveraged Prediction Perps on Solana
> **Target Track**: Solana Foundation Online Hackathon — Perps & Prediction Markets (`$50,000` USDC, deadline `2026-12-08T21:00:00Z`)
> **Architecture**: Pure Native Solana Rust SBF Program (`solana-program` + `borsh`, compiled via `cargo-build-sbf`) — zero Anchor macro overhead, `<35k CU` swaps, deterministic `i128` fixed-point math (`SCALE = 1_000_000_000`).

---

## 1. Numeric Conventions & Fixed-Point Constants
- **USDC / Outcome Token Unit**: 6 decimals (`1 USDC = 1_000_000` micro-USDC, `u64`).
- **Fixed-Point Math Scale**: `FP_SCALE: i128 = 1_000_000_000` (`1e9`).
- **Probability Representation**: `prob_e9: u64` in `[1_000_000, 999_000_000]` (`[0.001, 0.999]`, with active trading clamped to `z ∈ [-3_090_232_306, +3_090_232_306]`).
- **Basis Points**: `10_000 bps = 100%`.
  - Default swap fee: `20 bps` (`0.20%`) — 80% stays in pool/LP fee accumulator, 20% goes to protocol insurance vault.
  - Perp open/close fee: `10 bps` (`0.10%`) to insurance vault.
  - Max perp leverage: `5x` (`initial_margin_bps = 2000`, i.e., `20%`).
  - Maintenance margin: `800 bps` (`8%`).
  - Liquidation keeper bounty: `250 bps` (`2.5%` of position notional or capped at `50%` of remaining equity, whichever is smaller, with minimum floor of remaining equity if undercollateralized — never creates bad debt for other users).
  - Funding rate cap: `±50 bps / hour` (`50_000` per 1e9 scale per hour), proportional to perp OI skew `(long_oi - short_oi) / max(L_active, 1)`.

---

## 2. Paradigm Dynamic `pm-AMM` Mathematical Specification
- **Static Invariant** (Moallemi & Robinson, Paradigm 2024):
  $$f(x, y; L) = (y - x)\,\Phi\!\left(\frac{y - x}{L}\right) + L\,\phi\!\left(\frac{y - x}{L}\right) - y = 0$$
  where $z = (y - x) / L$, $\Phi(z)$ is standard normal CDF, $\phi(z) = \frac{1}{\sqrt{2\pi}} e^{-z^2/2}$.
  - Implied probability of YES: $P_{\text{YES}} = \Phi(z)$, $P_{\text{NO}} = 1 - \Phi(z)$.
  - Exact closed-form reserves at $(z, L)$:
    $$y(z, L) = L(\phi(z) + z\,\Phi(z)), \qquad x(z, L) = L(\phi(z) - z\,\Phi(-z))$$
  - Pool portfolio value at equilibrium: $V(P) = P x + (1-P) y = L\,\phi(z)$.
- **Dynamic Liquidity Schedule**:
  - Market created at `open_ts` with `expiry_ts`, `min_tau_secs` (default `3600` = 1h floor), and initial liquidity parameter `l0_e6: u64` (in micro-USDC units).
  - At timestamp `now_ts`:
    $$\tau = \max(\text{expiry\_ts} - \text{now\_ts},\; \text{min\_tau\_secs}), \qquad T_{\text{total}} = \max(\text{expiry\_ts} - \text{open\_ts},\; \text{min\_tau\_secs})$$
    $$L_{\text{target}}(t) = L_{\text{base}} \cdot \sqrt{\frac{\tau}{T_{\text{total}}}}$$
  - Whenever `L_target < L_active` (monotonically decaying), `sync_dynamic_liquidity` scales active reserves `(x, y)` down by $\alpha = L_{\text{target}} / L_{\text{active}}$ **at constant $z$ (zero price impact)**, moves withdrawn matched pairs `min(dx, dy)` into `sheltered_usdc` (immune to expiry LVR!), and records unmatched residual outcome tokens in `sheltered_yes` / `sheltered_no` (owned pro-rata by LPs).
- **Swaps**:
  - **Buy YES (`side = 0`, `usdc_in`)**: Deduct fee -> mint `net_in` complete sets -> `y_new = y + net_in` -> solve strictly increasing convex $g(z) = L(\phi(z) + z\Phi(z)) = y_{\text{new}}$ via bounded Newton-Raphson + bisection safeguard -> `x_new = ceil(y_new - L * z_new)` -> `yes_out = x + net_in - x_new`.
  - **Buy NO (`side = 1`, `usdc_in`)**: Symmetrically `x_new = x + net_in` -> solve $h(z) = L(\phi(z) - z\Phi(-z)) = x_{\text{new}}$ -> `y_new = ceil(x_new + L * z_new)` -> `no_out = y + net_in - y_new`.
  - **Sell YES (`side = 0`, `shares_in`)**: **O(1) Closed-Form!** $z_{\text{new}} = \frac{(y - x) - \text{shares\_in}}{L}$ -> `y_new = ceil(L * (phi(z_new) + z_new * Phi(z_new)))` -> `gross_usdc = y - y_new` -> deduct fee -> credit `net_usdc` to user!
  - **Sell NO (`side = 1`, `shares_in`)**: **O(1) Closed-Form!** $z_{\text{new}} = \frac{(y - x) + \text{shares\_in}}{L}$ -> `x_new = ceil(L * (phi(z_new) - z_new * Phi(-z_new)))` -> `gross_usdc = x - x_new` -> deduct fee -> credit `net_usdc` to user!

---

## 3. Program Derived Addresses (PDAs)
All PDAs derived from the deployed `PROGRAM_ID`:
1. **`ProtocolConfig`**: `seeds = [b"config"]`
2. **`UserAccount`**: `seeds = [b"user", user_pubkey]` (global Devnet margin & Test-USDC account for the user)
3. **`Market`**: `seeds = [b"market", &market_id.to_le_bytes()]` (`market_id: u64`)
4. **`SpotPosition`**: `seeds = [b"spot", market_pubkey, user_pubkey]` (holds user's `yes_shares`, `no_shares`, `lp_shares` for a specific market)
5. **`PerpPosition`**: `seeds = [b"perp", market_pubkey, user_pubkey]` (holds user's isolated-margin leveraged prediction perp position for a specific market)

---

## 4. Account Binary Layouts (Little-Endian Borsh, Fixed-Size with 8-Byte Type Tag)

Every account starts with an 8-byte ASCII discriminator tag for strict type verification:
- `ProtocolConfig`: `b"PPMCFG01"`
- `UserAccount`:    `b"PPMUSR01"`
- `Market`:         `b"PPMMKT01"`
- `SpotPosition`:   `b"PPMSPT01"`
- `PerpPosition`:   `b"PPMPRP01"`

### `ProtocolConfig`
| Field | Type | Description |
|---|---|---|
| `tag` | `[u8; 8]` | `b"PPMCFG01"` |
| `admin` | `[u8; 32]` | Protocol authority / oracle resolver |
| `market_count` | `u64` | Total created markets |
| `insurance_vault_usdc` | `u64` | Protocol insurance & fee reserve (micro-USDC) |
| `swap_fee_bps` | `u16` | Default 20 |
| `perp_fee_bps` | `u16` | Default 10 |
| `max_leverage_x` | `u8` | Default 5 |
| `maintenance_margin_bps` | `u16` | Default 800 |
| `liquidation_bounty_bps` | `u16` | Default 250 |
| `bump` | `u8` | PDA bump |

### `UserAccount`
| Field | Type | Description |
|---|---|---|
| `tag` | `[u8; 8]` | `b"PPMUSR01"` |
| `owner` | `[u8; 32]` | User wallet pubkey |
| `usdc_balance` | `u64` | Available Test-USDC collateral (micro-USDC) |
| `total_faucet_claimed` | `u64` | Cumulative Devnet faucet minted |
| `total_trades` | `u64` | Lifetime trade count |
| `total_liquidations` | `u64` | Lifetime keeper liquidations executed |
| `bump` | `u8` | PDA bump |

### `Market`
| Field | Type | Description |
|---|---|---|
| `tag` | `[u8; 8]` | `b"PPMMKT01"` |
| `market_id` | `u64` | Sequential market ID (`0, 1, 2, ...`) |
| `authority` | `[u8; 32]` | Creator/resolver pubkey |
| `symbol` | `[u8; 16]` | UTF-8 zero-padded ticker (e.g., `SOL-160-DEC15`) |
| `question` | `[u8; 96]` | UTF-8 zero-padded question text |
| `asset_code` | `u8` | `0=SOL, 1=BTC, 2=ETH, 3=CUSTOM` |
| `strike_price_e6` | `u64` | Target USD threshold (6 decimals) |
| `open_ts` | `i64` | Unix timestamp opened |
| `expiry_ts` | `i64` | Unix timestamp expiry |
| `min_tau_secs` | `i64` | Floor for dynamic `L(t)` (e.g., `3600`) |
| `l0_e6` | `u64` | Initial base liquidity parameter `L_0` (micro-USDC) |
| `l_active_e6` | `u64` | Current active dynamic liquidity `L(t)` (micro-USDC) |
| `x_yes_e6` | `u64` | Active AMM YES reserve |
| `y_no_e6` | `u64` | Active AMM NO reserve |
| `sheltered_usdc_e6` | `u64` | LVR-sheltered USDC automatically withdrawn by `L(t)` decay |
| `sheltered_yes_e6` | `u64` | Unmatched withdrawn YES shares owned by LPs |
| `sheltered_no_e6` | `u64` | Unmatched withdrawn NO shares owned by LPs |
| `total_lp_shares` | `u64` | Total LP shares issued |
| `vault_usdc_e6` | `u64` | Total USDC backing spot pool + LP reserves |
| `cumulative_volume_e6` | `u64` | Cumulative spot + perp notional volume |
| `cumulative_fees_e6` | `u64` | Cumulative fees collected |
| `last_prob_e9` | `u64` | Last `pm-AMM` implied probability `P_YES` (1e9 scale) |
| `long_oi_e6` | `u64` | Total open long perp size (in YES-equivalent micro-units) |
| `short_oi_e6` | `u64` | Total open short perp size (in YES-equivalent micro-units) |
| `cum_funding_e9` | `i128` | Cumulative funding index per unit size (positive = longs pay shorts) |
| `last_funding_ts` | `i64` | Last funding crank timestamp |
| `oracle_spot_e6` | `u64` | Last keeper-pushed mainnet spot price (informational / resolution ref) |
| `oracle_fair_prob_e9` | `u64` | Last keeper-pushed Black-Scholes perp-implied fair prob (1e9) |
| `oracle_updated_ts` | `i64` | Timestamp of last oracle telemetry update |
| `status` | `u8` | `0=Active, 1=ResolvedYes, 2=ResolvedNo` |
| `bump` | `u8` | PDA bump |

### `SpotPosition`
| Field | Type | Description |
|---|---|---|
| `tag` | `[u8; 8]` | `b"PPMSPT01"` |
| `market` | `[u8; 32]` | Market PDA pubkey |
| `owner` | `[u8; 32]` | User pubkey |
| `yes_shares_e6` | `u64` | Owned YES outcome shares |
| `no_shares_e6` | `u64` | Owned NO outcome shares |
| `lp_shares` | `u64` | Owned dynamic `pm-AMM` LP shares |
| `bump` | `u8` | PDA bump |

### `PerpPosition`
| Field | Type | Description |
|---|---|---|
| `tag` | `[u8; 8]` | `b"PPMPRP01"` |
| `market` | `[u8; 32]` | Market PDA pubkey |
| `owner` | `[u8; 32]` | User pubkey |
| `is_open` | `u8` | `0=Closed, 1=Open` |
| `direction` | `u8` | `0=Long YES Prob, 1=Short YES Prob` |
| `size_e6` | `u64` | Position size in binary contract units (1e6 = 1 contract paying $1 at P=1) |
| `entry_prob_e9` | `u64` | Entry probability `P_entry` (1e9) |
| `collateral_e6` | `u64` | Isolated USDC margin posted (micro-USDC) |
| `entry_cum_funding_e9` | `i128` | Snapshot of `market.cum_funding_e9` at open/last modify |
| `opened_ts` | `i64` | Timestamp opened |
| `bump` | `u8` | PDA bump |

---

## 5. Instructions (`u8` Discriminator + Borsh Payload)

| Tag | Name | Accounts | Payload |
|---:|---|---|---|
| `0` | `InitConfig` | `[signer] admin`, `[writable] config_pda`, `system_program` | `{ swap_fee_bps: u16, perp_fee_bps: u16, max_leverage_x: u8, maintenance_margin_bps: u16, liquidation_bounty_bps: u16 }` |
| `1` | `InitAndFaucet` | `[signer] user`, `[writable] user_pda`, `system_program` | `{ amount_e6: u64 }` (creates `UserAccount` if uninitialized; mints up to `10_000_000_000` = 10,000 Test-USDC per call on Devnet) |
| `2` | `CreateMarket` | `[signer] authority`, `[writable] config_pda`, `[writable] user_pda`, `[writable] market_pda`, `[writable] spot_pda`, `system_program` | `{ market_id: u64, symbol: [u8; 16], question: [u8; 96], asset_code: u8, strike_price_e6: u64, expiry_ts: i64, min_tau_secs: i64, initial_l0_e6: u64, initial_prob_e9: u64 }` |
| `3` | `SwapSpot` | `[signer] user`, `[writable] config_pda`, `[writable] user_pda`, `[writable] market_pda`, `[writable] spot_pda`, `system_program` | `{ is_buy: u8, outcome: u8, amount_in_e6: u64, min_amount_out_e6: u64 }` (`outcome: 0=YES, 1=NO`; `is_buy: 1=buy with USDC, 0=sell shares for USDC`) |
| `4` | `AddLiquidity` | `[signer] user`, `[writable] user_pda`, `[writable] market_pda`, `[writable] spot_pda`, `system_program` | `{ usdc_amount_e6: u64, min_lp_shares: u64 }` |
| `5` | `RemoveLiquidity` | `[signer] user`, `[writable] user_pda`, `[writable] market_pda`, `[writable] spot_pda` | `{ lp_shares_burn: u64, min_usdc_out_e6: u64 }` |
| `6` | `OpenOrModifyPerp` | `[signer] user`, `[writable] config_pda`, `[writable] user_pda`, `[writable] market_pda`, `[writable] perp_pda`, `system_program` | `{ direction: u8, collateral_e6: u64, leverage_bps: u32 }` (`leverage_bps` in `[10_000, 50_000]` = `1.0x..5.0x`; `notional = collateral * leverage_bps / 10_000`; `size_e6 = notional * 1e9 / mark_prob_e9` for Long or `notional * 1e9 / (1e9 - mark_prob_e9)` for Short — actually even cleaner: **linear probability contract** where `size_e6 = notional_e6` so 1 contract has max $1 notional and `PnL = ± size_e6 * (P_mark - P_entry) / 1e9`! Let's use **linear probability contracts**: `size_e6 = collateral_e6 * leverage_bps / 10_000`, `max_notional = size_e6`, `unrealized_pnl = signed(direction) * size_e6 * (P_mark - P_entry) / 1e9`! Crystal clear, bounded, zero divide-by-zero!) |
| `7` | `ClosePerp` | `[signer] user`, `[writable] config_pda`, `[writable] user_pda`, `[writable] market_pda`, `[writable] perp_pda` | `{}` |
| `8` | `CrankFundingAndOracle` | `[signer] keeper`, `[writable] market_pda` | `{ oracle_spot_e6: u64, oracle_fair_prob_e9: u64 }` (permissionlessly decays `L(t)` & accrues funding; updates informational perp-implied oracle telemetry if caller is market authority or any keeper when fresh) |
| `9` | `LiquidatePerp` | `[signer] keeper`, `[writable] config_pda`, `[writable] keeper_user_pda`, `[writable] market_pda`, `[writable] target_perp_pda`, `system_program` | `{}` (permissionless! Succeeds iff target position equity `< maintenance_margin_bps * size_e6 / 10_000`; pays keeper bounty directly to `keeper_user_pda.usdc_balance` and sweeps residual to `config.insurance_vault_usdc`) |
| `10` | `ResolveMarket` | `[signer] authority`, `[writable] market_pda` | `{ outcome: u8, settled_spot_e6: u64 }` (`outcome: 1=ResolvedYes, 2=ResolvedNo`) |
| `11` | `ClaimSettled` | `[signer] user`, `[writable] config_pda`, `[writable] user_pda`, `[writable] market_pda`, `[writable] spot_pda`, `[writable] perp_pda` (optional/may be closed) | `{}` (settles winning spot shares 1:1 to USDC, redeems remaining LP value, and settles any open perp at `P_final = 1.0` or `0.0`) |

---

## 6. Linear Probability Perp Accounting (Crystal-Clear Solvency)
- `notional_e6 = size_e6` (each contract represents `$1.00` binary payoff exposure, so a `5x` position with `$100` collateral has `size_e6 = 500_000_000` = `500` contracts).
- At mark probability `P_mark = market.last_prob_e9`:
  - **Long YES**: `raw_pnl_e6 = (size_e6 as i128) * ((P_mark as i128) - (entry_prob_e9 as i128)) / 1_000_000_000`
  - **Short YES**: `raw_pnl_e6 = (size_e6 as i128) * ((entry_prob_e9 as i128) - (P_mark as i128)) / 1_000_000_000`
  - **Funding**: `funding_delta = market.cum_funding_e9 - pos.entry_cum_funding_e9`;
    - Long pays `funding_pnl = -(size_e6 as i128) * funding_delta / 1_000_000_000`
    - Short receives `funding_pnl = +(size_e6 as i128) * funding_delta / 1_000_000_000`
  - **Equity**: `equity_e6 = (collateral_e6 as i128) + raw_pnl_e6 + funding_pnl`
  - **Maintenance Margin Required**: `maint_req_e6 = (size_e6 as i128) * (maintenance_margin_bps as i128) / 10_000` (`8%` of `size_e6`).
  - **Liquidatable iff**: `equity_e6 < maint_req_e6`!
  - Check leverage sensitivity: at `5x` leverage (`collateral = 20% of size`), a **`-12%` probability move** against the trader (`20% -> 8%`) triggers liquidation! That gives dramatic, realistic, easy-to-verify on-chain liquidation mechanics for both our keeper bot and judges!
  - **Solvency Guarantee**: On `ClosePerp` / `ClaimSettled`, payout is `clamp(equity_e6, 0, user_collateral + insurance_vault_usdc)` — positive PnL is funded from perp counterparty pool / insurance vault (`config.insurance_vault_usdc`, seeded by protocol + fees + liquidation residuals) so user withdrawals NEVER underflow or break vault accounting.
