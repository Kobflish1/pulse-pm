#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  DEFAULT_LIQUIDATION_BOUNTY_BPS,
  DEFAULT_MAINTENANCE_MARGIN_BPS,
  EVENT_KIND_PERP,
  EVENT_KIND_RESOLVE,
  FP_SCALE,
  FP_SCALE_NUM,
  type LiquidationPlan,
  type LiveAssetFeed,
  type MarketAccount,
  MarketStatus,
  MIN_PERP_COLLATERAL_E6,
  PYTH_FEEDS,
  PYTH_RECEIVER_PUBKEY,
  PerpDirection,
  PerpEventAction,
  type PerpPositionAccount,
  type PerpPositionMetrics,
  type ProtocolConfigAccount,
  PulseClient,
  type PulseProgramEvent,
  type PythSupportedAsset,
  SETTLEMENT_TIER1_WINDOW_SECS,
  SETTLEMENT_TIER2_MAX_AGE_SECS,
  SUPPORTED_ASSETS,
  type SettlementWindowCheck,
  type SupportedAsset,
  USDC_UNIT,
  type VerifiedPythPrice,
  assetFromCode,
  buildAdlDeleveragePerpIx,
  buildCrankFundingAndOracleIx,
  buildLiquidatePerpIx,
  buildResolveMarketPythIx,
  bytesToHex,
  computeDislocationSignal,
  computeEwmaMarkProb,
  computePerpMetrics,
  decodePriceUpdateV2,
  decodeProgramEventsFromLogs,
  derivePythPushShard0Pda,
  explorerAddressUrl,
  explorerTxUrl,
  fetchAllLiveFeeds,
  findPythFeedById,
  getProgramId,
  getRpcUrl,
  isAdlActive,
  isProgramIdConfigured,
  isZeroFeedId,
  parseVerifiedPythPrice,
  planActiveLiquidation,
  validatePythSettlementWindow,
  withRateLimitBackoff,
} from '@pulsepm/sdk';

/** Exact mirror of Rust `processor.rs::MAX_FUNDING_RATE_E9_PER_HOUR` (+-50 bps/hr at 1e9 scale). */
export const MAX_FUNDING_RATE_E9_PER_HOUR = 5_000_000n;
const FUNDING_SECONDS_PER_HOUR = 3_600n;
const PYTH_CRANK_MAX_AGE_SECS = 120n;
const PYTH_MAX_FORWARD_SKEW_SECS = 30n;
const MAX_ADL_ROUNDS = 24;
const HERMES_BASE_URL = 'https://hermes.pyth.network';

export interface KeeperCliOptions {
  mode: 'once' | 'daemon';
  intervalMs: number;
  rpcUrl: string;
  programId: PublicKey;
  keypairPath?: string;
  dryRun: boolean;
  jsonOutput: boolean;
  pythOverrides: Partial<Record<PythSupportedAsset, PublicKey>>;
}

function printHelp(): void {
  console.log(`
PulsePM v2 Permissionless Keeper CLI (Solana Agave SBF / Devnet)

Duties executed each cycle:
  1. Decoupled Oracle/Funding/EWMA Crank  (Tag 8  CrankFundingAndOracle)
  2. Trustless Pyth Settlement            (Tag 14 ResolveMarketPyth)
  3. Closed-Form Partial & Full Liqs      (Tag 9  LiquidatePerp on active markets)
  4. Post-Resolution Loser Sweep          (Tag 9  LiquidatePerp on resolved markets)
  5. Multi-Round Auto-Deleveraging        (Tag 15 AdlDeleveragePerp when ADL active)

Usage:
  node dist/index.js [options]

Options:
  --once                    Run a single full v2 keeper cycle and exit (default)
  --daemon                  Run continuously on an interval loop
  --interval <ms>           Daemon polling interval in ms (default: 15000)
  --rpc <url>               Solana RPC URL (default: https://api.devnet.solana.com)
  --program <pubkey>        PulsePM v2 Program ID (default: SDK DEVNET_PROGRAM_ID or PULSEPM_PROGRAM_ID)
  --keypair <path>          Path to Solana JSON keypair file for signing transactions
  --pyth-pda <ASSET=KEY>    Override Pyth PriceUpdateV2 PDA for SOL|BTC|ETH (repeatable)
  --dry-run                 Evaluate all 5 duties without sending transactions
  --json                    Emit final CycleSummary as JSON on stdout (logs go to stderr)
  --help, -h                Show this help message
`);
}

export function parseArgs(argv: string[]): KeeperCliOptions {
  let mode: 'once' | 'daemon' = 'once';
  let intervalMs = 15_000;
  let rpcOverride: string | undefined;
  let programOverride: string | undefined;
  let keypairPath: string | undefined;
  let dryRun = false;
  let jsonOutput = false;
  const pythOverrides: Partial<Record<PythSupportedAsset, PublicKey>> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else if (arg === '--once') {
      mode = 'once';
    } else if (arg === '--daemon') {
      mode = 'daemon';
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--json') {
      jsonOutput = true;
    } else if (arg === '--interval' && argv[i + 1]) {
      intervalMs = Math.max(2_000, Number(argv[++i]) || 15_000);
    } else if (arg === '--rpc' && argv[i + 1]) {
      rpcOverride = argv[++i];
    } else if (arg === '--program' && argv[i + 1]) {
      programOverride = argv[++i];
    } else if (arg === '--keypair' && argv[i + 1]) {
      keypairPath = argv[++i];
    } else if (arg === '--pyth-pda' && argv[i + 1]) {
      const pair = argv[++i];
      const [rawAsset, rawPubkey] = pair.split('=');
      const asset = rawAsset?.toUpperCase() as PythSupportedAsset;
      if ((asset === 'SOL' || asset === 'BTC' || asset === 'ETH') && rawPubkey) {
        pythOverrides[asset] = new PublicKey(rawPubkey);
      }
    }
  }

  return {
    mode,
    intervalMs,
    rpcUrl: getRpcUrl(rpcOverride),
    programId: getProgramId(programOverride),
    keypairPath,
    dryRun,
    jsonOutput,
    pythOverrides,
  };
}

function loadKeeperSigner(keypairPath?: string, dryRun = false, log = console.log): Keypair {
  if (keypairPath) {
    const raw = JSON.parse(readFileSync(keypairPath, 'utf8')) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(raw));
  }
  const ephemeral = Keypair.generate();
  if (!dryRun) {
    log(
      `[keeper] No --keypair provided; generated ephemeral keeper: ${ephemeral.publicKey.toBase58()}`,
    );
  }
  return ephemeral;
}

function detectClusterLabel(rpcUrl: string): 'localnet' | 'devnet' | 'mainnet-beta' {
  const lower = rpcUrl.toLowerCase();
  if (lower.includes('127.0.0.1') || lower.includes('localhost')) return 'localnet';
  if (lower.includes('mainnet')) return 'mainnet-beta';
  return 'devnet';
}

function formatTxRef(sig: string, cluster: 'localnet' | 'devnet' | 'mainnet-beta'): string {
  if (cluster === 'localnet') return `localnet:${sig}`;
  return explorerTxUrl(sig, cluster);
}

function formatAddrRef(addr: PublicKey, cluster: 'localnet' | 'devnet' | 'mainnet-beta'): string {
  if (cluster === 'localnet') return addr.toBase58();
  return `${addr.toBase58()} (${explorerAddressUrl(addr, cluster)})`;
}

