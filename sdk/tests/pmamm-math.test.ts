import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ESTIMATED_CU_SWAP_BUY,
  ESTIMATED_CU_SWAP_SELL,
  PerpDirection,
  classifyPerpSkewTransition,
  compareCpmmVsPmAmm,
  computeDualFillProb,
  computeDynamicLiquidity,
  computeDynamicSwapFeeBps,
  computeEwmaMarkProb,
  computePerpMetrics,
  expNegQ40,
  impliedProbFromReserves,
  invariantResidual,
  isAdlActive,
  normalCdf,
  normalInvCdf,
  normalPdf,
  planActiveLiquidation,
  previewNewPerp,
  quoteBuyNo,
  quoteBuyYes,
  quoteSellNo,
  quoteSellYes,
  reservesFromProbL,
  reservesFromZL,
  simulateLvrComparison,
  syncDynamicLiquidityState,
  validatePerpOpenRiskCaps,
} from '../dist/index.js';

test('Standard normal PDF, CDF, and inverse CDF match reference accuracy', () => {
  assert.ok(Math.abs(normalPdf(0) - 0.3989422804) < 1e-8);
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-7);
  assert.ok(Math.abs(normalCdf(1) - 0.841344746) < 1e-6);
  assert.ok(Math.abs(normalCdf(-1) - 0.158655254) < 1e-6);
  assert.ok(Math.abs(normalCdf(1.9599639845) - 0.975) < 1e-6);
  assert.ok(Math.abs(normalCdf(3.090232306) - 0.999) < 1e-6);

  for (const p of [0.005, 0.05, 0.25, 0.5, 0.75, 0.95, 0.995]) {
    const z = normalInvCdf(p);
    assert.ok(Math.abs(normalCdf(z) - p) < 1e-6, `invCdf round-trip failed for p=${p}`);
  }
});

test('Paradigm pm-AMM invariant residual f(x,y;L)=0 holds across entire probability spectrum', () => {
  const L = 100_000;
  for (const prob of [0.02, 0.15, 0.35, 0.5, 0.65, 0.85, 0.98]) {
    const r = reservesFromProbL(prob, L);
    const res = invariantResidual(r.xYes, r.yNo, L);
    assert.ok(Math.abs(res) < 1e-5, `invariant residual too large at p=${prob}: ${res}`);
    const implied = impliedProbFromReserves(r.xYes, r.yNo, L);
    assert.ok(Math.abs(implied.probYes - prob) < 1e-6);
    const portfolioVal = r.probYes * r.xYes + r.probNo * r.yNo;
    assert.ok(Math.abs(portfolioVal - r.poolValue) < 1e-5);
  }
});

test('Zero-fee Buy YES -> Sell YES and Buy NO -> Sell NO satisfy exact round-trip conservation', () => {
  const L = 150_000;
  const start = reservesFromProbL(0.42, L);

  const buyYes = quoteBuyYes(start.xYes, start.yNo, L, 5_000, 0);
  assert.ok(buyYes.amountOut > 5_000);
  assert.ok(buyYes.postProbYes > start.probYes);
  assert.ok(Math.abs(invariantResidual(buyYes.xYesNew, buyYes.yNoNew, L)) < 1e-4);

  const sellYes = quoteSellYes(buyYes.xYesNew, buyYes.yNoNew, L, buyYes.amountOut, 0);
  assert.ok(Math.abs(sellYes.amountOut - 5_000) < 1e-4);
  assert.ok(Math.abs(sellYes.postProbYes - start.probYes) < 1e-6);

  const buyNo = quoteBuyNo(start.xYes, start.yNo, L, 4_200, 0);
  assert.ok(buyNo.postProbYes < start.probYes);
  assert.ok(Math.abs(invariantResidual(buyNo.xYesNew, buyNo.yNoNew, L)) < 1e-4);

  const sellNo = quoteSellNo(buyNo.xYesNew, buyNo.yNoNew, L, buyNo.amountOut, 0);
  assert.ok(Math.abs(sellNo.amountOut - 4_200) < 1e-4);
  assert.ok(Math.abs(sellNo.postProbYes - start.probYes) < 1e-6);
});

