#!/usr/bin/env bash
set -euo pipefail

# ============================================================================
# PulsePM v2 — 1-Command Solana Devnet Deploy, 4-Market Seed, Keeper v2,
#              4-Package Rebuild & Public HTTPS Actions v2.2+ Verification
# ============================================================================
# Prerequisites:
#   1. Fund deployer pubkey (7ouQNZxVsktdw43UoPdaoafnMAkeEyxuBcHhcHGKCHgv)
#      with >= 2.2 Devnet SOL (recommended 2.5–3.0 Devnet SOL) via
#      https://faucet.solana.com/
#   2. Ensure compiled SBF binary exists at program/target/deploy/pulse_pm.so
#      (<= 327,680 bytes / 320 KB ceiling)
#   3. Optional: export ACTIONS_PUBLIC_URL="https://<your-actions-worker>"
#   4. Run: ./scripts/deploy_devnet.sh
# ============================================================================

export PATH="$HOME/.local/share/solana/install/active_release/bin:$HOME/.cargo/bin:$PATH"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RPC_URL="${RPC_URL:-https://api.devnet.solana.com}"
DEPLOYER_KEYPAIR="${DEPLOYER_KEYPAIR:-/tmp/pulsepm_devnet_deployer.json}"
PROGRAM_KEYPAIR="${PROGRAM_KEYPAIR:-/tmp/pulsepm_program_keypair.json}"
SO_FILE="${SO_FILE:-$ROOT_DIR/program/target/deploy/pulse_pm.so}"
ACTIONS_PUBLIC_URL="${ACTIONS_PUBLIC_URL:-}"
MIN_SOL="2.2"
MAX_SO_BYTES="327680"

echo "========================================================================"
echo "PulsePM v2 Solana Devnet 1-Command Deployment Pipeline"
echo "========================================================================"

if [[ ! -f "$SO_FILE" ]]; then
  echo "[ERROR] Compiled SBF binary not found: $SO_FILE" >&2
  echo "        Run: (cd program && cargo-build-sbf)" >&2
  exit 1
fi

if [[ ! -f "$DEPLOYER_KEYPAIR" ]]; then
  echo "[ERROR] Deployer keypair not found: $DEPLOYER_KEYPAIR" >&2
  exit 1
fi

if [[ ! -f "$PROGRAM_KEYPAIR" ]]; then
  echo "[ERROR] Program keypair not found: $PROGRAM_KEYPAIR" >&2
  exit 1
fi

# ----------------------------------------------------------------------------
# Step 1: Preflight Security Hygiene, Binary Size Ceiling, Offline Tests & SOL
# ----------------------------------------------------------------------------
echo "[1/7] Running preflight hygiene, binary ceiling, offline tests & SOL balance check..."

if grep -rnE 'f32|f64|unwrap\(|expect\(|panic!|unsafe' "$ROOT_DIR/program/src/" >/dev/null 2>&1; then
  echo "[ERROR] Static hygiene check FAILED in program/src/ (found forbidden float/panic/unsafe token)." >&2
  grep -rnE 'f32|f64|unwrap\(|expect\(|panic!|unsafe' "$ROOT_DIR/program/src/" >&2
  exit 1
fi
echo "      Static hygiene (program/src/): 0 forbidden hits [PASS]"

SO_BYTES="$(wc -c < "$SO_FILE" | tr -d '[:space:]')"
SO_SHA256="$(shasum -a 256 "$SO_FILE" | awk '{print $1}')"
if (( SO_BYTES > MAX_SO_BYTES )); then
  echo "[ERROR] pulse_pm.so exceeds 320 KB ceiling ($SO_BYTES > $MAX_SO_BYTES bytes)." >&2
  exit 1
fi
RENT_INFO="$(solana rent "$SO_BYTES" 2>/dev/null | tr '\n' ' ' || echo "rent-exempt check unavailable")"
echo "      Binary   : $SO_FILE ($SO_BYTES / $MAX_SO_BYTES bytes, sha256=$SO_SHA256)"
echo "      Est Rent : $RENT_INFO"

