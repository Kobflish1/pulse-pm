import assert from 'node:assert/strict';
import test from 'node:test';
import { Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import {
  ACCOUNT_TAGS,
  AssetCode,
  DEVNET_PROGRAM_ID,
  MAX_FAUCET_PER_CALL_E6,
  type MarketAccount,
  MarketStatus,
  PerpDirection,
  type PerpPositionAccount,
  type ProtocolConfigAccount,
  PulseInstructionTag,
  SOLANA_ACTIONS_VERSION,
  SOLANA_DEVNET_CAIP2,
  type UserAccountData,
  decodeBase64,
  decodeInstructionData,
  deriveConfigPda,
  deriveMarketPda,
  derivePerpPda,
  deriveSpotPda,
  deriveUserPda,
} from '@pulsepm/sdk';
import {
  type ActionGetResponse,
  type ActionPostResponse,
  type ActionsJsonResponse,
  DEFAULT_SHOWCASE_MARKETS,
  MAX_BODY_BYTES,
  buildTerminalPrefillUrl,
  capAtomicFaucetPerpCollateralE6,
  handleActionsRequest,
  startActionsServer,
} from '../dist/index.js';

const MOCK_ORIGIN = 'https://pulsepm-actions.workers.dev';
const MOCK_BLOCKHASH = Keypair.generate().publicKey.toBase58();
const EXPECTED_PROGRAM_ID = new PublicKey(DEVNET_PROGRAM_ID);

function assertActionsV22Headers(res: Response): void {
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const allowMethods = res.headers.get('access-control-allow-methods') ?? '';
  assert.ok(allowMethods.includes('GET'));
  assert.ok(allowMethods.includes('POST'));
  assert.ok(allowMethods.includes('HEAD'));
  assert.ok(allowMethods.includes('OPTIONS'));
  const expose = res.headers.get('access-control-expose-headers') ?? '';
  assert.ok(expose.includes('X-Action-Version'));
  assert.ok(expose.includes('X-Blockchain-Ids'));
  assert.equal(res.headers.get('x-action-version'), SOLANA_ACTIONS_VERSION);
  assert.ok((res.headers.get('x-action-version') ?? '').startsWith('2.2'));
  assert.equal(res.headers.get('x-blockchain-ids'), SOLANA_DEVNET_CAIP2);
  assert.equal(res.headers.get('x-blockchain-ids'), 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1');
}

function makeMockConfig(overrides: Partial<ProtocolConfigAccount> = {}): ProtocolConfigAccount {
  return {
    tag: ACCOUNT_TAGS.PROTOCOL_CONFIG,
    admin: Keypair.generate().publicKey,
    marketCount: 4n,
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
    targetPartialMarginBps: 1200,
    maxSkewInsBps: 5000,
    paused: false,
    bump: 254,
    ...overrides,
  };
}

function makeMockMarket(overrides: Partial<MarketAccount> = {}): MarketAccount {
  return {
    tag: ACCOUNT_TAGS.MARKET,
    marketId: 0n,
    authority: Keypair.generate().publicKey,
    symbol: 'SOL-80-DEC15',
    question: 'Will SOL trade >= $80.00 on Pyth at Dec 15, 2026 21:00 UTC?',
    assetCode: AssetCode.SOL,
    strikePriceE6: 80_000_000n,
    openTs: 1_796_400_000n,
    expiryTs: 1_797_368_400n,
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
    oracleSpotE6: 78_000_000n,
    oracleFairProbE9: 460_000_000n,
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
    settlementBountyE6: 5_000_000n,
    status: MarketStatus.Active,
    bump: 253,
    ...overrides,
  };
}

function makeMockUser(owner: PublicKey, usdcBalance: bigint): UserAccountData {
  return {
    tag: ACCOUNT_TAGS.USER_ACCOUNT,
    owner,
    usdcBalance,
    totalFaucetClaimed: 10_000_000_000n,
    totalTrades: 1n,
    totalLiquidations: 0n,
    totalAdlEvents: 0n,
    bump: 252,
  };
}

function makeMockPerp(
  market: PublicKey,
  owner: PublicKey,
  direction: 0 | 1,
  overrides: Partial<PerpPositionAccount> = {},
): PerpPositionAccount {
  return {
    tag: ACCOUNT_TAGS.PERP_POSITION,
    market,
    owner,
    isOpen: true,
    direction,
    sizeE6: 500_000_000n,
    entryProbE9: 500_000_000n,
    collateralE6: 100_000_000n,
    entryCumFundingE9: 0n,
    openedTs: 1_796_400_100n,
    realizedPnlE6: 0n,
    partialLiqCount: 0,
    adlCount: 0,
    bump: 250,
    ...overrides,
  };
}

test('GET & HEAD /actions.json and /health return HTTP 200, valid rules & Solana Actions v2.2+ headers', async () => {
  const res = await handleActionsRequest(new Request(`${MOCK_ORIGIN}/actions.json`));
  assert.equal(res.status, 200);
  assertActionsV22Headers(res);

  const body = (await res.json()) as ActionsJsonResponse;
  assert.ok(Array.isArray(body.rules) && body.rules.length >= 1);
  assert.ok(
    body.rules.some((r) => r.pathPattern === '/api/actions/*' && r.apiPath === '/api/actions/*'),
    'Expected /api/actions/* rule',
  );

  // HEAD support for /actions.json, /health, and /api/actions/trade
  const headActions = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/actions.json`, { method: 'HEAD' }),
  );
  assert.equal(headActions.status, 200);
  assertActionsV22Headers(headActions);
  assert.equal((await headActions.text()).length, 0);

  const headHealth = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/health`, { method: 'HEAD' }),
  );
  assert.equal(headHealth.status, 200);
  assertActionsV22Headers(headHealth);

  const headTrade = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/api/actions/trade?market=0&mode=perp&dir=long&lev=5&usd=200`, {
      method: 'HEAD',
    }),
  );
  assert.equal(headTrade.status, 200);
  assertActionsV22Headers(headTrade);

  const headBadTrade = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/api/actions/trade?market=bad`, { method: 'HEAD' }),
  );
  assert.equal(headBadTrade.status, 400);
  assertActionsV22Headers(headBadTrade);
});

