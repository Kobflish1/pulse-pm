import assert from 'node:assert/strict';
import test from 'node:test';
import { Connection, Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import {
  ACCOUNT_SIZES,
  ACCOUNT_TAGS,
  AssetCode,
  BinaryReader,
  BinaryWriter,
  DEVNET_PROGRAM_ID,
  MAX_FAUCET_PER_CALL_E6,
  MarketStatus,
  PLACEHOLDER_DEVNET_PROGRAM_ID,
  PYTH_FEEDS,
  PYTH_PUSH_ORACLE_PROGRAM_ID,
  PYTH_RECEIVER_PROGRAM_ID,
  PerpDirection,
  PulseClient,
  PulseInstructionTag,
  SOLANA_DEVNET_CAIP2,
  buildAddLiquidityIx,
  buildAdlDeleveragePerpIx,
  buildAtomicOnboardingInstructions,
  buildClaimSettledIx,
  buildClosePerpIx,
  buildCompleteSetArbInstructions,
  buildCrankFundingAndOracleIx,
  buildCreateMarketIx,
  buildHarvestShelteredUsdcIx,
  buildInitAndFaucetIx,
  buildInitConfigIx,
  buildLiquidatePerpIx,
  buildMintMergeCompleteSetIx,
  buildOpenOrModifyPerpIx,
  buildRemoveLiquidityIx,
  buildResolveMarketIx,
  buildResolveMarketPythIx,
  buildSetProtocolPausedIx,
  buildSwapSpotIx,
  bytesToHex,
  decodeBase64,
  decodeInstructionData,
  decodeMarket,
  decodePerpPosition,
  decodeProtocolConfig,
  decodeSpotPosition,
  decodeUserAccount,
  deriveConfigPda,
  deriveMarketPda,
  derivePerpPda,
  derivePythPushShard0Pda,
  deriveSpotPda,
  deriveUserPda,
  encodeBase58,
  encodeBase64,
  encodeMarket,
  encodePerpPosition,
  encodeProtocolConfig,
  encodeSpotPosition,
  encodeUserAccount,
  getPythPdaForAsset,
  hexToBytes,
  isProgramIdConfigured,
  u64ToLeBytes,
  utf8Bytes,
} from '../dist/index.js';

const TEST_PROGRAM_ID = new PublicKey(DEVNET_PROGRAM_ID);

test('Config: isProgramIdConfigured() === true with configured Devnet Program ID, Pyth & CAIP-2', () => {
  assert.equal(DEVNET_PROGRAM_ID, '24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur');
  assert.equal(isProgramIdConfigured(), true);
  assert.equal(isProgramIdConfigured(PLACEHOLDER_DEVNET_PROGRAM_ID), false);
  assert.equal(PYTH_RECEIVER_PROGRAM_ID, 'rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ');
  assert.equal(PYTH_PUSH_ORACLE_PROGRAM_ID, 'pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT');
  assert.equal(SOLANA_DEVNET_CAIP2, 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1');
  assert.equal(PYTH_FEEDS.SOL.devnetPda, '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE');
  assert.equal(PYTH_FEEDS.BTC.devnetPda, '4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo');
  assert.equal(PYTH_FEEDS.ETH.devnetPda, '42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC');
  assert.equal(derivePythPushShard0Pda(PYTH_FEEDS.SOL.feedIdHex)[0].toBase58(), PYTH_FEEDS.SOL.devnetPda);
  assert.equal(derivePythPushShard0Pda(PYTH_FEEDS.BTC.feedIdHex)[0].toBase58(), PYTH_FEEDS.BTC.devnetPda);
  assert.equal(derivePythPushShard0Pda(PYTH_FEEDS.ETH.feedIdHex)[0].toBase58(), PYTH_FEEDS.ETH.devnetPda);
});

test('BinaryWriter / BinaryReader u128, i128, i32, hex & base64 zero-Buffer edge cases', () => {
  const i128Cases = [
    0n,
    1n,
    -1n,
    42_000_000_000n,
    -987_654_321_098_765_432_101n,
    (1n << 126n) - 12345n,
    -(1n << 126n) + 12345n,
  ];
  for (const v of i128Cases) {
    const bytes = new BinaryWriter(16).writeI128(v).toUint8Array();
    assert.equal(new BinaryReader(bytes).readI128(), v);
  }

  const u128Cases = [0n, 1n, (1n << 40n) * 1_000_000n, (1n << 128n) - 1n];
  for (const v of u128Cases) {
    const bytes = new BinaryWriter(16).writeU128(v).toUint8Array();
    assert.equal(new BinaryReader(bytes).readU128(), v);
  }

  for (const e of [-12, -8, -1, 0, 42, -2147483648]) {
    const bytes = new BinaryWriter(4).writeI32(e).toUint8Array();
    assert.equal(new BinaryReader(bytes).readI32(), e);
  }

  const sample = Uint8Array.from([0x00, 0x12, 0xab, 0xcd, 0xef, 0xff, 0x42]);
  assert.deepEqual(hexToBytes('0x' + bytesToHex(sample)), sample);
  assert.deepEqual(decodeBase64(encodeBase64(sample)), sample);
});

test('Base58 tag encoding matches PublicKey base58 alphabet', () => {
  const encoded = encodeBase58(utf8Bytes(ACCOUNT_TAGS.MARKET));
  assert.ok(encoded.length > 0);
  const kp = Keypair.generate();
  assert.equal(encodeBase58(kp.publicKey.toBytes()), kp.publicKey.toBase58());
});

test('All 5 PDA derivations match canonical Rust seeds', () => {
  const user = Keypair.generate().publicKey;
  const marketId = 7n;

  const [cfg, cfgBump] = deriveConfigPda(TEST_PROGRAM_ID);
  const [expCfg, expCfgBump] = PublicKey.findProgramAddressSync(
    [utf8Bytes('config')],
    TEST_PROGRAM_ID,
  );
  assert.equal(cfg.toBase58(), expCfg.toBase58());
  assert.equal(cfgBump, expCfgBump);

  const [usr, usrBump] = deriveUserPda(user, TEST_PROGRAM_ID);
  const [expUsr, expUsrBump] = PublicKey.findProgramAddressSync(
    [utf8Bytes('user'), user.toBytes()],
    TEST_PROGRAM_ID,
  );
  assert.equal(usr.toBase58(), expUsr.toBase58());
  assert.equal(usrBump, expUsrBump);

  const [mkt, mktBump] = deriveMarketPda(marketId, TEST_PROGRAM_ID);
  const [expMkt, expMktBump] = PublicKey.findProgramAddressSync(
    [utf8Bytes('market'), u64ToLeBytes(marketId)],
    TEST_PROGRAM_ID,
  );
  assert.equal(mkt.toBase58(), expMkt.toBase58());
  assert.equal(mktBump, expMktBump);

  const [spot, spotBump] = deriveSpotPda(mkt, user, TEST_PROGRAM_ID);
  const [expSpot, expSpotBump] = PublicKey.findProgramAddressSync(
    [utf8Bytes('spot'), mkt.toBytes(), user.toBytes()],
    TEST_PROGRAM_ID,
  );
  assert.equal(spot.toBase58(), expSpot.toBase58());
  assert.equal(spotBump, expSpotBump);

  const [perp, perpBump] = derivePerpPda(mkt, user, TEST_PROGRAM_ID);
  const [expPerp, expPerpBump] = PublicKey.findProgramAddressSync(
    [utf8Bytes('perp'), mkt.toBytes(), user.toBytes()],
    TEST_PROGRAM_ID,
  );
  assert.equal(perp.toBase58(), expPerp.toBase58());
  assert.equal(perpBump, expPerpBump);
});

test('Account Borsh round-trip & tag rejection: ProtocolConfig (105 B) & UserAccount (81 B)', () => {
  const admin = Keypair.generate().publicKey;
  const cfg = {
    tag: ACCOUNT_TAGS.PROTOCOL_CONFIG,
    admin,
    marketCount: 4n,
    insuranceVaultUsdc: 100_000_000_000n,
    totalLockedPerpCollateralE6: 1_500_000_000n,
    badDebtE6: 250_000n,
    adlThresholdUsdc: 20_000_000_000n,
    globalNetPerpOiE6: 600_000_000n,
    swapFeeBps: 20,
    perpFeeBps: 10,
    maxLeverageX: 5,
    maintenanceMarginBps: 800,
    liquidationBountyBps: 200,
    liqInsPenaltyBps: 100,
    targetPartialMarginBps: 1200,
    maxSkewInsBps: 5000,
    paused: true,
    bump: 254,
  };
  const cfgBytes = encodeProtocolConfig(cfg);
  assert.equal(cfgBytes.length, ACCOUNT_SIZES.PROTOCOL_CONFIG);
  assert.deepEqual(decodeProtocolConfig(cfgBytes), cfg);

  const bad = cfgBytes.slice();
  bad[7] = 0x31; // PPMCFG01 (stale v1 tag must reject!)
  assert.throws(() => decodeProtocolConfig(bad), /Invalid ProtocolConfig account tag/);

  const usr = {
    tag: ACCOUNT_TAGS.USER_ACCOUNT,
    owner: Keypair.generate().publicKey,
    usdcBalance: 9_500_000_000n,
    totalFaucetClaimed: 10_000_000_000n,
    totalTrades: 42n,
    totalLiquidations: 3n,
    totalAdlEvents: 1n,
    bump: 251,
  };
  const usrBytes = encodeUserAccount(usr);
  assert.equal(usrBytes.length, ACCOUNT_SIZES.USER_ACCOUNT);
  assert.deepEqual(decodeUserAccount(usrBytes), usr);
});

test('Account Borsh round-trip: Market (475 B) with negative i128 funding & Q40 MasterChef', () => {
  const original = {
    tag: ACCOUNT_TAGS.MARKET,
    marketId: 1n,
    authority: Keypair.generate().publicKey,
    symbol: 'SOL-165-DEC15',
    question: 'Will SOL trade >= $165.00 by Dec 15, 2026 00:00 UTC?',
    assetCode: AssetCode.SOL,
    strikePriceE6: 165_000_000n,
    openTs: 1_796_400_000n,
    expiryTs: 1_797_300_000n,
    minTauSecs: 3_600n,
    l0E6: 250_000_000_000n,
    lActiveE6: 198_431_348_000n,
    xYesE6: 79_162_551_000n,
    yNoE6: 79_162_551_000n,
    shelteredUsdcE6: 20_574_000_000n,
    shelteredYesE6: 120_000_000n,
    shelteredNoE6: 0n,
    totalLpShares: 100_000_000_000n,
    vaultUsdcE6: 105_000_000_000n,
    cumulativeVolumeE6: 482_120_000_000n,
    cumulativeFeesE6: 964_240_000n,
    lastProbE9: 485_000_000n,
    longOiE6: 45_000_000_000n,
    shortOiE6: 62_000_000_000n,
    cumFundingE9: -18_450_123_456n,
    lastFundingTs: 1_796_409_500n,
    oracleSpotE6: 163_166_572n,
    oracleFairProbE9: 462_100_000n,
    oracleUpdatedTs: 1_796_409_550n,
    pythFeedId: hexToBytes(PYTH_FEEDS.SOL.feedIdHex),
    ewmaMarkProbE9: 480_000_000n,
    lastMarkTs: 1_796_409_550n,
    ewmaHalfLifeSecs: 60,
    maxMarkVelE9PerSec: 2_500_000,
    accShelteredPerLpQ40: 130_894_241_401n,
    totalSwaps: 42,
    totalPerpTrades: 18,
    lastTradeTs: 1_796_409_545n,
    settledPythConfE6: 450_000n,
    settledPythSlot: 310_000_123n,
    unresolvedLosingOiE6: 500_000_000n,
    settlementBountyE6: 5_000_000n,
    status: MarketStatus.Active,
    bump: 253,
  };
  const bytes = encodeMarket(original);
  assert.equal(bytes.length, ACCOUNT_SIZES.MARKET);
  assert.equal(bytes[473], MarketStatus.Active);
  assert.equal(bytes[474], 253);
  assert.deepEqual(decodeMarket(bytes), original);
});

test('Account Borsh round-trip: SpotPosition (105 B) & PerpPosition (139 B)', () => {
  const market = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;

  const spot = {
    tag: ACCOUNT_TAGS.SPOT_POSITION,
    market,
    owner,
    yesSharesE6: 1_250_500_000n,
    noSharesE6: 400_000_000n,
    lpShares: 5_000_000_000n,
    shelteredDebtE6: 119_000_000n,
    bump: 249,
  };
  const spotBytes = encodeSpotPosition(spot);
  assert.equal(spotBytes.length, ACCOUNT_SIZES.SPOT_POSITION);
  assert.deepEqual(decodeSpotPosition(spotBytes), spot);

  const perp = {
    tag: ACCOUNT_TAGS.PERP_POSITION,
    market,
    owner,
    isOpen: true,
    direction: PerpDirection.ShortYes,
    sizeE6: 5_000_000_000n,
    entryProbE9: 520_000_000n,
    collateralE6: 1_000_000_000n,
    entryCumFundingE9: -9_999_888_777n,
    openedTs: 1_796_409_123n,
    realizedPnlE6: -12_500_000n,
    partialLiqCount: 2,
    adlCount: 1,
    bump: 247,
  };
  const perpBytes = encodePerpPosition(perp);
  assert.equal(perpBytes.length, ACCOUNT_SIZES.PERP_POSITION);
  assert.deepEqual(decodePerpPosition(perpBytes), perp);
});

test('All 17 TransactionInstruction builders (Tags 0..16) match processor.rs account order & flags', () => {
  const admin = Keypair.generate().publicKey;
  const user = Keypair.generate().publicKey;
  const keeper = Keypair.generate().publicKey;
  const [configPda] = deriveConfigPda(TEST_PROGRAM_ID);
  const [marketPda] = deriveMarketPda(0n, TEST_PROGRAM_ID);
  const [userPda] = deriveUserPda(user, TEST_PROGRAM_ID);
  const [keeperUserPda] = deriveUserPda(keeper, TEST_PROGRAM_ID);
  const [spotPda] = deriveSpotPda(marketPda, user, TEST_PROGRAM_ID);
  const [perpPda] = derivePerpPda(marketPda, user, TEST_PROGRAM_ID);
  const pythSolPda = getPythPdaForAsset('SOL');

  // 0. InitConfig
  const ix0 = buildInitConfigIx(
    admin,
    {
      swapFeeBps: 20,
      perpFeeBps: 10,
      maxLeverageX: 5,
      maintenanceMarginBps: 800,
      liquidationBountyBps: 200,
      adlThresholdUsdc: 20_000_000_000n,
    },
    TEST_PROGRAM_ID,
  );
  assert.equal(ix0.keys.length, 3);
  assert.equal(ix0.keys[1].pubkey.toBase58(), configPda.toBase58());
  assert.equal(ix0.keys[2].pubkey.toBase58(), SystemProgram.programId.toBase58());

  // 1. InitAndFaucet
  const ix1 = buildInitAndFaucetIx(user, { amountE6: 10_000_000_000n }, TEST_PROGRAM_ID);
  assert.equal(ix1.keys.length, 3);
  assert.equal(ix1.keys[1].pubkey.toBase58(), userPda.toBase58());

  // 2. CreateMarket
  const ix2 = buildCreateMarketIx(
    admin,
    {
      marketId: 0n,
      symbol: 'SOL-165-DEC15',
      question: 'Will SOL close above $165?',
      assetCode: AssetCode.SOL,
      strikePriceE6: 165_000_000n,
      expiryTs: 1_797_300_000n,
      minTauSecs: 3_600n,
      initialL0E6: 10_000_000_000n,
      initialProbE9: 500_000_000n,
      pythFeedId: PYTH_FEEDS.SOL.feedIdHex,
    },
    TEST_PROGRAM_ID,
  );
  assert.equal(ix2.keys.length, 6);
  assert.equal(ix2.data.length, 210);

  // 3. SwapSpot
  const ix3 = buildSwapSpotIx(
    user,
    marketPda,
    { isBuy: true, outcome: 0, amountInE6: 250_000_000n, minAmountOutE6: 1n },
    TEST_PROGRAM_ID,
  );
  assert.equal(ix3.keys.length, 6);
  assert.equal(ix3.keys[1].isWritable, true);

  // 4. AddLiquidity (v2: includes read-only configPda at index 1)
  const ix4 = buildAddLiquidityIx(
    user,
    marketPda,
    { usdcAmountE6: 1_000_000_000n, minLpShares: 1n },
    TEST_PROGRAM_ID,
  );
  assert.equal(ix4.keys.length, 6);
  assert.equal(ix4.keys[1].pubkey.toBase58(), configPda.toBase58());
  assert.equal(ix4.keys[1].isWritable, false);

  // 5. RemoveLiquidity (v2: includes read-only configPda at index 1)
  const ix5 = buildRemoveLiquidityIx(
    user,
    marketPda,
    { lpSharesBurn: 500_000_000n, minUsdcOutE6: 1n },
    TEST_PROGRAM_ID,
  );
  assert.equal(ix5.keys.length, 5);
  assert.equal(ix5.keys[1].pubkey.toBase58(), configPda.toBase58());
  assert.equal(ix5.keys[1].isWritable, false);

  // 6. OpenOrModifyPerp
  const ix6 = buildOpenOrModifyPerpIx(
    user,
    marketPda,
    { direction: PerpDirection.LongYes, collateralE6: 100_000_000n, leverageBps: 50_000, limitProbE9: 0n },
    TEST_PROGRAM_ID,
  );
  assert.equal(ix6.keys.length, 6);
  assert.equal(ix6.data.length, 22);

  // 7. ClosePerp
  const ix7 = buildClosePerpIx(user, marketPda, { minPayoutE6: 1n }, TEST_PROGRAM_ID);
  assert.equal(ix7.keys.length, 5);
  assert.equal(ix7.data.length, 9);

  // 8. CrankFundingAndOracle (with & without optional Pyth account)
  const ix8NoPyth = buildCrankFundingAndOracleIx(
    keeper,
    marketPda,
    { oracleSpotE6: 158_000_000n, oracleFairProbE9: 520_000_000n },
    TEST_PROGRAM_ID,
  );
  assert.equal(ix8NoPyth.keys.length, 2);
  const ix8WithPyth = buildCrankFundingAndOracleIx(
    keeper,
    marketPda,
    { oracleSpotE6: 158_000_000n, oracleFairProbE9: 520_000_000n },
    { programId: TEST_PROGRAM_ID, pythPriceUpdate: pythSolPda },
  );
  assert.equal(ix8WithPyth.keys.length, 3);
  assert.equal(ix8WithPyth.keys[2].pubkey.toBase58(), pythSolPda.toBase58());

  // 9. LiquidatePerp
  const ix9 = buildLiquidatePerpIx(keeper, marketPda, perpPda, TEST_PROGRAM_ID);
  assert.equal(ix9.keys.length, 6);
  assert.equal(ix9.keys[2].pubkey.toBase58(), keeperUserPda.toBase58());

  // 10. ResolveMarket (v2: [admin(S), config(W), market(W)])
  const ix10 = buildResolveMarketIx(
    admin,
    marketPda,
    { outcome: 1, settledSpotE6: 170_000_000n },
    TEST_PROGRAM_ID,
  );
  assert.equal(ix10.keys.length, 3);
  assert.equal(ix10.keys[1].pubkey.toBase58(), configPda.toBase58());
  assert.equal(ix10.keys[1].isWritable, true);

  // 11. ClaimSettled
  assert.equal(buildClaimSettledIx(user, marketPda, true, TEST_PROGRAM_ID).keys.length, 6);
  assert.equal(buildClaimSettledIx(user, marketPda, false, TEST_PROGRAM_ID).keys.length, 5);

  // 12. MintMergeCompleteSet
  const ix12 = buildMintMergeCompleteSetIx(
    user,
    marketPda,
    { isMint: true, amountE6: 200_000_000n },
    TEST_PROGRAM_ID,
  );
  assert.equal(ix12.keys.length, 6);
  assert.equal(ix12.keys[1].pubkey.toBase58(), configPda.toBase58());
  assert.equal(ix12.keys[1].isWritable, false);

  // 13. HarvestShelteredUsdc
  const ix13 = buildHarvestShelteredUsdcIx(user, marketPda, TEST_PROGRAM_ID);
  assert.equal(ix13.keys.length, 4);
  assert.equal(ix13.keys[3].pubkey.toBase58(), spotPda.toBase58());

  // 14. ResolveMarketPyth (exact 6 accounts matching processor.rs:process_resolve_market_pyth; configPda writable!)
  const ix14 = buildResolveMarketPythIx(keeper, marketPda, pythSolPda, TEST_PROGRAM_ID);
  assert.equal(ix14.keys.length, 6);
  assert.equal(ix14.keys[0].pubkey.toBase58(), keeper.toBase58());
  assert.equal(ix14.keys[1].pubkey.toBase58(), configPda.toBase58());
  assert.equal(ix14.keys[1].isWritable, true);
  assert.equal(ix14.keys[2].pubkey.toBase58(), keeperUserPda.toBase58());
  assert.equal(ix14.keys[2].isWritable, true);
  assert.equal(ix14.keys[3].pubkey.toBase58(), marketPda.toBase58());
  assert.equal(ix14.keys[4].pubkey.toBase58(), pythSolPda.toBase58());
  assert.equal(ix14.keys[5].pubkey.toBase58(), SystemProgram.programId.toBase58());

  // 15. AdlDeleveragePerp (5 accounts: keeper, config, market, targetPerp, targetUser)
  const ix15 = buildAdlDeleveragePerpIx(keeper, marketPda, user, TEST_PROGRAM_ID);
  assert.equal(ix15.keys.length, 5);
  assert.equal(ix15.keys[3].pubkey.toBase58(), perpPda.toBase58());
  assert.equal(ix15.keys[4].pubkey.toBase58(), userPda.toBase58());

  // 16. SetProtocolPaused (2 accounts: admin, config)
  const ix16 = buildSetProtocolPausedIx(admin, { paused: true }, TEST_PROGRAM_ID);
  assert.equal(ix16.keys.length, 2);
  assert.equal(ix16.keys[1].pubkey.toBase58(), configPda.toBase58());
  assert.equal(ix16.keys[1].isWritable, true);
});

test('1-signature atomic onboarding builder bundles InitAndFaucet + SwapSpot or OpenOrModifyPerp', () => {
  const user = Keypair.generate().publicKey;
  const [marketPda] = deriveMarketPda(0n, TEST_PROGRAM_ID);

  // New user opening 5x Perp -> 2 instructions (InitAndFaucet capped at 10k + OpenOrModifyPerp)
  const perpBundle = buildAtomicOnboardingInstructions({
    user,
    includeFaucet: true,
    faucetAmountE6: 25_000_000_000n, // exceeds max -> capped at 10k
    trade: {
      kind: 'perp',
      marketPda,
      args: { direction: PerpDirection.LongYes, collateralE6: 200_000_000n, leverageBps: 50_000 },
    },
    programId: TEST_PROGRAM_ID,
  });
  assert.equal(perpBundle.length, 2);
  const d0 = decodeInstructionData(perpBundle[0].data);
  const d1 = decodeInstructionData(perpBundle[1].data);
  assert.equal(d0.tag, PulseInstructionTag.InitAndFaucet);
  if (d0.tag === PulseInstructionTag.InitAndFaucet) {
    assert.equal(d0.args.amountE6, MAX_FAUCET_PER_CALL_E6);
  }
  assert.equal(d1.tag, PulseInstructionTag.OpenOrModifyPerp);

  // Existing user buying YES spot -> 1 instruction (SwapSpot only)
  const spotSingle = buildAtomicOnboardingInstructions({
    user,
    includeFaucet: false,
    trade: {
      kind: 'swap',
      marketPda,
      args: { isBuy: true, outcome: 0, amountInE6: 100_000_000n, minAmountOutE6: 1n },
    },
    programId: TEST_PROGRAM_ID,
  });
  assert.equal(spotSingle.length, 1);
  assert.equal(decodeInstructionData(spotSingle[0].data).tag, PulseInstructionTag.SwapSpot);
});

test('Complete-set arb bundle builds MintMergeCompleteSet + SwapSpot sell leg', () => {
  const user = Keypair.generate().publicKey;
  const [marketPda] = deriveMarketPda(1n, TEST_PROGRAM_ID);
  const ixs = buildCompleteSetArbInstructions({
    user,
    marketPda,
    amountE6: 500_000_000n,
    sellOutcome: 1,
    minUsdcOutE6: 200_000_000n,
    programId: TEST_PROGRAM_ID,
  });
  assert.equal(ixs.length, 2);
  const first = decodeInstructionData(ixs[0].data);
  const second = decodeInstructionData(ixs[1].data);
  assert.equal(first.tag, PulseInstructionTag.MintMergeCompleteSet);
  assert.equal(second.tag, PulseInstructionTag.SwapSpot);
  if (first.tag === PulseInstructionTag.MintMergeCompleteSet) {
    assert.equal(first.args.isMint, true);
    assert.equal(first.args.amountE6, 500_000_000n);
  }
  if (second.tag === PulseInstructionTag.SwapSpot) {
    assert.equal(second.args.isBuy, false);
    assert.equal(second.args.outcome, 1);
  }
});

test('PulseClient.buildAtomicOnboarding auto-detects missing UserAccount PDA', async () => {
  const user = Keypair.generate().publicKey;
  const [marketPda] = deriveMarketPda(0n, TEST_PROGRAM_ID);
  const fakeConnection = {
    getAccountInfo: async () => null,
  } as unknown as Connection;

  const client = new PulseClient({ connection: fakeConnection, programId: TEST_PROGRAM_ID });
  assert.equal(client.isConfigured, true);

  const res = await client.buildAtomicOnboarding({
    user,
    trade: {
      kind: 'perp',
      marketPda,
      args: { direction: PerpDirection.ShortYes, collateralE6: 100_000_000n, leverageBps: 30_000 },
    },
  });
  assert.equal(res.includedFaucet, true);
  assert.equal(res.instructions.length, 2);
  assert.equal(decodeInstructionData(res.instructions[0].data).tag, PulseInstructionTag.InitAndFaucet);
  assert.equal(decodeInstructionData(res.instructions[1].data).tag, PulseInstructionTag.OpenOrModifyPerp);
});

test('PulseClient enforces exact account length/owner hygiene and BigInt marketId sort', async () => {
  const authority = Keypair.generate().publicKey;
  const makeMarket = (marketId: bigint) =>
    encodeMarket({
      tag: ACCOUNT_TAGS.MARKET,
      marketId,
      authority,
      symbol: `M-${marketId.toString().slice(0, 8)}`,
      question: 'BigInt sort test market?',
      assetCode: AssetCode.SOL,
      strikePriceE6: 100_000_000n,
      openTs: 1_796_400_000n,
      expiryTs: 1_797_300_000n,
      minTauSecs: 3_600n,
      l0E6: 10_000_000_000n,
      lActiveE6: 10_000_000_000n,
      xYesE6: 3_989_422_804n,
      yNoE6: 3_989_422_804n,
      shelteredUsdcE6: 0n,
      shelteredYesE6: 0n,
      shelteredNoE6: 0n,
      totalLpShares: 3_989_422_804n,
      vaultUsdcE6: 3_989_422_804n,
      cumulativeVolumeE6: 0n,
      cumulativeFeesE6: 0n,
      lastProbE9: 500_000_000n,
      longOiE6: 0n,
      shortOiE6: 0n,
      cumFundingE9: 0n,
      lastFundingTs: 1_796_400_000n,
      oracleSpotE6: 100_000_000n,
      oracleFairProbE9: 500_000_000n,
      oracleUpdatedTs: 1_796_400_000n,
      pythFeedId: new Uint8Array(32),
      ewmaMarkProbE9: 500_000_000n,
      lastMarkTs: 1_796_400_000n,
      ewmaHalfLifeSecs: 60,
      maxMarkVelE9PerSec: 2_500_000,
      accShelteredPerLpQ40: 0n,
      totalSwaps: 0,
      totalPerpTrades: 0,
      lastTradeTs: 1_796_400_000n,
      settledPythConfE6: 0n,
      settledPythSlot: 0n,
      unresolvedLosingOiE6: 0n,
      settlementBountyE6: 0n,
      status: MarketStatus.Active,
      bump: 254,
    });

  const largeA = (1n << 62n) + 2n;
  const largeB = (1n << 62n) + 1n;
  const fakeConn = {
    getAccountInfo: async () => ({
      data: Buffer.alloc(ACCOUNT_SIZES.MARKET + 4), // wrong length -> must reject!
      owner: TEST_PROGRAM_ID,
    }),
    getProgramAccounts: async () => [
      { pubkey: Keypair.generate().publicKey, account: { data: Buffer.from(makeMarket(largeA)) } },
      { pubkey: Keypair.generate().publicKey, account: { data: Buffer.from(makeMarket(0n)) } },
      { pubkey: Keypair.generate().publicKey, account: { data: Buffer.from(makeMarket(largeB)) } },
    ],
  } as unknown as Connection;

  const client = new PulseClient({ connection: fakeConn, programId: TEST_PROGRAM_ID });
  assert.equal(await client.fetchMarket(0n), null);

  const markets = await client.fetchAllMarkets();
  assert.deepEqual(
    markets.map((m) => m.account.marketId),
    [0n, largeB, largeA],
  );
});
