#!/usr/bin/env node
/**
 * PulsePM Zero-Dependency On-Chain Init, Market Seeding & Smoke Test CLI
 * Works identically against local solana-test-validator (http://127.0.0.1:8899)
 * and Solana Devnet (https://api.devnet.solana.com).
 *
 * Usage:
 *   RPC_URL=https://api.devnet.solana.com \
 *   PROGRAM_ID=24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur \
 *   KEYPAIR_PATH=/tmp/pulsepm_devnet_deployer.json \
 *   node scripts/seed_and_smoke.mjs
 */

import crypto from "node:crypto";
import fs from "node:fs";

const RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8899";
const PROGRAM_ID_B58 = process.env.PROGRAM_ID;
const KEYPAIR_PATH = process.env.KEYPAIR_PATH || "/tmp/pulsepm_devnet_deployer.json";
const SYSTEM_PROGRAM_ID = new Uint8Array(32); // 11111111111111111111111111111111

if (!PROGRAM_ID_B58) {
  console.error("Missing PROGRAM_ID env var");
  process.exit(1);
}

// ============================================================================
// Base58 Encode / Decode
// ============================================================================
const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP = new Map([...B58_ALPHABET].map((c, i) => [c, BigInt(i)]));

function b58Encode(bytes) {
  let num = 0n;
  for (const b of bytes) num = (num << 8n) + BigInt(b);
  let out = "";
  while (num > 0n) {
    out = B58_ALPHABET[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) out = "1" + out;
    else break;
  }
  return out || "1";
}

function b58Decode(str) {
  let num = 0n;
  for (const c of str) {
    const v = B58_MAP.get(c);
    if (v === undefined) throw new Error(`Invalid base58 char: ${c}`);
    num = num * 58n + v;
  }
  const bytes = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  for (const c of str) {
    if (c === "1") leadingZeros++;
    else break;
  }
  const res = new Uint8Array(leadingZeros + bytes.length);
  res.set(bytes, leadingZeros);
  return res;
}

// ============================================================================
// Ed25519 Curve Check + Exact Solana PDA Derivation
// ============================================================================
const ED_P = (1n << 255n) - 19n;

function modPow(base, exp, mod) {
  let result = 1n;
  base = ((base % mod) + mod) % mod;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % mod;
    base = (base * base) % mod;
    exp >>= 1n;
  }
  return result;
}

const ED_D = ((ED_P - 121665n) * modPow(121666n, ED_P - 2n, ED_P)) % ED_P;

function isOnEd25519Curve(bytes32) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) {
    const b = i === 31 ? bytes32[i] & 0x7f : bytes32[i];
    y = (y << 8n) + BigInt(b);
  }
  if (y >= ED_P) return false;
  const y2 = (y * y) % ED_P;
  const u = (y2 - 1n + ED_P) % ED_P;
  const v = (ED_D * y2 + 1n) % ED_P;
  const x2 = (u * modPow(v, ED_P - 2n, ED_P)) % ED_P;
  if (x2 === 0n) return true;
  const leg = modPow(x2, (ED_P - 1n) / 2n, ED_P);
  return leg === 1n;
}

function findPda(seeds, programIdBytes) {
  const marker = Buffer.from("ProgramDerivedAddress", "utf8");
  for (let bump = 255; bump >= 0; bump--) {
    const h = crypto.createHash("sha256");
    for (const s of seeds) h.update(s);
    h.update(Buffer.from([bump]));
    h.update(programIdBytes);
    h.update(marker);
    const digest = new Uint8Array(h.digest());
    if (!isOnEd25519Curve(digest)) {
      return { pubkey: digest, b58: b58Encode(digest), bump };
    }
  }
  throw new Error("Could not find valid PDA");
}

// ============================================================================
// Solana Legacy Transaction Builder + Native Ed25519 Signer
// ============================================================================
function loadKeypair(path) {
  const raw = new Uint8Array(JSON.parse(fs.readFileSync(path, "utf8")));
  const seed = raw.subarray(0, 32);
  const pubkey = raw.subarray(32, 64);
  const pkcs8Header = Buffer.from("302e020100300506032b657004220420", "hex");
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([pkcs8Header, Buffer.from(seed)]),
    format: "der",
    type: "pkcs8",
  });
  return { pubkey, b58: b58Encode(pubkey), privateKey };
}

