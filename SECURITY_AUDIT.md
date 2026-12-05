# PulsePM v2 — Pass-2 Adversarial Security & Mathematical Audit

**Audit Date:** December 5, 2026 (Stage 3E Pass-2 Adversarial Red-Team Upgrade)  
**Scope:**
- Pure Native Solana Rust SBF Program: `program/src/{lib.rs, error.rs, instruction.rs, state.rs, events.rs, pm_amm_math.rs, risk_engine.rs, pyth_oracle.rs, processor.rs}`
- TypeScript SDK: `sdk/src/{config.ts, borsh.ts, pda.ts, instructions.ts, pmAmmMath.ts, pyth.ts, events.ts, dislocation.ts, client.ts}`
- Solana Actions `v2.2.1` Blinks Edge Handler & Server: `actions/src/{handler.ts, server.ts, index.ts}`, `actions/wrangler.toml`
- Permissionless Keeper CLI: `keeper/src/index.ts`
- Institutional Web Terminal & QA/Deploy Scripts: `app/src/**`, `scripts/{deploy_devnet.sh, visual_qa.py, publish_github.py}`
- Compiled SBF Artifact: `program/target/deploy/pulse_pm.so` (`297,096` bytes `<= 327,680 B`, SHA-256 `aef3dfa4556a14796823c45aad92a3ea76c7b8d1e1ccaeddc342e664c22bd753`)

---

## 1. Executive Summary

Following a 16-agent adversarial red-team audit (`tournament_16`, winner `gm_zero_exploit_security_hardening`, `100/100/100` L1 across all GMs, `0` position flips, `0` contradictions), **10 P0-CRITICAL**, **9 P1-HIGH**, and **4 P2-MEDIUM** defects — together with **all 8 cross-specialist RedTeam critique defects** — were surgically remediated without altering the frozen **905-byte** `PPM*02` 5-PDA ABI or the **17-tag** (`0..16`) instruction wire interface.

| Audit Domain | Result | Verified Evidence |
|---|---|---|
| **Determinism, Panic Safety & Mainnet Gate (`program/src/`)** | **PASS** | **0** `f32`/`f64`, **0** `unwrap()`/`expect()`, **0** `panic!`, **0** `unsafe`; `--no-default-features` compiles cleanly (`devnet-faucet` feature gate on Tag 1). |
| **SBF Binary Footprint (`pulse_pm.so`)** | **PASS** | **`297,096` bytes** (`290.1 KB`), strictly below the `327,680 B` (320 KB) ceiling. |
| **Rust Unit, Fuzz & Exploit Regression Suite** | **PASS** | **`32/32 PASS`** (`test_01..test_32`), including **2,000-swap** dynamic-decay fuzz (`0` drift) and **10 new P0/P1 negative exploit proofs (`test_23..test_32`)**. |
| **Frozen 905 B ABI & Cross-Language Parity (`@pulsepm/sdk`)** | **PASS** | **`47/47 PASS`** offline — bit-for-bit Rust↔TS Borsh, post-decay EWMA vectors (`dt=0 -> 500_000_000n`, `dt=10 -> 521_820_256n`, `dt=60 -> 550_000_000n`), Pyth `prevPublishTime`/`Partial`/BigInt `confBps`, CPI-safe log attribution (`0` `\.exec\(`). |
| **Solana Actions `v2.2.1` Edge Security (`@pulsepm/actions`)** | **PASS** | **`9/9 PASS`** — `16 KB` HTTP `413` DoS cap, `HEAD`/`GET`/`POST`/`OPTIONS`, batched PDA guards, `<= 10,000 USDC` atomic-faucet perp cap, `0` dead placeholder Blink domain refs. |
| **Permissionless Keeper v2 & Agave 4.4.2 17/17 SBF E2E** | **PASS** | **Keeper `8/8 PASS`** + **17/17 single instructions PASS** on live Agave 4.4.2 SBF (`max = 57,034 CU <= 68,000 CU`, warm Buy `38,130 / 52,558 CU <= 55,000 CU`, Sell `19,802 CU`, `0` vault/OI/collateral drift, `24/24` `PPMEVT02` events decoded, `5/5` negative assertions PASS, Keeper `--once` executed all 5 duties earning `$12.31` bounty and clearing ADL). |
| **Frontend UX, Dual-Viewport Visual QA & Publisher Hygiene** | **PASS** | `tsc --noEmit && vite build` clean (`0` errors); Playwright `1440×900@2x` & `390×844@2x` **PASS** (`0` console/page/asset/overflow errors, single-line mobile pill, `ETH-XXXX` strikes, `0` hardcoded secrets/paths). |

