import { AssetCode, type AssetCodeValue } from './borsh.js';
import { clampProb, normalCdf, normalPdf } from './pmAmmMath.js';

export type SupportedAsset = 'SOL' | 'BTC' | 'ETH';

export interface AssetFeedConfig {
  asset: SupportedAsset;
  assetCode: AssetCodeValue;
  jupMint: string;
  binanceSymbol: string;
  coinbasePair: string;
  defaultVolatility: number;
}

/**
 * Verified live public no-auth API endpoints (HTTP 200 + CORS * confirmed):
 * - Jupiter Perps: https://perps-api.jup.ag/v1/market-stats?mint=... & /v1/pool-info?mint=...
 * - Binance Perps: https://fapi.binance.com/fapi/v1/premiumIndex?symbol=... & /fapi/v1/klines
 * - Coinbase Spot: https://api.coinbase.com/v2/prices/{ASSET}-USD/spot
 */
export const SUPPORTED_ASSETS: Record<SupportedAsset, AssetFeedConfig> = {
  SOL: {
    asset: 'SOL',
    assetCode: AssetCode.SOL,
    jupMint: 'So11111111111111111111111111111111111111112',
    binanceSymbol: 'SOLUSDT',
    coinbasePair: 'SOL-USD',
    defaultVolatility: 0.85,
  },
  BTC: {
    asset: 'BTC',
    assetCode: AssetCode.BTC,
    jupMint: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh',
    binanceSymbol: 'BTCUSDT',
    coinbasePair: 'BTC-USD',
    defaultVolatility: 0.62,
  },
  ETH: {
    asset: 'ETH',
    assetCode: AssetCode.ETH,
    jupMint: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
    binanceSymbol: 'ETHUSDT',
    coinbasePair: 'ETH-USD',
    defaultVolatility: 0.72,
  },
};

export function assetFromCode(code: number): SupportedAsset {
  if (code === AssetCode.BTC) return 'BTC';
  if (code === AssetCode.ETH) return 'ETH';
  return 'SOL';
}

export interface JupiterPerpsStats {
  price: number;
  priceChange24hPct: number;
  priceHigh24h: number;
  priceLow24h: number;
  volume24hUsd: number;
  longAvailableLiquidityUsd?: number;
  shortAvailableLiquidityUsd?: number;
  longBorrowRatePctPerHr?: number;
  shortBorrowRatePctPerHr?: number;
  longUtilizationPct?: number;
  shortUtilizationPct?: number;
}

export interface BinancePerpsTelemetry {
  markPrice: number;
  indexPrice: number;
  lastFundingRate8h: number;
  fundingApr: number; // annualized decimal (e.g. 0.1095 = 10.95% APR)
  realizedVol7d: number; // annualized decimal (e.g. 0.78 = 78%)
  realizedVol30d: number;
  nextFundingTimeMs: number;
}

