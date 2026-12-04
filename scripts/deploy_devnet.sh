#!/usr/bin/env bash
set -euo pipefail

# ============================================================================
# PulsePM — 1-Command Solana Devnet Deploy, Seed, Keeper Crank & SDK/App Sync
# ============================================================================
# Prerequisites:
#   1. Fund deployer pubkey (7ouQNZxVsktdw43UoPdaoafnMAkeEyxuBcHhcHGKCHgv)
#      with >= 0.8 Devnet SOL via https://faucet.solana.com/
#   2. Ensure compiled SBF binary exists at program/target/deploy/pulse_pm.so
#   3. Run: ./scripts/deploy_devnet.sh
# ============================================================================

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RPC_URL="${RPC_URL:-https://api.devnet.solana.com}"
DEPLOYER_KEYPAIR="${DEPLOYER_KEYPAIR:-/tmp/pulsepm_devnet_deployer.json}"
PROGRAM_KEYPAIR="${PROGRAM_KEYPAIR:-/tmp/pulsepm_program_keypair.json}"
SO_FILE="${SO_FILE:-$ROOT_DIR/program/target/deploy/pulse_pm.so}"
MIN_SOL="0.8"

echo "========================================================================"
echo "PulsePM Devnet 1-Command Deployment Pipeline"
echo "========================================================================"

if [[ ! -f "$SO_FILE" ]]; then
  echo "[ERROR] Compiled SBF binary not found: $SO_FILE"
  echo "        Run: (cd program && cargo-build-sbf)"
  exit 1
fi

if [[ ! -f "$DEPLOYER_KEYPAIR" ]]; then
  echo "[ERROR] Deployer keypair not found: $DEPLOYER_KEYPAIR"
  exit 1
fi

if [[ ! -f "$PROGRAM_KEYPAIR" ]]; then
  echo "[ERROR] Program keypair not found: $PROGRAM_KEYPAIR"
  exit 1
fi

DEPLOYER_PUBKEY="$(solana-keygen pubkey "$DEPLOYER_KEYPAIR")"
PROGRAM_ID="$(solana-keygen pubkey "$PROGRAM_KEYPAIR")"
SO_BYTES="$(wc -c < "$SO_FILE" | tr -d '[:space:]')"
SO_SHA256="$(shasum -a 256 "$SO_FILE" | awk '{print $1}')"

echo "[1/6] Checking Devnet SOL balance..."
echo "      Deployer : $DEPLOYER_PUBKEY"
echo "      Program  : $PROGRAM_ID"
echo "      Binary   : $SO_FILE ($SO_BYTES bytes, sha256=$SO_SHA256)"

BALANCE_RAW="$(solana balance "$DEPLOYER_PUBKEY" --url "$RPC_URL" | awk '{print $1}')"
echo "      Balance  : $BALANCE_RAW SOL (required >= $MIN_SOL SOL)"

IS_ENOUGH="$(node -e "console.log(Number(process.argv[1]) >= Number(process.argv[2]) ? 'yes' : 'no')" "$BALANCE_RAW" "$MIN_SOL")"
if [[ "$IS_ENOUGH" != "yes" ]]; then
  echo "[BLOCKED] Insufficient Devnet SOL ($BALANCE_RAW < $MIN_SOL SOL)."
  echo "          Fund $DEPLOYER_PUBKEY at https://faucet.solana.com/ (~1.5 Devnet SOL)"
  echo "          and re-run: ./scripts/deploy_devnet.sh"
  exit 1
fi

echo ""
echo "[2/6] Deploying pulse_pm.so to Solana Devnet..."
solana program deploy \
  --url "$RPC_URL" \
  --keypair "$DEPLOYER_KEYPAIR" \
  --program-id "$PROGRAM_KEYPAIR" \
  "$SO_FILE"

echo ""
echo "[3/6] Seeding ProtocolConfig + 3 Live Markets + Smoke Trades on Devnet..."
SEED_JSON_FILE="$(mktemp)"
trap 'rm -f "$SEED_JSON_FILE"' EXIT

RPC_URL="$RPC_URL" \
PROGRAM_ID="$PROGRAM_ID" \
KEYPAIR_PATH="$DEPLOYER_KEYPAIR" \
  node "$ROOT_DIR/program/scripts/seed_and_smoke.mjs" | tee "$SEED_JSON_FILE"