---

## 2. Pass-2 P0-CRITICAL Closure Matrix (`P0-01` .. `P0-10` — 10/10 CLOSED)

| ID | File Anchor & Symbols | Vulnerability Class | Pass-2 Surgical Fix | Verified Regression Proof |
|---|---|---|---|---|
| **P0-01** | `processor.rs` (`settle_funding_into_collateral`, `process_open_or_modify_perp`, `process_adl_deleverage_perp`) | Forgiven-Funding Cash Theft & Bad-Debt Inflation | Never forgive unpaid negative funding or mutate `cfg.bad_debt_e6` on modify/ADL. Require combined collateral to cover full `funding_loss + MIN_PERP_COLLATERAL_E6` on modify; in ADL evaluate `raw_pnl > 0 && net_pnl > 0` pre-mutation and settle unpaid funding out of chunk profit before payout/haircut, capping `close_size <= old_skew` when `bad_debt == 0`. | `test_23_p0_01_forgiven_funding_cash_theft_blocked` (**PASS**) |
| **P0-02** | `risk_engine.rs` (`validate_perp_open_risk_caps`), `processor.rs` (`process_open_or_modify_perp`), `sdk/src/pmAmmMath.ts`, `OrderTicket.tsx`, `usePulseTerminal.ts` | Pause Bypass, ADL Bypass & Polarity-Flipping Ping-Pong OI Inflation | Enforce `!cfg.paused` unconditionally at entry. Define `flips_polarity = (old_signed > 0 && new_signed < 0) \|\| (old_signed < 0 && new_signed > 0)` and `reduces_skew = !flips_polarity && new_skew < old_skew`; polarity flips never receive 0 spread, 50% fee discount, or ADL bypass. Mirrored via `classifyPerpSkewTransition` & `validatePerpOpenRiskCaps` in SDK/UI. | `test_24_p0_02_pause_adl_and_skew_flip_pingpong_blocked` (**PASS**) |
| **P0-03** | `processor.rs` (`process_add_liquidity`) | LP Share Split-Floor Dust Theft (`+59.99%` to `+98.99%` ROI) & Invariant Break | Compute ceiling-safe `add_pool_yes`/`add_pool_no`/`add_x`/`add_y` capped at `usdc_amount_e6` while flooring `add_l_active`, `add_l0`, `minted_lp`, enforcing `minted_lp > 0 && add_l_active > 0`. Preserves `F(x', y'; L') <= 0` with zero stolen shares. | `test_25_p0_03_add_liquidity_1_micro_usdc_split_floor_theft_zero_profit` (**PASS**) |
| **P0-04** | `processor.rs` (`process_create_market`, Tag 1), `pm_amm_math.rs` (`compute_dynamic_l_target`), `program/Cargo.toml` | Permissionless `CreateMarket` Insurance Drain, `u128 << 80` Shift Panic & Mainnet Faucet Risk | Enforce `authority == cfg.admin` on `CreateMarket`, bound `duration <= 365d`, `ewma_half_life >= 10s`, `strike_price_e6 > 0` for Pyth markets; shift-normalize `rem >= 2^48` in `compute_dynamic_l_target`; feature-gate `InitAndFaucet` (Tag 1) under `devnet-faucet`. | `test_26_p0_04_unprivileged_create_market_and_u128_shift_overflow_blocked` (**PASS**) + `--no-default-features` clean |
| **P0-05** | `processor.rs` (`process_remove_liquidity`), `usePulseTerminal.ts`, `OrderTicket.tsx` | `RemoveLiquidity` Curve Rugging Beneath Open Perp OI | Enforce ceiling-safe `sub_l_active`/`sub_l0` and require `l_after >= max(MIN_ACTIVE_L_E6, ceil((long+short)/4), ceil(\|long-short\|/2))`. Enforced on-chain and mirrored in Frontend pro-rata `minUsdcOutE6` (`* 98n / 100n`) + UI floor guard. | `test_27_p0_05_remove_liquidity_blocked_beneath_open_perp_oi` (**PASS**) |
| **P0-06** | `risk_engine.rs` (`compute_ewma_mark_prob`), `sdk/src/pmAmmMath.ts`, `program/test_vectors.json` | Pre-Decay Velocity Clamp `O(dt²)` 1s Crank-Spam EWMA Freeze (`87×–5,195×`) | Compute Q40 exponential decay FIRST toward raw `last_prob_e9`, then apply `±max_vel * dt` clamp POST-DECAY. Preserves `dt=0 => Δ=0` same-slot flash-shield and guarantees time-subdivision invariance. Regenerated golden vectors bit-exact in SDK. | `test_28_p0_06_ewma_1s_crank_spam_subdivision_invariance_no_freeze` (**PASS**) + SDK `47/47 PASS` |
| **P0-07** | `risk_engine.rs` (`apply_market_oi_delta`), `processor.rs` (`process_resolve_market`, `process_resolve_market_pyth`), `sdk/src/instructions.ts` | Resolved-Market Loser Sweep Inflating `global_net_perp_oi_e6` -> Protocol-Wide Perp DoS | Track `global_net_perp_oi_e6` strictly over `ACTIVE` markets; retire `\|long - short\|` once on resolution (upgraded `config_pda` to writable in Tag 14 `ResolveMarketPyth` & SDK); guard `apply_market_oi_delta` with `market.status == STATUS_ACTIVE` and `checked_sub`. | `test_29_p0_07_resolved_market_loser_sweep_zero_global_oi_inflation` (**PASS**) |
| **P0-08** | `pm_amm_math.rs` (`reserves_from_z_l`, `solve_g_inverse_q40_warm`, `quote_buy_yes_warm`, `quote_buy_no_warm`) | Left-Tail Buy YES / Right-Tail Buy NO 100% DoS & Large-`L` Invariant Drift | Implemented convexity-bracketed warm-start `solve_g_inverse_q40_warm` returning best iterate `z` (never stale `lo = -6.0`), fail-closed `f_final <= f_target` post-check, and dominant-coordinate tightening in `reserves_from_z_l` (`x` for `z >= 0`, `y` for `z < 0`). | `test_30_p0_08_left_tail_p001_buy_yes_right_tail_p999_buy_no_and_100m_pool_invariant` (**PASS**) |
| **P0-09** | `processor.rs` (`process_swap_spot`), `pm_amm_math.rs` (`eval_f_and_cdf_q40`, warm-start solvers) | SBF Compute Budget Spike Exceeding `68,000 CU` Ceiling | Pre-include known `gamma_bps` on Pass 1 (single pass at equilibrium), fuse `(F, Φ, z)` into `eval_f_and_cdf_q40`, and warm-start Pass 2 in `[z_pre_q, q1.z_new_q]` (1 Newton step), reducing peak single-ix SBF CU by **34.6%** (`87,198 -> 57,034 CU`). | Agave 4.4.2 17/17 E2E **PASS**: warm Buy `38,130` (eq) / `52,558 CU` (tox `<= 55k`), Sell `19,802 CU`, max all 17 ixs `57,034 CU <= 68,000 CU` |
| **P0-10** | `pyth_oracle.rs` (`parse_price_update_v2_bytes`, `validate_settlement_window`), `sdk/src/pyth.ts` | 10-Minute Historical Pyth VAA Cherry-Picking (`prev_publish_time` Unchecked) | Parse `prev_publish_time` (offset `101..109`). Tier-1 (`now <= expiry + 600`) accepts **exclusively** the unique expiry-crossing update (`prev_publish_time < expiry <= publish_time`, zero Path-2 bypass); Tier-2 (`now > expiry + 600`) accepts unique crossing OR strictly fresh live tick (`<= 30s`). Synced across SDK/Keeper/tests. | `test_31_p0_10_pyth_historical_vaa_cherry_picking_rejected_tier1_unique_crossing` (**PASS**) + SDK `47/47 PASS` |

