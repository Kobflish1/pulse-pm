import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PerpDirection,
  compareCpmmVsPmAmm,
  computeDynamicLiquidity,
  computePerpMetrics,
  impliedProbFromReserves,
  invariantResidual,
  normalCdf,
  normalInvCdf,
  normalPdf,
  previewNewPerp,
  quoteBuyNo,
  quoteBuyYes,
  quoteSellNo,
  quoteSellYes,
  reservesFromProbL,
  reservesFromZL,
  simulateLvrComparison,
  syncDynamicLiquidityState,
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
    // Exact portfolio value identity: V(P) = P*x + (1-P)*y = L * phi(z)
    const portfolioVal = r.probYes * r.xYes + r.probNo * r.yNo;
    assert.ok(Math.abs(portfolioVal - r.poolValue) < 1e-5);
  }
});

test('Zero-fee Buy YES -> Sell YES and Buy NO -> Sell NO satisfy exact round-trip conservation', () => {
  const L = 150_000;
  const start = reservesFromProbL(0.42, L);

  // Buy YES with 5,000 USDC (0 fee), then immediately Sell all received YES shares via O(1) closed-form
  const buyYes = quoteBuyYes(start.xYes, start.yNo, L, 5_000, 0);
  assert.ok(buyYes.amountOut > 5_000, 'Buying YES below P=0.5 should yield more shares than USDC');
  assert.ok(buyYes.postProbYes > start.probYes, 'Buying YES must raise implied probability');
  assert.ok(
    Math.abs(invariantResidual(buyYes.xYesNew, buyYes.yNoNew, L)) < 1e-4,
    'Post-buy reserves must remain on invariant curve',
  );

  const sellYes = quoteSellYes(buyYes.xYesNew, buyYes.yNoNew, L, buyYes.amountOut, 0);
  assert.ok(
    Math.abs(sellYes.amountOut - 5_000) < 1e-4,
    `Buy->Sell YES conservation violated: got ${sellYes.amountOut}`,
  );
  assert.ok(
    Math.abs(sellYes.postProbYes - start.probYes) < 1e-6,
    'Round-trip sell should restore original probability',
  );

  // Symmetric test for NO outcome
  const buyNo = quoteBuyNo(start.xYes, start.yNo, L, 4_200, 0);
  assert.ok(buyNo.postProbYes < start.probYes, 'Buying NO must lower YES probability');
  assert.ok(Math.abs(invariantResidual(buyNo.xYesNew, buyNo.yNoNew, L)) < 1e-4);

  const sellNo = quoteSellNo(buyNo.xYesNew, buyNo.yNoNew, L, buyNo.amountOut, 0);
  assert.ok(
    Math.abs(sellNo.amountOut - 4_200) < 1e-4,
    `Buy->Sell NO conservation violated: got ${sellNo.amountOut}`,
  );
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
});

test('Dynamic L(t) decay preserves exact probability (zero price impact) & shelters USDC', () => {
  const L0 = 200_000;
  const openTs = 1_796_000_000;
  const expiryTs = openTs + 10 * 86_400; // 10 days
  const nowTs = openTs + 7.5 * 86_400; // 2.5 days left => tau/T = 0.25 => sqrt = 0.50

  const sched = computeDynamicLiquidity(L0, openTs, expiryTs, nowTs, 3_600);
  assert.ok(Math.abs(sched.decayRatio - 0.5) < 1e-9);
  assert.ok(Math.abs(sched.lTarget - 100_000) < 1e-6);

  const start = reservesFromZL(0.65, L0);
  const synced = syncDynamicLiquidityState(start.xYes, start.yNo, L0, sched.lTarget);
  const postImplied = impliedProbFromReserves(synced.xYesNew, synced.yNoNew, synced.lActiveNew);

  assert.ok(
    Math.abs(postImplied.probYes - start.probYes) < 1e-9,
    'Dynamic liquidity decay must have ZERO price impact',
  );
  assert.ok(synced.shelteredUsdcAdded > 0, 'Decay must shelter matched USDC pairs');
  assert.ok(Math.abs(invariantResidual(synced.xYesNew, synced.yNoNew, synced.lActiveNew)) < 1e-5);
});

