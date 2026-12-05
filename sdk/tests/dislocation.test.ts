import assert from 'node:assert/strict';
import test from 'node:test';
import {
  JUPITER_PERPS_URL,
  buildDeltaHedgeTicket,
  computeBlackScholesDigital,
  computeDislocationSignal,
  computeRealizedVolatility,
  fetchAllLiveFeeds,
  normalCdf,
} from '../dist/index.js';

test('Black-Scholes Digital Call probability Phi(d2), analytical Delta & Gamma match finite differences', () => {
  const spot = 63.17;
  const strike = 70.0;
  const tauYears = 14 / 365;
  const volatility = 0.85;
  const driftRate = 0.11;

  const bs = computeBlackScholesDigital({ spot, strike, tauYears, volatility, driftRate });
  assert.ok(bs.fairProb > 0.05 && bs.fairProb < 0.5);

  const eps = 0.01;
  const up = computeBlackScholesDigital({ spot: spot + eps, strike, tauYears, volatility, driftRate });
  const dn = computeBlackScholesDigital({ spot: spot - eps, strike, tauYears, volatility, driftRate });

  const numericDelta = (up.fairProb - dn.fairProb) / (2 * eps);
  assert.ok(
    Math.abs(bs.digitalDelta - numericDelta) < 1e-4,
    `Analytical delta ${bs.digitalDelta} != numeric delta ${numericDelta}`,
  );

  // Finite-difference check for exact digital gamma: d(Delta_BS)/dS === -phi(d2)*d1 / (S^2 * sigma^2 * tau)
  const numericGamma = (up.digitalDelta - dn.digitalDelta) / (2 * eps);
  assert.ok(
    Math.abs(bs.digitalGamma - numericGamma) < 1e-5,
    `Analytical gamma ${bs.digitalGamma} != numeric gamma ${numericGamma}`,
  );

  // ATM identity
  const atm = computeBlackScholesDigital({
    spot: 100,
    strike: 100,
    tauYears: 30 / 365,
    volatility: 0.6,
    driftRate: 0,
  });
  const expectedD2 = (-0.5 * 0.6 * 0.6 * (30 / 365)) / (0.6 * Math.sqrt(30 / 365));
  assert.ok(Math.abs(atm.fairProb - normalCdf(expectedD2)) < 1e-6);

  // Deep ITM & OTM monotonicity
  const deepItm = computeBlackScholesDigital({ spot: 250, strike: 50, tauYears: 7 / 365, volatility: 0.5 });
  const deepOtm = computeBlackScholesDigital({ spot: 20, strike: 150, tauYears: 7 / 365, volatility: 0.5 });
  assert.ok(deepItm.fairProb >= 0.99);
  assert.ok(deepOtm.fairProb <= 0.01);
});

test('Dislocation engine produces accurate BUY YES / BUY NO / FAIR signals & fee-adjusted breakeven edge', () => {
  const buyYesSig = computeDislocationSignal({
    spot: 65,
    strike: 70,
    tauYears: 14 / 365,
    volatility: 0.8,
    fundingApr: 0.1,
    ammProb: 0.25,
    positionNotionalUsd: 1_000,
    edgeThresholdBps: 50,
  });
  assert.equal(buyYesSig.signal, 'BUY YES');
  assert.equal(buyYesSig.jupPerpHedgeSide, 'SHORT PERP');
  assert.ok(buyYesSig.basisEdgeBps > 50);
  assert.ok(buyYesSig.totalFeeCostBps >= 20);
  assert.ok(buyYesSig.breakevenEdgeBps >= 50);
  assert.equal(buyYesSig.isProfitableAfterFees, true);
  assert.ok(buyYesSig.netEdgeAfterFeesBps > 0);
  assert.ok(Math.abs(buyYesSig.jupPerpHedgeNotionalUsd - buyYesSig.jupPerpHedgeUnits * 65) < 1e-6);

  const buyNoSig = computeDislocationSignal({
    spot: 65,
    strike: 70,
    tauYears: 14 / 365,
    volatility: 0.8,
    fundingApr: 0.1,
    ammProb: 0.8,
    positionNotionalUsd: 1_000,
    edgeThresholdBps: 50,
  });
  assert.equal(buyNoSig.signal, 'BUY NO');
  assert.equal(buyNoSig.jupPerpHedgeSide, 'LONG PERP');
  assert.equal(buyNoSig.isProfitableAfterFees, true);

  const fairSig = computeDislocationSignal({
    spot: 65,
    strike: 70,
    tauYears: 14 / 365,
    volatility: 0.8,
    fundingApr: 0.1,
    ammProb: buyYesSig.fairProb,
    edgeThresholdBps: 50,
  });
  assert.equal(fairSig.signal, 'FAIR');
  assert.equal(fairSig.jupPerpHedgeSide, 'NEUTRAL');
  assert.equal(fairSig.isProfitableAfterFees, false);
});

test('buildDeltaHedgeTicket generates honest actionable Jupiter Perps Δ-hedge ticket & copyable text', () => {
  const analysis = computeDislocationSignal({
    spot: 162,
    strike: 165,
    tauYears: 10 / 365,
    volatility: 0.85,
    fundingApr: 0.12,
    ammProb: 0.3,
    positionNotionalUsd: 500,
  });
  const ticket = buildDeltaHedgeTicket({
    asset: 'SOL',
    analysis,
    binaryNotionalUsd: 500,
    jupLeverageX: 5,
  });

  assert.equal(ticket.asset, 'SOL');
  assert.equal(ticket.pulseLeg.action, 'BUY YES');
  assert.equal(ticket.pulseLeg.isActionable, true);
  assert.equal(ticket.jupiterLeg.side, 'SHORT');
  assert.equal(ticket.jupiterLeg.jupiterPerpsUrl, JUPITER_PERPS_URL);
  assert.ok(ticket.jupiterLeg.sizeUnits > 0);
  assert.ok(Math.abs(ticket.jupiterLeg.suggestedCollateralUsd * 5 - ticket.jupiterLeg.notionalUsd) < 1e-6);
  assert.ok(ticket.copyableTicketText.includes('PulsePM v2 Δ-Hedge Ticket'));
  assert.ok(ticket.copyableTicketText.includes(JUPITER_PERPS_URL));
  assert.ok(ticket.honestyNotice.includes('without cross-cluster CPI'));
});

test('Realized volatility calculator computes exact annualized log-return stdev', () => {
  const closes = [100];
  for (let i = 0; i < 14; i++) {
    const r = i % 2 === 0 ? 0.02 : -0.02;
    closes.push(closes[closes.length - 1] * Math.exp(r));
  }
  const vol = computeRealizedVolatility(closes, 14);
  assert.ok(vol > 0.35 && vol < 0.45);
});

test('Live mainnet Jupiter Perps + Binance Perps + Coinbase feed integration', async (t) => {
  if (process.env.OFFLINE_TESTS === '1') {
    t.skip('OFFLINE_TESTS=1');
    return;
  }
  const feeds = await fetchAllLiveFeeds(8_000);
  for (const sym of ['SOL', 'BTC', 'ETH'] as const) {
    const f = feeds[sym];
    assert.ok(f.spotPrice > 0, `${sym} spot price must be positive`);
    assert.ok(
      f.sourcesOnline.length >= 2,
      `${sym} expected >= 2 live sources online, got ${f.sourcesOnline.join(',')}`,
    );
    assert.ok(f.realizedVol >= 0.15 && f.realizedVol <= 2.5);
  }
});
