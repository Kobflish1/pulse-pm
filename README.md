# PulsePM — Dynamic `pm-AMM` & 5x Leveraged Prediction Perps on Solana

> **Solana Foundation Perps & Prediction Markets Hackathon**  
> **Zero-Anchor Pure Native Rust SBF Program (`209 KB`) · Paradigm Gaussian Dynamic `pm-AMM` · O(1) Closed-Form Sells · 5x Isolated-Margin Prediction Perps · Live Mainnet Jupiter Perps Dislocation & Delta-Hedge Engine**

![PulsePM Spot pm-AMM Terminal](docs/screenshots/01_terminal_spot_pmamm.png)

---

## Why PulsePM & Why Solana

Prediction markets on standard `x·y = k` CPMMs suffer from two structural failures: **1.57× thinner mid-range depth** per LP dollar and **catastrophic Loss-Versus-Rebalancing (LVR)** as binary outcomes jump to `0` or `1` into expiry. Meanwhile, directional traders are stuck at 1x fully collateralized capital efficiency with zero native composability against Solana perpetual liquidity.

**PulsePM** solves both in a single pure-Rust Solana SBF protocol:

1. **Paradigm Dynamic `pm-AMM` on 400ms Blocks**: Implements the Moallemi & Robinson (Paradigm 2024) Gaussian prediction market invariant in **100% deterministic Q40 / `i128` fixed-point math** (zero floats, zero panics). Continuous `L(t) = L₀·√(τ/T)` liquidity decay withdraws matched complete sets into risk-free `sheltered_usdc_e6` at **zero price impact**, slashing LP expiry LVR by **48.08% vs Static pm-AMM** and **46.84% vs CPMM** — practical only on Solana's sub-second slots and sub-cent state transitions.
2. **O(1) Closed-Form Sells (`34,572 CU`)**: Proves that selling YES or NO shares fixes `z_new` directly without root-finding, cutting on-chain sell compute by **42%** vs Q40 Newton-Raphson buys (`59,892 CU`).
3. **5x Linear Probability Perps & Permissionless Liquidation Keepers**: Trade `1x–5x` leveraged `LONG YES` / `SHORT YES` probability contracts backed by isolated margin (`20%` initial / `8%` maintenance), OI-skew funding (`±50 bps/hr`), and permissionless `2.5%` keeper bounties.
4. **Live Mainnet Jupiter Perps Dislocation & Δ-Hedge Engine**: Streams live Mainnet **Jupiter Perps**, **Binance Futures**, and **Coinbase Spot** telemetry to price exact Black-Scholes Digital Call probabilities `P_BS = Φ(d₂)`, flag `P_BS − P_AMM` dislocations, and size live **Jupiter Perps delta-hedges** (`Δ = φ(d₂)/(S·σ·√τ)`).

---

## System Architecture

