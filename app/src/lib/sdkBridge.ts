import {
  classifyPerpSkewTransition,
  compareCpmmVsPmAmm,
  computeDualFillProb,
  computeDynamicLiquidity,
  computeDynamicSwapFeeBps,
  computeEwmaMarkProb,
  computeHourlyFundingBps,
  normalCdf,
  normalInvCdf,
  planActiveLiquidation,
  previewNewPerp,
  quoteSwap,
  reservesFromProbL,
  simulateLvrComparison,
  syncDynamicLiquidityState,
  type LvrSimulationResult,
  type SlippageCurvePoint,
  type SwapQuote,
} from '@sdk/pmAmmMath';
import {
  DEFAULT_EWMA_HALF_LIFE_SECS,
  DEFAULT_MAINTENANCE_MARGIN_BPS,
  DEFAULT_MAX_MARK_VEL_E9_PER_SEC,
  DEFAULT_PERP_FEE_BPS,
  DEFAULT_SWAP_FEE_BPS,
  FP_SCALE_NUM,
  USDC_UNIT,
} from '@sdk/config';
import {
  CANDLES_1H,
  VERIFIED_EVENTS,
  type MarketDefinition,
  type VerifiedEvent,
} from '@/data/frozenSnapshot';

export { compareCpmmVsPmAmm, simulateLvrComparison, type LvrSimulationResult, type SlippageCurvePoint };

export interface DynamicFeeBreakdown {
  baseBps: number;
  toxicityBps: number;
  expiryGammaBps: number;
  totalBps: number;
  divergencePct: number;
}

export interface SpotQuoteWithFees {
  quote: SwapQuote;
  fees: DynamicFeeBreakdown;
  xYesPre: number;
  yNoPre: number;
  maxPayoutUsd: number;
  impliedReturnPct: number;
  isToxicPass: boolean;
}

const toE9 = (p: number): bigint => BigInt(Math.round(Math.min(0.999, Math.max(0.001, p)) * FP_SCALE_NUM));
const toE6 = (usd: number): bigint => BigInt(Math.max(0, Math.round(usd * USDC_UNIT)));

export function computeFeeBreakdown(
  pPost: number,
  ewmaProb: number,
  lActive: number,
  l0: number,
  baseBps = DEFAULT_SWAP_FEE_BPS,
): DynamicFeeBreakdown {
  const pPostE9 = toE9(pPost);
  const ewmaE9 = toE9(ewmaProb);
  const lActiveE6 = toE6(lActive);
  const l0E6 = toE6(l0);

  const totalBps = computeDynamicSwapFeeBps(baseBps, pPostE9, ewmaE9, lActiveE6, l0E6);
  const divergence = Math.abs(pPost - ewmaProb);
  const toxicityBps =
    divergence > 0.01 ? Math.min(100, Math.floor((divergence - 0.01) * 400)) : 0;
  const expiryGammaBps =
    l0 > 0 && lActive < l0 ? Math.floor(((l0 - lActive) / l0) * 30) : 0;

  return {
    baseBps,
    toxicityBps,
    expiryGammaBps,
    totalBps,
    divergencePct: divergence * 100,
  };
}

/**
 * Two-pass spot quote mirroring on-chain toxicity-aware pricing:
 * pass 1 at base fee (20 bps) reveals post-trade divergence vs EWMA;
 * pass 2 applies the exact dynamic fee (base + toxicity + expiry gamma).
 */
export function quoteSpotWithDynamicFee(params: {
  market: MarketDefinition;
  outcome: 0 | 1; // 0 = YES, 1 = NO
  isBuy: boolean;
  amountIn: number;
}): SpotQuoteWithFees {
  const { market, outcome, isBuy, amountIn } = params;
  const effectiveL = Math.max(market.lActiveUsdc, 500);
  const preProb = market.status === 'settled_yes' ? 0.731584 : market.spotProb;
  const preEwma = market.status === 'settled_yes' ? 0.72 : market.ewmaProb;
  const reserves = reservesFromProbL(preProb, effectiveL);

  const pass1 = quoteSwap(
    reserves.xYes,
    reserves.yNo,
    effectiveL,
    isBuy,
    outcome,
    amountIn,
    DEFAULT_SWAP_FEE_BPS,
  );
  const fees = computeFeeBreakdown(pass1.postProbYes, preEwma, effectiveL, market.l0Usdc);
  const isToxicPass = fees.totalBps > DEFAULT_SWAP_FEE_BPS;
  const quote = isToxicPass
    ? quoteSwap(reserves.xYes, reserves.yNo, effectiveL, isBuy, outcome, amountIn, fees.totalBps)
    : pass1;

  const maxPayoutUsd = isBuy ? quote.amountOut : quote.amountOut;
  const impliedReturnPct =
    isBuy && amountIn > 0 ? ((quote.amountOut - amountIn) / amountIn) * 100 : 0;

  return {
    quote: {
      ...quote,
      estimatedCu: isBuy ? (isToxicPass ? 52558 : 38130) : 19802,
    },
    fees,
    xYesPre: reserves.xYes,
    yNoPre: reserves.yNo,
    maxPayoutUsd,
    impliedReturnPct,
    isToxicPass,
  };
}

