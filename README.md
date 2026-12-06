# PulsePM v2

![PulsePM v2 — Flash-shielded 5x binary perps and dynamic Gaussian pools on Solana](docs/assets/pulsepm_hero_banner.png)

> **Flash-shielded 5x binary perps and dynamic Gaussian pools on Solana.**
>
> **[Live Interactive Terminal](https://kobflish1.github.io/pulse-pm/) · [Solana Devnet Program](https://explorer.solana.com/address/24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur?cluster=devnet) · [Pyth Settlement Proof](https://explorer.solana.com/tx/3kbSy36sSPfvCCZRPvCkWp2j4cs5ihkHQg3AynE7yL1eMLPfhSQ78ag7PCGNR9aDno9UpEKc5gXXjwxvXehPdexZ?cluster=devnet) · [Live `dial.to` Blink](https://dial.to/?action=solana-action%3Ahttps%3A%2F%2Fpulsepm-actions.pulsepm-actions.workers.dev%2Fapi%2Factions%2Ftrade%3Fmarket%3D0%26mode%3Dperp%26dir%3Dlong%26lev%3D5%26usd%3D200&cluster=devnet)**

---

## Why PulsePM v2

Standard `x·y = k` prediction market pools lose **1.57× mid-range depth** per dollar of capital and bleed **Loss-Versus-Rebalancing (LVR)** as binary outcomes snap toward `0` or `1` near expiry. Meanwhile, naive prediction-market perpetuals are easily drained by same-slot flash-swaps, historical oracle cherry-picking, or bad-debt contagion into spot liquidity pools.

**PulsePM v2** solves both in a single **290.1 KB pure-native Solana Rust program** — zero Anchor, zero floating-point math, zero panics, zero `unsafe` code, live on **Solana Devnet** with **$0.00 mainnet funds at risk**.

| Verified Capability | PulsePM v2 Result | Proof Source |
|---|---|---|
| **LP Expiry LVR Reduction** | **-48.08%** vs static Gaussian · **-46.84%** vs standard CPMM | 200-path GBM benchmark (`T = 7d`, `σ = 80%`) |
| **Mid-Range Pool Depth** | **1.57×** deeper (`-36.0%` slippage) at `P = 50%` | Exact Gaussian invariant at equal capital |
| **Closed-Form Spot Sells** | **19,802 CU** (`O(1)`, zero Newton iterations) | Live Agave `4.4.2` compute profile |
| **Peak Instruction Compute** | **57,034 CU** max across all 17 instructions (`≤ 68k` ceiling) | Live Agave `4.4.2` end-to-end suite |
| **Fuzz & Solvency Drift** | **$0.00** drift across 2,000 continuous-decay swaps | Automated Rust test & exploit suite (`32/32`) |
| **Live Oracle Settlement** | Settled **YES** at Pyth SOL **$56.92** (`27,156 CU`) | Verified Solana Devnet transaction |

---

## Live Terminal Showcase

![PulsePM v2 Live Probability & Spot Terminal](docs/screenshots/01_terminal_spot_pmamm.png)

*Helvetia Broadsheet terminal rendering live 96-hour Coinbase spot-implied fair probability `Φ(d₂)` against on-chain Solana Devnet pool liquidity and instant dynamic-fee execution quotes.*

| 5x Flash-Shielded Perps & EWMA Impulse | Dynamic Liquidity Decay & LVR Shield |
|---|---|
| ![5x Leveraged Perp Ticket](docs/screenshots/02_leveraged_perp_5x.png) | ![Dynamic LVR Benchmark](docs/screenshots/03_dynamic_lvr_lab.png) |
| *Live Devnet impulse shows `127.6 bps` same-window flash-swap damping (`47.28%` spot vs `46.00%` mark) and closed-form partial liquidation triggers.* | *Exact 200-path Rust benchmark (`-48.08%` vs static, `-46.84%` vs CPMM) paired with interactive volatility and horizon sliders.* |

| Permissionless Keeper & Verified Receipt Feed | Solflare Mobile (`390×844`, 0 Overflow) |
|---|---|
| ![Keeper Radar and Receipts](docs/screenshots/04_keeper_and_blinks.png) | ![Mobile Solflare View](docs/screenshots/05_mobile_solflare_view.png) |
| *Solvency meter (`$100K` insurance vs `$20K` ADL floor), live perp health monitor, and 28 clickable Solana Explorer Devnet receipts.* | *Single-row mobile navigation keeping KPIs and the interactive Retina probability chart above the initial phone fold.* |

---

## Five Core Protocol Innovations

1. **Dynamic Gaussian Prediction Pools (`L(t) = L₀·√(τ/T)`)**  
   Implements the Moallemi & Robinson (Paradigm 2024) Gaussian invariant in deterministic fixed-point integer arithmetic (`max error < 5.01e-10` across `10,001` points). Continuous square-root liquidity decay withdraws matched complete sets at **zero price impact** and streams fees plus sheltered cash live without diluting prior LPs.

2. **`O(1)` Closed-Form Sells & Warm-Start Newton Buys**  
   Because the USDC payout cancels identically inside the reserve difference `y' - x'`, selling YES or NO shares executes in a single closed-form evaluation (**`19,802 CU`**). Buying shares uses convexity-bracketed warm-start Newton (`38,130 CU` warm equilibrium; `52,558 CU` toxicity-surge double-pass).

3. **Manipulation-Proof 5x Isolated-Margin Binary Perps**  
   - **Pre-mutation Velocity-Clamped EWMA Mark**: Same-slot transactions produce **zero mark movement** (`dt = 0 ⇒ ΔEWMA = 0`), blocking flash-swap liquidations and subdivision crank spam.  
   - **Dual-Price Adverse-Selection Fills**: Longs enter at `max(spot, mark) + spread`, shorts at `min(spot, mark) - spread`, preventing lagging-mark extraction.  
   - **Closed-Form Partial Liquidations & `O(1)` Auto-Deleveraging**: Positions breaching `8%` maintenance margin close only the exact minimum chunk needed to restore `≥ 12%` margin, backed by strict **100% spot-vault isolation** and zero forgiven funding.

4. **Trustless Pyth v2 Unique Expiry-Crossing Settlement**  
   Zero-copy 134-byte oracle validation enforces `VerificationLevel::Full`, confidence bounds `≤ 200 bps` via exact integer cross-multiplication, canonical shard-0 Push feeds, and unique expiry-crossing timestamps (`prev_publish_time < expiry ≤ publish_time`) to reject stale historical updates.

5. **Live Solana Actions `v2.2.1` Blinks & Dislocation Engine**  
   Streams live Jupiter Perps, Binance, Coinbase, and Devnet Pyth prices to surface net fee- and gamma-adjusted edge, Jupiter Perps delta-hedge sizing tickets, and 0-bps complete-set arbitrage bundles. A live **Cloudflare Workers** edge serves unsigned Devnet transactions with **1-signature atomic onboarding**, automatic resolved-market gating, and `16 KB` payload protection (`HTTP 413`).

---

## System Architecture

```mermaid
flowchart LR
    subgraph Oracles["Live Telemetry & Oracles"]
        PYTH["Pyth Solana Receiver v2<br/>134 B Zero-Copy Full Verification"]
        FEEDS["Coinbase · Binance · Jupiter Perps<br/>Spot Candles, Funding & Realized Vol"]
    end

    subgraph Stack["SDK, Actions Edge, Keeper & Terminal"]
        SDK["TypeScript SDK · 47/47 offline · 48/48 online"]
        ACT["Solana Actions v2.2.1 Edge · Cloudflare Workers"]
        KEEP["Permissionless Keeper · 5 Automated Duties"]
        UI["Editorial Web Terminal · Solflare, Phantom & Burner"]
    end

    subgraph Program["Pure-Native Solana Program (290.1 KB · 17 Instructions)"]
        CFG["ProtocolConfig · 105 B<br/>Insurance, Bad Debt, ADL & Pause"]
        MKT["Market Pool · 475 B<br/>Dynamic pm-AMM, EWMA & Pyth Feed"]
        USR["User & Position Accounts<br/>Spot, LP Yield Index & 5x Perp Margin"]
    end

    PYTH -->|"Crank & Unique-Cross Settle"| MKT
    FEEDS --> SDK
    SDK --> UI
    SDK --> KEEP
    SDK --> ACT
    ACT -->|"1-Sig Atomic Blink TX"| MKT
    UI -->|"Swap · 5x Perp · LP · Mint"| MKT
    KEEP -->|"Crank · Partial Liq · ADL · Settle"| USR
    MKT --- CFG
    MKT --- USR
```

---

## Quickstart

```bash
# 1. Rust fixed-point math, 2,000-swap fuzz, LVR benchmark & 10 exploit proofs (32/32 PASS)
(cd program && cargo test -- --nocapture)

# 2. TypeScript SDK (47/47 offline; 48/48 online) & Solana Actions v2.2.1 (9/9 PASS)
(cd sdk && npm install && npm run build && OFFLINE_TESTS=1 npm test)
(cd actions && npm install && npm run build && npm test)

# 3. Launch the interactive terminal locally
(cd app && npm install && npm run dev)
```

---

## Live Solana Devnet Verification Links

All transactions below are live and publicly verifiable on **Solana Devnet** (zero mainnet funds at risk). Complete JSON receipts live in [`deployed_devnet.json`](deployed_devnet.json) and single-snapshot claims live in [`facts_manifest.json`](facts_manifest.json).

| Live Artifact | Verified Address / Transaction | Notes |
|---|---|---|
| **Program ID** | [`24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur`](https://explorer.solana.com/address/24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur?cluster=devnet) | Pure-native Rust SBF (`297,096 B`, 17 instructions) |
| **Market #0 `SOL-80-DEC15`** | [`9DQmdwQ1MWWDFC288F8FUQ1sxPYjcaRZWgwkEDYH2VnN`](https://explorer.solana.com/address/9DQmdwQ1MWWDFC288F8FUQ1sxPYjcaRZWgwkEDYH2VnN?cluster=devnet) | Active · Swaps, Complete Sets, LP Harvest, 5x Long Perp |
| **Market #1 `BTC-60K-DEC15`** | [`7XfsMxoNL68kf7jjfyUciBJ9RKoHhhgoRGrUavsCa9CV`](https://explorer.solana.com/address/7XfsMxoNL68kf7jjfyUciBJ9RKoHhhgoRGrUavsCa9CV?cluster=devnet) | Active · Strike `$60,000` · Live Swap + Oracle Crank |
| **Market #2 `ETH-2000-DEC15`** | [`EVdL9wzi7K3cx5u3mVteWBJVG3CwhmjkMuk1YdWvRcgF`](https://explorer.solana.com/address/EVdL9wzi7K3cx5u3mVteWBJVG3CwhmjkMuk1YdWvRcgF?cluster=devnet) | Active · Strike `$2,000` · Live Swap + Oracle Crank |
| **Market #3 `SOL-LIVE-PYTH`** | [`AwJc9F5JwLKpzhbiokBWfBMwtam7Xuf1NjX18CScgBKc`](https://explorer.solana.com/address/AwJc9F5JwLKpzhbiokBWfBMwtam7Xuf1NjX18CScgBKc?cluster=devnet) | Resolved **YES** via live Pyth oracle proof |
| **Pyth Settlement TX** | [`3kbSy36s...dexZ`](https://explorer.solana.com/tx/3kbSy36sSPfvCCZRPvCkWp2j4cs5ihkHQg3AynE7yL1eMLPfhSQ78ag7PCGNR9aDno9UpEKc5gXXjwxvXehPdexZ?cluster=devnet) | `27,156 CU` · slot `529,705,885` · Pyth SOL `$56.92` |
| **Winning Payout TX** | [`3M6YdfpD...1KNp`](https://explorer.solana.com/tx/3M6YdfpDVh9drgeCs8P77Yc9we2RcfcKAWtmeCNsDAuNC33hi8irLAPY9Uxm69rsUCnfP8JnYccNHHUfN6CG1KNp?cluster=devnet) | `9,318 CU` · slot `529,705,892` |
| **Live Keeper Crank Cycle** | [`M0`](https://explorer.solana.com/tx/3hVXqNcXBSVp6nm5psNuscM8MLMUbDsYrJLftnk9kekpMGvYUzoyH7CRZpWYeP4mKBL813eEcFX5WgQ7WLMi7P41?cluster=devnet) · [`M1`](https://explorer.solana.com/tx/5rKj7ZxHdWCb3aYtRbL6feEgB9Nhq9PRzc2mHfsTtk78wF6KH8RKRb2prFJ6APDjrtn8CVNg31rCbKwLGnM5T22V?cluster=devnet) · [`M2`](https://explorer.solana.com/tx/3oRgrncU7BENn61zuQ3PTUbap6jAc4cE1CzzG2KcJAPYksPywaPCD9iNCAgZjeVBYsTDy949d5izDREPsZVHu596?cluster=devnet) | `14,154` / `10,668` / `6,659 CU` |
| **Live Web Terminal** | [`kobflish1.github.io/pulse-pm`](https://kobflish1.github.io/pulse-pm/) | GitHub Pages · Desktop & Mobile verified |
| **Solana Actions Edge** | [`pulsepm-actions.pulsepm-actions.workers.dev/actions.json`](https://pulsepm-actions.pulsepm-actions.workers.dev/actions.json) | Live HTTPS `v2.2.1` · `HTTP 200` / `413` verified |

---

## Repository Layout

| Path | Contents |
|---|---|
| `program/` | Pure-native Solana Rust SBF program (`solana-program 2.2.1`, `borsh 1.5.5`), 32 tests & exploit proofs |
| `sdk/` | `@pulsepm/sdk` — zero-Buffer Borsh codecs, PDA derivation, all 17 instruction builders & math parity |
| `actions/` | `@pulsepm/actions` — Solana Actions `v2.2.1` edge worker (`wrangler.toml`, `16 KB` DoS cap, 9 tests) |
| `keeper/` | `@pulsepm/keeper` — 5-duty permissionless keeper CLI (crank, settle, partial/full liq, ADL, sweep) |
| `app/` | React / Vite / Tailwind / ECharts editorial trading terminal with Solflare, Phantom & Guest Burner |
| `PROTOCOL_SPEC.md` | Wire layouts (`905 B`), 17 instruction specs, Gaussian math & Pyth settlement specification |
| `SECURITY_AUDIT.md` | Full adversarial security audit closure matrix (`10 P0`, `9 P1`, `4 P2` + regression proofs) |

---

<details>
<summary><strong>Technical Verification Appendix — Exact Math, Frozen SBF Binary, Compute Profile &amp; Audit Matrix</strong></summary>

### 1. Paradigm Dynamic Gaussian Invariant &amp; O(1) Sell Proof

For active YES reserve $x$, NO reserve $y$, and active liquidity parameter $L > 0$, define $z = (y - x) / L$:

$$f(x, y; L) = (y - x)\,\Phi(z) + L\,\phi(z) - y = 0, \qquad P_{\text{YES}} = \Phi(z), \qquad V(P) = L\,\phi(z)$$

When a trader sells $\Delta_{\text{YES}}$ shares for $u$ USDC, $x' = x + \Delta_{\text{YES}} - u$ and $y' = y - u$, so $u$ cancels identically in $y' - x' = (y - x) - \Delta_{\text{YES}}$. Hence $z_{\text{new}}$ is computed in closed form with zero Newton iterations (`19,802 CU`).

### 2. Quantitative LVR Benchmark (`cargo test test_04_lvr_benchmark_dynamic_vs_static_vs_cpmm`)

200 deterministic GBM paths to expiry ($T = 7\text{d}$, 168 hourly steps, $\sigma = 80\%$, identical initial LP capital $V_0 = \$39,894.23$ at $P_0 = 0.50$):

| Mechanism | Mean Cumulative LVR ($) | Mean LVR (% of $V_0$) | LVR Reduction by PulsePM |
|---|---:|---:|---:|
| **PulsePM Dynamic `pm-AMM`** | **$19,629.76** | **49.20%** | Baseline (Best) |
| **Static `pm-AMM`** | $37,808.39 | 94.77% | **-48.08%** |
| **Standard CPMM** (`x·y = k`) | $36,928.98 | 92.57% | **-46.84%** |

### 3. Frozen Audited SBF Binary &amp; 17-Instruction Agave `4.4.2` Compute Profile

- **Binary**: `program/target/deploy/pulse_pm.so` — **`297,096` bytes** (`290.1 KB`, strictly `≤ 327,680 B`)
- **SHA-256**: `aef3dfa4556a14796823c45aad92a3ea76c7b8d1e1ccaeddc342e664c22bd753` (frozen; unmodified across UI upgrade)
- **Feature Gate**: `default = ["devnet-faucet"]` (`--no-default-features` gates faucet Tag 1 cleanly for mainnet safety)
- **ProtocolConfig PDA (`105 B · PPMCFG02`)**: `6uyrbajk4LGx3TcAJJ72e5rooQmLGLMmRX3q7Q3fEsdj`
- **Test Counts**: `32/32` Rust · `47/47` SDK offline (`48/48` online) · `9/9` Actions · `9/9` Keeper (`97/97` offline / `98/98` online total)

| Instruction (Tags `0..16`) | Verified Agave 4.4.2 CU |
|---|---:|
| `InitConfig` / `SetProtocolPaused` (Tags `0, 16`) | `8,408` / `3,061` |
| `CrankFundingAndOracle` (Tag `8`) | `9,098` |
| `MintMergeCompleteSet` / `HarvestShelteredUsdc` (Tags `12, 13`) | `9,622` / `9,827` |
| `ClaimSettled` / `RemoveLiquidity` / `AddLiquidity` (Tags `11, 5, 4`) | `12,735` / `14,264` / `18,723` |
| `AdlDeleveragePerp` / `LiquidatePerp` (Tags `15, 9`) | `14,727` / `19,585` |
| `SwapSpot` Sell (Tag `3` · `O(1)` closed-form) | `19,802` |
| `OpenOrModifyPerp` / `ClosePerp` (Tags `6, 7`) | `22,710` / `14,860` |
| `ResolveMarketPyth` (Tag `14`) | `27,007` |
| `SwapSpot` Buy (Tag `3` · Warm Eq / Toxicity Double-Pass) | `38,130` / `52,558` |
| `1+3` Atomic Onboarding Bundle | `45,737` |
| **Max Across All 17 Single Instructions** | **`57,034`** (`≤ 68,000`) |

### 4. Security &amp; Adversarial Regression Summary

- Static hygiene across `program/src/`: `0` floats (`f32`/`f64`), `0` `unwrap`/`expect`, `0` `panic!`, `0` `unsafe`.
- Gaussian fixed-point Q40 accuracy across 10,001 points in `[-5, 5]`: `max_phi_err = 5.005e-10`, `max_cdf_err = 4.999e-10`.
- Dedicated negative exploit tests `test_23..test_32`: forgiven-funding theft blocked, pause/ADL/polarity-flip ping-pong blocked, split-floor LP dust theft blocked, unprivileged market creation blocked, OI-backing LP withdrawal floor enforced, 1s EWMA crank-spam subdivision invariance verified, resolved loser sweep zero global OI inflation, deep-tail `$100M` pool invariant `F <= 0`, historical Pyth VAA cherry-picking rejected via `prev_publish_time`, and ADL deadlock recovery verified. See [`SECURITY_AUDIT.md`](SECURITY_AUDIT.md) for complete line anchors.
- Full Devnet event logs (`24/24` local Agave SBF events + `8` live Devnet `Swap`/`Perp`/`Resolve` events across `29` confirmed Devnet transactions) and Cloudflare Workers edge version `7bea1017-beb4-4d91-8770-501a69827bf4`.

</details>

## License

MIT — see [LICENSE](LICENSE).
