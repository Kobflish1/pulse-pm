# PulsePM Adversarial Security & Mathematical Audit

**Audit Date:** December 4, 2026  
**Scope:**
- Native Solana Rust SBF Program: `program/src/{lib.rs, error.rs, instruction.rs, state.rs, pm_amm_math.rs, processor.rs}`
- TypeScript SDK: `sdk/src/{borsh.ts, instructions.ts, pda.ts, pmAmmMath.ts, dislocation.ts, client.ts, config.ts}`
- Permissionless Keeper CLI: `keeper/src/index.ts`
- Institutional Web Terminal: `app/src/{hooks/usePulseTerminal.ts, hooks/useBurnerWallet.ts, components/*.tsx}`
- Compiled SBF Artifact: `program/target/deploy/pulse_pm.so` (`209,176` bytes, SHA-256 `9dd0ffabe439dbd6723607655fe5e7589c807f74806141d40b97cc508ca0a5e1`)

---

## 1. Executive Summary

PulsePM's core on-chain accounting, Paradigm Dynamic `pm-AMM` fixed-point mathematics, and linear probability perpetuals engine were audited line-by-line against Solana SBF attack classes (PDA spoofing, missing signer/owner checks, integer overflow/underflow, rounding-direction exploits, liquidation bad debt, oracle griefing, and frontend XSS/desync).

| Audit Domain | Result | Summary |
|---|---|---|
| **Determinism & Panic Safety (`program/src/`)** | **PASS** | `0` `f32`/`f64` floats, `0` `unwrap()`/`expect()`, `0` `panic!`, `0` `unsafe` blocks across all 6 Rust source files. |
| **Account, PDA, Owner & Signer Validation** | **PASS** | All 12 instructions enforce `require_signer`, `require_writable`, program owner, exact byte size, 8-byte ASCII discriminator tag, and canonical PDA derivation. |
| **Complete-Set Solvency & Rounding Direction** | **PASS** | Exact balance-sheet invariant `vault_usdc == sheltered_usdc + total_yes == sheltered_usdc + total_no` verified across 1,600 randomized swaps (`0` micro-unit drift, `0` zero-fee round-trip exploits). |
| **Perp Margin, Funding & Liquidation Safety** | **PASS** | Isolated margin with signed floor division (`div_floor_i128`), bounded funding (`±50 bps/hr`), strictly bounded keeper bounty (`<= min(2.5% notional, 50% rem_equity, collateral)`), and solvency-clamped payouts. |
| **Cross-Language Rust ↔ TypeScript Wire Parity** | **PASS** | 100% byte-for-byte Borsh parity verified across all 5 accounts and all 12 instructions (`21/21` SDK tests). |
| **Frontend Security & Secret Hygiene** | **PASS** | Zero `dangerouslySetInnerHTML`, `innerHTML`, `eval`, or hardcoded private keys/secrets in any source directory. |
| **Audit Findings Remediated in This Pass** | **3 FIXED** | **F-1** (measured SBF CU parity), **F-2** (perp preview collateral/liquidation parity), **F-3** (signed floor division & bounty clamp parity in SDK). |

---

## 2. Static Verification & Threat-Model Checklist

### 2.1 On-Chain Rust Program (`program/src/`)
1. **Zero Floating-Point / Zero Panics**:
   - Verified via static scan (`grep -rnE "f32|f64|unwrap\(|expect\(|panic!|unsafe" program/src`): **0 hits**.
   - Every arithmetic operation on account balances, shares, OI, and funding uses `checked_add`, `checked_sub`, `checked_mul`, `checked_shl`, `ceil_div_u64`, `div_floor_i128`, or explicit `saturating_sub` on OI release.
2. **PDA Creation Dust-Attack Resistance (`processor.rs:176-229`)**:
   - `create_pda_account` explicitly handles pre-funded dust lamports on uninitialized PDAs by verifying `pda.owner == system_program::ID`, topping up only `required_lamports - current_lamports`, and calling `allocate` + `assign` via `invoke_signed`. An attacker cannot DoS market/position creation by sending 1 lamport to an uninitialized PDA.
3. **Account Confusion & Type Cosplay Protection (`state.rs:6-10, 303-320`)**:
   - Every account begins with a unique 8-byte ASCII discriminator (`PPMCFG01`, `PPMUSR01`, `PPMMKT01`, `PPMSPT01`, `PPMPRP01`) and enforces exact `data.len() == expected_len` and `account.owner == program_id`.
   - `SpotPosition` and `PerpPosition` bind both `market: [u8; 32]` and `owner: [u8; 32]`, and every processor handler checks both canonical PDA seeds and stored `market`/`owner` bytes.