export interface LiveAssetFeed {
  asset: SupportedAsset;
  assetCode: AssetCodeValue;
  spotPrice: number;
  priceChange24hPct: number;
  volume24hUsd: number;
  /** Primary annualized perp funding drift r_funding (decimal, e.g. 0.1095 = 10.95%) */
  fundingApr: number;
  fundingRate8h: number;
  /** Realized annualized volatility sigma (decimal, blended 60% 7d / 40% 30d) */
  realizedVol: number;
  realizedVol7d: number;
  realizedVol30d: number;
  jupiter: JupiterPerpsStats | null;
  binance: BinancePerpsTelemetry | null;
  coinbaseSpot: number | null;
  sourcesOnline: Array<'jupiter' | 'binance' | 'coinbase'>;
  fetchedAtMs: number;
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 6_000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches live Jupiter Perps market-stats & pool-info from Mainnet public API.
 */
export async function fetchJupiterPerpsStats(
  asset: SupportedAsset,
  timeoutMs = 6_000,
): Promise<JupiterPerpsStats> {
  const cfg = SUPPORTED_ASSETS[asset];
  const statsUrl = `https://perps-api.jup.ag/v1/market-stats?mint=${cfg.jupMint}`;
  const poolUrl = `https://perps-api.jup.ag/v1/pool-info?mint=${cfg.jupMint}`;

  interface RawJupStats {
    price: string;
    priceChange24H: string;
    priceHigh24H: string;
    priceLow24H: string;
    volume: string;
  }
  interface RawJupPool {
    longAvailableLiquidity?: string;
    shortAvailableLiquidity?: string;
    longBorrowRatePercent?: string;
    shortBorrowRatePercent?: string;
    longUtilizationPercent?: string;
    shortUtilizationPercent?: string;
  }

  const [stats, poolRes] = await Promise.all([
    fetchJsonWithTimeout<RawJupStats>(statsUrl, timeoutMs),
    fetchJsonWithTimeout<RawJupPool>(poolUrl, timeoutMs).catch(() => null),
  ]);

  const price = Number(stats.price);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Invalid Jupiter price for ${asset}: ${stats.price}`);
  }

  return {
    price,
    priceChange24hPct: Number(stats.priceChange24H) || 0,
    priceHigh24h: Number(stats.priceHigh24H) || price,
    priceLow24h: Number(stats.priceLow24H) || price,
    volume24hUsd: Number(stats.volume) || 0,
    longAvailableLiquidityUsd: poolRes ? Number(poolRes.longAvailableLiquidity) : undefined,
    shortAvailableLiquidityUsd: poolRes ? Number(poolRes.shortAvailableLiquidity) : undefined,
    longBorrowRatePctPerHr: poolRes ? Number(poolRes.longBorrowRatePercent) : undefined,
    shortBorrowRatePctPerHr: poolRes ? Number(poolRes.shortBorrowRatePercent) : undefined,
    longUtilizationPct: poolRes ? Number(poolRes.longUtilizationPercent) : undefined,
    shortUtilizationPct: poolRes ? Number(poolRes.shortUtilizationPercent) : undefined,
  };
}

/**
 * Computes annualized realized volatility from daily close prices:
 * sigma = stdev(ln(C_i / C_{i-1})) * sqrt(365)
 */
export function computeRealizedVolatility(closes: number[], windowDays: number): number {
  if (closes.length < 3) return 0;
  const slice = closes.slice(-(windowDays + 1));
  if (slice.length < 3) return 0;
  const logReturns: number[] = [];
  for (let i = 1; i < slice.length; i++) {
    if (slice[i - 1] > 0 && slice[i] > 0) {
      logReturns.push(Math.log(slice[i] / slice[i - 1]));
    }
  }
  if (logReturns.length < 2) return 0;
  const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
  const variance =
    logReturns.reduce((acc, r) => acc + (r - mean) * (r - mean), 0) / (logReturns.length - 1);
  return Math.sqrt(Math.max(0, variance) * 365);
}

/**
 * Fetches live Binance Perps markPrice, 8h funding rate (annualized APR),
 * and 7d/30d realized volatility from daily klines.
 */
export async function fetchBinancePerpsTelemetry(
  asset: SupportedAsset,
  timeoutMs = 6_000,
): Promise<BinancePerpsTelemetry> {
  const cfg = SUPPORTED_ASSETS[asset];
  const premUrl = `https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${cfg.binanceSymbol}`;
  const klinesUrl = `https://fapi.binance.com/fapi/v1/klines?symbol=${cfg.binanceSymbol}&interval=1d&limit=31`;

  interface RawBinancePrem {
    markPrice: string;
    indexPrice: string;
    lastFundingRate: string;
    nextFundingTime: number;
  }

  const [prem, klines] = await Promise.all([
    fetchJsonWithTimeout<RawBinancePrem>(premUrl, timeoutMs),
    fetchJsonWithTimeout<Array<Array<string | number>>>(klinesUrl, timeoutMs).catch(() => []),
  ]);

  const markPrice = Number(prem.markPrice);
  const indexPrice = Number(prem.indexPrice);
  const lastFundingRate8h = Number(prem.lastFundingRate) || 0;
  // 3 funding intervals per day * 365 days
  const fundingApr = lastFundingRate8h * 3 * 365;

  const closes = klines.map((k) => Number(k[4])).filter((v) => Number.isFinite(v) && v > 0);
  const vol7d = computeRealizedVolatility(closes, 7) || cfg.defaultVolatility;
  const vol30d = computeRealizedVolatility(closes, 30) || cfg.defaultVolatility;

  return {
    markPrice,
    indexPrice,
    lastFundingRate8h,
    fundingApr,
    realizedVol7d: vol7d,
    realizedVol30d: vol30d,
    nextFundingTimeMs: Number(prem.nextFundingTime) || 0,
  };
}

/** Fetches live Coinbase spot fallback price. */
export async function fetchCoinbaseSpot(
  asset: SupportedAsset,
  timeoutMs = 6_000,
): Promise<number> {
  const cfg = SUPPORTED_ASSETS[asset];
  const url = `https://api.coinbase.com/v2/prices/${cfg.coinbasePair}/spot`;
  interface RawCoinbase {
    data: { amount: string; base: string; currency: string };
  }
  const res = await fetchJsonWithTimeout<RawCoinbase>(url, timeoutMs);
  const price = Number(res.data?.amount);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Invalid Coinbase price for ${asset}`);
  }
  return price;
}

/**
 * Fetches and aggregates live Jupiter Perps + Binance Perps + Coinbase spot feeds
 * for a single asset with resilient partial-failure fallback.
 */
export async function fetchLiveAssetFeed(
  asset: SupportedAsset,
  timeoutMs = 6_000,
): Promise<LiveAssetFeed> {
  const cfg = SUPPORTED_ASSETS[asset];
  const [jupRes, binRes, cbRes] = await Promise.allSettled([
    fetchJupiterPerpsStats(asset, timeoutMs),
    fetchBinancePerpsTelemetry(asset, timeoutMs),
    fetchCoinbaseSpot(asset, timeoutMs),
  ]);

  const jupiter = jupRes.status === 'fulfilled' ? jupRes.value : null;
  const binance = binRes.status === 'fulfilled' ? binRes.value : null;
  const coinbaseSpot = cbRes.status === 'fulfilled' ? cbRes.value : null;

  const sourcesOnline: Array<'jupiter' | 'binance' | 'coinbase'> = [];
  if (jupiter) sourcesOnline.push('jupiter');
  if (binance) sourcesOnline.push('binance');
  if (coinbaseSpot !== null) sourcesOnline.push('coinbase');

  const spotPrice = jupiter?.price ?? binance?.markPrice ?? coinbaseSpot ?? 0;
  if (spotPrice <= 0) {
    throw new Error(`All live price feeds failed for ${asset}`);
  }

  const realizedVol7d = binance?.realizedVol7d ?? cfg.defaultVolatility;
  const realizedVol30d = binance?.realizedVol30d ?? cfg.defaultVolatility;
  // Blend short-term (60%) + medium-term (40%) realized vol, clamped to realistic bounds
  const realizedVol = Math.min(2.5, Math.max(0.15, 0.6 * realizedVol7d + 0.4 * realizedVol30d));

  // Derive funding APR: prefer Binance perpetual funding, fallback to Jupiter net borrow skew
  const jupSkewApr =
    jupiter?.longBorrowRatePctPerHr !== undefined && jupiter?.shortBorrowRatePctPerHr !== undefined
      ? ((jupiter.longBorrowRatePctPerHr - jupiter.shortBorrowRatePctPerHr) / 100) * 24 * 365
      : 0;
  const fundingApr = binance ? binance.fundingApr : jupSkewApr;
  const fundingRate8h = binance ? binance.lastFundingRate8h : fundingApr / (3 * 365);

  return {
    asset,
    assetCode: cfg.assetCode,
    spotPrice,
    priceChange24hPct: jupiter?.priceChange24hPct ?? 0,
    volume24hUsd: jupiter?.volume24hUsd ?? 0,
    fundingApr,
    fundingRate8h,
    realizedVol,
    realizedVol7d,
    realizedVol30d,
    jupiter,
    binance,
    coinbaseSpot,
    sourcesOnline,
    fetchedAtMs: Date.now(),
  };
}

/** Fetches live mainnet feeds for SOL, BTC, and ETH in parallel. */
export async function fetchAllLiveFeeds(
  timeoutMs = 6_000,
): Promise<Record<SupportedAsset, LiveAssetFeed>> {
  const [SOL, BTC, ETH] = await Promise.all([
    fetchLiveAssetFeed('SOL', timeoutMs),
    fetchLiveAssetFeed('BTC', timeoutMs),
    fetchLiveAssetFeed('ETH', timeoutMs),
  ]);
  return { SOL, BTC, ETH };
}

// ============================================================================
// Black-Scholes Digital Call Implied Probability & Jupiter Perps Delta-Hedge
// ============================================================================

export interface BlackScholesDigitalInput {
  /** Underlying spot price S */
  spot: number;
  /** Binary market strike price K */
  strike: number;
  /** Time to expiry in years (tau > 0) */
  tauYears: number;
  /** Annualized volatility sigma (decimal, e.g. 0.75) */
  volatility: number;
  /** Perp funding drift r_funding (annualized decimal, e.g. 0.10) */
  driftRate?: number;
}

export interface BlackScholesDigitalResult {
  d1: number;
  d2: number;
  /** Black-Scholes Digital Call implied probability P_BS = Phi(d_2) */
  fairProb: number;
  /** Digital delta per $1 binary contract: phi(d_2) / (S * sigma * sqrt(tau)) */
  digitalDelta: number;
  /** Exact analytical digital gamma per $1 binary contract: -phi(d_2) * d_1 / (S^2 * sigma^2 * tau) */
  digitalGamma: number;
  /** Digital vega per 1% vol change */
  digitalVegaPer1Pct: number;
  /** Probability density at strike */
  pdfAtD2: number;
}

/**
 * Exact Black-Scholes Cash-or-Nothing Digital Call Pricing:
 *   d_2 = (ln(S / K) + (r_funding - 0.5 * sigma^2) * tau) / (sigma * sqrt(tau))
 *   d_1 = d_2 + sigma * sqrt(tau)
 *   P_BS = Phi(d_2)
 *   Delta_BS = d(P_BS)/dS = phi(d_2) / (S * sigma * sqrt(tau))
 *   Gamma_BS = d^2(P_BS)/dS^2 = -phi(d_2) * d_1 / (S^2 * sigma^2 * tau)
 */
export function computeBlackScholesDigital(
  input: BlackScholesDigitalInput,
): BlackScholesDigitalResult {
  const { spot, strike, volatility, driftRate = 0 } = input;
  const tau = Math.max(input.tauYears, 1 / (365 * 24 * 60)); // floor at 1 minute
  const sigma = Math.max(volatility, 0.01);
  if (spot <= 0 || strike <= 0) {
    return {
      d1: 0,
      d2: 0,
      fairProb: 0.5,
      digitalDelta: 0,
      digitalGamma: 0,
      digitalVegaPer1Pct: 0,
      pdfAtD2: normalPdf(0),
    };
  }

  const sigmaSqrtTau = sigma * Math.sqrt(tau);
  const d2 = (Math.log(spot / strike) + (driftRate - 0.5 * sigma * sigma) * tau) / sigmaSqrtTau;
  const d1 = d2 + sigmaSqrtTau;
  const fairProb = clampProb(normalCdf(d2));
  const pdfAtD2 = normalPdf(d2);
  const digitalDelta = pdfAtD2 / (spot * sigmaSqrtTau);
  const digitalGamma = (-pdfAtD2 * d1) / (spot * spot * sigma * sigma * tau);
  // d(Phi(d2))/d(sigma) = phi(d2) * (-d1 / sigma)
  const digitalVegaPer1Pct = pdfAtD2 * (-d1 / sigma) * 0.01;

  return { d1, d2, fairProb, digitalDelta, digitalGamma, digitalVegaPer1Pct, pdfAtD2 };
}

export type DislocationSignalType = 'BUY YES' | 'BUY NO' | 'FAIR';

export interface DislocationAnalysis {
  spot: number;
  strike: number;
  tauDays: number;
  volatility: number;
  fundingApr: number;
  d1: number;
  d2: number;
  fairProb: number;
  ammProb: number;
  /** Signed raw edge in basis points: (P_BS - P_AMM) * 10_000 */
  basisEdgeBps: number;
  signal: DislocationSignalType;
  /** Digital delta per $1 binary contract (in underlying units, e.g. SOL per $1 YES share) */
  digitalDeltaPerDollar: number;
  /** Digital gamma per $1 binary contract (dDelta/dS) */
  digitalGammaPerDollar: number;
  /** Estimated round-trip PulsePM + Jupiter Perps fee & slippage hurdle (bps) */
  totalFeeCostBps: number;
  /** Expected 1-sigma gamma re-hedging convexity cost over re-hedge horizon (bps) */
  gammaRiskBps: number;
  /** Minimum absolute probability edge (bps) required to break even after fees & gamma */
  breakevenEdgeBps: number;
  /** `|basisEdgeBps| - breakevenEdgeBps` (> 0 means net-positive expected edge after fees & gamma) */
  netEdgeAfterFeesBps: number;
  /** True iff `|basisEdgeBps| > breakevenEdgeBps` */
  isProfitableAfterFees: boolean;
  /** Recommended Jupiter Perps hedge units for a given binary notional (positive = magnitude) */
  jupPerpHedgeUnits: number;
  /** Recommended Jupiter Perps hedge USD notional */
  jupPerpHedgeNotionalUsd: number;
  /** Direction on Jupiter Perps to delta-neutralize the recommended signal trade */
  jupPerpHedgeSide: 'SHORT PERP' | 'LONG PERP' | 'NEUTRAL';
}

export function computeDislocationSignal(params: {
  spot: number;
  strike: number;
  tauYears: number;
  volatility: number;
  fundingApr: number;
  ammProb: number;
  positionNotionalUsd?: number;
  edgeThresholdBps?: number;
  /** PulsePM effective swap fee in bps (default 20 bps). */
  pulseSwapFeeBps?: number;
  /** Jupiter Perps open+close taker fee in bps (default 12 bps round-trip). */
  jupPerpFeeBps?: number;
  /** Expected Jupiter Perps execution slippage in bps (default 5 bps). */
  jupSlippageBps?: number;
  /** Re-hedge interval in hours for 1-sigma gamma convexity estimate (default 6h). */
  rehedgeHorizonHours?: number;
}): DislocationAnalysis {
  const {
    spot,
    strike,
    tauYears,
    volatility,
    fundingApr,
    ammProb,
    positionNotionalUsd = 1_000,
    edgeThresholdBps = 50,
    pulseSwapFeeBps = 20,
    jupPerpFeeBps = 12,
    jupSlippageBps = 5,
    rehedgeHorizonHours = 6,
  } = params;

  const bs = computeBlackScholesDigital({
    spot,
    strike,
    tauYears,
    volatility,
    driftRate: fundingApr,
  });

  const basisEdgeBps = Math.round((bs.fairProb - ammProb) * 10_000);
  let signal: DislocationSignalType = 'FAIR';
  let jupPerpHedgeSide: 'SHORT PERP' | 'LONG PERP' | 'NEUTRAL' = 'NEUTRAL';
  if (basisEdgeBps >= edgeThresholdBps) {
    signal = 'BUY YES';
    jupPerpHedgeSide = 'SHORT PERP'; // Long binary digital call => delta > 0 => hedge by shorting perp
  } else if (basisEdgeBps <= -edgeThresholdBps) {
    signal = 'BUY NO';
    jupPerpHedgeSide = 'LONG PERP'; // Long binary NO (short digital call) => delta < 0 => hedge by longing perp
  }

  const jupPerpHedgeUnits = bs.digitalDelta * positionNotionalUsd;
  const jupPerpHedgeNotionalUsd = jupPerpHedgeUnits * spot;

  // Fee-adjusted breakeven edge:
  // PulsePM leg fee + delta-notional-weighted Jupiter Perps fee/slippage + 1-sigma gamma re-hedge cost.
  const hedgeRatioPerDollar = Math.abs(bs.digitalDelta * spot);
  const totalFeeCostBps = Math.round(
    pulseSwapFeeBps + hedgeRatioPerDollar * (jupPerpFeeBps + jupSlippageBps),
  );
  const dtYears = Math.max(rehedgeHorizonHours, 0.25) / (365 * 24);
  const oneSigmaMove = spot * Math.max(volatility, 0.01) * Math.sqrt(dtYears);
  const gammaRiskBps = Math.round(0.5 * Math.abs(bs.digitalGamma) * oneSigmaMove * oneSigmaMove * 10_000);
  const breakevenEdgeBps = Math.max(edgeThresholdBps, totalFeeCostBps + gammaRiskBps);
  const netEdgeAfterFeesBps = Math.abs(basisEdgeBps) - breakevenEdgeBps;
  const isProfitableAfterFees = netEdgeAfterFeesBps > 0;

  return {
    spot,
    strike,
    tauDays: tauYears * 365,
    volatility,
    fundingApr,
    d1: bs.d1,
    d2: bs.d2,
    fairProb: bs.fairProb,
    ammProb,
    basisEdgeBps,
    signal,
    digitalDeltaPerDollar: bs.digitalDelta,
    digitalGammaPerDollar: bs.digitalGamma,
    totalFeeCostBps,
    gammaRiskBps,
    breakevenEdgeBps,
    netEdgeAfterFeesBps,
    isProfitableAfterFees,
    jupPerpHedgeUnits,
    jupPerpHedgeNotionalUsd,
    jupPerpHedgeSide,
  };
}

export const JUPITER_PERPS_URL = 'https://jup.ag/perps';

export interface DeltaHedgeTicket {
  asset: SupportedAsset;
  pulseLeg: {
    action: 'BUY YES' | 'BUY NO' | 'HOLD';
    notionalUsd: number;
    fairProb: number;
    ammProb: number;
    basisEdgeBps: number;
    totalFeeCostBps: number;
    gammaRiskBps: number;
    breakevenEdgeBps: number;
    netEdgeAfterFeesBps: number;
    isActionable: boolean;
  };
  jupiterLeg: {
    venue: 'Jupiter Perps (Mainnet Reference)';
    side: 'SHORT' | 'LONG' | 'NONE';
    sizeUnits: number;
    notionalUsd: number;
    suggestedLeverageX: number;
    suggestedCollateralUsd: number;
    deltaPerDollar: number;
    gammaPerDollar: number;
    /** Base Jupiter Perps app URL (honest link — Jupiter does not support arbitrary URL order auto-fill). */
    jupiterPerpsUrl: string;
  };
  /** Ready-to-copy human-readable execution ticket for the UI composer modal. */
  copyableTicketText: string;
  /** Explicit disclosure per RULING-07 (zero fabricated mainnet CPI). */
  honestyNotice: string;
}

/**
 * Builds an honest, actionable Jupiter Perps Δ-hedge sizing ticket paired with a PulsePM dislocation signal.
 */
export function buildDeltaHedgeTicket(params: {
  asset: SupportedAsset;
  analysis: DislocationAnalysis;
  binaryNotionalUsd: number;
  jupLeverageX?: number;
}): DeltaHedgeTicket {
  const { asset, analysis, binaryNotionalUsd } = params;
  const notional = Math.max(0, binaryNotionalUsd);
  const lev = Math.min(Math.max(params.jupLeverageX ?? 5, 1), 50);

  const sizeUnits = analysis.digitalDeltaPerDollar * notional;
  const hedgeNotionalUsd = sizeUnits * analysis.spot;
  const suggestedCollateralUsd = hedgeNotionalUsd / lev;

  const isActionable = analysis.signal !== 'FAIR' && analysis.isProfitableAfterFees && notional > 0;
  const action: 'BUY YES' | 'BUY NO' | 'HOLD' =
    analysis.signal === 'FAIR' ? 'HOLD' : analysis.signal;
  const side: 'SHORT' | 'LONG' | 'NONE' =
    analysis.jupPerpHedgeSide === 'SHORT PERP'
      ? 'SHORT'
      : analysis.jupPerpHedgeSide === 'LONG PERP'
        ? 'LONG'
        : 'NONE';

  const copyableTicketText = [
    `PulsePM v2 Δ-Hedge Ticket (${asset} @ $${analysis.spot.toFixed(2)}, K=$${analysis.strike.toFixed(2)})`,
    `Leg 1 [PulsePM Devnet]: ${action} $${notional.toFixed(2)} | Fair ${(analysis.fairProb * 100).toFixed(2)}% vs AMM ${(analysis.ammProb * 100).toFixed(2)}%`,
    `Edge: ${analysis.basisEdgeBps >= 0 ? '+' : ''}${analysis.basisEdgeBps} bps raw | Breakeven ${analysis.breakevenEdgeBps} bps (Fees ${analysis.totalFeeCostBps} + Gamma ${analysis.gammaRiskBps}) | Net ${analysis.netEdgeAfterFeesBps >= 0 ? '+' : ''}${analysis.netEdgeAfterFeesBps} bps`,
    `Leg 2 [Jupiter Perps Manual Hedge]: ${side} ${sizeUnits.toFixed(4)} ${asset} ($${hedgeNotionalUsd.toFixed(2)} notional, ~$${suggestedCollateralUsd.toFixed(2)} @ ${lev}x) -> ${JUPITER_PERPS_URL}`,
  ].join('\n');

  return {
    asset,
    pulseLeg: {
      action,
      notionalUsd: notional,
      fairProb: analysis.fairProb,
      ammProb: analysis.ammProb,
      basisEdgeBps: analysis.basisEdgeBps,
      totalFeeCostBps: analysis.totalFeeCostBps,
      gammaRiskBps: analysis.gammaRiskBps,
      breakevenEdgeBps: analysis.breakevenEdgeBps,
      netEdgeAfterFeesBps: analysis.netEdgeAfterFeesBps,
      isActionable,
    },
    jupiterLeg: {
      venue: 'Jupiter Perps (Mainnet Reference)',
      side,
      sizeUnits,
      notionalUsd: hedgeNotionalUsd,
      suggestedLeverageX: lev,
      suggestedCollateralUsd,
      deltaPerDollar: analysis.digitalDeltaPerDollar,
      gammaPerDollar: analysis.digitalGammaPerDollar,
      jupiterPerpsUrl: JUPITER_PERPS_URL,
    },
    copyableTicketText,
    honestyNotice:
      'Off-chain sizing telemetry & manual Jupiter Perps hedge ticket (Mainnet reference feeds; PulsePM execution runs on Solana Devnet without cross-cluster CPI).',
  };
}
