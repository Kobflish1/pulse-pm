import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PublicKey } from '@solana/web3.js';
import {
  ACCOUNT_SIZES,
  ACCOUNT_TAGS,
  EVENT_KIND_PERP,
  EVENT_KIND_RESOLVE,
  EVENT_KIND_SWAP,
  EVENT_SIZES,
  INSTRUCTION_SIZES,
  PerpDirection,
  PerpEventAction,
  PulseInstructionTag,
  bytesToHex,
  computeEwmaMarkProb,
  computePendingShelteredUsdc,
  decodeInstructionData,
  decodeMarket,
  decodePerpEvent,
  decodePerpPosition,
  decodePriceUpdateV2,
  decodeProtocolConfig,
  decodeResolveEvent,
  decodeSpotPosition,
  decodeSwapEvent,
  decodeUserAccount,
  encodeAddLiquidityData,
  encodeAdlDeleveragePerpData,
  encodeClaimSettledData,
  encodeClosePerpData,
  encodeCrankFundingAndOracleData,
  encodeCreateMarketData,
  encodeHarvestShelteredUsdcData,
  encodeInitAndFaucetData,
  encodeInitConfigData,
  encodeLiquidatePerpData,
  encodeMarket,
  encodeMintMergeCompleteSetData,
  encodeOpenOrModifyPerpData,
  encodePerpEvent,
  encodePerpPosition,
  encodeProtocolConfig,
  encodeRemoveLiquidityData,
  encodeResolveEvent,
  encodeResolveMarketData,
  encodeResolveMarketPythData,
  encodeSetProtocolPausedData,
  encodeSpotPosition,
  encodeSwapEvent,
  encodeSwapSpotData,
  encodeUserAccount,
  hexToBytes,
  parseVerifiedPythPrice,
  planActiveLiquidation,
} from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vectorsPath = path.resolve(__dirname, '../../program/test_vectors.json');
const VECTORS = JSON.parse(fs.readFileSync(vectorsPath, 'utf8'));

test('Rust <-> TS exact v2 account size constants (105, 81, 475, 105, 139 = 905 B)', () => {
  assert.equal(VECTORS.spec_version, '2.0');
  assert.equal(ACCOUNT_SIZES.PROTOCOL_CONFIG, VECTORS.account_sizes.ProtocolConfig);
  assert.equal(ACCOUNT_SIZES.USER_ACCOUNT, VECTORS.account_sizes.UserAccount);
  assert.equal(ACCOUNT_SIZES.MARKET, VECTORS.account_sizes.Market);
  assert.equal(ACCOUNT_SIZES.SPOT_POSITION, VECTORS.account_sizes.SpotPosition);
  assert.equal(ACCOUNT_SIZES.PERP_POSITION, VECTORS.account_sizes.PerpPosition);
  const total =
    ACCOUNT_SIZES.PROTOCOL_CONFIG +
    ACCOUNT_SIZES.USER_ACCOUNT +
    ACCOUNT_SIZES.MARKET +
    ACCOUNT_SIZES.SPOT_POSITION +
    ACCOUNT_SIZES.PERP_POSITION;
  assert.equal(total, 905);
});