test('Linear Probability Perp accounting: 5x leverage -12% move triggers exact liquidation', () => {
  // 5x Long YES: collateral = $100, size = 500 contracts, entry P = 0.50
  const pos = {
    isOpen: true,
    direction: PerpDirection.LongYes,
    sizeE6: 500_000_000n,
    entryProbE9: 500_000_000n,
    collateralE6: 100_000_000n,
    entryCumFundingE9: 0n,
  };

  // At P = 0.50 -> equity = $100, marginRatio = 2000 bps (20%), healthy
  const healthy = computePerpMetrics(pos, {
    lastProbE9: 500_000_000n,
    cumFundingE9: 0n,
    longOiE6: 500_000_000n,
    shortOiE6: 0n,
    lActiveE6: 100_000_000_000n,
  });
  assert.equal(healthy.isLiquidatable, false);
  assert.equal(healthy.marginRatioBps, 2000);
  assert.ok(Math.abs(healthy.liquidationProb - 0.38) < 1e-6); // 0.50 - (100 - 40)/500 = 0.38

  // At P = 0.37 (-13% move) -> rawPnL = -65, equity = 35 < maintMargin (40) -> LIQUIDATABLE!
  const underwater = computePerpMetrics(pos, {
    lastProbE9: 370_000_000n,
    cumFundingE9: 0n,
    longOiE6: 500_000_000n,
    shortOiE6: 0n,
    lActiveE6: 100_000_000_000n,
  });
  assert.equal(underwater.isLiquidatable, true);
  assert.ok(Math.abs(underwater.equityUsdc - 35) < 1e-6);
  // Keeper bounty = min(2.5% * 500 = $12.50, 50% * $35 = $17.50, collateral $100) = $12.50
  assert.ok(Math.abs(underwater.estimatedKeeperBountyUsdc - 12.5) < 1e-6);

  // Verify previewNewPerp matches on-chain OpenOrModifyPerp exact liquidation threshold (-12% at 5x)
  const preview = previewNewPerp({
    direction: PerpDirection.LongYes,
    collateralUsdc: 100,
    leverageX: 5,
    markProb: 0.5,
  });
  assert.equal(preview.sizeUsdc, 500);
  assert.ok(Math.abs(preview.openFeeUsdc - 0.5) < 1e-9);
  assert.ok(Math.abs(preview.totalDebitUsdc - 100.5) < 1e-9);
  assert.ok(Math.abs(preview.liquidationProb - 0.38) < 1e-9);

  // Verify Rust div_floor_i128 parity on non-exact negative PnL (-1 nano-prob floors to -1 micro-USDC)
  const negFloor = computePerpMetrics(
    {
      ...pos,
      sizeE6: 1_000_000n,
      entryProbE9: 500_000_001n,
    },
    {
      lastProbE9: 500_000_000n,
      cumFundingE9: 0n,
      longOiE6: 1_000_000n,
      shortOiE6: 0n,
      lActiveE6: 100_000_000_000n,
    },
  );
  assert.equal(negFloor.rawPnlUsdc, -0.000001);
});

test('pm-AMM vs CPMM microstructure & Dynamic LVR reduction >= 40%', () => {
  const curve = compareCpmmVsPmAmm(100_000, 2_500, 49);
  assert.equal(curve.length, 49);
  // Across the active prediction trading core (P in [0.20, 0.80]), pm-AMM delivers up to pi/2 (1.57x)
  // deeper liquidity and ~36% lower slippage than CPMM for identical LP capital V_0.
  for (const targetP of [0.3, 0.5, 0.7]) {
    const pt = curve.find((c) => Math.abs(c.prob - targetP) < 0.011)!;
    assert.ok(
      pt.pmAmmSlippageBps < pt.cpmmSlippageBps,
      `Expected pm-AMM slippage (${pt.pmAmmSlippageBps.toFixed(2)}) < CPMM (${pt.cpmmSlippageBps.toFixed(2)}) at P=${targetP}`,
    );
  }
  const mid = curve.find((c) => Math.abs(c.prob - 0.5) < 0.011)!;
  const depthRatio = mid.pmAmmDepthUsd / mid.cpmmDepthUsd;
  assert.ok(
    Math.abs(depthRatio - Math.PI / 2) < 0.01,
    `Expected exact pi/2 (1.5708x) depth advantage at P=0.50, got ${depthRatio.toFixed(4)}x`,
  );

  const lvr = simulateLvrComparison({
    volatility: 0.8,
    horizonDays: 14,
    steps: 48,
    paths: 160,
    seed: 20261208,
  });
  assert.ok(
    lvr.reductionVsStaticPct >= 40,
    `Expected Dynamic pm-AMM LVR reduction vs Static >= 40%, got ${lvr.reductionVsStaticPct.toFixed(1)}%`,
  );
  assert.ok(
    lvr.reductionVsCpmmPct >= 40,
    `Expected Dynamic pm-AMM LVR reduction vs CPMM >= 40%, got ${lvr.reductionVsCpmmPct.toFixed(1)}%`,
  );
  assert.ok(lvr.finalShelteredPct > 20, 'Expected substantial sheltered USDC reserve');
});
