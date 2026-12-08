# PulsePM — Technical Submission Packet

Unified Gaussian prediction markets and 5x perpetuals in native Solana Rust.

![PulsePM launch poster](media/pulsepm_v7_poster.webp)

> **Devnet Safety Disclaimer:** PulsePM operates exclusively on Solana Devnet with non-custodial Test-USDC (`$0.00` mainnet funds at risk; `mainnet_funds_at_risk_usd = 0`).

## 1. Executive Overview

PulsePM solves structural capital decay (`LVR`) and oracle manipulation in on-chain binary event markets by combining two native primitives inside a single `297,096`-byte Solana Rust program (`solana-program` `2.2.1`, `borsh` `1.5.5`, zero Anchor dependencies):

- **Dynamic Gaussian Spot Pools (`pm-AMM`):** Active liquidity scales by the square root of remaining time to expiry while preserving spot price continuity. Matched YES/NO reserve pairs migrate into harvestable sheltered USDC (`Tag 13`), eliminating unnecessary exposure as binary odds converge near resolution.
- **Double-Pass Dynamic Spot Fees:** Calm equilibrium order flow pays `20` bps. Informed trades diverging from the damped oracle incur up to `100` bps toxicity surcharge plus up to `30` bps expiry gamma surcharge (`150` bps maximum ceiling), distributed `80%` to liquidity providers and `20%` to the insurance reserve.
- **Velocity-Clamped `5x` Perpetuals:** Isolated-margin directional contracts mark against a `60`-second half-life exponential moving average oracle capped at `25` bps/s (`0.25%/s`) velocity. Brief single-slot spot shocks produce negligible mark drift and prevent spurious liquidations.
- **Partial Liquidation & Multi-Round ADL:** Positions breaching `8%` maintenance margin (`800` bps) are partially reduced back to a `12%` (`1,200` bps) target buffer first. When insurance reserves dip below the `$20,000` floor (from `$100,000` nominal capacity), auto-deleverage (`Tag 15`) maintains exact zero-drift solvency.
- **One-Signature Solana Blinks (`v2.2.1`):** Any active market embeds in compatible feeds via a live HTTPS Cloudflare Worker returning `369`-byte atomic onboarding spot transactions or `357`-byte perpetual transactions guarded by a `16` KB HTTP `413` payload cap.

## 2. Deterministic Verification Summary

| Suite / Gate | Result | Coverage Notes |
| :--- | :--- | :--- |
| Rust Program Core (`program/`) | `32 / 32` passed | Includes `10` P0/P1 negative exploit proofs |
| TypeScript SDK Parity (`sdk/`) | `47 / 47` passed | Exact fixed-point mirror of Borsh, EWMA, Pyth, and events |
| Solana Actions Worker (`actions/`) | `9 / 9` passed | `HEAD`/`GET`/`POST`/`OPTIONS`, HTTP `413` `16` KB cap |
| Keeper Automation (`keeper/`) | `8 / 8` passed | Funding projection, liquidation margin, multi-round ADL |
| Total Unit Tests | `96 / 96` passed | Zero skipped, zero flaky assertions |
| Agave SBF Negative Assertions | `5 / 5` rejected | `AdlModeActive` (`6036`), `ProtocolPaused` (`6034`), `MarketExpired` (`6032`), `24h Pyth Lock` (`6039`), `Losers Not Swept` (`6044`) |
| Static Hygiene Scan | `0` hits | Zero floats, zero panics/unwraps, zero unsafe Rust blocks |
| Local SBF Binary Events | `24` decoded | `0` decode errors across `SwapEvent`, `PerpEvent`, `ResolveEvent` |
| Live Devnet Binary Events | `8` decoded | `6` swap, `1` perp, `1` resolve (`0` decode errors) |
| Solvency Reconciliation | `0` drift (`e6`) | Spot vault, global OI, and collateral exact; post-claim `M3` vault `$0.00` |

## 3. Binary ABI & Empirical Compute Budget

Five fixed-size PDA accounts total `905` bytes across `17` program instructions (`Tag 0` through `Tag 16`). Peak single-instruction compute on Agave SBF is `57,034` CU (`10,966` CU beneath the `68,000` CU ceiling).

| Account PDA | Tag | Fixed Size | Event / Record | Fixed Size |
| :--- | :--- | :--- | :--- | :--- |
| `ProtocolConfig` | `PPMCFG02` | `105` B | `SwapEvent` (binary log) | `98` B |
| `UserAccount` | `PPMUSR02` | `81` B | `PerpEvent` (binary log) | `90` B |
| `Market` | `PPMMKT02` | `475` B | `ResolveEvent` (binary log) | `59` B |
| `SpotPosition` | `PPMSPT02` | `105` B | Spot Buy (Warm Equilibrium) | `38,130` CU |
| `PerpPosition` | `PPMPRP02` | `139` B | Spot Buy (Warm Toxic Double-Pass) | `52,558` CU |
| Total PDA Footprint | `5` accounts | `905` B | Spot Sell YES (Closed Form) | `19,802` CU |