test('Rust <-> TS ProtocolConfig (PPMCFG02, 105 B) decode + re-encode byte-for-byte parity', () => {
  const raw = hexToBytes(VECTORS.accounts.ProtocolConfig.hex);
  assert.equal(raw.length, 105);
  const cfg = decodeProtocolConfig(raw);
  const f = VECTORS.accounts.ProtocolConfig.fields;

  assert.equal(cfg.tag, ACCOUNT_TAGS.PROTOCOL_CONFIG);
  assert.equal(bytesToHex(cfg.admin.toBytes()), f.admin_hex);
  assert.equal(cfg.marketCount, BigInt(f.market_count));
  assert.equal(cfg.insuranceVaultUsdc, BigInt(f.insurance_vault_usdc));
  assert.equal(cfg.totalLockedPerpCollateralE6, BigInt(f.total_locked_perp_collateral_e6));
  assert.equal(cfg.badDebtE6, BigInt(f.bad_debt_e6));
  assert.equal(cfg.adlThresholdUsdc, BigInt(f.adl_threshold_usdc));
  assert.equal(cfg.globalNetPerpOiE6, BigInt(f.global_net_perp_oi_e6));
  assert.equal(cfg.swapFeeBps, f.swap_fee_bps);
  assert.equal(cfg.perpFeeBps, f.perp_fee_bps);
  assert.equal(cfg.maxLeverageX, f.max_leverage_x);
  assert.equal(cfg.maintenanceMarginBps, f.maintenance_margin_bps);
  assert.equal(cfg.liquidationBountyBps, f.liquidation_bounty_bps);
  assert.equal(cfg.liqInsPenaltyBps, f.liq_ins_penalty_bps);
  assert.equal(cfg.targetPartialMarginBps, f.target_partial_margin_bps);
  assert.equal(cfg.maxSkewInsBps, f.max_skew_ins_bps);
  assert.equal(cfg.paused, f.paused !== 0);
  assert.equal(cfg.bump, f.bump);

  assert.equal(bytesToHex(encodeProtocolConfig(cfg)), VECTORS.accounts.ProtocolConfig.hex);
});

test('Rust <-> TS UserAccount (PPMUSR02, 81 B) decode + re-encode byte-for-byte parity', () => {
  const raw = hexToBytes(VECTORS.accounts.UserAccount.hex);
  assert.equal(raw.length, 81);
  const usr = decodeUserAccount(raw);
  const f = VECTORS.accounts.UserAccount.fields;

  assert.equal(usr.tag, ACCOUNT_TAGS.USER_ACCOUNT);
  assert.equal(bytesToHex(usr.owner.toBytes()), f.owner_hex);
  assert.equal(usr.usdcBalance, BigInt(f.usdc_balance));
  assert.equal(usr.totalFaucetClaimed, BigInt(f.total_faucet_claimed));
  assert.equal(usr.totalTrades, BigInt(f.total_trades));
  assert.equal(usr.totalLiquidations, BigInt(f.total_liquidations));
  assert.equal(usr.totalAdlEvents, BigInt(f.total_adl_events));
  assert.equal(usr.bump, f.bump);

  assert.equal(bytesToHex(encodeUserAccount(usr)), VECTORS.accounts.UserAccount.hex);
});