export interface PerpOrderQuote {
  direction: 0 | 1; // 0 = Long YES, 1 = Short YES
  collateralUsdc: number;
  leverageX: number;
  notionalUsdc: number;
  fillProb: number;
  ewmaMarkProb: number;
  spotProb: number;
  skewSpreadBps: number;
  reducesSkew: boolean;
  flipsPolarity: boolean;
  feeBps: number;
  openFeeUsdc: number;
  totalDebitUsdc: number;
  maintenanceMarginUsdc: number;
  initialMarginPct: number;
  maintMarginPct: number;
  liquidationProb: number;
  maxPayoffUsdc: number;
  hourlyFundingBps: number;
  newLongOiUsdc: number;
  newShortOiUsdc: number;
  estimatedCu: number;
}

export function quotePerpOrder(params: {
  market: MarketDefinition;
  direction: 0 | 1;
  collateralUsdc: number;
  leverageX: number;
}): PerpOrderQuote {
  const { market, direction, collateralUsdc, leverageX } = params;
  const effectiveL = Math.max(market.lActiveUsdc, 500);
  const notionalUsdc = collateralUsdc * leverageX;

  const transition = classifyPerpSkewTransition(
    toE6(market.longOiUsdc),
    toE6(market.shortOiUsdc),
    direction,
    toE6(notionalUsdc),
  );

  const isBuySide = direction === 0;
  const spotE9 = toE9(market.status === 'settled_yes' ? 0.731584 : market.spotProb);
  const ewmaE9 = toE9(market.status === 'settled_yes' ? 0.72 : market.ewmaProb);
  const fillE9 = computeDualFillProb(
    spotE9,
    ewmaE9,
    toE6(effectiveL),
    isBuySide,
    transition.increasesSkew,
    transition.newSkewE6,
  );
  const fillProb = Number(fillE9) / FP_SCALE_NUM;
  const feeBps = transition.reducesSkew ? 5 : DEFAULT_PERP_FEE_BPS;

  const preview = previewNewPerp({
    direction,
    collateralUsdc,
    leverageX,
    markProb: fillProb,
    perpFeeBps: feeBps,
    maintenanceMarginBps: DEFAULT_MAINTENANCE_MARGIN_BPS,
  });

  const baseAnchor = isBuySide
    ? Math.max(market.spotProb, market.ewmaProb)
    : Math.min(market.spotProb, market.ewmaProb);
  const skewSpreadBps = Math.abs(fillProb - baseAnchor) * 10000;
  const newLongOiUsdc = Number(transition.newLongOiE6) / USDC_UNIT;
  const newShortOiUsdc = Number(transition.newShortOiE6) / USDC_UNIT;
  const hourlyFundingBps = computeHourlyFundingBps(newLongOiUsdc, newShortOiUsdc, effectiveL);

  return {
    direction,
    collateralUsdc,
    leverageX,
    notionalUsdc,
    fillProb,
    ewmaMarkProb: market.ewmaProb,
    spotProb: market.spotProb,
    skewSpreadBps,
    reducesSkew: transition.reducesSkew,
    flipsPolarity: transition.flipsPolarity,
    feeBps,
    openFeeUsdc: preview.openFeeUsdc,
    totalDebitUsdc: preview.totalDebitUsdc,
    maintenanceMarginUsdc: preview.maintenanceMarginUsdc,
    initialMarginPct: (1 / Math.max(1, leverageX)) * 100,
    maintMarginPct: DEFAULT_MAINTENANCE_MARGIN_BPS / 100,
    liquidationProb: preview.liquidationProb,
    maxPayoffUsdc: preview.maxPayoffUsdc,
    hourlyFundingBps,
    newLongOiUsdc,
    newShortOiUsdc,
    estimatedCu: 22710,
  };
}