function fmtUsd(v: number): string {
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(2)}%`;
}

export function divFloorBigInt(num: bigint, den: bigint): bigint {
  const q = num / den;
  const r = num % den;
  return r < 0n ? q - 1n : q;
}

function absDiffBigInt(a: bigint, b: bigint): bigint {
  return a >= b ? a - b : b - a;
}

/**
 * Fetches current Solana on-chain Clock sysvar unix timestamp using rate-limit backoff
 * (strictly idempotent read RPC). Falls back to wall clock only if Clock sysvar is unavailable.
 */
export async function fetchOnChainUnixTimestamp(connection: Connection): Promise<bigint> {
  try {
    const info = await withRateLimitBackoff(() =>
      connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, 'confirmed'),
    );
    if (info && info.data.length >= 40) {
      const view = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength);
      return view.getBigInt64(32, true);
    }
  } catch {
    // Fallback to wall clock
  }
  return BigInt(Math.floor(Date.now() / 1_000));
}

export interface PythObservation {
  asset: PythSupportedAsset;
  pda: PublicKey;
  rawBytes: Uint8Array;
  priceUsd: number;
  priceE6: bigint;
  confBps: number;
  publishTime: bigint;
  prevPublishTime: bigint;
  postedSlot: bigint;
  isFullVerification: boolean;
}

export interface HermesVaaUpdate {
  feedIdHex: string;
  vaaHex: string;
  publishTime: bigint;
  priceUsd: number;
  mode: 'crossing' | 'latest';
}

/**
 * Clean Hermes v2 VAA lookup helper for Devnet Pyth settlement fallback when the sponsored
 * shard-0 Push PDA lags > 30s or missed the unique Tier-1 expiry-crossing tick.
 * Never throws when offline or unreachable — returns `null` safely.
 */
export async function fetchHermesSettlementUpdate(
  feedIdHex: string,
  targetTs: bigint,
  mode: 'crossing' | 'latest',
  timeoutMs = 4_000,
): Promise<HermesVaaUpdate | null> {
  const cleanId = feedIdHex.replace(/^0x/i, '').toLowerCase();
  const endpoint =
    mode === 'crossing'
      ? `${HERMES_BASE_URL}/v2/updates/price/${targetTs.toString()}?ids[]=0x${cleanId}&encoding=hex`
      : `${HERMES_BASE_URL}/v2/updates/price/latest?ids[]=0x${cleanId}&encoding=hex`;

  try {
    const res = await fetch(endpoint, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      binary?: { data?: string[] };
      parsed?: Array<{
        price?: { price?: string; expo?: number; publish_time?: number };
      }>;
    };
    const vaaHex = body.binary?.data?.[0];
    const parsedPrice = body.parsed?.[0]?.price;
    if (!vaaHex || !parsedPrice || parsedPrice.publish_time === undefined) {
      return null;
    }
    const rawPrice = Number(parsedPrice.price ?? '0');
    const expo = Number(parsedPrice.expo ?? -8);
    const priceUsd = Number.isFinite(rawPrice) ? rawPrice * 10 ** expo : 0;
    return {
      feedIdHex: cleanId,
      vaaHex,
      publishTime: BigInt(Math.trunc(parsedPrice.publish_time)),
      priceUsd,
      mode,
    };
  } catch {
    return null;
  }
}

export type PythSettlementWindowPhase =
  | 'pre_expiry'
  | 'tier1_crossing_only'
  | 'tier2_fresh_fallback';

export interface PythSettlementEligibility extends SettlementWindowCheck {
  isUniqueExpiryCrossing: boolean;
  needsHermesCrossingVaa: boolean;
  needsHermesFreshVaa: boolean;
  /** Current protocol settlement phase for this market relative to `expiryTs` and `expiryTs + 600s`. */
  windowPhase: PythSettlementWindowPhase;
  /** Remaining seconds until Tier-2 fresh-live fallback opens (`Math.max(0, Number(expiryTs + 600n - nowTs))`). */
  secsUntilTier2: number;
}

/**
 * Pure Duty-2 Pyth settlement window evaluator wrapping SDK 4-arg `validatePythSettlementWindow`.
 * Distinguishes Tier-1 unique crossing (`prevPublishTime < expiryTs <= publishTime`) from
 * Tier-2 fresh live fallback (`nowTs > expiryTs + 600 && nowTs - publishTime <= 30`), exposes
 * `windowPhase` and `secsUntilTier2`, and flags whether a Hermes VAA is available for external
 * posting when the sponsored shard-0 Push PDA is lagging or missed the 1s crossing tick.
 */
export function checkPythSettlementEligibility(
  price: Pick<VerifiedPythPrice, 'publishTime' | 'prevPublishTime'>,
  expiryTs: bigint,
  nowTs: bigint,
): PythSettlementEligibility {
  const win = validatePythSettlementWindow(
    price.publishTime,
    price.prevPublishTime,
    expiryTs,
    nowTs,
  );
  const isUniqueExpiryCrossing =
    price.prevPublishTime < expiryTs && price.publishTime >= expiryTs;
  const tier1End = expiryTs + SETTLEMENT_TIER1_WINDOW_SECS;
  const windowPhase: PythSettlementWindowPhase =
    nowTs < expiryTs
      ? 'pre_expiry'
      : nowTs <= tier1End
        ? 'tier1_crossing_only'
        : 'tier2_fresh_fallback';
  const secsUntilTier2 = Math.max(0, Number(expiryTs + SETTLEMENT_TIER1_WINDOW_SECS - nowTs));

  const needsHermesCrossingVaa =
    !win.ok &&
    nowTs >= expiryTs &&
    nowTs <= tier1End &&
    !isUniqueExpiryCrossing &&
    price.publishTime >= expiryTs;

  const needsHermesFreshVaa =
    !win.ok &&
    nowTs > tier1End &&
    !isUniqueExpiryCrossing &&
    nowTs - price.publishTime > SETTLEMENT_TIER2_MAX_AGE_SECS;

  return {
    ...win,
    isUniqueExpiryCrossing,
    needsHermesCrossingVaa,
    needsHermesFreshVaa,
    windowPhase,
    secsUntilTier2,
  };
}

export interface PendingPythSettlementStatus {
  marketId: number;
  symbol: string;
  reason: string;
  windowPhase: PythSettlementWindowPhase;
  secsUntilTier2: number;
  expiryTs: number;
  onChainNowTs: number;
  shard0PublishTime: number;
  shard0PrevPublishTime: number;
  hermesVaaAvailable: boolean;
  hermesVaaMode: 'crossing' | 'latest' | null;
  hermesAutoPostImplemented: false;
}

/**
 * Formats an explicit Tier-1 vs Tier-2 settlement status log line when shard-0 is not currently
 * eligible for `ResolveMarketPyth`. Surfaces `secsUntilTier2` countdown and Hermes VAA
 * availability without falsely claiming unimplemented on-chain VAA auto-posting.
 */
export function formatPendingPythSettlementLog(
  marketId: bigint,
  symbol: string,
  eligibility: PythSettlementEligibility,
  verifiedPrice: Pick<VerifiedPythPrice, 'publishTime' | 'prevPublishTime'>,
  expiryTs: bigint,
  nowTs: bigint,
  hermesUpdate: HermesVaaUpdate | null,
): string {
  const tier1End = expiryTs + SETTLEMENT_TIER1_WINDOW_SECS;
  let tierStatus: string;
  if (eligibility.windowPhase === 'tier1_crossing_only') {
    if (eligibility.needsHermesCrossingVaa) {
      tierStatus = `Tier-1 crossing missed on shard-0 | Tier-2 fallback in ${eligibility.secsUntilTier2}s (opens after Clock=${tier1End})`;
    } else {
      tierStatus = `Tier-1 awaiting shard-0 crossing tick | Tier-2 fallback in ${eligibility.secsUntilTier2}s (opens after Clock=${tier1End})`;
    }
  } else if (eligibility.windowPhase === 'tier2_fresh_fallback') {
    tierStatus = `Tier-2 fresh-live fallback ACTIVE (secsUntilTier2=0, awaiting shard-0 age <= ${SETTLEMENT_TIER2_MAX_AGE_SECS}s)`;
  } else {
    tierStatus = `Pre-expiry (secsUntilTier2=${eligibility.secsUntilTier2}s)`;
  }

  const hermesNote = hermesUpdate
    ? ` | Hermes ${hermesUpdate.mode} VAA available (pub=${hermesUpdate.publishTime}, $${hermesUpdate.priceUsd.toFixed(2)}, ${hermesUpdate.vaaHex.length / 2}B; manual/external post required — keeper does not auto-post VAAs)`
    : '';

  return (
    `  • #${marketId.toString()} ${symbol} pending Pyth settlement [${tierStatus}] ` +
    `(${eligibility.reason}: prevPub=${verifiedPrice.prevPublishTime}, pub=${verifiedPrice.publishTime}, exp=${expiryTs}, now=${nowTs})${hermesNote}.`
  );
}

/**
 * Pure fused BigInt projection of `market.cumFundingE9` from `market.lastFundingTs` to `freshNowTs`.
 * Exact bit-for-bit mirror of patched Rust `processor.rs::accrue_funding`:
 *   `delta_funding_e9 = (skew_e9 * MAX_FUNDING_RATE_E9_PER_HOUR * dt) / (FP_SCALE * 3600n)`
 * (using truncation toward zero matching Rust `i128` division).
 */
export function projectCumFundingE9(
  market: Pick<
    MarketAccount,
    'status' | 'expiryTs' | 'lastFundingTs' | 'longOiE6' | 'shortOiE6' | 'lActiveE6' | 'cumFundingE9'
  >,
  freshNowTs: bigint,
): bigint {
  const effTs = freshNowTs < market.expiryTs ? freshNowTs : market.expiryTs;
  if (effTs <= market.lastFundingTs) {
    return market.cumFundingE9;
  }
  if (market.status !== MarketStatus.Active) {
    return market.cumFundingE9;
  }
  const oiDiff = market.longOiE6 - market.shortOiE6;
  if (oiDiff === 0n) {
    return market.cumFundingE9;
  }

  const dt = effTs - market.lastFundingTs;
  const denom = market.lActiveE6 > 1n ? market.lActiveE6 : 1n;
  const rawSkew = (oiDiff * FP_SCALE) / denom;
  const skewE9 =
    rawSkew > FP_SCALE ? FP_SCALE : rawSkew < -FP_SCALE ? -FP_SCALE : rawSkew;
  const fundingDenom = FP_SCALE * FUNDING_SECONDS_PER_HOUR;
  const deltaFundingE9 = (skewE9 * MAX_FUNDING_RATE_E9_PER_HOUR * dt) / fundingDenom;
  return market.cumFundingE9 + deltaFundingE9;
}

/**
 * Mirrors `processor.rs:settle_funding_into_collateral` off-chain so `planActiveLiquidation`
 * matches on-chain partial/full liquidation classification to the exact micro-USDC.
 */
