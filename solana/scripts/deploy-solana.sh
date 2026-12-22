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
#     upgrade authority;
#   - the RPC genesis hash is cryptographically bound to the selected cluster
#     (mainnet-beta / devnet official genesis hashes; localnet must not be a
#     public cluster).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

SOLANA_BIN="${SOLANA_BIN:-solana}"
KEYGEN_BIN="${KEYGEN_BIN:-solana-keygen}"
CARGO_BIN="${CARGO_BIN:-cargo}"
NODE_BIN="${NODE_BIN:-node}"

MAINNET_BETA_GENESIS_HASH="5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
DEVNET_GENESIS_HASH="EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"

CLUSTER=""
RPC_URL=""
PROGRAM_KEYPAIR=""
SO_PATH=""
SO_PATH_REQUESTED=0
FINALIZE=0
REFRESH_RECEIPT=0
REFRESH_PROGRAM_ID=""
REFRESH_DEPLOYMENT_SIGNATURE=""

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
  --refresh-receipt          Refresh an existing RECEIPT_PATH JSON from live on-chain
                             state (ProgramData + getGenesisHash) without deploying,
                             then run sync-solana-deployment.mjs. Requires --cluster;
                             when RECEIPT_PATH does not exist yet, pass --program-id,
                             --deployment-signature, and --so to bootstrap it after an
                             interrupted deploy. Does not require --program-keypair,
                             cargo build-sbf, or solana program deploy.
  --program-id <pubkey>      With --refresh-receipt when RECEIPT_PATH does not exist:
                             program id used to bootstrap the receipt
  --deployment-signature <sig>
                             With --refresh-receipt when RECEIPT_PATH does not exist:
                             deployment signature used to bootstrap the receipt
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
      SO_PATH_REQUESTED=1
      shift 2
      ;;
    --so=*)
      SO_PATH="${1#*=}"
      SO_PATH_REQUESTED=1
      shift
      ;;
    --program-id)
      require_value "$@"
      REFRESH_PROGRAM_ID="$2"
      shift 2
      ;;
    --program-id=*)
      REFRESH_PROGRAM_ID="${1#*=}"
      shift
      ;;
    --deployment-signature)
      require_value "$@"
      REFRESH_DEPLOYMENT_SIGNATURE="$2"
      shift 2
      ;;
    --deployment-signature=*)
      REFRESH_DEPLOYMENT_SIGNATURE="${1#*=}"
      shift
      ;;
    --final)
      FINALIZE=1
      shift
      ;;
    --refresh-receipt)
      REFRESH_RECEIPT=1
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

if [ "$REFRESH_RECEIPT" -ne 1 ]; then
  if [ "$CLUSTER" = "mainnet-beta" ] && [ "$FINALIZE" -ne 1 ] && [ "${ALLOW_UPGRADEABLE_NON_MAINNET:-false}" != "true" ]; then
    die "--final is mandatory on mainnet-beta (openbet programs are immutable; override only for staged rollouts with ALLOW_UPGRADEABLE_NON_MAINNET=true)"
  fi
  if [ "$CLUSTER" = "mainnet-beta" ] && [ "$FINALIZE" -ne 1 ]; then
    echo "deploy-solana: WARNING: ALLOW_UPGRADEABLE_NON_MAINNET=true on mainnet-beta: the deployed program will stay upgradeable and its receipt cannot be synced until finalized." >&2
  fi
fi

for tool in "$NODE_BIN"; do
  command -v "$tool" >/dev/null 2>&1 || die "required tool not found: $tool"
done
if [ "$REFRESH_RECEIPT" -ne 1 ]; then
  if [ "${SKIP_BUILD:-false}" != "true" ]; then
    command -v "$CARGO_BIN" >/dev/null 2>&1 || die "required tool not found: $CARGO_BIN (cargo build-sbf)"
  fi
  command -v "$SOLANA_BIN" >/dev/null 2>&1 || die "required tool not found: $SOLANA_BIN (Agave CLI)"