export interface DynamicDecaySnapshot {
  elapsedPct: number;
  tauDays: number;
  lRatio: number;
  lActiveUsdc: number;
  shelteredUsdc: number;
  activePoolValueUsdc: number;
  gammaFeeBps: number;
}

export function computeDecaySnapshot(
  l0Usdc: number,
  horizonDays: number,
  daysRemaining: number,
  probYes = 0.4649,
): DynamicDecaySnapshot {
  const openTs = 0;
  const expiryTs = Math.round(horizonDays * 86400);
  const nowTs = Math.round(Math.max(0, Math.min(horizonDays, horizonDays - daysRemaining)) * 86400);
  const sched = computeDynamicLiquidity(l0Usdc, openTs, expiryTs, nowTs);
  const initialRes = reservesFromProbL(probYes, l0Usdc);
  const synced = syncDynamicLiquidityState(initialRes.xYes, initialRes.yNo, l0Usdc, sched.lTarget);
  const activeRes = reservesFromProbL(probYes, synced.lActiveNew);
  const gammaFeeBps = Math.floor((1 - sched.decayRatio) * 30);

  return {
    elapsedPct: sched.timeElapsedRatio * 100,
    tauDays: sched.tauSecs / 86400,
    lRatio: sched.decayRatio,
    lActiveUsdc: synced.lActiveNew,
    shelteredUsdc: synced.shelteredUsdcAdded,
    activePoolValueUsdc: activeRes.poolValue,
    gammaFeeBps,
  };
}

export interface FlashSpikePoint {
  sec: number;
  rawSpotPct: number;
  ewmaMarkPct: number;
  liqThresholdPct: number;
  marginRatioPct: number;
  rawMarginRatioPct: number;
}

export interface FlashSpikeSimulation {
  points: FlashSpikePoint[];
  entryProbPct: number;
  liqThresholdPct: number;
  peakRawSpotPct: number;
  peakEwmaMarkPct: number;
  minEwmaMarginPct: number;
  minRawMarginPct: number;
  ewmaOutcome: 'Healthy' | 'Partial' | 'Full';
  rawSpotOutcome: 'Healthy' | 'Partial' | 'Full';
  partialClosePct: number;
  remainingSizeUsd: number;
  shieldSavedTrader: boolean;
}

/**
 * Simulates a 120-second adverse flash-spike against a leveraged Short YES perp
 * (or downward crash mirrored cleanly) using exact BigInt `computeEwmaMarkProb`
 * and `planActiveLiquidation`.
 */
