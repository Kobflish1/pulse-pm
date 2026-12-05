import {
  BPS_DENOMINATOR,
  DEFAULT_LIQUIDATION_BOUNTY_BPS,
  DEFAULT_LIQ_INS_PENALTY_BPS,
  DEFAULT_MAINTENANCE_MARGIN_BPS,
  DEFAULT_MIN_TAU_SECS,
  DEFAULT_SWAP_FEE_BPS,
  DEFAULT_TARGET_PARTIAL_MARGIN_BPS,
  FP_SCALE,
  FP_SCALE_NUM,
  FUNDING_RATE_CAP_BPS_PER_HOUR,
  HALF_Q40,
  MAX_DYNAMIC_SWAP_FEE_BPS,
  MAX_PROB_E9,
  MAX_PROB_E9_BIGINT,
  MAX_SKEW_SPREAD_E9,
  MIN_PERP_COLLATERAL_E6,
  MIN_PROB_E9,
  MIN_PROB_E9_BIGINT,
  ONE_Q40,
  Q40_SHIFT,
  SKEW_SPREAD_SCALE_E9,
  USDC_UNIT,
  Z_CLAMP,
} from './config.js';
import {
  type MarketAccount,
  PerpDirection,
  type PerpPositionAccount,
  type ProtocolConfigAccount,
  type SpotPositionAccount,
} from './borsh.js';

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);
const SQRT_2 = Math.SQRT2;

// ============================================================================
// High-Precision Normal Distribution Functions (PDF, CDF, Inverse CDF)
// ============================================================================

/** Standard normal PDF: phi(z) = exp(-z^2 / 2) / sqrt(2*pi) */
export function normalPdf(z: number): number {
  return INV_SQRT_2PI * Math.exp(-0.5 * z * z);
}

/**
 * Complementary error function erfc(x) via Numerical Recipes Chebyshev rational fit.
 * Max relative error < 1.2e-7 across all real numbers.
 */