4. **pm-AMM Invariant & Rounding Direction (`pm_amm_math.rs`)**:
   - Invariant residual $F(x, y; L) = L \cdot g((y-x)/L) - y \le 0$ is strictly decreasing in both $x$ and $y$.
   - **Buy YES / Buy NO**: Uses Q40 safeguarded Newton-Raphson (`solve_g_inverse_q40`), integer Newton polish (`dF/dx = -Φ(z)`), and strict micro-unit refinement so $F(x_{\text{new}}, y_{\text{new}}; L) \le \min(0, F_{\text{prev}})$. Output shares are floored; fees use `ceil_div_u64`.
   - **Sell YES / Sell NO (O(1) Closed-Form)**: Computes exact $z_{\text{new}} = ((y - x) \mp \Delta)/L$, takes ceiling of $y_{\text{new}}$ (or $x_{\text{new}}$) via `((y_num + ONE_Q40 - 1) >> 40)`, flooring `gross_usdc = y - y_new` in the pool's favor.
   - **Dynamic `L(t)` Decay (`processor.rs:234-303`)**: Floors `x_new` and `y_new`, sweeps `matched = min(dx, dy)` directly into `sheltered_usdc_e6`, immediately merges overlapping `sheltered_yes_e6` and `sheltered_no_e6`, and preserves exact complete-set backing. Any `+1` micro-unit residual introduced by flooring is immediately absorbed in the pool's favor on the next swap (`f_target = invariant_f_q40(...).min(0)`).
   - **Verified Precision**: Across 10,001 points in $z \in [-5, 5]$, `max_phi_err = 5.005e-10`, `max_cdf_err = 4.999e-10`, strict monotonicity and exact symmetry $\Phi(z) + \Phi(-z) = 1.0$.
5. **Permissionless Oracle Isolation (`processor.rs:1662-1696`)**:
   - `CrankFundingAndOracle` allows any keeper to push `oracle_spot_e6` and `oracle_fair_prob_e9` once per `ORACLE_KEEPER_COOLDOWN_SECS` (`5s`).
   - **Security Proof**: Neither spot swaps, perp mark probability (`market.last_prob_e9`), funding accrual (`long_oi - short_oi`), liquidations, nor resolution read `oracle_spot_e6` or `oracle_fair_prob_e9`. Therefore, a malicious keeper submitting spoofed oracle telemetry cannot force liquidations, distort funding, or extract value.
6. **Liquidation & Perp Solvency (`processor.rs:1517-1584, 1699-1824`)**:
   - `LiquidatePerp` requires `equity < maint_req` (strictly below `8%` of notional).
   - Keeper bounty is bounded by `min(2.5% * notional, floor(max(equity, 0) / 2), pos.collateral_e6)`, guaranteeing `to_insurance = pos.collateral_e6 - bounty >= 0` never underflows and never drains third-party vaults even on instant gap-through-zero insolvencies.
   - `settle_perp_payout` clamps payouts to `pos.collateral_e6 + cfg.insurance_vault_usdc`, preventing cross-market or spot-vault contagion.

---

## 3. Audit Findings & Remediations

### [F-1] Low / Telemetry Accuracy — Stale Compute Unit Estimates in SDK & UI (**FIXED**)
- **Location**: `sdk/src/pmAmmMath.ts` (`quoteBuyYes`, `quoteBuyNo`, `quoteSellYes`, `quoteSellNo`), `app/src/components/MicrostructureLab.tsx:646`, `app/src/components/OrderTicket.tsx:359`
- **Issue**: Pre-benchmark placeholders reported `estimatedCu: 14_200` (Buy) / `8_900` (Sell) and `(<10k CU on Solana SBF)`, whereas actual measured Agave SBF validator execution consumes `59,892 CU` for Q40 Newton-Raphson buys and `34,572 CU` for O(1) closed-form sells.
- **Remediation**: Updated SDK `estimatedCu` constants and UI badges to exact Agave SBF measurements (`59,892 CU` Buy / `34,572 CU` O(1) Sell).

### [F-2] Medium / Accounting Parity — Perp Open Preview & Simulation Fee Handling (**FIXED**)
- **Location**: `sdk/src/pmAmmMath.ts:700-738` (`previewNewPerp`), `app/src/hooks/usePulseTerminal.ts:769-833`
- **Issue**: On-chain `process_open_or_modify_perp` debits `total_debit = collateral_e6 + fee_e6` from the user account while posting the full `collateral_e6` as isolated position margin (`pos.collateral_e6 = collateral_e6`). However, `previewNewPerp` subtracted `openFeeUsdc` from `collateralUsdc` when computing preview `liquidationProb` (reporting `38.1%` instead of exact `38.0%` for a 5x Long at `50%`), and the off-chain preview sandbox omitted the `0.10%` close fee on `ClosePerp`.
- **Remediation**: Aligned `previewNewPerp` (`totalDebitUsdc = collateralUsdc + openFeeUsdc`, full `collateralUsdc` margin) and `usePulseTerminal.ts` simulation branches to match Rust `processor.rs` exactly; added regression assertions in `sdk/tests/pmamm-math.test.ts`.

