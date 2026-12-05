import assert from 'node:assert/strict';
import test from 'node:test';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import {
  DEVNET_PROGRAM_ID,
  EVENT_KIND_PERP,
  EVENT_KIND_RESOLVE,
  EVENT_KIND_SWAP,
  MAX_EVENT_HISTORY_LIMIT,
  PYTH_FEEDS,
  PYTH_PUSH_ORACLE_PROGRAM_ID,
  PerpDirection,
  PerpEventAction,
  SETTLEMENT_TIER2_MAX_AGE_SECS,
  VERIFICATION_LEVEL_FULL,
  VERIFICATION_LEVEL_PARTIAL,
  buildPythPriceUpdateV2Fixture,
  decodePriceUpdateV2,
  decodeProgramEventsFromLogs,
  derivePythPushShard0Pda,
  encodeBase64,
  encodePerpEvent,
  encodeResolveEvent,
  encodeSwapEvent,
  eventToTapePoint,
  fetchMarketEventHistory,
  findPythFeedById,
  getPythFeedConfig,
  getPythFeedIdBytes,
  getPythPdaForAsset,
  isZeroFeedId,
  parseVerifiedPythPrice,
  scalePythToE6,
  validatePythSettlementWindow,
} from '../dist/index.js';

test('Pyth scalePythToE6 covers expo in [-12, 0] with floor & ceil rounding', () => {
  // expo = -8 (live SOL/BTC/ETH feeds): divide by 100
  assert.equal(scalePythToE6(168_42500099n, -8, false), 168_425_000n);
  assert.equal(scalePythToE6(168_42500001n, -8, true), 168_425_001n);
  assert.equal(scalePythToE6(168_42500000n, -8, true), 168_425_000n);
  // expo = -6: identity
  assert.equal(scalePythToE6(123_456_789n, -6, false), 123_456_789n);
  // expo = -4: multiply by 100
  assert.equal(scalePythToE6(12_345n, -4, false), 1_234_500n);
  // expo = 0: multiply by 1e6
  assert.equal(scalePythToE6(42n, 0, false), 42_000_000n);
  // expo out of range rejects
  assert.throws(() => scalePythToE6(100n, -13, false), /unsupported expo/);
  assert.throws(() => scalePythToE6(100n, 1, false), /unsupported expo/);
});

