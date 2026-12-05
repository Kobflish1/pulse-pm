# PulsePM v2 — Canonical Solana Protocol & Wire Specification

> **Product**: **PulsePM v2** — Manipulation-Proof 5x Binary Perps & Dynamic `pm-AMM` on Solana  
> **Target Track**: Solana Foundation Online Hackathon — Perps & Prediction Markets (`$50,000` USDC, deadline `2026-12-08T21:00:00Z`)  
> **Architecture**: Pure Native Solana Rust SBF Program (`solana-program 2.2.1` + `borsh 1.5.5`, compiled via `cargo-build-sbf` to `297,096 B` `<= 327,680 B`) — zero Anchor overhead, **0** `f32`/`f64`, **0** `unwrap`/`expect`/`panic!`, **0** `unsafe`, frozen **905-byte** 5-PDA ABI (`PPM*02`), **17 instructions** (Tags `0..16`), **3 structured `PPMEVT02` events**, empirically verified Agave 4.4.2 SBF peak `57,034 CU` across all 17 single instructions (`<= 68,000 CU` ceiling; `38,130 CU` warm equilibrium / `52,558 CU` warm toxicity-surge `SwapSpot` Buy `<= 55,000 CU`; `19,802 CU` O(1) Sell).

---

## 1. Numeric Conventions & Protocol v2 Constants

- **USDC / Outcome Token Unit**: 6 decimals (`1 USDC = 1_000_000` micro-USDC, `u64`).
- **Fixed-Point Scales**:
  - Probability / Funding Scale: `FP_SCALE = 1_000_000_000` (`1e9`).
  - Binary Fixed-Point Scale (Gaussian Q40 & MasterChef accumulator): `ONE_Q40 = 1 << 40` (`1_099_511_627_776`).
- **Probability Bounds**: `prob_e9 ∈ [1_000_000, 999_000_000]` (`[0.001, 0.999]`, `z ∈ [-3.090232306, +3.090232306]`).
- **Fees, Margin & Risk Parameters** (`10_000 bps = 100%`):
  - **Dynamic Spot Swap Fee**: Base `20 bps` (`0.20%`, 80% LP via Q40 MasterChef / 20% Insurance) + Toxicity surcharge (1% EWMA deadband, up to `+100 bps`) + Expiry-Decay Gamma surcharge (up to `+30 bps`), capped at `max(base_fee_bps, 150 bps)`. Fees use strictly uncapped `ceil_div_u64` and fail closed (`ZeroOutput`) if `net_usdc == 0`.
  - **Perp Open/Close Fee**: `10 bps` (`0.10%`) to Insurance; **50% discount (`5 bps`)** strictly when `reduces_skew == true` (non-polarity-flipping trade opposing the heavier OI side).
  - **Perp Margin & Leverage**: Max leverage `5x` (`20%` initial margin), Maintenance margin `800 bps` (`8%`), Target post-partial-liquidation margin `1_200 bps` (`12%`), Liquidation keeper bounty `200 bps` (`2.0%`), Partial-liquidation insurance penalty `100 bps` (`1.0%`), Minimum perp collateral `1_000_000` (`$1.00`).
  - **OI & Solvency Caps**: Per-market gross OI `<= 4 × L_active`; per-market net skew `<= 2 × L_active`; global active net perp OI `<= max_skew_ins_bps (50%) × insurance_vault_usdc`; initial Devnet insurance vault `100,000 Test-USDC`; default ADL threshold `20,000 Test-USDC`.
  - **EWMA Mark Parameters**: Default half-life `60s` (`MIN_EWMA_HALF_LIFE_SECS = 10s`), velocity clamp `2_500_000 / s` (`0.25%/s`), applied **post-decay**.
  - **Funding Rate Cap**: `±50 bps / hour`, fused into a single `i128` division with unconditional `last_funding_ts` advance.
  - **Market Creation Bounds**: Admin-gated (`cfg.admin`), `duration <= 365 days (31_536_000 s)`, `strike_price_e6 > 0` for Pyth-backed markets, `initial_l0_e6 >= 10_000_000` (`$10`).
  - **Devnet Faucet Gate**: Tag 1 `InitAndFaucet` (`<= 10,000 Test-USDC / call`) is feature-gated behind Cargo feature `devnet-faucet` (`default = ["devnet-faucet"]`; returns `PulseError::Unauthorized` under `--no-default-features` without altering the 17-tag ABI).