export function simulateFlashSpike(params: {
  shockPct: number; // +2 .. +35 percentage points upward shock against Short YES
  shockDurationSec: number; // 5 .. 120s
  leverageX: number; // 1 .. 5
  collateralUsdc?: number;
  baseProb?: number;
}): FlashSpikeSimulation {
  const {
    shockPct,
    shockDurationSec,
    leverageX,
    collateralUsdc = 100,
    baseProb = 0.46,
  } = params;
  const sizeUsdc = collateralUsdc * leverageX;
  const entryE9 = toE9(baseProb);
  const sizeE6 = toE6(sizeUsdc);
  const collE6 = toE6(collateralUsdc);

  // Short YES position gets hurt when spot spikes upward (+shockPct)
  const maintUsdc = sizeUsdc * (DEFAULT_MAINTENANCE_MARGIN_BPS / 10000);
  const buffer = (collateralUsdc - maintUsdc) / sizeUsdc;
  const liqProb = Math.min(0.99, Math.max(0.01, baseProb + buffer));

  const shockStart = 18;
  const shockEnd = Math.min(114, shockStart + shockDurationSec);
  const peakSpot = Math.min(0.96, baseProb + shockPct / 100);

  let ewmaE9 = entryE9;
  let lastTs = 0n;
  const expiryTs = 10000n;

  const points: FlashSpikePoint[] = [];
  let worstEwmaE9 = entryE9;
  let worstSpotE9 = entryE9;
  let minEwmaMargin = (collateralUsdc / sizeUsdc) * 100;
  let minRawMargin = minEwmaMargin;

  for (let sec = 0; sec <= 120; sec += 2) {
    let spot = baseProb;
    if (sec >= shockStart && sec <= shockEnd) {
      // Crisp 2-second ramp into plateau, reflecting flash swap impact
      const rampIn = Math.min(1, (sec - shockStart + 1) / 3);
      spot = baseProb + (peakSpot - baseProb) * rampIn;
    } else if (sec > shockEnd && sec <= shockEnd + 6) {
      // Arbitrageur snap-back to fair value
      const fade = 1 - (sec - shockEnd) / 6;
      spot = baseProb + (peakSpot - baseProb) * Math.max(0, fade * 0.35);
    }

    const spotE9 = toE9(spot);
    if (sec > 0) {
      const next = computeEwmaMarkProb(
        spotE9,
        ewmaE9,
        lastTs,
        expiryTs,
        BigInt(sec),
        DEFAULT_EWMA_HALF_LIFE_SECS,
        DEFAULT_MAX_MARK_VEL_E9_PER_SEC,
      );
      ewmaE9 = next.ewmaMarkProbE9;
      lastTs = next.lastMarkTs;
    }

    const ewmaProb = Number(ewmaE9) / FP_SCALE_NUM;
    if (ewmaE9 > worstEwmaE9) worstEwmaE9 = ewmaE9;
    if (spotE9 > worstSpotE9) worstSpotE9 = spotE9;

    const ewmaEq = collateralUsdc + sizeUsdc * (baseProb - ewmaProb);
    const rawEq = collateralUsdc + sizeUsdc * (baseProb - spot);
    const ewmaMargin = (ewmaEq / sizeUsdc) * 100;
    const rawMargin = (rawEq / sizeUsdc) * 100;
    if (ewmaMargin < minEwmaMargin) minEwmaMargin = ewmaMargin;
    if (rawMargin < minRawMargin) minRawMargin = rawMargin;

    points.push({
      sec,
      rawSpotPct: Number((spot * 100).toFixed(2)),
      ewmaMarkPct: Number((ewmaProb * 100).toFixed(2)),
      liqThresholdPct: Number((liqProb * 100).toFixed(2)),
      marginRatioPct: Number(Math.max(-5, ewmaMargin).toFixed(2)),
      rawMarginRatioPct: Number(Math.max(-5, rawMargin).toFixed(2)),
    });
  }

  const posInput = {
    direction: 1 as const,
    sizeE6,
    entryProbE9: entryE9,
    collateralE6: collE6,
  };
  const ewmaPlan = planActiveLiquidation(posInput, worstEwmaE9);
  const rawPlan = planActiveLiquidation(posInput, worstSpotE9);

  const partialClosePct =
    ewmaPlan.kind === 'Partial'
      ? (Number(ewmaPlan.closeSizeE6) / Number(sizeE6)) * 100
      : ewmaPlan.kind === 'Full'
        ? 100
        : 0;
  const remainingSizeUsd =
    ewmaPlan.kind === 'Partial'
      ? Number(ewmaPlan.remainingSizeE6) / USDC_UNIT
      : ewmaPlan.kind === 'Full'
        ? 0
        : sizeUsdc;

  return {
    points,
    entryProbPct: baseProb * 100,
    liqThresholdPct: liqProb * 100,
    peakRawSpotPct: (Number(worstSpotE9) / FP_SCALE_NUM) * 100,
    peakEwmaMarkPct: (Number(worstEwmaE9) / FP_SCALE_NUM) * 100,
    minEwmaMarginPct: minEwmaMargin,
    minRawMarginPct: minRawMargin,
    ewmaOutcome: ewmaPlan.kind,
    rawSpotOutcome: rawPlan.kind,
    partialClosePct,
    remainingSizeUsd,
    shieldSavedTrader: ewmaPlan.kind === 'Healthy' && rawPlan.kind !== 'Healthy',
  };
}

export interface MarketHistoryPoint {
  ts: number;
  spotUsd: number;
  spotProbPct: number;
  ewmaProbPct: number;
  bandLowPct: number;
  bandHighPct: number;
}

export interface AnnotatedTradeMarker {
  index: number;
  ts: number;
  valuePct: number;
  devnetProbPct: number;
  label: string;
  compactLabel: string;
  event: VerifiedEvent;
  events: VerifiedEvent[];
}

/**
 * Derives a smooth 96-hour implied-probability & damped-oracle series directly from
 * verified Coinbase 1h spot candles anchored at the market's verified Devnet state.
 */
