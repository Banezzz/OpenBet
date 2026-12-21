#!/usr/bin/env bash
#
# OpenBet Solana v1 hardened deployment script.
#
# Builds the SBF artifact with `--no-default-features` (excluding the test
# oracle), deploys it, verifies the on-chain program account via JSON-RPC,
# computes the SHA-256 of the deployed `.so`, writes a confirmed deployment
# receipt, and hands it to `web/scripts/sync-solana-deployment.mjs`.
#
# Security invariants enforced here (see solana/SPEC.md §1):
#   - every cluster uses its own program keypair: the shared default
#     `solana/target/deploy/openbet_solana-keypair.json` is refused on
#     devnet/mainnet-beta so a programId can never be reused across clusters;
#   - mainnet-beta deployments are finalized (`--final`) so ProgramData has no
#     upgrade authority.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

SOLANA_BIN="${SOLANA_BIN:-solana}"
KEYGEN_BIN="${KEYGEN_BIN:-solana-keygen}"
CARGO_BIN="${CARGO_BIN:-cargo}"
NODE_BIN="${NODE_BIN:-node}"

CLUSTER=""
RPC_URL=""
PROGRAM_KEYPAIR=""
SO_PATH=""
FINALIZE=0

usage() {
  cat <<'EOF'
Usage: solana/scripts/deploy-solana.sh --cluster <localnet|devnet|mainnet-beta> [options]

Builds, deploys, verifies, and receipt-syncs the OpenBet Solana v1 program.

Required:
  --cluster <name>           Solana cluster: localnet | devnet | mainnet-beta

Options:
  --rpc-url <url>            RPC endpoint (defaults: localnet http://127.0.0.1:8899,
                             devnet https://api.devnet.solana.com,
                             mainnet-beta https://api.mainnet-beta.solana.com)
  --program-keypair <path>   Cluster-specific program keypair
                             (default: solana/deploy-keys/openbet-<cluster>-keypair.json;
                             the shared solana/target/deploy/openbet_solana-keypair.json is
                             refused on devnet/mainnet-beta)
  --so <path>                SBF program artifact
                             (default: solana/target/deploy/openbet_solana.so)
  --final                    Finalize the deployment (mandatory on mainnet-beta):
                             clears the upgrade authority so ProgramData is immutable
  -h, --help                 Show this help

Environment:
  ALLOW_UPGRADEABLE_NON_MAINNET=true  Explicitly allow a non-final mainnet-beta deploy.
                                       The on-chain program stays upgradeable and
                                       sync-solana-deployment.mjs will refuse to publish
                                       its receipt until it is finalized.
  SKIP_BUILD=true            Reuse an existing SBF artifact instead of running cargo build-sbf.
  SKIP_SYNC=true             Write the receipt without invoking sync-solana-deployment.mjs.
  RECEIPT_PATH=<path>        Override solana/target/deploy/receipt-<cluster>.json.
  SOLANA_BIN / KEYGEN_BIN / CARGO_BIN / NODE_BIN  Override tool binaries.

Receipt output:
  solana/target/deploy/receipt-<cluster>.json containing
  { cluster, programId, deploymentSignature, slot, executable, dataLen,
    upgradeAuthority, genesisHash, binarySha256, deployedAt }
  and then runs `node web/scripts/sync-solana-deployment.mjs --receipt <path>`.
EOF
}

die() {
  echo "deploy-solana: $*" >&2
  exit 1
}

require_value() {
  if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
    die "$1 requires a value"
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --cluster)
      require_value "$@"
      CLUSTER="$2"
      shift 2
      ;;
    --cluster=*)
      CLUSTER="${1#*=}"
      shift
      ;;
    --rpc-url)
      require_value "$@"
      RPC_URL="$2"
      shift 2
      ;;
    --rpc-url=*)
      RPC_URL="${1#*=}"
      shift
      ;;
    --program-keypair)
      require_value "$@"
      PROGRAM_KEYPAIR="$2"
      shift 2
      ;;
    --program-keypair=*)
      PROGRAM_KEYPAIR="${1#*=}"
      shift
      ;;
    --so)
      require_value "$@"
      SO_PATH="$2"
      shift 2
      ;;
    --so=*)
      SO_PATH="${1#*=}"
      shift
      ;;
    --final)
      FINALIZE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1 (run with --help for usage)"
      ;;
  esac