echo "      Running OFFLINE_TESTS=1 preflight suites (sdk, actions, keeper)..."
(cd "$ROOT_DIR/sdk" && OFFLINE_TESTS=1 npm test >/dev/null)
echo "        • sdk     OFFLINE_TESTS=1 [PASS]"
(cd "$ROOT_DIR/actions" && OFFLINE_TESTS=1 npm test >/dev/null)
echo "        • actions OFFLINE_TESTS=1 [PASS]"
(cd "$ROOT_DIR/keeper" && OFFLINE_TESTS=1 npm test >/dev/null)
echo "        • keeper  OFFLINE_TESTS=1 [PASS]"

DEPLOYER_PUBKEY="$(solana-keygen pubkey "$DEPLOYER_KEYPAIR")"
PROGRAM_ID="$(solana-keygen pubkey "$PROGRAM_KEYPAIR")"
BALANCE_RAW="$(solana balance "$DEPLOYER_PUBKEY" --url "$RPC_URL" | awk '{print $1}')"
echo "      Deployer : $DEPLOYER_PUBKEY"
echo "      Program  : $PROGRAM_ID"
echo "      Balance  : $BALANCE_RAW SOL (required >= $MIN_SOL SOL; recommended 2.5–3.0 Devnet SOL)"

IS_ENOUGH="$(node -e "console.log(Number(process.argv[1]) >= Number(process.argv[2]) ? 'yes' : 'no')" "$BALANCE_RAW" "$MIN_SOL")"
if [[ "$IS_ENOUGH" != "yes" ]]; then
  echo "[BLOCKED] Insufficient Devnet SOL ($BALANCE_RAW < $MIN_SOL SOL)." >&2
  echo "          Empirical pulse_pm.so ($SO_BYTES B) rent + deploy buffer + 4-market seeding + keeper txs" >&2
  echo "          require >= $MIN_SOL Devnet SOL (recommended 2.5–3.0 Devnet SOL)." >&2
  echo "          Fund $DEPLOYER_PUBKEY at https://faucet.solana.com/ and re-run ./scripts/deploy_devnet.sh" >&2
  exit 1
fi

# ----------------------------------------------------------------------------
# Step 2: Deploy SBF Program to Solana Devnet
# ----------------------------------------------------------------------------
echo ""
echo "[2/7] Deploying pulse_pm.so to Solana Devnet..."
solana program deploy \
  --url "$RPC_URL" \
  --keypair "$DEPLOYER_KEYPAIR" \
  --program-id "$PROGRAM_KEYPAIR" \
  "$SO_FILE"

# ----------------------------------------------------------------------------
# Step 3: Wire Live DEVNET_PROGRAM_ID & Rebuild ALL 4 Packages
# ----------------------------------------------------------------------------
echo ""
echo "[3/7] Wiring live DEVNET_PROGRAM_ID into sdk/src/config.ts & actions/wrangler.toml, rebuilding sdk, actions, keeper, app..."
node -e '
const fs = require("node:fs");
const [cfgPath, wranglerPath, pid] = process.argv.slice(1);

let src = fs.readFileSync(cfgPath, "utf8");
const re = /export const DEVNET_PROGRAM_ID\s*=\s*[^;]+;/;
if (!re.test(src)) {
  throw new Error("Could not find DEVNET_PROGRAM_ID in " + cfgPath);
}
src = src.replace(re, `export const DEVNET_PROGRAM_ID = \x27${pid}\x27;`);
fs.writeFileSync(cfgPath, src, "utf8");
console.log("      Updated sdk/src/config.ts DEVNET_PROGRAM_ID ->", pid);

let toml = fs.readFileSync(wranglerPath, "utf8");
const tomlRe = /^PULSEPM_PROGRAM_ID\s*=\s*"[^"]*"/m;
if (!tomlRe.test(toml)) {
  throw new Error("Could not find PULSEPM_PROGRAM_ID in " + wranglerPath);
}
toml = toml.replace(tomlRe, `PULSEPM_PROGRAM_ID = "${pid}"`);
fs.writeFileSync(wranglerPath, toml, "utf8");
console.log("      Updated actions/wrangler.toml PULSEPM_PROGRAM_ID ->", pid);
' "$ROOT_DIR/sdk/src/config.ts" "$ROOT_DIR/actions/wrangler.toml" "$PROGRAM_ID"

(cd "$ROOT_DIR/sdk" && npm run build)
(cd "$ROOT_DIR/actions" && npm run build)
(cd "$ROOT_DIR/keeper" && npm run build)
if [[ -n "$ACTIONS_PUBLIC_URL" ]]; then
  (cd "$ROOT_DIR/app" && VITE_ACTIONS_BASE_URL="$ACTIONS_PUBLIC_URL" npm run build)