test('OPTIONS /api/actions/trade returns HTTP 200 with full Solana Actions v2.2+ CORS headers', async () => {
  const res = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/api/actions/trade?market=0`, { method: 'OPTIONS' }),
  );
  assert.equal(res.status, 200);
  assertActionsV22Headers(res);
});

test('GET /api/actions/trade serves all 4 synced v2 showcase markets & /trade/:id path route', async () => {
  assert.equal(DEFAULT_SHOWCASE_MARKETS['0'].symbol, 'SOL-80-DEC15');
  assert.equal(DEFAULT_SHOWCASE_MARKETS['1'].symbol, 'BTC-60K-DEC15');
  assert.equal(DEFAULT_SHOWCASE_MARKETS['2'].symbol, 'ETH-2000-DEC15');
  assert.equal(DEFAULT_SHOWCASE_MARKETS['3'].symbol, 'SOL-LIVE-PYTH');

  for (const id of ['0', '1', '2', '3']) {
    const res = await handleActionsRequest(
      new Request(`${MOCK_ORIGIN}/api/actions/trade/${id}?mode=perp&dir=long&lev=5&usd=200`),
      {
        getRecentBlockhash: async () => MOCK_BLOCKHASH,
        checkUserAccountExists: async () => false,
      },
    );
    assert.equal(res.status, 200);
    assertActionsV22Headers(res);

    const body = (await res.json()) as ActionGetResponse;
    assert.equal(body.type, 'action');
    assert.ok(body.icon.startsWith('https://'), `Icon must be absolute HTTPS, got: ${body.icon}`);
    assert.ok(body.title.includes(DEFAULT_SHOWCASE_MARKETS[id].symbol));
    assert.ok(body.title.includes('5x LONG YES'));
    assert.ok(body.description.includes('Pyth'));
    assert.ok(body.label.includes('$200'));
    assert.ok(body.links && body.links.actions.length >= 4);
    const paramAction = body.links.actions.find((a) => a.parameters && a.parameters.length > 0);
    assert.ok(paramAction, 'Expected parameterized custom amount linked action');
    assert.equal(paramAction.parameters![0].name, 'usd');
    // 5x perp custom max reflects atomic-faucet fee headroom (<= 9950)
    assert.ok((paramAction.parameters![0].max ?? 10_000) <= 9_950);
  }
});

test('POST /api/actions/trade (new user, 5x Perp) auto-bundles InitAndFaucet + OpenOrModifyPerp tx', async () => {
  const trader = Keypair.generate().publicKey;
  const res = await handleActionsRequest(
    new Request(
      `${MOCK_ORIGIN}/api/actions/trade?market=0&mode=perp&dir=long&lev=5&usd=200`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: trader.toBase58() }),
      },
    ),
    {
      getRecentBlockhash: async () => MOCK_BLOCKHASH,
      checkUserAccountExists: async () => false,
    },
  );

  assert.equal(res.status, 200);
  assertActionsV22Headers(res);

  const body = (await res.json()) as ActionPostResponse;
  assert.equal(body.type, 'transaction');
  assert.ok(typeof body.transaction === 'string' && body.transaction.length > 40);
  assert.ok(body.message.includes('5x LONG'));

  const rawTx = decodeBase64(body.transaction);
  const tx = Transaction.from(rawTx);
  assert.equal(tx.feePayer?.toBase58(), trader.toBase58());
  assert.equal(tx.recentBlockhash, MOCK_BLOCKHASH);
  assert.equal(tx.instructions.length, 2);

  const [configPda] = deriveConfigPda(EXPECTED_PROGRAM_ID);
  const [userPda] = deriveUserPda(trader, EXPECTED_PROGRAM_ID);
  const [marketPda] = deriveMarketPda(0n, EXPECTED_PROGRAM_ID);
  const [perpPda] = derivePerpPda(marketPda, trader, EXPECTED_PROGRAM_ID);

  // Instruction 0: InitAndFaucet (Tag 1)
  const ix0 = tx.instructions[0];
  assert.equal(ix0.programId.toBase58(), EXPECTED_PROGRAM_ID.toBase58());
  const dec0 = decodeInstructionData(new Uint8Array(ix0.data));
  assert.equal(dec0.tag, PulseInstructionTag.InitAndFaucet);
  if (dec0.tag === PulseInstructionTag.InitAndFaucet) {
    assert.equal(dec0.args.amountE6, MAX_FAUCET_PER_CALL_E6);
  }
  assert.equal(ix0.keys[0].pubkey.toBase58(), trader.toBase58());
  assert.equal(ix0.keys[1].pubkey.toBase58(), userPda.toBase58());
  assert.equal(ix0.keys[2].pubkey.toBase58(), SystemProgram.programId.toBase58());

  // Instruction 1: OpenOrModifyPerp (Tag 6)
  const ix1 = tx.instructions[1];
  assert.equal(ix1.programId.toBase58(), EXPECTED_PROGRAM_ID.toBase58());
  const dec1 = decodeInstructionData(new Uint8Array(ix1.data));
  assert.equal(dec1.tag, PulseInstructionTag.OpenOrModifyPerp);
  if (dec1.tag === PulseInstructionTag.OpenOrModifyPerp) {
    assert.equal(dec1.args.direction, PerpDirection.LongYes);
    assert.equal(dec1.args.collateralE6, 200_000_000n);
    assert.equal(dec1.args.leverageBps, 50_000);
    assert.equal(dec1.args.limitProbE9, 0n);
  }
  assert.deepEqual(
    ix1.keys.map((k) => k.pubkey.toBase58()),
    [
      trader.toBase58(),
      configPda.toBase58(),
      userPda.toBase58(),
      marketPda.toBase58(),
      perpPda.toBase58(),
      SystemProgram.programId.toBase58(),
    ],
  );
});

test('POST /api/actions/trade (existing user, Spot Buy NO) emits single SwapSpot tx with slippageBps guard', async () => {
  const trader = Keypair.generate().publicKey;
  const activeMarket = makeMockMarket({ marketId: 2n, symbol: 'ETH-2000-DEC15' });
  const res = await handleActionsRequest(
    new Request(
      `${MOCK_ORIGIN}/api/actions/trade?market=2&mode=spot&outcome=no&usd=150&slippageBps=150&includeFaucet=0`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: trader.toBase58() }),
      },
    ),
    {
      nowSec: () => 1_796_500_000n,
      getRecentBlockhash: async () => MOCK_BLOCKHASH,
      getProtocolConfig: async () => makeMockConfig(),
      getMarketAccount: async () => activeMarket,
      getUserAccount: async () => makeMockUser(trader, 5_000_000_000n),
    },
  );

  assert.equal(res.status, 200);
  assertActionsV22Headers(res);

  const body = (await res.json()) as ActionPostResponse;
  const tx = Transaction.from(decodeBase64(body.transaction));
  assert.equal(tx.instructions.length, 1);

  const [configPda] = deriveConfigPda(EXPECTED_PROGRAM_ID);
  const [userPda] = deriveUserPda(trader, EXPECTED_PROGRAM_ID);
  const [marketPda] = deriveMarketPda(2n, EXPECTED_PROGRAM_ID);
  const [spotPda] = deriveSpotPda(marketPda, trader, EXPECTED_PROGRAM_ID);

  const ix0 = tx.instructions[0];
  assert.equal(ix0.programId.toBase58(), EXPECTED_PROGRAM_ID.toBase58());
  const dec0 = decodeInstructionData(new Uint8Array(ix0.data));
  assert.equal(dec0.tag, PulseInstructionTag.SwapSpot);
  if (dec0.tag === PulseInstructionTag.SwapSpot) {
    assert.equal(dec0.args.isBuy, true);
    assert.equal(dec0.args.outcome, 1);
    assert.equal(dec0.args.amountInE6, 150_000_000n);
    // Live market quote at P=0.50 for $150 yields ~296 NO shares -> 150 bps slippage gives > 250M e6!
    assert.ok(dec0.args.minAmountOutE6 > 250_000_000n, `Expected real slippage bound, got ${dec0.args.minAmountOutE6}`);
  }
  assert.deepEqual(
    ix0.keys.map((k) => k.pubkey.toBase58()),
    [
      trader.toBase58(),
      configPda.toBase58(),
      userPda.toBase58(),
      marketPda.toBase58(),
      spotPda.toBase58(),
      SystemProgram.programId.toBase58(),
    ],
  );
});

test('Atomic-faucet perp collateral cap guarantees collateral + fee <= 10,000 USDC (zero Custom 6016 reverts)', async () => {
  // Pure helper exact boundary check at 5x leverage, 10 bps perp fee
  const capped = capAtomicFaucetPerpCollateralE6(10_000_000_000n, 50_000, 10, MAX_FAUCET_PER_CALL_E6);
  assert.equal(capped.wasCapped, true);
  assert.equal(capped.collateralE6, 9_950_248_756n);
  assert.equal(capped.feeE6, 49_751_244n);
  assert.equal(capped.totalDebitE6, MAX_FAUCET_PER_CALL_E6);
  assert.ok(capped.collateralE6 + capped.feeE6 <= MAX_FAUCET_PER_CALL_E6);

  // End-to-end POST with new user requesting $10,000 @ 5x -> capped in emitted OpenOrModifyPerp ix!
  const trader = Keypair.generate().publicKey;
  const activeMarket = makeMockMarket({ lActiveE6: 100_000_000_000n, l0E6: 100_000_000_000n });
  const res = await handleActionsRequest(
    new Request(
      `${MOCK_ORIGIN}/api/actions/trade?market=0&mode=perp&dir=long&lev=5&usd=10000&slippageBps=200`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: trader.toBase58() }),
      },
    ),
    {
      nowSec: () => 1_796_500_000n,
      getRecentBlockhash: async () => MOCK_BLOCKHASH,
      getProtocolConfig: async () => makeMockConfig(),
      getMarketAccount: async () => activeMarket,
      getUserAccount: async () => null, // brand-new user -> triggers atomic faucet
      getPerpPosition: async () => null,
    },
  );
  assert.equal(res.status, 200);
  assertActionsV22Headers(res);

  const body = (await res.json()) as ActionPostResponse;
  assert.ok(body.message.includes('fee-capped for atomic faucet'));
  const tx = Transaction.from(decodeBase64(body.transaction));
  assert.equal(tx.instructions.length, 2);
  const perpIx = decodeInstructionData(new Uint8Array(tx.instructions[1].data));
  assert.equal(perpIx.tag, PulseInstructionTag.OpenOrModifyPerp);
  if (perpIx.tag === PulseInstructionTag.OpenOrModifyPerp) {
    assert.equal(perpIx.args.collateralE6, 9_950_248_756n);
    assert.ok(perpIx.args.limitProbE9 > 500_000_000n, 'Expected non-zero 200 bps limitProbE9 on live market');
  }
});

test('POST /api/actions/trade rejects expired, settled, missing, paused markets & conflicting perp directions', async () => {
  const trader = Keypair.generate().publicKey;
  const [marketPda] = deriveMarketPda(0n, EXPECTED_PROGRAM_ID);
  const now = 1_796_500_000n;

  // 1. Missing market -> HTTP 400
  const missingRes = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/api/actions/trade?market=99&mode=perp&dir=long&lev=2&usd=100`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: trader.toBase58() }),
    }),
    {
      nowSec: () => now,
      getRecentBlockhash: async () => MOCK_BLOCKHASH,
      getMarketAccount: async () => null,
      getUserAccount: async () => null,
    },
  );
  assert.equal(missingRes.status, 400);
  assertActionsV22Headers(missingRes);

  // 2. Expired market -> POST 400 & GET disabled: true
  const expiredMarket = makeMockMarket({ expiryTs: now - 10n });
  const expPost = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/api/actions/trade?market=0&mode=spot&outcome=yes&usd=50`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: trader.toBase58() }),
    }),
    {
      nowSec: () => now,
      getRecentBlockhash: async () => MOCK_BLOCKHASH,
      getMarketAccount: async () => expiredMarket,
      getUserAccount: async () => null,
    },
  );
  assert.equal(expPost.status, 400);
  assertActionsV22Headers(expPost);
  assert.ok(((await expPost.json()) as { message: string }).message.includes('expired'));

  const expGet = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/api/actions/trade?market=0&mode=spot&outcome=yes&usd=50`),
    {
      nowSec: () => now,
      getRecentBlockhash: async () => MOCK_BLOCKHASH,
      getMarketAccount: async () => expiredMarket,
    },
  );
  assert.equal(expGet.status, 200);
  assert.equal(((await expGet.json()) as ActionGetResponse).disabled, true);

  // 3. Settled market -> POST 400
  const settledMarket = makeMockMarket({ status: MarketStatus.ResolvedYes });
  const settledRes = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/api/actions/trade?market=0&mode=perp&dir=long&lev=2&usd=100`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: trader.toBase58() }),
    }),
    {
      nowSec: () => now,
      getRecentBlockhash: async () => MOCK_BLOCKHASH,
      getMarketAccount: async () => settledMarket,
      getUserAccount: async () => null,
    },
  );
  assert.equal(settledRes.status, 400);
  assertActionsV22Headers(settledRes);

  // 4. Paused protocol -> POST 400
  const pausedRes = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/api/actions/trade?market=0&mode=perp&dir=long&lev=2&usd=100`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: trader.toBase58() }),
    }),
    {
      nowSec: () => now,
      getRecentBlockhash: async () => MOCK_BLOCKHASH,
      getProtocolConfig: async () => makeMockConfig({ paused: true }),
      getMarketAccount: async () => makeMockMarket(),
      getUserAccount: async () => null,
    },
  );
  assert.equal(pausedRes.status, 400);
  assertActionsV22Headers(pausedRes);
  assert.ok(((await pausedRes.json()) as { message: string }).message.includes('paused'));

  // 5. Conflicting open perp direction (Long open, Short requested) -> POST 400
  const conflictRes = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/api/actions/trade?market=0&mode=perp&dir=short&lev=2&usd=100`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: trader.toBase58() }),
    }),
    {
      nowSec: () => now,
      getRecentBlockhash: async () => MOCK_BLOCKHASH,
      getProtocolConfig: async () => makeMockConfig(),
      getMarketAccount: async () => makeMockMarket(),
      getUserAccount: async () => makeMockUser(trader, 5_000_000_000n),
      getPerpPosition: async () => makeMockPerp(marketPda, trader, PerpDirection.LongYes),
    },
  );
  assert.equal(conflictRes.status, 400);
  assertActionsV22Headers(conflictRes);
  assert.ok(((await conflictRes.json()) as { message: string }).message.includes('Open LONG YES'));
});

test('POST /api/actions/trade rejects oversized body (> 16 KB) with HTTP 413 + CORS and invalid inputs with HTTP 400', async () => {
  const oversizedBody = JSON.stringify({
    account: Keypair.generate().publicKey.toBase58(),
    padding: 'x'.repeat(MAX_BODY_BYTES + 128),
  });
  const tooLargeRes = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/api/actions/trade?market=0&mode=perp&usd=100`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: oversizedBody,
    }),
    { getRecentBlockhash: async () => MOCK_BLOCKHASH },
  );
  assert.equal(tooLargeRes.status, 413);
  assertActionsV22Headers(tooLargeRes);

  const badKeyRes = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/api/actions/trade?market=0&mode=perp&usd=100`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: 'not-a-valid-pubkey' }),
    }),
    { getRecentBlockhash: async () => MOCK_BLOCKHASH },
  );
  assert.equal(badKeyRes.status, 400);
  assertActionsV22Headers(badKeyRes);

  const badLevRes = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/api/actions/trade?market=0&mode=perp&lev=20&usd=100`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: Keypair.generate().publicKey.toBase58() }),
    }),
    { getRecentBlockhash: async () => MOCK_BLOCKHASH },
  );
  assert.equal(badLevRes.status, 400);
  assertActionsV22Headers(badLevRes);

  const badSlipRes = await handleActionsRequest(
    new Request(`${MOCK_ORIGIN}/api/actions/trade?market=0&mode=spot&usd=100&slippageBps=9999`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: Keypair.generate().publicKey.toBase58() }),
    }),
    { getRecentBlockhash: async () => MOCK_BLOCKHASH },
  );
  assert.equal(badSlipRes.status, 400);
  assertActionsV22Headers(badSlipRes);
});