fi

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

# ---------------------------------------------------------------------------
# JSON / RPC helpers (node is already required for the receipt sync step).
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

redact_rpc_url() {
  # Strips credentials, query strings, fragments, and non-root path segments
  # before an RPC URL is ever written to stdout/stderr.
  "$NODE_BIN" -e '
    const raw = process.argv[1] ?? "";
    try {
      const url = new URL(raw);
      if (!url.protocol || !url.host) throw new Error("not a hierarchical URL");
      const path = url.pathname && url.pathname !== "/" ? "/<redacted>" : "";
      process.stdout.write(`${url.protocol}//${url.host}${path}`);
    } catch {
      process.stdout.write(raw.replace(/[?#].*$/, ""));
    }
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
      || die "JSON-RPC $method request failed for $(redact_rpc_url "$RPC_URL")"
  else
    response="$("$NODE_BIN" -e '
      const [url, body] = process.argv.slice(1);
      fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body })
        .then(async (r) => {
          if (!r.ok) { console.error("HTTP " + r.status); process.exit(1); }
          process.stdout.write(await r.text());
        })
        .catch((e) => { console.error(e.message); process.exit(1); });
    ' "$RPC_URL" "$payload")" || die "JSON-RPC $method request failed for $(redact_rpc_url "$RPC_URL")"
  fi
  if [ "$(printf '%s' "$response" | json_eval 'data && data.error ? "error" : "ok"')" != "ok" ]; then
    die "JSON-RPC $method returned an error: $response"
  fi
  printf '%s' "$response"
}

rpc_get_account_info_confirmed() {
  # $1: account pubkey. Uses `confirmed` commitment because a fresh deploy is
  # visible at confirmed while finalized lags behind, and retries `value: null`
  # up to 5 times before returning the last (null) response.
  local pubkey="$1"
  local attempt response has_value
  for attempt in 1 2 3 4 5 6; do
    response="$(rpc_call getAccountInfo "[\"$pubkey\", {\"encoding\": \"base64\", \"commitment\": \"confirmed\"}]")"
    has_value="$(printf '%s' "$response" | json_eval 'data?.result?.value !== null && data?.result?.value !== undefined ? "true" : "false"')"
    if [ "$has_value" = "true" ]; then
      printf '%s' "$response"
      return 0
    fi
    if [ "$attempt" -lt 6 ]; then
      sleep 1
    fi
  done
  printf '%s' "$response"
}

sha256_of_file() {
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const crypto = require("node:crypto");
    process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
  ' "$1"
}

# Decodes a `getAccountInfo` response for the program account. When the program
# is owned by BPFLoaderUpgradeable and its state tag is UpgradeableLoaderState::Program
# (2), emits the 32-byte ProgramData address at bytes 4..36.
decode_program_account_json() {
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    const encodeBase58 = (bytes) => {
      let zeros = 0;
      while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
      const digits = [];
      for (let i = zeros; i < bytes.length; i += 1) {
        let carry = bytes[i];
        for (let j = 0; j < digits.length; j += 1) {
          carry += digits[j] << 8;
          digits[j] = carry % 58;
          carry = (carry / 58) | 0;
        }
        while (carry > 0) {
          digits.push(carry % 58);
          carry = (carry / 58) | 0;
        }
      }
      let out = "";
      for (let i = 0; i < zeros; i += 1) out += "1";
      for (let i = digits.length - 1; i >= 0; i -= 1) out += ALPHABET[digits[i]];
      return out;
    };
    const raw = fs.readFileSync(0, "utf8");
    const parsed = raw.trim().length === 0 ? null : JSON.parse(raw);
    const value = parsed?.result?.value ?? null;
    const out = {
      exists: value !== null && value !== undefined,
      executable: value?.executable === true,
      owner: typeof value?.owner === "string" ? value.owner : "",
      space: Number(value?.space ?? 0) || 0,
      programDataAddress: "",
    };
    if (out.exists) {
      let bytes = null;
      if (Array.isArray(value.data) && typeof value.data[0] === "string") {
        bytes = Buffer.from(value.data[0], "base64");
      } else if (typeof value.data === "string") {
        bytes = Buffer.from(value.data, "base64");
      }
      if (
        bytes &&
        out.owner === "BPFLoaderUpgradeab1e11111111111111111111111" &&
        bytes.length >= 36 &&
        bytes.readUInt32LE(0) === 2
      ) {
        out.programDataAddress = encodeBase58(new Uint8Array(bytes.subarray(4, 36)));
      }
    }
    process.stdout.write(JSON.stringify(out));
  '
}

# Decodes a `getAccountInfo` response for an UpgradeableLoaderState::ProgramData
# account: u32LE(0) === 3, u64LE(4..12) = deployment slot, byte[12] = Option tag
# (0 = None, 1 = Some(pubkey at bytes 13..45)), dataLen = space or buffer length.
decode_program_data_json() {
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    const encodeBase58 = (bytes) => {
      let zeros = 0;
      while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
      const digits = [];
      for (let i = zeros; i < bytes.length; i += 1) {
        let carry = bytes[i];
        for (let j = 0; j < digits.length; j += 1) {
          carry += digits[j] << 8;
          digits[j] = carry % 58;
          carry = (carry / 58) | 0;
        }
        while (carry > 0) {
          digits.push(carry % 58);
          carry = (carry / 58) | 0;
        }
      }
      let out = "";
      for (let i = 0; i < zeros; i += 1) out += "1";
      for (let i = digits.length - 1; i >= 0; i -= 1) out += ALPHABET[digits[i]];
      return out;
    };
    const raw = fs.readFileSync(0, "utf8");
    const parsed = raw.trim().length === 0 ? null : JSON.parse(raw);
    const value = parsed?.result?.value ?? null;
    const out = {
      exists: value !== null && value !== undefined,
      owner: typeof value?.owner === "string" ? value.owner : "",
      space: Number(value?.space ?? 0) || 0,
      stateTag: -1,
      slot: "0",
      authority: "",
      dataLen: 0,
      error: "",
    };
    if (out.exists) {
      let bytes = null;
      if (Array.isArray(value.data) && typeof value.data[0] === "string") {
        bytes = Buffer.from(value.data[0], "base64");
      } else if (typeof value.data === "string") {
        bytes = Buffer.from(value.data, "base64");
      }
      if (!bytes || bytes.length < 4) {
        out.error = "account data is too short for an UpgradeableLoaderState tag";
      } else {
        out.stateTag = bytes.readUInt32LE(0);
        if (out.stateTag === 3) {
          if (bytes.length < 13) {
            out.error = "ProgramData header is truncated (need at least 13 bytes)";
          } else {
            out.slot = bytes.readBigUInt64LE(4).toString();
            const optionTag = bytes[12];
            if (optionTag === 0) {
              out.authority = "";
            } else if (optionTag === 1) {
              if (bytes.length < 45) {
                out.error = "ProgramData upgrade authority pubkey is truncated (need 45 bytes)";
              } else {
                out.authority = encodeBase58(new Uint8Array(bytes.subarray(13, 45)));
              }
            } else {
              out.error = `invalid ProgramData upgrade authority option tag: ${optionTag}`;
            }
            out.dataLen = out.space > 0 ? out.space : bytes.length;
          }
        }
      }
    }
    process.stdout.write(JSON.stringify(out));
  '
}

check_genesis_binding() {
  local genesis="$1"
  case "$CLUSTER" in
    mainnet-beta)
      if [ "$genesis" != "$MAINNET_BETA_GENESIS_HASH" ]; then
        die "mainnet-beta receipt genesisHash must equal $MAINNET_BETA_GENESIS_HASH (getGenesisHash returned $genesis for $(redact_rpc_url "$RPC_URL"))"
      fi
      ;;
    devnet)
      if [ "$genesis" != "$DEVNET_GENESIS_HASH" ]; then
        die "devnet receipt genesisHash must equal $DEVNET_GENESIS_HASH (getGenesisHash returned $genesis for $(redact_rpc_url "$RPC_URL"))"
      fi
      ;;
    localnet)
      if [ "$genesis" = "$MAINNET_BETA_GENESIS_HASH" ] || [ "$genesis" = "$DEVNET_GENESIS_HASH" ]; then
        die "localnet genesisHash must not equal a public cluster genesis hash (getGenesisHash returned $genesis for $(redact_rpc_url "$RPC_URL")); refusing to mislabel mainnet-beta/devnet as localnet"
      fi
      ;;
  esac
}

