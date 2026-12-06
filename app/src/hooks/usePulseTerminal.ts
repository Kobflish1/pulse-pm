import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  Transaction,
  type TransactionInstruction,
} from '@solana/web3.js';
import {
  ACCOUNT_SIZES,
  ACCOUNT_TAGS,
  AssetCode,
  DEFAULT_ADL_THRESHOLD_USDC,
  DEFAULT_EWMA_HALF_LIFE_SECS,
  DEFAULT_LIQUIDATION_BOUNTY_BPS,
  DEFAULT_LIQ_INS_PENALTY_BPS,
  DEFAULT_MAINTENANCE_MARGIN_BPS,
  DEFAULT_MAX_MARK_VEL_E9_PER_SEC,
  DEFAULT_MAX_SKEW_INS_BPS,
  DEFAULT_PERP_FEE_BPS,
  DEFAULT_SWAP_FEE_BPS,
  DEFAULT_TARGET_PARTIAL_MARGIN_BPS,
  FP_SCALE,
  FP_SCALE_NUM,
  INITIAL_INSURANCE_RESERVE_E6,
  MAX_FAUCET_PER_CALL_E6,
  MAX_PROB_E9_BIGINT,
  MIN_ACTIVE_L_E6,
  MIN_PERP_COLLATERAL_E6,
  MIN_PROB_E9_BIGINT,
  ONE_Q40,
  PYTH_RECEIVER_PUBKEY,
  PRICE_UPDATE_V2_MIN_LEN,
  SETTLEMENT_TIER1_WINDOW_SECS,
  type DecodedPriceUpdateV2,
  type LiveAssetFeed,
  type MarketAccount,
  MarketStatus,
  PerpDirection,
  type PerpPositionAccount,
  type ProtocolConfigAccount,
  PulseClient,
  type SpotPositionAccount,
  type SupportedAsset,
  type TradeTapePoint,
  USDC_UNIT,
  type UserAccountData,
  assetFromCode,
  buildAdlDeleveragePerpIx,
  buildAddLiquidityIx,
  buildAtomicOnboardingInstructions,
  buildClaimSettledIx,
  buildClosePerpIx,
  buildCompleteSetArbInstructions,
  buildCrankFundingAndOracleIx,
  buildHarvestShelteredUsdcIx,
  buildInitAndFaucetIx,
  buildLiquidatePerpIx,
  buildMintMergeCompleteSetIx,
  buildRemoveLiquidityIx,
  buildResolveMarketPythIx,
  clampProb,
  classifyPerpSkewTransition,
  computeBlackScholesDigital,
  computeDislocationSignal,
  computeDualFillProb,
  computeDynamicSwapFeeBps,
  computeEwmaMarkProb,
  computePendingShelteredUsdc,
  computePerpMetrics,
  decodeMarket,
  decodePerpPosition,
  decodePriceUpdateV2,
  decodeProtocolConfig,
  decodeSpotPosition,
  decodeUserAccount,
  deriveConfigPda,
  deriveMarketPda,
  derivePerpPda,
  deriveSpotPda,
  deriveUserPda,
  eventToTapePoint,
  fetchAllLiveFeeds,
  findPythFeedById,
  getProgramId,
  getPythFeedIdBytes,
  getPythPdaForAsset,
  isAdlActive,
  isProgramIdConfigured,
  isZeroFeedId,
  parseVerifiedPythPrice,
  planActiveLiquidation,
  quoteSwap,
  reservesFromProbL,
  validatePerpOpenRiskCaps,
  validatePythSettlementWindow,
} from '@pulsepm/sdk';

function ceilDivBigInt(num: bigint, den: bigint): bigint {
  if (den <= 0n || num <= 0n) return 0n;
  return (num - 1n) / den + 1n;
}

function clampProbE9BigInt(probE9: bigint): bigint {
  if (probE9 < MIN_PROB_E9_BIGINT) return MIN_PROB_E9_BIGINT;
  if (probE9 > MAX_PROB_E9_BIGINT) return MAX_PROB_E9_BIGINT;
  return probE9;
}

/**
 * Exact mirror of `actions/src/handler.ts::capAtomicFaucetPerpCollateralE6` (P2-RES-04).
 * Caps perp collateral so `collateralE6 + ceil(sizeE6 * perpFeeBps / 10_000) <= maxBudgetE6`
 * (e.g. 5x max $10,000 atomic faucet -> 9,950,248,756 + 49,751,244 == 10,000,000,000),
 * preventing `Custom(6016)` (`InsufficientBalance`) reverts for first-time LIVE_DEVNET wallets.
 */
function capAtomicFaucetPerpCollateralE6(
  requestedCollateralE6: bigint,
  leverageBps: number,
  perpFeeBps: number = DEFAULT_PERP_FEE_BPS,
  maxBudgetE6: bigint = MAX_FAUCET_PER_CALL_E6,
): {
  collateralE6: bigint;
  addSizeE6: bigint;
  feeE6: bigint;
  totalDebitE6: bigint;
  wasCapped: boolean;
} {
  const lev = BigInt(leverageBps);
  const feeBps = BigInt(perpFeeBps);
  const computeDebit = (coll: bigint) => {
    const addSizeE6 = (coll * lev) / 10_000n;
    const feeE6 =
      addSizeE6 === 0n || feeBps === 0n ? 0n : (addSizeE6 * feeBps + 9_999n) / 10_000n;
    return { addSizeE6, feeE6, totalDebitE6: coll + feeE6 };
  };

  const initial = computeDebit(requestedCollateralE6);
  if (initial.totalDebitE6 <= maxBudgetE6) {
    return {
      collateralE6: requestedCollateralE6,
      ...initial,
      wasCapped: false,
    };
  }

  const denom = 100_000_000n + lev * feeBps;
  let capped = (maxBudgetE6 * 100_000_000n) / denom;
  let debit = computeDebit(capped);
  while (capped > 0n && debit.totalDebitE6 > maxBudgetE6) {
    capped -= 1n;
    debit = computeDebit(capped);
  }
  return {
    collateralE6: capped,
    ...debit,
    wasCapped: true,
  };
}
import type {
  ActiveWalletKind,
  DemoProgressState,
  OrderPrefillIntent,
  ProtocolSolvencySummary,
  RadarPerpEntry,
  TerminalDataMode,
  TerminalMarket,
  TxLogEntry,
  UserMarketHoldings,
} from '../types';
import verifiedHistory from '../data/verified_devnet_history.json';
import { useBurnerWallet } from './useBurnerWallet';

const SEEDED_VERIFIED_RECEIPTS: TxLogEntry[] = (
  verifiedHistory.receipts as Array<{
    id: string;
    timestampMs: number;
    label: string;
    detail: string;
    status: 'confirmed' | 'simulated' | 'error';
    signature?: string;
  }>
).map((r) => ({
  id: r.id,
  timestampMs: r.timestampMs,
  label: r.label,
  detail: r.detail,
  status: r.status,
  signature: r.signature,
}));

const SEEDED_VERIFIED_EVENTS: TradeTapePoint[] = verifiedHistory.events as TradeTapePoint[];

function roundNiceStrike(spot: number, multiplier: number): number {
  const raw = spot * multiplier;
  if (raw >= 10_000) return Math.round(raw / 1_000) * 1_000;
  if (raw >= 1_000) return Math.round(raw / 50) * 50;
  if (raw >= 50) return Math.round(raw / 5) * 5;
  return Math.round(raw);
}

/**
 * Parses universal terminal deep-link params:
 * `?action=perp&market=0&dir=long&lev=5&usd=200`
 * `?action=spot&market=1&outcome=no&usd=250`
 */
function parseUrlDeepLink(): { marketId?: string; prefill?: OrderPrefillIntent } {
  if (typeof window === 'undefined') return {};
  try {
    const sp = new URLSearchParams(window.location.search);
    const action = (sp.get('action') ?? sp.get('mode') ?? '').trim().toLowerCase();
    const marketRaw = sp.get('market');
    const marketId = marketRaw && /^\d+$/.test(marketRaw) ? marketRaw : undefined;

    if (action !== 'perp' && action !== 'spot' && action !== 'lp' && action !== 'mintmerge') {
      return marketId ? { marketId } : {};
    }

    const dirRaw = (sp.get('dir') ?? 'long').trim().toLowerCase();
    const perpDir: 0 | 1 = dirRaw === 'short' ? PerpDirection.ShortYes : PerpDirection.LongYes;
    const outcomeRaw = (sp.get('outcome') ?? (dirRaw === 'short' ? 'no' : 'yes')).trim().toLowerCase();
    const outcome: 0 | 1 = outcomeRaw === 'no' ? 1 : 0;

    const levParsed = Number(sp.get('lev') ?? '5');
    const leverageX = Number.isFinite(levParsed) ? Math.min(5, Math.max(1, levParsed)) : 5;

    const usdParsed = Number(sp.get('usd') ?? (action === 'perp' ? '200' : '250'));
    const amountUsd = Number.isFinite(usdParsed) && usdParsed > 0 ? Math.min(10_000, usdParsed) : undefined;

    return {
      marketId,
      prefill: {
        nonce: Date.now(),
        tab: action,
        marketId,
        isBuy: true,
        outcome,
        perpDir,
        leverageX,
        amountUsd,
        sourceLabel: 'Blink / Deep-Link',
      },
    };
  } catch {
    return {};
  }
}

/**
 * Generates deterministic, live-spot-anchored v2 preview markets (including Market #3 Pyth Proof)
 * when the Devnet program is not yet deployed/seeded. Clearly labeled SIMULATION_PREVIEW in UI.
 */
function buildPreviewMarkets(
  feeds: Partial<Record<SupportedAsset, LiveAssetFeed>>,
  pythPrices: Partial<Record<SupportedAsset, DecodedPriceUpdateV2 | null>>,
  programId: PublicKey,
): Array<{ pubkey: PublicKey; account: MarketAccount }> {
  const nowSec = Math.floor(Date.now() / 1_000);
  const openTs = nowSec - 4 * 86_400; // opened 4 days ago (already decaying L(t)!)
  const authority = Keypair.fromSeed(new Uint8Array(32).fill(7)).publicKey;

  const specs: Array<{
    id: number;
    asset: SupportedAsset;
    code: 0 | 1 | 2;
    fallbackSpot: number;
    strikeMult: number;
    daysLeft: number;
    l0Usd: number;
    ammSkewOffset: number;
    ewmaLagOffset: number;
    longOiUsd: number;
    shortOiUsd: number;
    volumeUsd: number;
    isExpiredProof?: boolean;
  }> = [
    {
      id: 0,
      asset: 'SOL',
      code: AssetCode.SOL,
      fallbackSpot: 148.5,
      strikeMult: 1.03,
      daysLeft: 10,
      l0Usd: 250_000,
      ammSkewOffset: -0.026, // AMM underpricing YES -> BUY YES edge
      ewmaLagOffset: 0.008, // Spot dipped below EWMA -> demonstrates flash-shield separation
      longOiUsd: 42_200,
      shortOiUsd: 26_600,
      volumeUsd: 892_400,
    },
    {
      id: 1,
      asset: 'BTC',
      code: AssetCode.BTC,
      fallbackSpot: 98_400,
      strikeMult: 1.04,
      daysLeft: 14,
      l0Usd: 400_000,
      ammSkewOffset: 0.023, // AMM overpricing YES -> BUY NO edge
      ewmaLagOffset: -0.007,
      longOiUsd: 48_000,
      shortOiUsd: 61_500,
      volumeUsd: 1_512_800,
    },
    {
      id: 2,
      asset: 'ETH',
      code: AssetCode.ETH,
      fallbackSpot: 3_420,
      strikeMult: 1.05,
      daysLeft: 12,
      l0Usd: 200_000,
      ammSkewOffset: -0.021, // BUY YES edge
      ewmaLagOffset: 0.006,
      longOiUsd: 24_800,
      shortOiUsd: 19_200,
      volumeUsd: 564_900,
    },
    {
      id: 3,
      asset: 'SOL',
      code: AssetCode.SOL,
      fallbackSpot: 148.5,
      strikeMult: 0.96, // Spot > Strike => resolves YES via Pyth!
      daysLeft: 0,
      l0Usd: 120_000,
      ammSkewOffset: 0.0,
      ewmaLagOffset: 0.0,
      longOiUsd: 12_500,
      shortOiUsd: 10_000,
      volumeUsd: 318_200,
      isExpiredProof: true,
    },
  ];

  return specs.map((s) => {
    const feed = feeds[s.asset];
    const pyth = pythPrices[s.asset];
    const spot = feed?.spotPrice ?? (pyth && pyth.priceUsd > 0 ? pyth.priceUsd : s.fallbackSpot);
    const vol = feed?.realizedVol ?? 0.74;
    const fundingApr = feed?.fundingApr ?? 0.095;
    const strike = roundNiceStrike(spot, s.strikeMult);
    const expiryTs = s.isExpiredProof ? nowSec - 180 : nowSec + s.daysLeft * 86_400;
    const marketOpenTs = s.isExpiredProof ? nowSec - 86_400 : openTs;
    const tauYears = Math.max(60, expiryTs - nowSec) / (365 * 86_400);

    const bs = computeBlackScholesDigital({
      spot,
      strike,
      tauYears,
      volatility: vol,
      driftRate: fundingApr,
    });
    const ammProb = s.isExpiredProof
      ? clampProb(spot >= strike ? 0.945 : 0.065)
      : clampProb(bs.fairProb + s.ammSkewOffset);
    const ewmaProb = s.isExpiredProof ? ammProb : clampProb(ammProb + s.ewmaLagOffset);

    const totalDur = Math.max(3_600, expiryTs - marketOpenTs);
    const remTau = Math.max(3_600, expiryTs - nowSec);
    const decayRatio = Math.sqrt(Math.min(1, remTau / totalDur));
    const lActive = s.l0Usd * decayRatio;
    const res = reservesFromProbL(ammProb, lActive);
    const initialRes = reservesFromProbL(ammProb, s.l0Usd);
    const shelteredUsd = Math.max(
      1_200,
      Math.min(initialRes.xYes - res.xYes, initialRes.yNo - res.yNo) + s.volumeUsd * 0.0016,
    );

    const expiryDate = new Date(expiryTs * 1_000);
    const mon = expiryDate.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }).toUpperCase();
    const day = String(expiryDate.getUTCDate()).padStart(2, '0');
    const year = expiryDate.getUTCFullYear();
    const strikeTag = strike >= 10_000 ? `${Math.round(strike / 1000)}K` : `${Math.round(strike)}`;
    const symbol = s.isExpiredProof
      ? `${s.asset}-PYTH-PROOF`
      : `${s.asset}-${strikeTag}-${mon}${day}`;
    const question = s.isExpiredProof
      ? `Pyth PriceUpdateV2 Settlement Proof: ${s.asset} ≥ $${strike.toLocaleString('en-US')} at expiry?`
      : `Will ${s.asset} trade ≥ $${strike.toLocaleString('en-US')} on ${mon} ${day}, ${year} UTC?`;
    const [marketPda, bump] = deriveMarketPda(s.id, programId);

    const totalLpShares = BigInt(Math.round(s.l0Usd * 0.4 * USDC_UNIT));
    const shelteredE6 = BigInt(Math.round(shelteredUsd * USDC_UNIT));
    const accShelteredPerLpQ40 = totalLpShares > 0n ? (shelteredE6 << 40n) / totalLpShares : 0n;

    const account: MarketAccount = {
      tag: ACCOUNT_TAGS.MARKET,
      marketId: BigInt(s.id),
      authority,
      symbol,
      question,
      assetCode: s.code,
      strikePriceE6: BigInt(Math.round(strike * USDC_UNIT)),
      openTs: BigInt(marketOpenTs),
      expiryTs: BigInt(expiryTs),
      minTauSecs: 3_600n,
      l0E6: BigInt(Math.round(s.l0Usd * USDC_UNIT)),
      lActiveE6: BigInt(Math.round(lActive * USDC_UNIT)),
      xYesE6: BigInt(Math.round(res.xYes * USDC_UNIT)),
      yNoE6: BigInt(Math.round(res.yNo * USDC_UNIT)),
      shelteredUsdcE6: shelteredE6,
      shelteredYesE6: BigInt(
        Math.round(Math.max(0, initialRes.xYes - res.xYes - shelteredUsd * 0.5) * USDC_UNIT),
      ),
      shelteredNoE6: BigInt(
        Math.round(Math.max(0, initialRes.yNo - res.yNo - shelteredUsd * 0.5) * USDC_UNIT),
      ),
      totalLpShares,
      vaultUsdcE6: BigInt(Math.round((res.poolValue + shelteredUsd) * USDC_UNIT)),
      cumulativeVolumeE6: BigInt(Math.round(s.volumeUsd * USDC_UNIT)),
      cumulativeFeesE6: BigInt(Math.round(s.volumeUsd * 0.002 * USDC_UNIT)),
      lastProbE9: BigInt(Math.round(ammProb * FP_SCALE_NUM)),
      longOiE6: BigInt(Math.round(s.longOiUsd * USDC_UNIT)),
      shortOiE6: BigInt(Math.round(s.shortOiUsd * USDC_UNIT)),
      cumFundingE9: 1_240_000n,
      lastFundingTs: BigInt(Math.min(nowSec - 120, expiryTs)),
      oracleSpotE6: BigInt(Math.round(spot * USDC_UNIT)),
      oracleFairProbE9: BigInt(Math.round(bs.fairProb * FP_SCALE_NUM)),
      oracleUpdatedTs: BigInt(nowSec - 18),
      pythFeedId: getPythFeedIdBytes(s.asset),
      ewmaMarkProbE9: BigInt(Math.round(ewmaProb * FP_SCALE_NUM)),
      lastMarkTs: BigInt(Math.min(nowSec - 25, expiryTs)),
      ewmaHalfLifeSecs: DEFAULT_EWMA_HALF_LIFE_SECS,
      maxMarkVelE9PerSec: DEFAULT_MAX_MARK_VEL_E9_PER_SEC,
      accShelteredPerLpQ40,
      totalSwaps: s.isExpiredProof ? 34 : 118 + s.id * 29,
      totalPerpTrades: s.isExpiredProof ? 14 : 47 + s.id * 15,
      lastTradeTs: BigInt(Math.min(nowSec - 22, expiryTs)),
      settledPythConfE6: 0n,
      settledPythSlot: 0n,
      unresolvedLosingOiE6: 0n,
      settlementBountyE6: s.isExpiredProof ? 5_000_000n : 2_500_000n,
      status: MarketStatus.Active,
      bump,
    };

    return { pubkey: marketPda, account };
  });
}