test('Node HTTP server adapter serves HEAD/GET/OPTIONS/POST & enforces HTTP 413 16 KB cap end-to-end', async () => {
  const trader = Keypair.generate().publicKey;
  const { server, url } = await startActionsServer({
    port: 0,
    host: '127.0.0.1',
    getRecentBlockhash: async () => MOCK_BLOCKHASH,
    checkUserAccountExists: async () => false,
  });

  try {
    const actionsJsonRes = await fetch(`${url}/actions.json`);
    assert.equal(actionsJsonRes.status, 200);
    assertActionsV22Headers(actionsJsonRes);

    const headRes = await fetch(`${url}/actions.json`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assertActionsV22Headers(headRes);

    const optRes = await fetch(`${url}/api/actions/trade`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 200);
    assertActionsV22Headers(optRes);

    const getRes = await fetch(
      `${url}/api/actions/trade?market=0&mode=perp&dir=short&lev=3&usd=250`,
    );
    assert.equal(getRes.status, 200);
    assertActionsV22Headers(getRes);
    const getBody = (await getRes.json()) as ActionGetResponse;
    assert.ok(getBody.icon.startsWith('https://'));

    const postRes = await fetch(
      `${url}/api/actions/trade?market=0&mode=perp&dir=short&lev=3&usd=250`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: trader.toBase58() }),
      },
    );
    assert.equal(postRes.status, 200);
    assertActionsV22Headers(postRes);
    const postBody = (await postRes.json()) as ActionPostResponse;
    const tx = Transaction.from(decodeBase64(postBody.transaction));
    assert.equal(tx.instructions.length, 2);
    const perpIx = decodeInstructionData(new Uint8Array(tx.instructions[1].data));
    assert.equal(perpIx.tag, PulseInstructionTag.OpenOrModifyPerp);
    if (perpIx.tag === PulseInstructionTag.OpenOrModifyPerp) {
      assert.equal(perpIx.args.direction, PerpDirection.ShortYes);
      assert.equal(perpIx.args.collateralE6, 250_000_000n);
      assert.equal(perpIx.args.leverageBps, 30_000);
    }

    // Live HTTP 413 check on Node HTTP server (> 16 KB body)
    const oversizedPayload = JSON.stringify({
      account: trader.toBase58(),
      junk: 'A'.repeat(MAX_BODY_BYTES + 256),
    });
    const tooLargeRes = await fetch(`${url}/api/actions/trade?market=0&mode=perp&usd=100`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: oversizedPayload,
    });
    assert.equal(tooLargeRes.status, 413);
    assertActionsV22Headers(tooLargeRes);

    // Verify terminal deep-link fallback URL helper
    const deepLink = buildTerminalPrefillUrl('https://pulsepm.github.io/pulse-pm/', {
      marketId: 0n,
      mode: 'perp',
      dir: 'short',
      outcome: 'no',
      lev: 3,
      usd: 250,
    });
    assert.equal(
      deepLink,
      'https://pulsepm.github.io/pulse-pm/?action=perp&market=0&dir=short&lev=3&usd=250',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