---

## 3. Pass-2 P1-HIGH & P2-MEDIUM Closure Matrix (`P1-01` .. `P1-09`, `P2-01` .. `P2-04`)

| ID | Severity | Area | Surgical Fix Applied & Verified |
|---|---|---|---|
| **P1-01** | `P1-HIGH` | Resolution Ordering (`processor.rs`) | Call `sync_dynamic_liquidity(&mut market, expiry_ts)` immediately before `accrue_funding(&mut market, expiry_ts)` in both `ResolveMarket` and `ResolveMarketPyth`. |
| **P1-02** | `P1-HIGH` | Resolved Funding-Profitable Losers (`processor.rs`) | In both resolved `LiquidatePerp` and `ClaimSettled`, preserve net funding profit (`raw_pnl + funding_pnl > 0`) subject to `bad_debt_e6` haircut and `insurance_vault_usdc` solvency cap (`bounty = 0`, `size_e6 = 0` on sweep, decrement `unresolved_losing_oi_e6`). Verified in `test_32`. |
| **P1-03** | `P1-HIGH` | Stranded Bad-Debt Deadlock & `close_fee` Bad Debt (`risk_engine.rs`, `processor.rs`) | Never accrue uncollected `close_fee` into `bad_debt_e6`; auto-absorb stranded `bad_debt_e6` when `total_locked_perp_collateral_e6 == 0`; absorb from surplus `insurance_vault_usdc.saturating_sub(adl_threshold_usdc)` on explicit admin unpause (`1 -> 0`). Verified in `test_32`. |
| **P1-04** | `P1-HIGH` | Dust-Sell Confiscation vs Fee Bypass (`processor.rs`) | Keep `total_fee = ceil_div_u64(...)` strictly uncapped (no dust-split fee bypass) and fail closed with `PulseError::ZeroOutput` whenever `net_usdc == 0` (including Pass-2 guard). Verified in `test_32`. |
| **P1-05** | `P1-HIGH` | Funding Precision & Retroactive Shock Prevention (`processor.rs`) | Fuse `delta_funding_e9 = (skew_e9 * MAX_FUNDING_RATE_E9_PER_HOUR * dt) / (FP_SCALE * 3600)` in one `i128` division and **always advance `market.last_funding_ts = eff_ts` unconditionally**. |
| **P1-06** | `P1-HIGH` | Post-Open Margin Floor (`processor.rs`, `OrderTicket.tsx`) | Enforce `post_eq > maint_req` (8%) AND either `post_eq >= target_partial_margin_bps` (12%, compatible with 5x opens after spread) OR strict margin-ratio improvement on modifies. |
| **P1-07** | `P1-HIGH` | 1s Crank Erosion & Canonical Pyth Crank (`processor.rs`) | Added `25 bps` relative decay hysteresis + ceiling-safe `sync_dynamic_liquidity`; required canonical shard-0 Pyth Push PDA (`derivePythPushShard0Pda`) + strictly monotonic `publish_time` on `CrankFundingAndOracle` while preserving `oracle_fair_prob_e9`. |
| **P1-08** | `P1-HIGH` | SDK & Keeper Parity (`sdk/src/{pyth,pmAmmMath,events,client}.ts`, `keeper/src/index.ts`) | Fixed `Partial (0)` 2-byte enum offset, ceil `confBps`, exact BigInt `rawConf * 10_000n > rawPrice * 200n`, 4-arg `validatePythSettlementWindow`, insolvent keeper bounty (`min(1% coll, nominal)`), CPI-safe `decodeProgramEventsFromLogs` (0 `\.exec\(`), BigInt market sort & exact account lengths; hardened Keeper per-duty clock, funding projection, multi-round ADL & read-only RPC backoff. |
| **P1-09** | `P1-HIGH` | Actions Edge Security, Frontend Blinks & Deploy (`actions/`, `BlinkShareModal.tsx`, `deploy_devnet.sh`) | Enforced `16 KB` HTTP `413` cap, batched 4-PDA pre-check, `<= 10,000 USDC` atomic-faucet perp cap, `HEAD`/`GET`/`POST`/`OPTIONS`, `X-Action-Version: 2.2.1`, Cloudflare Workers `actions/wrangler.toml`; scrubbed dead placeholder Blink domain (`0` hits workspace-wide); raised deploy `MIN_SOL = 2.2`. |
| **P2-01..04** | `P2-MEDIUM` | Frontend UX, Visual QA, Publisher & v2 Docs (`app/src/`, `scripts/`, `*.md`, `deployed_devnet.json`) | Fixed `HeaderWalletBar` `WalletProvider` `autoConnect` lifecycle (zero `setTimeout` race / zero effect-order inversion), relocated `OrderTicket` `useEffect` below `spotQuotePack` (fixing TDZ) + BigInt `floorMicroShareString`, fixed `usePulseTerminal` `ETH-1450-DEC17` strike format (`K` only when `>= 10_000`) + dynamic year + BigInt `limitProbE9` clamp + `RemoveLiquidity` `* 98n / 100n`, added `whitespace-nowrap shrink-0` on `GuidedDemoStrip` mobile pill, bound `MicrostructureLab` LVR pill dynamically, eliminated `-$0.00` in `format.ts`, added portable Playwright shim in `visual_qa.py`, replaced hardcoded path & expanded secret filters in `publish_github.py`, refreshed all v2 docs & fixed screenshot links. |