test('Rust <-> TS Market (PPMMKT02, 475 B) decode + re-encode byte-for-byte parity', () => {
  const raw = hexToBytes(VECTORS.accounts.Market.hex);
  assert.equal(raw.length, 475);
  const mkt = decodeMarket(raw);
  const f = VECTORS.accounts.Market.fields;

  assert.equal(mkt.tag, ACCOUNT_TAGS.MARKET);
  assert.equal(mkt.marketId, BigInt(f.market_id));
  assert.equal(bytesToHex(mkt.authority.toBytes()), f.authority_hex);
  assert.equal(mkt.symbol, f.symbol);
  assert.equal(mkt.question, f.question);
  assert.equal(mkt.assetCode, f.asset_code);
  assert.equal(mkt.strikePriceE6, BigInt(f.strike_price_e6));
  assert.equal(mkt.openTs, BigInt(f.open_ts));
  assert.equal(mkt.expiryTs, BigInt(f.expiry_ts));
  assert.equal(mkt.minTauSecs, BigInt(f.min_tau_secs));
  assert.equal(mkt.l0E6, BigInt(f.l0_e6));
  assert.equal(mkt.lActiveE6, BigInt(f.l_active_e6));
  assert.equal(mkt.xYesE6, BigInt(f.x_yes_e6));
  assert.equal(mkt.yNoE6, BigInt(f.y_no_e6));
  assert.equal(mkt.shelteredUsdcE6, BigInt(f.sheltered_usdc_e6));
  assert.equal(mkt.shelteredYesE6, BigInt(f.sheltered_yes_e6));
  assert.equal(mkt.shelteredNoE6, BigInt(f.sheltered_no_e6));
  assert.equal(mkt.totalLpShares, BigInt(f.total_lp_shares));
  assert.equal(mkt.vaultUsdcE6, BigInt(f.vault_usdc_e6));
  assert.equal(mkt.cumulativeVolumeE6, BigInt(f.cumulative_volume_e6));
  assert.equal(mkt.cumulativeFeesE6, BigInt(f.cumulative_fees_e6));
  assert.equal(mkt.lastProbE9, BigInt(f.last_prob_e9));
  assert.equal(mkt.longOiE6, BigInt(f.long_oi_e6));
  assert.equal(mkt.shortOiE6, BigInt(f.short_oi_e6));
  assert.equal(mkt.cumFundingE9, BigInt(f.cum_funding_e9));
  assert.equal(mkt.lastFundingTs, BigInt(f.last_funding_ts));
  assert.equal(mkt.oracleSpotE6, BigInt(f.oracle_spot_e6));
  assert.equal(mkt.oracleFairProbE9, BigInt(f.oracle_fair_prob_e9));
  assert.equal(mkt.oracleUpdatedTs, BigInt(f.oracle_updated_ts));
  assert.equal(bytesToHex(mkt.pythFeedId), f.pyth_feed_id_hex);
  assert.equal(mkt.ewmaMarkProbE9, BigInt(f.ewma_mark_prob_e9));
  assert.equal(mkt.lastMarkTs, BigInt(f.last_mark_ts));
  assert.equal(mkt.ewmaHalfLifeSecs, f.ewma_half_life_secs);
  assert.equal(mkt.maxMarkVelE9PerSec, f.max_mark_vel_e9_per_sec);
  assert.equal(mkt.accShelteredPerLpQ40, BigInt(f.acc_sheltered_per_lp_q40));
  assert.equal(mkt.totalSwaps, f.total_swaps);
  assert.equal(mkt.totalPerpTrades, f.total_perp_trades);
  assert.equal(mkt.lastTradeTs, BigInt(f.last_trade_ts));
  assert.equal(mkt.settledPythConfE6, BigInt(f.settled_pyth_conf_e6));
  assert.equal(mkt.settledPythSlot, BigInt(f.settled_pyth_slot));
  assert.equal(mkt.unresolvedLosingOiE6, BigInt(f.unresolved_losing_oi_e6));
  assert.equal(mkt.settlementBountyE6, BigInt(f.settlement_bounty_e6));
  assert.equal(mkt.status, f.status);
  assert.equal(mkt.bump, f.bump);

  assert.equal(bytesToHex(encodeMarket(mkt)), VECTORS.accounts.Market.hex);
});

test('Rust <-> TS SpotPosition (PPMSPT02, 105 B) decode + re-encode byte-for-byte parity', () => {
  const raw = hexToBytes(VECTORS.accounts.SpotPosition.hex);
  assert.equal(raw.length, 105);
  const spot = decodeSpotPosition(raw);
  const f = VECTORS.accounts.SpotPosition.fields;

  assert.equal(spot.tag, ACCOUNT_TAGS.SPOT_POSITION);
  assert.equal(bytesToHex(spot.market.toBytes()), f.market_hex);
  assert.equal(bytesToHex(spot.owner.toBytes()), f.owner_hex);
  assert.equal(spot.yesSharesE6, BigInt(f.yes_shares_e6));
  assert.equal(spot.noSharesE6, BigInt(f.no_shares_e6));
  assert.equal(spot.lpShares, BigInt(f.lp_shares));
  assert.equal(spot.shelteredDebtE6, BigInt(f.sheltered_debt_e6));
  assert.equal(spot.bump, f.bump);

  assert.equal(bytesToHex(encodeSpotPosition(spot)), VECTORS.accounts.SpotPosition.hex);
});