test('Pyth decodePriceUpdateV2 handles Partial (0) 2-byte enum offset & ceil confBps; parseVerifiedPythPrice enforces all guards', () => {
  const solFeed = PYTH_FEEDS.SOL.feedIdHex;
  const btcFeed = PYTH_FEEDS.BTC.feedIdHex;
  const nowTs = 1_797_292_820n;

  // Partial (0) 134-byte fixture decodes cleanly with zero 1-byte offset shift!
  const partialFixture = buildPythPriceUpdateV2Fixture({
    feedId: solFeed,
    verificationLevel: VERIFICATION_LEVEL_PARTIAL,
    numSignatures: 7,
    rawPrice: 168_00000000n,
    rawConf: 50_000000n,
    publishTime: 1_797_292_810n,
    prevPublishTime: 1_797_292_795n,
    postedSlot: 310_000_001n,
  });
  assert.equal(partialFixture.length, 134);
  const decodedPartial = decodePriceUpdateV2(partialFixture);
  assert.equal(decodedPartial.verificationLevel, VERIFICATION_LEVEL_PARTIAL);
  assert.equal(decodedPartial.numSignatures, 7);
  assert.equal(decodedPartial.isFullVerification, false);
  assert.equal(decodedPartial.feedIdHex, solFeed);
  assert.equal(decodedPartial.rawPrice, 168_00000000n);
  assert.equal(decodedPartial.rawConf, 50_000000n);
  assert.equal(decodedPartial.publishTime, 1_797_292_810n);
  assert.equal(decodedPartial.prevPublishTime, 1_797_292_795n);
  assert.equal(decodedPartial.postedSlot, 310_000_001n);
  // parseVerifiedPythPrice strictly rejects VerificationLevel::Partial (0)
  assert.throws(
    () => parseVerifiedPythPrice(partialFixture, solFeed, nowTs),
    /VerificationLevel::Full/,
  );

  // Full (1) valid fixture exposes prevPublishTime on VerifiedPythPrice
  const validFixture = buildPythPriceUpdateV2Fixture({
    feedId: solFeed,
    verificationLevel: VERIFICATION_LEVEL_FULL,
    rawPrice: 168_00000000n,
    rawConf: 50_000000n,
    publishTime: 1_797_292_810n,
    prevPublishTime: 1_797_292_795n,
    postedSlot: 310_000_001n,
  });
  assert.equal(validFixture.length, 134);
  const verified = parseVerifiedPythPrice(validFixture, solFeed, nowTs);
  assert.equal(verified.publishTime, 1_797_292_810n);
  assert.equal(verified.prevPublishTime, 1_797_292_795n);
  assert.equal(verified.priceE6, 168_000_000n);

  // Reject feed_id mismatch
  assert.throws(() => parseVerifiedPythPrice(validFixture, btcFeed, nowTs), /feed_id mismatch/);

  // Reject prevPublishTime > publishTime
  const badPrevPub = buildPythPriceUpdateV2Fixture({
    feedId: solFeed,
    rawPrice: 168_00000000n,
    rawConf: 50_000000n,
    publishTime: 1_797_292_810n,
    prevPublishTime: 1_797_292_811n,
    postedSlot: 310_000_001n,
  });
  assert.throws(
    () => parseVerifiedPythPrice(badPrevPub, solFeed, nowTs),
    /prev_publish_time/,
  );

  // Exact BigInt boundary: 200.0 bps PASSES; 200.1 bps (200.9 bps) REJECTS & ceil confBps === 201!
  const exact200Bps = buildPythPriceUpdateV2Fixture({
    feedId: solFeed,
    rawPrice: 100_000_000000n,
    rawConf: 2_000_000000n, // exactly 200.0 bps
    publishTime: 1_797_292_810n,
    postedSlot: 310_000_001n,
  });
  assert.equal(decodePriceUpdateV2(exact200Bps).confBps, 200);
  assert.equal(parseVerifiedPythPrice(exact200Bps, solFeed, nowTs).rawConf, 2_000_000000n);

  const wide200Point9Bps = buildPythPriceUpdateV2Fixture({
    feedId: solFeed,
    rawPrice: 100_000_000000n,
    rawConf: 2_009_000000n, // 200.9 bps -> floor would mask as 200, ceil reports 201!
    publishTime: 1_797_292_810n,
    postedSlot: 310_000_001n,
  });
  assert.equal(decodePriceUpdateV2(wide200Point9Bps).confBps, 201);
  assert.throws(
    () => parseVerifiedPythPrice(wide200Point9Bps, solFeed, nowTs),
    /OracleConfidenceTooWide/,
  );

  // Reject forward clock skew > +30s
  const futureFixture = buildPythPriceUpdateV2Fixture({
    feedId: solFeed,
    rawPrice: 168_00000000n,
    rawConf: 50_000000n,
    publishTime: nowTs + 31n,
    postedSlot: 310_000_001n,
  });
  assert.throws(
    () => parseVerifiedPythPrice(futureFixture, solFeed, nowTs),
    /OraclePriceStale/,
  );
});