done

if [ -z "$CLUSTER" ]; then
  usage >&2
  die "--cluster is required (localnet | devnet | mainnet-beta)"
fi

case "$CLUSTER" in
  localnet)
    DEFAULT_RPC_URL="http://127.0.0.1:8899"
    ;;
  devnet)
    DEFAULT_RPC_URL="https://api.devnet.solana.com"
    ;;
  mainnet-beta)
    DEFAULT_RPC_URL="https://api.mainnet-beta.solana.com"
    ;;
  *)
    die "unsupported cluster: '$CLUSTER' (expected localnet, devnet, or mainnet-beta)"
    ;;
esac

RPC_URL="${RPC_URL:-$DEFAULT_RPC_URL}"

if [ "$CLUSTER" = "mainnet-beta" ] && [ "$FINALIZE" -ne 1 ] && [ "${ALLOW_UPGRADEABLE_NON_MAINNET:-false}" != "true" ]; then
  die "--final is mandatory on mainnet-beta (openbet programs are immutable; override only for staged rollouts with ALLOW_UPGRADEABLE_NON_MAINNET=true)"
fi
if [ "$CLUSTER" = "mainnet-beta" ] && [ "$FINALIZE" -ne 1 ]; then
  echo "deploy-solana: WARNING: ALLOW_UPGRADEABLE_NON_MAINNET=true on mainnet-beta: the deployed program will stay upgradeable and its receipt cannot be synced until finalized." >&2
fi

for tool in "$NODE_BIN"; do
  command -v "$tool" >/dev/null 2>&1 || die "required tool not found: $tool"
done
if [ "${SKIP_BUILD:-false}" != "true" ]; then
  command -v "$CARGO_BIN" >/dev/null 2>&1 || die "required tool not found: $CARGO_BIN (cargo build-sbf)"
fi
command -v "$SOLANA_BIN" >/dev/null 2>&1 || die "required tool not found: $SOLANA_BIN (Agave CLI)"

# Canonicalise an existing (or not-yet-existing) path so keypair comparisons
# cannot be bypassed with `..` segments or symlinks.
canonical_path() {
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const p = process.argv[1];
    try { process.stdout.write(fs.realpathSync(p)); }
    catch { process.stdout.write(path.resolve(p)); }
  ' "$1"
}