test('Rust <-> TS PerpPosition (PPMPRP02, 139 B) decode + re-encode byte-for-byte parity', () => {
  const raw = hexToBytes(VECTORS.accounts.PerpPosition.hex);
  assert.equal(raw.length, 139);
  const perp = decodePerpPosition(raw);
  const f = VECTORS.accounts.PerpPosition.fields;

  assert.equal(perp.tag, ACCOUNT_TAGS.PERP_POSITION);
  assert.equal(bytesToHex(perp.market.toBytes()), f.market_hex);
  assert.equal(bytesToHex(perp.owner.toBytes()), f.owner_hex);
  assert.equal(perp.isOpen, f.is_open !== 0);
  assert.equal(perp.direction, f.direction);
  assert.equal(perp.sizeE6, BigInt(f.size_e6));
  assert.equal(perp.entryProbE9, BigInt(f.entry_prob_e9));
  assert.equal(perp.collateralE6, BigInt(f.collateral_e6));
  assert.equal(perp.entryCumFundingE9, BigInt(f.entry_cum_funding_e9));
  assert.equal(perp.openedTs, BigInt(f.opened_ts));
  assert.equal(perp.realizedPnlE6, BigInt(f.realized_pnl_e6));
  assert.equal(perp.partialLiqCount, f.partial_liq_count);
  assert.equal(perp.adlCount, f.adl_count);
  assert.equal(perp.bump, f.bump);

  assert.equal(bytesToHex(encodePerpPosition(perp)), VECTORS.accounts.PerpPosition.hex);
});

test('Rust <-> TS all 17 instruction encodings (Tags 0..16) byte-for-byte parity', () => {
  const ixs = VECTORS.instructions;
  const solFeedHex = VECTORS.pyth_fixtures.SOL_USD.feed_id_hex;

  const encodedMap: Record<string, Uint8Array> = {
    InitConfig: encodeInitConfigData({
      swapFeeBps: 20,
      perpFeeBps: 10,
      maxLeverageX: 5,
      maintenanceMarginBps: 800,
      liquidationBountyBps: 200,
      adlThresholdUsdc: 20_000_000_000n,
    }),
    InitAndFaucet: encodeInitAndFaucetData({ amountE6: 10_000_000_000n }),
    CreateMarket: encodeCreateMarketData({
      marketId: 0n,
      symbol: 'SOL-165-DEC15',
      question: 'Will SOL trade >= $165.00 by Dec 15, 2026 00:00 UTC?',
      assetCode: 0,
      strikePriceE6: 165_000_000n,
      expiryTs: 1_797_292_800n,
      minTauSecs: 3_600n,
      initialL0E6: 10_000_000_000n,
      initialProbE9: 550_000_000n,
      pythFeedId: solFeedHex,
      ewmaHalfLifeSecs: 60,
      maxMarkVelE9PerSec: 2_500_000,
      settlementBountyE6: 5_000_000n,
    }),
    SwapSpot: encodeSwapSpotData({
      isBuy: true,
      outcome: 0,
      amountInE6: 250_000_000n,
      minAmountOutE6: 200_000_000n,
    }),
    AddLiquidity: encodeAddLiquidityData({
      usdcAmountE6: 1_000_000_000n,
      minLpShares: 900_000_000n,
    }),
    RemoveLiquidity: encodeRemoveLiquidityData({
      lpSharesBurn: 500_000_000n,
      minUsdcOutE6: 400_000_000n,
    }),
    OpenOrModifyPerp: encodeOpenOrModifyPerpData({
      direction: 0,
      collateralE6: 100_000_000n,
      leverageBps: 50_000,
      limitProbE9: 560_000_000n,
    }),
    ClosePerp: encodeClosePerpData({ minPayoutE6: 90_000_000n }),
    CrankFundingAndOracle: encodeCrankFundingAndOracleData({
      oracleSpotE6: 158_420_000n,
      oracleFairProbE9: 520_000_000n,
    }),
    LiquidatePerp: encodeLiquidatePerpData(),
    ResolveMarket: encodeResolveMarketData({ outcome: 1, settledSpotE6: 170_000_000n }),
    ClaimSettled: encodeClaimSettledData(),
    MintMergeCompleteSet: encodeMintMergeCompleteSetData({
      isMint: true,
      amountE6: 250_000_000n,
    }),
    HarvestShelteredUsdc: encodeHarvestShelteredUsdcData(),
    ResolveMarketPyth: encodeResolveMarketPythData(),
    AdlDeleveragePerp: encodeAdlDeleveragePerpData(),
    SetProtocolPaused: encodeSetProtocolPausedData({ paused: true }),
  };

  assert.equal(Object.keys(encodedMap).length, 17);
  for (const [name, bytes] of Object.entries(encodedMap)) {
    assert.equal(
      bytes.length,
      ixs[name].len,
      `${name} length mismatch: got ${bytes.length}, expected ${ixs[name].len}`,
    );
    assert.equal(
      bytes.length,
      INSTRUCTION_SIZES[name as keyof typeof INSTRUCTION_SIZES],
      `${name} INSTRUCTION_SIZES mismatch`,
    );
    assert.equal(bytes[0], ixs[name].tag, `${name} tag mismatch`);
    assert.equal(bytesToHex(bytes), ixs[name].hex, `${name} wire hex mismatch`);
  }
});