else
  (cd "$ROOT_DIR/app" && npm run build)
fi

# ----------------------------------------------------------------------------
# Step 4: Seed All 4 v2 Showcase Markets (incl. Live Pyth Market #3)
# ----------------------------------------------------------------------------
echo ""
echo "[4/7] Seeding ProtocolConfig + 4 v2 Showcase Markets (incl. Live Pyth Market #3) on Devnet..."
SEED_JSON_FILE="$(mktemp)"
KEEPER_JSON_FILE="$(mktemp)"
OVERSIZED_BODY_FILE=""
trap 'rm -f "$SEED_JSON_FILE" "$KEEPER_JSON_FILE" "$OVERSIZED_BODY_FILE"' EXIT

node "$ROOT_DIR/program/scripts/seed_and_smoke.mjs" \
  --mode devnet \
  --rpc "$RPC_URL" \
  --program "$PROGRAM_ID" \
  --keypair "$DEPLOYER_KEYPAIR" \
  --out "$SEED_JSON_FILE" >/dev/null

# ----------------------------------------------------------------------------
# Step 5: Run Permissionless Keeper v2 (--once --json) on Devnet
# ----------------------------------------------------------------------------
echo ""
echo "[5/7] Running Permissionless Keeper v2 (--once --json) on Devnet..."
node "$ROOT_DIR/keeper/dist/index.js" \
  --once \
  --json \
  --rpc "$RPC_URL" \
  --program "$PROGRAM_ID" \
  --keypair "$DEPLOYER_KEYPAIR" > "$KEEPER_JSON_FILE"

# ----------------------------------------------------------------------------
# Step 6: Optional Public HTTPS Actions v2.2+ Live Smoke Check (GET + POST + 413)
#         Strictly gated on ACTIONS_PUBLIC_URL so pre-wrangler deploy runs never deadlock.
# ----------------------------------------------------------------------------
ACTIONS_SMOKE_STATUS="skipped_no_public_url"
if [[ -n "$ACTIONS_PUBLIC_URL" ]]; then
  echo ""
  echo "[6/7] Verifying live Public HTTPS Solana Actions v2.2+ origin ($ACTIONS_PUBLIC_URL)..."
  BASE_URL="${ACTIONS_PUBLIC_URL%/}"

  ACTIONS_JSON_RESP="$(curl -fsS -D - "${BASE_URL}/actions.json")"
  printf '%s' "$ACTIONS_JSON_RESP" | grep -qi "x-action-version: 2.2"
  printf '%s' "$ACTIONS_JSON_RESP" | grep -qi "x-blockchain-ids: solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
  printf '%s' "$ACTIONS_JSON_RESP" | grep -qi "access-control-allow-origin: \*"
  printf '%s' "$ACTIONS_JSON_RESP" | grep -q '"/api/actions/\*"'
  printf '%s' "$ACTIONS_JSON_RESP" | grep -q '"/trade"'
  printf '%s' "$ACTIONS_JSON_RESP" | grep -q '"/trade/\*"'
  echo "      GET /actions.json [PASS]"

  GET_TRADE_RESP="$(curl -fsS -D - "${BASE_URL}/api/actions/trade?market=0&mode=perp&dir=long&lev=5&usd=200")"
  printf '%s' "$GET_TRADE_RESP" | grep -qi "x-action-version: 2.2"
  printf '%s' "$GET_TRADE_RESP" | grep -qi "x-blockchain-ids: solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
  printf '%s' "$GET_TRADE_RESP" | grep -qi "access-control-allow-origin: \*"
  printf '%s' "$GET_TRADE_RESP" | grep -qE '"type"\s*:\s*"action"'
  echo "      GET /api/actions/trade?market=0&mode=perp&dir=long&lev=5&usd=200 [PASS]"

  POST_TRADE_RESP="$(curl -fsS -X POST "${BASE_URL}/api/actions/trade?market=0&mode=perp&dir=long&lev=5&usd=200" \
    -H "Content-Type: application/json" \
    -d "{\"account\":\"$DEPLOYER_PUBKEY\"}")"
  printf '%s' "$POST_TRADE_RESP" | grep -qE '"type"\s*:\s*"transaction"'
  echo "      POST /api/actions/trade?market=0&mode=perp&dir=long&lev=5&usd=200 [PASS]"

  OVERSIZED_BODY_FILE="$(mktemp)"
  node -e 'process.stdout.write(JSON.stringify({ account: process.argv[1], pad: "A".repeat(17000) }))' \
    "$DEPLOYER_PUBKEY" > "$OVERSIZED_BODY_FILE"
  OVERSIZED_HTTP_CODE="$(curl -sS -o /dev/null -w "%{http_code}" -X POST \
    "${BASE_URL}/api/actions/trade?market=0&mode=perp&dir=long&lev=5&usd=200" \
    -H "Content-Type: application/json" \
    --data-binary @"$OVERSIZED_BODY_FILE")"
  if [[ "$OVERSIZED_HTTP_CODE" != "413" ]]; then
    echo "[ERROR] Expected HTTP 413 for >16 KB POST to ${BASE_URL}/api/actions/trade, got HTTP ${OVERSIZED_HTTP_CODE}" >&2
    exit 1
  fi
  echo "      POST /api/actions/trade (>16 KB payload guard -> HTTP 413) [PASS]"

  ACTIONS_SMOKE_STATUS="verified_live_https"