```mermaid
flowchart LR
    subgraph Feeds["Live Mainnet Telemetry (No-Auth Public APIs)"]
        JUP["Jupiter Perps API<br/>Spot, 24h Vol, Pool Util"]
        BIN["Binance Futures<br/>8h Funding APR + 7d/30d Vol"]
        CB["Coinbase Spot<br/>Reference Spot Price"]
    end

    subgraph OffChain["TypeScript SDK, Keeper & Terminal"]
        SDK["@pulsepm/sdk<br/>Zero-Buffer Borsh + Q40/BS Math"]
        KEEP["Permissionless Keeper CLI<br/>CrankFundingAndOracle + LiquidatePerp"]
        UI["Institutional Terminal (Vite/React)<br/>Solflare, Phantom & 1-Click Burner"]
    end

    subgraph Solana["Native Solana SBF Program (pulse_pm.so · 209 KB)"]
        CFG["ProtocolConfig PDA (66 B)<br/>Fees, Max Leverage, Insurance Vault"]
        MKT["Market PDA (355 B)<br/>Dynamic pm-AMM Reserves + Sheltered USDC + OI"]
        USR["UserAccount PDA (73 B)<br/>Margin & Test-USDC Ledger"]
        SPT["SpotPosition PDA (97 B)<br/>YES, NO & Dynamic LP Shares"]
        PRP["PerpPosition PDA (123 B)<br/>5x Isolated-Margin Linear Prob Perp"]
    end

    JUP --> SDK
    BIN --> SDK
    CB --> SDK
    SDK --> UI
    SDK --> KEEP
    UI -->|"SwapSpot / OpenPerp / AddLP"| MKT
    KEEP -->|"CrankFundingAndOracle (6k CU)"| MKT
    KEEP -->|"LiquidatePerp (+2.5% Bounty)"| PRP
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

Closed-form equilibrium reserves satisfy $y = L\,g(z)$ and $x = L\,h(z)$ where $g(z) = \phi(z) + z\Phi(z)$ and $h(z) = \phi(z) - z\Phi(-z)$. At $P = 0.50$ with identical initial LP capital $V_0$, `pm-AMM` delivers **$\pi / 2 \approx 1.5708\times$ deeper marginal liquidity** (`-36.0%` slippage) than `x·y = k`.

As time remaining $\tau = \max(T_{\text{expiry}} - t,\; \tau_{\min})$ shrinks toward expiry, `sync_dynamic_liquidity` monotonically scales active reserves at constant $z$ (**exact zero price impact**):

$$L_{\text{target}}(t) = L_0 \sqrt{\frac{\tau}{T_{\text{total}}}}, \qquad \alpha = \frac{L_{\text{target}}}{L_{\text{active}}}, \qquad (x', y') = (\lfloor \alpha x \rfloor, \lfloor \alpha y \rfloor)$$

Matched withdrawn complete sets $\min(\Delta x, \Delta y)$ are immediately locked into `sheltered_usdc_e6` — immunizing LP capital from expiry jump LVR.

### 2. O(1) Closed-Form Sell Derivation (Zero Newton Iterations)
When a trader sells $\Delta_{\text{YES}}$ shares for $u$ USDC, the pool receives $\Delta_{\text{YES}}$ YES shares and burns $u$ complete sets (`u` YES + `u` NO):

$$x' = x + \Delta_{\text{YES}} - u, \qquad y' = y - u \quad \Longrightarrow \quad y' - x' = (y - x) - \Delta_{\text{YES}}$$

Because **$u$ cancels identically in $y' - x'$**, the post-trade $z_{\text{new}} = \frac{(y - x) - \Delta_{\text{YES}}}{L}$ is known in **O(1)** time, yielding the exact closed-form payout with a single Q40 Hart rational $(\phi, \Phi)$ evaluation:

$$y' = \lceil L \cdot g(z_{\text{new}}) \rceil, \qquad \text{USDC}_{\text{gross}} = y - y'$$

---

## Reproducible Benchmarks (Verified On-Chain & In Rust)

### Quantitative LVR Reduction (`cargo test test_lvr_benchmark`)
200 deterministic GBM binary-option paths to expiry ($T = 7\text{d}$, 168 hourly steps, $\sigma = 80\%$, identical initial LP capital $V_0 = \$39,894.23$ at $P_0 = 0.50$, using exact on-chain `compute_dynamic_l_target`):

| AMM Mechanism | Mean Cumulative LVR ($) | Mean LVR (% of $V_0$) | LVR Reduction by PulsePM |
|---|---:|---:|---:|
| **PulsePM Dynamic `pm-AMM`** ($L_0\sqrt{\tau/T}$) | **$19,629.76** | **49.20%** | Baseline (Best) |
| **Static `pm-AMM`** (constant $L_0$) | $37,808.39 | 94.77% | **-48.08%** |
| **Standard CPMM** ($x \cdot y = k$) | $36,928.98 | 92.57% | **-46.84%** |

### Measured Solana Agave SBF Compute Units (`pulse_pm.so`)
Measured directly via `solana-test-validator` (Agave SBF runtime) with `program/scripts/seed_and_smoke.mjs`:

| Instruction | Algorithm / Scope | Measured Agave SBF CU |
|---|---|---:|
| `InitConfig` | Global `ProtocolConfig` PDA (`66 B`) | **5,322 CU** |
| `CrankFundingAndOracle` | Dynamic `L(t)` decay + OI funding + telemetry | **6,041 CU** |
| `InitAndFaucet` | Create `UserAccount` (`73 B`) + Devnet mint | **16,387 CU** |
| `OpenOrModifyPerp` | 5x isolated-margin linear prob perp (`123 B`) | **32,836 CU** |
| `SwapSpot` (Sell YES/NO) | **O(1) Closed-Form** Q40 Gaussian evaluation | **34,572 CU** |
| `CreateMarket` | `inv_cdf_e9` + `Market` (`355 B`) + `Spot` (`97 B`) | **55,907–65,976 CU** |
| `SwapSpot` (Buy YES/NO) | Safeguarded **Q40 Newton-Raphson** + integer polish | **59,892 CU** |

---

## Product Visual Tour (1440×900 Headless Chromium Verified)

| 5x Leveraged Prediction Perps | Dynamic `L(t)` & LVR Attenuation Lab |
|---|---|
| ![5x Leveraged Perp Ticket](docs/screenshots/02_leveraged_perp_5x.png) | ![Dynamic LVR Lab](docs/screenshots/03_dynamic_lvr_lab.png) |

### Architecture Proof & Permissionless Keeper Liquidation Radar
![Keeper Radar & Architecture Proof](docs/screenshots/04_keeper_and_architecture.png)

---

## Security & Verification Summary

Full adversarial audit findings and remediations are documented in **[SECURITY_AUDIT.md](SECURITY_AUDIT.md)**.

- **Rust Test, Fuzz & Security Suite (`cargo test`)**: **7/7 PASS**
  - Q40 Gaussian accuracy over 10,001 points in $z \in [-5, 5]$: `max_phi_err = 5.005e-10`, `max_cdf_err = 4.999e-10`, strict monotonicity & exact symmetry.
  - **1,600 randomized swaps** (400 zero-fee round-trips + 1,200 stateful swaps with continuous `L(t)` decay): **0 exploits**, **0 micro-unit balance-sheet drift**.
  - **11 negative security checks** (unauthorized resolve, healthy liquidation rejection, PDA/owner/tag spoofing, bounds & faucet limits).
  - Full 12-instruction lifecycle & liquidation test ending at exact `vault_usdc_e6 == 0`.
  - Static verification: **0 `f32`/`f64` floats**, **0 `unwrap()`/`expect()`**, **0 `unsafe`** in `program/src/`.
- **TypeScript SDK Suite (`npm test`)**: **21/21 PASS** — including **100% byte-for-byte Rust ↔ TS Borsh wire parity** across all 5 accounts and all 12 instructions + live Mainnet Jupiter/Binance/Coinbase feed integration.
- **Agave SBF Validator + Keeper E2E**: Verified live on `solana-test-validator` (`markets=3, cranks=3, perps=1`, live feeds `[jupiter, binance, coinbase]`).
- **Headless Browser Visual QA (`scripts/visual_qa.py`)**: **PASS** at `1440×900@2x` — `0` console errors, `0` uncaught page errors, `0` horizontal overflow.

---

## 3-Command Quickstart

```bash
# 1. Run Rust fixed-point math, 1,600-swap fuzz, security & LVR benchmark suite (7/7 PASS)
(cd program && cargo test -- --nocapture)