export function simulateFundingSettledCollateral(
  pos: Pick<PerpPositionAccount, 'direction' | 'sizeE6' | 'collateralE6' | 'entryCumFundingE9'>,
  market: Pick<MarketAccount, 'cumFundingE9'>,
  insuranceVaultUsdc: bigint,
): { collateralE6: bigint; fundingPnlE6: bigint; fundingExceedsColl: boolean } {
  const sign = pos.direction === PerpDirection.LongYes ? 1n : -1n;
  const fundingDelta = market.cumFundingE9 - pos.entryCumFundingE9;
  const fundingPnlE6 = divFloorBigInt(-sign * pos.sizeE6 * fundingDelta, FP_SCALE);
  if (fundingPnlE6 > 0n) {
    const gain = fundingPnlE6 < insuranceVaultUsdc ? fundingPnlE6 : insuranceVaultUsdc;
    return {
      collateralE6: pos.collateralE6 + gain,
      fundingPnlE6,
      fundingExceedsColl: false,
    };
  }
  if (fundingPnlE6 < 0n) {
    const loss = -fundingPnlE6;
    if (loss > pos.collateralE6) {
      return { collateralE6: 0n, fundingPnlE6, fundingExceedsColl: true };
    }
    return {
      collateralE6: pos.collateralE6 - loss,
      fundingPnlE6,
      fundingExceedsColl: false,
    };
  }
  return { collateralE6: pos.collateralE6, fundingPnlE6: 0n, fundingExceedsColl: false };
}

export interface ActiveLiquidationEvaluation {
  projectedEwmaE9: bigint;
  projectedCumFundingE9: bigint;
  metrics: PerpPositionMetrics;
  fundingPnlE6: bigint;
  fundingExceedsColl: boolean;
  plan: LiquidationPlan | null;
  estBountyUsdc: number;
}

/**
 * Pure Duty-3 evaluator projecting both post-decay EWMA mark and fused `cumFundingE9` to
 * `freshNowTs` before checking liquidation eligibility and closed-form partial vs full plan.
 */
export function evaluateActiveLiquidationTarget(
  pos: Pick<
    PerpPositionAccount,
    'isOpen' | 'direction' | 'sizeE6' | 'entryProbE9' | 'collateralE6' | 'entryCumFundingE9'
  >,
  market: Pick<
    MarketAccount,
    | 'status'
    | 'expiryTs'
    | 'lastProbE9'
    | 'ewmaMarkProbE9'
    | 'lastMarkTs'
    | 'ewmaHalfLifeSecs'
    | 'maxMarkVelE9PerSec'
    | 'cumFundingE9'
    | 'lastFundingTs'
    | 'longOiE6'
    | 'shortOiE6'
    | 'lActiveE6'
  >,
  cfg: Pick<
    ProtocolConfigAccount,
    | 'insuranceVaultUsdc'
    | 'maintenanceMarginBps'
    | 'liquidationBountyBps'
    | 'liqInsPenaltyBps'
    | 'targetPartialMarginBps'
  >,
  freshNowTs: bigint,
): ActiveLiquidationEvaluation {
  const maintBps = cfg.maintenanceMarginBps ?? DEFAULT_MAINTENANCE_MARGIN_BPS;
  const bountyBps = cfg.liquidationBountyBps ?? DEFAULT_LIQUIDATION_BOUNTY_BPS;

  const { ewmaMarkProbE9: projectedEwmaE9 } = computeEwmaMarkProb(
    market.lastProbE9,
    market.ewmaMarkProbE9,
    market.lastMarkTs,
    market.expiryTs,
    freshNowTs,
    market.ewmaHalfLifeSecs,
    market.maxMarkVelE9PerSec,
  );
  const projectedCumFundingE9 = projectCumFundingE9(market, freshNowTs);

  const projectedMarket = {
    ...market,
    ewmaMarkProbE9: projectedEwmaE9,
    cumFundingE9: projectedCumFundingE9,
  };

  const metrics = computePerpMetrics(pos, projectedMarket, maintBps, bountyBps);

  if (!metrics.isLiquidatable) {
    const sign = pos.direction === PerpDirection.LongYes ? 1n : -1n;
    const rawPnlE6 = divFloorBigInt(
      sign * pos.sizeE6 * (projectedEwmaE9 - pos.entryProbE9),
      FP_SCALE,
    );
    const fundingPnlE6 = divFloorBigInt(
      -sign * pos.sizeE6 * (projectedCumFundingE9 - pos.entryCumFundingE9),
      FP_SCALE,
    );
    const equityE6 = pos.collateralE6 + rawPnlE6 + fundingPnlE6;
    const maintMarginE6 = (pos.sizeE6 * BigInt(maintBps)) / 10_000n;
    return {
      projectedEwmaE9,
      projectedCumFundingE9,
      metrics,
      fundingPnlE6,
      fundingExceedsColl: false,
      plan: { kind: 'Healthy', equityE6, maintMarginE6 },
      estBountyUsdc: 0,
    };
  }

  const { collateralE6: settledColl, fundingPnlE6, fundingExceedsColl } =
    simulateFundingSettledCollateral(pos, projectedMarket, cfg.insuranceVaultUsdc);

  const plan = fundingExceedsColl
    ? null
    : planActiveLiquidation(
        {
          direction: pos.direction,
          sizeE6: pos.sizeE6,
          entryProbE9: pos.entryProbE9,
          collateralE6: settledColl,
        },
        projectedEwmaE9,
        cfg,
      );

  const estBountyUsdc =
    plan && plan.kind !== 'Healthy'
      ? Number(plan.bountyE6) / USDC_UNIT
      : metrics.estimatedKeeperBountyUsdc;

  return {
    projectedEwmaE9,
    projectedCumFundingE9,
    metrics,
    fundingPnlE6,
    fundingExceedsColl,
    plan,
    estBountyUsdc,
  };
}

export interface CrankTelemetryPlan {
  oracleSpotE6: bigint;
  oracleFairProbE9: bigint;
  pythPriceUpdate?: PublicKey;
  effectiveSpotUsd: number;
  fairProb: number;
  basisEdgeBps: number;
  willUpdatePythOnChain: boolean;
  preservedExistingFairProb: boolean;
}

/**
 * Pure Duty-1 crank planner:
 * - On Pyth markets, uses the canonical shard-0 Push PDA (`derivePythPushShard0Pda(pythFeedId)`)
 *   and ONLY attaches `pythPriceUpdate` when `publishTime > market.oracleUpdatedTs` and fresh
 *   (`<= 120s` old, `<= +30s` forward skew, `VerificationLevel::Full`).
 * - When skipping external feed telemetry (no online external feeds and no fresh Pyth sync),
 *   passes `oracleSpotE6 = 0n` and `oracleFairProbE9 = 0n` so Rust preserves on-chain
 *   `market.oracle_fair_prob_e9` instead of overwriting it with stale fallback defaults.
 */
export function planCrankTelemetry(
  market: Pick<
    MarketAccount,
    | 'expiryTs'
    | 'strikePriceE6'
    | 'lastProbE9'
    | 'pythFeedId'
    | 'oracleUpdatedTs'
    | 'oracleSpotE6'
    | 'oracleFairProbE9'
  >,
  feed: Pick<LiveAssetFeed, 'spotPrice' | 'realizedVol' | 'fundingApr' | 'sourcesOnline'>,
  pythObs: Pick<
    PythObservation,
    'pda' | 'priceUsd' | 'publishTime' | 'isFullVerification'
  > | undefined,
  nowTs: bigint,
): CrankTelemetryPlan {
  const isPythMarket = !isZeroFeedId(market.pythFeedId);
  const canonicalShard0Pda = isPythMarket ? derivePythPushShard0Pda(market.pythFeedId)[0] : null;

  const canSyncPyth =
    isPythMarket &&
    canonicalShard0Pda !== null &&
    pythObs !== undefined &&
    pythObs.pda.equals(canonicalShard0Pda) &&
    pythObs.isFullVerification &&
    pythObs.publishTime > market.oracleUpdatedTs &&
    pythObs.publishTime <= nowTs + PYTH_MAX_FORWARD_SKEW_SECS &&
    nowTs - pythObs.publishTime <= PYTH_CRANK_MAX_AGE_SECS;

  const hasLiveExternalFeed = feed.sourcesOnline.length > 0 && feed.spotPrice > 0;
  const strikeUsd = Number(market.strikePriceE6) / USDC_UNIT;
  const ammProb = Number(market.lastProbE9) / FP_SCALE_NUM;

  const shouldSendManualTelemetry = !isPythMarket && hasLiveExternalFeed;

  if (!canSyncPyth && !shouldSendManualTelemetry) {
    const existingSpot = Number(market.oracleSpotE6) / USDC_UNIT;
    const existingFairProb = Number(market.oracleFairProbE9) / FP_SCALE_NUM;
    const displaySpot = hasLiveExternalFeed
      ? feed.spotPrice
      : existingSpot > 0
        ? existingSpot
        : feed.spotPrice;
    return {
      oracleSpotE6: 0n,
      oracleFairProbE9: 0n,
      pythPriceUpdate: undefined,
      effectiveSpotUsd: displaySpot,
      fairProb: existingFairProb,
      basisEdgeBps: Math.round((existingFairProb - ammProb) * 10_000),
      willUpdatePythOnChain: false,
      preservedExistingFairProb: true,
    };
  }

  const effectiveSpotUsd = canSyncPyth
    ? pythObs.priceUsd
    : hasLiveExternalFeed
      ? feed.spotPrice
      : (pythObs?.priceUsd ?? feed.spotPrice);
  const tauSecs = Math.max(60, Number(market.expiryTs - nowTs));
  const tauYears = tauSecs / (365 * 86_400);

  const analysis = computeDislocationSignal({
    spot: effectiveSpotUsd,
    strike: strikeUsd,
    tauYears,
    volatility: feed.realizedVol,
    fundingApr: feed.fundingApr,
    ammProb,
  });

  const oracleSpotE6 = BigInt(Math.max(1, Math.round(effectiveSpotUsd * USDC_UNIT)));
  const oracleFairProbE9 = BigInt(
    Math.min(FP_SCALE_NUM, Math.max(1, Math.round(analysis.fairProb * FP_SCALE_NUM))),
  );

  return {
    oracleSpotE6,
    oracleFairProbE9,
    pythPriceUpdate: canSyncPyth ? canonicalShard0Pda : undefined,
    effectiveSpotUsd,
    fairProb: analysis.fairProb,
    basisEdgeBps: analysis.basisEdgeBps,
    willUpdatePythOnChain: canSyncPyth,
    preservedExistingFairProb: false,
  };
}