test('Rust <-> TS all 17 instruction decodings (Tags 0..16) round-trip parity', () => {
  for (const [name, entry] of Object.entries(VECTORS.instructions) as Array<
    [string, { tag: number; len: number; hex: string }]
  >) {
    const decoded = decodeInstructionData(hexToBytes(entry.hex));
    assert.equal(decoded.tag, entry.tag);
    assert.equal(decoded.name, name);
    assert.equal(decoded.tag, PulseInstructionTag[name as keyof typeof PulseInstructionTag]);
  }
});

test('Rust <-> TS all 3 PPMEVT02 events (SwapEvent 98B, PerpEvent 90B, ResolveEvent 59B) parity', () => {
  const ownerPk = new PublicKey(hexToBytes('22'.repeat(32)));

  // SwapEvent (98 B)
  const swapRaw = hexToBytes(VECTORS.events.SwapEvent.hex);
  assert.equal(swapRaw.length, EVENT_SIZES.SWAP);
  const swapEv = decodeSwapEvent(swapRaw);
  assert.equal(swapEv.kind, EVENT_KIND_SWAP);
  assert.equal(swapEv.marketId, 1n);
  assert.equal(swapEv.trader.toBase58(), ownerPk.toBase58());
  assert.equal(swapEv.isBuy, true);
  assert.equal(swapEv.outcome, 0);
  assert.equal(swapEv.amountInE6, 250_000_000n);
  assert.equal(swapEv.amountOutE6, 440_123_456n);
  assert.equal(swapEv.feeE6, 500_000n);
  assert.equal(swapEv.spotProbE9, 562_000_000n);
  assert.equal(swapEv.ewmaProbE9, 551_000_000n);
  assert.equal(swapEv.ts, 1_796_486_500n);
  assert.equal(bytesToHex(encodeSwapEvent(swapEv)), VECTORS.events.SwapEvent.hex);

  // PerpEvent (90 B)
  const perpRaw = hexToBytes(VECTORS.events.PerpEvent.hex);
  assert.equal(perpRaw.length, EVENT_SIZES.PERP);
  const perpEv = decodePerpEvent(perpRaw);
  assert.equal(perpEv.kind, EVENT_KIND_PERP);
  assert.equal(perpEv.marketId, 1n);
  assert.equal(perpEv.action, PerpEventAction.Open);
  assert.equal(perpEv.direction, PerpDirection.LongYes);
  assert.equal(perpEv.sizeDeltaE6, 500_000_000n);
  assert.equal(perpEv.fillProbE9, 563_500_000n);
  assert.equal(perpEv.ewmaProbE9, 551_000_000n);
  assert.equal(perpEv.pnlOrBountyE6, -500_000n);
  assert.equal(perpEv.ts, 1_796_486_510n);
  assert.equal(bytesToHex(encodePerpEvent(perpEv)), VECTORS.events.PerpEvent.hex);

  // ResolveEvent (59 B)
  const resRaw = hexToBytes(VECTORS.events.ResolveEvent.hex);
  assert.equal(resRaw.length, EVENT_SIZES.RESOLVE);
  const resEv = decodeResolveEvent(resRaw);
  assert.equal(resEv.kind, EVENT_KIND_RESOLVE);
  assert.equal(resEv.marketId, 1n);
  assert.equal(resEv.outcome, 1);
  assert.equal(resEv.isPyth, true);
  assert.equal(resEv.settledSpotE6, 172_500_000n);
  assert.equal(resEv.settledConfE6, 450_000n);
  assert.equal(resEv.pythSlot, 310_000_123n);
  assert.equal(resEv.bountyE6, 5_000_000n);
  assert.equal(resEv.ts, 1_797_292_815n);
  assert.equal(bytesToHex(encodeResolveEvent(resEv)), VECTORS.events.ResolveEvent.hex);
});

