import assert from 'node:assert/strict';
import test from 'node:test';
import { Keypair, PublicKey } from '@solana/web3.js';
import {
  FP_SCALE,
  type MarketAccount,
  MarketStatus,
  PYTH_FEEDS,
  PerpDirection,
  type PerpPositionAccount,
  type ProtocolConfigAccount,
  derivePythPushShard0Pda,
  hexToBytes,
} from '@pulsepm/sdk';
import {
  MAX_FUNDING_RATE_E9_PER_HOUR,
  checkPythSettlementEligibility,
  evaluateActiveLiquidationTarget,
  formatPendingPythSettlementLog,
  isMainModule,
  planCrankTelemetry,
  projectCumFundingE9,
  rankAdlCandidates,
  simulateFundingSettledCollateral,
} from '../dist/index.js';

function makeMarket(overrides: Partial<MarketAccount> = {}): MarketAccount {
  return {
    tag: 'PPMMKT02',
    marketId: 0n,
    authority: Keypair.generate().publicKey,
    symbol: 'SOL-80-DEC15',
    question: 'Will SOL >= $80?',
    assetCode: 0,
    strikePriceE6: 80_000_000n,
    openTs: 1_700_000_000n,
    expiryTs: 1_700_100_000n,
    minTauSecs: 3_600n,
    l0E6: 10_000_000_000n,
    lActiveE6: 10_000_000_000n,
    xYesE6: 5_000_000_000n,
    yNoE6: 5_000_000_000n,
    shelteredUsdcE6: 0n,
    shelteredYesE6: 0n,
    shelteredNoE6: 0n,
    totalLpShares: 5_000_000_000n,
    vaultUsdcE6: 5_000_000_000n,
    cumulativeVolumeE6: 0n,
    cumulativeFeesE6: 0n,
    lastProbE9: 500_000_000n,
    longOiE6: 0n,
    shortOiE6: 0n,
    cumFundingE9: 0n,
    lastFundingTs: 1_700_000_000n,
    oracleSpotE6: 80_000_000n,
    oracleFairProbE9: 500_000_000n,
    oracleUpdatedTs: 1_700_000_000n,
    pythFeedId: hexToBytes(PYTH_FEEDS.SOL.feedIdHex),
    ewmaMarkProbE9: 500_000_000n,
    lastMarkTs: 1_700_000_000n,
    ewmaHalfLifeSecs: 60,
    maxMarkVelE9PerSec: 2_500_000,
    accShelteredPerLpQ40: 0n,
    totalSwaps: 0n,
    totalPerpTrades: 0n,
    lastTradeTs: 1_700_000_000n,
    settlementBountyE6: 5_000_000n,
    settledPythConfE6: 0n,
    settledPythSlot: 0n,
    unresolvedLosingOiE6: 0n,
    status: MarketStatus.Active,
    bump: 255,
    ...overrides,
  };
}