function encodeShortVec(len) {
  const out = [];
  let rem = len;
  while (true) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      out.push(elem);
      break;
    }
    out.push(elem | 0x80);
  }
  return Uint8Array.from(out);
}

function concatBytes(arrays) {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function buildAndSignTx(payer, recentBlockhashB58, instructions) {
  // Collect unique accounts with merged privileges
  const map = new Map();
  const addMeta = (pubkey, isSigner, isWritable) => {
    const k = b58Encode(pubkey);
    const cur = map.get(k);
    if (cur) {
      cur.isSigner = cur.isSigner || isSigner;
      cur.isWritable = cur.isWritable || isWritable;
    } else {
      map.set(k, { pubkey, b58: k, isSigner, isWritable });
    }
  };
  addMeta(payer.pubkey, true, true);
  for (const ix of instructions) {
    for (const m of ix.keys) addMeta(m.pubkey, m.isSigner, m.isWritable);
    addMeta(ix.programId, false, false);
  }

  // Canonical Solana account ordering:
  // 1. writable signers (payer first)
  // 2. readonly signers
  // 3. writable non-signers
  // 4. readonly non-signers
  const all = [...map.values()].sort((a, b) => {
    if (a.b58 === payer.b58) return -1;
    if (b.b58 === payer.b58) return 1;
    const rank = (x) => (x.isSigner ? (x.isWritable ? 0 : 1) : x.isWritable ? 2 : 3);
    const d = rank(a) - rank(b);
    return d !== 0 ? d : a.b58.localeCompare(b.b58);
  });

  const idxOf = new Map(all.map((a, i) => [a.b58, i]));
  const numReqSigs = all.filter((a) => a.isSigner).length;
  const numRoSigned = all.filter((a) => a.isSigner && !a.isWritable).length;
  const numRoUnsigned = all.filter((a) => !a.isSigner && !a.isWritable).length;

  const header = Uint8Array.from([numReqSigs, numRoSigned, numRoUnsigned]);
  const keyCount = encodeShortVec(all.length);
  const keyBytes = concatBytes(all.map((a) => a.pubkey));
  const blockhashBytes = b58Decode(recentBlockhashB58);

  const compiledIxs = instructions.map((ix) => {
    const progIdx = Uint8Array.from([idxOf.get(b58Encode(ix.programId))]);
    const acctIdxs = Uint8Array.from(ix.keys.map((m) => idxOf.get(b58Encode(m.pubkey))));
    return concatBytes([
      progIdx,
      encodeShortVec(acctIdxs.length),
      acctIdxs,
      encodeShortVec(ix.data.length),
      ix.data,
    ]);
  });

  const message = concatBytes([
    header,
    keyCount,
    keyBytes,
    blockhashBytes,
    encodeShortVec(compiledIxs.length),
    ...compiledIxs,
  ]);

  const sig = new Uint8Array(crypto.sign(null, Buffer.from(message), payer.privateKey));
  const tx = concatBytes([encodeShortVec(1), sig, message]);
  return { txBase64: Buffer.from(tx).toString("base64"), sigB58: b58Encode(sig) };
}

// ============================================================================
// JSON-RPC Helpers
// ============================================================================
async function rpc(method, params) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new Error(`RPC ${method} failed: ${JSON.stringify(json.error)}`);
  return json.result;
}