test('Swap fee split (20 bps = 80% LP / 20% Insurance) & positive price impact', () => {
  const L = 100_000;
  const start = reservesFromProbL(0.55, L);
  const q = quoteBuyYes(start.xYes, start.yNo, L, 2_000, 20);
  assert.ok(Math.abs(q.feeUsdc - 4) < 1e-9);
  assert.ok(Math.abs(q.lpFeeUsdc - 3.2) < 1e-9);
  assert.ok(Math.abs(q.insuranceFeeUsdc - 0.8) < 1e-9);
  assert.ok(q.priceImpactBps > 0);
  assert.equal(q.estimatedCu, ESTIMATED_CU_SWAP_BUY);
  assert.equal(ESTIMATED_CU_SWAP_BUY, 45_000);
  const sellQ = quoteSellYes(q.xYesNew, q.yNoNew, L, 100, 20);
  assert.equal(sellQ.estimatedCu, ESTIMATED_CU_SWAP_SELL);
  assert.equal(ESTIMATED_CU_SWAP_SELL, 19_800);
});

test('Dynamic L(t) decay preserves exact probability (zero price impact) & shelters USDC', () => {
  const L0 = 200_000;
  const openTs = 1_796_000_000;
  const expiryTs = openTs + 10 * 86_400;
  const nowTs = openTs + 7.5 * 86_400;

  const sched = computeDynamicLiquidity(L0, openTs, expiryTs, nowTs, 3_600);
  assert.ok(Math.abs(sched.decayRatio - 0.5) < 1e-9);
  assert.ok(Math.abs(sched.lTarget - 100_000) < 1e-6);

  const start = reservesFromZL(0.65, L0);
  const synced = syncDynamicLiquidityState(start.xYes, start.yNo, L0, sched.lTarget);
  const postImplied = impliedProbFromReserves(synced.xYesNew, synced.yNoNew, synced.lActiveNew);

  assert.ok(Math.abs(postImplied.probYes - start.probYes) < 1e-9);
  assert.ok(synced.shelteredUsdcAdded > 0);
  assert.ok(Math.abs(invariantResidual(synced.xYesNew, synced.yNoNew, synced.lActiveNew)) < 1e-5);
});

test('Linear Probability Perp accounting: 5x leverage -12% move & EWMA mark precedence', () => {
  const pos = {
    isOpen: true,
    direction: PerpDirection.LongYes,
    sizeE6: 500_000_000n,
    entryProbE9: 500_000_000n,
    collateralE6: 100_000_000n,
    entryCumFundingE9: 0n,
  };

  // Same-slot flash-crash of spot to 0.30 while EWMA stays at 0.50 -> NOT liquidatable!
  const flashShielded = computePerpMetrics(pos, {
    lastProbE9: 300_000_000n,
    ewmaMarkProbE9: 500_000_000n,
    cumFundingE9: 0n,
    longOiE6: 500_000_000n,
    shortOiE6: 0n,
    lActiveE6: 100_000_000_000n,
  });
  assert.equal(flashShielded.isLiquidatable, false);
  assert.equal(flashShielded.marginRatioBps, 2000);
  assert.ok(Math.abs(flashShielded.liquidationProb - 0.38) < 1e-6);

  // When EWMA catches up to 0.37 -> rawPnL = -65, equity = 35 < maintMargin (40) -> LIQUIDATABLE!
  const underwater = computePerpMetrics(pos, {
    lastProbE9: 370_000_000n,
    ewmaMarkProbE9: 370_000_000n,
    cumFundingE9: 0n,
    longOiE6: 500_000_000n,
    shortOiE6: 0n,
    lActiveE6: 100_000_000_000n,
  });
  assert.equal(underwater.isLiquidatable, true);
  assert.ok(Math.abs(underwater.equityUsdc - 35) < 1e-6);
  // 200 bps default bounty * $500 = $10.00
  assert.ok(Math.abs(underwater.estimatedKeeperBountyUsdc - 10) < 1e-6);

  const preview = previewNewPerp({
    direction: PerpDirection.LongYes,
    collateralUsdc: 100,
    leverageX: 5,
    markProb: 0.5,
  });
  assert.equal(preview.sizeUsdc, 500);
  assert.ok(Math.abs(preview.openFeeUsdc - 0.5) < 1e-9);
  assert.ok(Math.abs(preview.liquidationProb - 0.38) < 1e-9);

  // div_floor_i128 parity on -1 nano-prob
  const negFloor = computePerpMetrics(
    { ...pos, sizeE6: 1_000_000n, entryProbE9: 500_000_001n },
    {
      lastProbE9: 500_000_000n,
      cumFundingE9: 0n,
      longOiE6: 1_000_000n,
      shortOiE6: 0n,
      lActiveE6: 100_000_000_000n,
    },
  );
  assert.equal(negFloor.rawPnlUsdc, -0.000001);

  // Insolvent perp (equity <= 0) keeper bounty matches Rust risk_engine: min(1% * collateral, nominalBounty)
  const insolvent = computePerpMetrics(pos, {
    lastProbE9: 100_000_000n,
    ewmaMarkProbE9: 100_000_000n, // -200 USDC loss on $100 collateral -> equity = -$100 <= 0
    cumFundingE9: 0n,
    longOiE6: 500_000_000n,
    shortOiE6: 0n,
    lActiveE6: 100_000_000_000n,
  });
  assert.equal(insolvent.isLiquidatable, true);
  assert.ok(insolvent.equityUsdc < 0);
  assert.ok(
    Math.abs(insolvent.estimatedKeeperBountyUsdc - 1.0) < 1e-9,
    `Expected 1% of $100 collateral ($1.00), got ${insolvent.estimatedKeeperBountyUsdc}`,
  );
});