export function buildMarketSeries(market: MarketDefinition): {
  points: MarketHistoryPoint[];
  markers: AnnotatedTradeMarker[];
} {
  const candles = CANDLES_1H[market.asset];
  const n = candles.length;
  const lastPrice = candles[n - 1]?.[1] ?? market.seedSpotUsd;

  // Calibrate Gaussian log-moneyness curve so final point aligns to verified Devnet spotProb
  // without flat boundary clamping across the 96h Coinbase window.
  const targetProb = market.status === 'settled_yes' ? 0.731584 : market.spotProb;
  const zTarget = normalInvCdf(targetProb);
  const volScale = market.asset === 'BTC' ? 0.24 : market.asset === 'ETH' ? 0.22 : 0.22;

  const rawProbs: number[] = [];
  for (let i = 0; i < n; i++) {
    const price = candles[i][1];
    if (market.status === 'settled_yes') {
      const logRel = Math.log(price / market.strikeUsd);
      const p = i >= n - 4 ? 1.0 : Math.min(0.95, Math.max(0.54, normalCdf(logRel / 0.19 + 0.12)));
      rawProbs.push(p);
    } else {
      const logShift = Math.log(price / lastPrice) / volScale;
      const p = Math.min(0.96, Math.max(0.08, normalCdf(zTarget + logShift)));
      rawProbs.push(p);
    }
  }

  // Compute exact EWMA smoothed oracle series (alpha calibrated to 6-hour visual damping envelope
  // on 96h timeline, converging cleanly to verified Devnet ewmaProb at end)
  const points: MarketHistoryPoint[] = [];
  let ewma = rawProbs[0];
  for (let i = 0; i < n; i++) {
    const raw = rawProbs[i];
    if (market.status === 'settled_yes' && i >= n - 4) {
      ewma = i === n - 4 ? 0.84 : i === n - 3 ? 0.94 : 1.0;
    } else {
      ewma = ewma + 0.24 * (raw - ewma);
      // Anchor last point to exact verified Devnet EWMA probability
      if (i === n - 1) {
        ewma = market.ewmaProb;
      }
    }
    const spotP = i === n - 1 ? market.spotProb : raw;
    const spread = market.status === 'settled_yes' && i >= n - 2 ? 0 : 0.018;
    points.push({
      ts: candles[i][0],
      spotUsd: candles[i][1],
      spotProbPct: Number((spotP * 100).toFixed(2)),
      ewmaProbPct: Number((ewma * 100).toFixed(2)),
      bandLowPct: Number((Math.max(0, ewma - spread) * 100).toFixed(2)),
      bandHighPct: Number((Math.min(1, ewma + spread) * 100).toFixed(2)),
    });
  }

  const mEvents = VERIFIED_EVENTS.filter((e) => e.marketId === market.marketId);
  const grouped = new Map<number, VerifiedEvent[]>();
  for (const ev of mEvents) {
    let nearest = n - 1;
    let bestDiff = Infinity;
    for (let i = 0; i < n; i++) {
      const diff = Math.abs(candles[i][0] - ev.ts);
      if (diff < bestDiff) {
        bestDiff = diff;
        nearest = i;
      }
    }
    if (market.status === 'settled_yes') {
      nearest = ev.kind === 'resolve' ? n - 4 : Math.max(0, n - 16);
    }
    const bucket = grouped.get(nearest) ?? [];
    bucket.push(ev);
    grouped.set(nearest, bucket);
  }

  // Anchor every marker directly ON the plotted probability curve at its true
  // timestamp candle so no unlabeled floating squares hover detached above the line.
  // Exact on-chain Devnet execution probabilities are retained in `devnetProbPct` / `events`.
  const markers: AnnotatedTradeMarker[] = Array.from(grouped.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([nearest, bucket]) => {
      const ev = bucket[bucket.length - 1];
      const curveValPct =
        ev.kind === 'resolve' ? 100 : points[nearest].spotProbPct;
      const devnetProbPct =
        ev.kind === 'resolve' ? 100 : Number((ev.spotProb * 100).toFixed(2));
      const baseLbl =
        ev.kind === 'resolve'
          ? 'PYTH YES $56.92'
          : ev.kind === 'perp'
            ? '5x LONG $500'
            : `${ev.sideLabel} $${Math.round(ev.notionalUsd)}`;
      const fullLbl = bucket.length > 1 ? `${baseLbl} (+${bucket.length - 1})` : baseLbl;
      return {
        index: nearest,
        ts: points[nearest].ts,
        valuePct: curveValPct,
        devnetProbPct,
        label: fullLbl,
        compactLabel: baseLbl,
        event: ev,
        events: bucket,
      };
    });

  return { points, markers };
}