# Queries live on-chain state (genesis hash, program account, ProgramData) and
# sets GENESIS_HASH, SLOT, UPGRADE_AUTHORITY, and DATA_LEN. ProgramData is
# authoritative whenever it can be read; `solana program show` (SHOW_JSON, may
# be empty in --refresh-receipt mode) is only a fallback.
verify_onchain_program() {
  GENESIS_HASH="$(rpc_call getGenesisHash '[]' | json_eval 'data?.result ?? ""')"
  [ -n "$GENESIS_HASH" ] || die "getGenesisHash returned an empty result for $(redact_rpc_url "$RPC_URL")"
  check_genesis_binding "$GENESIS_HASH"

  local show_authority=""
  local show_slot="0"
  local show_data_len="0"
  local show_pd_addr=""
  if [ -n "$SHOW_JSON" ]; then
    show_authority="$(printf '%s' "$SHOW_JSON" | json_eval '(() => { const e = Array.isArray(data) ? data[0] : data; const a = e?.authority ?? e?.programAuthority ?? e?.upgradeAuthority ?? null; if (a === null || a === undefined) return ""; const s = String(a).trim(); return s.toLowerCase() === "none" ? "" : s; })()')"
    show_slot="$(printf '%s' "$SHOW_JSON" | json_eval '(() => { const e = Array.isArray(data) ? data[0] : data; return Number(e?.lastDeploySlot ?? e?.last_deploy_slot ?? e?.lastDeployedInSlot ?? e?.slot ?? 0) || 0; })()')"
    show_data_len="$(printf '%s' "$SHOW_JSON" | json_eval '(() => { const e = Array.isArray(data) ? data[0] : data; return Number(e?.dataLen ?? e?.data_len ?? 0) || 0; })()')"
    show_pd_addr="$(printf '%s' "$SHOW_JSON" | json_eval '(() => { const e = Array.isArray(data) ? data[0] : data; const a = e?.programdataAddress ?? e?.programDataAddress ?? e?.programdata_address ?? ""; return a === null || a === undefined ? "" : String(a).trim(); })()')"
  fi

  local account_json account_summary account_space onchain_pd_addr
  account_json="$(rpc_get_account_info_confirmed "$PROGRAM_ID")"
  account_summary="$(printf '%s' "$account_json" | decode_program_account_json)"
  local account_executable
  account_executable="$(printf '%s' "$account_summary" | json_eval 'data?.executable === true ? "true" : "false"')"
  [ "$account_executable" = "true" ] || die "program account $PROGRAM_ID is not executable on $CLUSTER"
  account_space="$(printf '%s' "$account_summary" | json_eval 'Number(data?.space ?? 0) || 0')"
  onchain_pd_addr="$(printf '%s' "$account_summary" | json_eval 'data?.programDataAddress ?? ""')"

  SLOT="$show_slot"
  UPGRADE_AUTHORITY="$show_authority"
  DATA_LEN="$show_data_len"

  local pd_addr="$onchain_pd_addr"
  if [ -z "$pd_addr" ]; then
    pd_addr="$show_pd_addr"
  fi
  if [ -n "$pd_addr" ]; then
    local pd_json pd_summary pd_exists pd_error pd_state_tag pd_slot pd_authority pd_data_len
    pd_json="$(rpc_get_account_info_confirmed "$pd_addr")"
    pd_summary="$(printf '%s' "$pd_json" | decode_program_data_json)"
    pd_exists="$(printf '%s' "$pd_summary" | json_eval 'data?.exists === true ? "true" : "false"')"
    if [ "$pd_exists" = "true" ]; then
      pd_error="$(printf '%s' "$pd_summary" | json_eval 'data?.error ?? ""')"
      [ -z "$pd_error" ] || die "invalid ProgramData account $pd_addr for $PROGRAM_ID: $pd_error"
      pd_state_tag="$(printf '%s' "$pd_summary" | json_eval 'Number(data?.stateTag ?? -1)')"
      [ "$pd_state_tag" = "3" ] || die "ProgramData account $pd_addr for $PROGRAM_ID has unexpected state tag $pd_state_tag"
      pd_slot="$(printf '%s' "$pd_summary" | json_eval 'data?.slot ?? "0"')"
      pd_authority="$(printf '%s' "$pd_summary" | json_eval 'data?.authority ?? ""')"
      pd_data_len="$(printf '%s' "$pd_summary" | json_eval 'Number(data?.dataLen ?? 0) || 0')"
      if [ -n "$pd_slot" ] && [ "$pd_slot" != "0" ]; then
        SLOT="$pd_slot"
      fi
      UPGRADE_AUTHORITY="$pd_authority"
      if [ "$pd_data_len" != "0" ]; then
        DATA_LEN="$pd_data_len"
      fi
    fi
  fi

  if [ -z "$DATA_LEN" ] || [ "$DATA_LEN" = "0" ]; then
    DATA_LEN="$account_space"
  fi
  [ "$DATA_LEN" != "0" ] || die "unable to determine the deployed program data length for $PROGRAM_ID"
  [ "$SLOT" != "0" ] || die "unable to determine the deployment slot for $PROGRAM_ID (ProgramData and solana program show returned no slot)"

  if [ "$CLUSTER" = "mainnet-beta" ] && [ -n "$UPGRADE_AUTHORITY" ]; then
    echo "deploy-solana: WARNING: $PROGRAM_ID still has upgrade authority $UPGRADE_AUTHORITY on mainnet-beta; the receipt will be refused by the sync step until the program is finalized." >&2
  fi
}