test('Pyth validatePythSettlementWindow enforces unique expiry crossing in Tier-1 & 30s Tier-2 liveness', () => {
  const exp = 1_797_292_800n;
  assert.equal(SETTLEMENT_TIER2_MAX_AGE_SECS, 30n);

  // Pre-expiry blocked
  assert.deepEqual(validatePythSettlementWindow(exp, exp - 1n, exp, exp - 1n), {
    ok: false,
    reason: 'MarketNotExpired',
  });
  // Publish time before expiry blocked
  assert.deepEqual(validatePythSettlementWindow(exp - 1n, exp - 5n, exp, exp + 10n), {
    ok: false,
    reason: 'InvalidSettlementWindow',
  });
  // prevPublishTime > publishTime blocked
  assert.deepEqual(validatePythSettlementWindow(exp + 5n, exp + 6n, exp, exp + 10n), {
    ok: false,
    reason: 'InvalidSettlementWindow',
  });
  // Tier-1 unique crossing (prev < expiry <= pub) ACCEPTED
  assert.deepEqual(validatePythSettlementWindow(exp + 2n, exp - 1n, exp, exp + 300n), {
    ok: true,
    tier: 1,
  });
  // Tier-1 cherry-picked non-crossing VAA (prev >= expiry) REJECTED!
  assert.deepEqual(validatePythSettlementWindow(exp + 120n, exp + 115n, exp, exp + 300n), {
    ok: false,
    reason: 'InvalidSettlementWindow',
  });
  // Tier-2 (now > exp + 600): unique crossing STILL ACCEPTED even hours later
  assert.deepEqual(validatePythSettlementWindow(exp + 2n, exp - 1n, exp, exp + 2000n), {
    ok: true,
    tier: 2,
  });
  // Tier-2 fresh live update (age == 30s <= 30s) ACCEPTED
  assert.deepEqual(validatePythSettlementWindow(exp + 970n, exp + 965n, exp, exp + 1000n), {
    ok: true,
    tier: 2,
  });
  // Tier-2 stale update (age == 31s > 30s) REJECTED
  assert.deepEqual(validatePythSettlementWindow(exp + 969n, exp + 965n, exp, exp + 1000n), {
    ok: false,
    reason: 'OraclePriceStale',
  });
});

test('Pyth feed registry, Push Oracle shard-0 PDA derivation & lookup helpers', () => {
  assert.equal(PYTH_PUSH_ORACLE_PROGRAM_ID, 'pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT');
  assert.equal(isZeroFeedId(new Uint8Array(32)), true);
  for (const asset of ['SOL', 'BTC', 'ETH'] as const) {
    const cfg = getPythFeedConfig(asset);
    const feedBytes = getPythFeedIdBytes(asset);
    assert.equal(feedBytes.length, 32);
    assert.equal(isZeroFeedId(feedBytes), false);
    assert.equal(getPythPdaForAsset(asset, 'devnet').toBase58(), cfg.devnetPda);
    assert.equal(derivePythPushShard0Pda(feedBytes)[0].toBase58(), cfg.devnetPda);
    assert.equal(findPythFeedById(feedBytes)?.asset, asset);
    assert.equal(findPythFeedById('0x' + cfg.feedIdHex)?.asset, asset);
  }
  assert.equal(findPythFeedById(new Uint8Array(32)), null);
});