resolve_repo_relative() {
  local candidate="$1"
  case "$candidate" in
    /*) printf '%s' "$candidate" ;;
    *)
      if [ -e "$candidate" ]; then
        printf '%s' "$(cd "$(dirname "$candidate")" && pwd)/$(basename "$candidate")"
      else
        canonical_path "$REPO_ROOT/$candidate"
      fi
      ;;
  esac
}

SHARED_DEFAULT_KEYPAIR="$REPO_ROOT/solana/target/deploy/openbet_solana-keypair.json"
if [ -z "$PROGRAM_KEYPAIR" ]; then
  PROGRAM_KEYPAIR="$REPO_ROOT/solana/deploy-keys/openbet-${CLUSTER}-keypair.json"
else
  PROGRAM_KEYPAIR="$(resolve_repo_relative "$PROGRAM_KEYPAIR")"
fi

SHARED_KEYPAIR_CANON="$(canonical_path "$SHARED_DEFAULT_KEYPAIR")"
PROGRAM_KEYPAIR_CANON="$(canonical_path "$PROGRAM_KEYPAIR")"
PROGRAM_KEYPAIR_DIR="$(dirname "$PROGRAM_KEYPAIR_CANON")"
SHARED_KEYPAIR_DIR="$(dirname "$SHARED_KEYPAIR_CANON")"

if [ "$CLUSTER" != "localnet" ]; then
  if [ "$PROGRAM_KEYPAIR_CANON" = "$SHARED_KEYPAIR_CANON" ] || [ "$PROGRAM_KEYPAIR_DIR" = "$SHARED_KEYPAIR_DIR" ]; then
    die "refusing to deploy to $CLUSTER with the shared default program keypair ($PROGRAM_KEYPAIR_CANON): each cluster must use a distinct program keypair, e.g. solana/deploy-keys/openbet-${CLUSTER}-keypair.json, so programId is never reused across clusters"
  fi
fi

if [ ! -f "$PROGRAM_KEYPAIR_CANON" ]; then
  if [ "$CLUSTER" = "localnet" ]; then
    mkdir -p "$(dirname "$PROGRAM_KEYPAIR_CANON")"
    echo "deploy-solana: generating disposable localnet program keypair at $PROGRAM_KEYPAIR_CANON"
    "$KEYGEN_BIN" new --no-bip39-passphrase --silent --outfile "$PROGRAM_KEYPAIR_CANON" \
      || die "failed to generate localnet program keypair"
  else
    die "program keypair not found: $PROGRAM_KEYPAIR_CANON (create a cluster-specific keypair with: solana-keygen new --no-bip39-passphrase -o $PROGRAM_KEYPAIR_CANON)"
  fi
fi
PROGRAM_KEYPAIR="$PROGRAM_KEYPAIR_CANON"

if [ -z "$SO_PATH" ]; then
  SO_PATH="$REPO_ROOT/solana/target/deploy/openbet_solana.so"
else
  SO_PATH="$(resolve_repo_relative "$SO_PATH")"
fi

# ---------------------------------------------------------------------------
# 1. Build the SBF artifact without the `test-oracle` feature.
# ---------------------------------------------------------------------------
if [ "${SKIP_BUILD:-false}" != "true" ]; then
  echo "deploy-solana: building openbet-solana (cargo build-sbf --no-default-features)"
  (
    cd "$REPO_ROOT"
    "$CARGO_BIN" build-sbf \
      --manifest-path solana/programs/openbet-solana/Cargo.toml \
      --no-default-features
  )
fi

if [ ! -f "$SO_PATH" ]; then
  die "SBF artifact not found: $SO_PATH (expected from cargo build-sbf --manifest-path solana/programs/openbet-solana/Cargo.toml --no-default-features)"
fi

if command -v "$KEYGEN_BIN" >/dev/null 2>&1; then
  KEYPAIR_PUBKEY="$("$KEYGEN_BIN" pubkey "$PROGRAM_KEYPAIR")"
else
  KEYPAIR_PUBKEY="$("$SOLANA_BIN" address -k "$PROGRAM_KEYPAIR")"
fi
[ -n "$KEYPAIR_PUBKEY" ] || die "unable to derive the program id from $PROGRAM_KEYPAIR"

# ---------------------------------------------------------------------------
# 2. JSON helpers (node is already required for the receipt sync step).
# ---------------------------------------------------------------------------
json_eval() {
  # $1: static JS expression evaluated with `data` bound to the parsed JSON.
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const expr = process.argv[1];
    const raw = fs.readFileSync(0, "utf8");
    const data = raw.trim().length === 0 ? null : JSON.parse(raw);
    const value = new Function("data", `return (${expr});`)(data);
    if (value === null || value === undefined) process.stdout.write("");
    else if (typeof value === "object") process.stdout.write(JSON.stringify(value));
    else process.stdout.write(String(value));
  ' "$1"
}

rpc_call() {
  # $1: JSON-RPC method, $2: params array JSON. Prints the raw JSON response.
  local method="$1"
  local params_json="${2:-[]}"
  local payload response
  payload="$("$NODE_BIN" -e 'process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: process.argv[1], params: JSON.parse(process.argv[2]) }))' "$method" "$params_json")"
  if command -v curl >/dev/null 2>&1; then
    response="$(curl -fsS --max-time 60 -H "Content-Type: application/json" -d "$payload" "$RPC_URL")" \
      || die "JSON-RPC $method request failed for $RPC_URL"
  else
    response="$("$NODE_BIN" -e '
      const [url, body] = process.argv.slice(1);
      fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body })
        .then(async (r) => {
          if (!r.ok) { console.error("HTTP " + r.status); process.exit(1); }
          process.stdout.write(await r.text());
        })
        .catch((e) => { console.error(e.message); process.exit(1); });
    ' "$RPC_URL" "$payload")" || die "JSON-RPC $method request failed for $RPC_URL"
  fi
  if [ "$(printf '%s' "$response" | json_eval 'data && data.error ? "error" : "ok"')" != "ok" ]; then
    die "JSON-RPC $method returned an error: $response"
  fi
  printf '%s' "$response"
}

sha256_of_file() {
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const crypto = require("node:crypto");
    process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
  ' "$1"
}

# ---------------------------------------------------------------------------
# 3. Deploy the program.
# ---------------------------------------------------------------------------
DEPLOY_ARGS=(program deploy "$SO_PATH" --program-keypair "$PROGRAM_KEYPAIR" --url "$RPC_URL" --output json)
if [ "$FINALIZE" -eq 1 ]; then
  DEPLOY_ARGS+=(--final)
fi

echo "deploy-solana: deploying $SO_PATH to $CLUSTER ($RPC_URL)"
DEPLOY_JSON="$("$SOLANA_BIN" "${DEPLOY_ARGS[@]}")"

PROGRAM_ID="$(printf '%s' "$DEPLOY_JSON" | json_eval 'data?.programId ?? (Array.isArray(data) ? data[0]?.programId : "") ?? ""')"
DEPLOY_SIGNATURE="$(printf '%s' "$DEPLOY_JSON" | json_eval 'data?.signature ?? (Array.isArray(data) ? data[0]?.signature : "") ?? ""')"

[ -n "$PROGRAM_ID" ] || die "solana program deploy did not return a programId (output: $DEPLOY_JSON)"
if [ "$PROGRAM_ID" != "$KEYPAIR_PUBKEY" ]; then
  die "deployed programId $PROGRAM_ID does not match the program keypair $KEYPAIR_PUBKEY"
fi
[ -n "$DEPLOY_SIGNATURE" ] || die "solana program deploy did not return a deployment signature"
if [ "$PROGRAM_ID" = "11111111111111111111111111111111" ]; then
  die "refusing to continue with the System Program id as the programId"
fi

# ---------------------------------------------------------------------------
# 4. Verify the on-chain program account and collect the receipt fields.
# ---------------------------------------------------------------------------
SHOW_JSON="$("$SOLANA_BIN" program show "$PROGRAM_ID" --url "$RPC_URL" --output json)"

UPGRADE_AUTHORITY="$(printf '%s' "$SHOW_JSON" | json_eval '(() => { const e = Array.isArray(data) ? data[0] : data; const a = e?.authority ?? e?.upgradeAuthority ?? null; if (a === null || a === undefined) return ""; const s = String(a).trim(); return s.toLowerCase() === "none" ? "" : s; })()')"
SLOT="$(printf '%s' "$SHOW_JSON" | json_eval '(() => { const e = Array.isArray(data) ? data[0] : data; return Number(e?.lastDeployedInSlot ?? e?.slot ?? 0) || 0; })()')"
DATA_LEN="$(printf '%s' "$SHOW_JSON" | json_eval '(() => { const e = Array.isArray(data) ? data[0] : data; return Number(e?.dataLen ?? e?.data_len ?? 0) || 0; })()')"

GENESIS_HASH="$(rpc_call getGenesisHash '[]' | json_eval 'data?.result ?? ""')"
[ -n "$GENESIS_HASH" ] || die "getGenesisHash returned an empty result for $RPC_URL"

ACCOUNT_JSON="$(rpc_call getAccountInfo "[\"$PROGRAM_ID\", {\"encoding\": \"base64\"}]")"
EXECUTABLE="$(printf '%s' "$ACCOUNT_JSON" | json_eval 'data?.result?.value?.executable === true ? "true" : "false"')"
[ "$EXECUTABLE" = "true" ] || die "program account $PROGRAM_ID is not executable on $CLUSTER"

if [ -z "$DATA_LEN" ] || [ "$DATA_LEN" = "0" ]; then
  DATA_LEN="$(printf '%s' "$ACCOUNT_JSON" | json_eval 'Number(data?.result?.value?.space ?? 0) || 0')"
fi
[ "$DATA_LEN" != "0" ] || die "unable to determine the deployed program data length for $PROGRAM_ID"
[ "$SLOT" != "0" ] || die "unable to determine the deployment slot for $PROGRAM_ID (solana program show returned no slot)"

if [ "$CLUSTER" = "mainnet-beta" ] && [ -n "$UPGRADE_AUTHORITY" ]; then
  echo "deploy-solana: WARNING: $PROGRAM_ID still has upgrade authority $UPGRADE_AUTHORITY on mainnet-beta; the receipt will be refused by the sync step until the program is finalized." >&2
fi

BINARY_SHA256="$(sha256_of_file "$SO_PATH")"
DEPLOYED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
RECEIPT_PATH="${RECEIPT_PATH:-$REPO_ROOT/solana/target/deploy/receipt-${CLUSTER}.json}"
mkdir -p "$(dirname "$RECEIPT_PATH")"

CLUSTER="$CLUSTER" \
PROGRAM_ID="$PROGRAM_ID" \
DEPLOY_SIGNATURE="$DEPLOY_SIGNATURE" \
SLOT="$SLOT" \
DATA_LEN="$DATA_LEN" \
UPGRADE_AUTHORITY="$UPGRADE_AUTHORITY" \
GENESIS_HASH="$GENESIS_HASH" \
BINARY_SHA256="$BINARY_SHA256" \
DEPLOYED_AT="$DEPLOYED_AT" \
RECEIPT_PATH="$RECEIPT_PATH" \
"$NODE_BIN" -e '
  const fs = require("node:fs");
  const env = process.env;
  const authority = env.UPGRADE_AUTHORITY.trim();
  const receipt = {
    cluster: env.CLUSTER,
    programId: env.PROGRAM_ID,
    deploymentSignature: env.DEPLOY_SIGNATURE,
    slot: Number(env.SLOT),
    executable: true,
    dataLen: Number(env.DATA_LEN),
    upgradeAuthority: authority.length === 0 || authority.toLowerCase() === "none" ? null : authority,
    genesisHash: env.GENESIS_HASH,
    binarySha256: env.BINARY_SHA256,
    deployedAt: env.DEPLOYED_AT,
  };
  const target = env.RECEIPT_PATH;
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, target);
'

echo "deploy-solana: wrote confirmed receipt $RECEIPT_PATH"

# ---------------------------------------------------------------------------
# 5. Sync the receipt into deployments/solana-<cluster>.json and the registry.
# ---------------------------------------------------------------------------
if [ "${SKIP_SYNC:-false}" = "true" ]; then
  exit 0
fi

SYNC_STATUS=0
"$NODE_BIN" "$REPO_ROOT/web/scripts/sync-solana-deployment.mjs" \
  --repo-root "$REPO_ROOT" \
  --receipt "$RECEIPT_PATH" || SYNC_STATUS=$?

if [ "$SYNC_STATUS" -ne 0 ]; then
  echo "deploy-solana: receipt written to $RECEIPT_PATH but sync-solana-deployment failed (exit $SYNC_STATUS)." >&2
  if [ "$CLUSTER" = "mainnet-beta" ] && [ -n "$UPGRADE_AUTHORITY" ]; then
    echo "deploy-solana: finalize with: solana program set-upgrade-authority $PROGRAM_ID --final --url $RPC_URL" >&2
    echo "deploy-solana: then re-run: node web/scripts/sync-solana-deployment.mjs --receipt $RECEIPT_PATH" >&2
  fi
  exit "$SYNC_STATUS"
fi