## 4. Visual Evidence Gallery

![PulsePM Open Graph preview card](media/pulsepm_v7_og.png)

*Editorial Open Graph preview card highlighting the top-down concentric radial reserve vault and headline metrics.*

![PulsePM desktop hero and trade workspace](screenshots/01_desktop_hero_1440x900.png)

*Primary desktop trade workspace displaying `SOL-80-DEC15` spot quoting, fee decomposition, and `96`-hour probability series.*

![Dynamic Gaussian AMM and LVR lab](screenshots/02_gaussian_lvr_lab_1440x900.png)

*Dynamic Gaussian liquidity decay lab comparing sheltered reserves and LVR reduction against static and constant-product curves.*

![Velocity-clamped 5x perpetuals stress test](screenshots/03_perp_oracle_desk_1440x900.png)

*Oracle flash-spike protection model alongside empirical SBF vs Devnet compute profiles.*

![Live Pyth settlement and verified Devnet ledger](screenshots/05_devnet_pyth_proof_1440x900.png)

*Verified `SOL-LIVE-PYTH` settlement record and interactive ledger of `28` Devnet transaction receipts and `8` binary events.*

![PulsePM mobile hero viewport](screenshots/06_mobile_hero_390x844.png)

*Mobile `390x844` responsive trade interface with zero clipping or horizontal overflow.*

## 5. On-Chain Solana Devnet Receipts

Snapshot captured at `2026-12-06T14:07:31Z` (Devnet slot `530,127,536`, release `2.0.0-pass2-hardened`, `29` total verified Devnet transactions including program deploy).