test('pm-AMM vs CPMM microstructure & Dynamic LVR reduction >= 40%', () => {
  const curve = compareCpmmVsPmAmm(100_000, 2_500, 49);
  assert.equal(curve.length, 49);
  for (const targetP of [0.3, 0.5, 0.7]) {
    const pt = curve.find((c) => Math.abs(c.prob - targetP) < 0.011)!;
    assert.ok(pt.pmAmmSlippageBps < pt.cpmmSlippageBps);
  }
  const mid = curve.find((c) => Math.abs(c.prob - 0.5) < 0.011)!;
  assert.ok(Math.abs(mid.pmAmmDepthUsd / mid.cpmmDepthUsd - Math.PI / 2) < 0.01);

  const lvr = simulateLvrComparison({
    volatility: 0.8,
    horizonDays: 14,
    steps: 48,
    paths: 160,
    seed: 20261208,
  });
  assert.ok(lvr.reductionVsStaticPct >= 40);
  assert.ok(lvr.reductionVsCpmmPct >= 40);
  assert.ok(lvr.finalShelteredPct > 20);
});

test('computeEwmaMarkProb: dt=0 flash-swap immunity, expiry clamp & Q40 expNegQ40 accuracy', () => {
  // expNegQ40(0) == 2^40
  assert.equal(expNegQ40(0n), 1n << 40n);
  // exp(-ln(2)) == 0.5 in Q40 (2^39)
  const ln2Q40 = ((693_147_180_560n << 40n) + 500_000_000_000n) / 1_000_000_000_000n;
  const half = expNegQ40(ln2Q40);
  const diff = half > (1n << 39n) ? half - (1n << 39n) : (1n << 39n) - half;
  assert.ok(diff <= 2n, `expNegQ40(ln2) drift too large: ${diff}`);

  // Same-slot flash-swap (dt = 0) yields strictly zero EWMA movement
  const sameSlot = computeEwmaMarkProb(950_000_000n, 500_000_000n, 1000n, 5000n, 1000n, 60, 2_500_000);
  assert.equal(sameSlot.ewmaMarkProbE9, 500_000_000n);
  assert.equal(sameSlot.lastMarkTs, 1000n);

  // Post-expiry clamp: now_ts > expiry_ts advances only to expiry_ts
  const atExpiry = computeEwmaMarkProb(600_000_000n, 500_000_000n, 4940n, 5000n, 9999n, 60, 2_500_000);
  assert.equal(atExpiry.lastMarkTs, 5000n);
  assert.equal(atExpiry.ewmaMarkProbE9, 550_000_000n);

  // Downward direction symmetry
  const down = computeEwmaMarkProb(400_000_000n, 500_000_000n, 1000n, 5000n, 1060n, 60, 2_500_000);
  assert.equal(down.ewmaMarkProbE9, 450_000_000n);

  // Post-decay velocity clamp golden value for dt=10 (spot=0.70, ewma=0.50 -> 521_820_256n)
  const step10 = computeEwmaMarkProb(700_000_000n, 500_000_000n, 1000n, 5000n, 1010n, 60, 2_500_000);
  assert.equal(step10.ewmaMarkProbE9, 521_820_256n);

  // 1-second crank-spam subdivision invariance (P0-06): 60 x 1s steps must match 1 x 60s step
  // closely instead of freezing 87x slower!
  const single60 = computeEwmaMarkProb(700_000_000n, 500_000_000n, 1000n, 5000n, 1060n, 60, 2_500_000);
  let spamEwma = 500_000_000n;
  let spamTs = 1000n;
  for (let s = 1n; s <= 60n; s++) {
    const step = computeEwmaMarkProb(700_000_000n, spamEwma, spamTs, 5000n, 1000n + s, 60, 2_500_000);
    spamEwma = step.ewmaMarkProbE9;
    spamTs = step.lastMarkTs;
  }
  const spamDelta =
    spamEwma > single60.ewmaMarkProbE9
      ? spamEwma - single60.ewmaMarkProbE9
      : single60.ewmaMarkProbE9 - spamEwma;
  assert.ok(spamEwma >= 599_000_000n && spamEwma <= 601_000_000n, `1s spam EWMA drifted: ${spamEwma}`);
  assert.ok(spamDelta < 100n, `Expected tight 1s subdivision invariance, got diff=${spamDelta}`);
});