else
  echo ""
  echo "[6/7] Skipping public HTTPS Actions smoke check (ACTIONS_PUBLIC_URL unset; deploy actions/ via wrangler first, then re-verify with ACTIONS_PUBLIC_URL)."
fi

# ----------------------------------------------------------------------------
# Step 7: Non-Destructive Merge of Local Agave 4.4.2 + Live Devnet Receipts
# ----------------------------------------------------------------------------
echo ""
echo "[7/7] Merging live Devnet receipts into deployed_devnet.json (preserving all existing top-level audit keys)..."
node -e '
const fs = require("node:fs");
const [
  outPath,
  seedPath,
  keeperPath,
  programId,
  deployerPubkey,
  soSha256,
  soBytesRaw,
  rpcUrl,
  actionsUrl,
  actionsStatus,
] = process.argv.slice(1);

const soBytes = Number(soBytesRaw);
const seed = JSON.parse(fs.readFileSync(seedPath, "utf8"));
const keeper = JSON.parse(fs.readFileSync(keeperPath, "utf8"));

let prev = {};
if (fs.existsSync(outPath)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(outPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      prev = parsed;
    }
  } catch {
    prev = {};
  }
}
const existingLocalAgave = prev.local_agave_sbf_e2e ?? prev.local_agave_e2e_verified ?? null;

const explorerAddr = (a) => `https://explorer.solana.com/address/${a}?cluster=devnet`;
const explorerTx = (s) => `https://explorer.solana.com/tx/${s}?cluster=devnet`;

const devnetMeasuredCu = {};
for (const tx of seed.transactions || []) {
  if (tx.cu !== null && tx.cu !== undefined) {
    devnetMeasuredCu[tx.label] = tx.cu;
  }
}

const liveDevnetReceipts = {
  cluster: "devnet",
  rpc_url: rpcUrl,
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
  measured_devnet_cu: devnetMeasuredCu,
  pyth_settlement_proof: seed.pyth_settlement_proof ?? null,
  events_summary: seed.events_summary ?? null,
  markets: (seed.markets || []).map((m) => ({
    ...m,
    explorer_market_url: explorerAddr(m.market_pda),
    explorer_create_tx_url: m.create_tx ? explorerTx(m.create_tx) : null,
    explorer_pyth_settlement_tx_url: m.pyth_settlement_tx ? explorerTx(m.pyth_settlement_tx) : null,
  })),
  transactions: (seed.transactions || []).map((tx) => ({
    label: tx.label,
    tag: tx.tag,
    signature: tx.sig,
    compute_units: tx.cu,
    slot: tx.slot,
    events_count: tx.eventsCount ?? 0,
    explorer_url: explorerTx(tx.sig),
  })),
  keeper_cycle: {
    on_chain_now_ts: keeper.onChainNowTs,
    markets_scanned: keeper.marketsScanned,
    cranks_submitted: keeper.cranksSubmitted,
    pyth_resolutions: keeper.pythResolutions,
    partial_liquidations: keeper.partialLiquidations,
    full_liquidations: keeper.fullLiquidations,
    loser_sweeps: keeper.loserSweeps,
    adl_executions: keeper.adlExecutions,
    events_decoded: keeper.eventsDecoded,
    realized_bounty_usdc: keeper.realizedBountyUsdc,
    adl_active_after_cycle: keeper.adlActiveAfterCycle,
    pending_pyth_settlements: keeper.pendingPythSettlements ?? [],
    transactions: (keeper.transactions || []).map((tx) => ({
      ...tx,
      explorer_url: explorerTx(tx.signature),
    })),
  },
  actions_public_url: actionsUrl || null,
  actions_smoke_status: actionsStatus,
};

