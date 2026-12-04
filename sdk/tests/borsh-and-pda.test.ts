import assert from 'node:assert/strict';
import test from 'node:test';
import { Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import {
  ACCOUNT_SIZES,
  ACCOUNT_TAGS,
  AssetCode,
  BinaryReader,
  BinaryWriter,
  DEVNET_PROGRAM_ID,
  MarketStatus,
  PerpDirection,
  PulseInstructionTag,
  buildAddLiquidityIx,
  buildClaimSettledIx,
  buildClosePerpIx,
  buildCrankFundingAndOracleIx,
  buildCreateMarketIx,
  buildInitAndFaucetIx,
  buildInitConfigIx,
  buildLiquidatePerpIx,
  buildOpenOrModifyPerpIx,
  buildRemoveLiquidityIx,
  buildResolveMarketIx,
  buildSwapSpotIx,
  decodeInstructionData,
  decodeMarket,
  decodePerpPosition,
  decodeProtocolConfig,
  decodeSpotPosition,
  decodeUserAccount,
  deriveConfigPda,
  deriveMarketPda,
  derivePerpPda,
  deriveSpotPda,
  deriveUserPda,
  encodeAddLiquidityData,
  encodeBase58,
  encodeClaimSettledData,
  encodeClosePerpData,
  encodeCrankFundingAndOracleData,
  encodeCreateMarketData,
  encodeInitAndFaucetData,
  encodeInitConfigData,
  encodeLiquidatePerpData,
  encodeMarket,
  encodeOpenOrModifyPerpData,
  encodePerpPosition,
  encodeProtocolConfig,
  encodeRemoveLiquidityData,
  encodeResolveMarketData,
  encodeSpotPosition,
  encodeSwapSpotData,
  encodeUserAccount,
  u64ToLeBytes,
  utf8Bytes,
} from '../dist/index.js';

const TEST_PROGRAM_ID = new PublicKey(DEVNET_PROGRAM_ID);

test('BinaryWriter / BinaryReader signed i128 edge cases', () => {
  const cases = [
    0n,
    1n,
    -1n,
    42_000_000_000n,
    -987_654_321_098_765_432_101n,
    (1n << 126n) - 12345n,
    -(1n << 126n) + 12345n,
  ];
  for (const v of cases) {
    const bytes = new BinaryWriter(16).writeI128(v).toUint8Array();
    const decoded = new BinaryReader(bytes).readI128();
    assert.equal(decoded, v, `i128 round-trip failed for ${v}`);
  }
});

test('Base58 tag encoding matches PublicKey base58 alphabet', () => {
  const encoded = encodeBase58(utf8Bytes(ACCOUNT_TAGS.MARKET));
  assert.ok(encoded.length > 0);
  // Ensure 32-byte pubkey matches @solana/web3.js toBase58()
  const kp = Keypair.generate();
  assert.equal(encodeBase58(kp.publicKey.toBytes()), kp.publicKey.toBase58());
});

test('All 5 PDA derivations match canonical PROTOCOL_SPEC seeds', () => {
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

test('Account Borsh round-trip: ProtocolConfig (66 bytes)', () => {
  const admin = Keypair.generate().publicKey;
  const original = {
    tag: ACCOUNT_TAGS.PROTOCOL_CONFIG,
    admin,
    marketCount: 3n,
    insuranceVaultUsdc: 250_000_000_000n,
    swapFeeBps: 20,
    perpFeeBps: 10,
    maxLeverageX: 5,
    maintenanceMarginBps: 800,
    liquidationBountyBps: 250,
    bump: 254,
  };
  const bytes = encodeProtocolConfig(original);
  assert.equal(bytes.length, ACCOUNT_SIZES.PROTOCOL_CONFIG);
  assert.equal(bytes.length, 66);
  const decoded = decodeProtocolConfig(bytes);
  assert.deepEqual(decoded, original);

  // Corrupt tag should reject
  const bad = bytes.slice();
  bad[0] = 0x58;
  assert.throws(() => decodeProtocolConfig(bad), /Invalid ProtocolConfig account tag/);
});

test('Account Borsh round-trip: UserAccount (73 bytes)', () => {
  const owner = Keypair.generate().publicKey;
  const original = {
    tag: ACCOUNT_TAGS.USER_ACCOUNT,
    owner,
    usdcBalance: 10_000_000_000n,
    totalFaucetClaimed: 20_000_000_000n,
    totalTrades: 42n,
    totalLiquidations: 3n,
    bump: 251,
  };
  const bytes = encodeUserAccount(original);
  assert.equal(bytes.length, ACCOUNT_SIZES.USER_ACCOUNT);
  assert.equal(bytes.length, 73);
  assert.deepEqual(decodeUserAccount(bytes), original);
});

test('Account Borsh round-trip: Market (355 bytes) with negative i128 funding', () => {
  const authority = Keypair.generate().publicKey;
  const original = {
    tag: ACCOUNT_TAGS.MARKET,
    marketId: 1n,
    authority,
    symbol: 'SOL-70-DEC15',
    question: 'Will SOL trade above $70.00 on Dec 15, 2026 UTC?',
    assetCode: AssetCode.SOL,
    strikePriceE6: 70_000_000n,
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
    oracleSpotE6: 63_166_572n,
    oracleFairProbE9: 462_100_000n,
    oracleUpdatedTs: 1_796_409_550n,
    status: MarketStatus.Active,
    bump: 253,
  };
  const bytes = encodeMarket(original);
  assert.equal(bytes.length, ACCOUNT_SIZES.MARKET);
  assert.equal(bytes.length, 355);
  assert.deepEqual(decodeMarket(bytes), original);
});

test('Account Borsh round-trip: SpotPosition (97 bytes) & PerpPosition (123 bytes)', () => {
  const market = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;

  const spot = {
    tag: ACCOUNT_TAGS.SPOT_POSITION,
    market,
    owner,
    yesSharesE6: 1_250_500_000n,
    noSharesE6: 400_000_000n,
    lpShares: 5_000_000_000n,
    bump: 249,
  };
  const spotBytes = encodeSpotPosition(spot);
  assert.equal(spotBytes.length, ACCOUNT_SIZES.SPOT_POSITION);
  assert.equal(spotBytes.length, 97);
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
    bump: 247,
  };
  const perpBytes = encodePerpPosition(perp);
  assert.equal(perpBytes.length, ACCOUNT_SIZES.PERP_POSITION);
  assert.equal(perpBytes.length, 123);
  assert.deepEqual(decodePerpPosition(perpBytes), perp);
});

test('All 12 instructions (0..11) encode/decode round-trip and build valid TransactionInstructions', () => {
  const admin = Keypair.generate().publicKey;
  const user = Keypair.generate().publicKey;
  const keeper = Keypair.generate().publicKey;
  const [marketPda] = deriveMarketPda(0n, TEST_PROGRAM_ID);
  const [targetPerpPda] = derivePerpPda(marketPda, user, TEST_PROGRAM_ID);

  // 0. InitConfig
  const d0 = encodeInitConfigData({
    swapFeeBps: 20,
    perpFeeBps: 10,
    maxLeverageX: 5,
    maintenanceMarginBps: 800,
    liquidationBountyBps: 250,
  });
  assert.equal(d0.length, 10);
  const dec0 = decodeInstructionData(d0);
  assert.equal(dec0.tag, PulseInstructionTag.InitConfig);
  const ix0 = buildInitConfigIx(admin, dec0.args, TEST_PROGRAM_ID);
  assert.equal(ix0.keys.length, 3);
  assert.equal(ix0.keys[2].pubkey.toBase58(), SystemProgram.programId.toBase58());

  // 1. InitAndFaucet
  const d1 = encodeInitAndFaucetData({ amountE6: 10_000_000_000n });
  assert.equal(d1.length, 9);
  assert.deepEqual(decodeInstructionData(d1), {
    tag: 1,
    name: 'InitAndFaucet',
    args: { amountE6: 10_000_000_000n },
  });
  const ix1 = buildInitAndFaucetIx(user, { amountE6: 10_000_000_000n }, TEST_PROGRAM_ID);
  assert.equal(ix1.keys.length, 3);

  // 2. CreateMarket
  const createArgs = {
    marketId: 0n,
    symbol: 'SOL-70-DEC15',
    question: 'Will SOL close above $70 by Dec 15?',
    assetCode: AssetCode.SOL,
    strikePriceE6: 70_000_000n,
    expiryTs: 1_797_300_000n,
    minTauSecs: 3_600n,
    initialL0E6: 100_000_000_000n,
    initialProbE9: 450_000_000n,
  };
  const d2 = encodeCreateMarketData(createArgs);
  assert.equal(d2.length, 162);
  const dec2 = decodeInstructionData(d2);
  assert.equal(dec2.tag, 2);
  assert.deepEqual(dec2.args, createArgs);
  const ix2 = buildCreateMarketIx(admin, createArgs, TEST_PROGRAM_ID);
  assert.equal(ix2.keys.length, 6);

  // 3. SwapSpot
  const d3 = encodeSwapSpotData({
    isBuy: true,
    outcome: 0,
    amountInE6: 250_000_000n,
    minAmountOutE6: 450_000_000n,
  });
  assert.equal(d3.length, 19);
  assert.equal(decodeInstructionData(d3).tag, 3);
  assert.equal(
    buildSwapSpotIx(
      user,
      marketPda,
      { isBuy: true, outcome: 0, amountInE6: 250_000_000n, minAmountOutE6: 450_000_000n },
      TEST_PROGRAM_ID,
    ).keys.length,
    6,
  );

  // 4. AddLiquidity
  const d4 = encodeAddLiquidityData({ usdcAmountE6: 5_000_000_000n, minLpShares: 4_900_000_000n });
  assert.equal(d4.length, 17);
  assert.equal(decodeInstructionData(d4).tag, 4);
  assert.equal(
    buildAddLiquidityIx(
      user,
      marketPda,
      { usdcAmountE6: 5_000_000_000n, minLpShares: 4_900_000_000n },
      TEST_PROGRAM_ID,
    ).keys.length,
    5,
  );

  // 5. RemoveLiquidity
  const d5 = encodeRemoveLiquidityData({
    lpSharesBurn: 1_000_000_000n,
    minUsdcOutE6: 950_000_000n,
  });
  assert.equal(d5.length, 17);
  assert.equal(decodeInstructionData(d5).tag, 5);
  assert.equal(
    buildRemoveLiquidityIx(
      user,
      marketPda,
      { lpSharesBurn: 1_000_000_000n, minUsdcOutE6: 950_000_000n },
      TEST_PROGRAM_ID,
    ).keys.length,
    4,
  );

  // 6. OpenOrModifyPerp
  const d6 = encodeOpenOrModifyPerpData({
    direction: PerpDirection.LongYes,
    collateralE6: 1_000_000_000n,
    leverageBps: 50_000,
  });
  assert.equal(d6.length, 14);
  const dec6 = decodeInstructionData(d6);
  assert.equal(dec6.tag, 6);
  assert.equal(
    buildOpenOrModifyPerpIx(
      user,
      marketPda,
      { direction: PerpDirection.LongYes, collateralE6: 1_000_000_000n, leverageBps: 50_000 },
      TEST_PROGRAM_ID,
    ).keys.length,
    6,
  );

  // 7. ClosePerp
  const d7 = encodeClosePerpData();
  assert.equal(d7.length, 1);
  assert.equal(decodeInstructionData(d7).tag, 7);
  assert.equal(buildClosePerpIx(user, marketPda, TEST_PROGRAM_ID).keys.length, 5);

  // 8. CrankFundingAndOracle
  const d8 = encodeCrankFundingAndOracleData({
    oracleSpotE6: 63_170_000n,
    oracleFairProbE9: 482_500_000n,
  });
  assert.equal(d8.length, 17);
  assert.equal(decodeInstructionData(d8).tag, 8);
  assert.equal(
    buildCrankFundingAndOracleIx(
      keeper,
      marketPda,
      { oracleSpotE6: 63_170_000n, oracleFairProbE9: 482_500_000n },
      TEST_PROGRAM_ID,
    ).keys.length,
    2,
  );

  // 9. LiquidatePerp
  const d9 = encodeLiquidatePerpData();
  assert.equal(d9.length, 1);
  assert.equal(decodeInstructionData(d9).tag, 9);
  assert.equal(
    buildLiquidatePerpIx(keeper, marketPda, targetPerpPda, TEST_PROGRAM_ID).keys.length,
    6,
  );

  // 10. ResolveMarket
  const d10 = encodeResolveMarketData({ outcome: 1, settledSpotE6: 74_200_000n });
  assert.equal(d10.length, 10);
  assert.equal(decodeInstructionData(d10).tag, 10);
  assert.equal(
    buildResolveMarketIx(admin, marketPda, { outcome: 1, settledSpotE6: 74_200_000n }, TEST_PROGRAM_ID)
      .keys.length,
    2,
  );

  // 11. ClaimSettled
  const d11 = encodeClaimSettledData();
  assert.equal(d11.length, 1);
  assert.equal(decodeInstructionData(d11).tag, 11);
  assert.equal(buildClaimSettledIx(user, marketPda, true, TEST_PROGRAM_ID).keys.length, 6);
  assert.equal(buildClaimSettledIx(user, marketPda, false, TEST_PROGRAM_ID).keys.length, 5);
});