test('classifyPerpSkewTransition & validatePerpOpenRiskCaps block pause, ADL & polarity-flipping ping-pong', () => {
  // Long OI = $10k, Short OI = $0 -> Short $19,999.999999 flips polarity -> MUST NOT reduce skew!
  const flip = classifyPerpSkewTransition(10_000_000_000n, 0n, PerpDirection.ShortYes, 19_999_999_999n);
  assert.equal(flip.flipsPolarity, true);
  assert.equal(flip.reducesSkew, false);
  assert.equal(flip.increasesSkew, true);

  // Genuine same-polarity counterbalancing Short $5k -> reduces skew!
  const reduce = classifyPerpSkewTransition(10_000_000_000n, 0n, PerpDirection.ShortYes, 5_000_000_000n);
  assert.equal(reduce.flipsPolarity, false);
  assert.equal(reduce.reducesSkew, true);
  assert.equal(reduce.increasesSkew, false);

  const baseCfg = {
    paused: false,
    badDebtE6: 0n,
    insuranceVaultUsdc: 100_000_000_000n,
    adlThresholdUsdc: 20_000_000_000n,
    globalNetPerpOiE6: 10_000_000_000n,
    maxSkewInsBps: 5000,
  };
  const baseMarket = {
    longOiE6: 10_000_000_000n,
    shortOiE6: 0n,
    lActiveE6: 20_000_000_000n,
  };

  // Unconditional pause enforcement even on skew-reducing trade
  const pausedCheck = validatePerpOpenRiskCaps(
    { ...baseCfg, paused: true },
    baseMarket,
    PerpDirection.ShortYes,
    5_000_000_000n,
  );
  assert.equal(pausedCheck.ok, false);
  assert.equal(pausedCheck.reason, 'ProtocolPaused');

  // ADL active blocks polarity-flipping overshoot Short $19,999.999999, allows genuine Short $5k
  const adlFlip = validatePerpOpenRiskCaps(
    { ...baseCfg, badDebtE6: 1_000_000n },
    baseMarket,
    PerpDirection.ShortYes,
    19_999_999_999n,
  );
  assert.equal(adlFlip.ok, false);
  assert.equal(adlFlip.reason, 'AdlModeActive');

  const adlReduce = validatePerpOpenRiskCaps(
    { ...baseCfg, badDebtE6: 1_000_000n },
    baseMarket,
    PerpDirection.ShortYes,
    5_000_000_000n,
  );
  assert.equal(adlReduce.ok, true);
  assert.equal(adlReduce.reducesSkew, true);
});