export interface AdlMarketEntry {
  pubkey: PublicKey;
  account: MarketAccount;
}

export interface AdlPerpEntry {
  pubkey: PublicKey;
  account: PerpPositionAccount;
}

export interface RankedAdlCandidate {
  market: AdlMarketEntry;
  pos: AdlPerpEntry;
  projectedEwmaE9: bigint;
  projectedCumFundingE9: bigint;
  rawPnlE6: bigint;
  fundingPnlE6: bigint;
  netPnlE6: bigint;
  closeSizeE6: bigint;
  profitRatio: number;
}

/**
 * Pure Duty-5 ADL candidate filter & ranker matching patched Rust `process_adl_deleverage_perp`:
 * - Projects EWMA mark and fused `cumFundingE9` to `nowTs`.
 * - Enforces heavy OI side (`long > short => LongYes`, `short > long => ShortYes`) and
 *   non-zero skew when `badDebtE6 === 0n`.
 * - Enforces BOTH `rawPnlE6 > 0n` AND net funding profitability `rawPnlE6 + fundingPnlE6 > 0n`.
 * - Mirrors non-polarity-flipping `close_size <= old_skew` when `badDebtE6 === 0n`.
 * - Excludes any perp PDA present in `failedCandidates` to prevent infinite retry loops.
 * - Sorts descending by net-funding-adjusted ROI (`netPnlE6 / collateralE6`).
 */
export function rankAdlCandidates(
  markets: readonly AdlMarketEntry[],
  perps: readonly AdlPerpEntry[],
  cfg: Pick<ProtocolConfigAccount, 'badDebtE6' | 'insuranceVaultUsdc' | 'adlThresholdUsdc'>,
  nowTs: bigint,
  failedCandidates?: ReadonlySet<string>,
): RankedAdlCandidate[] {
  if (!isAdlActive(cfg)) {
    return [];
  }

  const marketMap = new Map<string, AdlMarketEntry>();
  for (const m of markets) {
    marketMap.set(m.pubkey.toBase58(), m);
  }

  const candidates: RankedAdlCandidate[] = [];

  for (const p of perps) {
    if (!p.account.isOpen || p.account.sizeE6 === 0n) continue;
    if (failedCandidates?.has(p.pubkey.toBase58())) continue;

    const m = marketMap.get(p.account.market.toBase58());
    if (!m || m.account.status !== MarketStatus.Active || nowTs >= m.account.expiryTs) {
      continue;
    }

    const oldSkew = absDiffBigInt(m.account.longOiE6, m.account.shortOiE6);
    if (m.account.longOiE6 > m.account.shortOiE6 && p.account.direction !== PerpDirection.LongYes) {
      continue;
    }
    if (m.account.shortOiE6 > m.account.longOiE6 && p.account.direction !== PerpDirection.ShortYes) {
      continue;
    }
    if (cfg.badDebtE6 === 0n && oldSkew === 0n) {
      continue;
    }

    const { ewmaMarkProbE9: projectedEwmaE9 } = computeEwmaMarkProb(
      m.account.lastProbE9,
      m.account.ewmaMarkProbE9,
      m.account.lastMarkTs,
      m.account.expiryTs,
      nowTs,
      m.account.ewmaHalfLifeSecs,
      m.account.maxMarkVelE9PerSec,
    );
    const projectedCumFundingE9 = projectCumFundingE9(m.account, nowTs);

    const sign = p.account.direction === PerpDirection.LongYes ? 1n : -1n;
    const probDiff =
      p.account.direction === PerpDirection.LongYes
        ? projectedEwmaE9 - p.account.entryProbE9
        : p.account.entryProbE9 - projectedEwmaE9;
    const rawPnlE6 = divFloorBigInt(p.account.sizeE6 * probDiff, FP_SCALE);
    const fundingDelta = projectedCumFundingE9 - p.account.entryCumFundingE9;
    const fundingPnlE6 = divFloorBigInt(-sign * p.account.sizeE6 * fundingDelta, FP_SCALE);
    const netPnlE6 = rawPnlE6 + fundingPnlE6;

    // Patched Rust `processor.rs:3450`: require BOTH raw_pnl > 0 AND raw_pnl + funding_pnl > 0.
    if (rawPnlE6 <= 0n || netPnlE6 <= 0n) continue;

    const oldColl = p.account.collateralE6;
    const oldSize = p.account.sizeE6;
    const fundingLoss = fundingPnlE6 < 0n ? -fundingPnlE6 : 0n;

    let closeSizeE6: bigint;
    if (fundingLoss > oldColl) {
      if (cfg.badDebtE6 === 0n && oldSize > oldSkew) {
        continue;
      }
      const unpaidFunding = fundingLoss - oldColl;
      if (rawPnlE6 <= unpaidFunding) {
        continue;
      }
      closeSizeE6 = oldSize;
    } else {
      const fundingGain =
        fundingPnlE6 > 0n
          ? fundingPnlE6 < cfg.insuranceVaultUsdc
            ? fundingPnlE6
            : cfg.insuranceVaultUsdc
          : 0n;
      const postFundingColl = fundingGain > 0n ? oldColl + fundingGain : oldColl - fundingLoss;
      const minDouble = MIN_PERP_COLLATERAL_E6 * 2n;
      const maxClose =
        cfg.badDebtE6 === 0n ? (oldSkew < oldSize ? oldSkew : oldSize) : oldSize;
      if (maxClose === 0n) continue;

      if (oldSize <= minDouble || postFundingColl < minDouble) {
        if (maxClose === oldSize) {
          closeSizeE6 = oldSize;
        } else {
          const room = oldSize > MIN_PERP_COLLATERAL_E6 ? oldSize - MIN_PERP_COLLATERAL_E6 : 0n;
          const maxSafe = room < maxClose ? room : maxClose;
          if (maxSafe === 0n) continue;
          const candCollRel = (postFundingColl * maxSafe) / oldSize;
          if (postFundingColl - candCollRel < MIN_PERP_COLLATERAL_E6) continue;
          closeSizeE6 = maxSafe;
        }
      } else {
        const half = oldSize / 2n;
        closeSizeE6 = half < maxClose ? half : maxClose;
      }

      const chunkProfit = divFloorBigInt(closeSizeE6 * probDiff, FP_SCALE);
      if (chunkProfit <= 0n) continue;
    }

    const profitRatio =
      oldColl > 0n ? Number(netPnlE6) / Number(oldColl) : Number(netPnlE6);
    candidates.push({
      market: m,
      pos: p,
      projectedEwmaE9,
      projectedCumFundingE9,
      rawPnlE6,
      fundingPnlE6,
      netPnlE6,
      closeSizeE6,
      profitRatio,
    });
  }

  candidates.sort((a, b) => {
    if (b.profitRatio !== a.profitRatio) {
      return b.profitRatio - a.profitRatio;
    }
    if (a.netPnlE6 !== b.netPnlE6) {
      return b.netPnlE6 > a.netPnlE6 ? 1 : -1;
    }
    return a.pos.pubkey.toBase58().localeCompare(b.pos.pubkey.toBase58());
  });

  return candidates;
}

async function fetchOnChainPythFeeds(
  connection: Connection,
  overrides: Partial<Record<PythSupportedAsset, PublicKey>>,
): Promise<Partial<Record<PythSupportedAsset, PythObservation>>> {
  const result: Partial<Record<PythSupportedAsset, PythObservation>> = {};
  const assets: PythSupportedAsset[] = ['SOL', 'BTC', 'ETH'];
  await Promise.all(
    assets.map(async (asset) => {
      const pda = overrides[asset] ?? derivePythPushShard0Pda(PYTH_FEEDS[asset].feedIdHex)[0];
      try {
        const info = await withRateLimitBackoff(() =>
          connection.getAccountInfo(pda, 'confirmed'),
        );
        if (!info || !info.owner.equals(PYTH_RECEIVER_PUBKEY) || info.data.length < 133) {
          return;
        }
        const rawBytes = new Uint8Array(info.data);
        const decoded = decodePriceUpdateV2(rawBytes);
        result[asset] = {
          asset,
          pda,
          rawBytes,
          priceUsd: decoded.priceUsd,
          priceE6: decoded.priceE6,
          confBps: decoded.confBps,
          publishTime: decoded.publishTime,
          prevPublishTime: decoded.prevPublishTime,
          postedSlot: decoded.postedSlot,
          isFullVerification: decoded.isFullVerification,
        };
      } catch {
        // Ignore unavailable or malformed local/devnet Pyth accounts
      }
    }),
  );
  return result;
}