function buildInitialPreviewTape(
  markets: Array<{ pubkey: PublicKey; account: MarketAccount }>,
): Record<string, TradeTapePoint[]> {
  const nowSec = Math.floor(Date.now() / 1_000);
  const out: Record<string, TradeTapePoint[]> = {};

  for (const m of markets) {
    const id = Number(m.account.marketId);
    const endSpot = Number(m.account.lastProbE9) / FP_SCALE_NUM;
    const endEwma = Number(m.account.ewmaMarkProbE9) / FP_SCALE_NUM;
    const baseSlot = 348_920_100 + id * 1_400;

    // 12 realistic chronological structured tape points illustrating AMM spot impulse vs smooth EWMA
    const offsets: Array<{
      minsAgo: number;
      spotDelta: number;
      ewmaDelta: number;
      kind: 'swap' | 'perp';
      sideLabel: string;
      notionalUsd: number;
      feeOrPnlUsd: number;
    }> = [
      { minsAgo: 58, spotDelta: -0.018, ewmaDelta: -0.014, kind: 'swap', sideLabel: 'BUY YES', notionalUsd: 1_250, feeOrPnlUsd: -2.5 },
      { minsAgo: 51, spotDelta: -0.011, ewmaDelta: -0.011, kind: 'perp', sideLabel: 'OPEN LONG', notionalUsd: 3_500, feeOrPnlUsd: -3.5 },
      { minsAgo: 44, spotDelta: 0.004, ewmaDelta: -0.005, kind: 'swap', sideLabel: 'BUY YES', notionalUsd: 2_100, feeOrPnlUsd: -4.6 },
      { minsAgo: 37, spotDelta: 0.022, ewmaDelta: 0.003, kind: 'swap', sideLabel: 'BUY YES', notionalUsd: 4_800, feeOrPnlUsd: -14.4 },
      { minsAgo: 33, spotDelta: -0.004, ewmaDelta: 0.004, kind: 'perp', sideLabel: 'OPEN SHORT', notionalUsd: 2_400, feeOrPnlUsd: -1.2 },
      { minsAgo: 28, spotDelta: -0.019, ewmaDelta: -0.002, kind: 'swap', sideLabel: 'SELL YES', notionalUsd: 3_200, feeOrPnlUsd: -8.3 },
      { minsAgo: 23, spotDelta: -0.027, ewmaDelta: -0.008, kind: 'perp', sideLabel: 'PARTIAL LIQ', notionalUsd: 1_650, feeOrPnlUsd: 33.0 },
      { minsAgo: 18, spotDelta: -0.014, ewmaDelta: -0.009, kind: 'swap', sideLabel: 'BUY NO', notionalUsd: 1_850, feeOrPnlUsd: -3.9 },
      { minsAgo: 13, spotDelta: 0.009, ewmaDelta: -0.003, kind: 'swap', sideLabel: 'BUY YES', notionalUsd: 2_700, feeOrPnlUsd: -6.2 },
      { minsAgo: 9, spotDelta: 0.016, ewmaDelta: 0.004, kind: 'perp', sideLabel: 'OPEN LONG', notionalUsd: 4_000, feeOrPnlUsd: -4.0 },
      { minsAgo: 5, spotDelta: 0.005, ewmaDelta: 0.003, kind: 'swap', sideLabel: 'SELL NO', notionalUsd: 1_400, feeOrPnlUsd: -2.8 },
      { minsAgo: 1, spotDelta: 0.0, ewmaDelta: 0.0, kind: 'swap', sideLabel: 'BUY NO', notionalUsd: 950, feeOrPnlUsd: -1.9 },
    ];

    const traders = [
      '7ouQNZxVsktdw43UoPdaoafnMAkeEyxuBcHhcHGKCHgv',
      '5kR9vPq3L8n2T6wYzX1bC4dF7gH9jK2mN5pQ8rS1tU3v',
      '9xM4aBc7D2eF5gH8jK1lM4nP7qR0sT3uV6wX9yZ2aB5c',
    ];

    out[m.pubkey.toBase58()] = offsets.map((o, idx) => ({
      signature: '',
      slot: baseSlot + idx * 142,
      ts: nowSec - o.minsAgo * 60,
      marketId: id,
      kind: o.kind,
      sideLabel: o.sideLabel,
      notionalUsd: o.notionalUsd,
      spotProb: clampProb(endSpot + o.spotDelta),
      ewmaProb: clampProb(endEwma + o.ewmaDelta),
      feeOrPnlUsd: o.feeOrPnlUsd,
      trader: traders[idx % traders.length],
    }));
  }

  return out;
}

function buildPreviewRadarPerps(
  markets: Array<{ pubkey: PublicKey; account: MarketAccount }>,
  programId: PublicKey,
): Array<{ pubkey: PublicKey; account: PerpPositionAccount }> {
  if (markets.length === 0) return [];
  const nowSec = Math.floor(Date.now() / 1_000);
  const traders = [11, 22, 33, 44].map((s) => Keypair.fromSeed(new Uint8Array(32).fill(s)).publicKey);

  const m0 = markets[0];
  const m1 = markets[1] ?? markets[0];
  const m2 = markets[2] ?? markets[0];
  const p0 = Number(m0.account.ewmaMarkProbE9) / FP_SCALE_NUM;
  const p1 = Number(m1.account.ewmaMarkProbE9) / FP_SCALE_NUM;
  const p2 = Number(m2.account.ewmaMarkProbE9) / FP_SCALE_NUM;

  const specs: Array<{
    market: { pubkey: PublicKey; account: MarketAccount };
    owner: PublicKey;
    dir: 0 | 1;
    sizeUsd: number;
    collateralUsd: number;
    entryProb: number;
    partialLiqCount: number;
  }> = [
    // Position #1: ~6.8% margin (< 8% maint, > 3% crit floor) => triggers EXACT CLOSED-FORM PARTIAL LIQ restoring to >= 12.0%!
    {
      market: m0,
      owner: traders[0],
      dir: PerpDirection.LongYes,
      sizeUsd: 5_000,
      collateralUsd: 1_000, // 5x
      entryProb: clampProb(p0 + 0.132), // Equity ~= 1000 - 660 = 340 => 6.8% margin -> Partial Liq!
      partialLiqCount: 0,
    },
    // Position #2: ~2.4% margin (< 3% crit floor) => triggers FULL liquidation!
    {
      market: m1,
      owner: traders[1],
      dir: PerpDirection.ShortYes,
      sizeUsd: 4_000,
      collateralUsd: 800,
      entryProb: clampProb(p1 - 0.176), // Equity ~= 96 => 2.4% -> Full Liq!
      partialLiqCount: 1,
    },
    // Position #3: Warning zone (~11.4% margin)
    {
      market: m0,
      owner: traders[2],
      dir: PerpDirection.LongYes,
      sizeUsd: 3_200,
      collateralUsd: 640,
      entryProb: clampProb(p0 + 0.086),
      partialLiqCount: 0,
    },
    // Position #4: Healthy 3x Short (~25.5% margin)
    {
      market: m2,
      owner: traders[3],
      dir: PerpDirection.ShortYes,
      sizeUsd: 3_000,
      collateralUsd: 900,
      entryProb: clampProb(p2 + 0.045),
      partialLiqCount: 0,
    },
  ];

  return specs.map((sp) => {
    const [perpPda, bump] = derivePerpPda(sp.market.pubkey, sp.owner, programId);
    return {
      pubkey: perpPda,
      account: {
        tag: ACCOUNT_TAGS.PERP_POSITION,
        market: sp.market.pubkey,
        owner: sp.owner,
        isOpen: true,
        direction: sp.dir,
        sizeE6: BigInt(Math.round(sp.sizeUsd * USDC_UNIT)),
        entryProbE9: BigInt(Math.round(sp.entryProb * FP_SCALE_NUM)),
        collateralE6: BigInt(Math.round(sp.collateralUsd * USDC_UNIT)),
        entryCumFundingE9: sp.market.account.cumFundingE9,
        openedTs: BigInt(nowSec - 7_200),
        realizedPnlE6: 0n,
        partialLiqCount: sp.partialLiqCount,
        adlCount: 0,
        bump,
      },
    };
  });
}

function buildInitialPreviewHoldings(
  markets: Array<{ pubkey: PublicKey; account: MarketAccount }>,
): Record<string, UserMarketHoldings> {
  if (markets.length === 0) return {};
  const m0 = markets[0];
  const owner = Keypair.fromSeed(new Uint8Array(32).fill(99)).publicKey;
  // Seed a preview LP position with accrued Q40 MasterChef sheltered USDC so judges can test 1-click Harvest immediately!
  const lpShares = 2_500n * BigInt(USDC_UNIT);
  const fullAccrued = (lpShares * m0.account.accShelteredPerLpQ40) >> 40n;
  const targetPending = 148_500_000n; // ~$148.50 harvestable sheltered USDC
  const shelteredDebtE6 = fullAccrued > targetPending ? fullAccrued - targetPending : 0n;

  return {
    [m0.pubkey.toBase58()]: {
      spot: {
        tag: ACCOUNT_TAGS.SPOT_POSITION,
        market: m0.pubkey,
        owner,
        yesSharesE6: 250_000_000n,
        noSharesE6: 120_000_000n,
        lpShares,
        shelteredDebtE6,
        bump: 255,
      },
      perp: null,
    },
  };
}