# 2. Build & verify TypeScript SDK + Rust<->TS byte-parity + live Mainnet feeds (21/21 PASS)
(cd sdk && npm install && npm run build && npm test)

# 3. Launch the PulsePM Institutional Terminal locally
(cd app && npm install && npm run dev)
```

### One-Command Solana Devnet Deployment
Compiled SBF artifact metadata and SHA-256 checksums live in [`deployed_devnet.json`](deployed_devnet.json) (`program_id`: `24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur`, `so_sha256`: `9dd0ffabe439dbd6723607655fe5e7589c807f74806141d40b97cc508ca0a5e1`). Once the Devnet deployer wallet is funded with `>= 0.8` Devnet SOL via [faucet.solana.com](https://faucet.solana.com/), deploy, seed 3 live markets, run the keeper crank, wire `DEVNET_PROGRAM_ID`, rebuild `sdk/keeper/app`, and record Explorer receipts in a single command:

```bash
./scripts/deploy_devnet.sh
```

### Run Permissionless Keeper Bot
```bash
(cd keeper && npm install && npm run build && node dist/index.js --once --dry-run)
```

---

## Repository Layout

| Directory / File | Description |
|---|---|
| `program/` | Pure native Solana Rust SBF program (`solana-program` + `borsh`), `tests/full_suite.rs`, `scripts/seed_and_smoke.mjs` |
| `sdk/` | `@pulsepm/sdk` — zero-Buffer Borsh codecs, PDA helpers, all 12 instruction builders, `pm-AMM` & Black-Scholes dislocation math |
| `keeper/` | `@pulsepm/keeper` — permissionless oracle/funding cranker & `2.5%` bounty liquidation CLI |
| `app/` | React/Vite/Tailwind institutional terminal (Solflare, Phantom & 1-Click Guest Burner) |
| `scripts/` | `deploy_devnet.sh` (1-cmd Devnet pipeline) and `visual_qa.py` (headless Chromium QA) |
| `PROTOCOL_SPEC.md` | Canonical wire layouts, PDAs, instructions, and math specification |
| `SECURITY_AUDIT.md` | Adversarial security & mathematical audit with remediations |
| `deployed_devnet.json` | SBF binary checksum, measured Agave CU, account sizes, and Devnet deploy metadata |

## License

MIT — see [LICENSE](LICENSE).