test('computeDualFillProb & computeDynamicSwapFeeBps: adverse-selection fills & toxicity surge', () => {
  // Long open fills at max(spot, ewma) + skew_spread
  const longFill = computeDualFillProb(
    550_000_000n,
    500_000_000n,
    10_000_000_000n,
    true,
    true,
    5_000_000_000n, // skew = 0.5 * L => +5_000_000 spread
  );
  assert.equal(longFill, 555_000_000n);

  // Skew spread capped at 25_000_000 (2.5%)
  const cappedLong = computeDualFillProb(
    550_000_000n,
    500_000_000n,
    10_000_000_000n,
    true,
    true,
    100_000_000_000n,
  );
  assert.equal(cappedLong, 575_000_000n);

  // Short open reducing skew pays 0 skew spread and fills at min(spot, ewma)
  const shortFill = computeDualFillProb(
    550_000_000n,
    500_000_000n,
    10_000_000_000n,
    false,
    false,
    0n,
  );
  assert.equal(shortFill, 500_000_000n);

  // Dynamic swap fee: inside 1% deadband at full liquidity -> base fee (20 bps)
  assert.equal(
    computeDynamicSwapFeeBps(20, 508_000_000n, 500_000_000n, 10_000_000_000n, 10_000_000_000n),
    20,
  );
  // Huge 40% post-trade dislocation + 50% L decay -> 20 + 100 (tox cap) + 15 (gamma) = 135 bps
  assert.equal(
    computeDynamicSwapFeeBps(20, 900_000_000n, 500_000_000n, 5_000_000_000n, 10_000_000_000n),
    135,
  );
  // Capped strictly at 150 bps even at extreme decay + dislocation
  assert.equal(
    computeDynamicSwapFeeBps(30, 999_000_000n, 500_000_000n, 100_000n, 10_000_000_000n),
    150,
  );
});

test('planActiveLiquidation: healthy, partial restoration >= 12%, full fallback & ADL detection', () => {
  const cfg = {
    maintenanceMarginBps: 800,
    liquidationBountyBps: 200,
    liqInsPenaltyBps: 100,
    targetPartialMarginBps: 1200,
    insuranceVaultUsdc: 100_000_000_000n,
    badDebtE6: 0n,
    adlThresholdUsdc: 20_000_000_000n,
  };
  assert.equal(isAdlActive(cfg), false);
  assert.equal(isAdlActive({ ...cfg, badDebtE6: 1n }), true);
  assert.equal(isAdlActive({ ...cfg, insuranceVaultUsdc: 19_999_999_999n }), true);

  // Healthy position
  const healthy = planActiveLiquidation(
    {
      direction: PerpDirection.LongYes,
      sizeE6: 1_000_000_000n,
      entryProbE9: 500_000_000n,
      collateralE6: 200_000_000n,
    },
    450_000_000n,
    cfg,
  );
  assert.equal(healthy.kind, 'Healthy');

  // Severe crash below 3% critical floor -> full liquidation with bad debt
  const full = planActiveLiquidation(
    {
      direction: PerpDirection.LongYes,
      sizeE6: 1_000_000_000n,
      entryProbE9: 500_000_000n,
      collateralE6: 200_000_000n,
    },
    200_000_000n, // -300 USDC loss > 200 USDC collateral
    cfg,
  );
  assert.equal(full.kind, 'Full');
  if (full.kind === 'Full') {
    assert.equal(full.closeSizeE6, 1_000_000_000n);
    assert.equal(full.bountyE6, 2_000_000n); // 1% of 200 USDC collateral when equity <= 0
    assert.equal(full.toInsuranceE6, 198_000_000n);
    assert.equal(full.badDebtE6, 102_000_000n);
    assert.equal(full.bountyE6 + full.toInsuranceE6, 200_000_000n);
  }
});