function erfcApprox(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t *
                                  (1.48851587 +
                                    t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? ans : 2 - ans;
}

/** Standard normal CDF: Phi(z) = 0.5 * erfc(-z / sqrt(2)) */
export function normalCdf(z: number): number {
  if (z <= -8.5) return 0;
  if (z >= 8.5) return 1;
  return 0.5 * erfcApprox(-z / SQRT_2);
}

/**
 * Inverse standard normal CDF Phi^{-1}(p) via Acklam's rational approximation
 * refined with one Newton-Raphson step for consistency with normalCdf.
 */
export function normalInvCdf(p: number): number {
  const pc = Math.min(Math.max(p, 1e-12), 1 - 1e-12);
  const a1 = -3.969683028665376e1;
  const a2 = 2.209460984245205e2;
  const a3 = -2.759285104469687e2;
  const a4 = 1.38357751867269e2;
  const a5 = -3.066479806614716e1;
  const a6 = 2.506628277459239;

  const b1 = -5.447609879822406e1;
  const b2 = 1.615858368580409e2;
  const b3 = -1.556989798598866e2;
  const b4 = 6.680131188771972e1;
  const b5 = -1.328068155288572e1;

  const c1 = -7.784894002430293e-3;
  const c2 = -3.223964580411365e-1;
  const c3 = -2.400758277161838;
  const c4 = -2.549732539343734;
  const c5 = 4.374664141464968;
  const c6 = 2.938163982698783;

  const d1 = 7.784695709041462e-3;
  const d2 = 3.224671290700398e-1;
  const d3 = 2.445134137142996;
  const d4 = 3.754408661907416;

  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  let z: number;
  if (pc < pLow) {
    const q = Math.sqrt(-2 * Math.log(pc));
    z =
      (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
      ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
  } else if (pc <= pHigh) {
    const q = pc - 0.5;
    const r = q * q;
    z =
      ((((((a1 * r + a2) * r + a3) * r + a4) * r + a5) * r + a6) * q) /
      (((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - pc));
    z =
      -(((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
      ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
  }

  // Refine with 1 Newton step so normalCdf(normalInvCdf(p)) === p to ~1e-8
  const err = normalCdf(z) - pc;
  const pdf = normalPdf(z);
  if (pdf > 1e-12) {
    z -= err / pdf;
  }
  return z;
}

export function clampProb(p: number): number {
  return Math.min(Math.max(p, MIN_PROB_E9 / FP_SCALE_NUM), MAX_PROB_E9 / FP_SCALE_NUM);
}

export function clampZ(z: number): number {
  return Math.min(Math.max(z, -Z_CLAMP), Z_CLAMP);
}

// ============================================================================
// Paradigm Dynamic pm-AMM Core Invariant & Solvers
// ============================================================================

/** g(z) = phi(z) + z * Phi(z)  (strictly increasing, g'(z) = Phi(z) > 0) */
export function pmAmmG(z: number): number {
  return normalPdf(z) + z * normalCdf(z);
}

/** h(z) = phi(z) - z * Phi(-z) (strictly decreasing, h'(z) = -Phi(-z) < 0) */
export function pmAmmH(z: number): number {
  return normalPdf(z) - z * normalCdf(-z);
}

export interface PmAmmReserves {
  z: number;
  xYes: number;
  yNo: number;
  probYes: number;
  probNo: number;
  poolValue: number;
}

/** Exact closed-form reserves at (z, L): y = L*g(z), x = L*h(z), V = L*phi(z). */
export function reservesFromZL(z: number, L: number): PmAmmReserves {
  const zc = clampZ(z);
  const probYes = normalCdf(zc);
  const yNo = L * pmAmmG(zc);
  const xYes = L * pmAmmH(zc);
  const poolValue = L * normalPdf(zc);
  return { z: zc, xYes, yNo, probYes, probNo: 1 - probYes, poolValue };
}

/** Exact closed-form reserves at (probYes, L). */
export function reservesFromProbL(probYes: number, L: number): PmAmmReserves {
  return reservesFromZL(normalInvCdf(clampProb(probYes)), L);
}

/** Computes z = (y - x) / L and implied probabilities from reserves. */
export function impliedProbFromReserves(
  xYes: number,
  yNo: number,
  L: number,
): { z: number; probYes: number; probNo: number } {
  if (L <= 0) return { z: 0, probYes: 0.5, probNo: 0.5 };
  const z = clampZ((yNo - xYes) / L);
  const probYes = normalCdf(z);
  return { z, probYes, probNo: 1 - probYes };
}

/**
 * Evaluates Paradigm pm-AMM invariant residual:
 * f(x, y; L) = (y - x) * Phi((y - x)/L) + L * phi((y - x)/L) - y
 * Equals 0 on the exact invariant curve.
 */
export function invariantResidual(xYes: number, yNo: number, L: number): number {
  if (L <= 0) return 0;
  const z = (yNo - xYes) / L;
  return (yNo - xYes) * normalCdf(z) + L * normalPdf(z) - yNo;
}

export interface DynamicLiquiditySchedule {
  lTarget: number;
  tauSecs: number;
  totalSecs: number;
  decayRatio: number;
  timeElapsedRatio: number;
}

/**
 * Paradigm Dynamic Liquidity Schedule:
 * L_target(t) = L_0 * sqrt(max(expiry - now, minTau) / max(expiry - open, minTau))
 */
export function computeDynamicLiquidity(
  l0: number,
  openTs: number,
  expiryTs: number,
  nowTs: number,
  minTauSecs: number = DEFAULT_MIN_TAU_SECS,
): DynamicLiquiditySchedule {
  const totalSecs = Math.max(expiryTs - openTs, minTauSecs);
  const tauSecs = Math.min(totalSecs, Math.max(expiryTs - nowTs, minTauSecs));
  const decayRatio = Math.sqrt(tauSecs / totalSecs);
  const lTarget = l0 * decayRatio;
  const timeElapsedRatio = Math.min(1, Math.max(0, (nowTs - openTs) / totalSecs));
  return { lTarget, tauSecs, totalSecs, decayRatio, timeElapsedRatio };
}

export interface DynamicSyncResult {
  lActiveNew: number;
  xYesNew: number;
  yNoNew: number;
  shelteredUsdcAdded: number;
  shelteredYesAdded: number;
  shelteredNoAdded: number;
  alpha: number;
}

/**
 * Mirrors on-chain `sync_dynamic_liquidity`: scales active reserves down by alpha = L_target / L_active
 * at constant z (zero price impact!), sheltering matched pairs min(dx, dy) into USDC.
 */
export function syncDynamicLiquidityState(
  xYes: number,
  yNo: number,
  lActive: number,
  lTarget: number,
): DynamicSyncResult {
  if (lActive <= 0 || lTarget >= lActive) {
    return {
      lActiveNew: lActive,
      xYesNew: xYes,
      yNoNew: yNo,
      shelteredUsdcAdded: 0,
      shelteredYesAdded: 0,
      shelteredNoAdded: 0,
      alpha: 1,
    };
  }
  const alpha = lTarget / lActive;
  const xYesNew = xYes * alpha;
  const yNoNew = yNo * alpha;
  const dx = xYes - xYesNew;
  const dy = yNo - yNoNew;
  const matched = Math.min(dx, dy);
  return {
    lActiveNew: lTarget,
    xYesNew,
    yNoNew,
    shelteredUsdcAdded: matched,
    shelteredYesAdded: Math.max(0, dx - matched),
    shelteredNoAdded: Math.max(0, dy - matched),
    alpha,
  };
}

/** Solves g(z) = target for z in [lo, hi] via Newton-Raphson + bisection safeguard. */
function solveG(target: number, zInit: number): number {
  let lo = -Z_CLAMP;
  let hi = Z_CLAMP;
  if (target <= pmAmmG(lo)) return lo;
  if (target >= pmAmmG(hi)) return hi;

  let z = clampZ(zInit);
  for (let i = 0; i < 32; i++) {
    const val = pmAmmG(z);
    const diff = val - target;
    if (Math.abs(diff) < 1e-12) return z;
    if (diff < 0) lo = Math.max(lo, z);
    else hi = Math.min(hi, z);

    const deriv = normalCdf(z);
    let zNext = deriv > 1e-10 ? z - diff / deriv : 0.5 * (lo + hi);
    if (zNext <= lo || zNext >= hi || !Number.isFinite(zNext)) {
      zNext = 0.5 * (lo + hi);
    }
    if (Math.abs(zNext - z) < 1e-12) return zNext;
    z = zNext;
  }
  return z;
}

/** Solves h(z) = target for z in [lo, hi] via Newton-Raphson + bisection safeguard. */
function solveH(target: number, zInit: number): number {
  let lo = -Z_CLAMP;
  let hi = Z_CLAMP;
  // h is strictly decreasing: h(lo) is max, h(hi) is min
  if (target >= pmAmmH(lo)) return lo;
  if (target <= pmAmmH(hi)) return hi;

  let z = clampZ(zInit);
  for (let i = 0; i < 32; i++) {
    const val = pmAmmH(z);
    const diff = val - target;
    if (Math.abs(diff) < 1e-12) return z;
    if (diff > 0) lo = Math.max(lo, z);
    else hi = Math.min(hi, z);

    const deriv = -normalCdf(-z);
    let zNext = Math.abs(deriv) > 1e-10 ? z - diff / deriv : 0.5 * (lo + hi);
    if (zNext <= lo || zNext >= hi || !Number.isFinite(zNext)) {
      zNext = 0.5 * (lo + hi);
    }
    if (Math.abs(zNext - z) < 1e-12) return zNext;
    z = zNext;
  }
  return z;
}

export interface SwapQuote {
  isBuy: boolean;
  outcome: 0 | 1;
  amountIn: number;
  amountOut: number;
  feeUsdc: number;
  lpFeeUsdc: number;
  insuranceFeeUsdc: number;
  effectivePrice: number;
  preProbYes: number;
  postProbYes: number;
  /** Signed impact on traded side execution vs mid price in bps (always >= 0) */
  priceImpactBps: number;
  xYesNew: number;
  yNoNew: number;
  zNew: number;
  estimatedCu: number;
}

/** Empirically calibrated PulsePM v2 Agave SBF compute unit estimates for Spot Swaps. */
export const ESTIMATED_CU_SWAP_BUY = 45_000;
export const ESTIMATED_CU_SWAP_SELL = 19_800;

/** Quotes buying YES outcome shares with USDC on Paradigm pm-AMM. */
export function quoteBuyYes(
  xYes: number,
  yNo: number,
  L: number,
  usdcIn: number,
  feeBps: number = DEFAULT_SWAP_FEE_BPS,
): SwapQuote {
  const { z: zPre, probYes: preProbYes } = impliedProbFromReserves(xYes, yNo, L);
  if (usdcIn <= 0 || L <= 0) {
    return emptyQuote(true, 0, xYes, yNo, zPre, preProbYes, ESTIMATED_CU_SWAP_BUY);
  }
  const feeUsdc = (usdcIn * feeBps) / BPS_DENOMINATOR;
  const netIn = usdcIn - feeUsdc;
  const yNew = yNo + netIn;
  const zNew = solveG(yNew / L, zPre + netIn / L);
  const xNew = Math.max(0, yNew - L * zNew);
  const sharesOut = Math.max(0, xYes + netIn - xNew);
  const postProbYes = normalCdf(zNew);
  const effectivePrice = sharesOut > 0 ? usdcIn / sharesOut : preProbYes;
  const priceImpactBps =
    preProbYes > 0 ? Math.max(0, ((effectivePrice - preProbYes) / preProbYes) * 10_000) : 0;

  return {
    isBuy: true,
    outcome: 0,
    amountIn: usdcIn,
    amountOut: sharesOut,
    feeUsdc,
    lpFeeUsdc: feeUsdc * 0.8,
    insuranceFeeUsdc: feeUsdc * 0.2,
    effectivePrice,
    preProbYes,
    postProbYes,
    priceImpactBps,
    xYesNew: xNew,
    yNoNew: yNew,
    zNew,
    estimatedCu: ESTIMATED_CU_SWAP_BUY,
  };
}

/** Quotes buying NO outcome shares with USDC on Paradigm pm-AMM. */
export function quoteBuyNo(
  xYes: number,
  yNo: number,
  L: number,
  usdcIn: number,
  feeBps: number = DEFAULT_SWAP_FEE_BPS,
): SwapQuote {
  const { z: zPre, probYes: preProbYes } = impliedProbFromReserves(xYes, yNo, L);
  const preProbNo = 1 - preProbYes;
  if (usdcIn <= 0 || L <= 0) {
    return emptyQuote(true, 1, xYes, yNo, zPre, preProbYes, ESTIMATED_CU_SWAP_BUY);
  }
  const feeUsdc = (usdcIn * feeBps) / BPS_DENOMINATOR;
  const netIn = usdcIn - feeUsdc;
  const xNew = xYes + netIn;
  const zNew = solveH(xNew / L, zPre - netIn / L);
  const yNew = Math.max(0, xNew + L * zNew);
  const sharesOut = Math.max(0, yNo + netIn - yNew);
  const postProbYes = normalCdf(zNew);
  const effectivePrice = sharesOut > 0 ? usdcIn / sharesOut : preProbNo;
  const priceImpactBps =
    preProbNo > 0 ? Math.max(0, ((effectivePrice - preProbNo) / preProbNo) * 10_000) : 0;

  return {
    isBuy: true,
    outcome: 1,
    amountIn: usdcIn,
    amountOut: sharesOut,
    feeUsdc,
    lpFeeUsdc: feeUsdc * 0.8,
    insuranceFeeUsdc: feeUsdc * 0.2,
    effectivePrice,
    preProbYes,
    postProbYes,
    priceImpactBps,
    xYesNew: xNew,
    yNoNew: yNew,
    zNew,
    estimatedCu: ESTIMATED_CU_SWAP_BUY,
  };
}

/** Quotes selling YES outcome shares for USDC — O(1) CLOSED-FORM! */
export function quoteSellYes(
  xYes: number,
  yNo: number,
  L: number,
  sharesIn: number,
  feeBps: number = DEFAULT_SWAP_FEE_BPS,
): SwapQuote {
  const { z: zPre, probYes: preProbYes } = impliedProbFromReserves(xYes, yNo, L);
  if (sharesIn <= 0 || L <= 0) {
    return emptyQuote(false, 0, xYes, yNo, zPre, preProbYes, ESTIMATED_CU_SWAP_SELL);
  }
  const zNew = clampZ((yNo - xYes - sharesIn) / L);
  const yNew = L * pmAmmG(zNew);
  const grossUsdc = Math.max(0, yNo - yNew);
  const xNew = Math.max(0, xYes + sharesIn - grossUsdc);
  const feeUsdc = (grossUsdc * feeBps) / BPS_DENOMINATOR;
  const netUsdc = Math.max(0, grossUsdc - feeUsdc);
  const postProbYes = normalCdf(zNew);
  const effectivePrice = sharesIn > 0 ? netUsdc / sharesIn : preProbYes;
  const priceImpactBps =
    preProbYes > 0 ? Math.max(0, ((preProbYes - effectivePrice) / preProbYes) * 10_000) : 0;

  return {
    isBuy: false,
    outcome: 0,
    amountIn: sharesIn,
    amountOut: netUsdc,
    feeUsdc,
    lpFeeUsdc: feeUsdc * 0.8,
    insuranceFeeUsdc: feeUsdc * 0.2,
    effectivePrice,
    preProbYes,
    postProbYes,
    priceImpactBps,
    xYesNew: xNew,
    yNoNew: yNew,
    zNew,
    estimatedCu: ESTIMATED_CU_SWAP_SELL,
  };
}

/** Quotes selling NO outcome shares for USDC — O(1) CLOSED-FORM! */
export function quoteSellNo(
  xYes: number,
  yNo: number,
  L: number,
  sharesIn: number,
  feeBps: number = DEFAULT_SWAP_FEE_BPS,
): SwapQuote {
  const { z: zPre, probYes: preProbYes } = impliedProbFromReserves(xYes, yNo, L);
  const preProbNo = 1 - preProbYes;
  if (sharesIn <= 0 || L <= 0) {
    return emptyQuote(false, 1, xYes, yNo, zPre, preProbYes, ESTIMATED_CU_SWAP_SELL);
  }
  const zNew = clampZ((yNo - xYes + sharesIn) / L);
  const xNew = L * pmAmmH(zNew);
  const grossUsdc = Math.max(0, xYes - xNew);
  const yNew = Math.max(0, yNo + sharesIn - grossUsdc);
  const feeUsdc = (grossUsdc * feeBps) / BPS_DENOMINATOR;
  const netUsdc = Math.max(0, grossUsdc - feeUsdc);
  const postProbYes = normalCdf(zNew);
  const effectivePrice = sharesIn > 0 ? netUsdc / sharesIn : preProbNo;
  const priceImpactBps =
    preProbNo > 0 ? Math.max(0, ((preProbNo - effectivePrice) / preProbNo) * 10_000) : 0;

  return {
    isBuy: false,
    outcome: 1,
    amountIn: sharesIn,
    amountOut: netUsdc,
    feeUsdc,
    lpFeeUsdc: feeUsdc * 0.8,
    insuranceFeeUsdc: feeUsdc * 0.2,
    effectivePrice,
    preProbYes,
    postProbYes,
    priceImpactBps,
    xYesNew: xNew,
    yNoNew: yNew,
    zNew,
    estimatedCu: ESTIMATED_CU_SWAP_SELL,
  };
}

export function quoteSwap(
  xYes: number,
  yNo: number,
  L: number,
  isBuy: boolean,
  outcome: 0 | 1,
  amountIn: number,
  feeBps: number = DEFAULT_SWAP_FEE_BPS,
): SwapQuote {
  if (isBuy) {
    return outcome === 0
      ? quoteBuyYes(xYes, yNo, L, amountIn, feeBps)
      : quoteBuyNo(xYes, yNo, L, amountIn, feeBps);
  }
  return outcome === 0
    ? quoteSellYes(xYes, yNo, L, amountIn, feeBps)
    : quoteSellNo(xYes, yNo, L, amountIn, feeBps);
}

function emptyQuote(
  isBuy: boolean,
  outcome: 0 | 1,
  xYes: number,
  yNo: number,
  z: number,
  probYes: number,
  estimatedCu: number,
): SwapQuote {
  return {
    isBuy,
    outcome,
    amountIn: 0,
    amountOut: 0,
    feeUsdc: 0,
    lpFeeUsdc: 0,
    insuranceFeeUsdc: 0,
    effectivePrice: outcome === 0 ? probYes : 1 - probYes,
    preProbYes: probYes,
    postProbYes: probYes,
    priceImpactBps: 0,
    xYesNew: xYes,
    yNoNew: yNo,
    zNew: z,
    estimatedCu,
  };
}

// ============================================================================
// Linear Probability Perp Accounting (PROTOCOL_SPEC.md Section 6)
// ============================================================================

export interface PerpPositionMetrics {
  isOpen: boolean;
  direction: 0 | 1;
  sizeUsdc: number;
  collateralUsdc: number;
  entryProb: number;
  markProb: number;
  leverage: number;
  rawPnlUsdc: number;
  fundingPnlUsdc: number;
  netPnlUsdc: number;
  equityUsdc: number;
  maintenanceMarginUsdc: number;
  /** equity / size in basis points (10_000 = 100%, < 800 = liquidatable) */
  marginRatioBps: number;
  isLiquidatable: boolean;
  /** Exact probability at which equity === maintenanceMargin (clamped to [0, 1]) */
  liquidationProb: number;
  /** Estimated keeper bounty if liquidated right now */
  estimatedKeeperBountyUsdc: number;
  /** Current annualized & hourly funding rate from OI skew */
  hourlyFundingBps: number;
}

/** Computes exact hourly funding rate (bps/hr) from market OI skew. */
export function computeHourlyFundingBps(longOiUsdc: number, shortOiUsdc: number, lActiveUsdc: number): number {
  const denom = Math.max(lActiveUsdc, 1);
  const skew = (longOiUsdc - shortOiUsdc) / denom;
  const rawBps = skew * FUNDING_RATE_CAP_BPS_PER_HOUR;
  return Math.max(-FUNDING_RATE_CAP_BPS_PER_HOUR, Math.min(FUNDING_RATE_CAP_BPS_PER_HOUR, rawBps));
}

/** Floor division for signed BigInt with positive denominator (mirrors Rust `div_floor_i128`). */
function divFloorBigInt(num: bigint, den: bigint): bigint {
  const q = num / den;
  const r = num % den;
  return r < 0n ? q - 1n : q;
}

/**
 * Exact client-side mirror of on-chain Linear Probability Perp solvency & liquidation check.
 */
export function computePerpMetrics(
  pos: Pick<
    PerpPositionAccount,
    'isOpen' | 'direction' | 'sizeE6' | 'entryProbE9' | 'collateralE6' | 'entryCumFundingE9'
  >,
  market: Pick<
    MarketAccount,
    'lastProbE9' | 'cumFundingE9' | 'longOiE6' | 'shortOiE6' | 'lActiveE6'
  > & { ewmaMarkProbE9?: bigint },
  maintenanceMarginBps: number = DEFAULT_MAINTENANCE_MARGIN_BPS,
  liquidationBountyBps: number = DEFAULT_LIQUIDATION_BOUNTY_BPS,
): PerpPositionMetrics {
  const effectiveMarkE9 = market.ewmaMarkProbE9 ?? market.lastProbE9;
  const sizeUsdc = Number(pos.sizeE6) / USDC_UNIT;
  const collateralUsdc = Number(pos.collateralE6) / USDC_UNIT;
  const entryProb = Number(pos.entryProbE9) / FP_SCALE_NUM;
  const markProb = Number(effectiveMarkE9) / FP_SCALE_NUM;
  const hourlyFundingBps = computeHourlyFundingBps(
    Number(market.longOiE6) / USDC_UNIT,
    Number(market.shortOiE6) / USDC_UNIT,
    Number(market.lActiveE6) / USDC_UNIT,
  );

  if (!pos.isOpen || pos.sizeE6 === 0n) {
    return {
      isOpen: false,
      direction: pos.direction,
      sizeUsdc: 0,
      collateralUsdc: 0,
      entryProb,
      markProb,
      leverage: 0,
      rawPnlUsdc: 0,
      fundingPnlUsdc: 0,
      netPnlUsdc: 0,
      equityUsdc: 0,
      maintenanceMarginUsdc: 0,
      marginRatioBps: 0,
      isLiquidatable: false,
      liquidationProb: 0,
      estimatedKeeperBountyUsdc: 0,
      hourlyFundingBps,
    };
  }

  const sign = pos.direction === PerpDirection.LongYes ? 1n : -1n;
  const pDiff = BigInt(effectiveMarkE9) - BigInt(pos.entryProbE9);
  const rawPnlE6 = divFloorBigInt(sign * BigInt(pos.sizeE6) * pDiff, BigInt(FP_SCALE_NUM));

  const fundingDelta = market.cumFundingE9 - pos.entryCumFundingE9;
  // Long pays positive fundingDelta; Short receives positive fundingDelta
  const fundingPnlE6 = divFloorBigInt(
    -sign * BigInt(pos.sizeE6) * fundingDelta,
    BigInt(FP_SCALE_NUM),
  );

  const equityE6 = BigInt(pos.collateralE6) + rawPnlE6 + fundingPnlE6;
  const maintReqE6 = (BigInt(pos.sizeE6) * BigInt(maintenanceMarginBps)) / BigInt(BPS_DENOMINATOR);
  const isLiquidatable = equityE6 < maintReqE6;

  const rawPnlUsdc = Number(rawPnlE6) / USDC_UNIT;
  const fundingPnlUsdc = Number(fundingPnlE6) / USDC_UNIT;
  const netPnlUsdc = rawPnlUsdc + fundingPnlUsdc;
  const equityUsdc = Number(equityE6) / USDC_UNIT;
  const maintenanceMarginUsdc = Number(maintReqE6) / USDC_UNIT;
  const leverage = collateralUsdc > 0 ? sizeUsdc / collateralUsdc : 0;
  const marginRatioBps = sizeUsdc > 0 ? Math.round((equityUsdc / sizeUsdc) * BPS_DENOMINATOR) : 0;

  // Solve: collateral + fundingPnl + sign * size * (P_liq - entryProb) = maintReq
  const buffer = (collateralUsdc + fundingPnlUsdc - maintenanceMarginUsdc) / sizeUsdc;
  const rawLiqProb =
    pos.direction === PerpDirection.LongYes ? entryProb - buffer : entryProb + buffer;
  const liquidationProb = Math.min(1, Math.max(0, rawLiqProb));

  // Solvent full-liq bounty: min(nominalBounty, 50% * equity, locked collateral)
  // Insolvent full-liq bounty (equity <= 0): min(1% * locked collateral, nominalBounty) — matches Rust risk_engine.rs
  const nominalBounty = (sizeUsdc * liquidationBountyBps) / BPS_DENOMINATOR;
  const estimatedKeeperBountyUsdc = isLiquidatable
    ? equityUsdc > 0
      ? Math.min(nominalBounty, equityUsdc * 0.5, collateralUsdc)
      : Math.min(collateralUsdc * 0.01, nominalBounty)
    : Math.min(nominalBounty, collateralUsdc);

  return {
    isOpen: true,
    direction: pos.direction,
    sizeUsdc,
    collateralUsdc,
    entryProb,
    markProb,
    leverage,
    rawPnlUsdc,
    fundingPnlUsdc,
    netPnlUsdc,
    equityUsdc,
    maintenanceMarginUsdc,
    marginRatioBps,
    isLiquidatable,
    liquidationProb,
    estimatedKeeperBountyUsdc,
    hourlyFundingBps,
  };
}

/**
 * Preview metrics for opening a new perp position before submitting.
 * Mirrors on-chain `process_open_or_modify_perp`: user pays `collateral + openFee`,
 * while full `collateral` is posted as isolated margin (`pos.collateral_e6`).
 */
export function previewNewPerp(params: {
  direction: 0 | 1;
  collateralUsdc: number;
  leverageX: number;
  markProb: number;
  perpFeeBps?: number;
  maintenanceMarginBps?: number;
}): {
  sizeUsdc: number;
  openFeeUsdc: number;
  netCollateralUsdc: number;
  totalDebitUsdc: number;
  maintenanceMarginUsdc: number;
  liquidationProb: number;
  maxPayoffUsdc: number;
} {
  const {
    direction,
    collateralUsdc,
    leverageX,
    markProb,
    perpFeeBps = 10,
    maintenanceMarginBps = DEFAULT_MAINTENANCE_MARGIN_BPS,
  } = params;
  const sizeUsdc = collateralUsdc * leverageX;
  const openFeeUsdc = (sizeUsdc * perpFeeBps) / BPS_DENOMINATOR;
  const netCollateralUsdc = collateralUsdc;
  const totalDebitUsdc = collateralUsdc + openFeeUsdc;
  const maintenanceMarginUsdc = (sizeUsdc * maintenanceMarginBps) / BPS_DENOMINATOR;
  const buffer = sizeUsdc > 0 ? (collateralUsdc - maintenanceMarginUsdc) / sizeUsdc : 0;
  const liqProb = direction === 0 ? markProb - buffer : markProb + buffer;
  const maxPayoffUsdc = direction === 0 ? sizeUsdc * (1 - markProb) : sizeUsdc * markProb;
  return {
    sizeUsdc,
    openFeeUsdc,
    netCollateralUsdc,
    totalDebitUsdc,
    maintenanceMarginUsdc,
    liquidationProb: Math.min(1, Math.max(0, liqProb)),
    maxPayoffUsdc,
  };
}

// ============================================================================
// pm-AMM vs CPMM Slippage Curve & LVR Reduction Analytics
// ============================================================================

export interface SlippageCurvePoint {
  prob: number;
  pmAmmSlippageBps: number;
  cpmmSlippageBps: number;
  pmAmmDepthUsd: number;
  cpmmDepthUsd: number;
}

/**
 * Compares PulsePM `pm-AMM` vs standard `CPMM (x*y=k)` across P in [0.02, 0.98]
 * for identical initial capital V_0 at P = 0.50.
 */
export function compareCpmmVsPmAmm(
  initialCapitalUsd: number,
  tradeSizeUsd: number,
  steps = 49,
): SlippageCurvePoint[] {
  // At P = 0.50:
  // pm-AMM: V(0.5) = L * phi(0) => L = V_0 / phi(0)
  // CPMM:   x_0 = y_0 = V_0, k = V_0^2; at P, x = V_0 * sqrt((1-P)/P), y = V_0 * sqrt(P/(1-P))
  const L = initialCapitalUsd / normalPdf(0);
  const points: SlippageCurvePoint[] = [];

  for (let i = 0; i < steps; i++) {
    const prob = 0.02 + (0.96 * i) / (steps - 1);
    const { xYes, yNo, z } = reservesFromProbL(prob, L);

    // Zero-fee slippage to isolate pure AMM curve geometry
    const pmQuote = quoteBuyYes(xYes, yNo, L, tradeSizeUsd, 0);

    // CPMM Buy YES with `tradeSizeUsd` complete sets:
    // Pool gets y_new = y + tradeSizeUsd, k = V_0^2 => x_new = k / y_new
    // yes_out = x + tradeSizeUsd - x_new
    const xCpmm = initialCapitalUsd * Math.sqrt((1 - prob) / prob);
    const yCpmm = initialCapitalUsd * Math.sqrt(prob / (1 - prob));
    const k = initialCapitalUsd * initialCapitalUsd;
    const yCpmmNew = yCpmm + tradeSizeUsd;
    const xCpmmNew = k / yCpmmNew;
    const cpmmSharesOut = Math.max(1e-9, xCpmm + tradeSizeUsd - xCpmmNew);
    const cpmmEffPrice = tradeSizeUsd / cpmmSharesOut;
    const cpmmSlippageBps = Math.max(0, ((cpmmEffPrice - prob) / prob) * 10_000);

    // Exact marginal USD depth per 1% probability move: 0.01 * P * (-V''(P))
    // pm-AMM: -V''(P) = L / phi(z)  => at P=0.50: 2*pi*V_0 (1.5708x deeper than CPMM!)
    // CPMM:   -V''(P) = V_0 / (2 * (P*(1-P))^1.5) => at P=0.50: 4*V_0
    const pmAmmDepthUsd = 0.01 * prob * (L / Math.max(1e-9, normalPdf(z)));
    const cpmmDepthUsd =
      0.01 * prob * (initialCapitalUsd / (2 * Math.pow(prob * (1 - prob), 1.5)));

    points.push({
      prob,
      pmAmmSlippageBps: pmQuote.priceImpactBps,
      cpmmSlippageBps,
      pmAmmDepthUsd,
      cpmmDepthUsd,
    });
  }
  return points;
}

export interface LvrTimelinePoint {
  progress: number; // t / T in [0, 1]
  tauDays: number;
  lRatio: number; // L(t) / L_0
  shelteredUsdcPct: number; // % of initial capital sheltered from expiry LVR
  cumLvrDynamicPct: number;
  cumLvrStaticPct: number;
  cumLvrCpmmPct: number;
}

export interface LvrSimulationResult {
  points: LvrTimelinePoint[];
  finalDynamicLvrPct: number;
  finalStaticLvrPct: number;
  finalCpmmLvrPct: number;
  reductionVsStaticPct: number;
  reductionVsCpmmPct: number;
  finalShelteredPct: number;
}

/** Deterministic Mulberry32 PRNG for reproducible Monte Carlo LVR trajectories. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Runs deterministic Monte Carlo LVR simulation comparing:
 *  1) PulsePM Dynamic pm-AMM (L(t) = L_0 * sqrt(tau/T))
 *  2) Static pm-AMM (L = L_0 constant)
 *  3) Standard CPMM (x*y = k)
 * All initialized with identical capital V_0 = 1.0 at P_0 = 0.50 (ATM binary option).
 */
export function simulateLvrComparison(params: {
  volatility?: number; // annualized vol, e.g. 0.75 (75%)
  horizonDays?: number; // e.g. 14 days
  steps?: number; // time slices
  paths?: number; // Monte Carlo paths
  seed?: number;
}): LvrSimulationResult {
  const volatility = Math.max(0.15, Math.min(2.5, params.volatility ?? 0.75));
  const horizonDays = Math.max(1, Math.min(90, params.horizonDays ?? 14));
  const steps = Math.max(20, Math.min(120, params.steps ?? 48));
  const paths = Math.max(40, Math.min(400, params.paths ?? 160));
  const seed = params.seed ?? 20261208;

  const T = horizonDays / 365;
  const dt = T / steps;
  const minTauYears = Math.min(T * 0.05, DEFAULT_MIN_TAU_SECS / (365 * 86_400));
  const L0 = 1 / normalPdf(0); // normalized so V_0 = 1.0

  const accDyn = new Float64Array(steps + 1);
  const accStatic = new Float64Array(steps + 1);
  const accCpmm = new Float64Array(steps + 1);
  const accSheltered = new Float64Array(steps + 1);

  const rand = mulberry32(seed);
  const gaussian = () => {
    const u1 = Math.max(1e-12, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };

  for (let p = 0; p < paths; p++) {
    let logMoneyness = 0; // ln(S/K) = 0 at t=0 -> ATM
    let prevProb = 0.5;
    let prevL = L0;
    let dynCum = 0;
    let staticCum = 0;
    let cpmmCum = 0;
    let sheltered = 0;

    for (let i = 1; i <= steps; i++) {
      const t = i * dt;
      const tau = Math.max(T - t, minTauYears);
      // Drift-neutral GBM step: d(ln S) = -0.5 * sigma^2 dt + sigma sqrt(dt) Z
      logMoneyness += -0.5 * volatility * volatility * dt + volatility * Math.sqrt(dt) * gaussian();
      const d2 = (logMoneyness - 0.5 * volatility * volatility * tau) / (volatility * Math.sqrt(tau));
      const nextProb = clampProb(normalCdf(d2));
      const dP = nextProb - prevProb;

      // Exact discrete LVR (Bregman divergence of concave pool value V(P)):
      // LVR_step = V(P_prev) + V'(P_prev)*(P_next - P_prev) - V(P_next) >= 0

      // 1) Static pm-AMM: V(P) = L0 * phi(z), V'(P) = x - y = -L0 * z
      const zPrev = normalInvCdf(prevProb);
      const zNext = normalInvCdf(nextProb);
      const vStaticPrev = L0 * normalPdf(zPrev);
      const vStaticNext = L0 * normalPdf(zNext);
      const vPrimeStatic = -L0 * zPrev;
      const lvrStaticStep = Math.max(0, vStaticPrev + vPrimeStatic * dP - vStaticNext);

      // 2) Dynamic pm-AMM: active liquidity is prevL during step, then decays to nextL
      const lRatioPrev = prevL / L0;
      const lvrDynStep = lRatioPrev * lvrStaticStep;
      const nextL = L0 * Math.sqrt(tau / T);
      if (nextL < prevL) {
        const withdrawnRatio = (prevL - nextL) / prevL;
        const activeValNow = (prevL / L0) * vStaticNext;
        // Matched pairs sheltered into risk-free USDC
        const zAbs = Math.abs(zNext);
        const matchedFraction =
          pmAmmG(zAbs) > 0 ? Math.min(pmAmmH(zAbs), pmAmmG(zAbs)) / normalPdf(zNext) : 0;
        sheltered += withdrawnRatio * activeValNow * Math.min(1, Math.max(0.35, matchedFraction));
      }

      // 3) CPMM x*y=k: V(P) = 2 * sqrt(P*(1-P)), V'(P) = (1 - 2P) / sqrt(P*(1-P))
      const sPrev = Math.sqrt(prevProb * (1 - prevProb));
      const sNext = Math.sqrt(nextProb * (1 - nextProb));
      const vCpmmPrev = 2 * sPrev;
      const vCpmmNext = 2 * sNext;
      const vPrimeCpmm = (1 - 2 * prevProb) / Math.max(1e-9, sPrev);
      const lvrCpmmStep = Math.max(0, vCpmmPrev + vPrimeCpmm * dP - vCpmmNext);

      staticCum += lvrStaticStep;
      dynCum += lvrDynStep;
      cpmmCum += lvrCpmmStep;

      accStatic[i] += staticCum;
      accDyn[i] += dynCum;
      accCpmm[i] += cpmmCum;
      accSheltered[i] += sheltered;

      prevProb = nextProb;
      prevL = Math.min(prevL, nextL);
    }
  }

  const points: LvrTimelinePoint[] = [];
  for (let i = 0; i <= steps; i++) {
    const progress = i / steps;
    const tauDays = Math.max((minTauYears * 365), horizonDays * (1 - progress));
    const lRatio = Math.sqrt(Math.max(minTauYears / T, 1 - progress));
    points.push({
      progress,
      tauDays,
      lRatio,
      shelteredUsdcPct: (accSheltered[i] / paths) * 100,
      cumLvrDynamicPct: (accDyn[i] / paths) * 100,
      cumLvrStaticPct: (accStatic[i] / paths) * 100,
      cumLvrCpmmPct: (accCpmm[i] / paths) * 100,
    });
  }

  const last = points[points.length - 1];
  const reductionVsStaticPct =
    last.cumLvrStaticPct > 0
      ? ((last.cumLvrStaticPct - last.cumLvrDynamicPct) / last.cumLvrStaticPct) * 100
      : 0;
  const reductionVsCpmmPct =
    last.cumLvrCpmmPct > 0
      ? ((last.cumLvrCpmmPct - last.cumLvrDynamicPct) / last.cumLvrCpmmPct) * 100
      : 0;

  return {
    points,
    finalDynamicLvrPct: last.cumLvrDynamicPct,
    finalStaticLvrPct: last.cumLvrStaticPct,
    finalCpmmLvrPct: last.cumLvrCpmmPct,
    reductionVsStaticPct,
    reductionVsCpmmPct,
    finalShelteredPct: last.shelteredUsdcPct,
  };
}

// ============================================================================
// PulsePM v2 Exact BigInt Microstructure & Risk Engine Parity
// (100% bit-exact mirror of `program/src/{pm_amm_math,risk_engine,processor}.rs`)
// ============================================================================

function e12ToQ40(vE12: bigint): bigint {
  return ((vE12 << Q40_SHIFT) + 500_000_000_000n) / 1_000_000_000_000n;
}

function invNQ40(n: bigint): bigint {
  return (ONE_Q40 + n / 2n) / n;
}

const LN2_Q40 = e12ToQ40(693_147_180_560n);
const INV_LN2_Q40 = e12ToQ40(1_442_695_040_889n);
const INV_N_Q40: readonly bigint[] = [
  0n,
  invNQ40(1n),
  invNQ40(2n),
  invNQ40(3n),
  invNQ40(4n),
  invNQ40(5n),
  invNQ40(6n),
  invNQ40(7n),
  invNQ40(8n),
  invNQ40(9n),
  invNQ40(10n),
  invNQ40(11n),
];

function ceilDivBigInt(num: bigint, den: bigint): bigint {
  if (den <= 0n) throw new Error('DivisionByZero');
  if (num === 0n) return 0n;
  return (num - 1n) / den + 1n;
}

function clampBigInt(v: bigint, lo: bigint, hi: bigint): bigint {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

function absDiffBigInt(a: bigint, b: bigint): bigint {
  return a >= b ? a - b : b - a;
}

function saturatingSubBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a - b : 0n;
}

/**
 * Exact BigInt mirror of Rust `pm_amm_math::exp_neg_q40(u_q40)`.
 * Division-free `exp(-u)` in Q40 binary fixed-point for `u_q40 >= 0`.
 */
export function expNegQ40(uQ40: bigint): bigint {
  if (uQ40 <= 0n) return ONE_Q40;
  if (uQ40 >= 30n * ONE_Q40) return 0n;

  const k = ((uQ40 + (LN2_Q40 >> 1n)) * INV_LN2_Q40) >> (2n * Q40_SHIFT);
  if (k >= 45n) return 0n;

  const x = k * LN2_Q40 - uQ40;
  let acc = ONE_Q40;
  for (let n = 9; n >= 1; n--) {
    const ax = (acc * x + HALF_Q40) >> Q40_SHIFT;
    const term = (ax * INV_N_Q40[n] + HALF_Q40) >> Q40_SHIFT;
    acc = ONE_Q40 + term;
  }
  if (acc <= 0n) return 0n;
  if (k === 0n) return acc;
  return (acc + (1n << (k - 1n))) >> k;
}

/**
 * Exact BigInt mirror of Rust `risk_engine::compute_ewma_mark_prob`.
 * Clamps observation time to `min(nowTs, expiryTs)`; when `dt == 0`, returns `ewmaMarkProbE9`
 * unchanged (`delta == 0` strictly, defeating same-slot flash-swap manipulation).
 * Computes Q40 exponential decay FIRST toward raw `lastProbE9`, then applies the post-decay
 * velocity clamp `|newMark - oldMark| <= maxMarkVelE9PerSec * dt` (time-subdivision invariant
 * against 1-second crank-spam EWMA freeze).
 */
export function computeEwmaMarkProb(
  lastProbE9: bigint,
  ewmaMarkProbE9: bigint,
  lastMarkTs: bigint,
  expiryTs: bigint,
  nowTs: bigint,
  ewmaHalfLifeSecs: number | bigint,
  maxMarkVelE9PerSec: number | bigint,
): { ewmaMarkProbE9: bigint; lastMarkTs: bigint } {
  const effTs = nowTs < expiryTs ? nowTs : expiryTs;
  if (effTs <= lastMarkTs) {
    return { ewmaMarkProbE9, lastMarkTs };
  }
  const dt = effTs - lastMarkTs;

  // 1. Exact Q40 exponential decay FIRST toward raw spot `lastProbE9`:
  //    decay_q40 = 2^(-dt / half_life) = exp(-dt * ln(2) / half_life).
  const halfLifeRaw = BigInt(ewmaHalfLifeSecs);
  const halfLife = halfLifeRaw > 1n ? halfLifeRaw : 1n;
  const uQ40 = (dt * LN2_Q40) / halfLife;
  const decayQ40 = expNegQ40(uQ40);

  let rawNew: bigint;
  if (ewmaMarkProbE9 >= lastProbE9) {
    const diff = ewmaMarkProbE9 - lastProbE9;
    const decayed = (diff * decayQ40 + HALF_Q40) >> Q40_SHIFT;
    rawNew = lastProbE9 + decayed;
  } else {
    const diff = lastProbE9 - ewmaMarkProbE9;
    const decayed = (diff * decayQ40 + HALF_Q40) >> Q40_SHIFT;
    rawNew = saturatingSubBigInt(lastProbE9, decayed);
  }

  // 2. Post-decay velocity clamp: |ewma_new - ewma| <= max_vel * dt.
  const maxStep = BigInt(maxMarkVelE9PerSec) * dt;
  const lo = saturatingSubBigInt(ewmaMarkProbE9, maxStep);
  const hi = ewmaMarkProbE9 + maxStep;
  const clampedNew = clampBigInt(rawNew, lo, hi);

  return {
    ewmaMarkProbE9: clampBigInt(clampedNew, MIN_PROB_E9_BIGINT, MAX_PROB_E9_BIGINT),
    lastMarkTs: effTs,
  };
}

export interface PerpSkewTransition {
  oldSkewE6: bigint;
  newSkewE6: bigint;
  newLongOiE6: bigint;
  newShortOiE6: bigint;
  flipsPolarity: boolean;
  reducesSkew: boolean;
  increasesSkew: boolean;
}

/**
 * Exact BigInt mirror of Rust `risk_engine::validate_perp_open_risk_caps` skew polarity
 * classification. Crossing zero (`long - short` flipping sign) NEVER qualifies as skew-reducing.
 */
export function classifyPerpSkewTransition(
  longOiE6: bigint,
  shortOiE6: bigint,
  direction: 0 | 1,
  addSizeE6: bigint,
): PerpSkewTransition {
  const oldSkewE6 = absDiffBigInt(longOiE6, shortOiE6);
  const newLongOiE6 = direction === PerpDirection.LongYes ? longOiE6 + addSizeE6 : longOiE6;
  const newShortOiE6 = direction === PerpDirection.ShortYes ? shortOiE6 + addSizeE6 : shortOiE6;
  const oldSigned = longOiE6 - shortOiE6;
  const newSigned = newLongOiE6 - newShortOiE6;
  const flipsPolarity =
    (oldSigned > 0n && newSigned < 0n) || (oldSigned < 0n && newSigned > 0n);
  const newSkewE6 = absDiffBigInt(newLongOiE6, newShortOiE6);
  const reducesSkew = !flipsPolarity && newSkewE6 < oldSkewE6;
  const increasesSkew = !reducesSkew;
  return {
    oldSkewE6,
    newSkewE6,
    newLongOiE6,
    newShortOiE6,
    flipsPolarity,
    reducesSkew,
    increasesSkew,
  };
}

export interface PerpOpenRiskCapsCheck extends PerpSkewTransition {
  ok: boolean;
  reason?: 'ProtocolPaused' | 'AdlModeActive' | 'OiCapExceeded';
}

/**
 * Exact BigInt mirror of Rust `risk_engine::validate_perp_open_risk_caps`:
 * enforces unconditional pause gating, 4*L gross OI cap, non-polarity-flipping skew
 * reduction, ADL open blocking, 2*L market skew cap, and global net OI insurance cap.
 */
export function validatePerpOpenRiskCaps(
  cfg: Pick<
    ProtocolConfigAccount,
    | 'paused'
    | 'badDebtE6'
    | 'insuranceVaultUsdc'
    | 'adlThresholdUsdc'
    | 'globalNetPerpOiE6'
    | 'maxSkewInsBps'
  >,
  market: Pick<MarketAccount, 'longOiE6' | 'shortOiE6' | 'lActiveE6'>,
  direction: 0 | 1,
  addSizeE6: bigint,
): PerpOpenRiskCapsCheck {
  const transition = classifyPerpSkewTransition(
    market.longOiE6,
    market.shortOiE6,
    direction,
    addSizeE6,
  );
  if (cfg.paused) {
    return { ok: false, reason: 'ProtocolPaused', ...transition };
  }
  const totalOi = transition.newLongOiE6 + transition.newShortOiE6;
  const maxTotalOi = market.lActiveE6 * 4n;
  if (totalOi > maxTotalOi) {
    return { ok: false, reason: 'OiCapExceeded', ...transition };
  }
  if (transition.increasesSkew) {
    if (isAdlActive(cfg)) {
      return { ok: false, reason: 'AdlModeActive', ...transition };
    }
    const maxMarketSkew = market.lActiveE6 * 2n;
    if (transition.newSkewE6 > maxMarketSkew) {
      return { ok: false, reason: 'OiCapExceeded', ...transition };
    }
    const newGlobalNetOi =
      saturatingSubBigInt(cfg.globalNetPerpOiE6, transition.oldSkewE6) + transition.newSkewE6;
    const maxGlobalNetOi = (cfg.insuranceVaultUsdc * BigInt(cfg.maxSkewInsBps)) / 10_000n;
    if (newGlobalNetOi > maxGlobalNetOi) {
      return { ok: false, reason: 'OiCapExceeded', ...transition };
    }
  }
  return { ok: true, ...transition };
}

/**
 * Exact BigInt mirror of Rust `risk_engine::compute_dual_fill_prob`.
 * - `isBuySide = true` (Open Long / Close Short): `min(PROB_MAX, max(spot, ewma) + skew_spread)`
 * - `isBuySide = false` (Open Short / Close Long): `max(PROB_MIN, min(spot, ewma) - skew_spread)`
 */
export function computeDualFillProb(
  lastProbE9: bigint,
  ewmaMarkProbE9: bigint,
  lActiveE6: bigint,
  isBuySide: boolean,
  increasesSkew: boolean,
  newSkewE6: bigint,
): bigint {
  let skewSpreadE9 = 0n;
  if (increasesSkew) {
    const denom = lActiveE6 > 1n ? lActiveE6 : 1n;
    const raw = (newSkewE6 * SKEW_SPREAD_SCALE_E9) / denom;
    skewSpreadE9 = raw < MAX_SKEW_SPREAD_E9 ? raw : MAX_SKEW_SPREAD_E9;
  }

  if (isBuySide) {
    const base = lastProbE9 > ewmaMarkProbE9 ? lastProbE9 : ewmaMarkProbE9;
    const sum = base + skewSpreadE9;
    return sum < MAX_PROB_E9_BIGINT ? sum : MAX_PROB_E9_BIGINT;
  } else {
    const base = lastProbE9 < ewmaMarkProbE9 ? lastProbE9 : ewmaMarkProbE9;
    const diff = saturatingSubBigInt(base, skewSpreadE9);
    return diff > MIN_PROB_E9_BIGINT ? diff : MIN_PROB_E9_BIGINT;
  }
}

/**
 * Exact BigInt mirror of Rust `pm_amm_math::compute_dynamic_swap_fee_bps`.
 * Evaluates post-trade toxicity divergence vs EWMA (1% deadband, up to +100 bps)
 * plus LVR expiry-decay gamma surcharge (up to +30 bps), capped at `max(baseFeeBps, 150)`.
 */
export function computeDynamicSwapFeeBps(
  baseFeeBps: number,
  pPostE9: bigint,
  ewmaMarkProbE9: bigint,
  lActiveE6: bigint,
  l0E6: bigint,
): number {
  const divE9 = absDiffBigInt(pPostE9, ewmaMarkProbE9);
  let toxBps = 0n;
  if (divE9 > 10_000_000n) {
    const excess = divE9 - 10_000_000n;
    const rawTox = (excess * 400n) / FP_SCALE;
    toxBps = rawTox < 100n ? rawTox : 100n;
  }

  let gammaBps = 0n;
  if (l0E6 > 0n && lActiveE6 < l0E6) {
    const decayBps = ((l0E6 - lActiveE6) * 10_000n) / l0E6;
    gammaBps = (decayBps * 30n) / 10_000n;
  }

  const base = BigInt(baseFeeBps);
  const cap = base > BigInt(MAX_DYNAMIC_SWAP_FEE_BPS) ? base : BigInt(MAX_DYNAMIC_SWAP_FEE_BPS);
  const total = base + toxBps + gammaBps;
  return Number(total < cap ? total : cap);
}

/** Returns true when protocol ADL mode is active (`badDebt > 0 || insurance < adlThreshold`). */
export function isAdlActive(
  cfg: Pick<ProtocolConfigAccount, 'badDebtE6' | 'insuranceVaultUsdc' | 'adlThresholdUsdc'>,
): boolean {
  return cfg.badDebtE6 > 0n || cfg.insuranceVaultUsdc < cfg.adlThresholdUsdc;
}

export type LiquidationPlan =
  | {
      kind: 'Healthy';
      equityE6: bigint;
      maintMarginE6: bigint;
    }
  | {
      kind: 'Partial';
      closeSizeE6: bigint;
      remainingSizeE6: bigint;
      chunkPnlE6: bigint;
      bountyE6: bigint;
      insPenaltyE6: bigint;
      newCollateralE6: bigint;
      postEquityE6: bigint;
    }
  | {
      kind: 'Full';
      closeSizeE6: bigint;
      rawPnlE6: bigint;
      bountyE6: bigint;
      toInsuranceE6: bigint;
      badDebtE6: bigint;
    };

export type LiquidationConfigParams = Partial<
  Pick<
    ProtocolConfigAccount,
    | 'maintenanceMarginBps'
    | 'liquidationBountyBps'
    | 'liqInsPenaltyBps'
    | 'targetPartialMarginBps'
    | 'insuranceVaultUsdc'
  >
>;

/**
 * Exact BigInt mirror of Rust `risk_engine::plan_active_liquidation`.
 * Solves closed-form scale-invariant partial close:
 *   `dS = ceil((m_target * S - 10_000 * E + 20_000) / (m_target - p_r))`
 * Assumes funding has been settled into `pos.collateralE6`, matching `processor.rs`.
 */
export function planActiveLiquidation(
  pos: Pick<PerpPositionAccount, 'direction' | 'sizeE6' | 'entryProbE9' | 'collateralE6'>,
  ewmaMarkProbE9: bigint,
  cfg: LiquidationConfigParams = {},
): LiquidationPlan {
  const maintMarginBps = BigInt(cfg.maintenanceMarginBps ?? DEFAULT_MAINTENANCE_MARGIN_BPS);
  const liqBountyBps = BigInt(cfg.liquidationBountyBps ?? DEFAULT_LIQUIDATION_BOUNTY_BPS);
  const liqInsPenBps = BigInt(cfg.liqInsPenaltyBps ?? DEFAULT_LIQ_INS_PENALTY_BPS);
  const mTarget = BigInt(cfg.targetPartialMarginBps ?? DEFAULT_TARGET_PARTIAL_MARGIN_BPS);
  const insuranceVault = cfg.insuranceVaultUsdc ?? 100_000_000_000n;

  const probDiff =
    pos.direction === PerpDirection.LongYes
      ? ewmaMarkProbE9 - pos.entryProbE9
      : pos.entryProbE9 - ewmaMarkProbE9;
  const rawPnl = divFloorBigInt(pos.sizeE6 * probDiff, FP_SCALE);
  const equity = pos.collateralE6 + rawPnl;
  const maintReq = (pos.sizeE6 * maintMarginBps) / 10_000n;

  if (equity >= maintReq) {
    return { kind: 'Healthy', equityE6: equity, maintMarginE6: maintReq };
  }

  const s = pos.sizeE6;
  const pR = liqBountyBps + liqInsPenBps;
  const critFloor = ceilDivBigInt(s * pR, 10_000n);
  const minDouble = MIN_PERP_COLLATERAL_E6 * 2n;

  if (mTarget > pR && equity > critFloor && s > minDouble) {
    const lhs = mTarget * s;
    const rhs = 10_000n * equity;
    if (lhs > rhs) {
      const num = lhs - rhs + 20_000n;
      const denom = mTarget - pR;
      const ds = ceilDivBigInt(num, denom);
      if (ds > 0n && ds < s) {
        const sRem = s - ds;
        if (sRem >= MIN_PERP_COLLATERAL_E6) {
          const chunkPnl = divFloorBigInt(ds * probDiff, FP_SCALE);
          const bounty = (ds * liqBountyBps) / 10_000n;
          const insPen = (ds * liqInsPenBps) / 10_000n;

          let cRem: bigint | null = null;
          if (chunkPnl <= 0n) {
            const chunkLoss = -chunkPnl;
            const totalDeduct = chunkLoss + bounty + insPen;
            if (pos.collateralE6 >= totalDeduct) {
              cRem = pos.collateralE6 - totalDeduct;
            }
          } else {
            const gain = chunkPnl < insuranceVault ? chunkPnl : insuranceVault;
            const cPlus = pos.collateralE6 + gain;
            const penTotal = bounty + insPen;
            if (cPlus >= penTotal) {
              cRem = cPlus - penTotal;
            }
          }

          if (cRem !== null && cRem >= MIN_PERP_COLLATERAL_E6) {
            const remPnl = divFloorBigInt(sRem * probDiff, FP_SCALE);
            const postEquity = cRem + remPnl;
            if (postEquity >= 0n && postEquity * 10_000n >= sRem * mTarget) {
              return {
                kind: 'Partial',
                closeSizeE6: ds,
                remainingSizeE6: sRem,
                chunkPnlE6: chunkPnl,
                bountyE6: bounty,
                insPenaltyE6: insPen,
                newCollateralE6: cRem,
                postEquityE6: postEquity,
              };
            }
          }
        }
      }
    }
  }

  // Fallback to 100% full liquidation
  const nominalBounty = (s * liqBountyBps) / 10_000n;
  let bounty: bigint;
  if (equity > 0n) {
    const halfEq = equity / 2n;
    const m1 = nominalBounty < halfEq ? nominalBounty : halfEq;
    bounty = m1 < pos.collateralE6 ? m1 : pos.collateralE6;
  } else {
    const onePct = pos.collateralE6 / 100n;
    bounty = onePct < nominalBounty ? onePct : nominalBounty;
  }
  const toInsurance = pos.collateralE6 - bounty;
  const badDebt = rawPnl < 0n ? saturatingSubBigInt(-rawPnl, toInsurance) : 0n;

  return {
    kind: 'Full',
    closeSizeE6: s,
    rawPnlE6: rawPnl,
    bountyE6: bounty,
    toInsuranceE6: toInsurance,
    badDebtE6: badDebt,
  };
}

/**
 * Exact BigInt mirror of Rust `processor::compute_pending_sheltered_e6`.
 * Computes unharvested Q40 MasterChef LP swap fees + LVR-sheltered USDC for a `SpotPosition`.
 */
export function computePendingShelteredUsdc(
  spot: Pick<SpotPositionAccount, 'lpShares' | 'shelteredDebtE6'>,
  market: Pick<MarketAccount, 'accShelteredPerLpQ40' | 'shelteredUsdcE6'>,
): bigint {
  if (spot.lpShares <= 0n) return 0n;
  const accrued = (spot.lpShares * market.accShelteredPerLpQ40) >> Q40_SHIFT;
  const pending = saturatingSubBigInt(accrued, spot.shelteredDebtE6);
  return pending < market.shelteredUsdcE6 ? pending : market.shelteredUsdcE6;
}
