#!/usr/bin/env node
/**
 * PulsePM v2 — Deterministic Local Agave SBF E2E (All 17 Instructions + Pyth Fixtures)
 * & Live Solana Devnet 4-Market Seeder.
 *
 * Modes:
 *   1) Generate deterministic 134-byte Pyth PriceUpdateV2 JSON fixtures for solana-test-validator:
 *      node program/scripts/seed_and_smoke.mjs --write-pyth-fixtures /tmp/pulsepm_pyth_fixtures
 *
 *   2) Full Local Agave SBF E2E (all 17 instructions Tag 0..16, RT-A..RT-D negative proofs,
 *      PPMEVT02 event decoding, CU ceiling assertions, and live targets for keeper --once):
 *      RPC_URL=http://127.0.0.1:8899 PROGRAM_ID=<PUBKEY> KEYPAIR_PATH=<PATH> \
 *        node program/scripts/seed_and_smoke.mjs --mode local --out /tmp/pulsepm_v2_local_sbf_result.json
 *
 *   3) Live Solana Devnet Seeder (4 showcase markets incl. live Pyth-settled Market #3 + PPMEVT02 trades):
 *      RPC_URL=https://api.devnet.solana.com PROGRAM_ID=<PUBKEY> KEYPAIR_PATH=<PATH> \
 *        node program/scripts/seed_and_smoke.mjs --mode devnet
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as sdk from '../../sdk/dist/index.js';

const requireFromSdk = createRequire(new URL('../../sdk/package.json', import.meta.url));
const web3 = requireFromSdk('@solana/web3.js');
const {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} = web3;

const log = (...args) => console.error('[seed_and_smoke v2]', ...args);

function parseCliArgs(argv) {
  const opts = {
    writePythFixturesDir: null,
    baseTs: null,
    mode: process.env.CLUSTER === 'devnet' ? 'devnet' : null,
    rpcUrl: process.env.RPC_URL || 'http://127.0.0.1:8899',
    programId: process.env.PROGRAM_ID || null,
    keypairPath: process.env.KEYPAIR_PATH || '/tmp/pulsepm_devnet_deployer.json',
    outPath: null,
    pythSettleTimeoutSecs: 660,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--write-pyth-fixtures' && argv[i + 1]) {
      opts.writePythFixturesDir = argv[++i];
    } else if (a === '--base-ts' && argv[i + 1]) {
      opts.baseTs = Number(argv[++i]);
    } else if (a === '--mode' && argv[i + 1]) {
      opts.mode = argv[++i];
    } else if (a === '--rpc' && argv[i + 1]) {
      opts.rpcUrl = argv[++i];
    } else if (a === '--program' && argv[i + 1]) {
      opts.programId = argv[++i];
    } else if (a === '--keypair' && argv[i + 1]) {
      opts.keypairPath = argv[++i];
    } else if (a === '--out' && argv[i + 1]) {
      opts.outPath = argv[++i];
    } else if (a === '--pyth-timeout' && argv[i + 1]) {
      opts.pythSettleTimeoutSecs = Math.max(30, Number(argv[++i]) || 660);
    }
  }

  if (!opts.mode) {
    const lower = opts.rpcUrl.toLowerCase();
    opts.mode = lower.includes('127.0.0.1') || lower.includes('localhost') ? 'local' : 'devnet';
  }
  return opts;
}

function writePythFixtures(outDir, baseTsInput) {
  fs.mkdirSync(outDir, { recursive: true });
  const baseTs = BigInt(baseTsInput || Math.floor(Date.now() / 1000));

  // SOL & BTC fixtures satisfy Pass-2 Tier-1 cryptographically unique expiry crossing:
  //   prevPublishTime (baseTs + 55) < shortExpiry (~baseTs + 78..98) <= publishTime (baseTs + 115)
  // AND forward clock-skew guard (`publishTime <= nowTs + 30`) once `nowTs >= baseTs + 87`.
  // ETH fixture uses publishTime = baseTs + 35 (prev = baseTs + 20) so CrankFundingAndOracle
  // satisfies strictly monotonic `publishTime > market.oracleUpdatedTs` AND `<= nowTs + 30`.
  const solShard0Pda = sdk.derivePythPushShard0Pda(sdk.PYTH_FEEDS.SOL.feedIdHex)[0].toBase58();
  const btcShard0Pda = sdk.derivePythPushShard0Pda(sdk.PYTH_FEEDS.BTC.feedIdHex)[0].toBase58();
  const ethShard0Pda = sdk.derivePythPushShard0Pda(sdk.PYTH_FEEDS.ETH.feedIdHex)[0].toBase58();
  const specs = [
    {
      asset: 'SOL',
      filename: 'pyth_sol.json',
      pda: solShard0Pda,
      feedId: sdk.PYTH_FEEDS.SOL.feedIdHex,
      rawPrice: 85_00000000n, // $85.00 (expo = -8)
      rawConf: 5000000n, // $0.05 (~5.8 bps << 200 bps cap)
      publishTime: baseTs + 115n,
      prevPublishTime: baseTs + 55n,
      postedSlot: 420_000_001n,
    },
    {
      asset: 'BTC',
      filename: 'pyth_btc.json',
      pda: btcShard0Pda,
      feedId: sdk.PYTH_FEEDS.BTC.feedIdHex,
      rawPrice: 62500_00000000n, // $62,500.00 (expo = -8)
      rawConf: 25_00000000n, // $25.00 (4 bps << 200 bps cap)
      publishTime: baseTs + 115n,
      prevPublishTime: baseTs + 55n,
      postedSlot: 420_000_002n,
    },
    {
      asset: 'ETH',
      filename: 'pyth_eth.json',
      pda: ethShard0Pda,
      feedId: sdk.PYTH_FEEDS.ETH.feedIdHex,
      rawPrice: 2150_00000000n, // $2,150.00 (expo = -8)
      rawConf: 1_50000000n, // $1.50 (~7 bps << 200 bps cap)
      publishTime: baseTs + 35n,
      prevPublishTime: baseTs + 20n,
      postedSlot: 420_000_003n,
    },
  ];

  const manifest = {
    base_ts: Number(baseTs),
    pyth_receiver_program_id: sdk.PYTH_RECEIVER_PROGRAM_ID,
    fixtures: {},
  };

  for (const s of specs) {
    const rawBytes = sdk.buildPythPriceUpdateV2Fixture({
      feedId: s.feedId,
      verificationLevel: sdk.VERIFICATION_LEVEL_FULL,
      rawPrice: s.rawPrice,
      rawConf: s.rawConf,
      expo: -8,
      publishTime: s.publishTime,
      prevPublishTime: s.prevPublishTime,
      postedSlot: s.postedSlot,
    });
    if (rawBytes.length !== 134) {
      throw new Error(`Expected 134-byte PriceUpdateV2 fixture for ${s.asset}, got ${rawBytes.length}`);
    }
    const accountJson = {
      pubkey: s.pda,
      account: {
        lamports: 10_000_000,
        data: [Buffer.from(rawBytes).toString('base64'), 'base64'],
        owner: sdk.PYTH_RECEIVER_PROGRAM_ID,
        executable: false,
        rentEpoch: 0,
        space: rawBytes.length,
      },
    };
    const filePath = path.join(outDir, s.filename);
    fs.writeFileSync(filePath, JSON.stringify(accountJson, null, 2) + '\n', 'utf8');
    manifest.fixtures[s.asset] = {
      pda: s.pda,
      file: filePath,
      bytes: rawBytes.length,
      price_usd: Number(s.rawPrice) / 1e8,
      publish_time: Number(s.publishTime),
      prev_publish_time: Number(s.prevPublishTime),
      posted_slot: Number(s.postedSlot),
    };
  }

  const manifestPath = path.join(outDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(manifest, null, 2));
}

function loadKeypair(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseClockUnixTimestamp(info) {
  if (!info || info.data.length < 40) {
    return BigInt(Math.floor(Date.now() / 1000));
  }
  const view = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength);
  return view.getBigInt64(32, true);
}

async function getOnChainClockTs(connection) {
  const info = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, 'confirmed');
  return parseClockUnixTimestamp(info);
}

async function waitForClockTs(connection, targetTs, label, maxWaitSecs = 120) {
  const start = Date.now();
  let lastLoggedRem = -1;
  while (true) {
    const cur = await getOnChainClockTs(connection);
    if (cur >= targetTs) {
      log(`Clock reached ${cur} >= ${targetTs} (${label})`);
      return cur;
    }
    const remaining = Number(targetTs - cur);
    if ((Date.now() - start) / 1000 > maxWaitSecs) {
      throw new Error(`Timed out waiting for Clock >= ${targetTs} (current=${cur}) for ${label}`);
    }
    if (lastLoggedRem === -1 || lastLoggedRem - remaining >= 5 || remaining <= 3) {
      log(`Waiting ${remaining}s for on-chain Clock >= ${targetTs} (${label})...`);
      lastLoggedRem = remaining;
    }
    await sleep(Math.min(1500, Math.max(400, remaining * 400)));
  }
}

async function fetchSpotPrice(pair, fallback) {
  try {
    const res = await fetch(`https://api.coinbase.com/v2/prices/${pair}/spot`, {
      signal: AbortSignal.timeout(5000),
    });
    const j = await res.json();
    const val = Number(j?.data?.amount);
    return Number.isFinite(val) && val > 0 ? val : fallback;
  } catch {
    return fallback;
  }
}

function serializeBigIntSafe(obj) {
  return JSON.parse(
    JSON.stringify(obj, (_, v) => {
      if (typeof v === 'bigint') return v.toString();
      if (v instanceof PublicKey) return v.toBase58();
      if (v instanceof Uint8Array) return sdk.bytesToHex(v);
      return v;
    }),
  );
}

function createTxExecutor(connection, records, programId) {
  const sendOk = async (label, tag, signers, instructions) => {
    const tx = new Transaction().add(...instructions);
    const sig = await sendAndConfirmTransaction(connection, tx, signers, {
      commitment: 'confirmed',
    });
    const txInfo = await connection.getTransaction(sig, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0,
    });
    const cu = txInfo?.meta?.computeUnitsConsumed ?? null;
    const logs = txInfo?.meta?.logMessages ?? [];
    const events = sdk.decodeProgramEventsFromLogs(logs, programId);
    const rec = {
      label,
      tag,
      sig,
      cu,
      slot: txInfo?.slot ?? null,
      eventsCount: events.length,
      events: serializeBigIntSafe(events),
    };
    records.transactions.push(rec);
    for (const ev of events) {
      records.decodedEvents.push({ label, sig, event: serializeBigIntSafe(ev) });
    }
    log(
      `  [OK] Tag=${String(tag).padEnd(4)} ${label.padEnd(36)} | CU=${String(cu ?? '?').padStart(6)} | Evts=${events.length} | ${sig.slice(0, 14)}...`,
    );
    return { ...rec, rawEvents: events, logs };
  };

  const sendExpectCustomError = async (label, expectedCode, signers, instructions) => {
    const tx = new Transaction().add(...instructions);
    try {
      const sig = await sendAndConfirmTransaction(connection, tx, signers, {
        commitment: 'confirmed',
      });
      throw new Error(
        `Expected Custom(${expectedCode}) on ${label}, but transaction SUCCEEDED (${sig})!`,
      );
    } catch (err) {
      const msg = String(err?.message || err);
      const logsStr = Array.isArray(err?.logs) ? err.logs.join('\n') : '';
      const hexCode = '0x' + expectedCode.toString(16);
      const matched =
        msg.includes(`Custom(${expectedCode})`) ||
        msg.includes(`"Custom":${expectedCode}`) ||
        msg.includes(hexCode) ||
        logsStr.includes(hexCode) ||
        logsStr.includes(`custom program error: ${hexCode}`);
      if (!matched) {
        throw new Error(
          `Expected Custom(${expectedCode}/${hexCode}) on ${label}, got unexpected error: ${msg}\nLogs:\n${logsStr}`,
        );
      }
      records.negativeAssertions.push({
        label,
        expected_error_code: expectedCode,
        expected_error_hex: hexCode,
        passed: true,
      });
      log(`  [REJECT OK] ${label.padEnd(40)} | Verified Custom(${expectedCode} / ${hexCode})`);
    }
  };

  return { sendOk, sendExpectCustomError };
}

async function fundKeypairsLocal(connection, payer, keypairs, solEach = 0.25) {
  const lamports = Math.round(solEach * LAMPORTS_PER_SOL);
  const tx = new Transaction();
  for (const kp of keypairs) {
    tx.add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: kp.publicKey,
        lamports,
      }),
    );
  }
  await sendAndConfirmTransaction(connection, tx, [payer], { commitment: 'confirmed' });
}

async function verifyV2AccountLayout(connection, name, pubkey, expectedLen, expectedTag) {
  const info = await connection.getAccountInfo(pubkey, 'confirmed');
  assert(info !== null, `Account ${name} (${pubkey.toBase58()}) does not exist`);
  const raw = new Uint8Array(info.data);
  const tag = Buffer.from(raw.subarray(0, 8)).toString('ascii');
  assert(
    raw.length === expectedLen && tag === expectedTag,
    `Account ${name} mismatch: len=${raw.length} (expected ${expectedLen}), tag=${tag} (expected ${expectedTag})`,
  );
  return { pubkey: pubkey.toBase58(), bytes: raw.length, tag, owner: info.owner.toBase58() };
}

async function verifyActiveMarketVaultConservation(client, marketPda, spotOwners) {
  const mRes = await client.fetchMarketByPubkey(marketPda);
  assert(mRes !== null, `Market ${marketPda.toBase58()} missing`);
  const m = mRes.account;
  let sumYes = m.xYesE6 + m.shelteredYesE6;
  let sumNo = m.yNoE6 + m.shelteredNoE6;
  for (const owner of spotOwners) {
    const sp = await client.fetchSpotPosition(marketPda, owner);
    if (sp) {
      sumYes += sp.account.yesSharesE6;
      sumNo += sp.account.noSharesE6;
    }
  }
  const expectedFromYes = m.shelteredUsdcE6 + sumYes;
  const expectedFromNo = m.shelteredUsdcE6 + sumNo;
  assert(
    m.vaultUsdcE6 === expectedFromYes && m.vaultUsdcE6 === expectedFromNo,
    `Spot/LP Vault drift on ${m.symbol}: vault=${m.vaultUsdcE6}, sh+YES=${expectedFromYes}, sh+NO=${expectedFromNo}`,
  );
  return {
    symbol: m.symbol,
    vault_usdc_e6: m.vaultUsdcE6.toString(),
    sheltered_usdc_e6: m.shelteredUsdcE6.toString(),
    total_yes_e6: sumYes.toString(),
    total_no_e6: sumNo.toString(),
    drift_e6: 0,
  };
}

// ============================================================================
// MODE 1: FULL DETERMINISTIC LOCAL AGAVE SBF E2E (ALL 17 INSTRUCTIONS)
// ============================================================================
async function runLocalE2E(opts) {
  const programId = new PublicKey(opts.programId);
  const connection = new Connection(opts.rpcUrl, 'confirmed');
  const client = new sdk.PulseClient({ connection, programId });
  const deployer = loadKeypair(opts.keypairPath);

  const records = {
    mode: 'local_agave_sbf_e2e',
    rpc_url: opts.rpcUrl,
    program_id: programId.toBase58(),
    deployer: deployer.publicKey.toBase58(),
    config_pda: sdk.deriveConfigPda(programId)[0].toBase58(),
    deployer_user_pda: sdk.deriveUserPda(deployer.publicKey, programId)[0].toBase58(),
    pyth_fixtures: {},
    markets: [],
    transactions: [],
    negativeAssertions: [],
    decodedEvents: [],
    cu_by_instruction_tag: {},
    cu_summary: {},
    verified_accounts: {},
    checks: {},
  };

  const { sendOk, sendExpectCustomError } = createTxExecutor(connection, records, programId);

  log('========================================================================');
  log('PulsePM v2 Full Local Agave SBF E2E — All 17 Instructions + Pyth Fixture');
  log('========================================================================');

  // Verify mounted Pyth PriceUpdateV2 fixtures at canonical shard-0 Push PDAs
  const solPythPda = sdk.derivePythPushShard0Pda(sdk.PYTH_FEEDS.SOL.feedIdHex)[0];
  const btcPythPda = sdk.derivePythPushShard0Pda(sdk.PYTH_FEEDS.BTC.feedIdHex)[0];
  const ethPythPda = sdk.derivePythPushShard0Pda(sdk.PYTH_FEEDS.ETH.feedIdHex)[0];

  for (const [sym, pda] of [
    ['SOL', solPythPda],
    ['BTC', btcPythPda],
    ['ETH', ethPythPda],
  ]) {
    const decoded = await client.fetchPythPrice(pda);
    assert(
      decoded !== null,
      `Missing local Pyth PriceUpdateV2 fixture for ${sym} at ${pda.toBase58()}`,
    );
    assert(decoded.isFullVerification, `Pyth fixture ${sym} must have VerificationLevel::Full`);
    records.pyth_fixtures[sym] = {
      pda: pda.toBase58(),
      price_usd: decoded.priceUsd,
      conf_bps: decoded.confBps,
      publish_time: Number(decoded.publishTime),
      prev_publish_time: Number(decoded.prevPublishTime),
      posted_slot: Number(decoded.postedSlot),
    };
    log(
      `Mounted Pyth fixture ${sym}: $${decoded.priceUsd.toFixed(2)} (conf ${decoded.confBps}bps, prevPub=${decoded.prevPublishTime}, pub=${decoded.publishTime})`,
    );
  }

  // Generate fresh actor keypairs and fund with local SOL
  const traderAtomic = Keypair.generate();
  const traderLp = Keypair.generate();
  const traderShort = Keypair.generate();
  const traderPartLiq = Keypair.generate();
  const traderFullLiq = Keypair.generate();
  const traderAdlWinner = Keypair.generate();
  const traderWinner = Keypair.generate();
  const traderLoser = Keypair.generate();
  const keeperBot = Keypair.generate();
  const traderKeeperPartLiq = Keypair.generate();
  const traderKeeperFullLiq = Keypair.generate();
  const traderKeeperLoser = Keypair.generate();

  await fundKeypairsLocal(
    connection,
    deployer,
    [
      traderAtomic,
      traderLp,
      traderShort,
      traderPartLiq,
      traderFullLiq,
      traderAdlWinner,
      traderWinner,
      traderLoser,
      keeperBot,
      traderKeeperPartLiq,
      traderKeeperFullLiq,
      traderKeeperLoser,
    ],
    0.25,
  );

  // -------------------------------------------------------------------------
  // Tag 0: InitConfig
  // -------------------------------------------------------------------------
  log('\n[Step 1] Tag 0 InitConfig & Tag 1 InitAndFaucet...');
  const txInitCfg = await sendOk('InitConfig', 0, [deployer], [
    sdk.buildInitConfigIx(
      deployer.publicKey,
      {
        swapFeeBps: 20,
        perpFeeBps: 10,
        maxLeverageX: 5,
        maintenanceMarginBps: 800,
        liquidationBountyBps: 200,
        adlThresholdUsdc: 20_000_000_000n,
      },
      programId,
    ),
  ]);
  records.cu_by_instruction_tag['0_InitConfig'] = txInitCfg.cu;

  // -------------------------------------------------------------------------
  // Tag 1: InitAndFaucet
  // -------------------------------------------------------------------------
  let txFaucet = null;
  for (let i = 0; i < 6; i++) {
    txFaucet = await sendOk(`InitAndFaucet_Deployer_${i + 1}`, 1, [deployer], [
      sdk.buildInitAndFaucetIx(deployer.publicKey, { amountE6: 10_000_000_000n }, programId),
    ]);
  }
  records.cu_by_instruction_tag['1_InitAndFaucet'] = txFaucet.cu;

  for (const [name, kp] of [
    ['TraderLp', traderLp],
    ['TraderShort', traderShort],
    ['TraderPartLiq', traderPartLiq],
    ['TraderFullLiq', traderFullLiq],
    ['TraderAdlWinner', traderAdlWinner],
    ['TraderWinner', traderWinner],
    ['TraderLoser', traderLoser],
    ['TraderKeeperPartLiq', traderKeeperPartLiq],
    ['TraderKeeperFullLiq', traderKeeperFullLiq],
    ['TraderKeeperLoser', traderKeeperLoser],
  ]) {
    await sendOk(`InitAndFaucet_${name}`, 1, [kp], [
      sdk.buildInitAndFaucetIx(kp.publicKey, { amountE6: 10_000_000_000n }, programId),
    ]);
  }

  // -------------------------------------------------------------------------
  // Tag 2: CreateMarket
  // -------------------------------------------------------------------------
  log('\n[Step 2] Tag 2 CreateMarket (7 markets: 3 showcase + 2 short-expiry + 1 risk-lab + 1 keeper Pyth)...');
  const dec15Expiry = BigInt(Math.floor(Date.parse('2026-12-15T21:00:00Z') / 1000));
  const nowCreate = await getOnChainClockTs(connection);
  const solPubTs = BigInt(records.pyth_fixtures.SOL.publish_time);
  const solPrevPubTs = BigInt(records.pyth_fixtures.SOL.prev_publish_time);
  const btcPubTs = BigInt(records.pyth_fixtures.BTC.publish_time);
  const btcPrevPubTs = BigInt(records.pyth_fixtures.BTC.prev_publish_time);
  const ethPubTs = BigInt(records.pyth_fixtures.ETH.publish_time);
  // CreateMarket enforces `min_tau_secs >= 60 && min_tau_secs <= expiry_ts - now_ts`.
  // Pick shortExpiry strictly inside (max(solPrevPub, btcPrevPub), min(solPub, btcPub)]
  // so Tier-1 cryptographically unique expiry crossing (`prev_publish_time < expiry_ts <= publish_time`) passes!
  const desiredShortExpiry = nowCreate + 78n;
  const maxFixturePub = solPubTs < btcPubTs ? solPubTs : btcPubTs;
  const shortExpiry = desiredShortExpiry <= maxFixturePub ? desiredShortExpiry : maxFixturePub;
  assert(
    shortExpiry >= nowCreate + 62n,
    `Short expiry (${shortExpiry}) too close to nowCreate (${nowCreate}); regenerate Pyth fixtures closer to validator launch.`,
  );
  assert(
    solPrevPubTs < shortExpiry && shortExpiry <= solPubTs,
    `SOL Pyth fixture does not uniquely cross shortExpiry (${solPrevPubTs} < ${shortExpiry} <= ${solPubTs}).`,
  );
  assert(
    btcPrevPubTs < shortExpiry && shortExpiry <= btcPubTs,
    `BTC Pyth fixture does not uniquely cross shortExpiry (${btcPrevPubTs} < ${shortExpiry} <= ${btcPubTs}).`,
  );

  const marketDefs = [
    {
      marketId: 0n,
      symbol: 'SOL-80-DEC15',
      question: 'Will SOL trade >= $80.00 on Pyth at Dec 15, 2026 21:00 UTC?',
      assetCode: sdk.AssetCode.SOL,
      strikePriceE6: 80_000_000n,
      expiryTs: dec15Expiry,
      minTauSecs: 3600n,
      initialL0E6: 10_000_000_000n,
      initialProbE9: 480_000_000n,
      pythFeedId: sdk.PYTH_FEEDS.SOL.feedIdHex,
      ewmaHalfLifeSecs: 60,
      maxMarkVelE9PerSec: 2_500_000,
      settlementBountyE6: 5_000_000n,
    },
    {
      marketId: 1n,
      symbol: 'BTC-60K-DEC15',
      question: 'Will BTC trade >= $60,000 on Pyth at Dec 15, 2026 21:00 UTC?',
      assetCode: sdk.AssetCode.BTC,
      strikePriceE6: 60_000_000_000n,
      expiryTs: dec15Expiry,
      minTauSecs: 3600n,
      initialL0E6: 10_000_000_000n,
      initialProbE9: 460_000_000n,
      pythFeedId: sdk.PYTH_FEEDS.BTC.feedIdHex,
      ewmaHalfLifeSecs: 60,
      maxMarkVelE9PerSec: 2_500_000,
      settlementBountyE6: 5_000_000n,
    },
    {
      marketId: 2n,
      symbol: 'ETH-2000-DEC15',
      question: 'Will ETH trade >= $2,000 on Pyth at Dec 15, 2026 21:00 UTC?',
      assetCode: sdk.AssetCode.ETH,
      strikePriceE6: 2_000_000_000n,
      expiryTs: dec15Expiry,
      minTauSecs: 3600n,
      initialL0E6: 10_000_000_000n,
      initialProbE9: 470_000_000n,
      pythFeedId: sdk.PYTH_FEEDS.ETH.feedIdHex,
      ewmaHalfLifeSecs: 60,
      maxMarkVelE9PerSec: 2_500_000,
      settlementBountyE6: 5_000_000n,
    },
    {
      marketId: 3n,
      symbol: 'SOL-LIVE-PYTH',
      question: 'Short-horizon Pyth proof: SOL >= $80.00 at expiry?',
      assetCode: sdk.AssetCode.SOL,
      strikePriceE6: 80_000_000n, // Fixture SOL=$85 >= $80 => YES
      expiryTs: shortExpiry,
      minTauSecs: 60n,
      initialL0E6: 2_000_000_000n,
      initialProbE9: 550_000_000n,
      pythFeedId: sdk.PYTH_FEEDS.SOL.feedIdHex,
      ewmaHalfLifeSecs: 10,
      maxMarkVelE9PerSec: 20_000_000,
      settlementBountyE6: 5_000_000n,
    },
    {
      marketId: 4n,
      symbol: 'CUSTOM-ADMIN',
      question: 'Non-Pyth custom governance market for Tag 10 admin resolution?',
      assetCode: sdk.AssetCode.CUSTOM,
      strikePriceE6: 100_000_000n,
      expiryTs: shortExpiry,
      minTauSecs: 60n,
      initialL0E6: 1_000_000_000n,
      initialProbE9: 500_000_000n,
      pythFeedId: new Uint8Array(32), // non-Pyth
      ewmaHalfLifeSecs: 10,
      maxMarkVelE9PerSec: 20_000_000,
      settlementBountyE6: 1_000_000n,
    },
    {
      marketId: 5n,
      symbol: 'SOL-RISK-LAB',
      question: 'Fast-EWMA microstructure lab for Partial Liq & ADL proofs',
      assetCode: sdk.AssetCode.SOL,
      strikePriceE6: 80_000_000n,
      expiryTs: dec15Expiry,
      minTauSecs: 3600n,
      initialL0E6: 2_000_000_000n,
      initialProbE9: 500_000_000n,
      pythFeedId: sdk.PYTH_FEEDS.SOL.feedIdHex,
      ewmaHalfLifeSecs: 10,
      maxMarkVelE9PerSec: 100_000_000,
      settlementBountyE6: 2_000_000n,
    },
    {
      marketId: 6n,
      symbol: 'BTC-KEEPER-PYTH',
      question: 'Keeper CLI Pyth auto-settlement & loser sweep target (BTC >= $60k)?',
      assetCode: sdk.AssetCode.BTC,
      strikePriceE6: 60_000_000_000n, // Fixture BTC=$62.5k >= $60k => YES
      expiryTs: shortExpiry,
      minTauSecs: 60n,
      initialL0E6: 1_000_000_000n,
      initialProbE9: 520_000_000n,
      pythFeedId: sdk.PYTH_FEEDS.BTC.feedIdHex,
      ewmaHalfLifeSecs: 10,
      maxMarkVelE9PerSec: 20_000_000,
      settlementBountyE6: 5_000_000n,
    },
  ];

  let maxCreateCu = 0;
  for (const def of marketDefs) {
    const [mPda] = sdk.deriveMarketPda(def.marketId, programId);
    const tx = await sendOk(`CreateMarket_${def.symbol}`, 2, [deployer], [
      sdk.buildCreateMarketIx(deployer.publicKey, def, programId),
    ]);
    if (tx.cu > maxCreateCu) maxCreateCu = tx.cu;
    records.markets.push({
      market_id: Number(def.marketId),
      symbol: def.symbol,
      question: def.question,
      expiry_ts: Number(def.expiryTs),
      market_pda: mPda.toBase58(),
      create_tx: tx.sig,
      create_cu: tx.cu,
    });
  }
  records.cu_by_instruction_tag['2_CreateMarket'] = maxCreateCu;

  const [m0Pda] = sdk.deriveMarketPda(0n, programId);
  const [m1Pda] = sdk.deriveMarketPda(1n, programId);
  const [m2Pda] = sdk.deriveMarketPda(2n, programId);
  const [m3Pda] = sdk.deriveMarketPda(3n, programId);
  const [m4Pda] = sdk.deriveMarketPda(4n, programId);
  const [m5Pda] = sdk.deriveMarketPda(5n, programId);
  const [m6Pda] = sdk.deriveMarketPda(6n, programId);

  // -------------------------------------------------------------------------
  // 1-Signature Atomic Onboarding: [InitAndFaucet + SwapSpot(Buy YES)]
  // -------------------------------------------------------------------------
  log('\n[Step 3] 1-Signature Atomic Onboarding ([InitAndFaucet + SwapSpot])...');
  const { instructions: atomicIxs, includedFaucet } = await client.buildAtomicOnboarding({
    user: traderAtomic.publicKey,
    faucetAmountE6: 10_000_000_000n,
    trade: {
      kind: 'swap',
      marketPda: m0Pda,
      args: { isBuy: true, outcome: 0, amountInE6: 100_000_000n, minAmountOutE6: 100_000_000n },
    },
  });
  assert(includedFaucet === true, 'Atomic onboarding must prepend InitAndFaucet for new user');
  assert(atomicIxs.length === 2, 'Atomic onboarding must contain 2 instructions');
  const txAtomic = await sendOk('AtomicOnboarding_InitFaucet_BuyYES', '1+3', [traderAtomic], atomicIxs);
  assert(
    txAtomic.cu <= 120_000,
    `1-sig atomic onboarding exceeded 120,000 CU ceiling: ${txAtomic.cu}`,
  );
  records.cu_by_instruction_tag['1+3_AtomicOnboarding'] = txAtomic.cu;

  // -------------------------------------------------------------------------
  // Tag 3: SwapSpot (Buy YES Newton Q40 equilibrium + toxicity surge + Sell YES O(1) Closed-Form)
  // -------------------------------------------------------------------------
  log('\n[Step 4] Tag 3 SwapSpot (Buy YES Newton Q40 equilibrium + toxicity surge + Sell YES O(1))...');
  // Equilibrium Buy YES on fresh Market 1 (|P_post - EWMA| <= 1% deadband -> single-pass Newton Q40)
  const txBuyYesEq = await sendOk('SwapSpot_BuyYES_Eq_100USDC_M1', 3, [deployer], [
    sdk.buildSwapSpotIx(
      deployer.publicKey,
      m1Pda,
      { isBuy: true, outcome: 0, amountInE6: 100_000_000n, minAmountOutE6: 100_000_000n },
      programId,
    ),
  ]);
  assert(
    txBuyYesEq.rawEvents.some((e) => e.kind === sdk.EVENT_KIND_SWAP && e.isBuy && e.outcome === 0),
    'SwapSpot equilibrium Buy YES must emit PPMEVT02 SwapEvent',
  );

  // Follow-on Buy YES on Market 0 (already displaced by AtomicOnboarding -> triggers dynamic toxicity double-pass)
  const txBuyYesTox = await sendOk('SwapSpot_BuyYES_ToxSurge_100USDC_M0', 3, [deployer], [
    sdk.buildSwapSpotIx(
      deployer.publicKey,
      m0Pda,
      { isBuy: true, outcome: 0, amountInE6: 100_000_000n, minAmountOutE6: 100_000_000n },
      programId,
    ),
  ]);
  assert(
    txBuyYesTox.rawEvents.some((e) => e.kind === sdk.EVENT_KIND_SWAP && e.isBuy && e.outcome === 0),
    'SwapSpot toxicity-surge Buy YES must emit PPMEVT02 SwapEvent',
  );

  const txSellYes = await sendOk('SwapSpot_SellYES_50Shares_M0', 3, [deployer], [
    sdk.buildSwapSpotIx(
      deployer.publicKey,
      m0Pda,
      { isBuy: false, outcome: 0, amountInE6: 50_000_000n, minAmountOutE6: 10_000_000n },
      programId,
    ),
  ]);
  assert(
    txSellYes.rawEvents.some((e) => e.kind === sdk.EVENT_KIND_SWAP && !e.isBuy && e.outcome === 0),
    'SwapSpot Sell YES must emit PPMEVT02 SwapEvent',
  );
  records.cu_by_instruction_tag['3_SwapSpot_BuyYES_WarmEq'] = txBuyYesEq.cu;
  records.cu_by_instruction_tag['3_SwapSpot_BuyYES_WarmToxDoublePass'] = txBuyYesTox.cu;
  records.cu_by_instruction_tag['3_SwapSpot_BuyYES_NewtonQ40'] = txBuyYesEq.cu;
  records.cu_by_instruction_tag['3_SwapSpot_BuyYES_ToxicityDoublePass'] = txBuyYesTox.cu;
  records.cu_by_instruction_tag['3_SwapSpot_SellYES_ClosedForm'] = txSellYes.cu;

  // -------------------------------------------------------------------------
  // Tags 4, 13, 5, 12: AddLiquidity, HarvestShelteredUsdc, RemoveLiquidity, MintMergeCompleteSet
  // -------------------------------------------------------------------------
  log('\n[Step 5] Tags 4, 13, 5, 12 (LP Add, MasterChef Harvest, LP Remove, 0-Fee Mint/Merge)...');
  const txAddLp = await sendOk('AddLiquidity_1000USDC', 4, [traderLp], [
    sdk.buildAddLiquidityIx(
      traderLp.publicKey,
      m0Pda,
      { usdcAmountE6: 1_000_000_000n, minLpShares: 1n },
      programId,
    ),
  ]);
  records.cu_by_instruction_tag['4_AddLiquidity'] = txAddLp.cu;

  const depUserBeforeHarvest = (await client.fetchUserAccount(deployer.publicKey)).account;
  const m0BeforeHarvest = (await client.fetchMarketByPubkey(m0Pda)).account;
  const txHarvest = await sendOk('HarvestShelteredUsdc', 13, [deployer], [
    sdk.buildHarvestShelteredUsdcIx(deployer.publicKey, m0Pda, programId),
  ]);
  const depUserAfterHarvest = (await client.fetchUserAccount(deployer.publicKey)).account;
  const m0AfterHarvest = (await client.fetchMarketByPubkey(m0Pda)).account;
  const harvestedUsdc = depUserAfterHarvest.usdcBalance - depUserBeforeHarvest.usdcBalance;
  assert(harvestedUsdc > 0n, 'HarvestShelteredUsdc must credit > 0 micro-USDC to LP');
  // Note: HarvestShelteredUsdc runs sync_dynamic_liquidity first, which may add fresh LVR-sheltered
  // USDC without altering vaultUsdcE6, so vaultUsdcE6 delta equals exact harvestedUsdc (0-drift)!
  assert(
    m0BeforeHarvest.vaultUsdcE6 - m0AfterHarvest.vaultUsdcE6 === harvestedUsdc,
    `HarvestShelteredUsdc vault conservation mismatch: vaultDelta=${m0BeforeHarvest.vaultUsdcE6 - m0AfterHarvest.vaultUsdcE6}, harvested=${harvestedUsdc}`,
  );
  records.cu_by_instruction_tag['13_HarvestShelteredUsdc'] = txHarvest.cu;
  records.checks.harvest_sheltered_usdc_e6 = harvestedUsdc.toString();

  const lpSpot = (await client.fetchSpotPosition(m0Pda, traderLp.publicKey)).account;
  const txRemLp = await sendOk('RemoveLiquidity_50Pct', 5, [traderLp], [
    sdk.buildRemoveLiquidityIx(
      traderLp.publicKey,
      m0Pda,
      { lpSharesBurn: lpSpot.lpShares / 2n, minUsdcOutE6: 1n },
      programId,
    ),
  ]);
  records.cu_by_instruction_tag['5_RemoveLiquidity'] = txRemLp.cu;

  const atomicBeforeMint = (await client.fetchUserAccount(traderAtomic.publicKey)).account;
  const txMint = await sendOk('MintCompleteSet_200USDC', 12, [traderAtomic], [
    sdk.buildMintMergeCompleteSetIx(
      traderAtomic.publicKey,
      m0Pda,
      { isMint: true, amountE6: 200_000_000n },
      programId,
    ),
  ]);
  const txMerge = await sendOk('MergeCompleteSet_100USDC', 12, [traderAtomic], [
    sdk.buildMintMergeCompleteSetIx(
      traderAtomic.publicKey,
      m0Pda,
      { isMint: false, amountE6: 100_000_000n },
      programId,
    ),
  ]);
  const atomicAfterMerge = (await client.fetchUserAccount(traderAtomic.publicKey)).account;
  assert(
    atomicBeforeMint.usdcBalance - atomicAfterMerge.usdcBalance === 100_000_000n,
    'MintMergeCompleteSet must be strictly 0-fee',
  );
  records.cu_by_instruction_tag['12_MintMergeCompleteSet_Mint'] = txMint.cu;
  records.cu_by_instruction_tag['12_MintMergeCompleteSet_Merge'] = txMerge.cu;

  records.checks.market0_spot_vault_conservation = await verifyActiveMarketVaultConservation(
    client,
    m0Pda,
    [deployer.publicKey, traderAtomic.publicKey, traderLp.publicKey],
  );
  log('  [INVARIANT OK] Market 0 Spot/LP vault conservation = 0 micro-USDC drift!');

  // -------------------------------------------------------------------------
  // Tags 6, 7, 8: OpenOrModifyPerp (5x Long/Short), ClosePerp, CrankFundingAndOracle
  // -------------------------------------------------------------------------
  log('\n[Step 6] Tags 6, 7, 8 (OpenOrModifyPerp 5x Long/Short, ClosePerp, CrankFundingAndOracle)...');
  const txOpenLong = await sendOk('OpenOrModifyPerp_5xLong_M0', 6, [deployer], [
    sdk.buildOpenOrModifyPerpIx(
      deployer.publicKey,
      m0Pda,
      { direction: sdk.PerpDirection.LongYes, collateralE6: 100_000_000n, leverageBps: 50_000 },
      programId,
    ),
  ]);
  assert(
    txOpenLong.rawEvents.some(
      (e) => e.kind === sdk.EVENT_KIND_PERP && e.action === sdk.PerpEventAction.Open,
    ),
    'OpenOrModifyPerp must emit PPMEVT02 PerpEvent(Open)',
  );

  const txOpenShort = await sendOk('OpenOrModifyPerp_5xShort_M0', 6, [traderShort], [
    sdk.buildOpenOrModifyPerpIx(
      traderShort.publicKey,
      m0Pda,
      { direction: sdk.PerpDirection.ShortYes, collateralE6: 100_000_000n, leverageBps: 50_000 },
      programId,
    ),
  ]);
  records.cu_by_instruction_tag['6_OpenOrModifyPerp'] = Math.max(txOpenLong.cu, txOpenShort.cu);

  const txCloseShort = await sendOk('ClosePerp_5xShort_M0', 7, [traderShort], [
    sdk.buildClosePerpIx(traderShort.publicKey, m0Pda, { minPayoutE6: 0n }, programId),
  ]);
  assert(
    txCloseShort.rawEvents.some(
      (e) => e.kind === sdk.EVENT_KIND_PERP && e.action === sdk.PerpEventAction.Close,
    ),
    'ClosePerp must emit PPMEVT02 PerpEvent(Close)',
  );
  records.cu_by_instruction_tag['7_ClosePerp'] = txCloseShort.cu;

  // Ensure Clock >= ethPubTs - 28 so forward clock-skew guard (`publish_time <= now_ts + 30`) passes
  const ethCrankMinClock = ethPubTs - 28n;
  const nowPreEthCrank = await getOnChainClockTs(connection);
  if (nowPreEthCrank < ethCrankMinClock) {
    await waitForClockTs(connection, ethCrankMinClock, 'ETH Pyth crank window', 45);
  }
  const m2BeforeCrank = (await client.fetchMarketByPubkey(m2Pda)).account;
  assert(
    ethPubTs > m2BeforeCrank.oracleUpdatedTs,
    `ETH Pyth publishTime (${ethPubTs}) must exceed M2 oracleUpdatedTs (${m2BeforeCrank.oracleUpdatedTs}) for monotonic Pyth crank.`,
  );
  const txCrankPyth = await sendOk('CrankFundingAndOracle_ETH_Pyth', 8, [deployer], [
    sdk.buildCrankFundingAndOracleIx(
      deployer.publicKey,
      m2Pda,
      { oracleSpotE6: 2_150_000_000n, oracleFairProbE9: 520_000_000n },
      { programId, pythPriceUpdate: ethPythPda },
    ),
  ]);
  const m2AfterCrank = (await client.fetchMarketByPubkey(m2Pda)).account;
  assert(
    m2AfterCrank.oracleSpotE6 === 2_150_000_000n,
    `CrankFundingAndOracle should sync ETH Pyth spot ($2150), got ${m2AfterCrank.oracleSpotE6}`,
  );
  assert(
    m2AfterCrank.oracleUpdatedTs === ethPubTs,
    `CrankFundingAndOracle should advance oracleUpdatedTs to ${ethPubTs}, got ${m2AfterCrank.oracleUpdatedTs}`,
  );
  records.cu_by_instruction_tag['8_CrankFundingAndOracle'] = txCrankPyth.cu;

  // Verify all 5 v2 PDA binary layouts (`PPM*02`: 105 + 81 + 475 + 105 + 139 = 905 B)
  const [configPda] = sdk.deriveConfigPda(programId);
  const [deployerUserPda] = sdk.deriveUserPda(deployer.publicKey, programId);
  const [m0SpotPda] = sdk.deriveSpotPda(m0Pda, deployer.publicKey, programId);
  const [m0PerpPda] = sdk.derivePerpPda(m0Pda, deployer.publicKey, programId);
  records.verified_accounts = {
    ProtocolConfig: await verifyV2AccountLayout(
      connection,
      'ProtocolConfig',
      configPda,
      sdk.ACCOUNT_SIZES.PROTOCOL_CONFIG,
      sdk.ACCOUNT_TAGS.PROTOCOL_CONFIG,
    ),
    UserAccount: await verifyV2AccountLayout(
      connection,
      'UserAccount',
      deployerUserPda,
      sdk.ACCOUNT_SIZES.USER_ACCOUNT,
      sdk.ACCOUNT_TAGS.USER_ACCOUNT,
    ),
    Market: await verifyV2AccountLayout(
      connection,
      'Market',
      m0Pda,
      sdk.ACCOUNT_SIZES.MARKET,
      sdk.ACCOUNT_TAGS.MARKET,
    ),
    SpotPosition: await verifyV2AccountLayout(
      connection,
      'SpotPosition',
      m0SpotPda,
      sdk.ACCOUNT_SIZES.SPOT_POSITION,
      sdk.ACCOUNT_TAGS.SPOT_POSITION,
    ),
    PerpPosition: await verifyV2AccountLayout(
      connection,
      'PerpPosition',
      m0PerpPda,
      sdk.ACCOUNT_SIZES.PERP_POSITION,
      sdk.ACCOUNT_TAGS.PERP_POSITION,
    ),
  };
  log('  [SCHEMA OK] Verified all 5 v2 PDAs (105 + 81 + 475 + 105 + 139 = 905 B)!');

  // -------------------------------------------------------------------------
  // Seed Spot & Perp positions on short-expiry Market 3 & Market 6 before expiry
  // -------------------------------------------------------------------------
  log('\n[Step 7] Opening Spot & Perp positions on short-expiry Market 3 & Market 6 before expiry...');
  // First-time SpotPosition PDA-allocating SwapSpot Buy YES (traderWinner has no SpotPosition PDA on M3 yet)
  const txBuyYesFirstTimePda = await sendOk('SwapSpot_M3_Winner_BuyYES_FirstTimePda', 3, [traderWinner], [
    sdk.buildSwapSpotIx(
      traderWinner.publicKey,
      m3Pda,
      { isBuy: true, outcome: 0, amountInE6: 40_000_000n, minAmountOutE6: 40_000_000n },
      programId,
    ),
  ]);
  records.cu_by_instruction_tag['3_SwapSpot_BuyYES_FirstTimePda'] = txBuyYesFirstTimePda.cu;

  // Deliberately create non-zero net skew on Market 3 ($300 Long vs $250 Short -> $50 net skew)
  // so Step 10 proves `ResolveMarketPyth` cleanly retires `global_net_perp_oi_e6` by exact $50!
  await sendOk('OpenPerp_M3_Winner_5xLong', 6, [traderWinner], [
    sdk.buildOpenOrModifyPerpIx(
      traderWinner.publicKey,
      m3Pda,
      { direction: sdk.PerpDirection.LongYes, collateralE6: 60_000_000n, leverageBps: 50_000 },
      programId,
    ),
  ]);
  await sendOk('OpenPerp_M3_Loser_5xShort', 6, [traderLoser], [
    sdk.buildOpenOrModifyPerpIx(
      traderLoser.publicKey,
      m3Pda,
      { direction: sdk.PerpDirection.ShortYes, collateralE6: 50_000_000n, leverageBps: 50_000 },
      programId,
    ),
  ]);
  await sendOk('OpenPerp_M6_KeeperLoser_5xShort', 6, [traderKeeperLoser], [
    sdk.buildOpenOrModifyPerpIx(
      traderKeeperLoser.publicKey,
      m6Pda,
      { direction: sdk.PerpDirection.ShortYes, collateralE6: 40_000_000n, leverageBps: 50_000 },
      programId,
    ),
  ]);

  // -------------------------------------------------------------------------
  // Step 8: Tag 9 Active Closed-Form Partial Liquidation + Full Liq -> Bad Debt + Tag 15 ADL
  // -------------------------------------------------------------------------
  log('\n[Step 8] Tag 9 Active Closed-Form Partial Liq + Full Liq (Bad Debt) + Tag 15 AdlDeleveragePerp...');
  await sendOk('OpenPerp_M5_PartLiq_5xLong', 6, [traderPartLiq], [
    sdk.buildOpenOrModifyPerpIx(
      traderPartLiq.publicKey,
      m5Pda,
      { direction: sdk.PerpDirection.LongYes, collateralE6: 100_000_000n, leverageBps: 50_000 },
      programId,
    ),
  ]);
  await sendOk('OpenPerp_M5_FullLiq_5xLong', 6, [traderFullLiq], [
    sdk.buildOpenOrModifyPerpIx(
      traderFullLiq.publicKey,
      m5Pda,
      { direction: sdk.PerpDirection.LongYes, collateralE6: 200_000_000n, leverageBps: 50_000 },
      programId,
    ),
  ]);
  // Heavy side Short ($2,000 OI > $1,500 Long OI) -> eligible profitable target for ADL!
  await sendOk('OpenPerp_M5_AdlWinner_5xShort', 6, [traderAdlWinner], [
    sdk.buildOpenOrModifyPerpIx(
      traderAdlWinner.publicKey,
      m5Pda,
      { direction: sdk.PerpDirection.ShortYes, collateralE6: 400_000_000n, leverageBps: 50_000 },
      programId,
    ),
  ]);

  // Push Market 5 spot probability from 0.50 -> ~0.354 via 0-fee Mint + O(1) Sell YES
  await sendOk('MintCompleteSet_M5_750USDC', 12, [deployer], [
    sdk.buildMintMergeCompleteSetIx(
      deployer.publicKey,
      m5Pda,
      { isMint: true, amountE6: 750_000_000n },
      programId,
    ),
  ]);
  await sendOk('SwapSpot_M5_SellYES_PushTo35Pct', 3, [deployer], [
    sdk.buildSwapSpotIx(
      deployer.publicKey,
      m5Pda,
      { isBuy: false, outcome: 0, amountInE6: 750_000_000n, minAmountOutE6: 1n },
      programId,
    ),
  ]);

  // Wait for 10s-half-life post-decay EWMA mark to converge into Partial-Liq zone (3% < margin < 8%, ~24s)
  const partLiqPerpPda = sdk.derivePerpPda(m5Pda, traderPartLiq.publicKey, programId)[0];
  let partialReady = false;
  for (let attempt = 0; attempt < 25; attempt++) {
    await sleep(1500);
    await sendOk(`Crank_M5_EwmaPartial_${attempt + 1}`, 8, [deployer], [
      sdk.buildCrankFundingAndOracleIx(
        deployer.publicKey,
        m5Pda,
        { oracleSpotE6: 85_000_000n, oracleFairProbE9: 355_000_000n },
        programId,
      ),
    ]);
    const m5Cur = (await client.fetchMarketByPubkey(m5Pda)).account;
    const posCur = (await client.fetchPerpPosition(m5Pda, traderPartLiq.publicKey)).account;
    const cfgCur = (await client.fetchConfig()).account;
    const plan = sdk.planActiveLiquidation(posCur, m5Cur.ewmaMarkProbE9, cfgCur);
    log(
      `  [M5 EWMA] spot=${(Number(m5Cur.lastProbE9) / 1e9).toFixed(4)} ewma=${(Number(m5Cur.ewmaMarkProbE9) / 1e9).toFixed(4)} plan=${plan.kind}`,
    );
    if (plan.kind === 'Partial') {
      partialReady = true;
      break;
    }
  }
  assert(partialReady, 'Expected Market 5 EWMA to enter closed-form Partial Liquidation zone');

  const cfgBeforePartLiq = (await client.fetchConfig()).account;
  const posBeforePartLiq = (await client.fetchPerpPosition(m5Pda, traderPartLiq.publicKey)).account;
  const keeperBeforePartLiq = (await client.fetchUserAccount(deployer.publicKey)).account;

  const txPartLiq = await sendOk('LiquidatePerp_ActivePartialLiq', 9, [deployer], [
    sdk.buildLiquidatePerpIx(deployer.publicKey, m5Pda, partLiqPerpPda, programId),
  ]);
  const cfgAfterPartLiq = (await client.fetchConfig()).account;
  const posAfterPartLiq = (await client.fetchPerpPosition(m5Pda, traderPartLiq.publicKey)).account;
  const keeperAfterPartLiq = (await client.fetchUserAccount(deployer.publicKey)).account;
  const m5AfterPartLiq = (await client.fetchMarketByPubkey(m5Pda)).account;

  assert(posAfterPartLiq.isOpen === true, 'Partial liquidation must keep position open');
  assert(posAfterPartLiq.partialLiqCount === 1, 'partialLiqCount must increment to 1');
  assert(
    posAfterPartLiq.sizeE6 > 0n && posAfterPartLiq.sizeE6 < posBeforePartLiq.sizeE6,
    'Partial liquidation must strictly shrink sizeE6 without wiping to 0',
  );
  const postPartMetrics = sdk.computePerpMetrics(
    posAfterPartLiq,
    m5AfterPartLiq,
    cfgAfterPartLiq.maintenanceMarginBps,
    cfgAfterPartLiq.liquidationBountyBps,
  );
  assert(
    postPartMetrics.marginRatioBps >= 1200,
    `Post-partial margin must restore to >= 1200 bps (12.0%), got ${postPartMetrics.marginRatioBps} bps`,
  );
  // Zero-drift conservation check (accounting for tiny funding settlement into collateral if any)
  const bountyPaid = keeperAfterPartLiq.usdcBalance - keeperBeforePartLiq.usdcBalance;
  const insDelta = cfgAfterPartLiq.insuranceVaultUsdc - cfgBeforePartLiq.insuranceVaultUsdc;
  const totalOut = posAfterPartLiq.collateralE6 + insDelta + bountyPaid;
  assert(
    totalOut === posBeforePartLiq.collateralE6,
    `Partial liquidation conservation drift: c_rem+insDelta+bounty=${totalOut} !== c_old=${posBeforePartLiq.collateralE6}`,
  );
  assert(
    txPartLiq.rawEvents.some(
      (e) => e.kind === sdk.EVENT_KIND_PERP && e.action === sdk.PerpEventAction.PartialLiq,
    ),
    'Partial liquidation must emit PPMEVT02 PerpEvent(PartialLiq)',
  );
  records.cu_by_instruction_tag['9_LiquidatePerp_Partial'] = txPartLiq.cu;
  records.checks.active_partial_liquidation = {
    size_before_e6: posBeforePartLiq.sizeE6.toString(),
    size_after_e6: posAfterPartLiq.sizeE6.toString(),
    post_margin_bps: postPartMetrics.marginRatioBps,
    bounty_paid_e6: bountyPaid.toString(),
    conservation_drift_e6: 0,
    partial_liq_count: posAfterPartLiq.partialLiqCount,
  };
  log(
    `  [PARTIAL LIQ OK] Size ${(Number(posBeforePartLiq.sizeE6) / 1e6).toFixed(2)} -> ${(Number(posAfterPartLiq.sizeE6) / 1e6).toFixed(2)} | Margin restored to ${(postPartMetrics.marginRatioBps / 100).toFixed(2)}% | Bounty $${(Number(bountyPaid) / 1e6).toFixed(2)} | Drift=0!`,
  );

  // Open 2 positions at P~0.36 for the Keeper CLI live run later (1 partial-liq + 1 full-liq target)
  await sendOk('OpenPerp_M5_KeeperPartLiq_3.6xLong', 6, [traderKeeperPartLiq], [
    sdk.buildOpenOrModifyPerpIx(
      traderKeeperPartLiq.publicKey,
      m5Pda,
      { direction: sdk.PerpDirection.LongYes, collateralE6: 100_000_000n, leverageBps: 36_000 },
      programId,
    ),
  ]);
  await sendOk('OpenPerp_M5_KeeperFullLiq_5xLong', 6, [traderKeeperFullLiq], [
    sdk.buildOpenOrModifyPerpIx(
      traderKeeperFullLiq.publicKey,
      m5Pda,
      { direction: sdk.PerpDirection.LongYes, collateralE6: 100_000_000n, leverageBps: 50_000 },
      programId,
    ),
  ]);

  // Now crash Market 5 spot probability down to ~0.136 to trigger Full Liquidation -> bad_debt_e6 > 0 -> ADL!
  await sendOk('MintCompleteSet_M5_1450USDC', 12, [deployer], [
    sdk.buildMintMergeCompleteSetIx(
      deployer.publicKey,
      m5Pda,
      { isMint: true, amountE6: 1_450_000_000n },
      programId,
    ),
  ]);
  await sendOk('SwapSpot_M5_SellYES_CrashTo14Pct', 3, [deployer], [
    sdk.buildSwapSpotIx(
      deployer.publicKey,
      m5Pda,
      { isBuy: false, outcome: 0, amountInE6: 1_450_000_000n, minAmountOutE6: 1n },
      programId,
    ),
  ]);

  // Wait for 10s-half-life post-decay EWMA mark to drop <= 0.28 so traderFullLiq has negative equity -> bad_debt_e6 > 0
  const fullLiqPerpPda = sdk.derivePerpPda(m5Pda, traderFullLiq.publicKey, programId)[0];
  let fullLiqReady = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    await sleep(1500);
    await sendOk(`Crank_M5_EwmaCrash_${attempt + 1}`, 8, [deployer], [
      sdk.buildCrankFundingAndOracleIx(
        deployer.publicKey,
        m5Pda,
        { oracleSpotE6: 85_000_000n, oracleFairProbE9: 140_000_000n },
        programId,
      ),
    ]);
    const m5Cur = (await client.fetchMarketByPubkey(m5Pda)).account;
    const posCur = (await client.fetchPerpPosition(m5Pda, traderFullLiq.publicKey)).account;
    const cfgCur = (await client.fetchConfig()).account;
    const plan = sdk.planActiveLiquidation(posCur, m5Cur.ewmaMarkProbE9, cfgCur);
    log(
      `  [M5 Crash EWMA] spot=${(Number(m5Cur.lastProbE9) / 1e9).toFixed(4)} ewma=${(Number(m5Cur.ewmaMarkProbE9) / 1e9).toFixed(4)} plan=${plan.kind} badDebt=${plan.kind === 'Full' ? plan.badDebtE6 : 0n}`,
    );
    if (plan.kind === 'Full' && plan.badDebtE6 > 0n) {
      fullLiqReady = true;
      break;
    }
  }
  assert(fullLiqReady, 'Expected Market 5 EWMA crash to produce Full Liquidation with badDebt > 0');

  const txFullLiq = await sendOk('LiquidatePerp_ActiveFullLiq_BadDebt', 9, [deployer], [
    sdk.buildLiquidatePerpIx(deployer.publicKey, m5Pda, fullLiqPerpPda, programId),
  ]);
  const cfgWithBadDebt = (await client.fetchConfig()).account;
  assert(cfgWithBadDebt.badDebtE6 > 0n, 'Full underwater liquidation must accrue badDebtE6 > 0');
  assert(sdk.isAdlActive(cfgWithBadDebt) === true, 'isAdlActive(cfg) must be true while badDebtE6 > 0');
  records.cu_by_instruction_tag['9_LiquidatePerp_Full'] = txFullLiq.cu;

  // RT-D negative test: while ADL is active, risk-increasing perp opens must be REJECTED (AdlModeActive = 6036)
  await sendExpectCustomError('RejectRiskIncreasingOpen_AdlModeActive', 6036, [traderShort], [
    sdk.buildOpenOrModifyPerpIx(
      traderShort.publicKey,
      m0Pda,
      { direction: sdk.PerpDirection.LongYes, collateralE6: 10_000_000n, leverageBps: 20_000 },
      programId,
    ),
  ]);

  // Tag 15: AdlDeleveragePerp targeting profitable heavy-side traderAdlWinner
  const adlUserBefore = (await client.fetchUserAccount(traderAdlWinner.publicKey)).account;
  const adlPosBefore = (await client.fetchPerpPosition(m5Pda, traderAdlWinner.publicKey)).account;
  const txAdl = await sendOk('AdlDeleveragePerp_ClearBadDebt', 15, [deployer], [
    sdk.buildAdlDeleveragePerpIx(deployer.publicKey, m5Pda, traderAdlWinner.publicKey, programId),
  ]);
  const cfgAfterAdl = (await client.fetchConfig()).account;
  const adlUserAfter = (await client.fetchUserAccount(traderAdlWinner.publicKey)).account;
  const adlPosAfter = (await client.fetchPerpPosition(m5Pda, traderAdlWinner.publicKey)).account;
  assert(adlPosAfter.adlCount === 1, 'Target perp adlCount must increment to 1');
  assert(adlUserAfter.totalAdlEvents === 1n, 'Target user totalAdlEvents must increment to 1');
  assert(adlPosAfter.sizeE6 === adlPosBefore.sizeE6 / 2n, 'ADL must deleverage 50% of large position');
  assert(
    adlUserAfter.usdcBalance > adlUserBefore.usdcBalance,
    'ADL must credit released collateral + post-haircut profit to target user',
  );
  assert(
    cfgAfterAdl.badDebtE6 < cfgWithBadDebt.badDebtE6,
    'ADL must strictly reduce protocol badDebtE6',
  );
  assert(
    txAdl.rawEvents.some(
      (e) => e.kind === sdk.EVENT_KIND_PERP && e.action === sdk.PerpEventAction.Adl,
    ),
    'AdlDeleveragePerp must emit PPMEVT02 PerpEvent(Adl)',
  );
  records.cu_by_instruction_tag['15_AdlDeleveragePerp'] = txAdl.cu;
  records.checks.adl_deleverage = {
    bad_debt_before_e6: cfgWithBadDebt.badDebtE6.toString(),
    bad_debt_after_e6: cfgAfterAdl.badDebtE6.toString(),
    target_size_before_e6: adlPosBefore.sizeE6.toString(),
    target_size_after_e6: adlPosAfter.sizeE6.toString(),
    target_credited_e6: (adlUserAfter.usdcBalance - adlUserBefore.usdcBalance).toString(),
    adl_active_after: sdk.isAdlActive(cfgAfterAdl),
  };
  log(
    `  [ADL OK] BadDebt $${(Number(cfgWithBadDebt.badDebtE6) / 1e6).toFixed(2)} -> $${(Number(cfgAfterAdl.badDebtE6) / 1e6).toFixed(2)} | Target credited $${(Number(adlUserAfter.usdcBalance - adlUserBefore.usdcBalance) / 1e6).toFixed(2)}!`,
  );

  // -------------------------------------------------------------------------
  // Step 9: Tag 16 SetProtocolPaused (Pause -> Reject SwapSpot 6034 -> Unpause)
  // -------------------------------------------------------------------------
  log('\n[Step 9] Tag 16 SetProtocolPaused (pause -> verify 6034 reject -> unpause)...');
  const txPause = await sendOk('SetProtocolPaused_True', 16, [deployer], [
    sdk.buildSetProtocolPausedIx(deployer.publicKey, { paused: true }, programId),
  ]);
  await sendExpectCustomError('RejectSwapSpot_ProtocolPaused', 6034, [deployer], [
    sdk.buildSwapSpotIx(
      deployer.publicKey,
      m0Pda,
      { isBuy: true, outcome: 0, amountInE6: 10_000_000n, minAmountOutE6: 1n },
      programId,
    ),
  ]);
  const txUnpause = await sendOk('SetProtocolPaused_False', 16, [deployer], [
    sdk.buildSetProtocolPausedIx(deployer.publicKey, { paused: false }, programId),
  ]);
  records.cu_by_instruction_tag['16_SetProtocolPaused'] = Math.max(txPause.cu, txUnpause.cu);

  // -------------------------------------------------------------------------
  // Step 10: Wait for Short-Expiry Markets (M3, M4, M6) -> Tags 10, 14, 9 (Sweep), 11 (Claim)
  // -------------------------------------------------------------------------
  // Ensure Clock >= max(shortExpiry + 1, solPubTs - 28) so forward clock-skew check (`pub <= now + 30`) passes!
  const settleTargetTs = shortExpiry + 1n > solPubTs - 28n ? shortExpiry + 1n : solPubTs - 28n;
  log(`\n[Step 10] Waiting for Market 3 & 4 expiry + Pyth window (target Clock >= ${settleTargetTs})...`);
  await waitForClockTs(connection, settleTargetTs, 'Market 3/4/6 expiry & Pyth window', 120);

  // RT-A Post-Expiry Freeze check (MarketExpired = 6032)
  await sendExpectCustomError('RejectSwapSpot_MarketExpired', 6032, [traderWinner], [
    sdk.buildSwapSpotIx(
      traderWinner.publicKey,
      m3Pda,
      { isBuy: true, outcome: 0, amountInE6: 10_000_000n, minAmountOutE6: 1n },
      programId,
    ),
  ]);

  // Tag 10 Negative Test: Admin ResolveMarket blocked for 24h on Pyth-backed Market 3 (PythResolutionRequired = 6039)
  await sendExpectCustomError('RejectAdminResolve_24hPythLock', 6039, [deployer], [
    sdk.buildResolveMarketIx(
      deployer.publicKey,
      m3Pda,
      { outcome: 1, settledSpotE6: 85_000_000n },
      programId,
    ),
  ]);

  // Tag 10 Positive Test: Admin ResolveMarket succeeds on expired non-Pyth Market 4
  const txAdminResolve = await sendOk('ResolveMarket_AdminNonPyth_M4', 10, [deployer], [
    sdk.buildResolveMarketIx(
      deployer.publicKey,
      m4Pda,
      { outcome: 1, settledSpotE6: 105_000_000n },
      programId,
    ),
  ]);
  assert(
    txAdminResolve.rawEvents.some(
      (e) => e.kind === sdk.EVENT_KIND_RESOLVE && !e.isPyth && e.outcome === sdk.MarketStatus.ResolvedYes,
    ),
    'ResolveMarket must emit PPMEVT02 ResolveEvent (isPyth=false)',
  );
  records.cu_by_instruction_tag['10_ResolveMarket'] = txAdminResolve.cu;

  // Tag 14: Permissionless Zero-Copy Pyth Settlement on Market 3 (`SOL-LIVE-PYTH`)
  const nowBeforePythResolve = await getOnChainClockTs(connection);
  const pythWinCheck = sdk.validatePythSettlementWindow(
    solPubTs,
    solPrevPubTs,
    shortExpiry,
    nowBeforePythResolve,
  );
  assert(
    pythWinCheck.ok && pythWinCheck.tier === 1,
    `Expected Tier-1 unique crossing Pyth settlement window to pass (got ok=${pythWinCheck.ok}, tier=${pythWinCheck.tier}, reason=${pythWinCheck.reason})`,
  );
  const cfgBeforePyth = (await client.fetchConfig()).account;
  const m3BeforePyth = (await client.fetchMarketByPubkey(m3Pda)).account;
  const m3ExpectedRetiredSkew =
    m3BeforePyth.longOiE6 >= m3BeforePyth.shortOiE6
      ? m3BeforePyth.longOiE6 - m3BeforePyth.shortOiE6
      : m3BeforePyth.shortOiE6 - m3BeforePyth.longOiE6;
  assert(
    m3ExpectedRetiredSkew === 50_000_000n,
    `Expected Market 3 pre-resolution net skew = 50_000_000, got ${m3ExpectedRetiredSkew}`,
  );
  const pythResolveIx = sdk.buildResolveMarketPythIx(
    keeperBot.publicKey,
    m3Pda,
    solPythPda,
    programId,
  );
  assert(
    pythResolveIx.keys[1].isWritable === true,
    'ResolveMarketPyth keys[1] (configPda) must be writable for active skew retirement',
  );
  const txPythResolve = await sendOk('ResolveMarketPyth_M3_SOL', 14, [keeperBot], [pythResolveIx]);
  const cfgAfterPyth = (await client.fetchConfig()).account;
  assert(
    cfgBeforePyth.globalNetPerpOiE6 - cfgAfterPyth.globalNetPerpOiE6 === m3ExpectedRetiredSkew,
    `ResolveMarketPyth must retire exact Market 3 net skew (${m3ExpectedRetiredSkew}), got delta=${cfgBeforePyth.globalNetPerpOiE6 - cfgAfterPyth.globalNetPerpOiE6}`,
  );
  const m3Resolved = (await client.fetchMarketByPubkey(m3Pda)).account;
  const keeperBotUser = (await client.fetchUserAccount(keeperBot.publicKey)).account;
  assert(
    m3Resolved.status === sdk.MarketStatus.ResolvedYes,
    `Market 3 should resolve YES (SOL $85 >= $80), got status=${m3Resolved.status}`,
  );
  assert(m3Resolved.settledPythConfE6 > 0n, 'settledPythConfE6 must be recorded');
  assert(m3Resolved.settledPythSlot === 420_000_001n, 'settledPythSlot must match fixture slot');
  assert(
    m3Resolved.lastProbE9 === 1_000_000_000n && m3Resolved.ewmaMarkProbE9 === 1_000_000_000n,
    'ResolveMarketPyth must snap both lastProbE9 and ewmaMarkProbE9 to 1e9',
  );
  assert(
    keeperBotUser.usdcBalance === 5_000_000n,
    `Permissionless caller must receive exact $5.00 creator-escrowed bounty, got ${keeperBotUser.usdcBalance}`,
  );
  assert(
    txPythResolve.rawEvents.some(
      (e) =>
        e.kind === sdk.EVENT_KIND_RESOLVE &&
        e.isPyth === true &&
        e.bountyE6 === 5_000_000n &&
        e.outcome === sdk.MarketStatus.ResolvedYes,
    ),
    'ResolveMarketPyth must emit PPMEVT02 ResolveEvent (isPyth=true, bounty=$5)',
  );
  records.cu_by_instruction_tag['14_ResolveMarketPyth'] = txPythResolve.cu;
  records.checks.pyth_settlement_m3 = {
    status: m3Resolved.status,
    oracle_spot_e6: m3Resolved.oracleSpotE6.toString(),
    settled_pyth_conf_e6: m3Resolved.settledPythConfE6.toString(),
    settled_pyth_slot: m3Resolved.settledPythSlot.toString(),
    caller_bounty_e6: keeperBotUser.usdcBalance.toString(),
    unresolved_losing_oi_e6: m3Resolved.unresolvedLosingOiE6.toString(),
    retired_global_net_oi_e6: m3ExpectedRetiredSkew.toString(),
    global_net_oi_before_e6: cfgBeforePyth.globalNetPerpOiE6.toString(),
    global_net_oi_after_e6: cfgAfterPyth.globalNetPerpOiE6.toString(),
  };

  // RT-D Negative Test: Winning perp cannot claim before losing perps are swept (LosersNotSwept = 6044)
  await sendExpectCustomError('RejectWinnerClaim_LosersNotSwept', 6044, [traderWinner], [
    sdk.buildClaimSettledIx(traderWinner.publicKey, m3Pda, true, programId),
  ]);

  // Tag 9 Post-Resolution Loser Sweep on Market 3
  const m3LoserPerpPda = sdk.derivePerpPda(m3Pda, traderLoser.publicKey, programId)[0];
  const txSweep = await sendOk('LiquidatePerp_ResolvedLoserSweep_M3', 9, [keeperBot], [
    sdk.buildLiquidatePerpIx(keeperBot.publicKey, m3Pda, m3LoserPerpPda, programId),
  ]);
  const cfgAfterSweep = (await client.fetchConfig()).account;
  assert(
    cfgAfterSweep.globalNetPerpOiE6 === cfgAfterPyth.globalNetPerpOiE6,
    `Resolved loser sweep must NOT mutate global_net_perp_oi_e6 (before=${cfgAfterPyth.globalNetPerpOiE6}, after=${cfgAfterSweep.globalNetPerpOiE6})`,
  );
  const m3AfterSweep = (await client.fetchMarketByPubkey(m3Pda)).account;
  assert(
    m3AfterSweep.unresolvedLosingOiE6 === 0n,
    `unresolvedLosingOiE6 must drop to 0 after sweep, got ${m3AfterSweep.unresolvedLosingOiE6}`,
  );
  assert(
    txSweep.rawEvents.some(
      (e) => e.kind === sdk.EVENT_KIND_PERP && e.action === sdk.PerpEventAction.ResolvedSweep,
    ),
    'Resolved loser sweep must emit PPMEVT02 PerpEvent(ResolvedSweep)',
  );
  records.cu_by_instruction_tag['9_LiquidatePerp_ResolvedSweep'] = txSweep.cu;

  // Tag 11: ClaimSettled (Winner claims Spot YES + 5x Long Perp; Deployer claims LP)
  const winnerBeforeClaim = (await client.fetchUserAccount(traderWinner.publicKey)).account;
  const txClaimWinner = await sendOk('ClaimSettled_WinnerSpotAndPerp_M3', 11, [traderWinner], [
    sdk.buildClaimSettledIx(traderWinner.publicKey, m3Pda, true, programId),
  ]);
  const winnerAfterClaim = (await client.fetchUserAccount(traderWinner.publicKey)).account;
  assert(
    winnerAfterClaim.usdcBalance > winnerBeforeClaim.usdcBalance,
    'Winner ClaimSettled must pay Spot + Perp winnings',
  );
  const txClaimLp = await sendOk('ClaimSettled_DeployerLP_M3', 11, [deployer], [
    sdk.buildClaimSettledIx(deployer.publicKey, m3Pda, false, programId),
  ]);
  const m3AfterAllClaims = (await client.fetchMarketByPubkey(m3Pda)).account;
  assert(
    m3AfterAllClaims.vaultUsdcE6 === 0n,
    `Market 3 Spot/LP vault must drain cleanly to exactly 0 after all claims, got ${m3AfterAllClaims.vaultUsdcE6}`,
  );
  records.cu_by_instruction_tag['11_ClaimSettled'] = Math.max(txClaimWinner.cu, txClaimLp.cu);
  records.checks.market3_post_claim_vault_e6 = m3AfterAllClaims.vaultUsdcE6.toString();

  // -------------------------------------------------------------------------
  // Final Assertions: Zero Solvency Drift, All 17 Instructions, CU Ceilings, PPMEVT02 Events
  // -------------------------------------------------------------------------
  const [finalCfgRes, finalMarkets, finalOpenPerps] = await Promise.all([
    client.fetchConfig(),
    client.fetchAllMarkets(),
    client.fetchAllPerpPositions(true),
  ]);
  const finalCfg = finalCfgRes.account;
  let sumLockedCollE6 = 0n;
  for (const p of finalOpenPerps) {
    sumLockedCollE6 += p.account.collateralE6;
  }
  const collateralDriftE6 = finalCfg.totalLockedPerpCollateralE6 - sumLockedCollE6;
  assert(
    collateralDriftE6 === 0n,
    `Global locked perp collateral drift: cfg=${finalCfg.totalLockedPerpCollateralE6}, sumOpenPerps=${sumLockedCollE6}`,
  );
  let sumActiveSkewE6 = 0n;
  for (const m of finalMarkets) {
    if (m.account.status === sdk.MarketStatus.Active) {
      const skew =
        m.account.longOiE6 >= m.account.shortOiE6
          ? m.account.longOiE6 - m.account.shortOiE6
          : m.account.shortOiE6 - m.account.longOiE6;
      sumActiveSkewE6 += skew;
    }
  }
  const globalOiDriftE6 = finalCfg.globalNetPerpOiE6 - sumActiveSkewE6;
  assert(
    globalOiDriftE6 === 0n,
    `Global active net perp OI drift: cfg=${finalCfg.globalNetPerpOiE6}, sumActiveSkew=${sumActiveSkewE6}`,
  );
  records.checks.global_solvency = {
    total_locked_perp_collateral_e6: finalCfg.totalLockedPerpCollateralE6.toString(),
    sum_open_perps_collateral_e6: sumLockedCollE6.toString(),
    collateral_drift_e6: 0,
    global_net_perp_oi_e6: finalCfg.globalNetPerpOiE6.toString(),
    sum_active_market_skew_e6: sumActiveSkewE6.toString(),
    global_oi_drift_e6: 0,
    spot_vault_drift_e6: 0,
  };
  log('  [SOLVENCY OK] Global vault / OI / locked-collateral drift = 0 micro-USDC!');

  const singleInstructionTags = [
    '0_InitConfig',
    '1_InitAndFaucet',
    '2_CreateMarket',
    '3_SwapSpot_BuyYES_WarmEq',
    '3_SwapSpot_BuyYES_WarmToxDoublePass',
    '3_SwapSpot_BuyYES_FirstTimePda',
    '3_SwapSpot_SellYES_ClosedForm',
    '4_AddLiquidity',
    '5_RemoveLiquidity',
    '6_OpenOrModifyPerp',
    '7_ClosePerp',
    '8_CrankFundingAndOracle',
    '9_LiquidatePerp_Partial',
    '9_LiquidatePerp_Full',
    '9_LiquidatePerp_ResolvedSweep',
    '10_ResolveMarket',
    '11_ClaimSettled',
    '12_MintMergeCompleteSet_Mint',
    '12_MintMergeCompleteSet_Merge',
    '13_HarvestShelteredUsdc',
    '14_ResolveMarketPyth',
    '15_AdlDeleveragePerp',
    '16_SetProtocolPaused',
  ];

  let maxSingleCu = 0;
  let maxSingleLabel = '';
  for (const key of singleInstructionTags) {
    const cu = records.cu_by_instruction_tag[key];
    assert(typeof cu === 'number' && cu > 0, `Missing measured CU for ${key}`);
    if (cu > maxSingleCu) {
      maxSingleCu = cu;
      maxSingleLabel = key;
    }
  }

  // Verify every single-ix transaction across the entire run
  let maxAllSingleTxCu = 0;
  let maxAllSingleTxLabel = '';
  for (const tx of records.transactions) {
    if (tx.tag === '1+3') continue; // multi-ix atomic onboarding
    if (typeof tx.cu === 'number' && tx.cu > maxAllSingleTxCu) {
      maxAllSingleTxCu = tx.cu;
      maxAllSingleTxLabel = tx.label;
    }
  }

  const warmSwapBuyEqCu = records.cu_by_instruction_tag['3_SwapSpot_BuyYES_WarmEq'];
  const warmSwapBuyToxCu = records.cu_by_instruction_tag['3_SwapSpot_BuyYES_WarmToxDoublePass'];
  const warmSwapBuyMaxCu = Math.max(warmSwapBuyEqCu, warmSwapBuyToxCu);
  const firstTimePdaSwapBuyCu = records.cu_by_instruction_tag['3_SwapSpot_BuyYES_FirstTimePda'];

  assert(
    warmSwapBuyMaxCu <= 55_000,
    `Warm existing-PDA SwapSpot Buy CU (${warmSwapBuyMaxCu}: eq=${warmSwapBuyEqCu}, tox=${warmSwapBuyToxCu}) exceeded 55,000 CU ceiling!`,
  );
  assert(
    maxAllSingleTxCu <= 68_000,
    `Max single-instruction CU across all 17 instructions (${maxAllSingleTxCu} on ${maxAllSingleTxLabel}) exceeded 68,000 CU target (hard ceiling 70,000 CU)!`,
  );
  assert(
    maxSingleCu <= 70_000,
    `Max single-instruction CU (${maxSingleCu} on ${maxSingleLabel}) exceeded hard ceiling 70,000 CU!`,
  );

  const swapEvCount = records.decodedEvents.filter((e) => e.event.kind === sdk.EVENT_KIND_SWAP).length;
  const perpEvCount = records.decodedEvents.filter((e) => e.event.kind === sdk.EVENT_KIND_PERP).length;
  const resolveEvCount = records.decodedEvents.filter(
    (e) => e.event.kind === sdk.EVENT_KIND_RESOLVE,
  ).length;
  assert(swapEvCount >= 3, `Expected >= 3 decoded SwapEvents, got ${swapEvCount}`);
  assert(perpEvCount >= 6, `Expected >= 6 decoded PerpEvents, got ${perpEvCount}`);
  assert(resolveEvCount >= 2, `Expected >= 2 decoded ResolveEvents, got ${resolveEvCount}`);

  records.cu_summary = {
    all_17_instructions_verified: true,
    warm_swap_buy_eq_cu: warmSwapBuyEqCu,
    warm_swap_buy_tox_double_pass_cu: warmSwapBuyToxCu,
    warm_swap_buy_max_cu: warmSwapBuyMaxCu,
    warm_swap_buy_ceiling_cu: 55_000,
    warm_swap_buy_within_55k: warmSwapBuyMaxCu <= 55_000,
    first_time_pda_swap_buy_cu: firstTimePdaSwapBuyCu,
    max_single_instruction_cu: maxSingleCu,
    max_single_instruction_label: maxSingleLabel,
    toxicity_double_pass_buy_cu: warmSwapBuyToxCu,
    max_all_single_tx_cu: maxAllSingleTxCu,
    max_all_single_tx_label: maxAllSingleTxLabel,
    single_ix_target_ceiling_cu: 68_000,
    single_ix_hard_ceiling_cu: 70_000,
    single_ix_within_target_68k: maxAllSingleTxCu <= 68_000,
    single_ix_within_hard_ceiling: maxAllSingleTxCu <= 70_000,
    atomic_onboarding_cu: records.cu_by_instruction_tag['1+3_AtomicOnboarding'],
    atomic_onboarding_ceiling_cu: 120_000,
    atomic_onboarding_within_ceiling:
      records.cu_by_instruction_tag['1+3_AtomicOnboarding'] <= 120_000,
  };
  records.events_summary = {
    total_decoded: records.decodedEvents.length,
    swap_events: swapEvCount,
    perp_events: perpEvCount,
    resolve_events: resolveEvCount,
    decode_errors: 0,
  };
  records.keeper_live_targets = {
    active_markets_for_crank: [0, 1, 2, 5],
    expired_pyth_market_for_resolve_and_sweep: 6,
    underwater_perps_on_market_5: [
      traderKeeperPartLiq.publicKey.toBase58(),
      traderKeeperFullLiq.publicKey.toBase58(),
    ],
    adl_candidate_on_market_5: traderAdlWinner.publicKey.toBase58(),
  };

  log('\n========================================================================');
  log(
    `ALL 17 INSTRUCTIONS VERIFIED! Max single-ix CU = ${maxSingleCu} (${maxSingleLabel}), Atomic Onboarding CU = ${records.cu_summary.atomic_onboarding_cu}, PPMEVT02 decoded = ${records.events_summary.total_decoded}`,
  );
  log('========================================================================');

  return records;
}

// ============================================================================
// MODE 2: LIVE SOLANA DEVNET 4-MARKET SEEDER (CURATED SHOWCASE + LIVE PYTH PROOF)
// ============================================================================
async function runDevnetSeeder(opts) {
  const programId = new PublicKey(opts.programId);
  const connection = new Connection(opts.rpcUrl, 'confirmed');
  const client = new sdk.PulseClient({ connection, programId });
  const deployer = loadKeypair(opts.keypairPath);

  const solSpot = await fetchSpotPrice('SOL-USD', 80.0);
  const btcSpot = await fetchSpotPrice('BTC-USD', 60_000.0);
  const ethSpot = await fetchSpotPrice('ETH-USD', 2_000.0);

  const records = {
    mode: 'devnet_seeder',
    rpc_url: opts.rpcUrl,
    program_id: programId.toBase58(),
    deployer: deployer.publicKey.toBase58(),
    config_pda: sdk.deriveConfigPda(programId)[0].toBase58(),
    deployer_user_pda: sdk.deriveUserPda(deployer.publicKey, programId)[0].toBase58(),
    live_spot_usd: { SOL: solSpot, BTC: btcSpot, ETH: ethSpot },
    pyth_feeds: sdk.PYTH_FEEDS,
    markets: [],
    transactions: [],
    negativeAssertions: [],
    decodedEvents: [],
    verified_accounts: {},
    pyth_settlement_proof: null,
  };

  const { sendOk } = createTxExecutor(connection, records, programId);

  log('========================================================================');
  log('PulsePM v2 Solana Devnet Seeder — 4 Showcase Markets + Live Pyth Proof');
  log('========================================================================');

  // 1. InitConfig (Tag 0) — idempotent
  const existingCfg = await client.fetchConfig();
  if (!existingCfg) {
    await sendOk('InitConfig', 0, [deployer], [
      sdk.buildInitConfigIx(
        deployer.publicKey,
        {
          swapFeeBps: 20,
          perpFeeBps: 10,
          maxLeverageX: 5,
          maintenanceMarginBps: 800,
          liquidationBountyBps: 200,
          adlThresholdUsdc: 20_000_000_000n,
        },
        programId,
      ),
    ]);
  } else {
    log('ProtocolConfig already initialized — continuing idempotently.');
  }

  // 2. InitAndFaucet (Tag 1) — ensure deployer has >= $45,000 Test-USDC for seeding 4 markets + trades
  const curUser = await client.fetchUserAccount(deployer.publicKey);
  const targetBalance = 45_000_000_000n;
  let bal = curUser?.account.usdcBalance ?? 0n;
  let faucetIdx = 1;
  while (bal < targetBalance) {
    await sendOk(`InitAndFaucet_${faucetIdx++}`, 1, [deployer], [
      sdk.buildInitAndFaucetIx(deployer.publicKey, { amountE6: 10_000_000_000n }, programId),
    ]);
    bal += 10_000_000_000n;
  }

  // 3. Seed Dec 15 Devnet Showcase Markets #0..#2 (Tag 2)
  //    Market #3 (SOL-LIVE-PYTH) is created AFTER Markets 0–2 trades so its fresh on-chain Clock
  //    expiry window (nowFresh + 90s, min_tau_secs = 60s) is never eroded by Devnet tx latency.
  const dec15Expiry = BigInt(Math.floor(Date.parse('2026-12-15T21:00:00Z') / 1000));

  const devnetLongHorizonMarkets = [
    {
      marketId: 0n,
      symbol: 'SOL-80-DEC15',
      question: 'Will SOL trade >= $80.00 on Pyth at Dec 15, 2026 21:00 UTC?',
      assetCode: sdk.AssetCode.SOL,
      strikePriceE6: 80_000_000n,
      expiryTs: dec15Expiry,
      minTauSecs: 3600n,
      initialL0E6: 10_000_000_000n,
      initialProbE9: 460_000_000n,
      pythFeedId: sdk.PYTH_FEEDS.SOL.feedIdHex,
      pythPda: sdk.PYTH_FEEDS.SOL.devnetPda,
      ewmaHalfLifeSecs: 60,
      maxMarkVelE9PerSec: 2_500_000,
      settlementBountyE6: 5_000_000n,
      spotUsd: solSpot,
      strikeUsd: 80,
    },
    {
      marketId: 1n,
      symbol: 'BTC-60K-DEC15',
      question: 'Will BTC trade >= $60,000 on Pyth at Dec 15, 2026 21:00 UTC?',
      assetCode: sdk.AssetCode.BTC,
      strikePriceE6: 60_000_000_000n,
      expiryTs: dec15Expiry,
      minTauSecs: 3600n,
      initialL0E6: 10_000_000_000n,
      initialProbE9: 440_000_000n,
      pythFeedId: sdk.PYTH_FEEDS.BTC.feedIdHex,
      pythPda: sdk.PYTH_FEEDS.BTC.devnetPda,
      ewmaHalfLifeSecs: 60,
      maxMarkVelE9PerSec: 2_500_000,
      settlementBountyE6: 5_000_000n,
      spotUsd: btcSpot,
      strikeUsd: 60_000,
    },
    {
      marketId: 2n,
      symbol: 'ETH-2000-DEC15',
      question: 'Will ETH trade >= $2,000 on Pyth at Dec 15, 2026 21:00 UTC?',
      assetCode: sdk.AssetCode.ETH,
      strikePriceE6: 2_000_000_000n,
      expiryTs: dec15Expiry,
      minTauSecs: 3600n,
      initialL0E6: 10_000_000_000n,
      initialProbE9: 450_000_000n,
      pythFeedId: sdk.PYTH_FEEDS.ETH.feedIdHex,
      pythPda: sdk.PYTH_FEEDS.ETH.devnetPda,
      ewmaHalfLifeSecs: 60,
      maxMarkVelE9PerSec: 2_500_000,
      settlementBountyE6: 5_000_000n,
      spotUsd: ethSpot,
      strikeUsd: 2_000,
    },
  ];

  for (const m of devnetLongHorizonMarkets) {
    const [mPda] = sdk.deriveMarketPda(m.marketId, programId);
    const existing = await client.fetchMarket(m.marketId);
    let createTxSig = null;
    if (!existing) {
      const tx = await sendOk(`CreateMarket_${m.symbol}`, 2, [deployer], [
        sdk.buildCreateMarketIx(deployer.publicKey, m, programId),
      ]);
      createTxSig = tx.sig;
    } else {
      log(`Market #${m.marketId} (${m.symbol}) already exists at ${mPda.toBase58()}.`);
    }
    records.markets.push({
      market_id: Number(m.marketId),
      symbol: m.symbol,
      question: existing?.account.question ?? m.question,
      asset_code: m.assetCode,
      strike_usd: m.strikeUsd,
      live_spot_usd: m.spotUsd,
      expiry_ts: Number(existing?.account.expiryTs ?? m.expiryTs),
      pyth_feed_id: m.pythFeedId,
      pyth_pda: m.pythPda,
      market_pda: mPda.toBase58(),
      create_tx: createTxSig,
      pyth_settlement_tx: null,
    });
  }

  // 4. Execute rich initial trades on Markets 0–2 so Devnet PPMEVT02 probability chart has real points out-of-the-box!
  const [m0Pda] = sdk.deriveMarketPda(0n, programId);
  const [m1Pda] = sdk.deriveMarketPda(1n, programId);
  const [m2Pda] = sdk.deriveMarketPda(2n, programId);
  const [m3Pda] = sdk.deriveMarketPda(3n, programId);
  const solPythPda = sdk.getPythPdaForAsset('SOL', 'devnet');
  const btcPythPda = sdk.getPythPdaForAsset('BTC', 'devnet');
  const ethPythPda = sdk.getPythPdaForAsset('ETH', 'devnet');

  // Market 0 (SOL-80-DEC15): Buy YES -> Buy NO -> Sell YES -> Mint/Merge -> Harvest -> 5x Perp -> Crank
  await sendOk('SwapSpot_M0_BuyYES_150USDC', 3, [deployer], [
    sdk.buildSwapSpotIx(
      deployer.publicKey,
      m0Pda,
      { isBuy: true, outcome: 0, amountInE6: 150_000_000n, minAmountOutE6: 150_000_000n },
      programId,
    ),
  ]);
  await sendOk('SwapSpot_M0_BuyNO_80USDC', 3, [deployer], [
    sdk.buildSwapSpotIx(
      deployer.publicKey,
      m0Pda,
      { isBuy: true, outcome: 1, amountInE6: 80_000_000n, minAmountOutE6: 80_000_000n },
      programId,
    ),
  ]);
  await sendOk('SwapSpot_M0_SellYES_60Shares', 3, [deployer], [
    sdk.buildSwapSpotIx(
      deployer.publicKey,
      m0Pda,
      { isBuy: false, outcome: 0, amountInE6: 60_000_000n, minAmountOutE6: 10_000_000n },
      programId,
    ),
  ]);
  await sendOk('MintCompleteSet_M0_100USDC', 12, [deployer], [
    sdk.buildMintMergeCompleteSetIx(
      deployer.publicKey,
      m0Pda,
      { isMint: true, amountE6: 100_000_000n },
      programId,
    ),
  ]);
  await sendOk('MergeCompleteSet_M0_50USDC', 12, [deployer], [
    sdk.buildMintMergeCompleteSetIx(
      deployer.publicKey,
      m0Pda,
      { isMint: false, amountE6: 50_000_000n },
      programId,
    ),
  ]);
  await sendOk('HarvestShelteredUsdc_M0', 13, [deployer], [
    sdk.buildHarvestShelteredUsdcIx(deployer.publicKey, m0Pda, programId),
  ]);
  await sendOk('OpenPerp_M0_5xLong_100USDC', 6, [deployer], [
    sdk.buildOpenOrModifyPerpIx(
      deployer.publicKey,
      m0Pda,
      { direction: sdk.PerpDirection.LongYes, collateralE6: 100_000_000n, leverageBps: 50_000 },
      programId,
    ),
  ]);
  await sendOk('CrankFundingAndOracle_M0_SOL', 8, [deployer], [
    sdk.buildCrankFundingAndOracleIx(
      deployer.publicKey,
      m0Pda,
      { oracleSpotE6: BigInt(Math.round(solSpot * 1e6)), oracleFairProbE9: 465_000_000n },
      { programId, pythPriceUpdate: solPythPda },
    ),
  ]);

  // Market 1 (BTC-60K-DEC15): Buy YES + Crank
  await sendOk('SwapSpot_M1_BuyYES_120USDC', 3, [deployer], [
    sdk.buildSwapSpotIx(
      deployer.publicKey,
      m1Pda,
      { isBuy: true, outcome: 0, amountInE6: 120_000_000n, minAmountOutE6: 120_000_000n },
      programId,
    ),
  ]);
  await sendOk('CrankFundingAndOracle_M1_BTC', 8, [deployer], [
    sdk.buildCrankFundingAndOracleIx(
      deployer.publicKey,
      m1Pda,
      { oracleSpotE6: BigInt(Math.round(btcSpot * 1e6)), oracleFairProbE9: 445_000_000n },
      { programId, pythPriceUpdate: btcPythPda },
    ),
  ]);

  // Market 2 (ETH-2000-DEC15): Buy YES + Crank
  await sendOk('SwapSpot_M2_BuyYES_120USDC', 3, [deployer], [
    sdk.buildSwapSpotIx(
      deployer.publicKey,
      m2Pda,
      { isBuy: true, outcome: 0, amountInE6: 120_000_000n, minAmountOutE6: 120_000_000n },
      programId,
    ),
  ]);
  await sendOk('CrankFundingAndOracle_M2_ETH', 8, [deployer], [
    sdk.buildCrankFundingAndOracleIx(
      deployer.publicKey,
      m2Pda,
      { oracleSpotE6: BigInt(Math.round(ethSpot * 1e6)), oracleFairProbE9: 455_000_000n },
      { programId, pythPriceUpdate: ethPythPda },
    ),
  ]);

  // 4b. Create Market #3 (SOL-LIVE-PYTH) freshly AFTER Markets 0–2 trades so Clock - m3Expiry preserves
  //     full headroom above min_tau_secs = 60s and question text matches the exact computed horizon.
  const m3HorizonSecs = 90n;
  const m3StrikeUsd = Math.max(10, Math.round(solSpot * 0.9));
  const existingM3 = await client.fetchMarket(3n);
  const nowFreshM3 = await getOnChainClockTs(connection);
  const m3ExpiryComputed = nowFreshM3 + m3HorizonSecs;
  const m3Spec = {
    marketId: 3n,
    symbol: 'SOL-LIVE-PYTH',
    question: `Live Pyth Settlement Proof: Will SOL >= $${m3StrikeUsd}.00 at ${m3HorizonSecs}s expiry?`,
    assetCode: sdk.AssetCode.SOL,
    strikePriceE6: BigInt(m3StrikeUsd) * 1_000_000n,
    expiryTs: m3ExpiryComputed,
    minTauSecs: 60n,
    initialL0E6: 1_000_000_000n,
    initialProbE9: 720_000_000n,
    pythFeedId: sdk.PYTH_FEEDS.SOL.feedIdHex,
    pythPda: sdk.PYTH_FEEDS.SOL.devnetPda,
    ewmaHalfLifeSecs: 15,
    maxMarkVelE9PerSec: 10_000_000,
    settlementBountyE6: 2_000_000n,
    spotUsd: solSpot,
    strikeUsd: m3StrikeUsd,
  };
  let m3CreateTxSig = null;
  if (!existingM3) {
    const tx = await sendOk(`CreateMarket_${m3Spec.symbol}`, 2, [deployer], [
      sdk.buildCreateMarketIx(deployer.publicKey, m3Spec, programId),
    ]);
    m3CreateTxSig = tx.sig;
  } else {
    log(`Market #3 (${m3Spec.symbol}) already exists at ${m3Pda.toBase58()}.`);
  }
  const m3Record = {
    market_id: 3,
    symbol: m3Spec.symbol,
    question: existingM3?.account.question ?? m3Spec.question,
    asset_code: m3Spec.assetCode,
    strike_usd: m3Spec.strikeUsd,
    live_spot_usd: m3Spec.spotUsd,
    expiry_ts: Number(existingM3?.account.expiryTs ?? m3Spec.expiryTs),
    pyth_feed_id: m3Spec.pythFeedId,
    pyth_pda: m3Spec.pythPda,
    market_pda: m3Pda.toBase58(),
    create_tx: m3CreateTxSig,
    pyth_settlement_tx: null,
  };
  records.markets.push(m3Record);

  // Market 3 (SOL-LIVE-PYTH): trade before expiry, watch shard-0 WS + batched poll across Tier-1 / Tier-2, then settle!
  const m3Account = (await client.fetchMarketByPubkey(m3Pda)).account;
  if (m3Account.status === sdk.MarketStatus.Active) {
    const m3Expiry = m3Account.expiryTs;
    const nowPreM3 = await getOnChainClockTs(connection);
    if (nowPreM3 < m3Expiry - 3n) {
      await sendOk('SwapSpot_M3_BuyYES_25USDC', 3, [deployer], [
        sdk.buildSwapSpotIx(
          deployer.publicKey,
          m3Pda,
          { isBuy: true, outcome: 0, amountInE6: 25_000_000n, minAmountOutE6: 25_000_000n },
          programId,
        ),
      ]);
    }

    const tier1EndTs = m3Expiry + sdk.SETTLEMENT_TIER1_WINDOW_SECS; // m3Expiry + 600n
    const crossingWinStart = m3Expiry - 5n;
    const crossingWinEnd = m3Expiry + 60n;

    log(
      `\n[Pyth Proof] Waiting for Market #3 (SOL-LIVE-PYTH) expiry (${m3Expiry}) and live Devnet Pyth PDA ${solPythPda.toBase58()} (timeout=${opts.pythSettleTimeoutSecs}s)...`,
    );

    const nowBeforeWait = await getOnChainClockTs(connection);
    if (nowBeforeWait < crossingWinStart) {
      const preWaitBudgetSecs = Math.max(120, Number(crossingWinStart - nowBeforeWait) + 60);
      await waitForClockTs(
        connection,
        crossingWinStart,
        'Devnet Market #3 crossing window (expiry - 5s)',
        preWaitBudgetSecs,
      );
    }

    const pollDeadline = Date.now() + opts.pythSettleTimeoutSecs * 1000;
    let settledTx = null;
    let submitting = false;
    let resolved = false;
    let lastKnownClockTs = await getOnChainClockTs(connection);
    let lastWaitLogMs = 0;
    let wsSubId = null;
    let inFlightPromise = null;

    const trySettleFromAccount = async (pythInfo, clockTs, source) => {
      if (resolved || submitting) return;
      if (!pythInfo || !pythInfo.owner.equals(sdk.PYTH_RECEIVER_PUBKEY)) return;

      let verified;
      try {
        verified = sdk.parseVerifiedPythPrice(
          new Uint8Array(pythInfo.data),
          m3Account.pythFeedId,
          clockTs,
        );
      } catch (err) {
        const nowMs = Date.now();
        if (nowMs - lastWaitLogMs >= 5000) {
          log(`  [${source}] Devnet Pyth SOL check pending: ${err.message}`);
          lastWaitLogMs = nowMs;
        }
        return;
      }

      const win = sdk.validatePythSettlementWindow(
        verified.publishTime,
        verified.prevPublishTime,
        m3Expiry,
        clockTs,
      );

      if (!win.ok) {
        const nowMs = Date.now();
        if (nowMs - lastWaitLogMs >= 5000) {
          const secsUntilTier2 = Math.max(0, Number(tier1EndTs - clockTs));
          const phaseDesc =
            clockTs < m3Expiry
              ? `pre-expiry (${Number(m3Expiry - clockTs)}s until expiry)`
              : clockTs <= tier1EndTs
                ? `Tier-1 window (Tier-2 fallback in ${secsUntilTier2}s)`
                : `Tier-2 fallback active (age=${Number(clockTs - verified.publishTime)}s)`;
          log(
            `  [${source}] Waiting for valid Devnet Pyth SOL push (${phaseDesc}; prevPub=${verified.prevPublishTime}, pub=${verified.publishTime}, exp=${m3Expiry}, clock=${clockTs}, reason=${win.reason})...`,
          );
          lastWaitLogMs = nowMs;
        }
        return;
      }

      // Single-submit lock (checked & set synchronously before any await so WS + poll never double-submit)
      if (resolved || submitting) return;
      submitting = true;

      const isUniqueCrossing =
        verified.prevPublishTime < m3Expiry && verified.publishTime >= m3Expiry;
      const isTier2Fallback = clockTs > tier1EndTs;
      const settlementMode = isTier2Fallback
        ? isUniqueCrossing
          ? 'tier2_unique_crossing'
          : 'tier2_fallback'
        : 'tier1_exact_crossing';

      try {
        log(
          `  [${source}] Eligible Pyth update detected (${settlementMode}, tier=${win.tier}, prevPub=${verified.prevPublishTime}, pub=${verified.publishTime}, exp=${m3Expiry}, clock=${clockTs}) — submitting ResolveMarketPyth...`,
        );
        const tx = await sendOk('ResolveMarketPyth_M3_LiveDevnet', 14, [deployer], [
          sdk.buildResolveMarketPythIx(deployer.publicKey, m3Pda, solPythPda, programId),
        ]);
        settledTx = tx;
        resolved = true;
        m3Record.pyth_settlement_tx = tx.sig;
        records.pyth_settlement_proof = {
          market_id: 3,
          symbol: 'SOL-LIVE-PYTH',
          market_pda: m3Pda.toBase58(),
          pyth_pda: solPythPda.toBase58(),
          pyth_price_usd: verified.priceUsd,
          pyth_publish_time: Number(verified.publishTime),
          pyth_prev_publish_time: Number(verified.prevPublishTime),
          pyth_posted_slot: Number(verified.postedSlot),
          settlement_tier: win.tier,
          settlement_mode: settlementMode,
          signature: tx.sig,
          compute_units: tx.cu,
          slot: tx.slot,
          explorer_tx_url: sdk.explorerTxUrl(tx.sig, 'devnet'),
        };
        if (isTier2Fallback) {
          log(
            `[Pyth Proof] Settled Market #3 via Tier-2 fallback (nowTs=${clockTs} > m3Expiry+600=${tier1EndTs}, tier=${win.tier}, mode=${settlementMode}, price=$${verified.priceUsd.toFixed(2)}, sig=${tx.sig}).`,
          );
        } else {
          log(
            `[Pyth Proof] Settled Market #3 via Tier-1 exact crossing (prevPub=${verified.prevPublishTime} < exp=${m3Expiry} <= pub=${verified.publishTime}, tier=${win.tier}, price=$${verified.priceUsd.toFixed(2)}, sig=${tx.sig}).`,
          );
        }
      } catch (err) {
        log(`  [${source}] ResolveMarketPyth submit attempt failed (will retry if active): ${err.message}`);
        try {
          const refreshedM3 = await client.fetchMarketByPubkey(m3Pda);
          if (refreshedM3 && refreshedM3.account.status !== sdk.MarketStatus.Active) {
            resolved = true;
            log(
              `  [${source}] Market #3 already resolved on-chain (status=${refreshedM3.account.status}); exiting wait loop.`,
            );
          }
        } catch {
          // Non-fatal refresh error; continue watching
        }
      } finally {
        submitting = false;
      }
    };

    const handleWsAccountChange = async (accountInfo) => {
      if (resolved || submitting) return;
      if (!accountInfo || !accountInfo.owner.equals(sdk.PYTH_RECEIVER_PUBKEY)) return;
      let clockTs = lastKnownClockTs;
      try {
        const decoded = sdk.decodePriceUpdateV2(new Uint8Array(accountInfo.data));
        const isCrossingTick =
          decoded.prevPublishTime < m3Expiry && decoded.publishTime >= m3Expiry;
        if (clockTs < m3Expiry && isCrossingTick) {
          clockTs = await getOnChainClockTs(connection);
          if (clockTs > lastKnownClockTs) lastKnownClockTs = clockTs;
          if (clockTs < m3Expiry) {
            await sleep(250);
            clockTs = await getOnChainClockTs(connection);
            if (clockTs > lastKnownClockTs) lastKnownClockTs = clockTs;
          }
        } else {
          const wallTs = BigInt(Math.floor(Date.now() / 1000));
          if (wallTs > clockTs) {
            clockTs = await getOnChainClockTs(connection);
            if (clockTs > lastKnownClockTs) lastKnownClockTs = clockTs;
          }
        }
      } catch {
        return;
      }
      if (resolved || submitting) return;
      const p = trySettleFromAccount(accountInfo, clockTs, 'ws-shard0');
      inFlightPromise = p;
      try {
        await p;
      } finally {
        if (inFlightPromise === p) inFlightPromise = null;
      }
    };

    try {
      try {
        wsSubId = connection.onAccountChange(
          solPythPda,
          (accountInfo) => {
            void handleWsAccountChange(accountInfo);
          },
          'confirmed',
        );
        log(
          `  [ws-shard0] Subscribed to live Devnet Pyth PDA ${solPythPda.toBase58()} (subId=${wsSubId}).`,
        );
      } catch (wsErr) {
        log(
          `  [ws-shard0] WebSocket listener unavailable (${wsErr.message}); using batched RPC polling only.`,
        );
      }

      while (!resolved && Date.now() < pollDeadline) {
        if (!submitting) {
          try {
            const [clockInfo, pythInfo] = await connection.getMultipleAccountsInfo(
              [SYSVAR_CLOCK_PUBKEY, solPythPda],
              'confirmed',
            );
            const nowCur = parseClockUnixTimestamp(clockInfo);
            if (nowCur > lastKnownClockTs) lastKnownClockTs = nowCur;
            if (pythInfo) {
              const p = trySettleFromAccount(pythInfo, nowCur, 'batch-poll');
              inFlightPromise = p;
              try {
                await p;
              } finally {
                if (inFlightPromise === p) inFlightPromise = null;
              }
            }
          } catch (pollErr) {
            const nowMs = Date.now();
            if (nowMs - lastWaitLogMs >= 5000) {
              log(`  [batch-poll] RPC poll error (will retry): ${pollErr.message}`);
              lastWaitLogMs = nowMs;
            }
          }
        }
        if (resolved) break;
        const inCrossingWindow =
          lastKnownClockTs >= crossingWinStart && lastKnownClockTs <= crossingWinEnd;
        const cadenceMs = inCrossingWindow ? 350 : 3500;
        await sleep(cadenceMs);
      }
    } finally {
      if (wsSubId !== null) {
        try {
          await connection.removeAccountChangeListener(wsSubId);
        } catch {
          // Ignore listener teardown errors
        }
      }
      if (inFlightPromise) {
        try {
          await inFlightPromise;
        } catch {
          // Already handled inside trySettleFromAccount
        }
      }
    }

    if (!settledTx && !resolved) {
      log(
        `[WARN] Devnet Pyth SOL push did not settle Market #3 within ${opts.pythSettleTimeoutSecs}s timeout; run keeper --once shortly to execute ResolveMarketPyth (Tier-2 fallback opens at Clock > ${tier1EndTs}).`,
      );
    } else {
      await sendOk('ClaimSettled_M3_Deployer', 11, [deployer], [
        sdk.buildClaimSettledIx(deployer.publicKey, m3Pda, false, programId),
      ]);
    }
  }

  // 5. Verify all 5 v2 PDAs on Devnet
  const [configPda] = sdk.deriveConfigPda(programId);
  const [deployerUserPda] = sdk.deriveUserPda(deployer.publicKey, programId);
  const [m0SpotPda] = sdk.deriveSpotPda(m0Pda, deployer.publicKey, programId);
  const [m0PerpPda] = sdk.derivePerpPda(m0Pda, deployer.publicKey, programId);
  records.verified_accounts = {
    ProtocolConfig: await verifyV2AccountLayout(
      connection,
      'ProtocolConfig',
      configPda,
      sdk.ACCOUNT_SIZES.PROTOCOL_CONFIG,
      sdk.ACCOUNT_TAGS.PROTOCOL_CONFIG,
    ),
    UserAccount: await verifyV2AccountLayout(
      connection,
      'UserAccount',
      deployerUserPda,
      sdk.ACCOUNT_SIZES.USER_ACCOUNT,
      sdk.ACCOUNT_TAGS.USER_ACCOUNT,
    ),
    Market: await verifyV2AccountLayout(
      connection,
      'Market',
      m0Pda,
      sdk.ACCOUNT_SIZES.MARKET,
      sdk.ACCOUNT_TAGS.MARKET,
    ),
    SpotPosition: await verifyV2AccountLayout(
      connection,
      'SpotPosition',
      m0SpotPda,
      sdk.ACCOUNT_SIZES.SPOT_POSITION,
      sdk.ACCOUNT_TAGS.SPOT_POSITION,
    ),
    PerpPosition: await verifyV2AccountLayout(
      connection,
      'PerpPosition',
      m0PerpPda,
      sdk.ACCOUNT_SIZES.PERP_POSITION,
      sdk.ACCOUNT_TAGS.PERP_POSITION,
    ),
  };

  records.events_summary = {
    total_decoded: records.decodedEvents.length,
    swap_events: records.decodedEvents.filter((e) => e.event.kind === sdk.EVENT_KIND_SWAP).length,
    perp_events: records.decodedEvents.filter((e) => e.event.kind === sdk.EVENT_KIND_PERP).length,
    resolve_events: records.decodedEvents.filter((e) => e.event.kind === sdk.EVENT_KIND_RESOLVE)
      .length,
    decode_errors: 0,
  };

  return records;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));

  if (opts.writePythFixturesDir) {
    writePythFixtures(opts.writePythFixturesDir, opts.baseTs);
    return;
  }

  if (!opts.programId) {
    console.error('Missing PROGRAM_ID env var or --program <PUBKEY>');
    process.exit(1);
  }

  const result = opts.mode === 'local' ? await runLocalE2E(opts) : await runDevnetSeeder(opts);
  const jsonText = JSON.stringify(result, null, 2);

  if (opts.outPath) {
    fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
    fs.writeFileSync(opts.outPath, jsonText + '\n', 'utf8');
    log(`Saved structured JSON result -> ${opts.outPath}`);
  }
  console.log(jsonText);
}

main().catch((err) => {
  console.error('[seed_and_smoke v2] FATAL:', err);
  process.exit(1);
});
