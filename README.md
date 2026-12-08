# PulsePM

Unified Gaussian prediction markets and 5x perpetuals in native Solana Rust.

[**Watch Launch Film (1080p60)**](https://youtu.be/1y-cNCw63q4) · [**Live Devnet App**](https://kobflish1.github.io/pulse-pm/) · [**Solana Actions Worker**](https://pulsepm-actions.pulsepm-actions.workers.dev/actions.json)

[![PulsePM launch poster — Watch Launch Film](docs/media/pulsepm_v7_poster.webp)](https://youtu.be/1y-cNCw63q4)

> **Devnet Notice:** PulsePM is currently deployed exclusively on Solana Devnet using non-custodial Test-USDC (`$0.00` mainnet funds at risk; `mainnet_funds_at_risk_usd = 0`).

PulsePM combines time-decaying Gaussian binary option liquidity (`pm-AMM`) with isolated-margin `5x` perpetuals inside a single zero-Anchor Solana program (`297,096` bytes compiled). Every curve evaluation, oracle clamp, and margin check runs in exact integer fixed-point arithmetic with zero floating-point instructions, zero unsafe blocks, and zero observed solvency drift across local validator and Devnet settlement suites.

## Key Metrics

| Dimension | Verified Value | Constraint / Scope |
| :--- | :--- | :--- |
| Compiled SBF Binary | `297,096` bytes (`297 KB`) | Under `327,680` byte ceiling, no Anchor |
| Peak Compute Usage | `57,034` CU | Under `68,000` CU ceiling (`10,966` CU headroom) |
| Warm Spot Swap (Eq / Toxic) | `38,130` / `52,558` CU | Closed-form YES sell: `19,802` CU |
| Deterministic Test Suites | `96 / 96` passed | Rust `32`, SDK `47`, Actions `9`, Keeper `8` |
| Static Hygiene Hits | `0` | Zero floats, zero panics/unwraps, zero unsafe |
| Solvency Drift | `0` USDC (`0` e6 units) | Spot vault, global OI, and margin exact |
| Live Devnet Transactions | `29` verified | `28` confirmed receipts + program deploy |
| Live Pyth Settlement | `$56.920352` (`SOL-LIVE-PYTH`) | Resolved YES against `$51.00` strike (`27,156` CU) |

## Why Dynamic Gaussian Curves + Damped Perpetuals

Constant-product pools bleed capital to informed flow (`LVR`) as binary outcomes converge toward `0` or `1` near expiry. PulsePM pairs two complementary mechanisms in one shared state machine:

1. **Dynamic Gaussian Spot Pools (`pm-AMM`)** — Active liquidity scales with the square root of remaining time to expiry (`L(t) = L_0 * sqrt(t / T)`), pulling matched YES/NO reserves off-curve into harvestable sheltered USDC without shifting spot probability. Dynamic fees start at `20` bps at equilibrium and climb up to `150` bps (base `20` + toxicity `0`–`100` + expiry gamma `0`–`30`), routed `80%` to liquidity providers and `20%` to the insurance reserve.
2. **Velocity-Clamped `5x` Perpetuals** — Leveraged contracts mark against an exact exponential moving average oracle (`60` s half-life) constrained by a `25` bps/s (`0.25%/s`) velocity clamp. Brief single-slot flash spikes cannot trigger false liquidations. Initial margin is `20%` (`2,000` bps), maintenance margin is `8%` (`800` bps), partial liquidation targets `12%` (`1,200` bps), funding is capped at `+/-50` bps/hr, and skew-reducing orders receive a `5` bps fee rebate (`5` bps vs `10` bps standard).
3. **One-Signature Solana Blinks** — Any active market opens directly across compatible wallets and feeds via Solana Actions `2.2.1`, returning a `369`-byte unsigned atomic onboarding spot transaction or a `357`-byte `5x` perpetual transaction protected by a `16` KB HTTP `413` body guard.

## Interface Showcase

![PulsePM desktop hero and live trade desk](docs/screenshots/01_desktop_hero_1440x900.png)

*Desktop hero and `42/58` trade workspace anchored to `96`-hour market history at Devnet snapshot slot `530,127,536`.*

![Dynamic Gaussian curve and LVR mitigation lab](docs/screenshots/02_gaussian_lvr_lab_1440x900.png)

*Interactive Gaussian curve decay simulator modeling active pool depth `L(t)`, sheltered USDC harvesting, and fee breakdown versus static and constant-product curves.*

![Velocity-clamped 5x perpetuals and oracle stress desk](docs/screenshots/03_perp_oracle_desk_1440x900.png)

*120-second flash-spike stress test comparing raw spot excursions against the velocity-clamped damped oracle, paired with measured per-instruction compute units.*

![Live Pyth settlement proof and verified Devnet ledger](docs/screenshots/05_devnet_pyth_proof_1440x900.png)

*On-chain verification band featuring the live `SOL-LIVE-PYTH` settlement record, `96/96` test suite breakdown, and filterable Devnet receipt and binary event ledger.*

![PulsePM mobile hero viewport](docs/screenshots/06_mobile_hero_390x844.png)

*Responsive `390x844` mobile layout preserving full trading ergonomics and zero horizontal overflow.*

## Verified Solana Devnet Deployment

All addresses and transaction proofs below are captured from Solana Devnet (`2026-12-06T14:07:31Z`, snapshot slot `530,127,536`, `version 2.0.0-pass2-hardened`). See [docs/SUBMISSION_PACKET.md](docs/SUBMISSION_PACKET.md) for the complete architecture, ABI layout, and event summary.

| Record | Identifier / Endpoint | Details |
| :--- | :--- | :--- |
| Program ID | [`24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur`](https://explorer.solana.com/address/24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur?cluster=devnet) | `297,096` bytes, `17` instructions (`0..16`), structured binary events |
| Protocol Config PDA | [`6uyrbajk4LGx3TcAJJ72e5rooQmLGLMmRX3q7Q3fEsdj`](https://explorer.solana.com/address/6uyrbajk4LGx3TcAJJ72e5rooQmLGLMmRX3q7Q3fEsdj?cluster=devnet) | `105` bytes (`PPMCFG02`) |
| Market 0 (`SOL-80-DEC15`) | [`9DQmdwQ1MWWDFC288F8FUQ1sxPYjcaRZWgwkEDYH2VnN`](https://explorer.solana.com/address/9DQmdwQ1MWWDFC288F8FUQ1sxPYjcaRZWgwkEDYH2VnN?cluster=devnet) | Active, strike `$80.00` on Pyth |
| Market 1 (`BTC-60K-DEC15`) | [`7XfsMxoNL68kf7jjfyUciBJ9RKoHhhgoRGrUavsCa9CV`](https://explorer.solana.com/address/7XfsMxoNL68kf7jjfyUciBJ9RKoHhhgoRGrUavsCa9CV?cluster=devnet) | Active, strike `$60,000` on Pyth |
| Market 2 (`ETH-2000-DEC15`) | [`EVdL9wzi7K3cx5u3mVteWBJVG3CwhmjkMuk1YdWvRcgF`](https://explorer.solana.com/address/EVdL9wzi7K3cx5u3mVteWBJVG3CwhmjkMuk1YdWvRcgF?cluster=devnet) | Active, strike `$2,000` on Pyth |
| Market 3 (`SOL-LIVE-PYTH`) | [`AwJc9F5JwLKpzhbiokBWfBMwtam7Xuf1NjX18CScgBKc`](https://explorer.solana.com/address/AwJc9F5JwLKpzhbiokBWfBMwtam7Xuf1NjX18CScgBKc?cluster=devnet) | Settled YES at `$56.920352` (`$0.00` remaining vault) |
| Live Pyth Settlement Tx | [`3kbSy36sSPfvCCZRPvCkWp2j4cs5ihkHQg3AynE7yL1eMLPfhSQ78ag7PCGNR9aDno9UpEKc5gXXjwxvXehPdexZ`](https://explorer.solana.com/tx/3kbSy36sSPfvCCZRPvCkWp2j4cs5ihkHQg3AynE7yL1eMLPfhSQ78ag7PCGNR9aDno9UpEKc5gXXjwxvXehPdexZ?cluster=devnet) | Posted slot `529,705,880`, settled slot `529,705,885`, `27,156` CU |
| Payout Claim Tx (`M3`) | [`3M6YdfpDVh9drgeCs8P77Yc9we2RcfcKAWtmeCNsDAuNC33hi8irLAPY9Uxm69rsUCnfP8JnYccNHHUfN6CG1KNp`](https://explorer.solana.com/tx/3M6YdfpDVh9drgeCs8P77Yc9we2RcfcKAWtmeCNsDAuNC33hi8irLAPY9Uxm69rsUCnfP8JnYccNHHUfN6CG1KNp?cluster=devnet) | Settled slot `529,705,892`, `9,318` CU |
| Solana Actions Worker | [pulsepm-actions.pulsepm-actions.workers.dev](https://pulsepm-actions.pulsepm-actions.workers.dev) | Actions `2.2.1`, `8/8` live HTTPS smoke checks passed |

## Architecture & Repository Layout

- `program/` — Native Solana Rust smart contract (`17` instructions, `5` fixed PDAs totaling `905` bytes, `32` unit and exploit-proof tests).
- `sdk/` — Zero-drift TypeScript fixed-point SDK mirroring Rust Borsh layouts, Gaussian curve math, EWMA oracle damping, and structured binary events (`47` tests).
- `actions/` — Cloudflare Worker implementing Solana Actions / Blinks `2.2.1` (`9` tests, `16` KB request body guard).
- `keeper/` — Autonomous funding crank, partial/full liquidation, Pyth settlement, and multi-round ADL bot (`8` tests).
- `app/` — React + TypeScript + Vite web application with ECharts analytical visualizations and live Devnet proof explorer.
- `PROTOCOL_SPEC.md` & `SECURITY_AUDIT.md` — Formal fixed-point invariants, math proofs, and P0/P1 hardening audit notes.
- `docs/SUBMISSION_PACKET.md` — Structured judge verification packet and social card preview.

## Local Verification

```bash
# Rust smart contract unit & exploit-proof tests (32/32)
cargo test --manifest-path program/Cargo.toml

# TypeScript fixed-point SDK parity suite (47/47)
cd sdk && OFFLINE_TESTS=1 npm test

# Solana Actions / Blinks worker tests (9/9)
cd ../actions && npm test

# Autonomous keeper tests (8/8)
cd ../keeper && npm test

# Web application production build
cd ../app && npm run build
```

<details>
<summary>Artifact SHA-256 Digests</summary>

| File | SHA-256 |
| :--- | :--- |
| `program/target/deploy/pulse_pm.so` | `aef3dfa4556a14796823c45aad92a3ea76c7b8d1e1ccaeddc342e664c22bd753` |
| `deployed_devnet.json` | `feea149abe4873c9b9a35fd9b8291a5bc5e22e6e6367bf44db727dba7fd3bfe5` |
| `app/src/data/verified_devnet_history.json` | `069998d413be25bfcda06df2946c5b4bda23016a1ae1adfbadbbbfa14b54ef77` |
| Snapshot Digest | `60fc559194b7575f8512ab7e27bbb2de76435768d4abfad22d29035b6c43f35e` |

</details>

## Social Preview Card

![PulsePM Open Graph preview card](docs/media/pulsepm_v7_og.png)

## Media & Font Attributions

- **Music (`Public Domain`):** `Frederic Chopin — Musopen (Public Domain, Wikimedia OTRS ticket 2008012110017088) — Nocturne in E-flat major, Op. 55, No. 2`
- **Room Impulse Responses (`CC-BY-4.0`):** `Tim Luebeck, Johannes M. Arend, Christoph Poerschmann (TH Koeln), DOI:10.5281/zenodo.5031335 — CC-BY-4.0 (LSL+LSR stereo pair)`
- **Foley (`CC0-1.0`):** `Kenney Vleugels (www.kenney.nl) — CC0-1.0 Public Domain`
- **Fonts (`OFL-1.1`):** `Space Grotesk`, `DM Sans`, `IBM Plex Mono` (SIL Open Font License 1.1)

## License

MIT License — see [LICENSE](LICENSE) for full terms.