---

## 4. Explicit Closure of All 8 Cross-Specialist RedTeam Critiques

1. **Resolved `LiquidatePerp` Funding-Profitable Loser (`FLAW-1`)**: Haircuts existing `bad_debt_e6`, caps gain at `insurance_vault_usdc`, locks `c_rem = c_old + net_gain` into `collateral_e6` & `total_locked_perp_collateral_e6`, sets `bounty = 0`, `size_e6 = 0`, `is_open = 1`, decrements `unresolved_losing_oi_e6`.
2. **Stranded Bad-Debt ADL Deadlock (`FLAW-2`)**: Combines automatic flat-book clearance (`total_locked_perp_collateral_e6 == 0`) with admin surplus absorption on unpause (`SetProtocolPaused` `1 -> 0`) without altering the 905 B ABI.
3. **Dust-Sell Fee Bypass (`FLAW-01`)**: Strictly uncapped `ceil_div_u64` fee with fail-closed `PulseError::ZeroOutput` on `net_usdc == 0`.
4. **Dominant-Coordinate `reserves_from_z_l` Tightening (`FLAW-02`)**: Tightens `x` for `z >= 0` (`Phi(z) >= 0.5`) and `y` for `z < 0` (`Phi(-z) > 0.5`) with fail-closed `F <= 0` verification up to `$100M+` pools.
5. **No Deferred `last_funding_ts` Across OI Mutations (`FLAW-01`)**: Single-division fused `i128` accrual with unconditional `market.last_funding_ts = eff_ts` advance.
6. **5x-Compatible Post-Open Margin Floor (`FLAW-02`)**: `post_eq > maint_req` (8%) AND (`post_eq >= 12%` OR strict margin-ratio improvement on modify), compatible with 5x opens after maximum 2.5% skew spread (`17.5% >= 12%`).
7. **Zero Pyth Tier-1 Path-2 Cherry-Picking (`FLAW-01`)**: Tier-1 (`now <= expiry + 600`) accepts exclusively `prev_publish_time < expiry_ts <= publish_time`; Tier-2 liveness fallback tightened to `<= 30s` age.
8. **Cross-Workspace Pyth & Writable `config_pda` Lockstep (`FLAW-02`)**: `prev_publish_time` / `prevPublishTime` and writable `config_pda` on Tag 14 `ResolveMarketPyth` synchronized across Rust, SDK, Keeper, tests, and docs.

---

## 5. Production Mainnet Readiness Disclosures (Out of Hackathon Devnet Scope)

1. **Test-USDC Ledger → SPL Token Vaults**: Tag 1 `InitAndFaucet` is already isolated behind the `devnet-faucet` Cargo feature (`--no-default-features` disables it completely). Mainnet launch replaces internal `UserAccount.usdc_balance` accounting with SPL Token USDC PDA vaults (`spl_token::instruction::transfer`).
2. **Admin Multisig & Timelock**: `ProtocolConfig.admin` (`CreateMarket`, `SetProtocolPaused`, 24h-delayed emergency `ResolveMarket`) should be transferred to a Squads v4 multisig before mainnet deployment.
3. **Guest Devnet Burner Scope**: `app/src/hooks/useBurnerWallet.ts` stores an ephemeral Devnet-only keypair in `localStorage` for 1-click hackathon testing and must remain disabled on Mainnet-Beta.
