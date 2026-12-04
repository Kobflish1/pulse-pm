import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeBlackScholesDigital,
  computeDislocationSignal,
  computeRealizedVolatility,
  fetchAllLiveFeeds,
  normalCdf,
} from '../dist/index.js';

test('Black-Scholes Digital Call probability Phi(d2) & analytical Delta match finite difference', () => {
  const spot = 63.17;
  const strike = 70.0;
  const tauYears = 14 / 365;
  const volatility = 0.85;
  const driftRate = 0.11;

  const bs = computeBlackScholesDigital({ spot, strike, tauYears, volatility, driftRate });
  assert.ok(bs.fairProb > 0.05 && bs.fairProb < 0.5, `OTM call prob should be in (0.05, 0.5), got ${bs.fairProb}`);

  // Finite-difference derivative check: d(Phi(d2))/dS === phi(d2) / (S * sigma * sqrt(tau))
  const eps = 0.01;
  const up = computeBlackScholesDigital({ spot: spot + eps, strike, tauYears, volatility, driftRate });
  const dn = computeBlackScholesDigital({ spot: spot - eps, strike, tauYears, volatility, driftRate });
  const numericDelta = (up.fairProb - dn.fairProb) / (2 * eps);
  assert.ok(
    Math.abs(bs.digitalDelta - numericDelta) < 1e-4,
    `Analytical delta ${bs.digitalDelta} != numeric delta ${numericDelta}`,
  );

  // ATM identity: ln(1) = 0 => d2 = (r - 0.5*sigma^2)*tau / (sigma*sqrt(tau))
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

test('Dislocation engine produces accurate BUY YES / BUY NO / FAIR signals & Jupiter Perps hedge', () => {
  // Fair prob ~ 0.36; AMM mispriced low at 0.28 => +800 bps BUY YES => SHORT PERP hedge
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
  assert.ok(buyYesSig.jupPerpHedgeUnits > 0);
  assert.ok(Math.abs(buyYesSig.jupPerpHedgeNotionalUsd - buyYesSig.jupPerpHedgeUnits * 65) < 1e-6);

  // AMM mispriced high at 0.80 => negative edge => BUY NO => LONG PERP hedge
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
  assert.ok(buyNoSig.basisEdgeBps < -50);

  // Fair within threshold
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
});

test('Realized volatility calculator computes exact annualized log-return stdev', () => {
  // Alternating +2% / -2% daily log returns -> stdev ~= 0.02 * sqrt(n/(n-1)) * sqrt(365)
  const closes = [100];
  for (let i = 0; i < 14; i++) {
    const r = i % 2 === 0 ? 0.02 : -0.02;
    closes.push(closes[closes.length - 1] * Math.exp(r));
  }
  const vol = computeRealizedVolatility(closes, 14);
  assert.ok(vol > 0.35 && vol < 0.45, `Expected ~39.6% annualized vol, got ${(vol * 100).toFixed(2)}%`);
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
    assert.ok(f.realizedVol >= 0.15 && f.realizedVol <= 2.5, `${sym} vol out of bounds: ${f.realizedVol}`);
  }
});