test('decodeProgramEventsFromLogs parses PPMEVT02 frames & ignores foreign program data', () => {
  const trader = Keypair.generate().publicKey;
  const swapBytes = encodeSwapEvent({
    marketId: 0n,
    trader,
    isBuy: true,
    outcome: 0,
    amountInE6: 100_000_000n,
    amountOutE6: 180_000_000n,
    feeE6: 200_000n,
    spotProbE9: 550_000_000n,
    ewmaProbE9: 540_000_000n,
    ts: 1_796_500_000n,
  });
  const perpBytes = encodePerpEvent({
    marketId: 0n,
    trader,
    action: PerpEventAction.PartialLiq,
    direction: PerpDirection.LongYes,
    sizeDeltaE6: 555_555_578n,
    fillProbE9: 370_000_000n,
    ewmaProbE9: 370_000_000n,
    pnlOrBountyE6: 11_111_111n,
    ts: 1_796_500_060n,
  });
  const resolveBytes = encodeResolveEvent({
    marketId: 0n,
    outcome: 1,
    isPyth: true,
    settledSpotE6: 170_000_000n,
    settledConfE6: 350_000n,
    pythSlot: 310_001_000n,
    bountyE6: 5_000_000n,
    ts: 1_797_292_820n,
  });

  const foreignPid = Keypair.generate().publicKey.toBase58();
  const logs = [
    // Unattributed bare Program data must be rejected by default
    `Program data: ${encodeBase64(swapBytes)}`,
    // Foreign top-level program attempting to spoof PPMEVT02 must be rejected
    `Program ${foreignPid} invoke [1]`,
    `Program log: Program ${DEVNET_PROGRAM_ID} invoke [1]`,
    `Program data: ${encodeBase64(swapBytes)}`,
    `Program ${foreignPid} success`,
    // Legitimate PulsePM invocation with nested foreign CPI spoofing attempt
    `Program ${DEVNET_PROGRAM_ID} invoke [1]`,
    'Program log: PulsePM v2 test',
    `Program data: ${encodeBase64(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]))}`, // foreign data
    `Program data: ${encodeBase64(swapBytes)}`,
    `Program ${foreignPid} invoke [2]`,
    `Program data: ${encodeBase64(perpBytes)}`, // spoofed inside CPI -> MUST IGNORE!
    `Program ${foreignPid} success`,
    `Program data: ${encodeBase64(perpBytes)}`, // legitimate after CPI pop
    `Program data: ${encodeBase64(resolveBytes)}`,
    `Program ${DEVNET_PROGRAM_ID} success`,
  ];

  const events = decodeProgramEventsFromLogs(logs);
  assert.equal(events.length, 3);
  assert.equal(events[0].kind, EVENT_KIND_SWAP);
  assert.equal(events[1].kind, EVENT_KIND_PERP);
  assert.equal(events[2].kind, EVENT_KIND_RESOLVE);

  // Explicit programId override attributes strictly to that programId
  const foreignEvents = decodeProgramEventsFromLogs(logs, foreignPid);
  assert.equal(foreignEvents.length, 2);
  assert.equal(foreignEvents[0].kind, EVENT_KIND_SWAP);
  assert.equal(foreignEvents[1].kind, EVENT_KIND_PERP);
});

test('fetchMarketEventHistory enforces limit <= 25, err === null filtering, sort & 429 backoff', async () => {
  const marketPda = Keypair.generate().publicKey;
  const trader = Keypair.generate().publicKey;
  const evEarly = encodeSwapEvent({
    marketId: 2n,
    trader,
    isBuy: true,
    outcome: 0,
    amountInE6: 50_000_000n,
    amountOutE6: 90_000_000n,
    feeE6: 100_000n,
    spotProbE9: 510_000_000n,
    ewmaProbE9: 505_000_000n,
    ts: 1_796_500_010n,
  });
  const evLate = encodePerpEvent({
    marketId: 2n,
    trader,
    action: PerpEventAction.Open,
    direction: PerpDirection.ShortYes,
    sizeDeltaE6: 250_000_000n,
    fillProbE9: 505_000_000n,
    ewmaProbE9: 505_000_000n,
    pnlOrBountyE6: -250_000n,
    ts: 1_796_500_090n,
  });

  let observedLimit = 0;
  let sigAttempts = 0;
  const mockConnection = {
    getSignaturesForAddress: async (_addr: PublicKey, cfg: { limit: number }) => {
      observedLimit = cfg.limit;
      sigAttempts += 1;
      if (sigAttempts === 1) {
        throw new Error('429 Too Many Requests');
      }
      return [
        { signature: 'sig_late', slot: 200, blockTime: 1_796_500_090, err: null },
        { signature: 'sig_failed', slot: 150, blockTime: 1_796_500_050, err: { InstructionError: [0, { Custom: 6032 }] } },
        { signature: 'sig_early', slot: 100, blockTime: 1_796_500_010, err: null },
      ];
    },
    getTransactions: async (sigs: string[]) => {
      // Failed signature must never be requested!
      assert.deepEqual(sigs, ['sig_late', 'sig_early']);
      return [
        {
          slot: 200,
          blockTime: 1_796_500_090,
          meta: {
            err: null,
            logMessages: [
              `Program ${DEVNET_PROGRAM_ID} invoke [1]`,
              `Program data: ${encodeBase64(evLate)}`,
              `Program ${DEVNET_PROGRAM_ID} success`,
            ],
          },
        },
        {
          slot: 100,
          blockTime: 1_796_500_010,
          meta: {
            err: null,
            logMessages: [
              `Program ${DEVNET_PROGRAM_ID} invoke [1]`,
              `Program data: ${encodeBase64(evEarly)}`,
              `Program ${DEVNET_PROGRAM_ID} success`,
            ],
          },
        },
      ];
    },
  } as unknown as Connection;

  const history = await fetchMarketEventHistory(mockConnection, marketPda, {
    limit: 100, // must clamp to MAX_EVENT_HISTORY_LIMIT (25)
    marketId: 2n,
    baseDelayMs: 10,
  });

  assert.equal(observedLimit, MAX_EVENT_HISTORY_LIMIT);
  assert.equal(sigAttempts, 2, 'Should retry once after HTTP 429');
  assert.equal(history.length, 2);
  // Sorted chronologically ascending
  assert.equal(history[0].signature, 'sig_early');
  assert.equal(history[0].event.kind, EVENT_KIND_SWAP);
  assert.equal(history[1].signature, 'sig_late');
  assert.equal(history[1].event.kind, EVENT_KIND_PERP);
});