echo ""
echo "[4/6] Running Permissionless Keeper Crank (--once) on Devnet..."
node "$ROOT_DIR/keeper/dist/index.js" \
  --once \
  --rpc "$RPC_URL" \
  --program "$PROGRAM_ID" \
  --keypair "$DEPLOYER_KEYPAIR"

echo ""
echo "[5/6] Wiring live DEVNET_PROGRAM_ID into sdk/src/config.ts & rebuilding sdk/keeper/app..."
node -e '
const fs = require("node:fs");
const cfgPath = process.argv[1];
const pid = process.argv[2];
let src = fs.readFileSync(cfgPath, "utf8");
const re = /export const DEVNET_PROGRAM_ID\s*=\s*[^;]+;/;
if (!re.test(src)) {
  throw new Error("Could not find DEVNET_PROGRAM_ID in " + cfgPath);
}
src = src.replace(re, `export const DEVNET_PROGRAM_ID = \x27${pid}\x27;`);
fs.writeFileSync(cfgPath, src, "utf8");
console.log("Updated DEVNET_PROGRAM_ID ->", pid);
' "$ROOT_DIR/sdk/src/config.ts" "$PROGRAM_ID"

(cd "$ROOT_DIR/sdk" && npm run build)
(cd "$ROOT_DIR/keeper" && npm run build)
(cd "$ROOT_DIR/app" && npm run build)

echo ""
echo "[6/6] Writing live Devnet metadata & Explorer receipt links to deployed_devnet.json..."
node -e '
const fs = require("node:fs");
const outPath = process.argv[1];
const seedPath = process.argv[2];
const programId = process.argv[3];
const deployerPubkey = process.argv[4];
const soSha256 = process.argv[5];
const soBytes = Number(process.argv[6]);
const rpcUrl = process.argv[7];

const seed = JSON.parse(fs.readFileSync(seedPath, "utf8"));
const explorerAddr = (a) => `https://explorer.solana.com/address/${a}?cluster=devnet`;
const explorerTx = (s) => `https://explorer.solana.com/tx/${s}?cluster=devnet`;

const measuredCu = {};
for (const tx of seed.transactions || []) {
  if (tx.cu !== null && tx.cu !== undefined) {
    measuredCu[tx.label] = tx.cu;
  }
}

const payload = {
  project: "PulsePM",
  cluster: "devnet",
  rpc_url: rpcUrl,
  status: "deployed_live_devnet",
  deployed_at_utc: new Date().toISOString(),
  program_id: programId,
  explorer_program_url: explorerAddr(programId),
  deployer_pubkey: deployerPubkey,
  config_pda: seed.config_pda,
  explorer_config_url: explorerAddr(seed.config_pda),
  so_path: "program/target/deploy/pulse_pm.so",
  so_sha256: soSha256,
  so_bytes: soBytes,
  live_spot_usd: seed.live_spot_usd,
  verified_accounts: seed.verified_accounts,
  measured_sbf_cu: measuredCu,
  markets: (seed.markets || []).map((m) => ({
    ...m,
    explorer_market_url: explorerAddr(m.market_pda),
    explorer_create_tx_url: explorerTx(m.create_tx),
  })),
  transactions: (seed.transactions || []).map((tx) => ({
    label: tx.label,
    signature: tx.sig,
    compute_units: tx.cu,
    slot: tx.slot,
    explorer_url: explorerTx(tx.sig),
  })),
};

fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
console.log("Wrote live Devnet receipts ->", outPath);
' "$ROOT_DIR/deployed_devnet.json" "$SEED_JSON_FILE" "$PROGRAM_ID" "$DEPLOYER_PUBKEY" "$SO_SHA256" "$SO_BYTES" "$RPC_URL"

echo ""
echo "========================================================================"
echo "SUCCESS! PulsePM is LIVE on Solana Devnet."
echo "Program Explorer: https://explorer.solana.com/address/$PROGRAM_ID?cluster=devnet"
echo "Receipts saved  : $ROOT_DIR/deployed_devnet.json"
echo "========================================================================"