write_receipt_json() {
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
}

RECEIPT_PATH="${RECEIPT_PATH:-$REPO_ROOT/solana/target/deploy/receipt-${CLUSTER}.json}"

if [ "$REFRESH_RECEIPT" -eq 1 ]; then
  # -------------------------------------------------------------------------
  # Refresh an existing receipt (or bootstrap one from explicit deploy flags)
  # from live on-chain state (no deploy/build).
  # -------------------------------------------------------------------------
  if [ -f "$RECEIPT_PATH" ]; then
    EXISTING_RECEIPT_JSON="$(cat "$RECEIPT_PATH")"
    PROGRAM_ID="$(printf '%s' "$EXISTING_RECEIPT_JSON" | json_eval 'typeof data?.programId === "string" ? data.programId : ""')"
    DEPLOY_SIGNATURE="$(printf '%s' "$EXISTING_RECEIPT_JSON" | json_eval 'typeof data?.deploymentSignature === "string" ? data.deploymentSignature : ""')"
    BINARY_SHA256="$(printf '%s' "$EXISTING_RECEIPT_JSON" | json_eval 'typeof data?.binarySha256 === "string" ? data.binarySha256 : ""')"
    DEPLOYED_AT="$(printf '%s' "$EXISTING_RECEIPT_JSON" | json_eval 'typeof data?.deployedAt === "string" ? data.deployedAt : ""')"
    EXISTING_CLUSTER="$(printf '%s' "$EXISTING_RECEIPT_JSON" | json_eval 'typeof data?.cluster === "string" ? data.cluster : ""')"

    [ -n "$PROGRAM_ID" ] || die "existing receipt $RECEIPT_PATH is missing programId"
    [ -n "$DEPLOY_SIGNATURE" ] || die "existing receipt $RECEIPT_PATH is missing deploymentSignature"
    if [ -n "$EXISTING_CLUSTER" ] && [ "$EXISTING_CLUSTER" != "$CLUSTER" ]; then
      die "cluster mismatch: --cluster $CLUSTER but existing receipt $RECEIPT_PATH says $EXISTING_CLUSTER"
    fi
  else
    if [ -z "$REFRESH_PROGRAM_ID" ] && [ -z "$REFRESH_DEPLOYMENT_SIGNATURE" ] && [ "$SO_PATH_REQUESTED" -ne 1 ]; then
      die "--refresh-receipt requires an existing receipt file: $RECEIPT_PATH (or pass --program-id, --deployment-signature, and --so to bootstrap one after an interrupted deploy)"
    fi
    [ -n "$REFRESH_PROGRAM_ID" ] || die "--refresh-receipt without an existing receipt requires --program-id <PUBKEY>"
    [ -n "$REFRESH_DEPLOYMENT_SIGNATURE" ] || die "--refresh-receipt without an existing receipt requires --deployment-signature <SIG>"
    [ "$SO_PATH_REQUESTED" -eq 1 ] || die "--refresh-receipt without an existing receipt requires --so <path> to compute binarySha256"
    PROGRAM_ID="$REFRESH_PROGRAM_ID"
    DEPLOY_SIGNATURE="$REFRESH_DEPLOYMENT_SIGNATURE"
    BINARY_SHA256=""
    DEPLOYED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  fi

  if [ "$PROGRAM_ID" = "11111111111111111111111111111111" ]; then
    die "refusing to refresh a receipt whose programId is the System Program id"
  fi

  if [ "$SO_PATH_REQUESTED" -eq 1 ]; then
    SO_PATH="$(resolve_repo_relative "$SO_PATH")"
    [ -f "$SO_PATH" ] || die "SBF artifact not found: $SO_PATH (--refresh-receipt --so expects an existing file)"
    BINARY_SHA256="$(sha256_of_file "$SO_PATH")"
  fi

  [ -n "$BINARY_SHA256" ] || die "receipt is missing binarySha256 (pass --so <path> to compute it)"
  [ -n "$DEPLOYED_AT" ] || die "receipt is missing deployedAt"

  SHOW_JSON=""
  if command -v "$SOLANA_BIN" >/dev/null 2>&1; then
    SHOW_JSON="$("$SOLANA_BIN" program show "$PROGRAM_ID" --url "$RPC_URL" --output json 2>/dev/null || true)"
    if [ -n "$SHOW_JSON" ] && ! printf '%s' "$SHOW_JSON" | "$NODE_BIN" -e 'const fs = require("node:fs"); JSON.parse(fs.readFileSync(0, "utf8"));' >/dev/null 2>&1; then
      SHOW_JSON=""
    fi
  fi

  verify_onchain_program
  write_receipt_json
  echo "deploy-solana: refreshed receipt $RECEIPT_PATH from live on-chain state"