---

## 2. Paradigm Dynamic `pm-AMM` & Manipulation-Proof Perp Math

### 2.1 Static Gaussian Invariant & Dynamic `L(t)` Decay
For active YES reserve $x$, NO reserve $y$, and active liquidity $L > 0$ with $z = \frac{y - x}{L}$:

$$F(x, y; L) = L\left(\phi(z) + z\,\Phi(z)\right) - y \le 0, \qquad P_{\text{YES}} = \Phi(z), \qquad V(P) = L\,\phi(z)$$

- **Dominant-Coordinate Reserve Tightening (`reserves_from_z_l`)**: Tightens $x$ when $z \ge 0$ ($|\partial F/\partial x| = \Phi(z) \ge 0.5$) and $y$ when $z < 0$ ($|\partial F/\partial y| = \Phi(-z) > 0.5$), guaranteeing $F(x, y; L) \le 0$ fail-closed up to `$100M+` pools.
- **Overflow-Safe Dynamic Schedule (`compute_dynamic_l_target`)**: Normalizes remaining duration $\tau = \max(\text{expiry} - t,\; \tau_{\min})$ shift-safely before `<< 80` and `isqrt_u128`, preventing `u128` shift overflow for any `i64`.
- **Hysteresis & Ceiling-Safe Decay (`sync_dynamic_liquidity`)**: Applies a `25 bps` relative decay hysteresis (always executing at `expiry_ts`) and `ceil_div_u64` reserve scaling so $F(x', y'; L') \le 0$ holds across arbitrary 1-second cranks. Matched withdrawn sets $\min(\Delta x, \Delta y)$ enter `sheltered_usdc_e6` and accrue via `acc_sheltered_per_lp_q40`.
- **Warm-Start Buy Solver & O(1) Closed-Form Sell**:
  - **Buy YES / Buy NO**: Pre-includes known `gamma_bps` on Pass 1, warm-starts convexity-bracketed `solve_g_inverse_q40_warm` from `z_pre_q`, fuses `(F, Φ, z)` into `eval_f_and_cdf_q40`, and warm-starts Pass 2 (toxicity surge only) in `[z_pre_q, q1.z_new_q]` (1 Newton step) with fail-closed `f_final <= f_target` verification.
  - **Sell YES / Sell NO**: O(1) closed-form $z_{\text{new}} = \frac{(y - x) \mp \Delta}{L}$, ceiling-rounded post-trade reserve, uncapped `ceil_div_u64` dynamic fee, fail-closed `ZeroOutput` if `net_usdc == 0`.
- **Anti-Theft Liquidity Provision & OI-Backed Removal**:
  - **`AddLiquidity` (Tag 4)**: Charges ceiling-safe reserve contributions capped at `usdc_amount_e6` while flooring `add_l_active`, `add_l0`, and `minted_lp` (requiring `minted_lp > 0 && add_l_active > 0`), eliminating split-floor dust share theft. Resets `sheltered_debt_e6 = ceil(lp_shares * acc / 2^40)` for zero pre-deposit dilution.
  - **`RemoveLiquidity` (Tag 5)**: Auto-harvests MasterChef yield, uses ceiling-safe `sub_l_active` / `sub_l0`, and enforces `l_after >= max(MIN_ACTIVE_L_E6, ceil((long_oi + short_oi)/4), ceil(|long_oi - short_oi|/2))` so LPs cannot thin curve depth beneath open perps. Remains enabled while paused (user exit).

### 2.2 Post-Decay EWMA Flash-Shield, Dual-Price Fills & Risk Caps
- **Post-Decay Velocity-Clamped EWMA (`compute_ewma_mark_prob`)**:
  1. Clamp effective timestamp `eff_ts = min(now_ts, expiry_ts)`. If `eff_ts <= last_mark_ts`, `dt = 0 => ΔEWMA = 0` strictly (same-slot flash-swap immunity).
  2. Apply exact Q40 exponential decay **FIRST**: `decay_q40 = exp_neg_q40(dt * LN2_Q40 / half_life)` toward raw `last_prob_e9`.
  3. Apply velocity clamp **POST-DECAY**: `ewma_new = raw_new.clamp(ewma - max_vel * dt, ewma + max_vel * dt)`. Time-subdivision invariant against 1-second crank spam!
- **Non-Polarity-Flipping Skew & Dual-Price Fill (`validate_perp_open_risk_caps`, `compute_dual_fill_prob`)**:
  - `!cfg.paused` enforced **unconditionally** on every perp open/modify.
  - Polarity flip (`(old_signed > 0 && new_signed < 0) || (old_signed < 0 && new_signed > 0)`) NEVER qualifies as `reduces_skew`.
  - `Long Open / Short Close`: `min(PROB_MAX, max(P_spot, P_ewma) + skew_spread)`.
  - `Short Open / Long Close`: `max(PROB_MIN, min(P_spot, P_ewma) - skew_spread)`.
  - Post-open EWMA check requires `post_eq > maint_req` (8%) AND either `post_eq >= 12%` (fresh opens, compatible with 5x opens after spread) OR strict margin-ratio improvement on modifies.
  - **Zero-Forgive Funding**: Unpaid negative funding is never forgiven or dumped into `bad_debt_e6` on `OpenOrModifyPerp` or `AdlDeleveragePerp`.

### 2.3 Closed-Form Partial Liquidation, O(1) ADL & Active-Only Global Net OI
- **Partial Liquidation (`plan_active_liquidation`)**: When `maint_req > equity > crit_floor (3%)`:
  $$dS = \left\lceil \frac{m_{\text{target}} \cdot S - 10{,}000 \cdot E + 20{,}000}{m_{\text{target}} - (b_{\text{bounty}} + p_{\text{ins}})} \right\rceil$$
  Restores surviving position strictly to `>= 12%` margin with exact micro-USDC conservation. Below `3%` equity, executes 100% full close (`bounty = min(nominal, equity/2, collateral)` when solvent; `min(1% collateral, nominal)` when insolvent).
- **Active-Only Global Net OI & Bad-Debt Recovery**:
  - `cfg.global_net_perp_oi_e6` tracks strictly `ACTIVE` markets; resolution (`ResolveMarket` and `ResolveMarketPyth`) retires `|long_oi - short_oi|` atomically once.
  - Resolved losing perps with net positive funding (`raw_pnl + funding_pnl > 0`) preserve net profit subject to `bad_debt_e6` haircut and `insurance_vault_usdc` solvency cap.
  - Stranded `bad_debt_e6` clears automatically when `total_locked_perp_collateral_e6 == 0` AND absorbs from insurance surplus (`insurance - adl_threshold`) on explicit admin recovery unpause (`SetProtocolPaused(0)` from `1`).
  - `AdlDeleveragePerp` evaluates `raw_pnl > 0 && net_pnl > 0` pre-mutation, settles unpaid funding from chunk profit before payout, and caps `close_size <= old_skew` when `bad_debt_e6 == 0`.

### 2.4 Trustless Pyth `PriceUpdateV2` Unique Expiry-Crossing Settlement
- Verifies account owner == `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`, 8-byte discriminator `0x22f123639d7ef4cd`, `VerificationLevel::Full (1)` (rejecting `Partial (0)`), exact 32-byte `feed_id`, `raw_price > 0`, `expo ∈ [-12, 0]`, `prev_publish_time <= publish_time`, forward skew `publish_time <= now_ts + 30`, and exact BigInt confidence guard `raw_conf * 10_000 <= raw_price * 200` (`<= 200 bps`).
- **Two-Tier Window (`validate_settlement_window`)**:
  - **Unique Expiry Crossing** (`prev_publish_time < expiry_ts && publish_time >= expiry_ts`): Valid at ANY `now_ts >= expiry_ts`.
  - **Tier-1 (`now_ts <= expiry_ts + 600`)**: Accepts **EXCLUSIVELY** the unique expiry-crossing update (eliminates 10-minute historical VAA cherry-picking).
  - **Tier-2 (`now_ts > expiry_ts + 600`, liveness fallback)**: Accepts either the unique expiry-crossing update OR a strictly fresh live update (`publish_time >= expiry_ts && now_ts - publish_time <= 30`).
- **Canonical Push PDA Crank Guard**: `CrankFundingAndOracle` on Pyth-backed markets accepts telemetry only from canonical shard-0 Push PDA (`derivePythPushShard0Pda(feed_id)` under `pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT`) with strictly monotonic `publish_time > market.oracle_updated_ts`, preserving `oracle_fair_prob_e9`.

---

## 3. Program Derived Addresses (PDAs) & Frozen 905-Byte v2 ABI (`PPM*02`)

All 5 PDAs enforce exact length, program owner, 8-byte ASCII tag, and canonical `create_program_address` verification inside `load()`:

| Account | PDA Seeds | Tag | Exact Size |
|---|---|---|---:|
| `ProtocolConfig` | `[b"config"]` | `PPMCFG02` | **105 B** |
| `UserAccount` | `[b"user", user_pubkey]` | `PPMUSR02` | **81 B** |
| `Market` | `[b"market", market_id.to_le_bytes()]` | `PPMMKT02` | **475 B** |
| `SpotPosition` | `[b"spot", market_pda, user_pubkey]` | `PPMSPT02` | **105 B** |
| `PerpPosition` | `[b"perp", market_pda, user_pubkey]` | `PPMPRP02` | **139 B** |
| **Total Schema** | **5 Canonical PDAs** | **`PPM*02`** | **905 B** |

### `ProtocolConfig` (`105 B` · `PPMCFG02`)
| Field | Type | Description |
|---|---|---|
| `tag` | `[u8; 8]` | `b"PPMCFG02"` |
| `admin` | `[u8; 32]` | Protocol authority / pause & emergency admin |
| `market_count` | `u64` | Sequential market counter |
| `insurance_vault_usdc` | `u64` | Protocol insurance & perp counterparty reserve (e6) |
| `total_locked_perp_collateral_e6` | `u64` | Total isolated margin locked across all open perps |
| `bad_debt_e6` | `u64` | Outstanding socialized bad debt triggering ADL when `> 0` |
| `adl_threshold_usdc` | `u64` | Insurance floor below which ADL activates (default `20,000 USDC`) |
| `global_net_perp_oi_e6` | `u64` | Active-only sum of per-market `|long_oi - short_oi|` |
| `swap_fee_bps` | `u16` | Base spot swap fee (default `20`) |
| `perp_fee_bps` | `u16` | Base perp open/close fee (default `10`) |
| `max_leverage_x` | `u8` | Max leverage (default `5`) |
| `maintenance_margin_bps` | `u16` | Maintenance margin (default `800` = 8%) |
| `liquidation_bounty_bps` | `u16` | Keeper liquidation bounty (default `200` = 2%) |
| `liq_ins_penalty_bps` | `u16` | Partial-liq insurance penalty (default `100` = 1%) |
| `target_partial_margin_bps` | `u16` | Post-partial-liq target margin (default `1200` = 12%) |
| `max_skew_ins_bps` | `u16` | Global net OI cap as bps of insurance (default `5000` = 50%) |
| `paused` | `u8` | Circuit breaker (`0 = active`, `1 = paused`) |
| `bump` | `u8` | Canonical PDA bump |

### `UserAccount` (`81 B` · `PPMUSR02`)
| Field | Type | Description |
|---|---|---|
| `tag` | `[u8; 8]` | `b"PPMUSR02"` |
| `owner` | `[u8; 32]` | User wallet pubkey |
| `usdc_balance` | `u64` | Available Test-USDC collateral (e6) |
| `total_faucet_claimed` | `u64` | Cumulative Devnet faucet minted |
| `total_trades` | `u64` | Lifetime trade count |
| `total_liquidations` | `u64` | Lifetime keeper liquidations executed |
| `total_adl_events` | `u64` | Lifetime ADL executions / participations |
| `bump` | `u8` | Canonical PDA bump |

### `Market` (`475 B` · `PPMMKT02`)
| Field | Type | Description |
|---|---|---|
| `tag` | `[u8; 8]` | `b"PPMMKT02"` |
| `market_id` | `u64` | Sequential market ID (`0, 1, 2, ...`) |
| `authority` | `[u8; 32]` | Creator / emergency authority |
| `symbol` | `[u8; 16]` | UTF-8 zero-padded ticker (e.g., `ETH-1450-DEC17`) |
| `question` | `[u8; 96]` | UTF-8 zero-padded market question |
| `asset_code` | `u8` | `0=SOL, 1=BTC, 2=ETH, 3=CUSTOM` |
| `strike_price_e6` | `u64` | USD strike threshold (6 decimals, `> 0` for Pyth markets) |
| `open_ts` / `expiry_ts` / `min_tau_secs` | `3 × i64` | Lifecycle timestamps & dynamic `L(t)` time floor |
| `l0_e6` / `l_active_e6` | `2 × u64` | Initial `L₀` and current active `L(t)` |
| `x_yes_e6` / `y_no_e6` | `2 × u64` | Active Gaussian `pm-AMM` YES & NO reserves |
| `sheltered_usdc_e6` / `sheltered_yes_e6` / `sheltered_no_e6` | `3 × u64` | LVR-sheltered USDC & unmatched residual LP outcome tokens |
| `total_lp_shares` / `vault_usdc_e6` | `2 × u64` | Total LP supply & isolated spot/LP vault backing |
| `cumulative_volume_e6` / `cumulative_fees_e6` | `2 × u64` | Cumulative notional volume & protocol/LP fees |
| `last_prob_e9` | `u64` | Latest `pm-AMM` implied spot probability `P_YES` (1e9) |
| `long_oi_e6` / `short_oi_e6` | `2 × u64` | Open perp long & short contract size |
| `cum_funding_e9` / `last_funding_ts` | `i128` / `i64` | Cumulative funding index & last advance timestamp |
| `oracle_spot_e6` / `oracle_fair_prob_e9` / `oracle_updated_ts` | `2 × u64` / `i64` | Informational spot & Black-Scholes telemetry |
| `pyth_feed_id` | `[u8; 32]` | 32-byte Pyth feed ID (all-zero for non-Pyth custom markets) |
| `ewma_mark_prob_e9` / `last_mark_ts` | `u64` / `i64` | Post-decay velocity-clamped EWMA mark probability & timestamp |
| `ewma_half_life_secs` / `max_mark_vel_e9_per_sec` | `2 × u32` | EWMA decay half-life (`>= 10s`) & per-second velocity clamp |
| `acc_sheltered_per_lp_q40` | `u128` | Q40 MasterChef accumulator per LP share |
| `total_swaps` / `total_perp_trades` / `last_trade_ts` | `2 × u32` / `i64` | On-chain activity telemetry counters |
| `settled_pyth_conf_e6` / `settled_pyth_slot` | `2 × u64` | Proven Pyth confidence interval & slot at settlement |
| `unresolved_losing_oi_e6` / `settlement_bounty_e6` | `2 × u64` | Remaining unswept losing perp OI & escrowed Pyth settlement bounty |
| `status` / `bump` | `2 × u8` | `0=Active, 1=ResolvedYes, 2=ResolvedNo` (offset 473) & bump (offset 474) |

### `SpotPosition` (`105 B` · `PPMSPT02`)
`tag [u8;8]`, `market [u8;32]`, `owner [u8;32]`, `yes_shares_e6 u64`, `no_shares_e6 u64`, `lp_shares u64`, `sheltered_debt_e6 u64`, `bump u8`.

### `PerpPosition` (`139 B` · `PPMPRP02`)
`tag [u8;8]`, `market [u8;32]`, `owner [u8;32]`, `is_open u8`, `direction u8`, `size_e6 u64`, `entry_prob_e9 u64`, `collateral_e6 u64`, `entry_cum_funding_e9 i128`, `opened_ts i64`, `realized_pnl_e6 i64`, `partial_liq_count u32`, `adl_count u32`, `bump u8`.

---

## 4. All 17 Instructions (Tags `0..16`, Exact Wire Sizes & Account Metas)

| Tag | Name | Wire Bytes | Accounts (`S`=Signer, `W`=Writable, `RO`=Read-Only) | Summary |
|---:|---|---:|---|---|
| `0` | `InitConfig` | `18 B` | `admin(S,W)`, `config(W)`, `system` | Initialize `ProtocolConfig` (`105 B`) with `adl_threshold_usdc` |
| `1` | `InitAndFaucet` | `9 B` | `user(S,W)`, `user_pda(W)`, `system` | Devnet onboarding + mint `<= 10k` tUSDC (`devnet-faucet` feature-gated) |
| `2` | `CreateMarket` | `210 B` | `authority(S,W)`, `config(W)`, `user_pda(W)`, `market(W)`, `spot(W)`, `system` | Admin-curated market creation, bounds checks, creator LP & Pyth bounty escrow |
| `3` | `SwapSpot` | `19 B` | `user(S,W)`, `config(W)`, `user_pda(W)`, `market(W)`, `spot(W)`, `system` | Warm-start Buy / O(1) Sell with dynamic toxicity+gamma fee & `SwapEvent` |
| `4` | `AddLiquidity` | `17 B` | `user(S,W)`, `config(RO)`, `user_pda(W)`, `market(W)`, `spot(W)`, `system` | Ceiling-safe zero-dilution LP add preserving `F <= 0` |
| `5` | `RemoveLiquidity` | `17 B` | `user(S,W)`, `config(RO)`, `user_pda(W)`, `market(W)`, `spot(W)` | Auto-harvest + OI-backed pro-rata LP burn (open while paused) |
| `6` | `OpenOrModifyPerp` | `22 B` | `user(S,W)`, `config(W)`, `user_pda(W)`, `market(W)`, `perp(W)`, `system` | 1x–5x perp with Dual-Price fill, `limit_prob_e9`, zero-forgive funding, 12% guard |
| `7` | `ClosePerp` | `9 B` | `user(S,W)`, `config(W)`, `user_pda(W)`, `market(W)`, `perp(W)` | Close perp with `min_payout_e6` slippage guard & `PerpEvent` (open while paused) |
| `8` | `CrankFundingAndOracle` | `17 B` | `keeper(S)`, `market(W)`, `?pyth_price_update(RO)` | Permissionless `L(t)` + post-decay EWMA + fused funding + canonical shard-0 Pyth |
| `9` | `LiquidatePerp` | `1 B` | `keeper(S,W)`, `config(W)`, `keeper_user(W)`, `market(W)`, `target_perp(W)`, `system` | Closed-form partial/full liq (active) or resolved loser sweep (`PerpEvent`) |
| `10` | `ResolveMarket` | `10 B` | `admin(S)`, `config(W)`, `market(W)` | Emergency admin settlement (locked 24h on Pyth markets), retires active OI |
| `11` | `ClaimSettled` | `1 B` | `user(S,W)`, `config(W)`, `user_pda(W)`, `market(W)`, `spot(W)`, `?perp(W)` | Redeem winning spot, LP reserves & settled perp (`unresolved_losing_oi` guarded) |
| `12` | `MintMergeCompleteSet` | `10 B` | `user(S,W)`, `config(RO)`, `user_pda(W)`, `market(W)`, `spot(W)`, `system` | 0-bps `1 USDC ⇔ 1 YES + 1 NO` (Mint frozen at expiry/pause; Merge open pre-resolution) |
| `13` | `HarvestShelteredUsdc` | `1 B` | `user(S,W)`, `user_pda(W)`, `market(W)`, `spot(W)` | Withdraw accrued Q40 MasterChef LP fees + sheltered USDC (0 impact, open while paused) |
| `14` | `ResolveMarketPyth` | `1 B` | `cranker(S,W)`, `config(W)`, `cranker_user(W)`, `market(W)`, `pyth_price_update(RO)`, `system` | Permissionless Pyth `PriceUpdateV2::Full` unique-crossing settle + bounty + active OI retirement |
| `15` | `AdlDeleveragePerp` | `1 B` | `keeper(S)`, `config(W)`, `market(W)`, `target_perp(W)`, `target_user(W)` | Permissionless O(1) ADL of profitable heavy-side perp (zero-forgive funding, skew-polarity safe) |
| `16` | `SetProtocolPaused` | `2 B` | `admin(S)`, `config(W)` | Toggle circuit breaker (`0|1`); `1 -> 0` absorbs stranded `bad_debt_e6` from insurance surplus |

---

## 5. Structured On-Chain Events (`PPMEVT02` via `sol_log_data`)

All events begin with the 8-byte ASCII magic `b"PPMEVT02"` followed by `kind: u8` and are decoded with CPI-safe invocation-stack attribution in `sdk/src/events.ts`:

| Event | `kind` | Exact Bytes | Payload Summary |
|---|---:|---:|---|
| `SwapEvent` | `1` | **98 B** | `market_id`, `trader`, `flags` (`is_buy << 1 \| outcome`), `amount_in_e6`, `amount_out_e6`, `fee_e6`, `spot_prob_e9`, `ewma_prob_e9`, `ts` |
| `PerpEvent` | `2` | **90 B** | `market_id`, `trader`, `action_dir` (`action << 1 \| dir`, actions `0..5`: Open/Close/PartialLiq/FullLiq/Adl/ResolvedSweep), `size_delta_e6`, `fill_prob_e9`, `ewma_prob_e9`, `pnl_or_bounty_e6`, `ts` |
| `ResolveEvent` | `3` | **59 B** | `market_id`, `outcome`, `is_pyth`, `settled_spot_e6`, `settled_conf_e6`, `pyth_slot`, `bounty_e6`, `ts` |

---

## 6. Solana Actions `v2.2.1` Blinks Wire Contract (`actions/`)

- **Discovery**: `/actions.json` served at domain root (`actions/wrangler.toml` Cloudflare Workers edge deployment or local `http://127.0.0.1:8787`), mapping `/api/actions/*`, `/trade`, and `/trade/*`.
- **Headers on ALL Responses (`HEAD`, `GET`, `POST`, `OPTIONS`, and error paths)**:
  - `X-Action-Version: 2.2.1`
  - `X-Blockchain-Ids: solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`
  - `Access-Control-Allow-Origin: *`
- **Hardened POST Safeguards**: `MAX_BODY_BYTES = 16_384` (HTTP `413` on oversize), single batched `getMultipleAccountsInfo([configPda, marketPda, userPda, perpPda])`, active/unpaused/unexpired + direction validation, configurable `slippageBps`, and atomic-faucet perp collateral cap (`collateral + fee <= 10,000 USDC`) so first-time Blink users never revert with `InsufficientBalance (6016)`.