test('Rust <-> TS Pyth PriceUpdateV2 134 B fixtures (SOL/BTC/ETH) decode & verified parse parity', () => {
  const nowTs = 1_797_292_820n;
  for (const key of ['SOL_USD', 'BTC_USD', 'ETH_USD'] as const) {
    const fix = VECTORS.pyth_fixtures[key];
    const raw = hexToBytes(fix.hex);
    assert.equal(raw.length, fix.len);
    assert.equal(raw.length, 134);

    const decoded = decodePriceUpdateV2(raw);
    assert.equal(decoded.isFullVerification, true);
    assert.equal(decoded.feedIdHex, fix.feed_id_hex);
    assert.equal(decoded.priceE6, BigInt(fix.expected_price_e6));
    assert.equal(decoded.confE6, BigInt(fix.expected_conf_e6));

    const verified = parseVerifiedPythPrice(raw, fix.feed_id_hex, nowTs);
    assert.equal(verified.priceE6, BigInt(fix.expected_price_e6));
    assert.equal(verified.confE6, BigInt(fix.expected_conf_e6));
    assert.equal(verified.prevPublishTime, decoded.prevPublishTime);
    assert.ok(verified.prevPublishTime <= verified.publishTime);
  }
});

test('Rust <-> TS EWMA Q40 velocity-clamped golden vectors (dt=0, 10, 60) exact ULP parity', () => {
  for (const vec of VECTORS.ewma_vectors) {
    const { ewmaMarkProbE9 } = computeEwmaMarkProb(
      BigInt(vec.last_prob_e9),
      BigInt(vec.ewma_prev_e9),
      1000n,
      5000n,
      1000n + BigInt(vec.dt),
      vec.half_life,
      vec.max_vel,
    );
    assert.equal(
      ewmaMarkProbE9,
      BigInt(vec.expected_ewma_e9),
      `EWMA mismatch for dt=${vec.dt}: got ${ewmaMarkProbE9}, expected ${vec.expected_ewma_e9}`,
    );
  }
});

test('Rust <-> TS closed-form partial liquidation golden vector & MasterChef pending yield parity', () => {
  const cfg = decodeProtocolConfig(hexToBytes(VECTORS.accounts.ProtocolConfig.hex));
  const v = VECTORS.partial_liquidation_vector;

  const plan = planActiveLiquidation(
    {
      direction: PerpDirection.LongYes,
      sizeE6: BigInt(v.size_e6),
      entryProbE9: BigInt(v.entry_prob_e9),
      collateralE6: BigInt(v.collateral_e6),
    },
    BigInt(v.ewma_mark_prob_e9),
    cfg,
  );

  assert.equal(plan.kind, 'Partial');
  if (plan.kind === 'Partial') {
    assert.equal(plan.closeSizeE6, BigInt(v.close_size_e6));
    assert.equal(plan.remainingSizeE6, BigInt(v.remaining_size_e6));
    assert.equal(plan.chunkPnlE6, BigInt(v.chunk_pnl_e6));
    assert.equal(plan.bountyE6, BigInt(v.bounty_e6));
    assert.equal(plan.insPenaltyE6, BigInt(v.ins_penalty_e6));
    assert.equal(plan.newCollateralE6, BigInt(v.new_collateral_e6));
    assert.equal(plan.postEquityE6, BigInt(v.post_equity_e6));
    // Exact 0-drift conservation check: c_rem + chunk_loss + ins_pen + bounty === c_old
    assert.equal(
      plan.newCollateralE6 + -plan.chunkPnlE6 + plan.insPenaltyE6 + plan.bountyE6,
      BigInt(v.collateral_e6),
    );
  }

  // Pending MasterChef sheltered USDC on golden Market & SpotPosition
  const mkt = decodeMarket(hexToBytes(VECTORS.accounts.Market.hex));
  const spot = decodeSpotPosition(hexToBytes(VECTORS.accounts.SpotPosition.hex));
  const pending = computePendingShelteredUsdc(spot, mkt);
  assert.equal(pending, 47_619n);
});