else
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

  # -------------------------------------------------------------------------
  # 1. Build the SBF artifact without the `test-oracle` feature.
  # -------------------------------------------------------------------------
  if [ "${SKIP_BUILD:-false}" != "true" ]; then
    BUILD_ARGS=(build-sbf --manifest-path solana/programs/openbet-solana/Cargo.toml --no-default-features)
    if [ "$CLUSTER" = "devnet" ]; then
      BUILD_ARGS+=(--features devnet-mints)
    fi
    echo "deploy-solana: building openbet-solana (cargo ${BUILD_ARGS[*]})"
    (
      cd "$REPO_ROOT"
      "$CARGO_BIN" "${BUILD_ARGS[@]}"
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

  # -------------------------------------------------------------------------
  # 2. Deploy the program.
  # -------------------------------------------------------------------------
  DEPLOY_ARGS=(program deploy "$SO_PATH" --program-id "$PROGRAM_KEYPAIR" --url "$RPC_URL" --output json)
  if [ "$FINALIZE" -eq 1 ]; then
    DEPLOY_ARGS+=(--final)
  fi
  if [ "${DEPLOY_USE_RPC:-false}" = "true" ]; then
    DEPLOY_ARGS+=(--use-rpc)
  fi

  # Preflight the RPC genesis hash BEFORE broadcasting the deploy transaction:
  # pointing `--cluster mainnet-beta --final` at a devnet RPC must abort before
  # the finalized program keypair is irreversibly deployed.
  PREFLIGHT_GENESIS="$(rpc_call getGenesisHash '[]' | json_eval 'data?.result ?? ""')"
  [ -n "$PREFLIGHT_GENESIS" ] || die "getGenesisHash returned an empty result for $(redact_rpc_url "$RPC_URL")"
  check_genesis_binding "$PREFLIGHT_GENESIS"

  echo "deploy-solana: deploying $SO_PATH to $CLUSTER ($(redact_rpc_url "$RPC_URL"))"
  DEPLOY_JSON="$("$SOLANA_BIN" "${DEPLOY_ARGS[@]}")"

  PROGRAM_ID="$(printf '%s' "$DEPLOY_JSON" | json_eval 'data?.programId ?? (Array.isArray(data) ? data[0]?.programId : "") ?? ""')"
  DEPLOY_SIGNATURE="$(printf '%s' "$DEPLOY_JSON" | json_eval 'data?.signature ?? (Array.isArray(data) ? data[0]?.signature : "") ?? ""')"
  echo "deploy-solana: deployed programId=$PROGRAM_ID signature=$DEPLOY_SIGNATURE"

  [ -n "$PROGRAM_ID" ] || die "solana program deploy did not return a programId (output: $DEPLOY_JSON)"
  if [ "$PROGRAM_ID" != "$KEYPAIR_PUBKEY" ]; then
    die "deployed programId $PROGRAM_ID does not match the program keypair $KEYPAIR_PUBKEY"
  fi
  [ -n "$DEPLOY_SIGNATURE" ] || die "solana program deploy did not return a deployment signature"
  if [ "$PROGRAM_ID" = "11111111111111111111111111111111" ]; then
    die "refusing to continue with the System Program id as the programId"
  fi

  # -------------------------------------------------------------------------
  # 3. Verify the on-chain program account and collect the receipt fields.
  # -------------------------------------------------------------------------
  SHOW_JSON="$("$SOLANA_BIN" program show "$PROGRAM_ID" --url "$RPC_URL" --output json)"
  verify_onchain_program

  BINARY_SHA256="$(sha256_of_file "$SO_PATH")"
  DEPLOYED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  write_receipt_json

  echo "deploy-solana: wrote confirmed receipt $RECEIPT_PATH"
fi

# ---------------------------------------------------------------------------
# 4. Sync the receipt into deployments/solana-<cluster>.json and the registry.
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
    echo "deploy-solana: finalize with: solana program set-upgrade-authority $PROGRAM_ID --final --url \"\$RPC_URL\"" >&2
    echo "deploy-solana: then refresh the receipt and sync with: ./solana/scripts/deploy-solana.sh --cluster mainnet-beta --refresh-receipt --rpc-url \"\$RPC_URL\"" >&2
  fi
  exit "$SYNC_STATUS"
fi