const txReceiptsMap = {};
for (const tx of liveDevnetReceipts.transactions) {
  txReceiptsMap[tx.label] = tx.signature;
}

const prevDevnetDeployment =
  prev.devnet_deployment && typeof prev.devnet_deployment === "object" && !Array.isArray(prev.devnet_deployment)
    ? prev.devnet_deployment
    : {};

const updatedDevnetDeployment = {
  ...prevDevnetDeployment,
  cluster: "devnet",
  rpc_url: rpcUrl,
  status: "deployed_live_devnet",
  deployed_at_utc: liveDevnetReceipts.deployed_at_utc,
  program_id: programId,
  explorer_program_url: liveDevnetReceipts.explorer_program_url,
  deployer_pubkey: deployerPubkey,
  config_pda: seed.config_pda,
  explorer_config_url: liveDevnetReceipts.explorer_config_url,
  so_path: "program/target/deploy/pulse_pm.so",
  so_sha256: soSha256,
  so_bytes: soBytes,
  min_deployer_sol_required: prevDevnetDeployment.min_deployer_sol_required ?? 2.2,
  recommended_deployer_sol: prevDevnetDeployment.recommended_deployer_sol ?? 3.0,
  actions_public_url: actionsUrl || prevDevnetDeployment.actions_public_url || null,
  actions_smoke_status: actionsStatus,
  markets_seeded: liveDevnetReceipts.markets.map((m) => ({
    market_id: m.market_id,
    symbol: m.symbol,
    market_pda: m.market_pda,
    create_tx: m.create_tx,
    pyth_settlement_tx: m.pyth_settlement_tx,
  })),
  tx_receipts: txReceiptsMap,
};

const payload = {
  ...prev,
  project: prev.project ?? "PulsePM v2",
  version: prev.version ?? "2.0.0-pass2-hardened",
  mainnet_funds_at_risk_usd: prev.mainnet_funds_at_risk_usd ?? 0.0,
  program_artifact:
    prev.program_artifact && typeof prev.program_artifact === "object"
      ? {
          ...prev.program_artifact,
          so_path: prev.program_artifact.so_path ?? "program/target/deploy/pulse_pm.so",
          so_bytes: soBytes,
          so_sha256: soSha256,
        }
      : {
          so_path: "program/target/deploy/pulse_pm.so",
          so_bytes: soBytes,
          max_so_bytes_ceiling: 327680,
          so_sha256: soSha256,
        },
  ...(prev.verified_v2_abi !== undefined ? { verified_v2_abi: prev.verified_v2_abi } : {}),
  local_agave_sbf_e2e: existingLocalAgave,
  devnet_deployment: updatedDevnetDeployment,
  live_devnet_receipts: liveDevnetReceipts,
  ...(prev.commands !== undefined ? { commands: prev.commands } : {}),
};

fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
console.log("      Merged live Devnet receipts (preserved all existing top-level keys) ->", outPath);
' \
  "$ROOT_DIR/deployed_devnet.json" \
  "$SEED_JSON_FILE" \
  "$KEEPER_JSON_FILE" \
  "$PROGRAM_ID" \
  "$DEPLOYER_PUBKEY" \
  "$SO_SHA256" \
  "$SO_BYTES" \
  "$RPC_URL" \
  "$ACTIONS_PUBLIC_URL" \
  "$ACTIONS_SMOKE_STATUS"

echo ""
echo "========================================================================"
echo "SUCCESS! PulsePM v2 is LIVE on Solana Devnet."
echo "Program Explorer: https://explorer.solana.com/address/$PROGRAM_ID?cluster=devnet"
echo "Receipts saved  : $ROOT_DIR/deployed_devnet.json"
echo "========================================================================"