### [F-3] Low / Rounding Parity — Negative BigInt Truncation & Keeper Bounty Cap in SDK (**FIXED**)
- **Location**: `sdk/src/pmAmmMath.ts:644-677` (`computePerpMetrics`)
- **Issue**: JavaScript `BigInt` division truncates toward zero whereas on-chain Rust uses floor division (`div_floor_i128`) so trader PnL never rounds up by 1 micro-USDC on negative diffs. Additionally, `estimatedKeeperBountyUsdc` did not apply the final `.min(collateralUsdc)` cap present in Rust `processor.rs:1787`.
- **Remediation**: Added `divFloorBigInt` in `sdk/src/pmAmmMath.ts`, applied it to `rawPnlE6` and `fundingPnlE6`, added `collateralUsdc` cap to `estimatedKeeperBountyUsdc`, and added a negative-floor unit test.

---

## 4. Informational & Mainnet-Hardening Recommendations (Out of Hackathon Devnet Scope)

These items are intentional Devnet hackathon design choices documented transparently for production mainnet readiness:

1. **Devnet Test-USDC Ledger → SPL Token USDC Vaults (`processor.rs:509-570`)**:
   - `InitAndFaucet` mints internal Test-USDC (`<= 10,000 USDC/call`) so judges can trade immediately on Devnet with zero external token faucets. Mainnet deployment must remove `InitAndFaucet` and wire real SPL Token USDC PDA vaults (`spl_token::instruction::transfer`).
2. **Market Authority Resolution → Decentralized Oracle / Multisig (`processor.rs:574-741, 1827-1868`)**:
   - Currently `CreateMarket` sets `market.authority = creator` and `ResolveMarket` verifies `authority == market.authority`. For mainnet, gate `CreateMarket` or resolve via Pyth / Switchboard price feeds + dispute window or multisig governance.
3. **Defense-in-Depth PDA Validation Inside `SpotPosition::load` & `PerpPosition::load` (`state.rs:244-290`)**:
   - Every caller in `processor.rs` already derives and verifies `SpotPosition::pda` / `PerpPosition::pda` before trusting loaded data. Moving `create_program_address` directly into `load()` (matching `ProtocolConfig`, `UserAccount`, and `Market`) adds defense-in-depth for any future instructions.
4. **Weighted Entry Price Rounding on `OpenOrModifyPerp` (`processor.rs:1453-1461`)**:
   - Adding to an open perp computes `new_entry = floor((s1*p1 + s2*p2) / (s1 + s2))`. Rounding precision is `1e-9` (`$0.000000001` per contract), which is strictly sub-micro-USDC even at `$1M` notional; mainnet can optionally round up for longs / down for shorts.
5. **Browser Burner Keypair Scope (`app/src/hooks/useBurnerWallet.ts`)**:
   - The 1-Click Guest Devnet Burner intentionally stores an ephemeral Devnet-only keypair in `localStorage` for frictionless judge testing and must never be enabled for Mainnet-Beta funds.

---

## 5. Verification Evidence

- **Rust Unit, Fuzz, Security & LVR Suite (`cargo test`)**: `7/7 PASS`
  - Normal PDF/CDF accuracy (`max_phi_err = 5.005e-10`, `max_cdf_err = 4.999e-10`)
  - Invariant residual `|f(x, y; L)| <= 2` micro-units across `$100`–`$1M` pools
  - `1,600` randomized swaps (`400` zero-fee round-trips + `1,200` stateful dynamic-decay swaps): `0` exploits, `0` micro-unit balance-sheet drift
  - `11` negative security checks (unauthorized resolve, premature claim, healthy liquidation reject, overflow/bounds, PDA mismatch, double init, faucet limit)
  - Full lifecycle solvency test ending at exact `vault_usdc_e6 == 0`
- **TypeScript SDK Suite (`npm test`)**: `21/21 PASS` (including byte-for-byte Rust↔TS Borsh vectors & live Mainnet Jupiter/Binance/Coinbase feeds)
- **Live Agave SBF Validator + Keeper E2E**: All 5 accounts verified on-chain with exact tags/sizes; real SBF compute units benchmarked (`5,322` to `65,976` CU).