async function sendAndConfirm(payer, label, instructions) {
  const { value: bh } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
  const { txBase64 } = buildAndSignTx(payer, bh.blockhash, instructions);
  const sig = await rpc("sendTransaction", [
    txBase64,
    { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" },
  ]);
  for (let i = 0; i < 60; i++) {
    const st = await rpc("getSignatureStatuses", [[sig], { searchTransactionHistory: true }]);
    const s = st.value[0];
    if (s) {
      if (s.err) throw new Error(`Tx ${label} (${sig}) failed on-chain: ${JSON.stringify(s.err)}`);
      if (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized") {
        const txInfo = await rpc("getTransaction", [
          sig,
          { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0 },
        ]);
        const cu = txInfo?.meta?.computeUnitsConsumed ?? null;
        return { label, sig, cu, slot: txInfo?.slot ?? null, logs: txInfo?.meta?.logMessages ?? [] };
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timeout waiting for ${label} (${sig})`);
}

// ============================================================================
// Borsh Instruction Encoders (Matches PROTOCOL_SPEC.md 100%)
// ============================================================================
function u8Buf(v) {
  return Uint8Array.from([v & 0xff]);
}
function u16LE(v) {
  const b = new ArrayBuffer(2);
  new DataView(b).setUint16(0, v, true);
  return new Uint8Array(b);
}
function u32LE(v) {
  const b = new ArrayBuffer(4);
  new DataView(b).setUint32(0, v, true);
  return new Uint8Array(b);
}
function u64LE(v) {
  const b = new ArrayBuffer(8);
  new DataView(b).setBigUint64(0, BigInt(v), true);
  return new Uint8Array(b);
}
function i64LE(v) {
  const b = new ArrayBuffer(8);
  new DataView(b).setBigInt64(0, BigInt(v), true);
  return new Uint8Array(b);
}
function padStr(s, len) {
  const out = new Uint8Array(len);
  const src = Buffer.from(s, "utf8");
  out.set(src.subarray(0, Math.min(src.length, len)));
  return out;
}

// ============================================================================
// Main Seeding & Smoke Execution
// ============================================================================
async function main() {
  const programId = b58Decode(PROGRAM_ID_B58);
  const payer = loadKeypair(KEYPAIR_PATH);

  // Fetch live Coinbase spot prices (fallback to observed Dec 4, 2026 spot prices if offline)
  const fetchSpot = async (pair, fallback) => {
    try {
      const r = await fetch(`https://api.coinbase.com/v2/prices/${pair}/spot`);
      const j = await r.json();
      const val = Number(j?.data?.amount);
      return Number.isFinite(val) && val > 0 ? val : fallback;
    } catch {
      return fallback;
    }
  };

  const solSpot = await fetchSpot("SOL-USD", 62.545);
  const btcSpot = await fetchSpot("BTC-USD", 49259.15);
  const ethSpot = await fetchSpot("ETH-USD", 1539.845);

  // Compute realistic ~5-6% OTM Dec 15, 2026 strikes rounded to clean levels
  const roundClean = (v, step) => Math.round(v / step) * step;
  const solStrike = roundClean(solSpot * 1.06, 1);
  const btcStrike = roundClean(btcSpot * 1.06, 500);
  const ethStrike = roundClean(ethSpot * 1.06, 25);

  const expiryTs = Math.floor(Date.parse("2026-12-15T23:59:59Z") / 1000);
  const configPda = findPda([Buffer.from("config")], programId);
  const userPda = findPda([Buffer.from("user"), payer.pubkey], programId);

  const results = {
    rpc_url: RPC_URL,
    program_id: PROGRAM_ID_B58,
    deployer: payer.b58,
    config_pda: configPda.b58,
    deployer_user_pda: userPda.b58,
    live_spot_usd: { SOL: solSpot, BTC: btcSpot, ETH: ethSpot },
    markets: [],
    transactions: [],
  };

  // 1. InitConfig (Tag 0) — skip if already initialized
  const cfgInfo = await rpc("getAccountInfo", [configPda.b58, { encoding: "base64" }]);
  if (!cfgInfo.value) {
    const tx = await sendAndConfirm(payer, "InitConfig", [
      {
        programId,
        keys: [
          { pubkey: payer.pubkey, isSigner: true, isWritable: true },
          { pubkey: configPda.pubkey, isSigner: false, isWritable: true },
          { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data: concatBytes([
          u8Buf(0),
          u16LE(20),  // swap_fee_bps
          u16LE(10),  // perp_fee_bps
          u8Buf(5),   // max_leverage_x
          u16LE(800), // maintenance_margin_bps
          u16LE(250), // liquidation_bounty_bps
        ]),
      },
    ]);
    results.transactions.push(tx);
  }

  // 2. InitAndFaucet (Tag 1) — 3 calls = 30,000 Test-USDC for seeding 3 deep markets + smoke trades
  for (let i = 0; i < 3; i++) {
    const tx = await sendAndConfirm(payer, `InitAndFaucet_${i + 1}`, [
      {
        programId,
        keys: [
          { pubkey: payer.pubkey, isSigner: true, isWritable: true },
          { pubkey: userPda.pubkey, isSigner: false, isWritable: true },
          { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data: concatBytes([u8Buf(1), u64LE(10_000_000_000)]),
      },
    ]);
    results.transactions.push(tx);
  }

  // 3. Seed 3 realistic live Dec 2026 markets (Tag 2: CreateMarket)
  const marketSpecs = [
    {
      market_id: 0,
      symbol: `SOL-${solStrike}-DEC15`,
      question: `Will SOL trade >= $${solStrike}.00 by Dec 15, 2026 23:59 UTC?`,
      asset_code: 0,
      strike_usd: solStrike,
      spot_usd: solSpot,
      initial_l0_e6: 10_000_000_000, // $10,000 L0
      initial_prob_e9: 460_000_000,  // 46.0% (~6% OTM 11d call)
    },
    {
      market_id: 1,
      symbol: `BTC-${(btcStrike / 1000).toFixed(1).replace(/\.0$/, "")}K-DEC15`,
      question: `Will BTC trade >= $${btcStrike.toLocaleString("en-US")} by Dec 15, 2026 23:59 UTC?`,
      asset_code: 1,
      strike_usd: btcStrike,
      spot_usd: btcSpot,
      initial_l0_e6: 10_000_000_000,
      initial_prob_e9: 440_000_000,  // 44.0%
    },
    {
      market_id: 2,
      symbol: `ETH-${ethStrike}-DEC15`,
      question: `Will ETH trade >= $${ethStrike.toLocaleString("en-US")} by Dec 15, 2026 23:59 UTC?`,
      asset_code: 2,
      strike_usd: ethStrike,
      spot_usd: ethSpot,
      initial_l0_e6: 10_000_000_000,
      initial_prob_e9: 450_000_000,  // 45.0%
    },
  ];

  for (const m of marketSpecs) {
    const marketPda = findPda([Buffer.from("market"), u64LE(m.market_id)], programId);
    const spotPda = findPda([Buffer.from("spot"), marketPda.pubkey, payer.pubkey], programId);
    const tx = await sendAndConfirm(payer, `CreateMarket_${m.symbol}`, [
      {
        programId,
        keys: [
          { pubkey: payer.pubkey, isSigner: true, isWritable: true },
          { pubkey: configPda.pubkey, isSigner: false, isWritable: true },
          { pubkey: userPda.pubkey, isSigner: false, isWritable: true },
          { pubkey: marketPda.pubkey, isSigner: false, isWritable: true },
          { pubkey: spotPda.pubkey, isSigner: false, isWritable: true },
          { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data: concatBytes([
          u8Buf(2),
          u64LE(m.market_id),
          padStr(m.symbol, 16),
          padStr(m.question, 96),
          u8Buf(m.asset_code),
          u64LE(Math.round(m.strike_usd * 1e6)),
          i64LE(expiryTs),
          i64LE(3600),
          u64LE(m.initial_l0_e6),
          u64LE(m.initial_prob_e9),
        ]),
      },
    ]);
    results.transactions.push(tx);
    results.markets.push({
      market_id: m.market_id,
      symbol: m.symbol,
      question: m.question,
      asset_code: m.asset_code,
      strike_usd: m.strike_usd,
      live_spot_usd: m.spot_usd,
      expiry_ts: expiryTs,
      market_pda: marketPda.b58,
      create_tx: tx.sig,
    });
  }

  // 4. Smoke transactions on Market 0 (SOL): SwapSpot Buy YES, SwapSpot Sell YES, OpenOrModifyPerp 5x, CrankFundingAndOracle
  const m0Pda = findPda([Buffer.from("market"), u64LE(0)], programId);
  const m0Spot = findPda([Buffer.from("spot"), m0Pda.pubkey, payer.pubkey], programId);
  const m0Perp = findPda([Buffer.from("perp"), m0Pda.pubkey, payer.pubkey], programId);

  // SwapSpot Buy YES ($250)
  results.transactions.push(
    await sendAndConfirm(payer, "SwapSpot_BuyYES_250USDC", [
      {
        programId,
        keys: [
          { pubkey: payer.pubkey, isSigner: true, isWritable: true },
          { pubkey: configPda.pubkey, isSigner: false, isWritable: true },
          { pubkey: userPda.pubkey, isSigner: false, isWritable: true },
          { pubkey: m0Pda.pubkey, isSigner: false, isWritable: true },
          { pubkey: m0Spot.pubkey, isSigner: false, isWritable: true },
          { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data: concatBytes([u8Buf(3), u8Buf(1), u8Buf(0), u64LE(250_000_000), u64LE(250_000_000)]),
      },
    ])
  );

  // SwapSpot Sell YES (100 shares — O(1) closed form)
  results.transactions.push(
    await sendAndConfirm(payer, "SwapSpot_SellYES_100Shares", [
      {
        programId,
        keys: [
          { pubkey: payer.pubkey, isSigner: true, isWritable: true },
          { pubkey: configPda.pubkey, isSigner: false, isWritable: true },
          { pubkey: userPda.pubkey, isSigner: false, isWritable: true },
          { pubkey: m0Pda.pubkey, isSigner: false, isWritable: true },
          { pubkey: m0Spot.pubkey, isSigner: false, isWritable: true },
          { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data: concatBytes([u8Buf(3), u8Buf(0), u8Buf(0), u64LE(100_000_000), u64LE(30_000_000)]),
      },
    ])
  );

  // OpenOrModifyPerp (5x Long YES, $100 collateral = 500 binary contracts)
  results.transactions.push(
    await sendAndConfirm(payer, "OpenPerp_5xLong_100USDC", [
      {
        programId,
        keys: [
          { pubkey: payer.pubkey, isSigner: true, isWritable: true },
          { pubkey: configPda.pubkey, isSigner: false, isWritable: true },
          { pubkey: userPda.pubkey, isSigner: false, isWritable: true },
          { pubkey: m0Pda.pubkey, isSigner: false, isWritable: true },
          { pubkey: m0Perp.pubkey, isSigner: false, isWritable: true },
          { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data: concatBytes([u8Buf(6), u8Buf(0), u64LE(100_000_000), u32LE(50_000)]),
      },
    ])
  );

  // CrankFundingAndOracle (push live Coinbase SOL spot telemetry)
  results.transactions.push(
    await sendAndConfirm(payer, "CrankFundingAndOracle_SOL", [
      {
        programId,
        keys: [
          { pubkey: payer.pubkey, isSigner: true, isWritable: true },
          { pubkey: m0Pda.pubkey, isSigner: false, isWritable: true },
        ],
        data: concatBytes([u8Buf(8), u64LE(Math.round(solSpot * 1e6)), u64LE(465_000_000)]),
      },
    ])
  );

  // Verify on-chain account byte sizes & tags directly via RPC
  const verifyAcct = async (name, b58, expectedLen, expectedTag) => {
    const info = await rpc("getAccountInfo", [b58, { encoding: "base64", commitment: "confirmed" }]);
    const raw = Buffer.from(info.value.data[0], "base64");
    const tag = raw.subarray(0, 8).toString("ascii");
    if (raw.length !== expectedLen || tag !== expectedTag) {
      throw new Error(`Account ${name} mismatch: len=${raw.length} (exp ${expectedLen}), tag=${tag}`);
    }
    return { len: raw.length, tag, owner: info.value.owner };
  };

  results.verified_accounts = {
    ProtocolConfig: await verifyAcct("ProtocolConfig", configPda.b58, 66, "PPMCFG01"),
    UserAccount: await verifyAcct("UserAccount", userPda.b58, 73, "PPMUSR01"),
    Market0: await verifyAcct("Market0", m0Pda.b58, 355, "PPMMKT01"),
    SpotPosition0: await verifyAcct("SpotPosition0", m0Spot.b58, 97, "PPMSPT01"),
    PerpPosition0: await verifyAcct("PerpPosition0", m0Perp.b58, 123, "PPMPRP01"),
  };

  console.log(JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