| Entity | Public Key / Signature / URL | Verified Metadata |
| :--- | :--- | :--- |
| Program ID | [`24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur`](https://explorer.solana.com/address/24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur?cluster=devnet) | `297,096` B (ceiling `327,680` B) |
| Protocol Config PDA | [`6uyrbajk4LGx3TcAJJ72e5rooQmLGLMmRX3q7Q3fEsdj`](https://explorer.solana.com/address/6uyrbajk4LGx3TcAJJ72e5rooQmLGLMmRX3q7Q3fEsdj?cluster=devnet) | `105` B (`PPMCFG02`) |
| `SOL-80-DEC15` (`M0`) | [`9DQmdwQ1MWWDFC288F8FUQ1sxPYjcaRZWgwkEDYH2VnN`](https://explorer.solana.com/address/9DQmdwQ1MWWDFC288F8FUQ1sxPYjcaRZWgwkEDYH2VnN?cluster=devnet) | Active, `$80.00` strike |
| `BTC-60K-DEC15` (`M1`) | [`7XfsMxoNL68kf7jjfyUciBJ9RKoHhhgoRGrUavsCa9CV`](https://explorer.solana.com/address/7XfsMxoNL68kf7jjfyUciBJ9RKoHhhgoRGrUavsCa9CV?cluster=devnet) | Active, `$60,000` strike |
| `ETH-2000-DEC15` (`M2`) | [`EVdL9wzi7K3cx5u3mVteWBJVG3CwhmjkMuk1YdWvRcgF`](https://explorer.solana.com/address/EVdL9wzi7K3cx5u3mVteWBJVG3CwhmjkMuk1YdWvRcgF?cluster=devnet) | Active, `$2,000` strike |
| `SOL-LIVE-PYTH` (`M3`) | [`AwJc9F5JwLKpzhbiokBWfBMwtam7Xuf1NjX18CScgBKc`](https://explorer.solana.com/address/AwJc9F5JwLKpzhbiokBWfBMwtam7Xuf1NjX18CScgBKc?cluster=devnet) | Settled YES (`$56.920352` vs `$51.00`) |
| Pyth Settlement Tx (`M3`) | [`3kbSy36sSPfvCCZRPvCkWp2j4cs5ihkHQg3AynE7yL1eMLPfhSQ78ag7PCGNR9aDno9UpEKc5gXXjwxvXehPdexZ`](https://explorer.solana.com/tx/3kbSy36sSPfvCCZRPvCkWp2j4cs5ihkHQg3AynE7yL1eMLPfhSQ78ag7PCGNR9aDno9UpEKc5gXXjwxvXehPdexZ?cluster=devnet) | Pyth slot `529,705,880`, settled slot `529,705,885`, `27,156` CU |
| Claim Payout Tx (`M3`) | [`3M6YdfpDVh9drgeCs8P77Yc9we2RcfcKAWtmeCNsDAuNC33hi8irLAPY9Uxm69rsUCnfP8JnYccNHHUfN6CG1KNp`](https://explorer.solana.com/tx/3M6YdfpDVh9drgeCs8P77Yc9we2RcfcKAWtmeCNsDAuNC33hi8irLAPY9Uxm69rsUCnfP8JnYccNHHUfN6CG1KNp?cluster=devnet) | Slot `529,705,892`, `9,318` CU |
| Spot Buy YES `150` USDC (`M0`) | [`3thDUFTGMR19DpnnGTV4WadSfxNjvBKeyUH7SLbHqC7yUdevyf7BcqgTdWWTBrzBAfPQNYzjK1CDv61MCgjui7PF`](https://explorer.solana.com/tx/3thDUFTGMR19DpnnGTV4WadSfxNjvBKeyUH7SLbHqC7yUdevyf7BcqgTdWWTBrzBAfPQNYzjK1CDv61MCgjui7PF?cluster=devnet) | Slot `529,702,920`, `52,537` CU |
| Open `5x` Long `100` USDC (`M0`) | [`2rkJnPLf7nSXiCM9GahWkinpWrJ7Ezoa9GZkqc9Tp5Vfba2HYu8NmZADp7gkWTWVmRxVf1WhY4QtW1hwFtE1oJ7u`](https://explorer.solana.com/tx/2rkJnPLf7nSXiCM9GahWkinpWrJ7Ezoa9GZkqc9Tp5Vfba2HYu8NmZADp7gkWTWVmRxVf1WhY4QtW1hwFtE1oJ7u?cluster=devnet) | Slot `529,702,954`, `19,709` CU |
| Harvest Sheltered USDC (`M0`) | [`66FYp6TDnMGcQc3dyWvcCfiQs1B4Hyk6P1H8QopYYa5q2SkPHYHLdmYaMLBnA96E3BgK59nQP3ZQx9AwS25YLsSp`](https://explorer.solana.com/tx/66FYp6TDnMGcQc3dyWvcCfiQs1B4Hyk6P1H8QopYYa5q2SkPHYHLdmYaMLBnA96E3BgK59nQP3ZQx9AwS25YLsSp?cluster=devnet) | Slot `529,702,942`, `9,826` CU |
| Actions HTTPS Endpoint | [pulsepm-actions.pulsepm-actions.workers.dev](https://pulsepm-actions.pulsepm-actions.workers.dev) | `369` B atomic spot / `357` B perp, `8/8` checks |

## 6. Protocol Risk Parameters

| Parameter | Verified Value |
| :--- | :--- |
| Spot Base / Max Dynamic Fee | `20` bps / `150` bps (`+100` toxicity, `+30` gamma) |
| Perpetual Standard / Skew-Reducing Fee | `10` bps / `5` bps (`5` bps rebate) |
| Max Perpetual Leverage | `5x` |
| Initial / Maintenance / Post-Partial Margin | `2,000` bps (`20%`) / `800` bps (`8%`) / `1,200` bps (`12%`) |
| EWMA Half-Life & Velocity Clamp | `60` s half-life, `25` bps/s (`0.25%/s`) clamp |
| Funding Rate Cap | `+/-50` bps/hr |
| LP / Insurance Fee Split | `80%` / `20%` |
| Insurance Nominal / ADL Floor | `$100,000` / `$20,000` |

<details>
<summary>Cryptographic Artifact SHA-256 Digests</summary>

| Artifact | SHA-256 Digest |
| :--- | :--- |
| `program/target/deploy/pulse_pm.so` | `aef3dfa4556a14796823c45aad92a3ea76c7b8d1e1ccaeddc342e664c22bd753` |
| `deployed_devnet.json` | `feea149abe4873c9b9a35fd9b8291a5bc5e22e6e6367bf44db727dba7fd3bfe5` |
| `app/src/data/verified_devnet_history.json` | `069998d413be25bfcda06df2946c5b4bda23016a1ae1adfbadbbbfa14b54ef77` |
| Snapshot Digest | `60fc559194b7575f8512ab7e27bbb2de76435768d4abfad22d29035b6c43f35e` |

</details>

## 7. Media & Third-Party License Attributions

- **Music (`Public Domain`):** `Frederic Chopin — Musopen (Public Domain, Wikimedia OTRS ticket 2008012110017088) — Nocturne in E-flat major, Op. 55, No. 2`
- **Room Impulse Responses (`CC-BY-4.0`):** `Tim Luebeck, Johannes M. Arend, Christoph Poerschmann (TH Koeln), DOI:10.5281/zenodo.5031335 — CC-BY-4.0 (LSL+LSR stereo pair)`
- **Foley (`CC0-1.0`):** `Kenney Vleugels (www.kenney.nl) — CC0-1.0 Public Domain`
- **Fonts (`OFL-1.1`):** `Space Grotesk`, `DM Sans`, `IBM Plex Mono` (SIL Open Font License 1.1)