function buildFallbackFeed(
  asset: SupportedAsset,
  pythObs?: PythObservation,
): LiveAssetFeed {
  const cfg = SUPPORTED_ASSETS[asset];
  const defaultPrices: Record<SupportedAsset, number> = {
    SOL: 80,
    BTC: 60_000,
    ETH: 2_000,
  };
  const spotPrice = pythObs && pythObs.priceUsd > 0 ? pythObs.priceUsd : defaultPrices[asset];
  return {
    asset,
    assetCode: cfg.assetCode,
    spotPrice,
    priceChange24hPct: 0,
    volume24hUsd: 0,
    fundingApr: 0,
    fundingRate8h: 0,
    realizedVol: cfg.defaultVolatility,
    realizedVol7d: cfg.defaultVolatility,
    realizedVol30d: cfg.defaultVolatility,
    jupiter: null,
    binance: null,
    coinbaseSpot: null,
    sourcesOnline: [],
    fetchedAtMs: Date.now(),
  };
}

function logFeedsTable(
  feeds: Record<SupportedAsset, LiveAssetFeed>,
  pythFeeds: Partial<Record<PythSupportedAsset, PythObservation>>,
  nowTs: bigint,
  log: (...args: unknown[]) => void,
): void {
  log('\n[feeds] Live Perps, Spot & On-Chain Pyth PriceUpdateV2 Telemetry:');
  for (const sym of ['SOL', 'BTC', 'ETH'] as const) {
    const f = feeds[sym];
    const p = pythFeeds[sym];
    const jupUtil =
      f.jupiter?.longUtilizationPct !== undefined
        ? ` | Jup Util L:${f.jupiter.longUtilizationPct.toFixed(1)}% S:${(f.jupiter.shortUtilizationPct ?? 0).toFixed(1)}%`
        : '';
    const pythStr = p
      ? ` | Pyth: ${fmtUsd(p.priceUsd)} (conf ${p.confBps}bps, age ${Number(nowTs - p.publishTime)}s, ${p.isFullVerification ? 'Full' : 'Partial'})`
      : ' | Pyth: N/A';
    log(
      `  • ${sym.padEnd(3)} Spot: ${fmtUsd(f.spotPrice).padStart(10)} (${f.priceChange24hPct >= 0 ? '+' : ''}${f.priceChange24hPct.toFixed(2)}%)` +
        ` | Funding: ${f.fundingApr >= 0 ? '+' : ''}${fmtPct(f.fundingApr)}` +
        ` | Vol: ${fmtPct(f.realizedVol)}` +
        `${jupUtil}${pythStr} | Sources: [${f.sourcesOnline.join(', ') || 'pyth/fallback'}]`,
    );
  }
}

interface ExecutedTxReceipt {
  signature: string;
  computeUnits: number | null;
  events: PulseProgramEvent[];
}

/**
 * Sends a transaction ONCE without backoff retry (writes are non-idempotent), then inspects
 * logs via idempotent `getTransaction` read wrapped in `withRateLimitBackoff` with explicit
 * `programId` CPI-safe event attribution.
 */
async function sendAndInspectTx(
  connection: Connection,
  signer: Keypair,
  ixs: TransactionInstruction[],
  programId: PublicKey,
): Promise<ExecutedTxReceipt> {
  const tx = new Transaction().add(...ixs);
  const signature = await sendAndConfirmTransaction(connection, tx, [signer], {
    commitment: 'confirmed',
  });
  let computeUnits: number | null = null;
  let events: PulseProgramEvent[] = [];
  try {
    const info = await withRateLimitBackoff(() =>
      connection.getTransaction(signature, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0,
      }),
    );
    computeUnits = info?.meta?.computeUnitsConsumed ?? null;
    if (info?.meta?.logMessages) {
      events = decodeProgramEventsFromLogs(info.meta.logMessages, programId);
    }
  } catch {
    // Non-fatal telemetry fetch failure
  }
  return { signature, computeUnits, events };
}

function resolvePythPdaForMarket(
  market: MarketAccount,
  overrides: Partial<Record<PythSupportedAsset, PublicKey>>,
): { asset: PythSupportedAsset | null; pda: PublicKey } | null {
  if (isZeroFeedId(market.pythFeedId)) return null;
  const entry = findPythFeedById(market.pythFeedId);
  const canonicalPda = derivePythPushShard0Pda(market.pythFeedId)[0];
  if (!entry) {
    return { asset: null, pda: canonicalPda };
  }
  const pda = overrides[entry.asset] ?? canonicalPda;
  return { asset: entry.asset, pda };
}

export interface CycleTxLog {
  duty: 'crank' | 'pyth_resolve' | 'partial_liq' | 'full_liq' | 'loser_sweep' | 'adl';
  marketId: number;
  symbol: string;
  signature: string;
  computeUnits: number | null;
  bountyUsdc: number;
  details: string;
}

export interface CycleSummary {
  rpcUrl: string;
  programId: string;
  signer: string;
  dryRun: boolean;
  onChainNowTs: number;
  marketsScanned: number;
  cranksSubmitted: number;
  pythResolutions: number;
  positionsScanned: number;
  partialLiquidations: number;
  fullLiquidations: number;
  loserSweeps: number;
  adlExecutions: number;
  eventsDecoded: number;
  estimatedBountyUsdc: number;
  realizedBountyUsdc: number;
  adlActiveAfterCycle: boolean;
  pendingPythSettlements: PendingPythSettlementStatus[];
  transactions: CycleTxLog[];
}

