# PulsePM v2 — Manipulation-Proof 5x Binary Perps & Dynamic `pm-AMM` on Solana

> **Solana Foundation Perps & Prediction Markets Hackathon**  
> **Zero-Anchor Pure Native Rust SBF Program (`297,096 B` / `290.1 KB`) · Paradigm Gaussian Dynamic `pm-AMM` · Post-Decay Velocity-Clamped EWMA Flash-Shield · Closed-Form Partial Liquidations & O(1) ADL · Trustless Pyth `PriceUpdateV2` Unique-Crossing Settlement · Solana Actions `v2.2.1` Blinks**  
> **[Live Terminal](https://kobflish1.github.io/pulse-pm/) · [Devnet Program `24sjb...RRDur`](https://explorer.solana.com/address/24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur?cluster=devnet) · [Live Pyth Settlement TX](https://explorer.solana.com/tx/3kbSy36sSPfvCCZRPvCkWp2j4cs5ihkHQg3AynE7yL1eMLPfhSQ78ag7PCGNR9aDno9UpEKc5gXXjwxvXehPdexZ?cluster=devnet) · [Live `dial.to` Devnet Blink](https://dial.to/?action=solana-action%3Ahttps%3A%2F%2Fpulsepm-actions.pulsepm-actions.workers.dev%2Fapi%2Factions%2Ftrade%3Fmarket%3D0%26mode%3Dperp%26dir%3Dlong%26lev%3D5%26usd%3D200&cluster=devnet)**

![PulsePM v2 Spot pm-AMM & EWMA Terminal](docs/screenshots/01_terminal_spot_pmamm.png)

---

## Why PulsePM v2 & Why Solana

Prediction markets on standard `x·y = k` CPMMs suffer from **1.57× thinner mid-range depth** per LP dollar and **severe Loss-Versus-Rebalancing (LVR)** as binary probabilities jump to `0` or `1` near expiry. Meanwhile, naive prediction-market perpetuals are trivially drained by same-slot AMM flash-swaps, historical oracle VAA cherry-picking, or bad-debt cascades into spot LP vaults.

**PulsePM v2** solves all of these in a single pure-native Solana SBF program (**0 Anchor, 0 `f32`/`f64`, 0 `unwrap`/`expect`/`panic!`, 0 `unsafe`**):

1. **Paradigm Dynamic `pm-AMM` + Q40 MasterChef Shelter**: Implements the Moallemi & Robinson (Paradigm 2024) Gaussian invariant in 100% deterministic Q40 / `i128` fixed-point arithmetic. Continuous `L(t) = L₀·√(τ/T)` liquidity decay with 25 bps hysteresis withdraws matched complete sets into `sheltered_usdc_e6` at **zero price impact**, slashing LP expiry LVR by **48.08% vs Static pm-AMM** and **46.84% vs CPMM** while streaming fees + sheltered cash live via `HarvestShelteredUsdc` (Tag 13) with zero dead-cash dilution.
2. **O(1) Closed-Form Sells & Warm-Start Q40 Newton Buys**: Selling YES/NO shares solves `z_new` in closed form (`19,802 CU` verified on Agave 4.4.2, zero Newton steps), while buying YES/NO uses warm-started convexity-bracketed Q40 Newton + fused `(F, Φ)` evaluation + pre-included Pass-1 gamma surcharge (`38,130 CU` warm equilibrium / `52,558 CU` warm toxicity-surge double-pass `<= 55,000 CU`; `57,034 CU` max across all 17 single instructions `<= 68,000 CU`).
3. **Manipulation-Proof 5x Binary Perps (EWMA Flash-Shield, Dual-Price Fills, Partial Liq & O(1) ADL)**:
   - **Pre-mutation Post-Decay Velocity-Clamped EWMA** (`dt == 0 => ΔEWMA = 0`, subdivision-invariant against 1s crank spam) eliminates same-slot flash-swap exploits.
   - **Dual-Price Fills** (`Long = max(P_spot, P_ewma) + skew_spread`, `Short = min(P_spot, P_ewma) - skew_spread`) and strict non-polarity-flipping skew classification block lagging-EWMA extraction and ping-pong OI bypasses.
   - **Closed-Form Partial Liquidation** (`dS = ceil((1200·S − 10000·E + 20000) / (1200 − 300))`) restores breached `8%` positions to `>= 12%` margin with zero drift, backed by **O(1) ADL** (`AdlDeleveragePerp`, Tag 15), **100% Spot-Vault Isolation**, and **zero-forgive funding settlement**.
4. **Trustless Pyth `PriceUpdateV2` Unique Expiry-Crossing Settlement (`ResolveMarketPyth`, Tag 14)**: Zero-copy 134-byte verification enforcing `VerificationLevel::Full`, `conf <= 200 bps` via exact integer cross-multiplication, canonical shard-0 Push PDA cranking, and **cryptographically unique expiry-crossing** (`prev_publish_time < expiry_ts <= publish_time`) in Tier-1 (`[expiry, expiry+600s]`), eliminating 10-minute historical VAA cherry-picking.
5. **Live Mainnet Dislocation Engine & Solana Actions `v2.2.1` Blinks**: Streams **Jupiter Perps**, **Binance Futures**, **Coinbase Spot**, and **Devnet Pyth** telemetry to compute Black-Scholes Digital Call probabilities `P_BS = Φ(d₂)`, delta-hedge tickets (`Δ = φ(d₂)/(S·σ·√τ)`), 0-bps `MintMergeCompleteSet` (Tag 12) arb bundles, and 1-signature atomic onboarding Blinks (`actions/` + Cloudflare Workers `actions/wrangler.toml`).

---

## System Architecture

```mermaid
flowchart LR
    subgraph Feeds["Live Telemetry & Trustless Oracles"]
        PYTH["Pyth Solana Receiver v2<br/>134 B Zero-Copy Full + Shard-0 Push PDA"]
        JUP["Jupiter Perps / Binance / Coinbase<br/>Spot, Funding APR, Realized Vol"]
    end

    subgraph OffChain["SDK, Solana Actions v2.2.1, Keeper & Terminal"]
        SDK["@pulsepm/sdk (47/47 PASS offline; 48/48 online)<br/>Zero-Buffer Borsh + Q40/EWMA/Pyth Parity"]
        ACT["@pulsepm/actions (9/9 PASS)<br/>Solana Actions v2.2.1 Edge Worker"]
        KEEP["@pulsepm/keeper (9/9 PASS · 5 Duties)<br/>Crank, Pyth Settle, Partial Liq, ADL, Sweep"]
        UI["Institutional Terminal (React/Vite)<br/>Solflare, Phantom & 1-Click Guest Burner"]
    end

    subgraph Solana["Native Solana SBF Program (pulse_pm.so · 297,096 B · 17 Ixs · 905 B ABI)"]
        CFG["ProtocolConfig PDA (105 B · PPMCFG02)<br/>Insurance Vault, Bad Debt, ADL, Global Net OI, Pause"]
        MKT["Market PDA (475 B · PPMMKT02)<br/>Dynamic pm-AMM, EWMA, MasterChef Q40, Pyth Feed"]
        USR["UserAccount PDA (81 B · PPMUSR02)<br/>Margin, Test-USDC & Keeper Stats"]
        SPT["SpotPosition PDA (105 B · PPMSPT02)<br/>YES, NO, LP Shares & Sheltered Debt"]
        PRP["PerpPosition PDA (139 B · PPMPRP02)<br/>5x Isolated-Margin Linear Prob Perp"]
    end

    PYTH -->|"Tag 8 Crank / Tag 14 Unique-Cross Settle"| MKT
    JUP --> SDK
    SDK --> UI
    SDK --> KEEP
    SDK --> ACT
    ACT -->|"1-Sig Atomic Blink TX"| MKT
    UI -->|"Swap / 5x Perp / LP / MintMerge"| MKT
    KEEP -->|"Crank / Partial Liq / ADL / Pyth Settle"| PRP
    MKT --- CFG
    MKT --- SPT
    MKT --- PRP
    USR --- MKT
```

---

## Paradigm Dynamic `pm-AMM` Exact Math & O(1) Sell Proof

### 1. Static Gaussian Invariant & Dynamic `L(t)` Decay
For active YES reserve $x$, NO reserve $y$, and active liquidity parameter $L > 0$, define $z = \frac{y - x}{L}$:

$$f(x, y; L) = (y - x)\,\Phi(z) + L\,\phi(z) - y = 0, \qquad P_{\text{YES}} = \Phi(z), \qquad V(P) = L\,\phi(z)$$

Closed-form equilibrium reserves satisfy $y = L\,g(z)$ and $x = L\,h(z)$ where $g(z) = \phi(z) + z\Phi(z)$ and $h(z) = \phi(z) - z\Phi(-z)$. At $P = 0.50$ with equal LP capital $V_0$, `pm-AMM` delivers **$\pi / 2 \approx 1.5708\times$ deeper marginal liquidity** (`-36.0%` slippage) than `x·y = k`.

As time remaining $\tau = \max(T_{\text{expiry}} - t,\; \tau_{\min})$ shrinks toward expiry, `sync_dynamic_liquidity` monotonically scales active reserves at constant $z$ (**exact zero price impact**, with 25 bps hysteresis and ceiling-safe reserve tightening keeping $F \le 0$ strictly):

$$L_{\text{target}}(t) = L_0 \sqrt{\frac{\tau}{T_{\text{total}}}}, \qquad \alpha = \frac{L_{\text{target}}}{L_{\text{active}}}$$

Matched withdrawn complete sets $\min(\Delta x, \Delta y)$ flow immediately into `sheltered_usdc_e6` and accrue to LPs via Q40 MasterChef (`acc_sheltered_per_lp_q40`), immunizing LP capital from expiry jump LVR.

### 2. O(1) Closed-Form Sell Derivation (Zero Newton Iterations)
When a trader sells $\Delta_{\text{YES}}$ shares for $u$ USDC, the pool receives $\Delta_{\text{YES}}$ YES shares and burns $u$ complete sets:

$$x' = x + \Delta_{\text{YES}} - u, \qquad y' = y - u \quad \Longrightarrow \quad y' - x' = (y - x) - \Delta_{\text{YES}}$$

Because **$u$ cancels identically in $y' - x'$**, $z_{\text{new}} = \frac{(y - x) - \Delta_{\text{YES}}}{L}$ is known in **O(1)** time with a single Q40 evaluation, with strictly uncapped `ceil_div_u64` dynamic fees failing closed (`ZeroOutput`) on dust sells.

---

## Reproducible Benchmarks & Verified Pass-2 Telemetry

### Quantitative LVR Reduction (`cargo test test_04_lvr_benchmark_dynamic_vs_static_vs_cpmm`)
200 deterministic GBM binary-option paths to expiry ($T = 7\text{d}$, 168 hourly steps, $\sigma = 80\%$, identical initial LP capital $V_0 = \$39,894.23$ at $P_0 = 0.50$, using exact on-chain `compute_dynamic_l_target`):

| AMM Mechanism | Mean Cumulative LVR ($) | Mean LVR (% of $V_0$) | LVR Reduction by PulsePM |
|---|---:|---:|---:|
| **PulsePM Dynamic `pm-AMM`** ($L_0\sqrt{\tau/T}$) | **$19,629.76** | **49.20%** | Baseline (Best) |
| **Static `pm-AMM`** (constant $L_0$) | $37,808.39 | 94.77% | **-48.08%** |
| **Standard CPMM** ($x \cdot y = k$) | $36,928.98 | 92.57% | **-46.84%** |

### PulsePM v2 SBF Binary & Agave 4.4.2 Compute Budget Profile
- **Compiled SBF Binary**: `program/target/deploy/pulse_pm.so` = **`297,096` bytes** (`290.1 KB`, strictly `<= 327,680 B` 320 KB ceiling)
- **SHA-256 Digest**: `aef3dfa4556a14796823c45aad92a3ea76c7b8d1e1ccaeddc342e664c22bd753`
- **Cargo Feature Gate**: `default = ["devnet-faucet"]` (Tag 1 `InitAndFaucet` compiles cleanly under `--no-default-features` returning `Unauthorized` for mainnet safety while freezing the 17-tag ABI)

| Instruction (Tags `0..16`) | Algorithm / Security Scope | Verified Agave 4.4.2 SBF CU |
|---|---|---:|
| `InitConfig` / `SetProtocolPaused` (Tags `0, 16`) | `ProtocolConfig` (`105 B`) + unconditional circuit breaker | **`8,408` / `3,061 CU`** |
| `CrankFundingAndOracle` (Tag `8`) | Dynamic `L(t)` + post-decay EWMA + fused `i128` funding + shard-0 Pyth | **`9,098 CU`** |
| `MintMergeCompleteSet` / `HarvestShelteredUsdc` (Tags `12, 13`) | 0-bps `1 USDC ⇔ YES+NO` & Q40 MasterChef harvest (0 impact) | **`9,622` / `9,827 CU`** |
| `ClaimSettled` / `RemoveLiquidity` / `AddLiquidity` (Tags `11, 5, 4`) | Post-resolution payout & OI-backed/ceil-safe LP | **`12,735` / `14,264` / `18,723 CU`** |
| `AdlDeleveragePerp` / `LiquidatePerp` (Tags `15, 9`) | Closed-form partial `dS` (`8% -> 12%`) + zero-forgive funding + O(1) ADL | **`14,727` / `19,585 CU`** |
| `SwapSpot` Sell (Tag `3`) | **O(1) Closed-Form** Q40 evaluation + uncapped toxicity fee (`ZeroOutput` guard) | **`19,802 CU`** |
| `OpenOrModifyPerp` / `ClosePerp` (Tags `6, 7`) | Post-decay EWMA + Dual-Price fill + non-polarity-flipping skew + 12% floor | **`22,710` / `14,860 CU`** |
| `ResolveMarketPyth` (Tag `14`) | Zero-copy `134 B` `PriceUpdateV2::Full` unique expiry-crossing + OI retire | **`27,007 CU`** |
| `SwapSpot` Buy (Tag `3` · Warm Eq / Tox Double-Pass) | Warm-start convexity-bracketed Q40 Newton + fused `(F, Φ)` + Pass-1 `Γ` | **`38,130` / `52,558 CU`** (`<= 55k`) |
| `1+3 Atomic Onboarding` (`[InitAndFaucet + SwapSpot]`) | 1-signature first-time user onboarding + instant spot buy | **`45,737 CU`** (`<= 120k`) |
| **Max Across All 17 Single Instructions** | First-time PDA-allocating `SwapSpot` Buy (`CreateMarket` = `44,628 CU`) | **`57,034 CU`** (`<= 68,000 CU`) |

---

## Product Visual Tour (Dual-Viewport `1440×900@2x` & `390×844@2x` Verified)

| 5x Leveraged Prediction Perps (EWMA + Partial Liq Band) | Dynamic `L(t)` & LVR Attenuation Lab + MasterChef LP |
|---|---|
| ![5x Leveraged Perp Ticket](docs/screenshots/02_leveraged_perp_5x.png) | ![Dynamic LVR Lab](docs/screenshots/03_dynamic_lvr_lab.png) |

| Permissionless Keeper, Partial Liq, ADL & Pyth Radar | Solflare Mobile View (`390×844@2x`, 0 Overflow) |
|---|---|
| ![Keeper Radar & Solvency Proof](docs/screenshots/04_keeper_and_blinks.png) | ![Mobile Solflare View](docs/screenshots/05_mobile_solflare_view.png) |

---

## Security & Verification Summary (Pass-2 Adversarial Hardening)

Full Pass-2 adversarial audit findings (**10 P0-CRITICAL**, **9 P1-HIGH**, **4 P2-MEDIUM**, and all **8 RedTeam critique closures**) are documented with exact file anchors and exploit proofs in **[SECURITY_AUDIT.md](SECURITY_AUDIT.md)**.

- **Static Hygiene (`program/src/`)**: **0** `f32`/`f64`, **0** `unwrap()`/`expect()`, **0** `panic!`, **0** `unsafe`; `--no-default-features` builds cleanly (`exit 0`); **0** `RegExp.prototype.exec()` hits across `sdk/` and `actions/`.
- **Rust Test, Fuzz & Adversarial Exploit Suite (`cargo test`)**: **32/32 PASS** (`test_01..test_32`):
  - Q40 Gaussian accuracy over 10,001 points in $z \in [-5, 5]$: `max_phi_err = 5.005e-10`, `max_cdf_err = 4.999e-10`, strict monotonicity & exact symmetry.
  - **2,000 randomized swaps** with continuous `L(t)` decay and MasterChef accounting: **0 exploits**, **0 micro-unit drift**.
  - **10 dedicated Pass-2 P0/P1 negative exploit regression proofs (`test_23..test_32`)**: forgiven-funding theft blocked, pause/ADL/polarity-flip ping-pong blocked, 1-micro-USDC `AddLiquidity` split-floor theft zero-profit, unprivileged `CreateMarket` & `u128` shift overflow blocked, `RemoveLiquidity` OI-backing floor enforced, 1s EWMA crank-spam subdivision invariance verified, resolved-market loser sweep zero global OI inflation, deep-tail `P=0.001`/`P=0.999` + `$100M` pool invariant `F <= 0`, Pyth Tier-1 historical VAA cherry-picking rejected via `prev_publish_time`, and dust-sell `ZeroOutput` + resolved funding winner + ADL deadlock recovery verified.
- **TypeScript SDK (`@pulsepm/sdk`)**: **47/47 PASS offline** (`OFFLINE_TESTS=1 npm test`; `1` live mainnet feed test skipped offline, **48/48 total online**; **97/97 offline / 98 declared** across Rust + SDK + Actions + Keeper) — bit-for-bit Rust↔TS Borsh (`905 B` / `17` ixs / `3` `PPMEVT02` events), post-decay EWMA golden vectors, Pyth `prevPublishTime` / `Partial` 2-byte enum / exact BigInt `confBps`, CPI-safe log attribution.
- **Solana Actions `v2.2.1` (`@pulsepm/actions`)**: **9/9 PASS** — `16 KB` body ceiling (HTTP `413`), `HEAD`/`GET`/`POST`/`OPTIONS`, batch-fetched PDA pre-checks, atomic-faucet perp collateral cap (`<= 10,000 USDC`), Cloudflare Workers `actions/wrangler.toml`, **0** dead placeholder Blink domain references workspace-wide.
- **Permissionless Keeper v2 (`@pulsepm/keeper`) & Local Agave 4.4.2 17/17 SBF E2E**: **9/9** Keeper unit tests PASS; **17/17** instructions verified on live Agave 4.4.2 SBF (`max = 57,034 CU <= 68,000 CU`, warm Buy `38,130 / 52,558 CU <= 55,000 CU`, Sell `19,802 CU`, `0` spot vault / active OI / locked collateral drift, `24/24` `PPMEVT02` events decoded, `5/5` negative assertions PASS, Keeper `--once` executed all 5 duties earning `$12.31` bounty and clearing ADL in 1 round), plus **3 live Devnet Keeper crank txs** (`14,154 / 10,668 / 6,659 CU`).
- **Frontend Build & Dual-Viewport Playwright Visual QA (`scripts/visual_qa.py`)**: `tsc --noEmit && vite build` clean (**0** errors); `1440×900@2x` and `390×844@2x` **PASS** in live **`LIVE_DEVNET`** mode (**0** console errors / **0** HTTP 429s, **0** page errors, **0** broken assets, **0** horizontal overflow, **19/19** `v2_dom_checks`, single-line mobile completion pill, `ETH-XXXX` strike format, **0** dead placeholder Blink domain refs).

---

## 3-Command Quickstart

```bash
# 1. Run Rust fixed-point math, 2,000-swap fuzz, LVR benchmark & 10 P0/P1 exploit proofs (32/32 PASS)
(cd program && cargo test -- --nocapture)

# 2. Build & verify TypeScript SDK (47/47 PASS offline; 1 live feed test skipped, 48/48 online) and Solana Actions v2.2.1 (9/9 PASS)
(cd sdk && npm install && npm run build && OFFLINE_TESTS=1 npm test)
(cd actions && npm install && npm run build && npm test)

# 3. Launch the PulsePM v2 Institutional Terminal locally
(cd app && npm install && npm run dev)
```

### Live Solana Devnet Deployment & Explorer Proof

PulsePM v2 is **LIVE on Solana Devnet** (`deployed_at_utc`: `2026-12-05T09:58:17.412Z`, `so_bytes`: `297,096 B`, SHA-256 `aef3dfa4556a14796823c45aad92a3ea76c7b8d1e1ccaeddc342e664c22bd753`, `$0.00` mainnet funds at risk). Full verified receipts are archived in [`deployed_devnet.json`](deployed_devnet.json):

| Live Devnet Artifact / Proof | Verified On-Chain Address / Tx Signature | Telemetry / Notes |
|---|---|---|
| **PulsePM v2 Program ID** | [`24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur`](https://explorer.solana.com/address/24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur?cluster=devnet) | Pure Native SBF (`297,096 B`, 17 ixs, `905 B` ABI) |
| **ProtocolConfig PDA** (`105 B · PPMCFG02`) | [`6uyrbajk4LGx3TcAJJ72e5rooQmLGLMmRX3q7Q3fEsdj`](https://explorer.solana.com/address/6uyrbajk4LGx3TcAJJ72e5rooQmLGLMmRX3q7Q3fEsdj?cluster=devnet) | `InitConfig` Tag 0 (`5,408 CU`, slot `529702869`) |
| **Market #0 `SOL-80-DEC15`** (Active) | [`9DQmdwQ1MWWDFC288F8FUQ1sxPYjcaRZWgwkEDYH2VnN`](https://explorer.solana.com/address/9DQmdwQ1MWWDFC288F8FUQ1sxPYjcaRZWgwkEDYH2VnN?cluster=devnet) | Strike `$80` · Swaps, Mint/Merge, Harvest, 5x Long Perp (`19,709 CU`) |
| **Market #1 `BTC-60K-DEC15`** (Active) | [`7XfsMxoNL68kf7jjfyUciBJ9RKoHhhgoRGrUavsCa9CV`](https://explorer.solana.com/address/7XfsMxoNL68kf7jjfyUciBJ9RKoHhhgoRGrUavsCa9CV?cluster=devnet) | Strike `$60,000` · Live Swap + Pyth/Oracle Crank |
| **Market #2 `ETH-2000-DEC15`** (Active) | [`EVdL9wzi7K3cx5u3mVteWBJVG3CwhmjkMuk1YdWvRcgF`](https://explorer.solana.com/address/EVdL9wzi7K3cx5u3mVteWBJVG3CwhmjkMuk1YdWvRcgF?cluster=devnet) | Strike `$2,000` · Live Swap + Oracle Crank |
| **Market #3 `SOL-LIVE-PYTH`** (Resolved YES) | [`AwJc9F5JwLKpzhbiokBWfBMwtam7Xuf1NjX18CScgBKc`](https://explorer.solana.com/address/AwJc9F5JwLKpzhbiokBWfBMwtam7Xuf1NjX18CScgBKc?cluster=devnet) | Strike `$51` · Live Pyth `PriceUpdateV2` Settlement Proof |
| **`ResolveMarketPyth` Settlement Proof** (Tag 14) | [`3kbSy36sSPfvCCZRPvCkWp2j4cs5ihkHQg3AynE7yL1eMLPfhSQ78ag7PCGNR9aDno9UpEKc5gXXjwxvXehPdexZ`](https://explorer.solana.com/tx/3kbSy36sSPfvCCZRPvCkWp2j4cs5ihkHQg3AynE7yL1eMLPfhSQ78ag7PCGNR9aDno9UpEKc5gXXjwxvXehPdexZ?cluster=devnet) | **`27,156 CU`**, slot `529705885`, Pyth SOL **`$56.92`** (`tier2_fallback`) |
| **`ClaimSettled` Payout Proof** (Tag 11) | [`3M6YdfpDVh9drgeCs8P77Yc9we2RcfcKAWtmeCNsDAuNC33hi8irLAPY9Uxm69rsUCnfP8JnYccNHHUfN6CG1KNp`](https://explorer.solana.com/tx/3M6YdfpDVh9drgeCs8P77Yc9we2RcfcKAWtmeCNsDAuNC33hi8irLAPY9Uxm69rsUCnfP8JnYccNHHUfN6CG1KNp?cluster=devnet) | **`9,318 CU`**, slot `529705892` (Market #3 winning payout) |
| **Keeper v2 Live Devnet Crank Cycle** (3 txs) | [`M0`](https://explorer.solana.com/tx/3hVXqNcXBSVp6nm5psNuscM8MLMUbDsYrJLftnk9kekpMGvYUzoyH7CRZpWYeP4mKBL813eEcFX5WgQ7WLMi7P41?cluster=devnet) · [`M1`](https://explorer.solana.com/tx/5rKj7ZxHdWCb3aYtRbL6feEgB9Nhq9PRzc2mHfsTtk78wF6KH8RKRb2prFJ6APDjrtn8CVNg31rCbKwLGnM5T22V?cluster=devnet) · [`M2`](https://explorer.solana.com/tx/3oRgrncU7BENn61zuQ3PTUbap6jAc4cE1CzzG2KcJAPYksPywaPCD9iNCAgZjeVBYsTDy949d5izDREPsZVHu596?cluster=devnet) | **`14,154` / `10,668` / `6,659 CU`** (Pyth + funding sync across all active markets) |
| **Live Institutional Terminal** (GitHub Pages) | [`kobflish1.github.io/pulse-pm`](https://kobflish1.github.io/pulse-pm/) | Live Devnet React/Vite terminal (`Solflare`, `Phantom`, 1-Click Guest Burner, pre-wired HTTPS Blinks) |
| **Solana Actions `v2.2.1` Edge** (Cloudflare Workers) | [`pulsepm-actions.pulsepm-actions.workers.dev/actions.json`](https://pulsepm-actions.pulsepm-actions.workers.dev/actions.json) · [Live `dial.to` Blink](https://dial.to/?action=solana-action%3Ahttps%3A%2F%2Fpulsepm-actions.pulsepm-actions.workers.dev%2Fapi%2Factions%2Ftrade%3Fmarket%3D0%26mode%3Dperp%26dir%3Dlong%26lev%3D5%26usd%3D200&cluster=devnet) | Verified live HTTPS: `GET`/`HEAD`/`OPTIONS`/`POST` `200` (`357 B` perp / `369 B` 1-sig atomic onboard) + `>16 KB` `413` (`version 7bea1017`) |

To reproduce or upgrade the Devnet deployment and re-record Explorer receipts in one command:

```bash
./scripts/deploy_devnet.sh
```

### Run Permissionless Keeper Bot & Local Solana Actions Server
```bash
(cd keeper && npm install && npm run build && node dist/index.js --once --dry-run)
(cd actions && npm start) # Local Solana Actions v2.2.1 server on http://127.0.0.1:8787 (or deploy via actions/wrangler.toml)
```

---

## Repository Layout

| Directory / File | Description |
|---|---|
| `program/` | Pure native Solana Rust SBF program (`solana-program 2.2.1`, `borsh 1.5.5`, 17 instructions, `905 B` ABI), `tests/full_suite.rs` (`32/32 PASS`), `test_vectors.json`, `scripts/seed_and_smoke.mjs` |
| `sdk/` | `@pulsepm/sdk` — zero-Buffer Borsh codecs, PDA helpers, all 17 instruction builders, post-decay EWMA / Dual-Price / Partial-Liq / Pyth v2 / `PPMEVT02` parity (`47/47 PASS offline`, `48/48 online`) |
| `actions/` | `@pulsepm/actions` — Solana Actions `v2.2.1` Blinks edge handler, `16 KB` DoS cap, Cloudflare Workers `wrangler.toml`, `9/9 PASS` |
| `keeper/` | `@pulsepm/keeper` — 5-duty permissionless keeper CLI (Crank, Pyth Settle, Partial/Full Liq, Multi-Round ADL, Resolved Sweep) |
| `app/` | React/Vite/Tailwind institutional terminal (Solflare, Phantom & 1-Click Guest Burner, dual-viewport verified) |
| `scripts/` | `deploy_devnet.sh` (1-cmd Devnet pipeline, `MIN_SOL=2.2`), `visual_qa.py` (portable Playwright QA), `publish_github.py` (safe standalone publisher) |
| `PROTOCOL_SPEC.md` | Canonical v2 wire layouts (`905 B`), 17 instructions (`0..16`), 3 `PPMEVT02` events, math & Pyth unique-crossing specification |
| `SECURITY_AUDIT.md` | Pass-2 Adversarial Security Audit closure matrix (`P0-01..P0-10`, `P1-01..P1-09`, `P2-01..P2-04`, all 8 RedTeam closures & `test_23..test_32` proofs) |
| `deployed_devnet.json` | Separated `local_agave_sbf_e2e` and `devnet_deployment` receipts, SBF SHA-256, and verified v2 ABI metadata |

## License

MIT — see [LICENSE](LICENSE).