test('eventToTapePoint converts Swap, Perp, and Resolve events into UI chart points', () => {
  const trader = Keypair.generate().publicKey;
  const swapEv = decodeProgramEventsFromLogs([
    `Program ${DEVNET_PROGRAM_ID} invoke [1]`,
    `Program data: ${encodeBase64(
      encodeSwapEvent({
        marketId: 0n,
        trader,
        isBuy: false,
        outcome: 1,
        amountInE6: 100_000_000n,
        amountOutE6: 49_800_000n,
        feeE6: 200_000n,
        spotProbE9: 520_000_000n,
        ewmaProbE9: 515_000_000n,
        ts: 1_796_500_000n,
      }),
    )}`,
    `Program ${DEVNET_PROGRAM_ID} success`,
  ])[0];

  const pt = eventToTapePoint({ signature: 'sig_1', slot: 10, blockTime: 1_796_500_000, event: swapEv });
  assert.equal(pt.kind, 'swap');
  assert.equal(pt.sideLabel, 'SELL NO');
  assert.ok(Math.abs(pt.notionalUsd - 50) < 1e-6);
  assert.ok(Math.abs(pt.spotProb - 0.52) < 1e-9);
  assert.ok(Math.abs(pt.ewmaProb - 0.515) < 1e-9);
  assert.ok(Math.abs(pt.feeOrPnlUsd + 0.2) < 1e-9);
});

test('Pyth decodePriceUpdateV2 is overflow-safe on extreme u64-overflowing expo=0 rawPrice while parseVerifiedPythPrice rejects', () => {
  const solFeed = PYTH_FEEDS.SOL.feedIdHex;
  const nowTs = 1_797_292_820n;
  const extremeFixture = buildPythPriceUpdateV2Fixture({
    feedId: solFeed,
    rawPrice: 100_000_000_000_000n, // * 1e6 overflows u64!
    rawConf: 1_000_000_000_000n,
    expo: 0,
    publishTime: 1_797_292_810n,
    prevPublishTime: 1_797_292_795n,
    postedSlot: 310_000_001n,
  });
  const decoded = decodePriceUpdateV2(extremeFixture);
  assert.equal(decoded.priceE6, 0n);
  assert.equal(decoded.confE6, 0n);
  assert.equal(decoded.confBps, 100);
  assert.ok(decoded.priceUsd > 0);
  assert.throws(
    () => parseVerifiedPythPrice(extremeFixture, solFeed, nowTs),
    /MathOverflow/,
  );
});