export async function runKeeperCycle(
  client: PulseClient,
  signer: Keypair,
  opts: KeeperCliOptions,
): Promise<CycleSummary> {
  const log = opts.jsonOutput ? console.error : console.log;
  const cluster = detectClusterLabel(opts.rpcUrl);
  const ts = new Date().toISOString();
  const cycleStartNowTs = await fetchOnChainUnixTimestamp(client.connection);

  log(`\n══════════════════════════════════════════════════════════════════════`);
  log(`[keeper v2] Cycle start @ ${ts} (on-chain Clock=${cycleStartNowTs.toString()})`);
  log(`[keeper v2] RPC:     ${opts.rpcUrl} (${cluster})`);
  log(`[keeper v2] Program: ${formatAddrRef(opts.programId, cluster)}`);
  log(
    `[keeper v2] Signer:  ${signer.publicKey.toBase58()} | Mode: ${opts.dryRun ? 'DRY-RUN' : 'LIVE TX'}`,
  );

  // Fetch on-chain Pyth PriceUpdateV2 feeds + live external Mainnet perps/spot feeds in parallel
  const [pythFeeds, externalFeedsRes] = await Promise.all([
    fetchOnChainPythFeeds(client.connection, opts.pythOverrides),
    fetchAllLiveFeeds(8_000).catch((err) => {
      log(
        `[feeds] External HTTP feeds degraded (${(err as Error).message}); falling back to on-chain Pyth / defaults.`,
      );
      return null;
    }),
  ]);

  const feeds: Record<SupportedAsset, LiveAssetFeed> = externalFeedsRes ?? {
    SOL: buildFallbackFeed('SOL', pythFeeds.SOL),
    BTC: buildFallbackFeed('BTC', pythFeeds.BTC),
    ETH: buildFallbackFeed('ETH', pythFeeds.ETH),
  };
  logFeedsTable(feeds, pythFeeds, cycleStartNowTs, log);

  const summary: CycleSummary = {
    rpcUrl: opts.rpcUrl,
    programId: opts.programId.toBase58(),
    signer: signer.publicKey.toBase58(),
    dryRun: opts.dryRun,
    onChainNowTs: Number(cycleStartNowTs),
    marketsScanned: 0,
    cranksSubmitted: 0,
    pythResolutions: 0,
    positionsScanned: 0,
    partialLiquidations: 0,
    fullLiquidations: 0,
    loserSweeps: 0,
    adlExecutions: 0,
    eventsDecoded: 0,
    estimatedBountyUsdc: 0,
    realizedBountyUsdc: 0,
    adlActiveAfterCycle: false,
    pendingPythSettlements: [],
    transactions: [],
  };

  // Verify program executable on target RPC (read RPC wrapped with rate-limit backoff)
  const configured = isProgramIdConfigured(opts.programId);
  const executable = configured
    ? await withRateLimitBackoff(() => client.isProgramExecutable())
    : false;
  if (!configured || !executable) {
    log(
      `\n[keeper v2] Program ${opts.programId.toBase58()} is not deployed/executable on ${opts.rpcUrl}.`,
    );
    return summary;
  }

  // Ensure keeper has SOL gas when executing live transactions
  let hasGas = true;
  if (!opts.dryRun) {
    const lamports = await withRateLimitBackoff(() =>
      client.connection.getBalance(signer.publicKey, 'confirmed'),
    );
    log(`[keeper v2] Signer SOL balance: ${(lamports / LAMPORTS_PER_SOL).toFixed(4)} SOL`);
    if (lamports < 0.01 * LAMPORTS_PER_SOL) {
      log(`[keeper v2] Requesting SOL airdrop for keeper gas...`);
      try {
        const airdropSig = await client.connection.requestAirdrop(
          signer.publicKey,
          LAMPORTS_PER_SOL,
        );
        await client.connection.confirmTransaction(airdropSig, 'confirmed');
        log(`[keeper v2] Airdrop confirmed: ${formatTxRef(airdropSig, cluster)}`);
      } catch (err) {
        hasGas = false;
        log(
          `[keeper v2] Airdrop unavailable (${(err as Error).message}). Fund ${signer.publicKey.toBase58()} or pass --dry-run.`,
        );
      }
    }
  }

  // Load on-chain ProtocolConfig, all PPMMKT02 markets, and all open PPMPRP02 positions
  let [configRes, markets, perpPositions] = await Promise.all([
    withRateLimitBackoff(() => client.fetchConfig()),
    withRateLimitBackoff(() => client.fetchAllMarkets()),
    withRateLimitBackoff(() => client.fetchAllPerpPositions(true)),
  ]);

  if (!configRes) {
    log('[keeper v2] ProtocolConfig PDA (PPMCFG02) not yet initialized.');
    return summary;
  }

  const cfg0: ProtocolConfigAccount = configRes.account;
  summary.marketsScanned = markets.length;
  summary.positionsScanned = perpPositions.length;
  log(
    `\n[state] Loaded ${markets.length} Market(s) (PPMMKT02), ${perpPositions.length} open Perp(s) (PPMPRP02)` +
      ` | Insurance=${fmtUsd(Number(cfg0.insuranceVaultUsdc) / USDC_UNIT)}` +
      ` | BadDebt=${fmtUsd(Number(cfg0.badDebtE6) / USDC_UNIT)}` +
      ` | ADL=${isAdlActive(cfg0) ? 'ACTIVE' : 'STANDBY'}` +
      ` | Paused=${cfg0.paused ? 'YES' : 'NO'}`,
  );

  const marketByKey = new Map<string, (typeof markets)[number]>();
  for (const m of markets) {
    marketByKey.set(m.pubkey.toBase58(), m);
  }

  // ==========================================================================
  // DUTY 1: Decoupled Oracle / Funding / EWMA Crank (Tag 8)
  // ==========================================================================
  const duty1NowTs = await fetchOnChainUnixTimestamp(client.connection);
  log(
    `\n[duty 1/5] Decoupled Oracle / Funding / EWMA Crank (Tag 8 CrankFundingAndOracle, Clock=${duty1NowTs})...`,
  );
  for (const m of markets) {
    if (m.account.status !== MarketStatus.Active) continue;
    if (duty1NowTs >= m.account.expiryTs) continue; // Expired markets go to Duty 2 (Pyth settlement)

    const asset = assetFromCode(m.account.assetCode);
    const feed = feeds[asset];
    const pythInfo = resolvePythPdaForMarket(m.account, opts.pythOverrides);
    const pythObs = pythInfo?.asset ? pythFeeds[pythInfo.asset] : undefined;
    const crankPlan = planCrankTelemetry(m.account, feed, pythObs, duty1NowTs);

    const strikeUsd = Number(m.account.strikePriceE6) / USDC_UNIT;
    const ammProb = Number(m.account.lastProbE9) / FP_SCALE_NUM;
    const ewmaProb = Number(m.account.ewmaMarkProbE9) / FP_SCALE_NUM;

    log(
      `  • #${m.account.marketId.toString()} ${m.account.symbol.padEnd(14)} | Spot ${fmtUsd(crankPlan.effectiveSpotUsd)} vs K=${fmtUsd(strikeUsd)}` +
        ` | Fair ${fmtPct(crankPlan.fairProb)}${crankPlan.preservedExistingFairProb ? '(preserved)' : ''} vs Spot ${fmtPct(ammProb)} / EWMA ${fmtPct(ewmaProb)}` +
        ` | Edge ${crankPlan.basisEdgeBps >= 0 ? '+' : ''}${crankPlan.basisEdgeBps}bps` +
        `${crankPlan.willUpdatePythOnChain ? ` | Pyth=${pythInfo?.asset ?? 'shard0'}(fresh)` : pythInfo ? ' | Pyth=skip(unchanged/stale)' : ' | Non-Pyth'}`,
    );

    const ix = buildCrankFundingAndOracleIx(
      signer.publicKey,
      m.pubkey,
      {
        oracleSpotE6: crankPlan.oracleSpotE6,
        oracleFairProbE9: crankPlan.oracleFairProbE9,
      },
      {
        programId: opts.programId,
        pythPriceUpdate: crankPlan.pythPriceUpdate,
      },
    );

    if (opts.dryRun || !hasGas) {
      log(`    ↳ [dry-run] CrankFundingAndOracle ready (market=${m.pubkey.toBase58()})`);
    } else {
      try {
        const receipt = await sendAndInspectTx(client.connection, signer, [ix], opts.programId);
        summary.cranksSubmitted += 1;
        summary.eventsDecoded += receipt.events.length;
        summary.transactions.push({
          duty: 'crank',
          marketId: Number(m.account.marketId),
          symbol: m.account.symbol,
          signature: receipt.signature,
          computeUnits: receipt.computeUnits,
          bountyUsdc: 0,
          details: `spot=${crankPlan.effectiveSpotUsd.toFixed(2)}, fairProb=${(crankPlan.fairProb * 100).toFixed(2)}%, pythSync=${crankPlan.willUpdatePythOnChain}`,
        });
        log(
          `    ↳ [cranked] CU=${receipt.computeUnits ?? '?'} | TX: ${formatTxRef(receipt.signature, cluster)}`,
        );
      } catch (err) {
        log(`    ↳ [crank-error] ${(err as Error).message}`);
      }
    }
  }

  // ==========================================================================
  // DUTY 2: Permissionless Trustless Pyth Settlement (Tag 14)
  // ==========================================================================
  const duty2NowTs = await fetchOnChainUnixTimestamp(client.connection);
  log(
    `\n[duty 2/5] Permissionless Trustless Pyth Settlement (Tag 14 ResolveMarketPyth, Clock=${duty2NowTs})...`,
  );
  for (const m of markets) {
    if (m.account.status !== MarketStatus.Active) continue;
    if (duty2NowTs < m.account.expiryTs) continue;
    if (isZeroFeedId(m.account.pythFeedId)) {
      log(
        `  • #${m.account.marketId.toString()} ${m.account.symbol} expired (non-Pyth custom market — awaiting admin ResolveMarket).`,
      );
      continue;
    }

    const pythInfo = resolvePythPdaForMarket(m.account, opts.pythOverrides);
    if (!pythInfo) {
      log(
        `  • #${m.account.marketId.toString()} ${m.account.symbol} expired with unregistered feed_id=${bytesToHex(m.account.pythFeedId)}.`,
      );
      continue;
    }

    const accInfo = await withRateLimitBackoff(() =>
      client.connection.getAccountInfo(pythInfo.pda, 'confirmed'),
    );
    if (!accInfo || !accInfo.owner.equals(PYTH_RECEIVER_PUBKEY)) {
      log(
        `  • #${m.account.marketId.toString()} ${m.account.symbol} skipped: Pyth PDA ${pythInfo.pda.toBase58()} missing or wrong owner.`,
      );
      continue;
    }

    let verifiedPrice: VerifiedPythPrice;
    try {
      verifiedPrice = parseVerifiedPythPrice(
        new Uint8Array(accInfo.data),
        m.account.pythFeedId,
        duty2NowTs,
      );
    } catch (err) {
      log(
        `  • #${m.account.marketId.toString()} ${m.account.symbol} Pyth verification pending: ${(err as Error).message}`,
      );
      continue;
    }

    const eligibility = checkPythSettlementEligibility(
      verifiedPrice,
      m.account.expiryTs,
      duty2NowTs,
    );
    if (!eligibility.ok) {
      let hermesUpdate: HermesVaaUpdate | null = null;
      const hermesMode: 'crossing' | 'latest' | null = eligibility.needsHermesCrossingVaa
        ? 'crossing'
        : eligibility.needsHermesFreshVaa
          ? 'latest'
          : null;
      if (cluster !== 'localnet' && hermesMode !== null) {
        hermesUpdate = await fetchHermesSettlementUpdate(
          bytesToHex(m.account.pythFeedId),
          m.account.expiryTs,
          hermesMode,
        );
      }
      summary.pendingPythSettlements.push({
        marketId: Number(m.account.marketId),
        symbol: m.account.symbol,
        reason: eligibility.reason ?? 'InvalidSettlementWindow',
        windowPhase: eligibility.windowPhase,
        secsUntilTier2: eligibility.secsUntilTier2,
        expiryTs: Number(m.account.expiryTs),
        onChainNowTs: Number(duty2NowTs),
        shard0PublishTime: Number(verifiedPrice.publishTime),
        shard0PrevPublishTime: Number(verifiedPrice.prevPublishTime),
        hermesVaaAvailable: hermesUpdate !== null,
        hermesVaaMode: hermesUpdate?.mode ?? hermesMode,
        hermesAutoPostImplemented: false,
      });
      log(
        formatPendingPythSettlementLog(
          m.account.marketId,
          m.account.symbol,
          eligibility,
          verifiedPrice,
          m.account.expiryTs,
          duty2NowTs,
          hermesUpdate,
        ),
      );
      continue;
    }

    const bountyUsdc = Number(m.account.settlementBountyE6) / USDC_UNIT;
    const expectedOutcome = verifiedPrice.priceE6 >= m.account.strikePriceE6 ? 'YES' : 'NO';
    log(
      `  • #${m.account.marketId.toString()} ${m.account.symbol} READY TO SETTLE (Tier ${eligibility.tier}${eligibility.isUniqueExpiryCrossing ? ' unique-crossing' : ' fresh-live'}): Pyth ${fmtUsd(verifiedPrice.priceUsd)} vs K=${fmtUsd(Number(m.account.strikePriceE6) / USDC_UNIT)} -> ${expectedOutcome} | Bounty=${fmtUsd(bountyUsdc)}`,
    );

    // SDK buildResolveMarketPythIx marks configPda writable for active skew retirement.
    const resolveIx = buildResolveMarketPythIx(
      signer.publicKey,
      m.pubkey,
      pythInfo.pda,
      opts.programId,
    );

    if (opts.dryRun || !hasGas) {
      summary.estimatedBountyUsdc += bountyUsdc;
      log(
        `    ↳ [dry-run] WOULD SETTLE ResolveMarketPyth (market=${m.pubkey.toBase58()}, pyth=${pythInfo.pda.toBase58()}) for ${fmtUsd(bountyUsdc)} bounty`,
      );
    } else {
      try {
        const receipt = await sendAndInspectTx(
          client.connection,
          signer,
          [resolveIx],
          opts.programId,
        );
        summary.pythResolutions += 1;
        summary.eventsDecoded += receipt.events.length;
        const resolveEv = receipt.events.find((e) => e.kind === EVENT_KIND_RESOLVE);
        const earned =
          resolveEv && resolveEv.kind === EVENT_KIND_RESOLVE
            ? Number(resolveEv.bountyE6) / USDC_UNIT
            : bountyUsdc;
        summary.estimatedBountyUsdc += bountyUsdc;
        summary.realizedBountyUsdc += earned;
        summary.transactions.push({
          duty: 'pyth_resolve',
          marketId: Number(m.account.marketId),
          symbol: m.account.symbol,
          signature: receipt.signature,
          computeUnits: receipt.computeUnits,
          bountyUsdc: earned,
          details: `outcome=${expectedOutcome}, pythPrice=${verifiedPrice.priceUsd.toFixed(2)}, tier=${eligibility.tier}`,
        });
        log(
          `    ↳ [PYTH SETTLED] Outcome=${expectedOutcome} | Bounty=${fmtUsd(earned)} | CU=${receipt.computeUnits ?? '?'} | Events=${receipt.events.length} | TX: ${formatTxRef(receipt.signature, cluster)}`,
        );
      } catch (err) {
        log(`    ↳ [pyth-resolve-error] ${(err as Error).message}`);
      }
    }
  }

  // Refresh state after cranks and Pyth resolutions before liquidations/sweeps/ADL
  if (summary.cranksSubmitted > 0 || summary.pythResolutions > 0) {
    const [refCfg, refMarkets, refPerps] = await Promise.all([
      withRateLimitBackoff(() => client.fetchConfig()),
      withRateLimitBackoff(() => client.fetchAllMarkets()),
      withRateLimitBackoff(() => client.fetchAllPerpPositions(true)),
    ]);
    if (refCfg) configRes = refCfg;
    markets = refMarkets;
    perpPositions = refPerps;
    marketByKey.clear();
    for (const m of markets) marketByKey.set(m.pubkey.toBase58(), m);
  }

  // ==========================================================================
  // DUTY 3: Active Closed-Form Partial & Full Liquidations (Tag 9)
  // ==========================================================================
  const duty3NowTs = await fetchOnChainUnixTimestamp(client.connection);
  const cfg = configRes.account;
  const maintBps = cfg.maintenanceMarginBps ?? DEFAULT_MAINTENANCE_MARGIN_BPS;

  log(
    `\n[duty 3/5] Active Closed-Form Partial & Full Liquidation Scan (Tag 9 LiquidatePerp, Clock=${duty3NowTs})...`,
  );
  for (const p of perpPositions) {
    if (!p.account.isOpen || p.account.sizeE6 === 0n) continue;
    const m = marketByKey.get(p.account.market.toBase58());
    if (!m || m.account.status !== MarketStatus.Active || duty3NowTs >= m.account.expiryTs) {
      continue;
    }

    const evalRes = evaluateActiveLiquidationTarget(p.account, m.account, cfg, duty3NowTs);
    const { metrics, plan, estBountyUsdc } = evalRes;
    const sideLabel = p.account.direction === PerpDirection.LongYes ? 'LONG YES' : 'SHORT YES';

    if (!metrics.isLiquidatable) {
      log(
        `  • ${m.account.symbol.padEnd(14)} | ${p.account.owner.toBase58().slice(0, 8)}... | ${sideLabel.padEnd(9)} ${fmtUsd(metrics.sizeUsdc)} @ ${fmtPct(metrics.entryProb)} | EWMA ${fmtPct(metrics.markProb)} | Margin ${(metrics.marginRatioBps / 100).toFixed(2)}% -> HEALTHY`,
      );
      continue;
    }

    const planLabel =
      plan && plan.kind === 'Partial'
        ? `PARTIAL (close ${fmtUsd(Number(plan.closeSizeE6) / USDC_UNIT)}, rem ${fmtUsd(Number(plan.remainingSizeE6) / USDC_UNIT)}, estBounty ${fmtUsd(Number(plan.bountyE6) / USDC_UNIT)})`
        : plan && plan.kind === 'Full'
          ? `FULL (close ${fmtUsd(Number(plan.closeSizeE6) / USDC_UNIT)}, estBounty ${fmtUsd(Number(plan.bountyE6) / USDC_UNIT)}, badDebt ${fmtUsd(Number(plan.badDebtE6) / USDC_UNIT)})`
          : `FULL (funding shortfall, estBounty ${fmtUsd(metrics.estimatedKeeperBountyUsdc)})`;

    log(
      `  • ⚠ ${m.account.symbol.padEnd(12)} | ${p.account.owner.toBase58().slice(0, 8)}... | ${sideLabel.padEnd(9)} ${fmtUsd(metrics.sizeUsdc)} | Margin ${(metrics.marginRatioBps / 100).toFixed(2)}% < ${(maintBps / 100).toFixed(2)}% -> ${planLabel}`,
    );

    const liqIx = buildLiquidatePerpIx(signer.publicKey, m.pubkey, p.pubkey, opts.programId);

    if (opts.dryRun || !hasGas) {
      summary.estimatedBountyUsdc += estBountyUsdc;
      log(`    ↳ [dry-run] WOULD LIQUIDATE perp=${p.pubkey.toBase58()}`);
    } else {
      try {
        const receipt = await sendAndInspectTx(
          client.connection,
          signer,
          [liqIx],
          opts.programId,
        );
        summary.eventsDecoded += receipt.events.length;
        const perpEv = receipt.events.find((e) => e.kind === EVENT_KIND_PERP);
        const isPartial =
          perpEv && perpEv.kind === EVENT_KIND_PERP
            ? perpEv.action === PerpEventAction.PartialLiq
            : plan?.kind === 'Partial';
        const earned =
          perpEv && perpEv.kind === EVENT_KIND_PERP
            ? Number(perpEv.pnlOrBountyE6) / USDC_UNIT
            : estBountyUsdc;

        if (isPartial) summary.partialLiquidations += 1;
        else summary.fullLiquidations += 1;
        summary.estimatedBountyUsdc += estBountyUsdc;
        summary.realizedBountyUsdc += earned;
        summary.transactions.push({
          duty: isPartial ? 'partial_liq' : 'full_liq',
          marketId: Number(m.account.marketId),
          symbol: m.account.symbol,
          signature: receipt.signature,
          computeUnits: receipt.computeUnits,
          bountyUsdc: earned,
          details: `${isPartial ? 'PartialLiq' : 'FullLiq'} target=${p.account.owner.toBase58().slice(0, 8)}`,
        });
        log(
          `    ↳ [${isPartial ? 'PARTIAL LIQUIDATED' : 'FULL LIQUIDATED'}] Bounty=${fmtUsd(earned)} | CU=${receipt.computeUnits ?? '?'} | TX: ${formatTxRef(receipt.signature, cluster)}`,
        );
      } catch (err) {
        log(`    ↳ [liquidate-error] ${(err as Error).message}`);
      }
    }
  }

  // ==========================================================================
  // DUTY 4: Post-Resolution Loser Sweep (Tag 9 on resolved markets)
  // ==========================================================================
  const duty4NowTs = await fetchOnChainUnixTimestamp(client.connection);
  log(
    `\n[duty 4/5] Post-Resolution Loser Sweep (Tag 9 LiquidatePerp on resolved markets, Clock=${duty4NowTs})...`,
  );
  for (const m of markets) {
    if (m.account.status === MarketStatus.Active) continue;
    if (m.account.unresolvedLosingOiE6 === 0n) continue;

    const resolvedYes = m.account.status === MarketStatus.ResolvedYes;
    const losingDir = resolvedYes ? PerpDirection.ShortYes : PerpDirection.LongYes;
    log(
      `  • #${m.account.marketId.toString()} ${m.account.symbol} resolved ${resolvedYes ? 'YES' : 'NO'} | unresolvedLosingOi=${fmtUsd(Number(m.account.unresolvedLosingOiE6) / USDC_UNIT)}`,
    );

    const losers = perpPositions.filter(
      (p) =>
        p.account.isOpen &&
        p.account.sizeE6 > 0n &&
        p.account.market.equals(m.pubkey) &&
        p.account.direction === losingDir,
    );

    for (const loser of losers) {
      const sweepIx = buildLiquidatePerpIx(signer.publicKey, m.pubkey, loser.pubkey, opts.programId);
      const sizeUsd = Number(loser.account.sizeE6) / USDC_UNIT;
      if (opts.dryRun || !hasGas) {
        log(
          `    ↳ [dry-run] WOULD SWEEP losing perp=${loser.pubkey.toBase58()} (owner=${loser.account.owner.toBase58().slice(0, 8)}, size=${fmtUsd(sizeUsd)})`,
        );
      } else {
        try {
          const receipt = await sendAndInspectTx(
            client.connection,
            signer,
            [sweepIx],
            opts.programId,
          );
          summary.loserSweeps += 1;
          summary.eventsDecoded += receipt.events.length;
          const perpEv = receipt.events.find((e) => e.kind === EVENT_KIND_PERP);
          const earned =
            perpEv && perpEv.kind === EVENT_KIND_PERP
              ? Number(perpEv.pnlOrBountyE6) / USDC_UNIT
              : 0;
          summary.realizedBountyUsdc += earned;
          summary.estimatedBountyUsdc += earned;
          summary.transactions.push({
            duty: 'loser_sweep',
            marketId: Number(m.account.marketId),
            symbol: m.account.symbol,
            signature: receipt.signature,
            computeUnits: receipt.computeUnits,
            bountyUsdc: earned,
            details: `sweptLoser=${loser.account.owner.toBase58().slice(0, 8)}, size=${sizeUsd.toFixed(2)}`,
          });
          log(
            `    ↳ [LOSER SWEPT] Size=${fmtUsd(sizeUsd)} | Bounty=${fmtUsd(earned)} | CU=${receipt.computeUnits ?? '?'} | TX: ${formatTxRef(receipt.signature, cluster)}`,
          );
        } catch (err) {
          log(`    ↳ [sweep-error] ${(err as Error).message}`);
        }
      }
    }
  }

  // ==========================================================================
  // DUTY 5: Multi-Round Permissionless ADL Deleveraging (Tag 15)
  // ==========================================================================
  log('\n[duty 5/5] Multi-Round Permissionless Auto-Deleveraging Engine (Tag 15 AdlDeleveragePerp)...');
  const failedCandidates = new Set<string>();

  for (let round = 0; round < MAX_ADL_ROUNDS; round++) {
    const [roundCfgRes, roundMarkets, roundPerps, adlNowTs] = await Promise.all([
      withRateLimitBackoff(() => client.fetchConfig()),
      withRateLimitBackoff(() => client.fetchAllMarkets()),
      withRateLimitBackoff(() => client.fetchAllPerpPositions(true)),
      fetchOnChainUnixTimestamp(client.connection),
    ]);
    const adlCfg = roundCfgRes?.account ?? cfg;
    summary.adlActiveAfterCycle = isAdlActive(adlCfg);

    if (!isAdlActive(adlCfg)) {
      if (round === 0) {
        log(
          `  • ADL STANDBY (badDebt=${fmtUsd(Number(adlCfg.badDebtE6) / USDC_UNIT)}, insurance=${fmtUsd(Number(adlCfg.insuranceVaultUsdc) / USDC_UNIT)} >= threshold=${fmtUsd(Number(adlCfg.adlThresholdUsdc) / USDC_UNIT)}).`,
        );
      } else {
        log(
          `  • ADL CLEARED after ${round} round(s) (badDebt=${fmtUsd(Number(adlCfg.badDebtE6) / USDC_UNIT)}, insurance=${fmtUsd(Number(adlCfg.insuranceVaultUsdc) / USDC_UNIT)}).`,
        );
      }
      break;
    }

    if (round === 0) {
      log(
        `  • ⚠ ADL MODE ACTIVE! badDebt=${fmtUsd(Number(adlCfg.badDebtE6) / USDC_UNIT)}, insurance=${fmtUsd(Number(adlCfg.insuranceVaultUsdc) / USDC_UNIT)}, threshold=${fmtUsd(Number(adlCfg.adlThresholdUsdc) / USDC_UNIT)}`,
      );
    }

    const candidates = rankAdlCandidates(
      roundMarkets,
      roundPerps,
      adlCfg,
      adlNowTs,
      failedCandidates,
    );
    if (candidates.length === 0) {
      log(
        `  • [round ${round + 1}] No further eligible ADL candidates (excluded=${failedCandidates.size}).`,
      );
      break;
    }

    if (opts.dryRun || !hasGas) {
      for (const cand of candidates) {
        const netPnlUsd = Number(cand.netPnlE6) / USDC_UNIT;
        log(
          `  • [dry-run] ADL Target: ${cand.market.account.symbol} | ${cand.pos.account.owner.toBase58().slice(0, 8)}... | NetProfit=${fmtUsd(netPnlUsd)} (ROI ${(cand.profitRatio * 100).toFixed(1)}%) | perp=${cand.pos.pubkey.toBase58()}`,
        );
      }
      break;
    }

    const top = candidates[0];
    const netPnlUsd = Number(top.netPnlE6) / USDC_UNIT;
    const fundingPnlUsd = Number(top.fundingPnlE6) / USDC_UNIT;
    log(
      `  • [round ${round + 1}] ADL Target: ${top.market.account.symbol} | ${top.pos.account.owner.toBase58().slice(0, 8)}... | NetProfit=${fmtUsd(netPnlUsd)} (funding=${fmtUsd(fundingPnlUsd)}, ROI ${(top.profitRatio * 100).toFixed(1)}%)`,
    );

    const adlIx = buildAdlDeleveragePerpIx(
      signer.publicKey,
      top.market.pubkey,
      top.pos.account.owner,
      opts.programId,
    );

    try {
      const receipt = await sendAndInspectTx(
        client.connection,
        signer,
        [adlIx],
        opts.programId,
      );
      summary.adlExecutions += 1;
      summary.eventsDecoded += receipt.events.length;
      summary.transactions.push({
        duty: 'adl',
        marketId: Number(top.market.account.marketId),
        symbol: top.market.account.symbol,
        signature: receipt.signature,
        computeUnits: receipt.computeUnits,
        bountyUsdc: 0,
        details: `round=${round + 1}, adlTarget=${top.pos.account.owner.toBase58().slice(0, 8)}, netProfit=${netPnlUsd.toFixed(2)}`,
      });
      log(
        `    ↳ [ADL DELEVERAGED] CU=${receipt.computeUnits ?? '?'} | TX: ${formatTxRef(receipt.signature, cluster)}`,
      );
    } catch (err) {
      failedCandidates.add(top.pos.pubkey.toBase58());
      log(
        `    ↳ [adl-error] ${(err as Error).message} (excluded ${top.pos.pubkey.toBase58()} from subsequent rounds)`,
      );
    }
  }

  const finalCfg = await withRateLimitBackoff(() => client.fetchConfig());
  if (finalCfg) {
    summary.adlActiveAfterCycle = isAdlActive(finalCfg.account);
  }
  const finalClock = await fetchOnChainUnixTimestamp(client.connection);
  summary.onChainNowTs = Number(finalClock);

  log(
    `\n[keeper v2] Cycle complete: markets=${summary.marketsScanned}, cranks=${summary.cranksSubmitted}, pythResolutions=${summary.pythResolutions}, partialLiqs=${summary.partialLiquidations}, fullLiqs=${summary.fullLiquidations}, loserSweeps=${summary.loserSweeps}, adl=${summary.adlExecutions}, eventsDecoded=${summary.eventsDecoded}, realizedBounty=${fmtUsd(summary.realizedBountyUsdc)}`,
  );

  if (opts.jsonOutput) {
    console.log(JSON.stringify(summary, null, 2));
  }
  return summary;
}