export function usePulseTerminal() {
  const { connection } = useConnection();
  const walletAdapter = useWallet();
  const burner = useBurnerWallet();

  const programId = useMemo(() => getProgramId(), []);
  const client = useMemo(
    () => new PulseClient({ connection, programId }),
    [connection, programId],
  );

  const initialDeepLink = useMemo(() => parseUrlDeepLink(), []);

  // Determine active wallet (Wallet Adapter takes priority if connected, else Guest Burner)
  const walletKind: ActiveWalletKind =
    walletAdapter.connected && walletAdapter.publicKey
      ? 'adapter'
      : burner.isActive && burner.keypair
        ? 'burner'
        : 'none';

  const activePubkey: PublicKey | null =
    walletKind === 'adapter'
      ? walletAdapter.publicKey
      : walletKind === 'burner'
        ? burner.keypair!.publicKey
        : null;

  const activeWalletLabel =
    walletKind === 'adapter'
      ? walletAdapter.wallet?.adapter.name ?? 'Solana Wallet'
      : walletKind === 'burner'
        ? 'Guest Devnet Burner'
        : null;

  // Live Mainnet Perps Feeds + Devnet Pyth Feeds
  const [feeds, setFeeds] = useState<Partial<Record<SupportedAsset, LiveAssetFeed>>>({});
  const [pythPrices, setPythPrices] = useState<
    Partial<Record<SupportedAsset, DecodedPriceUpdateV2 | null>>
  >({});
  const [feedsLoading, setFeedsLoading] = useState(true);
  const [feedsError, setFeedsError] = useState<string | null>(null);
  const [feedsUpdatedAt, setFeedsUpdatedAt] = useState<number>(0);

  // Devnet On-Chain State
  const [mode, setMode] = useState<TerminalDataMode>('SIMULATION_PREVIEW');
  const [config, setConfig] = useState<ProtocolConfigAccount | null>(null);
  const [onChainMarkets, setOnChainMarkets] = useState<
    Array<{ pubkey: PublicKey; account: MarketAccount }>
  >([]);
  const [onChainPerps, setOnChainPerps] = useState<
    Array<{ pubkey: PublicKey; account: PerpPositionAccount }>
  >([]);
  const [onChainTapeMap, setOnChainTapeMap] = useState<Record<string, TradeTapePoint[]>>({});
  const [solBalance, setSolBalance] = useState<number>(0);
  const [onChainUser, setOnChainUser] = useState<UserAccountData | null>(null);
  const [onChainHoldings, setOnChainHoldings] = useState<Record<string, UserMarketHoldings>>({});
  const [devnetSlot, setDevnetSlot] = useState<number | null>(null);

  // Local Simulation Sandbox State (ONLY used when mode === 'SIMULATION_PREVIEW')
  const [previewMarkets, setPreviewMarkets] = useState<
    Array<{ pubkey: PublicKey; account: MarketAccount }>
  >([]);
  const [previewPerps, setPreviewPerps] = useState<
    Array<{ pubkey: PublicKey; account: PerpPositionAccount }>
  >([]);
  const [previewTapeMap, setPreviewTapeMap] = useState<Record<string, TradeTapePoint[]>>({});
  const [previewUsdcBalance, setPreviewUsdcBalance] = useState<number>(10_000);
  const [previewHoldings, setPreviewHoldings] = useState<Record<string, UserMarketHoldings>>({});
  const [previewInsuranceUsdc, setPreviewInsuranceUsdc] = useState<bigint>(
    INITIAL_INSURANCE_RESERVE_E6,
  );
  const [previewBadDebtE6, setPreviewBadDebtE6] = useState<bigint>(0n);
  const previewInitializedRef = useRef(false);
  const pythPricesRef = useRef<Partial<Record<SupportedAsset, DecodedPriceUpdateV2 | null>>>({});
  const refreshOnChainInFlightRef = useRef(false);
  const perpScanInFlightRef = useRef(false);
  const lastPerpScanAtRef = useRef(0);
  const lastEventKeyRef = useRef<Record<string, string>>({});

  // UI Selection, Prefill & Guided Demo State
  const [selectedMarketId, setSelectedMarketId] = useState<string>(
    initialDeepLink.marketId ?? '0',
  );
  const [orderPrefill, setOrderPrefill] = useState<OrderPrefillIntent | null>(
    initialDeepLink.prefill ?? null,
  );
  const [referenceNotionalUsd, setReferenceNotionalUsd] = useState<number>(1_000);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [airdropNotice, setAirdropNotice] = useState<string | null>(null);
  const [txLog, setTxLog] = useState<TxLogEntry[]>(() => SEEDED_VERIFIED_RECEIPTS);
  const [demoProgress, setDemoProgress] = useState<DemoProgressState>({
    step1Faucet: { completed: false },
    step2Trade: { completed: false },
    step3HarvestOrPyth: { completed: false },
  });

  const pushLog = useCallback((entry: Omit<TxLogEntry, 'id' | 'timestampMs'>) => {
    setTxLog((prev) => [
      {
        ...entry,
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestampMs: Date.now(),
      },
      ...prev.slice(0, 29),
    ]);
  }, []);

  const appendPreviewTape = useCallback((marketKey: string, point: TradeTapePoint) => {
    setPreviewTapeMap((prev) => ({
      ...prev,
      [marketKey]: [...(prev[marketKey] ?? []).slice(-29), point],
    }));
  }, []);

  const applyPrefill = useCallback((intent: Omit<OrderPrefillIntent, 'nonce'>) => {
    if (intent.marketId !== undefined) {
      setSelectedMarketId(intent.marketId);
    }
    setOrderPrefill({ ...intent, nonce: Date.now() + Math.floor(Math.random() * 1000) });
  }, []);

  // Fetch live Mainnet Jupiter / Binance / Coinbase feeds (0 Solana Devnet RPC calls — Pyth lives in Batch 1)
  const refreshFeeds = useCallback(async () => {
    try {
      setFeedsError(null);
      const data = await fetchAllLiveFeeds(7_000);
      setFeeds(data);
      setFeedsUpdatedAt(Date.now());
      if (!previewInitializedRef.current) {
        const seeded = buildPreviewMarkets(data, pythPricesRef.current, programId);
        setPreviewMarkets(seeded);
        setPreviewPerps(buildPreviewRadarPerps(seeded, programId));
        setPreviewTapeMap(buildInitialPreviewTape(seeded));
        setPreviewHoldings(buildInitialPreviewHoldings(seeded));
        previewInitializedRef.current = true;
      }
    } catch (err) {
      setFeedsError((err as Error).message);
      if (!previewInitializedRef.current) {
        const seeded = buildPreviewMarkets({}, pythPricesRef.current, programId);
        setPreviewMarkets(seeded);
        setPreviewPerps(buildPreviewRadarPerps(seeded, programId));
        setPreviewTapeMap(buildInitialPreviewTape(seeded));
        setPreviewHoldings(buildInitialPreviewHoldings(seeded));
        previewInitializedRef.current = true;
      }
    } finally {
      setFeedsLoading(false);
    }
  }, [programId]);

  // Fetch Solana Devnet on-chain state in 2 deterministic `getMultipleAccounts` batches
  // (0 `getSlot`, 0 `getBalance`, 0 `getAccountInfo`, 0 `getProgramAccounts` for markets/positions).
  const refreshOnChain = useCallback(async () => {
    if (refreshOnChainInFlightRef.current) return;
    refreshOnChainInFlightRef.current = true;
    try {
      const pythAssets: SupportedAsset[] = ['SOL', 'BTC', 'ETH'];
      const pythPdas = pythAssets.map((a) => getPythPdaForAsset(a, 'devnet'));
      const configured = isProgramIdConfigured(programId);
      const [configPda] = deriveConfigPda(programId);

      // Batch 1 (1 single RPC call via `getMultipleAccountsInfoAndContext`):
      // Returns `context.slot` for free + Devnet Pyth feeds + Program + ProtocolConfig + optional Wallet/UserAccount.
      const batch1Keys: PublicKey[] = [...pythPdas];
      const programIdx = configured ? batch1Keys.push(programId) - 1 : -1;
      const configIdx = configured ? batch1Keys.push(configPda) - 1 : -1;
      const walletIdx = activePubkey ? batch1Keys.push(activePubkey) - 1 : -1;
      const userPdaIdx =
        configured && activePubkey
          ? batch1Keys.push(deriveUserPda(activePubkey, programId)[0]) - 1
          : -1;

      const batch1 = await connection.getMultipleAccountsInfoAndContext(batch1Keys, 'confirmed');
      setDevnetSlot(batch1.context.slot);

      const nextPyth: Partial<Record<SupportedAsset, DecodedPriceUpdateV2 | null>> = {};
      pythAssets.forEach((asset, idx) => {
        const info = batch1.value[idx];
        if (
          info &&
          info.owner.equals(PYTH_RECEIVER_PUBKEY) &&
          info.data.length >= PRICE_UPDATE_V2_MIN_LEN
        ) {
          try {
            nextPyth[asset] = decodePriceUpdateV2(new Uint8Array(info.data));
          } catch {
            nextPyth[asset] = null;
          }
        } else {
          nextPyth[asset] = null;
        }
      });
      pythPricesRef.current = nextPyth;
      setPythPrices(nextPyth);

      const lamports = walletIdx >= 0 ? batch1.value[walletIdx]?.lamports ?? 0 : 0;
      setSolBalance(lamports / LAMPORTS_PER_SOL);

      const programInfo = programIdx >= 0 ? batch1.value[programIdx] : null;
      const executable = Boolean(programInfo && programInfo.executable);

      if (!configured || !executable) {
        setConfig(null);
        setOnChainUser(null);
        setOnChainMarkets([]);
        setOnChainHoldings({});
        setMode('SIMULATION_PREVIEW');
        return;
      }

      let cfgAccount: ProtocolConfigAccount | null = null;
      const cfgInfo = configIdx >= 0 ? batch1.value[configIdx] : null;
      if (
        cfgInfo &&
        cfgInfo.data.length === ACCOUNT_SIZES.PROTOCOL_CONFIG &&
        cfgInfo.owner.equals(programId)
      ) {
        try {
          cfgAccount = decodeProtocolConfig(new Uint8Array(cfgInfo.data));
        } catch {
          cfgAccount = null;
        }
      }
      setConfig(cfgAccount);

      let userAccount: UserAccountData | null = null;
      const userInfo = userPdaIdx >= 0 ? batch1.value[userPdaIdx] : null;
      if (
        userInfo &&
        userInfo.data.length === ACCOUNT_SIZES.USER_ACCOUNT &&
        userInfo.owner.equals(programId)
      ) {
        try {
          userAccount = decodeUserAccount(new Uint8Array(userInfo.data));
        } catch {
          userAccount = null;
        }
      }
      setOnChainUser(userAccount);

      if (userAccount && userAccount.totalFaucetClaimed > 0n) {
        setDemoProgress((p) =>
          p.step1Faucet.completed
            ? p
            : {
                ...p,
                step1Faucet: { completed: true, detail: 'User PDA initialized on Devnet' },
              },
        );
      }

      const marketCount = cfgAccount
        ? Number(cfgAccount.marketCount > 64n ? 64n : cfgAccount.marketCount)
        : 0;
      if (marketCount <= 0) {
        setOnChainMarkets([]);
        setOnChainHoldings({});
        setMode('SIMULATION_PREVIEW');
        return;
      }

      // Batch 2 (1 single RPC call for <= 33 markets w/ wallet or <= 100 w/o wallet):
      // Deterministic Market PDAs [0..marketCount-1] + optional SpotPosition & PerpPosition PDAs.
      const marketPdas = Array.from(
        { length: marketCount },
        (_, i) => deriveMarketPda(i, programId)[0],
      );
      const spotPdas = activePubkey
        ? marketPdas.map((mPda) => deriveSpotPda(mPda, activePubkey, programId)[0])
        : [];
      const perpPdas = activePubkey
        ? marketPdas.map((mPda) => derivePerpPda(mPda, activePubkey, programId)[0])
        : [];
      const batch2Keys = [...marketPdas, ...spotPdas, ...perpPdas];

      const batch2Infos: Array<
        Awaited<ReturnType<typeof connection.getMultipleAccountsInfo>>[number]
      > = [];
      for (let i = 0; i < batch2Keys.length; i += 100) {
        const chunkInfos = await connection.getMultipleAccountsInfo(
          batch2Keys.slice(i, i + 100),
          'confirmed',
        );
        batch2Infos.push(...chunkInfos);
      }

      const decodedMarkets: Array<{ pubkey: PublicKey; account: MarketAccount }> = [];
      const nextHoldings: Record<string, UserMarketHoldings> = {};

      for (let i = 0; i < marketCount; i++) {
        const mInfo = batch2Infos[i];
        if (
          !mInfo ||
          mInfo.data.length !== ACCOUNT_SIZES.MARKET ||
          !mInfo.owner.equals(programId)
        ) {
          continue;
        }
        try {
          const mAccount = decodeMarket(new Uint8Array(mInfo.data));
          const mPubkey = marketPdas[i];
          decodedMarkets.push({ pubkey: mPubkey, account: mAccount });

          if (activePubkey) {
            let spot: SpotPositionAccount | null = null;
            let perp: PerpPositionAccount | null = null;
            const sInfo = batch2Infos[marketCount + i];
            if (
              sInfo &&
              sInfo.data.length === ACCOUNT_SIZES.SPOT_POSITION &&
              sInfo.owner.equals(programId)
            ) {
              try {
                spot = decodeSpotPosition(new Uint8Array(sInfo.data));
              } catch {
                spot = null;
              }
            }
            const pInfo = batch2Infos[marketCount * 2 + i];
            if (
              pInfo &&
              pInfo.data.length === ACCOUNT_SIZES.PERP_POSITION &&
              pInfo.owner.equals(programId)
            ) {
              try {
                const decodedPerp = decodePerpPosition(new Uint8Array(pInfo.data));
                perp = decodedPerp.isOpen ? decodedPerp : null;
              } catch {
                perp = null;
              }
            }
            nextHoldings[mPubkey.toBase58()] = { spot, perp };
          }
        } catch {
          // Ignore malformed account
        }
      }

      decodedMarkets.sort((a, b) =>
        a.account.marketId < b.account.marketId
          ? -1
          : a.account.marketId > b.account.marketId
            ? 1
            : 0,
      );
      setOnChainMarkets(decodedMarkets);

      if (decodedMarkets.length > 0) {
        setMode('LIVE_DEVNET');
        setOnChainHoldings(activePubkey ? nextHoldings : {});
        return;
      }

      setMode('SIMULATION_PREVIEW');
    } catch {
      setMode((prev) => (prev === 'LIVE_DEVNET' ? prev : 'SIMULATION_PREVIEW'));
    } finally {
      refreshOnChainInFlightRef.current = false;
    }
  }, [activePubkey, connection, programId]);

  // Deferred Keeper Radar global open-perp scan (avoids colliding with mount batches on public Devnet RPC)
  const refreshRadarPerps = useCallback(async () => {
    if (perpScanInFlightRef.current) return;
    perpScanInFlightRef.current = true;
    try {
      const allPerps = await client.fetchAllPerpPositions(true);
      setOnChainPerps(allPerps);
      lastPerpScanAtRef.current = Date.now();
    } catch {
      // Preserve last known radar snapshot quietly on public Devnet RPC limits
    } finally {
      perpScanInFlightRef.current = false;
    }
  }, [client]);

  useEffect(() => {
    refreshFeeds();
    const id = setInterval(refreshFeeds, 30_000);
    return () => clearInterval(id);
  }, [refreshFeeds]);

  useEffect(() => {
    refreshOnChain();
    const id = setInterval(refreshOnChain, 20_000);
    return () => clearInterval(id);
  }, [refreshOnChain]);

  useEffect(() => {
    if (mode !== 'LIVE_DEVNET') return;
    let cancelled = false;
    const initialDelayMs = lastPerpScanAtRef.current === 0 ? 2_000 : 60_000;
    const timer = setTimeout(() => {
      if (!cancelled) void refreshRadarPerps();
    }, initialDelayMs);
    const interval = setInterval(() => {
      if (!cancelled) void refreshRadarPerps();
    }, 60_000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearInterval(interval);
    };
  }, [mode, refreshRadarPerps]);

  // Build unified TerminalMarket array enriched with live Mainnet Dislocation + Devnet Pyth telemetry
  const rawMarkets = mode === 'LIVE_DEVNET' ? onChainMarkets : previewMarkets;
  const markets: TerminalMarket[] = useMemo(() => {
    const nowSec = Math.floor(Date.now() / 1_000);
    return rawMarkets.map((m) => {
      const asset = assetFromCode(m.account.assetCode);
      const feed = feeds[asset] ?? null;
      const pythPrice = pythPrices[asset] ?? null;
      const strike = Number(m.account.strikePriceE6) / USDC_UNIT;
      const ammProb = Number(m.account.lastProbE9) / FP_SCALE_NUM;
      const spot =
        feed?.spotPrice ??
        (pythPrice && pythPrice.priceUsd > 0 ? pythPrice.priceUsd : Number(m.account.oracleSpotE6) / USDC_UNIT);
      const vol = feed?.realizedVol ?? 0.72;
      const fundingApr = feed?.fundingApr ?? 0.09;
      const tauYears = Math.max(60, Number(m.account.expiryTs) - nowSec) / (365 * 86_400);
      const isPythBacked = !isZeroFeedId(m.account.pythFeedId);
      const isResolved = m.account.status !== MarketStatus.Active;
      const isExpired = nowSec >= Number(m.account.expiryTs);

      const dislocation = computeDislocationSignal({
        spot,
        strike,
        tauYears,
        volatility: vol,
        fundingApr,
        ammProb,
        positionNotionalUsd: referenceNotionalUsd,
        edgeThresholdBps: 50,
      });

      return {
        pubkey: m.pubkey,
        account: m.account,
        asset,
        isOnChain: mode === 'LIVE_DEVNET',
        isPythBacked,
        isExpired,
        isResolved,
        feed,
        pythPrice,
        dislocation,
      };
    });
  }, [feeds, mode, pythPrices, rawMarkets, referenceNotionalUsd]);

  const selectedMarket = useMemo(() => {
    return (
      markets.find((m) => m.account.marketId.toString() === selectedMarketId) ?? markets[0] ?? null
    );
  }, [markets, selectedMarketId]);

  // Bounded, staggered, session-cached RPC Event History Backfill for active market in LIVE_DEVNET mode
  // Keeps public `api.devnet.solana.com` strictly below its 10 `getTransaction`/10s IP quota even across rapid reloads.
  const selectedMarketKey = selectedMarket?.pubkey.toBase58() ?? '';
  const selectedMarketIdBig = selectedMarket?.account.marketId;
  const selectedMarketSwaps = selectedMarket?.account.totalSwaps ?? 0;
  const selectedMarketPerps = selectedMarket?.account.totalPerpTrades ?? 0;
  const selectedMarketStatus = selectedMarket?.account.status ?? 0;

  useEffect(() => {
    if (mode !== 'LIVE_DEVNET' || !selectedMarketKey || selectedMarketIdBig === undefined) return;
    const cacheKey = `${programId.toBase58()}:${selectedMarketKey}:${selectedMarketSwaps}:${selectedMarketPerps}:${selectedMarketStatus}`;
    if (lastEventKeyRef.current[selectedMarketKey] === cacheKey) return;

    const storageKey = `pulsepm_tape_v2:${cacheKey}`;
    try {
      const raw = sessionStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as { ts: number; points: TradeTapePoint[] };
        if (Array.isArray(parsed.points) && Date.now() - parsed.ts < 60_000) {
          lastEventKeyRef.current[selectedMarketKey] = cacheKey;
          setOnChainTapeMap((prev) => ({ ...prev, [selectedMarketKey]: parsed.points }));
          return;
        }
      }
    } catch {
      // Ignore storage access restrictions
    }

    let cancelled = false;
    const marketPubkey = new PublicKey(selectedMarketKey);
    const timer = setTimeout(() => {
      if (cancelled) return;
      client
        .fetchMarketEvents(marketPubkey, {
          limit: 3,
          chunkSize: 3,
          chunkDelayMs: 400,
          marketId: selectedMarketIdBig,
          maxRetries: 0,
        })
        .then((events) => {
          if (cancelled) return;
          const freshPoints = events.map(eventToTapePoint);
          lastEventKeyRef.current[selectedMarketKey] = cacheKey;
          setOnChainTapeMap((prev) => {
            const existing = prev[selectedMarketKey] ?? [];
            const byKey = new Map<string, TradeTapePoint>();
            for (const pt of existing) {
              byKey.set(`${pt.signature}:${pt.kind}:${pt.slot}:${pt.sideLabel}`, pt);
            }
            for (const pt of freshPoints) {
              byKey.set(`${pt.signature}:${pt.kind}:${pt.slot}:${pt.sideLabel}`, pt);
            }
            const merged = Array.from(byKey.values()).sort((a, b) =>
              a.ts !== b.ts ? a.ts - b.ts : a.slot - b.slot,
            );
            try {
              sessionStorage.setItem(storageKey, JSON.stringify({ ts: Date.now(), points: merged }));
            } catch {
              // Ignore quota errors
            }
            return { ...prev, [selectedMarketKey]: merged };
          });
        })
        .catch(() => {
          // Keep previous tape quietly on transient Devnet RPC limit
        });
    }, 1_250);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    client,
    mode,
    programId,
    selectedMarketIdBig,
    selectedMarketKey,
    selectedMarketPerps,
    selectedMarketStatus,
    selectedMarketSwaps,
  ]);

  const activeMarketTape: TradeTapePoint[] = useMemo(() => {
    if (!selectedMarket) return [];
    const key = selectedMarket.pubkey.toBase58();
    if (mode !== 'LIVE_DEVNET') {
      return previewTapeMap[key] ?? [];
    }
    const targetId = Number(selectedMarket.account.marketId);
    const seeded = SEEDED_VERIFIED_EVENTS.filter((e) => e.marketId === targetId);
    const live = onChainTapeMap[key] ?? [];
    const byKey = new Map<string, TradeTapePoint>();
    for (const pt of [...seeded, ...live]) {
      const semKey = `${pt.marketId}-${pt.kind}-${pt.sideLabel}-${Math.round(pt.notionalUsd * 100)}-${Math.round(pt.spotProb * 10000)}-${Math.round(pt.ewmaProb * 10000)}`;
      if (!byKey.has(semKey)) {
        byKey.set(semKey, pt);
      }
    }
    return Array.from(byKey.values()).sort((a, b) => a.slot - b.slot || a.ts - b.ts);
  }, [mode, onChainTapeMap, previewTapeMap, selectedMarket]);

  // Protocol Risk & Solvency Parameters
  const maintBps = config?.maintenanceMarginBps ?? DEFAULT_MAINTENANCE_MARGIN_BPS;
  const bountyBps = config?.liquidationBountyBps ?? DEFAULT_LIQUIDATION_BOUNTY_BPS;
  const liqInsPenaltyBps = config?.liqInsPenaltyBps ?? DEFAULT_LIQ_INS_PENALTY_BPS;
  const targetPartialMarginBps =
    config?.targetPartialMarginBps ?? DEFAULT_TARGET_PARTIAL_MARGIN_BPS;
  const swapFeeBps = config?.swapFeeBps ?? DEFAULT_SWAP_FEE_BPS;
  const perpFeeBps = config?.perpFeeBps ?? DEFAULT_PERP_FEE_BPS;
  const maxSkewInsBps = config?.maxSkewInsBps ?? DEFAULT_MAX_SKEW_INS_BPS;

  const solvency: ProtocolSolvencySummary = useMemo(() => {
    const insE6 = config?.insuranceVaultUsdc ?? previewInsuranceUsdc;
    const adlThreshE6 = config?.adlThresholdUsdc ?? DEFAULT_ADL_THRESHOLD_USDC;
    const badDebtE6 = config?.badDebtE6 ?? previewBadDebtE6;

    const computedLockedE6 = (mode === 'LIVE_DEVNET' ? onChainPerps : previewPerps).reduce(
      (acc, p) => (p.account.isOpen ? acc + p.account.collateralE6 : acc),
      0n,
    );
    const totalLockedE6 = config?.totalLockedPerpCollateralE6 ?? computedLockedE6;

    // P0-07 parity: global_net_perp_oi_e6 tracks strictly ACTIVE markets only.
    const computedSkewE6 = markets.reduce((acc, m) => {
      if (m.account.status !== MarketStatus.Active) return acc;
      const diff =
        m.account.longOiE6 >= m.account.shortOiE6
          ? m.account.longOiE6 - m.account.shortOiE6
          : m.account.shortOiE6 - m.account.longOiE6;
      return acc + diff;
    }, 0n);
    const globalNetSkewE6 = config?.globalNetPerpOiE6 ?? computedSkewE6;
    const maxSkewE6 = (insE6 * BigInt(maxSkewInsBps)) / 10_000n;

    return {
      insuranceVaultUsd: Number(insE6) / USDC_UNIT,
      adlThresholdUsd: Number(adlThreshE6) / USDC_UNIT,
      badDebtUsd: Number(badDebtE6) / USDC_UNIT,
      totalLockedCollateralUsd: Number(totalLockedE6) / USDC_UNIT,
      globalNetSkewUsd: Number(globalNetSkewE6) / USDC_UNIT,
      maxGlobalSkewUsd: Number(maxSkewE6) / USDC_UNIT,
      insuranceVaultUsdc: insE6,
      adlThresholdUsdc: adlThreshE6,
      badDebtE6,
      globalNetPerpOiE6: globalNetSkewE6,
      maxSkewInsBps,
      adlActive: isAdlActive({
        badDebtE6,
        insuranceVaultUsdc: insE6,
        adlThresholdUsdc: adlThreshE6,
      }),
      paused: config?.paused ?? false,
      spotVaultIsolated: true,
      ewmaActive: true,
    };
  }, [config, markets, maxSkewInsBps, mode, onChainPerps, previewBadDebtE6, previewInsuranceUsdc, previewPerps]);

  const radarPerps: RadarPerpEntry[] = useMemo(() => {
    const source = mode === 'LIVE_DEVNET' ? onChainPerps : previewPerps;
    const marketMap = new Map(markets.map((m) => [m.pubkey.toBase58(), m]));
    const insE6 = config?.insuranceVaultUsdc ?? previewInsuranceUsdc;
    const rows: RadarPerpEntry[] = [];

    for (const p of source) {
      if (!p.account.isOpen) continue;
      const m = marketMap.get(p.account.market.toBase58());
      if (!m) continue;
      const metrics = computePerpMetrics(p.account, m.account, maintBps, bountyBps);
      const liquidationPlan = planActiveLiquidation(p.account, m.account.ewmaMarkProbE9, {
        maintenanceMarginBps: maintBps,
        liquidationBountyBps: bountyBps,
        liqInsPenaltyBps,
        targetPartialMarginBps,
        insuranceVaultUsdc: insE6,
      });

      const isResolvedLoss =
        (m.account.status === MarketStatus.ResolvedYes &&
          p.account.direction === PerpDirection.ShortYes) ||
        (m.account.status === MarketStatus.ResolvedNo &&
          p.account.direction === PerpDirection.LongYes);

      // Exact parity with patched Rust process_adl_deleverage_perp (P0-01 / P0-02):
      // Active unexpired market, ADL active, heavier OI side (non-zero skew if badDebt == 0),
      // both rawPnl > 0 and netPnl > 0, and if funding loss exceeds collateral w/ badDebt == 0, size <= oldSkew.
      const oldSkewE6 =
        m.account.longOiE6 >= m.account.shortOiE6
          ? m.account.longOiE6 - m.account.shortOiE6
          : m.account.shortOiE6 - m.account.longOiE6;
      const onHeavierSide =
        m.account.longOiE6 > m.account.shortOiE6
          ? p.account.direction === PerpDirection.LongYes
          : m.account.shortOiE6 > m.account.longOiE6
            ? p.account.direction === PerpDirection.ShortYes
            : solvency.badDebtE6 > 0n;
      const fundingLossExceedsColl =
        metrics.fundingPnlUsdc < 0 && -metrics.fundingPnlUsdc > metrics.collateralUsdc;
      const passesSkewPolarityCap =
        !fundingLossExceedsColl || solvency.badDebtE6 > 0n || p.account.sizeE6 <= oldSkewE6;

      const isAdlEligible =
        solvency.adlActive &&
        m.account.status === MarketStatus.Active &&
        !m.isExpired &&
        onHeavierSide &&
        metrics.rawPnlUsdc > 0 &&
        metrics.netPnlUsdc > 0 &&
        passesSkewPolarityCap;

      rows.push({
        pubkey: p.pubkey,
        account: p.account,
        marketPubkey: m.pubkey,
        marketId: m.account.marketId,
        marketSymbol: m.account.symbol,
        marketStatus: m.account.status,
        metrics,
        liquidationPlan,
        isResolvedSweepable: isResolvedLoss,
        isAdlEligible,
        isOnChain: mode === 'LIVE_DEVNET',
      });
    }
    rows.sort((a, b) => a.metrics.marginRatioBps - b.metrics.marginRatioBps);
    return rows;
  }, [
    bountyBps,
    config?.insuranceVaultUsdc,
    liqInsPenaltyBps,
    maintBps,
    markets,
    mode,
    onChainPerps,
    previewInsuranceUsdc,
    previewPerps,
    solvency.adlActive,
    solvency.badDebtE6,
    targetPartialMarginBps,
  ]);

  const activeHoldings: UserMarketHoldings = useMemo(() => {
    if (!selectedMarket) return { spot: null, perp: null };
    const key = selectedMarket.pubkey.toBase58();
    return mode === 'LIVE_DEVNET'
      ? onChainHoldings[key] ?? { spot: null, perp: null }
      : previewHoldings[key] ?? { spot: null, perp: null };
  }, [mode, onChainHoldings, previewHoldings, selectedMarket]);

  const usdcBalance =
    mode === 'LIVE_DEVNET'
      ? Number(onChainUser?.usdcBalance ?? 0n) / USDC_UNIT
      : previewUsdcBalance;

  const needsAtomicOnboarding = mode === 'LIVE_DEVNET' && activePubkey !== null && onChainUser === null;

  // Unified transaction sender (Wallet Adapter OR Guest Burner)
  const sendSignedInstructions = useCallback(
    async (instructions: TransactionInstruction[], label: string, detail: string): Promise<string> => {
      if (!activePubkey) {
        throw new Error('Connect Solflare, Phantom, or activate the 1-Click Guest Devnet Burner first.');
      }
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
      const tx = new Transaction({ feePayer: activePubkey, recentBlockhash: blockhash }).add(
        ...instructions,
      );

      let sig: string;
      if (walletKind === 'adapter') {
        sig = await walletAdapter.sendTransaction(tx, connection, {
          preflightCommitment: 'confirmed',
        });
      } else if (walletKind === 'burner' && burner.keypair) {
        tx.sign(burner.keypair);
        sig = await connection.sendRawTransaction(tx.serialize(), {
          preflightCommitment: 'confirmed',
        });
      } else {
        throw new Error('No active signer available.');
      }

      await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
      pushLog({ label, detail, status: 'confirmed', signature: sig });
      await refreshOnChain();
      void refreshRadarPerps();
      return sig;
    },
    [activePubkey, burner.keypair, connection, pushLog, refreshOnChain, refreshRadarPerps, walletAdapter, walletKind],
  );

  // ============================================================================
  // Actions (Real Devnet Transactions in LIVE_DEVNET; Exact Local Engine in PREVIEW)
  // ============================================================================

  const requestDevnetAirdrop = useCallback(async () => {
    const target = activePubkey ?? burner.activate().publicKey;
    setBusyAction('airdrop');
    setAirdropNotice(null);
    try {
      const sig = await connection.requestAirdrop(target, LAMPORTS_PER_SOL);
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
      await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
      pushLog({
        label: 'Devnet SOL Airdrop',
        detail: '+1.00 SOL confirmed on Solana Devnet',
        status: 'confirmed',
        signature: sig,
      });
      await refreshOnChain();
    } catch (err) {
      const msg = (err as Error).message || 'Devnet faucet rate-limited (HTTP 429)';
      setAirdropNotice(
        `Public Devnet RPC airdrop returned rate-limit (${msg.slice(0, 68)}). Fund your wallet directly at faucet.solana.com or via CLI.`,
      );
      pushLog({
        label: 'Devnet SOL Airdrop (429)',
        detail: 'Rate-limited — use faucet.solana.com with your copied Devnet address',
        status: 'error',
      });
    } finally {
      setBusyAction(null);
    }
  }, [activePubkey, burner, connection, pushLog, refreshOnChain]);

  const claimTestUsdc = useCallback(async () => {
    setBusyAction('faucet');
    try {
      if (mode === 'LIVE_DEVNET') {
        const user = activePubkey;
        if (!user) throw new Error('Connect Solflare/Phantom or activate Guest Burner first.');
        const ix = buildInitAndFaucetIx(user, { amountE6: MAX_FAUCET_PER_CALL_E6 }, programId);
        const sig = await sendSignedInstructions(
          [ix],
          'Test-USDC Faucet',
          'Minted +10,000 Devnet Test-USDC',
        );
        setDemoProgress((p) => ({
          ...p,
          step1Faucet: { completed: true, signature: sig, detail: '+10k Test-USDC confirmed' },
        }));
      } else {
        setPreviewUsdcBalance((b) => b + 10_000);
        pushLog({
          label: 'Preview Faucet (Off-Chain)',
          detail: '+10,000 Test-USDC added to local simulation balance',
          status: 'simulated',
        });
        setDemoProgress((p) => ({
          ...p,
          step1Faucet: { completed: true, detail: '+10k Test-USDC (Preview)' },
        }));
      }
    } catch (err) {
      pushLog({ label: 'Faucet Mint Failed', detail: (err as Error).message, status: 'error' });
    } finally {
      setBusyAction(null);
    }
  }, [activePubkey, mode, programId, pushLog, sendSignedInstructions]);

  const executeSwap = useCallback(
    async (args: { isBuy: boolean; outcome: 0 | 1; amountIn: number; slippageBps: number }) => {
      if (!selectedMarket || args.amountIn <= 0) return;
      setBusyAction('swap');
      try {
        const m = selectedMarket.account;
        const baseQuote = quoteSwap(
          Number(m.xYesE6) / USDC_UNIT,
          Number(m.yNoE6) / USDC_UNIT,
          Number(m.lActiveE6) / USDC_UNIT,
          args.isBuy,
          args.outcome,
          args.amountIn,
          swapFeeBps,
        );
        const dynFeeBps = computeDynamicSwapFeeBps(
          swapFeeBps,
          BigInt(Math.round(baseQuote.postProbYes * FP_SCALE_NUM)),
          m.ewmaMarkProbE9,
          m.lActiveE6,
          m.l0E6,
        );
        const quote = quoteSwap(
          Number(m.xYesE6) / USDC_UNIT,
          Number(m.yNoE6) / USDC_UNIT,
          Number(m.lActiveE6) / USDC_UNIT,
          args.isBuy,
          args.outcome,
          args.amountIn,
          dynFeeBps,
        );
        const minOut = Math.max(0, quote.amountOut * (1 - args.slippageBps / 10_000));
        const sideStr = `${args.isBuy ? 'Buy' : 'Sell'} ${args.outcome === 0 ? 'YES' : 'NO'}`;

        if (mode === 'LIVE_DEVNET') {
          if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
          const includeFaucet = onChainUser === null;
          const ixs = buildAtomicOnboardingInstructions({
            user: activePubkey,
            includeFaucet,
            faucetAmountE6: MAX_FAUCET_PER_CALL_E6,
            programId,
            trade: {
              kind: 'swap',
              marketPda: selectedMarket.pubkey,
              args: {
                isBuy: args.isBuy,
                outcome: args.outcome,
                amountInE6: BigInt(Math.round(args.amountIn * USDC_UNIT)),
                minAmountOutE6: BigInt(Math.round(minOut * USDC_UNIT)),
              },
            },
          });
          const sig = await sendSignedInstructions(
            ixs,
            includeFaucet ? `1-Sig Atomic Faucet + Swap (${sideStr})` : `SwapSpot (${sideStr})`,
            `${m.symbol}: ${args.amountIn.toFixed(2)} → ~${quote.amountOut.toFixed(2)} (fee ${dynFeeBps} bps)`,
          );
          setDemoProgress((p) => ({
            ...p,
            step1Faucet: includeFaucet
              ? { completed: true, signature: sig, detail: 'Auto-bundled via 1-sig tx' }
              : p.step1Faucet,
            step2Trade: { completed: true, signature: sig, detail: `${sideStr} on ${m.symbol}` },
          }));
        } else {
          if (solvency.paused) {
            throw new Error('ProtocolPaused: swaps are halted while protocol is paused.');
          }
          if (selectedMarket.isExpired || selectedMarket.isResolved) {
            throw new Error('MarketExpired: swaps are frozen at expiry (RT-A guard). Merge complete sets or settle via Pyth.');
          }
          const key = selectedMarket.pubkey.toBase58();
          if (args.isBuy && args.amountIn > previewUsdcBalance) {
            throw new Error('Insufficient preview Test-USDC balance. Click +10k Test-USDC.');
          }
          const curHoldings = previewHoldings[key] ?? { spot: null, perp: null };
          const curYes = Number(curHoldings.spot?.yesSharesE6 ?? 0n) / USDC_UNIT;
          const curNo = Number(curHoldings.spot?.noSharesE6 ?? 0n) / USDC_UNIT;
          const curLp = curHoldings.spot?.lpShares ?? 0n;
          const curDebt = curHoldings.spot?.shelteredDebtE6 ?? 0n;
          if (!args.isBuy) {
            const avail = args.outcome === 0 ? curYes : curNo;
            if (args.amountIn > avail + 1e-6) {
              throw new Error(`Insufficient ${args.outcome === 0 ? 'YES' : 'NO'} shares to sell.`);
            }
          }

          const nowSec = BigInt(Math.floor(Date.now() / 1_000));
          // RT-B: pre-mutation EWMA advancement BEFORE updating lastProbE9!
          const ewmaStep = computeEwmaMarkProb(
            m.lastProbE9,
            m.ewmaMarkProbE9,
            m.lastMarkTs,
            m.expiryTs,
            nowSec,
            m.ewmaHalfLifeSecs,
            m.maxMarkVelE9PerSec,
          );
          const lpFeeE6 = BigInt(Math.round(quote.lpFeeUsdc * USDC_UNIT));
          const deltaAcc =
            m.totalLpShares > 0n ? (lpFeeE6 << 40n) / m.totalLpShares : 0n;
          const postProbE9 = BigInt(Math.round(quote.postProbYes * FP_SCALE_NUM));

          setPreviewUsdcBalance((b) => (args.isBuy ? b - args.amountIn : b + quote.amountOut));
          setPreviewInsuranceUsdc((ins) => ins + BigInt(Math.round(quote.insuranceFeeUsdc * USDC_UNIT)));
          setPreviewMarkets((prev) =>
            prev.map((item) => {
              if (item.pubkey.toBase58() !== key) return item;
              return {
                ...item,
                account: {
                  ...item.account,
                  xYesE6: BigInt(Math.round(quote.xYesNew * USDC_UNIT)),
                  yNoE6: BigInt(Math.round(quote.yNoNew * USDC_UNIT)),
                  lastProbE9: postProbE9,
                  ewmaMarkProbE9: ewmaStep.ewmaMarkProbE9,
                  lastMarkTs: ewmaStep.lastMarkTs,
                  shelteredUsdcE6: item.account.shelteredUsdcE6 + lpFeeE6,
                  accShelteredPerLpQ40: item.account.accShelteredPerLpQ40 + deltaAcc,
                  cumulativeVolumeE6:
                    item.account.cumulativeVolumeE6 + BigInt(Math.round(args.amountIn * USDC_UNIT)),
                  cumulativeFeesE6:
                    item.account.cumulativeFeesE6 + BigInt(Math.round(quote.feeUsdc * USDC_UNIT)),
                  totalSwaps: item.account.totalSwaps + 1,
                  lastTradeTs: nowSec,
                },
              };
            }),
          );
          const owner = activePubkey ?? Keypair.fromSeed(new Uint8Array(32).fill(99)).publicKey;
          const nextYes =
            args.outcome === 0
              ? args.isBuy
                ? curYes + quote.amountOut
                : Math.max(0, curYes - args.amountIn)
              : curYes;
          const nextNo =
            args.outcome === 1
              ? args.isBuy
                ? curNo + quote.amountOut
                : Math.max(0, curNo - args.amountIn)
              : curNo;
          setPreviewHoldings((prev) => ({
            ...prev,
            [key]: {
              ...curHoldings,
              spot: {
                tag: ACCOUNT_TAGS.SPOT_POSITION,
                market: selectedMarket.pubkey,
                owner,
                yesSharesE6: BigInt(Math.round(nextYes * USDC_UNIT)),
                noSharesE6: BigInt(Math.round(nextNo * USDC_UNIT)),
                lpShares: curLp,
                shelteredDebtE6: curDebt,
                bump: 255,
              },
            },
          }));
          appendPreviewTape(key, {
            signature: '',
            slot: (devnetSlot ?? 348_925_000) + 1,
            ts: Number(nowSec),
            marketId: Number(m.marketId),
            kind: 'swap',
            sideLabel: `${args.isBuy ? 'BUY' : 'SELL'} ${args.outcome === 0 ? 'YES' : 'NO'}`,
            notionalUsd: args.isBuy ? args.amountIn : quote.amountOut + quote.feeUsdc,
            spotProb: quote.postProbYes,
            ewmaProb: Number(ewmaStep.ewmaMarkProbE9) / FP_SCALE_NUM,
            feeOrPnlUsd: -quote.feeUsdc,
            trader: owner.toBase58(),
          });
          pushLog({
            label: `Preview Swap (${sideStr})`,
            detail: `${m.symbol}: P ${(quote.preProbYes * 100).toFixed(2)}% → ${(quote.postProbYes * 100).toFixed(2)}% · Dyn Fee ${dynFeeBps} bps · EWMA ${(Number(ewmaStep.ewmaMarkProbE9) / 1e7).toFixed(2)}%`,
            status: 'simulated',
          });
          setDemoProgress((p) => ({
            ...p,
            step2Trade: { completed: true, detail: `${sideStr} (Preview)` },
          }));
        }
      } catch (err) {
        pushLog({ label: 'Swap Error', detail: (err as Error).message, status: 'error' });
      } finally {
        setBusyAction(null);
      }
    },
    [
      activePubkey,
      appendPreviewTape,
      devnetSlot,
      mode,
      onChainUser,
      previewHoldings,
      previewUsdcBalance,
      programId,
      pushLog,
      selectedMarket,
      sendSignedInstructions,
      solvency.paused,
      swapFeeBps,
    ],
  );

  const executeOpenPerp = useCallback(
    async (args: { direction: 0 | 1; collateralUsd: number; leverageX: number }) => {
      if (!selectedMarket || args.collateralUsd <= 0) return;
      setBusyAction('perp-open');
      try {
        const m = selectedMarket.account;
        const leverageBps = Math.round(args.leverageX * 10_000);
        const sideLabel = `${args.direction === 0 ? 'LONG' : 'SHORT'} ${args.leverageX.toFixed(1)}x`;
        const requestedCollateralE6 = BigInt(Math.round(args.collateralUsd * USDC_UNIT));
        const includeFaucet = mode === 'LIVE_DEVNET' && onChainUser === null;
        let collateralE6 = requestedCollateralE6;
        let wasFaucetCapped = false;
        if (includeFaucet) {
          // Mirror actions/src/handler.ts::capAtomicFaucetPerpCollateralE6 so collateral + fee <= 10,000 USDC
          const capped = capAtomicFaucetPerpCollateralE6(
            requestedCollateralE6,
            leverageBps,
            perpFeeBps,
            MAX_FAUCET_PER_CALL_E6,
          );
          if (capped.collateralE6 < MIN_PERP_COLLATERAL_E6) {
            throw new Error('Perp collateral after atomic-faucet fee cap is below minimum $1.00 USDC.');
          }
          collateralE6 = capped.collateralE6;
          wasFaucetCapped = capped.wasCapped;
        }
        const sizeE6 = (collateralE6 * BigInt(leverageBps)) / 10_000n;
        const isLong = args.direction === PerpDirection.LongYes;

        // Exact v2 risk-cap & non-polarity-flipping skew check (P0-02 parity)
        const riskCheck = validatePerpOpenRiskCaps(solvency, m, args.direction, sizeE6);
        if (!riskCheck.ok) {
          throw new Error(
            riskCheck.reason === 'ProtocolPaused'
              ? 'ProtocolPaused: new perp opens are halted unconditionally while paused.'
              : riskCheck.reason === 'AdlModeActive'
                ? 'AdlModeActive: skew-increasing or polarity-flipping opens are blocked during ADL.'
                : 'OiCapExceeded: exceeds 4×L gross OI, 2×L market skew, or global insurance skew cap.',
          );
        }

        const fillProbE9 = computeDualFillProb(
          m.lastProbE9,
          m.ewmaMarkProbE9,
          m.lActiveE6,
          isLong,
          riskCheck.increasesSkew,
          riskCheck.newSkewE6,
        );
        // 200 bps (2.0%) slippage tolerance bound clamped strictly in [MIN_PROB_E9_BIGINT, MAX_PROB_E9_BIGINT]
        const slippageBandE9 = 20_000_000n;
        const limitProbE9 = clampProbE9BigInt(
          isLong ? fillProbE9 + slippageBandE9 : fillProbE9 - slippageBandE9,
        );

        if (mode === 'LIVE_DEVNET') {
          if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
          const ixs = buildAtomicOnboardingInstructions({
            user: activePubkey,
            includeFaucet,
            faucetAmountE6: MAX_FAUCET_PER_CALL_E6,
            programId,
            trade: {
              kind: 'perp',
              marketPda: selectedMarket.pubkey,
              args: {
                direction: args.direction,
                collateralE6,
                leverageBps,
                limitProbE9,
              },
            },
          });
          const effectiveCollateralUsd = Number(collateralE6) / USDC_UNIT;
          const effectiveSizeUsd = Number(sizeE6) / USDC_UNIT;
          const sig = await sendSignedInstructions(
            ixs,
            includeFaucet ? `1-Sig Atomic Faucet + Perp (${sideLabel})` : `OpenPerp (${sideLabel})`,
            `${m.symbol}: $${effectiveCollateralUsd.toFixed(2)} margin → $${effectiveSizeUsd.toFixed(2)} size${wasFaucetCapped ? ' (capped for 10k faucet + fee)' : ''}`,
          );
          setDemoProgress((p) => ({
            ...p,
            step1Faucet: includeFaucet
              ? { completed: true, signature: sig, detail: 'Auto-bundled via 1-sig tx' }
              : p.step1Faucet,
            step2Trade: { completed: true, signature: sig, detail: `${sideLabel} on ${m.symbol}` },
          }));
        } else {
          if (selectedMarket.isExpired || selectedMarket.isResolved) {
            throw new Error('MarketExpired: new perp opens frozen at expiry (RT-A guard).');
          }
          const key = selectedMarket.pubkey.toBase58();
          const skewT = classifyPerpSkewTransition(m.longOiE6, m.shortOiE6, args.direction, sizeE6);
          const effectiveFeeBps = skewT.reducesSkew ? Math.floor(perpFeeBps / 2) : perpFeeBps;
          const openFeeUsd = (args.collateralUsd * args.leverageX * effectiveFeeBps) / 10_000;
          const totalDebit = args.collateralUsd + openFeeUsd;
          if (totalDebit > previewUsdcBalance) {
            throw new Error('Insufficient preview Test-USDC balance for collateral + open fee.');
          }
          const nowSec = BigInt(Math.floor(Date.now() / 1_000));
          const owner = activePubkey ?? Keypair.fromSeed(new Uint8Array(32).fill(99)).publicKey;
          const [perpPda, bump] = derivePerpPda(selectedMarket.pubkey, owner, programId);
          const pos: PerpPositionAccount = {
            tag: ACCOUNT_TAGS.PERP_POSITION,
            market: selectedMarket.pubkey,
            owner,
            isOpen: true,
            direction: args.direction,
            sizeE6,
            entryProbE9: fillProbE9,
            collateralE6,
            entryCumFundingE9: m.cumFundingE9,
            openedTs: nowSec,
            realizedPnlE6: 0n,
            partialLiqCount: 0,
            adlCount: 0,
            bump,
          };
          setPreviewUsdcBalance((b) => b - totalDebit);
          setPreviewInsuranceUsdc((ins) => ins + BigInt(Math.round(openFeeUsd * USDC_UNIT)));
          setPreviewMarkets((prev) =>
            prev.map((item) =>
              item.pubkey.toBase58() !== key
                ? item
                : {
                    ...item,
                    account: {
                      ...item.account,
                      longOiE6: skewT.newLongOiE6,
                      shortOiE6: skewT.newShortOiE6,
                      totalPerpTrades: item.account.totalPerpTrades + 1,
                      lastTradeTs: nowSec,
                    },
                  },
            ),
          );
          setPreviewHoldings((p) => ({
            ...p,
            [key]: { spot: p[key]?.spot ?? null, perp: pos },
          }));
          setPreviewPerps((list) => [
            { pubkey: perpPda, account: pos },
            ...list.filter((r) => r.pubkey.toBase58() !== perpPda.toBase58()),
          ]);
          appendPreviewTape(key, {
            signature: '',
            slot: (devnetSlot ?? 348_925_000) + 2,
            ts: Number(nowSec),
            marketId: Number(m.marketId),
            kind: 'perp',
            sideLabel: `OPEN ${isLong ? 'LONG' : 'SHORT'}`,
            notionalUsd: args.collateralUsd * args.leverageX,
            spotProb: Number(fillProbE9) / FP_SCALE_NUM,
            ewmaProb: Number(m.ewmaMarkProbE9) / FP_SCALE_NUM,
            feeOrPnlUsd: -openFeeUsd,
            trader: owner.toBase58(),
          });
          pushLog({
            label: `Preview Perp (${sideLabel})`,
            detail: `${m.symbol}: Dual-Price Fill ${(Number(fillProbE9) / 1e7).toFixed(2)}% vs EWMA ${(Number(m.ewmaMarkProbE9) / 1e7).toFixed(2)}% · Fee ${effectiveFeeBps} bps${skewT.reducesSkew ? ' (50% risk-reducing!)' : ''}`,
            status: 'simulated',
          });
          setDemoProgress((p) => ({
            ...p,
            step2Trade: { completed: true, detail: `${sideLabel} (Preview)` },
          }));
        }
      } catch (err) {
        pushLog({ label: 'OpenPerp Error', detail: (err as Error).message, status: 'error' });
      } finally {
        setBusyAction(null);
      }
    },
    [
      activePubkey,
      appendPreviewTape,
      devnetSlot,
      mode,
      onChainUser,
      perpFeeBps,
      previewUsdcBalance,
      programId,
      pushLog,
      selectedMarket,
      sendSignedInstructions,
      solvency,
    ],
  );

  const executeClosePerp = useCallback(async () => {
    if (!selectedMarket) return;
    setBusyAction('perp-close');
    try {
      if (mode === 'LIVE_DEVNET') {
        if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
        const ix = buildClosePerpIx(activePubkey, selectedMarket.pubkey, { minPayoutE6: 0n }, programId);
        await sendSignedInstructions([ix], 'ClosePerp', `Closed perp on ${selectedMarket.account.symbol}`);
      } else {
        const key = selectedMarket.pubkey.toBase58();
        const pos = previewHoldings[key]?.perp;
        if (!pos || !pos.isOpen) return;
        const m = selectedMarket.account;
        const metrics = computePerpMetrics(pos, m, maintBps, bountyBps);
        const closeFee = (metrics.sizeUsdc * perpFeeBps) / 10_000;
        const payout = Math.max(0, metrics.equityUsdc - closeFee);
        setPreviewUsdcBalance((b) => b + payout);
        setPreviewMarkets((prev) =>
          prev.map((item) =>
            item.pubkey.toBase58() !== key
              ? item
              : {
                  ...item,
                  account: {
                    ...item.account,
                    longOiE6:
                      pos.direction === PerpDirection.LongYes
                        ? item.account.longOiE6 > pos.sizeE6
                          ? item.account.longOiE6 - pos.sizeE6
                          : 0n
                        : item.account.longOiE6,
                    shortOiE6:
                      pos.direction === PerpDirection.ShortYes
                        ? item.account.shortOiE6 > pos.sizeE6
                          ? item.account.shortOiE6 - pos.sizeE6
                          : 0n
                        : item.account.shortOiE6,
                  },
                },
          ),
        );
        setPreviewHoldings((p) => ({ ...p, [key]: { spot: p[key]?.spot ?? null, perp: null } }));
        setPreviewPerps((list) =>
          list.filter(
            (r) =>
              !(
                r.account.market.toBase58() === key &&
                r.account.owner.toBase58() === pos.owner.toBase58()
              ),
          ),
        );
        pushLog({
          label: 'Preview ClosePerp',
          detail: `${m.symbol}: Settled $${payout.toFixed(2)} USDC (PnL ${metrics.netPnlUsdc >= 0 ? '+' : ''}$${metrics.netPnlUsdc.toFixed(2)})`,
          status: 'simulated',
        });
      }
    } catch (err) {
      pushLog({ label: 'ClosePerp Error', detail: (err as Error).message, status: 'error' });
    } finally {
      setBusyAction(null);
    }
  }, [
    activePubkey,
    bountyBps,
    maintBps,
    mode,
    perpFeeBps,
    previewHoldings,
    programId,
    pushLog,
    selectedMarket,
    sendSignedInstructions,
  ]);

  const executeLiquidity = useCallback(
    async (action: 'add' | 'remove', amount: number) => {
      if (!selectedMarket || amount <= 0) return;
      setBusyAction('lp');
      try {
        const m = selectedMarket.account;
        const key = selectedMarket.pubkey.toBase58();
        const curHold =
          (mode === 'LIVE_DEVNET' ? onChainHoldings[key] : previewHoldings[key]) ?? {
            spot: null,
            perp: null,
          };
        const pendingE6 = curHold.spot ? computePendingShelteredUsdc(curHold.spot, m) : 0n;
        const poolYesE6 = m.xYesE6 + m.shelteredYesE6;
        const poolNoE6 = m.yNoE6 + m.shelteredNoE6;
        const maxSideE6 = poolYesE6 > poolNoE6 ? poolYesE6 : poolNoE6;

        if (action === 'add' && solvency.paused) {
          throw new Error('ProtocolPaused: adding liquidity is halted while protocol is paused.');
        }

        // Exact P0-05 RemoveLiquidity OI-backing & pro-rata minUsdcOutE6 (* 98n / 100n) calculation
        let removeMetrics: {
          lpBurnE6: bigint;
          outX: bigint;
          outY: bigint;
          outShYes: bigint;
          outShNo: bigint;
          subLActive: bigint;
          subL0: bigint;
          mergedUsdcE6: bigint;
          remYesE6: bigint;
          remNoE6: bigint;
          totalUsdcOutE6: bigint;
          minUsdcOutE6: bigint;
        } | null = null;

        if (action === 'remove') {
          const lpBurnE6 = BigInt(Math.floor(amount * USDC_UNIT));
          if (lpBurnE6 <= 0n || m.totalLpShares <= 0n || lpBurnE6 >= m.totalLpShares) {
            throw new Error(
              'InsufficientLiquidity: LP burn must be > 0 and strictly below total market LP shares.',
            );
          }
          const subLActive = ceilDivBigInt(m.lActiveE6 * lpBurnE6, m.totalLpShares);
          const subL0 = ceilDivBigInt(m.l0E6 * lpBurnE6, m.totalLpShares);
          const lAfter = m.lActiveE6 > subLActive ? m.lActiveE6 - subLActive : 0n;
          const totalOi = m.longOiE6 + m.shortOiE6;
          const netSkew =
            m.longOiE6 >= m.shortOiE6 ? m.longOiE6 - m.shortOiE6 : m.shortOiE6 - m.longOiE6;
          const reqOi = ceilDivBigInt(totalOi, 4n);
          const reqSkew = ceilDivBigInt(netSkew, 2n);
          let minRequiredL = MIN_ACTIVE_L_E6;
          if (reqOi > minRequiredL) minRequiredL = reqOi;
          if (reqSkew > minRequiredL) minRequiredL = reqSkew;
          if (lAfter < minRequiredL) {
            throw new Error(
              `InsufficientLiquidity: open perp OI requires L_active >= $${(Number(minRequiredL) / USDC_UNIT).toFixed(2)} (post-burn L would be $${(Number(lAfter) / USDC_UNIT).toFixed(2)}).`,
            );
          }
          const outX = (m.xYesE6 * lpBurnE6) / m.totalLpShares;
          const outY = (m.yNoE6 * lpBurnE6) / m.totalLpShares;
          const outShYes = (m.shelteredYesE6 * lpBurnE6) / m.totalLpShares;
          const outShNo = (m.shelteredNoE6 * lpBurnE6) / m.totalLpShares;
          const totYes = outX + outShYes;
          const totNo = outY + outShNo;
          const mergedUsdcE6 = totYes < totNo ? totYes : totNo;
          const remYesE6 = totYes - mergedUsdcE6;
          const remNoE6 = totNo - mergedUsdcE6;
          const totalUsdcOutE6 = mergedUsdcE6 + pendingE6;
          const minUsdcOutE6 = (totalUsdcOutE6 * 98n) / 100n;
          removeMetrics = {
            lpBurnE6,
            outX,
            outY,
            outShYes,
            outShNo,
            subLActive: subLActive < m.lActiveE6 ? subLActive : m.lActiveE6,
            subL0: subL0 < m.l0E6 ? subL0 : m.l0E6,
            mergedUsdcE6,
            remYesE6,
            remNoE6,
            totalUsdcOutE6,
            minUsdcOutE6,
          };
        }

        if (mode === 'LIVE_DEVNET') {
          if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
          const depositE6 = BigInt(Math.round(amount * USDC_UNIT));
          const estMintedLpE6 =
            maxSideE6 > 0n && m.totalLpShares > 0n
              ? (m.totalLpShares * depositE6) / maxSideE6
              : 0n;
          const minLpShares = (estMintedLpE6 * 98n) / 100n;
          const ix =
            action === 'add'
              ? buildAddLiquidityIx(
                  activePubkey,
                  selectedMarket.pubkey,
                  {
                    usdcAmountE6: depositE6,
                    minLpShares,
                  },
                  programId,
                )
              : buildRemoveLiquidityIx(
                  activePubkey,
                  selectedMarket.pubkey,
                  {
                    lpSharesBurn: removeMetrics!.lpBurnE6,
                    minUsdcOutE6: removeMetrics!.minUsdcOutE6,
                  },
                  programId,
                );
          await sendSignedInstructions(
            [ix],
            action === 'add' ? 'AddLiquidity' : 'RemoveLiquidity',
            action === 'add'
              ? `${m.symbol}: +$${amount.toFixed(2)} USDC (min ${(Number(minLpShares) / USDC_UNIT).toFixed(2)} LP)`
              : `${m.symbol}: Burn ${amount.toFixed(2)} LP (min $${(Number(removeMetrics!.minUsdcOutE6) / USDC_UNIT).toFixed(2)} USDC)`,
          );
        } else {
          if (selectedMarket.isExpired || selectedMarket.isResolved) {
            throw new Error('MarketExpired: LP mutations are frozen post-expiry (harvest & claim remain open).');
          }
          const curLp = Number(curHold.spot?.lpShares ?? 0n) / USDC_UNIT;
          const totalLp = Number(m.totalLpShares) / USDC_UNIT;
          const activeVaultUsd = Math.max(
            1,
            (Number(m.vaultUsdcE6) - Number(m.shelteredUsdcE6)) / USDC_UNIT,
          );
          const owner = activePubkey ?? Keypair.fromSeed(new Uint8Array(32).fill(99)).publicKey;
          const pendingUsd = Number(pendingE6) / USDC_UNIT;

          if (action === 'add') {
            if (amount > previewUsdcBalance + pendingUsd) {
              throw new Error('Insufficient preview Test-USDC.');
            }
            const depositE6 = BigInt(Math.round(amount * USDC_UNIT));
            const mintedLpE6 =
              maxSideE6 > 0n && m.totalLpShares > 0n
                ? (m.totalLpShares * depositE6) / maxSideE6
                : depositE6;
            const mintedLp = Number(mintedLpE6) / USDC_UNIT;
            const scale = (activeVaultUsd + amount) / activeVaultUsd;
            const nextLpShares = (curHold.spot?.lpShares ?? 0n) + mintedLpE6;
            // Set shelteredDebtE6 = ceil(nextLpShares * acc / 2^40) -> zero pre-deposit harvest!
            const nextDebtE6 =
              (nextLpShares * m.accShelteredPerLpQ40 + ONE_Q40 - 1n) >> 40n;

            setPreviewUsdcBalance((b) => b + pendingUsd - amount);
            setPreviewMarkets((prev) =>
              prev.map((item) =>
                item.pubkey.toBase58() !== key
                  ? item
                  : {
                      ...item,
                      account: {
                        ...item.account,
                        l0E6: BigInt(Math.round(Number(item.account.l0E6) * scale)),
                        lActiveE6: BigInt(Math.round(Number(item.account.lActiveE6) * scale)),
                        xYesE6: BigInt(Math.round(Number(item.account.xYesE6) * scale)),
                        yNoE6: BigInt(Math.round(Number(item.account.yNoE6) * scale)),
                        shelteredUsdcE6:
                          item.account.shelteredUsdcE6 > pendingE6
                            ? item.account.shelteredUsdcE6 - pendingE6
                            : 0n,
                        vaultUsdcE6:
                          item.account.vaultUsdcE6 - pendingE6 + depositE6,
                        totalLpShares: item.account.totalLpShares + mintedLpE6,
                      },
                    },
              ),
            );
            setPreviewHoldings((p) => ({
              ...p,
              [key]: {
                ...curHold,
                spot: {
                  tag: ACCOUNT_TAGS.SPOT_POSITION,
                  market: selectedMarket.pubkey,
                  owner,
                  yesSharesE6: curHold.spot?.yesSharesE6 ?? 0n,
                  noSharesE6: curHold.spot?.noSharesE6 ?? 0n,
                  lpShares: nextLpShares,
                  shelteredDebtE6: nextDebtE6,
                  bump: 255,
                },
              },
            }));
            pushLog({
              label: 'Preview AddLiquidity (0-Dilution)',
              detail: `${m.symbol}: +$${amount.toFixed(2)} USDC → +${mintedLp.toFixed(2)} LP${pendingUsd > 0 ? ` (+$${pendingUsd.toFixed(2)} auto-harvested)` : ''}`,
              status: 'simulated',
            });
          } else {
            const rm = removeMetrics!;
            if (rm.lpBurnE6 > (curHold.spot?.lpShares ?? 0n)) {
              throw new Error(`Insufficient LP shares (owned ${curLp.toFixed(2)} / total ${totalLp.toFixed(2)}).`);
            }
            const nextLpShares = (curHold.spot?.lpShares ?? 0n) - rm.lpBurnE6;
            // Ceiling division mirrors AddLiquidity and Rust reset_sheltered_debt_ceil (P2-RES-05)
            const nextDebtE6 =
              nextLpShares === 0n
                ? 0n
                : (nextLpShares * m.accShelteredPerLpQ40 + ONE_Q40 - 1n) >> 40n;
            const totalOutUsd = Number(rm.totalUsdcOutE6) / USDC_UNIT;
            setPreviewUsdcBalance((b) => b + totalOutUsd);
            setPreviewMarkets((prev) =>
              prev.map((item) =>
                item.pubkey.toBase58() !== key
                  ? item
                  : {
                      ...item,
                      account: {
                        ...item.account,
                        xYesE6: item.account.xYesE6 - rm.outX,
                        yNoE6: item.account.yNoE6 - rm.outY,
                        shelteredYesE6: item.account.shelteredYesE6 - rm.outShYes,
                        shelteredNoE6: item.account.shelteredNoE6 - rm.outShNo,
                        lActiveE6: item.account.lActiveE6 - rm.subLActive,
                        l0E6: item.account.l0E6 - rm.subL0,
                        totalLpShares: item.account.totalLpShares - rm.lpBurnE6,
                        shelteredUsdcE6:
                          item.account.shelteredUsdcE6 > pendingE6
                            ? item.account.shelteredUsdcE6 - pendingE6
                            : 0n,
                        vaultUsdcE6:
                          item.account.vaultUsdcE6 > rm.totalUsdcOutE6
                            ? item.account.vaultUsdcE6 - rm.totalUsdcOutE6
                            : 0n,
                      },
                    },
              ),
            );
            setPreviewHoldings((p) => ({
              ...p,
              [key]: {
                ...curHold,
                spot: curHold.spot
                  ? {
                      ...curHold.spot,
                      yesSharesE6: curHold.spot.yesSharesE6 + rm.remYesE6,
                      noSharesE6: curHold.spot.noSharesE6 + rm.remNoE6,
                      lpShares: nextLpShares,
                      shelteredDebtE6: nextDebtE6,
                    }
                  : null,
              },
            }));
            pushLog({
              label: 'Preview RemoveLiquidity (OI-Guarded)',
              detail: `${m.symbol}: Burned ${amount.toFixed(2)} LP → +$${totalOutUsd.toFixed(2)} USDC (min 98% guard $${(Number(rm.minUsdcOutE6) / USDC_UNIT).toFixed(2)})`,
              status: 'simulated',
            });
          }
        }
      } catch (err) {
        pushLog({ label: 'Liquidity Error', detail: (err as Error).message, status: 'error' });
      } finally {
        setBusyAction(null);
      }
    },
    [
      activePubkey,
      mode,
      onChainHoldings,
      previewHoldings,
      previewUsdcBalance,
      programId,
      pushLog,
      selectedMarket,
      sendSignedInstructions,
      solvency.paused,
    ],
  );

  const executeHarvestSheltered = useCallback(async () => {
    if (!selectedMarket) return;
    setBusyAction('harvest');
    try {
      const m = selectedMarket.account;
      if (mode === 'LIVE_DEVNET') {
        if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
        const ix = buildHarvestShelteredUsdcIx(activePubkey, selectedMarket.pubkey, programId);
        const sig = await sendSignedInstructions(
          [ix],
          'HarvestShelteredUsdc',
          `${m.symbol}: Harvested Q40 MasterChef LP fees & LVR-sheltered USDC`,
        );
        setDemoProgress((p) => ({
          ...p,
          step3HarvestOrPyth: { completed: true, signature: sig, detail: 'Harvested LP yield on Devnet' },
        }));
      } else {
        const key = selectedMarket.pubkey.toBase58();
        const curHold = previewHoldings[key];
        if (!curHold?.spot) throw new Error('No LP position on this market yet.');
        const pendingE6 = computePendingShelteredUsdc(curHold.spot, m);
        if (pendingE6 <= 0n) throw new Error('No pending sheltered USDC to harvest right now.');
        const pendingUsd = Number(pendingE6) / USDC_UNIT;
        const newDebt = (curHold.spot.lpShares * m.accShelteredPerLpQ40) >> 40n;

        setPreviewUsdcBalance((b) => b + pendingUsd);
        setPreviewMarkets((prev) =>
          prev.map((item) =>
            item.pubkey.toBase58() !== key
              ? item
              : {
                  ...item,
                  account: {
                    ...item.account,
                    shelteredUsdcE6:
                      item.account.shelteredUsdcE6 > pendingE6
                        ? item.account.shelteredUsdcE6 - pendingE6
                        : 0n,
                    vaultUsdcE6:
                      item.account.vaultUsdcE6 > pendingE6
                        ? item.account.vaultUsdcE6 - pendingE6
                        : 0n,
                  },
                },
          ),
        );
        setPreviewHoldings((p) => ({
          ...p,
          [key]: {
            ...curHold,
            spot: {
              ...curHold.spot!,
              shelteredDebtE6: newDebt,
            },
          },
        }));
        pushLog({
          label: 'Preview HarvestShelteredUsdc',
          detail: `${m.symbol}: +$${pendingUsd.toFixed(2)} USDC withdrawn with ZERO price impact (curve L(t) intact)`,
          status: 'simulated',
        });
        setDemoProgress((p) => ({
          ...p,
          step3HarvestOrPyth: {
            completed: true,
            detail: `Harvested +$${pendingUsd.toFixed(2)} (Preview)`,
          },
        }));
      }
    } catch (err) {
      pushLog({ label: 'Harvest Error', detail: (err as Error).message, status: 'error' });
    } finally {
      setBusyAction(null);
    }
  }, [activePubkey, mode, previewHoldings, programId, pushLog, selectedMarket, sendSignedInstructions]);

  const executeMintMerge = useCallback(
    async (isMint: boolean, amountUsd: number) => {
      if (!selectedMarket || amountUsd <= 0) return;
      setBusyAction('mintmerge');
      try {
        const m = selectedMarket.account;
        if (mode === 'LIVE_DEVNET') {
          if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
          const ix = buildMintMergeCompleteSetIx(
            activePubkey,
            selectedMarket.pubkey,
            { isMint, amountE6: BigInt(Math.round(amountUsd * USDC_UNIT)) },
            programId,
          );
          await sendSignedInstructions(
            [ix],
            `MintMergeCompleteSet (${isMint ? 'Mint' : 'Merge'})`,
            `${m.symbol}: 0-bps ${isMint ? `${amountUsd.toFixed(2)} USDC → YES+NO` : `${amountUsd.toFixed(2)} YES+NO → USDC`}`,
          );
        } else {
          if (selectedMarket.isResolved) {
            throw new Error('Market already resolved. Use ClaimSettled to redeem winning shares.');
          }
          if (isMint && solvency.paused) {
            throw new Error('ProtocolPaused: Mint is halted while paused (Merge remains open).');
          }
          if (isMint && selectedMarket.isExpired) {
            throw new Error('MarketExpired: Mint is frozen post-expiry, but Merge remains open pre-resolution!');
          }
          const key = selectedMarket.pubkey.toBase58();
          const curHold = previewHoldings[key] ?? { spot: null, perp: null };
          const curYes = Number(curHold.spot?.yesSharesE6 ?? 0n) / USDC_UNIT;
          const curNo = Number(curHold.spot?.noSharesE6 ?? 0n) / USDC_UNIT;
          const owner = activePubkey ?? Keypair.fromSeed(new Uint8Array(32).fill(99)).publicKey;

          if (isMint) {
            if (amountUsd > previewUsdcBalance) throw new Error('Insufficient preview Test-USDC.');
            setPreviewUsdcBalance((b) => b - amountUsd);
            setPreviewHoldings((p) => ({
              ...p,
              [key]: {
                ...curHold,
                spot: {
                  tag: ACCOUNT_TAGS.SPOT_POSITION,
                  market: selectedMarket.pubkey,
                  owner,
                  yesSharesE6: BigInt(Math.round((curYes + amountUsd) * USDC_UNIT)),
                  noSharesE6: BigInt(Math.round((curNo + amountUsd) * USDC_UNIT)),
                  lpShares: curHold.spot?.lpShares ?? 0n,
                  shelteredDebtE6: curHold.spot?.shelteredDebtE6 ?? 0n,
                  bump: 255,
                },
              },
            }));
            pushLog({
              label: 'Preview Mint Complete Set (0 bps)',
              detail: `${m.symbol}: $${amountUsd.toFixed(2)} USDC → ${amountUsd.toFixed(2)} YES + ${amountUsd.toFixed(2)} NO`,
              status: 'simulated',
            });
          } else {
            const maxMerge = Math.min(curYes, curNo);
            if (amountUsd > maxMerge + 1e-6) {
              throw new Error(`Max mergeable complete sets is ${maxMerge.toFixed(2)} (min of YES & NO).`);
            }
            setPreviewUsdcBalance((b) => b + amountUsd);
            setPreviewHoldings((p) => ({
              ...p,
              [key]: {
                ...curHold,
                spot: curHold.spot
                  ? {
                      ...curHold.spot,
                      yesSharesE6: BigInt(Math.round(Math.max(0, curYes - amountUsd) * USDC_UNIT)),
                      noSharesE6: BigInt(Math.round(Math.max(0, curNo - amountUsd) * USDC_UNIT)),
                    }
                  : null,
              },
            }));
            pushLog({
              label: 'Preview Merge Complete Set (0 bps)',
              detail: `${m.symbol}: ${amountUsd.toFixed(2)} YES + ${amountUsd.toFixed(2)} NO → +$${amountUsd.toFixed(2)} USDC`,
              status: 'simulated',
            });
          }
        }
      } catch (err) {
        pushLog({ label: 'Mint/Merge Error', detail: (err as Error).message, status: 'error' });
      } finally {
        setBusyAction(null);
      }
    },
    [
      activePubkey,
      mode,
      previewHoldings,
      previewUsdcBalance,
      programId,
      pushLog,
      selectedMarket,
      sendSignedInstructions,
      solvency,
    ],
  );

  // 1-Click Atomic Complete-Set Arb (MintMergeCompleteSet + Sell unwanted leg) from Δ-Hedge Composer
  const executeCompleteSetArb = useCallback(
    async (args: { amountUsd: number; keepOutcome: 0 | 1 }) => {
      if (!selectedMarket || args.amountUsd <= 0) return;
      setBusyAction('arb-bundle');
      try {
        const m = selectedMarket.account;
        const sellOutcome: 0 | 1 = args.keepOutcome === 0 ? 1 : 0;
        const sellQuote = quoteSwap(
          Number(m.xYesE6) / USDC_UNIT,
          Number(m.yNoE6) / USDC_UNIT,
          Number(m.lActiveE6) / USDC_UNIT,
          false,
          sellOutcome,
          args.amountUsd,
          swapFeeBps,
        );

        if (mode === 'LIVE_DEVNET') {
          if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
          const ixs = buildCompleteSetArbInstructions({
            user: activePubkey,
            marketPda: selectedMarket.pubkey,
            amountE6: BigInt(Math.round(args.amountUsd * USDC_UNIT)),
            sellOutcome,
            minUsdcOutE6: BigInt(Math.round(sellQuote.amountOut * 0.98 * USDC_UNIT)),
            programId,
          });
          await sendSignedInstructions(
            ixs,
            'Atomic Complete-Set Arb (Mint + Sell)',
            `${m.symbol}: Minted $${args.amountUsd.toFixed(0)} sets & sold ${sellOutcome === 0 ? 'YES' : 'NO'} leg for $${sellQuote.amountOut.toFixed(2)} (Net cost $${(args.amountUsd - sellQuote.amountOut).toFixed(2)})`,
          );
        } else {
          if (solvency.paused) {
            throw new Error('ProtocolPaused: complete-set arb minting is halted while protocol is paused.');
          }
          if (selectedMarket.isExpired || selectedMarket.isResolved) {
            throw new Error('MarketExpired: complete-set arb minting is frozen at expiry.');
          }
          const netCost = Math.max(0, args.amountUsd - sellQuote.amountOut);
          if (args.amountUsd > previewUsdcBalance) {
            throw new Error('Insufficient preview Test-USDC for complete-set mint.');
          }
          const key = selectedMarket.pubkey.toBase58();
          const curHold = previewHoldings[key] ?? { spot: null, perp: null };
          const curYes = Number(curHold.spot?.yesSharesE6 ?? 0n) / USDC_UNIT;
          const curNo = Number(curHold.spot?.noSharesE6 ?? 0n) / USDC_UNIT;
          const owner = activePubkey ?? Keypair.fromSeed(new Uint8Array(32).fill(99)).publicKey;

          setPreviewUsdcBalance((b) => b - netCost);
          setPreviewMarkets((prev) =>
            prev.map((item) =>
              item.pubkey.toBase58() !== key
                ? item
                : {
                    ...item,
                    account: {
                      ...item.account,
                      xYesE6: BigInt(Math.round(sellQuote.xYesNew * USDC_UNIT)),
                      yNoE6: BigInt(Math.round(sellQuote.yNoNew * USDC_UNIT)),
                      lastProbE9: BigInt(Math.round(sellQuote.postProbYes * FP_SCALE_NUM)),
                      totalSwaps: item.account.totalSwaps + 1,
                    },
                  },
            ),
          );
          setPreviewHoldings((p) => ({
            ...p,
            [key]: {
              ...curHold,
              spot: {
                tag: ACCOUNT_TAGS.SPOT_POSITION,
                market: selectedMarket.pubkey,
                owner,
                yesSharesE6: BigInt(
                  Math.round((curYes + (args.keepOutcome === 0 ? args.amountUsd : 0)) * USDC_UNIT),
                ),
                noSharesE6: BigInt(
                  Math.round((curNo + (args.keepOutcome === 1 ? args.amountUsd : 0)) * USDC_UNIT),
                ),
                lpShares: curHold.spot?.lpShares ?? 0n,
                shelteredDebtE6: curHold.spot?.shelteredDebtE6 ?? 0n,
                bump: 255,
              },
            },
          }));
          pushLog({
            label: 'Preview Atomic Complete-Set Arb',
            detail: `${m.symbol}: Mint $${args.amountUsd.toFixed(0)} + Sell ${sellOutcome === 0 ? 'YES' : 'NO'} → Kept ${args.amountUsd.toFixed(0)} ${args.keepOutcome === 0 ? 'YES' : 'NO'} for $${netCost.toFixed(2)} net`,
            status: 'simulated',
          });
        }
      } catch (err) {
        pushLog({ label: 'Complete-Set Arb Error', detail: (err as Error).message, status: 'error' });
      } finally {
        setBusyAction(null);
      }
    },
    [
      activePubkey,
      mode,
      previewHoldings,
      previewUsdcBalance,
      programId,
      pushLog,
      selectedMarket,
      sendSignedInstructions,
      solvency.paused,
      swapFeeBps,
    ],
  );

  const executeCrankOracle = useCallback(async () => {
    if (!selectedMarket) return;
    setBusyAction('crank');
    try {
      const m = selectedMarket.account;
      const spotE6 = BigInt(Math.round(selectedMarket.dislocation.spot * USDC_UNIT));
      const fairProbE9 = BigInt(Math.round(selectedMarket.dislocation.fairProb * FP_SCALE_NUM));
      const pythEntry = findPythFeedById(m.pythFeedId);
      const pythPda = pythEntry ? new PublicKey(pythEntry.devnetPda) : undefined;

      if (mode === 'LIVE_DEVNET') {
        if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
        const ix = buildCrankFundingAndOracleIx(
          activePubkey,
          selectedMarket.pubkey,
          { oracleSpotE6: spotE6, oracleFairProbE9: fairProbE9 },
          { programId, pythPriceUpdate: pythPda },
        );
        await sendSignedInstructions(
          [ix],
          'CrankFundingAndOracle',
          `${m.symbol}: Synced EWMA/Funding + Spot $${selectedMarket.dislocation.spot.toFixed(2)}, BS Fair ${(selectedMarket.dislocation.fairProb * 100).toFixed(2)}%`,
        );
      } else {
        const key = selectedMarket.pubkey.toBase58();
        const nowSec = BigInt(Math.floor(Date.now() / 1_000));
        const ewmaNext = computeEwmaMarkProb(
          m.lastProbE9,
          m.ewmaMarkProbE9,
          m.lastMarkTs,
          m.expiryTs,
          nowSec,
          m.ewmaHalfLifeSecs,
          m.maxMarkVelE9PerSec,
        );
        setPreviewMarkets((prev) =>
          prev.map((item) =>
            item.pubkey.toBase58() !== key
              ? item
              : {
                  ...item,
                  account: {
                    ...item.account,
                    oracleSpotE6: spotE6,
                    oracleFairProbE9: fairProbE9,
                    oracleUpdatedTs: nowSec,
                    lastFundingTs: nowSec < item.account.expiryTs ? nowSec : item.account.expiryTs,
                    ewmaMarkProbE9: ewmaNext.ewmaMarkProbE9,
                    lastMarkTs: ewmaNext.lastMarkTs,
                  },
                },
          ),
        );
        pushLog({
          label: 'Preview CrankFundingAndOracle',
          detail: `${m.symbol}: Advanced EWMA → ${(Number(ewmaNext.ewmaMarkProbE9) / 1e7).toFixed(2)}% & synced BS Fair ${(selectedMarket.dislocation.fairProb * 100).toFixed(2)}%`,
          status: 'simulated',
        });
      }
    } catch (err) {
      pushLog({ label: 'Crank Error', detail: (err as Error).message, status: 'error' });
    } finally {
      setBusyAction(null);
    }
  }, [activePubkey, mode, programId, pushLog, selectedMarket, sendSignedInstructions]);

  const executeLiquidate = useCallback(
    async (entry: RadarPerpEntry) => {
      setBusyAction(`liq-${entry.pubkey.toBase58()}`);
      try {
        const plan = entry.liquidationPlan;
        const planLabel = entry.isResolvedSweepable
          ? 'SweepResolvedPerp'
          : plan.kind === 'Partial'
            ? 'Partial LiquidatePerp'
            : 'Full LiquidatePerp';

        if (mode === 'LIVE_DEVNET') {
          if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
          const ix = buildLiquidatePerpIx(
            activePubkey,
            entry.marketPubkey,
            entry.pubkey,
            programId,
          );
          const bountyDisp =
            plan.kind === 'Partial' || plan.kind === 'Full'
              ? Number(plan.bountyE6) / USDC_UNIT
              : entry.metrics.estimatedKeeperBountyUsdc;
          await sendSignedInstructions(
            [ix],
            `${planLabel} (+$${bountyDisp.toFixed(2)})`,
            `${entry.marketSymbol}: ${planLabel} on ${entry.account.owner.toBase58().slice(0, 6)}…`,
          );
        } else {
          const marketKey = entry.marketPubkey.toBase58();
          const nowSec = Math.floor(Date.now() / 1_000);

          if (entry.isResolvedSweepable) {
            const bountyUsd = Math.min(25, (Number(entry.account.collateralE6) / USDC_UNIT) * 0.02);
            setPreviewPerps((prev) =>
              prev.filter((r) => r.pubkey.toBase58() !== entry.pubkey.toBase58()),
            );
            setPreviewUsdcBalance((b) => b + bountyUsd);
            pushLog({
              label: 'Preview SweepResolvedPerp',
              detail: `${entry.marketSymbol}: Swept resolved losing perp (+$${bountyUsd.toFixed(2)} keeper bounty)`,
              status: 'simulated',
            });
          } else if (plan.kind === 'Partial') {
            const bountyUsd = Number(plan.bountyE6) / USDC_UNIT;
            const closeUsd = Number(plan.closeSizeE6) / USDC_UNIT;
            const remUsd = Number(plan.remainingSizeE6) / USDC_UNIT;
            const postMarginPct =
              plan.remainingSizeE6 > 0n
                ? (Number(plan.postEquityE6) / Number(plan.remainingSizeE6)) * 100
                : 12;

            setPreviewPerps((prev) =>
              prev.map((r) =>
                r.pubkey.toBase58() !== entry.pubkey.toBase58()
                  ? r
                  : {
                      ...r,
                      account: {
                        ...r.account,
                        sizeE6: plan.remainingSizeE6,
                        collateralE6: plan.newCollateralE6,
                        realizedPnlE6: r.account.realizedPnlE6 + plan.chunkPnlE6,
                        partialLiqCount: r.account.partialLiqCount + 1,
                      },
                    },
              ),
            );
            setPreviewUsdcBalance((b) => b + bountyUsd);
            setPreviewInsuranceUsdc((ins) => ins + plan.insPenaltyE6);
            appendPreviewTape(marketKey, {
              signature: '',
              slot: (devnetSlot ?? 348_925_000) + 3,
              ts: nowSec,
              marketId: Number(entry.marketId),
              kind: 'perp',
              sideLabel: `PARTIAL LIQ ${entry.account.direction === 0 ? 'LONG' : 'SHORT'}`,
              notionalUsd: closeUsd,
              spotProb: entry.metrics.markProb,
              ewmaProb: entry.metrics.markProb,
              feeOrPnlUsd: bountyUsd,
              trader: entry.account.owner.toBase58(),
            });
            pushLog({
              label: `Preview Closed-Form Partial Liq (+$${bountyUsd.toFixed(2)})`,
              detail: `${entry.marketSymbol}: Closed dS=$${closeUsd.toFixed(0)} → Remaining $${remUsd.toFixed(0)} restored to ${postMarginPct.toFixed(1)}% margin (0-drift conservation!)`,
              status: 'simulated',
            });
          } else if (plan.kind === 'Full') {
            const bountyUsd = Number(plan.bountyE6) / USDC_UNIT;
            setPreviewPerps((prev) =>
              prev.filter((r) => r.pubkey.toBase58() !== entry.pubkey.toBase58()),
            );
            setPreviewUsdcBalance((b) => b + bountyUsd);
            setPreviewInsuranceUsdc((ins) => ins + plan.toInsuranceE6);
            if (plan.badDebtE6 > 0n) {
              setPreviewBadDebtE6((bd) => bd + plan.badDebtE6);
            }
            appendPreviewTape(marketKey, {
              signature: '',
              slot: (devnetSlot ?? 348_925_000) + 4,
              ts: nowSec,
              marketId: Number(entry.marketId),
              kind: 'perp',
              sideLabel: `FULL LIQ ${entry.account.direction === 0 ? 'LONG' : 'SHORT'}`,
              notionalUsd: Number(plan.closeSizeE6) / USDC_UNIT,
              spotProb: entry.metrics.markProb,
              ewmaProb: entry.metrics.markProb,
              feeOrPnlUsd: bountyUsd,
              trader: entry.account.owner.toBase58(),
            });
            pushLog({
              label: `Preview Full LiquidatePerp (+$${bountyUsd.toFixed(2)})`,
              detail: `${entry.marketSymbol}: Equity breached critical floor — closed 100% for +$${bountyUsd.toFixed(2)} bounty`,
              status: 'simulated',
            });
          }
        }
      } catch (err) {
        pushLog({ label: 'LiquidatePerp Error', detail: (err as Error).message, status: 'error' });
      } finally {
        setBusyAction(null);
      }
    },
    [activePubkey, appendPreviewTape, devnetSlot, mode, programId, pushLog, sendSignedInstructions],
  );

  const executeAdlDeleverage = useCallback(
    async (entry: RadarPerpEntry) => {
      setBusyAction(`adl-${entry.pubkey.toBase58()}`);
      try {
        if (mode === 'LIVE_DEVNET') {
          if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
          const ix = buildAdlDeleveragePerpIx(
            activePubkey,
            entry.marketPubkey,
            entry.account.owner,
            programId,
          );
          await sendSignedInstructions(
            [ix],
            'AdlDeleveragePerp',
            `${entry.marketSymbol}: O(1) ADL deleveraged ${entry.account.owner.toBase58().slice(0, 6)}…`,
          );
        } else {
          setPreviewPerps((prev) =>
            prev.map((r) =>
              r.pubkey.toBase58() !== entry.pubkey.toBase58()
                ? r
                : {
                    ...r,
                    account: {
                      ...r.account,
                      sizeE6: r.account.sizeE6 / 2n,
                      adlCount: r.account.adlCount + 1,
                    },
                  },
            ),
          );
          pushLog({
            label: 'Preview AdlDeleveragePerp (O(1))',
            detail: `${entry.marketSymbol}: Deleveraged profitable counter-position by 50%`,
            status: 'simulated',
          });
        }
      } catch (err) {
        pushLog({ label: 'ADL Error', detail: (err as Error).message, status: 'error' });
      } finally {
        setBusyAction(null);
      }
    },
    [activePubkey, mode, programId, pushLog, sendSignedInstructions],
  );

  const executeResolvePyth = useCallback(
    async (market: TerminalMarket) => {
      setBusyAction(`pyth-${market.pubkey.toBase58()}`);
      try {
        const pythEntry = findPythFeedById(market.account.pythFeedId);
        if (!pythEntry) {
          throw new Error('Market does not have a registered SOL/BTC/ETH Pyth feed ID.');
        }
        const pythPda = new PublicKey(pythEntry.devnetPda);

        if (mode === 'LIVE_DEVNET') {
          if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
          if (market.account.status !== MarketStatus.Active) {
            throw new Error(`${market.account.symbol} is already settled on-chain.`);
          }

          // P1-RES-01C: Pre-validate shard-0 Pyth account against on-chain Clock before signing
          // so users never submit wasted Custom(6041) reverts during the Tier-1 crossing window.
          const [clockInfo, pythInfo] = await connection.getMultipleAccountsInfo(
            [SYSVAR_CLOCK_PUBKEY, pythPda],
            'confirmed',
          );
          let nowTs = BigInt(Math.floor(Date.now() / 1_000));
          if (clockInfo && clockInfo.data.length >= 40) {
            const view = new DataView(
              clockInfo.data.buffer,
              clockInfo.data.byteOffset,
              clockInfo.data.byteLength,
            );
            nowTs = view.getBigInt64(32, true);
          }
          if (
            !pythInfo ||
            !pythInfo.owner.equals(PYTH_RECEIVER_PUBKEY) ||
            pythInfo.data.length < PRICE_UPDATE_V2_MIN_LEN
          ) {
            throw new Error(
              `Pyth shard-0 account (${pythPda.toBase58().slice(0, 8)}…) is missing or not owned by Pyth Receiver; aborted before signing.`,
            );
          }

          const verifiedPyth = parseVerifiedPythPrice(
            new Uint8Array(pythInfo.data),
            market.account.pythFeedId,
            nowTs,
          );
          const windowCheck = validatePythSettlementWindow(
            verifiedPyth.publishTime,
            verifiedPyth.prevPublishTime,
            market.account.expiryTs,
            nowTs,
          );
          if (!windowCheck.ok) {
            const expiryTs = market.account.expiryTs;
            const tier1EndTs = expiryTs + SETTLEMENT_TIER1_WINDOW_SECS;
            const secsUntilExpiry = expiryTs > nowTs ? Number(expiryTs - nowTs) : 0;
            const secsUntilTier2 = tier1EndTs > nowTs ? Number(tier1EndTs - nowTs) : 0;
            if (windowCheck.reason === 'MarketNotExpired') {
              throw new Error(
                `MarketNotExpired: ${market.account.symbol} expires in ${secsUntilExpiry}s (aborted pre-sign).`,
              );
            }
            if (windowCheck.reason === 'InvalidSettlementWindow' && secsUntilTier2 > 0) {
              throw new Error(
                `Pyth Tier-1 crossing required (Custom 6041 avoided): shard-0 tick (prev=${verifiedPyth.prevPublishTime.toString()}, pub=${verifiedPyth.publishTime.toString()}) did not cross expiry=${expiryTs.toString()}. Wait ${secsUntilTier2}s for Tier-2 fresh-live fallback (expiry + ${SETTLEMENT_TIER1_WINDOW_SECS.toString()}s) or post the expiry-crossing Hermes VAA.`,
              );
            }
            if (windowCheck.reason === 'OraclePriceStale') {
              const ageSecs =
                nowTs > verifiedPyth.publishTime ? Number(nowTs - verifiedPyth.publishTime) : 0;
              throw new Error(
                `OraclePriceStale (pre-check): shard-0 Pyth price is ${ageSecs}s old (Tier-2 requires <= 30s live tick or expiry-crossing update). Retry on the next Pyth push tick.`,
              );
            }
            throw new Error(
              `Pyth settlement window not satisfied (${windowCheck.reason ?? 'InvalidSettlementWindow'}; secsUntilTier2=${secsUntilTier2}s, prev=${verifiedPyth.prevPublishTime.toString()}, pub=${verifiedPyth.publishTime.toString()}, exp=${expiryTs.toString()}, now=${nowTs.toString()}). Aborted pre-sign.`,
            );
          }

          const ix = buildResolveMarketPythIx(activePubkey, market.pubkey, pythPda, programId);
          const sig = await sendSignedInstructions(
            [ix],
            'ResolveMarketPyth (Trustless)',
            `${market.account.symbol}: Settled permissionlessly via Pyth PriceUpdateV2 Tier-${windowCheck.tier ?? 1} (${pythEntry.symbol} = $${verifiedPyth.priceUsd.toFixed(2)})`,
          );
          setDemoProgress((p) => ({
            ...p,
            step3HarvestOrPyth: {
              completed: true,
              signature: sig,
              detail: `Pyth-settled ${market.account.symbol}`,
            },
          }));
        } else {
          const strikeUsd = Number(market.account.strikePriceE6) / USDC_UNIT;
          const settledSpotUsd =
            market.pythPrice && market.pythPrice.priceUsd > 0
              ? market.pythPrice.priceUsd
              : market.dislocation.spot;
          const settledConfE6 =
            market.pythPrice && market.pythPrice.confE6 > 0n
              ? market.pythPrice.confE6
              : BigInt(Math.round(settledSpotUsd * 0.0005 * USDC_UNIT));
          const pythSlot =
            market.pythPrice && market.pythPrice.postedSlot > 0n
              ? market.pythPrice.postedSlot
              : BigInt(devnetSlot ?? 348_925_120);
          const outcome =
            settledSpotUsd >= strikeUsd ? MarketStatus.ResolvedYes : MarketStatus.ResolvedNo;
          const finalProbE9 = outcome === MarketStatus.ResolvedYes ? FP_SCALE : 0n;
          const bountyUsd = Number(market.account.settlementBountyE6) / USDC_UNIT;
          const key = market.pubkey.toBase58();

          setPreviewMarkets((prev) =>
            prev.map((item) =>
              item.pubkey.toBase58() !== key
                ? item
                : {
                    ...item,
                    account: {
                      ...item.account,
                      status: outcome,
                      lastProbE9: finalProbE9,
                      ewmaMarkProbE9: finalProbE9,
                      oracleSpotE6: BigInt(Math.round(settledSpotUsd * USDC_UNIT)),
                      settledPythConfE6: settledConfE6,
                      settledPythSlot: pythSlot,
                      settlementBountyE6: 0n,
                    },
                  },
            ),
          );
          if (bountyUsd > 0) {
            setPreviewUsdcBalance((b) => b + bountyUsd);
          }
          appendPreviewTape(key, {
            signature: '',
            slot: Number(pythSlot),
            ts: Math.floor(Date.now() / 1_000),
            marketId: Number(market.account.marketId),
            kind: 'resolve',
            sideLabel: `PYTH ${outcome === MarketStatus.ResolvedYes ? 'YES' : 'NO'}`,
            notionalUsd: settledSpotUsd,
            spotProb: outcome === MarketStatus.ResolvedYes ? 1 : 0,
            ewmaProb: outcome === MarketStatus.ResolvedYes ? 1 : 0,
            feeOrPnlUsd: bountyUsd,
          });
          pushLog({
            label: `Preview ResolveMarketPyth (${outcome === MarketStatus.ResolvedYes ? 'YES' : 'NO'})`,
            detail: `${market.account.symbol}: Pyth ${pythEntry.symbol} = $${settledSpotUsd.toFixed(2)} vs Strike $${strikeUsd.toFixed(2)} (slot ${pythSlot.toString()}, +$${bountyUsd.toFixed(2)} bounty)`,
            status: 'simulated',
          });
          setDemoProgress((p) => ({
            ...p,
            step3HarvestOrPyth: {
              completed: true,
              detail: `Pyth Settled ${outcome === MarketStatus.ResolvedYes ? 'YES' : 'NO'} (Preview)`,
            },
          }));
        }
      } catch (err) {
        pushLog({ label: 'Pyth Resolve Error', detail: (err as Error).message, status: 'error' });
      } finally {
        setBusyAction(null);
      }
    },
    [activePubkey, appendPreviewTape, connection, devnetSlot, mode, programId, pushLog, sendSignedInstructions],
  );

  const executeClaimSettled = useCallback(async () => {
    if (!selectedMarket || !selectedMarket.isResolved) return;
    setBusyAction('claim');
    try {
      const m = selectedMarket.account;
      if (mode === 'LIVE_DEVNET') {
        if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
        const ix = buildClaimSettledIx(
          activePubkey,
          selectedMarket.pubkey,
          Boolean(activeHoldings.perp),
          programId,
        );
        await sendSignedInstructions([ix], 'ClaimSettled', `Redeemed winning positions on ${m.symbol}`);
      } else {
        const key = selectedMarket.pubkey.toBase58();
        const curHold = previewHoldings[key];
        const winSharesE6 =
          m.status === MarketStatus.ResolvedYes
            ? curHold?.spot?.yesSharesE6 ?? 0n
            : curHold?.spot?.noSharesE6 ?? 0n;
        const payoutUsd = Number(winSharesE6) / USDC_UNIT;
        setPreviewUsdcBalance((b) => b + payoutUsd);
        setPreviewHoldings((p) => ({
          ...p,
          [key]: { spot: null, perp: null },
        }));
        pushLog({
          label: 'Preview ClaimSettled',
          detail: `${m.symbol}: Redeemed $${payoutUsd.toFixed(2)} USDC from winning shares`,
          status: 'simulated',
        });
      }
    } catch (err) {
      pushLog({ label: 'ClaimSettled Error', detail: (err as Error).message, status: 'error' });
    } finally {
      setBusyAction(null);
    }
  }, [
    activeHoldings.perp,
    activePubkey,
    mode,
    previewHoldings,
    programId,
    pushLog,
    selectedMarket,
    sendSignedInstructions,
  ]);

  const markDemoBlinkShared = useCallback(() => {
    setDemoProgress((p) => ({
      ...p,
      step3HarvestOrPyth: p.step3HarvestOrPyth.completed
        ? p.step3HarvestOrPyth
        : { completed: true, detail: 'Blink / Trade Link copied' },
    }));
  }, []);

  return {
    programId,
    mode,
    config,
    solvency,
    devnetSlot,
    feeds,
    pythPrices,
    feedsLoading,
    feedsError,
    feedsUpdatedAt,
    refreshFeeds,
    refreshOnChain,
    markets,
    selectedMarket,
    selectedMarketId,
    setSelectedMarketId,
    activeMarketTape,
    orderPrefill,
    applyPrefill,
    referenceNotionalUsd,
    setReferenceNotionalUsd,
    radarPerps,
    activeHoldings,
    needsAtomicOnboarding,
    walletKind,
    activePubkey,
    activeWalletLabel,
    burner,
    solBalance,
    usdcBalance,
    swapFeeBps,
    perpFeeBps,
    maintBps,
    bountyBps,
    targetPartialMarginBps,
    busyAction,
    airdropNotice,
    setAirdropNotice,
    txLog,
    demoProgress,
    markDemoBlinkShared,
    requestDevnetAirdrop,
    claimTestUsdc,
    executeSwap,
    executeOpenPerp,
    executeClosePerp,
    executeLiquidity,
    executeHarvestSheltered,
    executeMintMerge,
    executeCompleteSetArb,
    executeCrankOracle,
    executeLiquidate,
    executeAdlDeleverage,
    executeResolvePyth,
    executeClaimSettled,
  };
}