function makePerp(
  marketPubkey: PublicKey,
  overrides: Partial<PerpPositionAccount> = {},
): PerpPositionAccount {
  return {
    tag: 'PPMPRP02',
    market: marketPubkey,
    owner: Keypair.generate().publicKey,
    direction: PerpDirection.LongYes,
    sizeE6: 500_000_000n,
    collateralE6: 100_000_000n,
    entryProbE9: 500_000_000n,
    entryCumFundingE9: 0n,
    realizedPnlE6: 0n,
    openedAtTs: 1_700_000_000n,
    partialLiqCount: 0,
    adlCount: 0,
    isOpen: true,
    bump: 254,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<ProtocolConfigAccount> = {}): ProtocolConfigAccount {
  return {
    tag: 'PPMCFG02',
    admin: Keypair.generate().publicKey,
    marketCount: 1n,
    insuranceVaultUsdc: 100_000_000_000n,
    totalLockedPerpCollateralE6: 1_000_000_000n,
    badDebtE6: 0n,
    adlThresholdUsdc: 20_000_000_000n,
    globalNetPerpOiE6: 0n,
    swapFeeBps: 20,
    perpFeeBps: 10,
    maxLeverageX: 5,
    maintenanceMarginBps: 800,
    liquidationBountyBps: 200,
    liqInsPenaltyBps: 100,
    targetPartialMarginBps: 1_200,
    maxSkewInsBps: 5_000,
    paused: false,
    bump: 255,
    ...overrides,
  };
}

test('projectCumFundingE9 matches fused Rust accrue_funding math including small skew & clamping', () => {
  // 1) Balanced or non-advancing clock or inactive market -> unchanged
  const balanced = makeMarket({ longOiE6: 1_000_000_000n, shortOiE6: 1_000_000_000n, cumFundingE9: 42n });
  assert.equal(projectCumFundingE9(balanced, 1_700_003_600n), 42n);

  const resolved = makeMarket({
    status: MarketStatus.ResolvedYes,
    longOiE6: 5_000_000_000n,
    shortOiE6: 0n,
    cumFundingE9: 100n,
  });
  assert.equal(projectCumFundingE9(resolved, 1_700_003_600n), 100n);

  const pastTs = makeMarket({ longOiE6: 5_000_000_000n, lastFundingTs: 1_700_000_500n, cumFundingE9: 77n });
  assert.equal(projectCumFundingE9(pastTs, 1_700_000_500n), 77n);

  // 2) Positive 50% skew over 1 hour (3600s) -> +25 bps = +2_500_000 e9
  const halfSkew = makeMarket({
    lActiveE6: 10_000_000_000n,
    longOiE6: 5_000_000_000n,
    shortOiE6: 0n,
    lastFundingTs: 1_700_000_000n,
    cumFundingE9: 10_000n,
  });
  assert.equal(projectCumFundingE9(halfSkew, 1_700_003_600n), 10_000n + 2_500_000n);

  // 3) Clamped extreme negative skew (|oiDiff| > lActiveE6) over 2 hours -> -100 bps = -10_000_000 e9
  const maxNegSkew = makeMarket({
    lActiveE6: 2_000_000_000n,
    longOiE6: 0n,
    shortOiE6: 5_000_000_000n, // -2.5x clamped to -1.0x
    lastFundingTs: 1_700_000_000n,
    cumFundingE9: 0n,
  });
  assert.equal(projectCumFundingE9(maxNegSkew, 1_700_007_200n), -2n * MAX_FUNDING_RATE_E9_PER_HOUR);

  // 4) Fused division preserves sub-hourly precision & matches Rust exact truncation
  //    skew = 100 / 10_000_000_000 * 1e9 = 10; dt = 720_000s
  //    fused: (10 * 5_000_000 * 720_000) / (1e9 * 3600) = 36_000_000_000_000 / 3_600_000_000_000 = 10
  //    (old unfused: (10 * 5_000_000) / 1e9 = 0 -> truncated to 0!)
  const tinySkew = makeMarket({
    lActiveE6: 10_000_000_000n,
    longOiE6: 100n,
    shortOiE6: 0n,
    lastFundingTs: 1_700_000_000n,
    expiryTs: 1_701_000_000n,
    cumFundingE9: 0n,
  });
  assert.equal(projectCumFundingE9(tinySkew, 1_700_720_000n), 10n);

  // 5) Clamped at expiryTs when freshNowTs > expiryTs
  const expClamped = makeMarket({
    lActiveE6: 1_000_000_000n,
    longOiE6: 1_000_000_000n,
    shortOiE6: 0n,
    lastFundingTs: 1_700_000_000n,
    expiryTs: 1_700_001_800n, // 30 minutes
    cumFundingE9: 0n,
  });
  assert.equal(projectCumFundingE9(expClamped, 1_700_099_999n), MAX_FUNDING_RATE_E9_PER_HOUR / 2n);
});

test('evaluateActiveLiquidationTarget projects funding to freshNowTs before computing margin & liq plan', () => {
  const mPubkey = Keypair.generate().publicKey;
  const cfg = makeConfig();
  // Position: 5x Long $500 size, $45 collateral (9.0% margin at stale cumFundingE9=0 -> HEALTHY!).
  // Over 6 hours of max +50 bps/hr positive skew funding (+3.0% = +30_000_000 e9),
  // Long owes 500 * 0.03 = $15 funding -> post-funding equity = $30 (6.0% < 8.0% maint) -> PARTIAL LIQ!
  const market = makeMarket({
    lActiveE6: 1_000_000_000n,
    longOiE6: 1_500_000_000n,
    shortOiE6: 0n,
    lastProbE9: 500_000_000n,
    ewmaMarkProbE9: 500_000_000n,
    lastMarkTs: 1_700_000_000n,
    lastFundingTs: 1_700_000_000n,
    expiryTs: 1_700_500_000n,
    cumFundingE9: 0n,
  });
  const pos = makePerp(mPubkey, {
    direction: PerpDirection.LongYes,
    sizeE6: 500_000_000n,
    collateralE6: 45_000_000n,
    entryProbE9: 500_000_000n,
    entryCumFundingE9: 0n,
  });

  // At t0 (dt=0), position is healthy (9.0% >= 8.0%)
  const evalAtT0 = evaluateActiveLiquidationTarget(pos, market, cfg, 1_700_000_000n);
  assert.equal(evalAtT0.metrics.isLiquidatable, false);
  assert.equal(evalAtT0.plan?.kind, 'Healthy');

  // At t0 + 6 hours (21,600s), projected funding pushes equity from $45 -> $30 (6.0% < 8.0%) => Partial Liq
  const evalAt6h = evaluateActiveLiquidationTarget(pos, market, cfg, 1_700_021_600n);
  assert.equal(evalAt6h.projectedCumFundingE9, 30_000_000n);
  assert.equal(evalAt6h.fundingPnlE6, -15_000_000n);
  assert.equal(evalAt6h.metrics.isLiquidatable, true);
  assert.equal(evalAt6h.metrics.marginRatioBps, 600);
  assert.equal(evalAt6h.plan?.kind, 'Partial');
  assert.ok(evalAt6h.estBountyUsdc > 0);

  // At t0 + 20 hours (72,000s), funding = 10% ($50 > $45 collateral) -> fundingExceedsColl => Full fallback
  const evalAt20h = evaluateActiveLiquidationTarget(pos, market, cfg, 1_700_072_000n);
  assert.equal(evalAt20h.fundingExceedsColl, true);
  assert.equal(evalAt20h.plan, null);
  assert.equal(evalAt20h.metrics.isLiquidatable, true);

  // Verify simulateFundingSettledCollateral directly for shortfall case
  const sim = simulateFundingSettledCollateral(
    pos,
    { cumFundingE9: evalAt20h.projectedCumFundingE9 },
    cfg.insuranceVaultUsdc,
  );
  assert.equal(sim.fundingExceedsColl, true);
  assert.equal(sim.collateralE6, 0n);
});

test('rankAdlCandidates enforces net funding PnL > 0, ranks by net ROI, and respects failedCandidates', () => {
  const mPubkey = Keypair.generate().publicKey;
  const nowTs = 1_700_072_000n; // +20 hours from t0 -> +10% cumFundingE9 (+100_000_000 e9) for Longs

  const market = makeMarket({
    lActiveE6: 2_000_000_000n,
    longOiE6: 3_000_000_000n, // Heavy side = LONG
    shortOiE6: 500_000_000n,
    lastProbE9: 650_000_000n,
    ewmaMarkProbE9: 650_000_000n,
    lastMarkTs: nowTs,
    lastFundingTs: 1_700_000_000n,
    expiryTs: 1_700_500_000n,
    cumFundingE9: 0n,
  });
  const cfg = makeConfig({ badDebtE6: 50_000_000n }); // ADL active via badDebt

  // Pos A (Long): rawPnl = +$40 (entry 0.57 -> 0.65 on $500), fundingPnl = -$50 (10% of $500) -> netPnl = -$10 <= 0 -> MUST BE EXCLUDED!
  const posAFundingWiped = {
    pubkey: Keypair.generate().publicKey,
    account: makePerp(mPubkey, {
      direction: PerpDirection.LongYes,
      sizeE6: 500_000_000n,
      collateralE6: 100_000_000n,
      entryProbE9: 570_000_000n,
      entryCumFundingE9: 0n,
    }),
  };

  // Pos B (Long): rawPnl = +$150 (entry 0.35 -> 0.65 on $500), fundingPnl = -$50 -> netPnl = +$100, coll=$200 -> net ROI = 50%
  const posBLowerRoi = {
    pubkey: Keypair.generate().publicKey,
    account: makePerp(mPubkey, {
      direction: PerpDirection.LongYes,
      sizeE6: 500_000_000n,
      collateralE6: 200_000_000n,
      entryProbE9: 350_000_000n,
      entryCumFundingE9: 0n,
    }),
  };

  // Pos C (Long): rawPnl = +$150 (entry 0.35 -> 0.65 on $500), entryCumFunding = 80_000_000 -> delta=20_000_000 -> fundingPnl=-$10 -> netPnl=+$140, coll=$100 -> net ROI = 140%
  const posCHigherRoi = {
    pubkey: Keypair.generate().publicKey,
    account: makePerp(mPubkey, {
      direction: PerpDirection.LongYes,
      sizeE6: 500_000_000n,
      collateralE6: 100_000_000n,
      entryProbE9: 350_000_000n,
      entryCumFundingE9: 80_000_000n,
    }),
  };

  // Pos D (Short): wrong OI side (light side) -> MUST BE EXCLUDED!
  const posDLightSide = {
    pubkey: Keypair.generate().publicKey,
    account: makePerp(mPubkey, {
      direction: PerpDirection.ShortYes,
      sizeE6: 500_000_000n,
      collateralE6: 100_000_000n,
      entryProbE9: 900_000_000n,
      entryCumFundingE9: 0n,
    }),
  };

  const ranked = rankAdlCandidates(
    [{ pubkey: mPubkey, account: market }],
    [posAFundingWiped, posBLowerRoi, posCHigherRoi, posDLightSide],
    cfg,
    nowTs,
  );

  assert.equal(ranked.length, 2, 'Only net-funding-profitable heavy-side positions are eligible');
  assert.equal(ranked[0].pos.pubkey.toBase58(), posCHigherRoi.pubkey.toBase58());
  assert.equal(ranked[0].netPnlE6, 140_000_000n);
  assert.equal(ranked[1].pos.pubkey.toBase58(), posBLowerRoi.pubkey.toBase58());
  assert.equal(ranked[1].netPnlE6, 100_000_000n);

  // Excluding failed top candidate skips it cleanly and promotes #2
  const failed = new Set<string>([posCHigherRoi.pubkey.toBase58()]);
  const afterFail = rankAdlCandidates(
    [{ pubkey: mPubkey, account: market }],
    [posAFundingWiped, posBLowerRoi, posCHigherRoi, posDLightSide],
    cfg,
    nowTs,
    failed,
  );
  assert.equal(afterFail.length, 1);
  assert.equal(afterFail[0].pos.pubkey.toBase58(), posBLowerRoi.pubkey.toBase58());

  // When badDebt === 0 (low-insurance ADL) and skew === 0, zero candidates are eligible
  const lowInsCfg = makeConfig({
    badDebtE6: 0n,
    insuranceVaultUsdc: 10_000_000_000n,
    adlThresholdUsdc: 20_000_000_000n,
  });
  const flatMarket = { ...market, longOiE6: 1_000_000_000n, shortOiE6: 1_000_000_000n };
  const flatRanked = rankAdlCandidates(
    [{ pubkey: mPubkey, account: flatMarket }],
    [posCHigherRoi],
    lowInsCfg,
    nowTs,
  );
  assert.equal(flatRanked.length, 0);
});

test('checkPythSettlementEligibility enforces 4-arg Tier-1 unique crossing & Tier-2 30s liveness', () => {
  const expiryTs = 1_700_001_000n;

  // 1) Pre-expiry -> rejected (MarketNotExpired)
  const preExp = checkPythSettlementEligibility(
    { publishTime: 1_700_000_999n, prevPublishTime: 1_700_000_990n },
    expiryTs,
    1_700_000_999n,
  );
  assert.equal(preExp.ok, false);
  assert.equal(preExp.reason, 'MarketNotExpired');

  // 2) Tier-1 unique expiry crossing (prev < expiry <= pub, pub <= now + 30) -> ACCEPTED (tier 1)
  const tier1Cross = checkPythSettlementEligibility(
    { publishTime: 1_700_001_002n, prevPublishTime: 1_700_000_995n },
    expiryTs,
    1_700_001_010n,
  );
  assert.equal(tier1Cross.ok, true);
  assert.equal(tier1Cross.tier, 1);
  assert.equal(tier1Cross.isUniqueExpiryCrossing, true);
  assert.equal(tier1Cross.needsHermesCrossingVaa, false);

  // 3) Tier-1 historical cherry-pick (prev >= expiry within 600s window) -> REJECTED + flags Hermes crossing VAA!
  const tier1CherryPick = checkPythSettlementEligibility(
    { publishTime: 1_700_001_120n, prevPublishTime: 1_700_001_105n },
    expiryTs,
    1_700_001_125n,
  );
  assert.equal(tier1CherryPick.ok, false);
  assert.equal(tier1CherryPick.reason, 'InvalidSettlementWindow');
  assert.equal(tier1CherryPick.needsHermesCrossingVaa, true);

  // 4) Tier-2 (> expiry + 600s) STILL accepts unique crossing update even when old
  const tier2Cross = checkPythSettlementEligibility(
    { publishTime: 1_700_001_003n, prevPublishTime: 1_700_000_998n },
    expiryTs,
    1_700_002_000n,
  );
  assert.equal(tier2Cross.ok, true);
  assert.equal(tier2Cross.tier, 2);

  // 5) Tier-2 fresh live update (now - pub <= 30s) -> ACCEPTED (tier 2)
  const tier2Fresh = checkPythSettlementEligibility(
    { publishTime: 1_700_001_975n, prevPublishTime: 1_700_001_960n },
    expiryTs,
    1_700_002_000n,
  );
  assert.equal(tier2Fresh.ok, true);
  assert.equal(tier2Fresh.tier, 2);
  assert.equal(tier2Fresh.needsHermesFreshVaa, false);

  // 6) Tier-2 stale live update (now - pub = 31s > 30s) -> REJECTED + flags Hermes fresh VAA!
  const tier2Stale = checkPythSettlementEligibility(
    { publishTime: 1_700_001_969n, prevPublishTime: 1_700_001_950n },
    expiryTs,
    1_700_002_000n,
  );
  assert.equal(tier2Stale.ok, false);
  assert.equal(tier2Stale.reason, 'OraclePriceStale');
  assert.equal(tier2Stale.needsHermesFreshVaa, true);

  // 7) Forward clock skew > +30s -> REJECTED
  const futureSkew = checkPythSettlementEligibility(
    { publishTime: 1_700_001_045n, prevPublishTime: 1_700_000_995n },
    expiryTs,
    1_700_001_010n,
  );
  assert.equal(futureSkew.ok, false);
  assert.equal(futureSkew.reason, 'OraclePriceStale');
});

test('planCrankTelemetry enforces canonical shard-0 Pyth PDA, monotonic publishTime, and preserves oracleFairProbE9 offline', () => {
  const solFeedId = hexToBytes(PYTH_FEEDS.SOL.feedIdHex);
  const [canonicalSolPda] = derivePythPushShard0Pda(solFeedId);
  const nowTs = 1_700_000_100n;
  const market = makeMarket({
    pythFeedId: solFeedId,
    oracleUpdatedTs: 1_700_000_050n,
    oracleSpotE6: 82_000_000n,
    oracleFairProbE9: 540_000_000n,
  });

  const offlineFeed = {
    spotPrice: 80,
    realizedVol: 0.75,
    fundingApr: 0,
    sourcesOnline: [] as string[],
  };

  // 1) Offline external feed + stale/equal Pyth publishTime -> skip Pyth PDA AND preserve oracleFairProbE9 (pass 0n)
  const stalePyth = {
    pda: canonicalSolPda,
    priceUsd: 83,
    publishTime: 1_700_000_050n, // NOT > oracleUpdatedTs
    isFullVerification: true,
  };
  const planSkip = planCrankTelemetry(market, offlineFeed, stalePyth, nowTs);
  assert.equal(planSkip.pythPriceUpdate, undefined);
  assert.equal(planSkip.oracleSpotE6, 0n);
  assert.equal(planSkip.oracleFairProbE9, 0n);
  assert.equal(planSkip.preservedExistingFairProb, true);

  // 2) Non-canonical Pyth PDA rejected even with newer publishTime
  const fakePdaPyth = {
    pda: Keypair.generate().publicKey,
    priceUsd: 84,
    publishTime: 1_700_000_090n,
    isFullVerification: true,
  };
  const planWrongPda = planCrankTelemetry(market, offlineFeed, fakePdaPyth, nowTs);
  assert.equal(planWrongPda.pythPriceUpdate, undefined);
  assert.equal(planWrongPda.willUpdatePythOnChain, false);

  // 3) Canonical shard-0 Pyth PDA + strictly newer fresh publishTime -> attaches Pyth PDA & computes live fair prob
  const freshPyth = {
    pda: canonicalSolPda,
    priceUsd: 85,
    publishTime: 1_700_000_095n,
    isFullVerification: true,
  };
  const planSync = planCrankTelemetry(market, offlineFeed, freshPyth, nowTs);
  assert.equal(planSync.willUpdatePythOnChain, true);
  assert.ok(planSync.pythPriceUpdate?.equals(canonicalSolPda));
  assert.equal(planSync.oracleSpotE6, 85_000_000n);
  assert.ok(planSync.oracleFairProbE9 > 0n && planSync.oracleFairProbE9 <= FP_SCALE);
  assert.equal(planSync.preservedExistingFairProb, false);
});

test('rankAdlCandidates enforces non-polarity-flipping skew cap when badDebt === 0 and fundingLoss > collateral', () => {
  const mPubkey = Keypair.generate().publicKey;
  const nowTs = 1_700_000_000n;
  // Market skewed Long by $300 ($800 Long vs $500 Short); ADL active via low insurance (badDebt == 0).
  const market = makeMarket({
    lActiveE6: 2_000_000_000n,
    longOiE6: 800_000_000n,
    shortOiE6: 500_000_000n,
    lastProbE9: 800_000_000n,
    ewmaMarkProbE9: 800_000_000n,
    lastMarkTs: nowTs,
    lastFundingTs: nowTs,
    cumFundingE9: 250_000_000n, // +25% cum funding
  });
  const lowInsCfg = makeConfig({
    badDebtE6: 0n,
    insuranceVaultUsdc: 10_000_000_000n,
    adlThresholdUsdc: 20_000_000_000n,
  });

  // Pos size=$500 > oldSkew=$300 with fundingLoss=$125 > coll=$100:
  // Would force full close of $500 > $300 skew -> flipping polarity! Rust rejects -> keeper must skip!
  const posWouldFlip = {
    pubkey: Keypair.generate().publicKey,
    account: makePerp(mPubkey, {
      direction: PerpDirection.LongYes,
      sizeE6: 500_000_000n,
      collateralE6: 100_000_000n,
      entryProbE9: 400_000_000n, // rawPnl = +$200, fundingPnl = -$125, netPnl = +$75
      entryCumFundingE9: 0n,
    }),
  };
  assert.equal(
    rankAdlCandidates([{ pubkey: mPubkey, account: market }], [posWouldFlip], lowInsCfg, nowTs).length,
    0,
  );

  // Under badDebt > 0, full close is allowed even when size > oldSkew!
  const badDebtCfg = makeConfig({ badDebtE6: 10_000_000n });
  const withBadDebt = rankAdlCandidates(
    [{ pubkey: mPubkey, account: market }],
    [posWouldFlip],
    badDebtCfg,
    nowTs,
  );
  assert.equal(withBadDebt.length, 1);
  assert.equal(withBadDebt[0].closeSizeE6, 500_000_000n);
  assert.equal(withBadDebt[0].netPnlE6, 75_000_000n);
});

test('simulateFundingSettledCollateral caps positive funding gain by insuranceVaultUsdc', () => {
  const mPubkey = Keypair.generate().publicKey;
  const pos = makePerp(mPubkey, {
    direction: PerpDirection.ShortYes,
    sizeE6: 1_000_000_000n,
    collateralE6: 200_000_000n,
    entryCumFundingE9: 0n,
  });
  // Short receives +10% funding = +$100, but insurance only has $40 -> gain capped at $40
  const res = simulateFundingSettledCollateral(pos, { cumFundingE9: 100_000_000n }, 40_000_000n);
  assert.equal(res.fundingExceedsColl, false);
  assert.equal(res.fundingPnlE6, 100_000_000n);
  assert.equal(res.collateralE6, 240_000_000n);
});

test('isMainModule guard prevents CLI execution when keeper module is imported by tests', () => {
  assert.equal(isMainModule('file:///tmp/dist/index.js', '/tmp/tests/keeper-core.test.ts'), false);
  assert.equal(isMainModule('file:///tmp/dist/index.js', undefined), false);
  assert.equal(isMainModule('file:///tmp/dist/index.js', '/tmp/dist/index.js'), true);
});

test('P1-RES-01B exposes explicit Tier-1/Tier-2 status, secsUntilTier2 countdown, and honest Hermes VAA messaging', () => {
  const expiryTs = 1_700_001_000n;

  // 1) Missed 1s Tier-1 crossing tick at now = expiry + 125s => secsUntilTier2 = 475s
  const nowTier1 = 1_700_001_125n;
  const missedCrossingPrice = { publishTime: 1_700_001_120n, prevPublishTime: 1_700_001_105n };
  const tier1Missed = checkPythSettlementEligibility(missedCrossingPrice, expiryTs, nowTier1);
  assert.equal(tier1Missed.ok, false);
  assert.equal(tier1Missed.windowPhase, 'tier1_crossing_only');
  assert.equal(tier1Missed.secsUntilTier2, 475);
  assert.equal(tier1Missed.needsHermesCrossingVaa, true);

  const tier1Msg = formatPendingPythSettlementLog(
    3n,
    'SOL-LIVE-PYTH',
    tier1Missed,
    missedCrossingPrice,
    expiryTs,
    nowTier1,
    {
      feedIdHex: PYTH_FEEDS.SOL.feedIdHex,
      vaaHex: 'abcd'.repeat(16),
      publishTime: 1_700_001_001n,
      priceUsd: 82.45,
      mode: 'crossing',
    },
  );
  assert.ok(tier1Msg.includes('Tier-1 crossing missed on shard-0'));
  assert.ok(tier1Msg.includes('Tier-2 fallback in 475s'));
  assert.ok(tier1Msg.includes('keeper does not auto-post VAAs'));

  // 2) Exact Tier-1 upper boundary (now = expiry + 600s) => secsUntilTier2 = 0, still tier1_crossing_only
  const tier1Edge = checkPythSettlementEligibility(
    { publishTime: 1_700_001_595n, prevPublishTime: 1_700_001_590n },
    expiryTs,
    1_700_001_600n,
  );
  assert.equal(tier1Edge.ok, false);
  assert.equal(tier1Edge.windowPhase, 'tier1_crossing_only');
  assert.equal(tier1Edge.secsUntilTier2, 0);

  // 3) Tier-2 fallback active (now = expiry + 650s) with stale shard-0 => secsUntilTier2 = 0, tier2_fresh_fallback
  const nowTier2 = 1_700_001_650n;
  const staleTier2Price = { publishTime: 1_700_001_600n, prevPublishTime: 1_700_001_590n };
  const tier2Stale = checkPythSettlementEligibility(staleTier2Price, expiryTs, nowTier2);
  assert.equal(tier2Stale.ok, false);
  assert.equal(tier2Stale.windowPhase, 'tier2_fresh_fallback');
  assert.equal(tier2Stale.secsUntilTier2, 0);
  assert.equal(tier2Stale.needsHermesFreshVaa, true);

  const tier2Msg = formatPendingPythSettlementLog(
    3n,
    'SOL-LIVE-PYTH',
    tier2Stale,
    staleTier2Price,
    expiryTs,
    nowTier2,
    null,
  );
  assert.ok(tier2Msg.includes('Tier-2 fresh-live fallback ACTIVE (secsUntilTier2=0'));
});