export async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const log = opts.jsonOutput ? console.error : console.log;
  const connection = new Connection(opts.rpcUrl, 'confirmed');
  const client = new PulseClient({ connection, programId: opts.programId });
  const signer = loadKeeperSigner(opts.keypairPath, opts.dryRun, log);

  if (opts.mode === 'once') {
    await runKeeperCycle(client, signer, opts);
    return;
  }

  let running = true;
  const stop = () => {
    log('\n[keeper v2] Received shutdown signal. Exiting cleanly...');
    running = false;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  log(`[keeper v2] Starting daemon loop every ${opts.intervalMs}ms (Ctrl+C to stop)`);
  while (running) {
    try {
      await runKeeperCycle(client, signer, opts);
    } catch (err) {
      console.error(`[keeper v2] Cycle error: ${(err as Error).message}`);
    }
    if (!running) break;
    await new Promise((resolve) => setTimeout(resolve, opts.intervalMs));
  }
}

export function isMainModule(
  metaUrl: string = import.meta.url,
  argvEntry: string | undefined = process.argv[1],
): boolean {
  if (!argvEntry) return false;
  try {
    const selfPath = path.resolve(fileURLToPath(metaUrl));
    const entryPath = path.resolve(argvEntry);
    if (selfPath === entryPath) return true;
    return realpathSync(selfPath) === realpathSync(entryPath);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    console.error('[keeper v2] Fatal error:', err);
    process.exit(1);
  });
}
