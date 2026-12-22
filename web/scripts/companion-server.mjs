/**
 * OpenBet v1.1 dual-stack companion HTTP server, SQLite indexer, terms store,
 * and verified ticket relay.
 *
 * Runs directly under Node 22 (`node:sqlite`) with no TypeScript bundler:
 *   `node web/scripts/companion-server.mjs --port 8787 --db ./companion.sqlite ...`
 *
 * Programmatic usage for tests:
 *   `const companion = createCompanionServer({ dbPath: ":memory:", ... });`
 *   `await companion.start(); ... await companion.stop();`
 */

import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  keccak256,
  recoverAddress,
} from "viem";

import {
  base64UrlToBytes,
  bytesToBase64Url,
  encodeTermsPayload,
  utf8ToBytes,
  verifyTermsHash,
} from "./lib/cid.mjs";
import {
  AGGREGATOR_V3_ABI,
  IERC1271_ABI,
  OPENBET_CORE_ABI,
  OPENBET_POOL_ABI,
  OPTIMISTIC_BOND_RESOLVER_ABI,
} from "./lib/evm-abis.mjs";
import {
  RESOLVER_KIND,
  computeEvmCorePayout,
  computeEvmPoolPayout,
  decodeResolverConfig,
  getResolverMembers,
  isZeroEvmAddress,
  normalizeEvmAddress,
  tryNormalizeEvmAddress,
} from "./lib/evm-resolvers.mjs";
import { EvmJsonRpcClient, redactRpcUrl } from "./lib/rpc.mjs";
import {
  BET_DISCRIMINATOR,
  BET_OUTCOME_CODES,
  BET_STATUS_CODES,
  MARKET_KIND_CODES,
  OPTIMISTIC_STATE_DISCRIMINATOR,
  OPTIMISTIC_TALLY_DISCRIMINATOR,
  POOL_DISCRIMINATOR,
  POOL_POSITION_DISCRIMINATOR,
  POOL_STATUS_CODES,
  SolanaRpcClient,
  VOTE_TALLY_DISCRIMINATOR,
  WITNESS_SET_DISCRIMINATOR,
  bytesToHex,
  decodeBetAccount,
  decodeOptimisticStateAccount,
  decodeOptimisticTallyAccount,
  decodePoolAccount,
  decodePoolPositionAccount,
  decodeVoteTallyAccount,
  decodeWitnessSetAccount,
  derivePositionPda,
  formatSolanaArbitrateVoteMessage,
  formatSolanaMutualResolveMessage,
  formatSolanaPoolInviteMessage,
  formatSolanaWitnessVoteMessage,
  parseSolanaPubkey,
  verifySolanaOffchainSignature,
} from "./lib/solana-wire.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "../..");
const ZERO_EVM_ADDRESS = "0x0000000000000000000000000000000000000000";
const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
const IERC1271_MAGIC_RETURN =
  "0x1626ba7e00000000000000000000000000000000000000000000000000000000";
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const EVM_STATUS_NAMES = {
  core: ["NONE", "OPEN", "LOCKED", "CANCELLED", "RESOLVED"],
  pool: ["NONE", "OPEN", "RESOLVED"],
};
const PROPOSAL_STATUS_NAMES = ["NONE", "PROPOSED", "CHALLENGED", "ARBITRATED"];
const BET_PLACED_TOPIC = keccak256(
  utf8ToBytes("BetPlaced(uint256,address,uint8,uint256,uint256,uint256)"),
);
const TICKET_KINDS = new Set([
  "evm-mutual-resolve",
  "evm-pool-invite",
  "evm-witness-vote",
  "evm-optimistic-arbitrate",
  "solana-mutual-resolve",
  "solana-pool-invite",
  "solana-witness-vote",
  "solana-optimistic-arbitrate",
]);
const EVM_TICKET_KINDS = new Set([
  "evm-mutual-resolve",
  "evm-pool-invite",
  "evm-witness-vote",
  "evm-optimistic-arbitrate",
]);
const MAX_TERMS_BODY_BYTES = 32_768;
const MAX_TICKET_BODY_BYTES = 16_384;
const MAX_TICKETS_PER_MARKET = 128;

export class CompanionHttpError extends Error {
  constructor(status, code, message = code, extra = undefined) {
    super(message);
    this.name = "CompanionHttpError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringifyJson(value) {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));
}

function requireString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} must be a non-empty string`);
  }
  return value;
}

function parseUintValue(value, label, max = (1n << 256n) - 1n) {
  if (value === undefined || value === null) {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} is required`);
  }
  let parsed;
  if (typeof value === "bigint") {
    parsed = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new CompanionHttpError(400, "invalid_ticket", `${label} must be a non-negative integer`);
    }
    parsed = BigInt(value);
  } else if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value.trim())) {
    parsed = BigInt(value.trim());
  } else {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} must be a non-negative integer`);
  }
  if (parsed < 0n || parsed > max) {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} is out of range`);
  }
  return parsed;
}

function parseI64Value(value, label) {
  const parsed = parseUintValue(
    typeof value === "string" && value.trim().startsWith("-") ? undefined : value,
    label,
    (1n << 63n) - 1n,
  ).toString();
  return parsed;
}

function parseDeadlineValue(value, label) {
  if (value === undefined || value === null) {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} is required`);
  }
  if (typeof value === "bigint") {
    if (value < -(1n << 63n) || value > (1n << 63n) - 1n) {
      throw new CompanionHttpError(400, "invalid_ticket", `${label} is out of range`);
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      throw new CompanionHttpError(400, "invalid_ticket", `${label} must be an integer`);
    }
    return BigInt(value);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw new CompanionHttpError(400, "invalid_ticket", `${label} must be a decimal integer`);
}

function parseChainId(value) {
  const parsed = parseUintValue(value, "chainId", BigInt(Number.MAX_SAFE_INTEGER));
  if (parsed <= 0n) throw new CompanionHttpError(400, "invalid_ticket", "chainId must be positive");
  return Number(parsed);
}

function parseTickOutcome(value, label, { max = 255 } = {}) {
  const parsed = parseUintValue(value, label, BigInt(max));
  return Number(parsed);
}

function parseEvmTicketAddress(value, label) {
  if (typeof value !== "string") {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} must be an EVM address`);
  }
  try {
    return normalizeEvmAddress(value, label);
  } catch (error) {
    throw new CompanionHttpError(400, "invalid_ticket", error.message);
  }
}

function parseEvmBettor(value, label = "bettor") {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} must be a 20-byte EVM address`);
  }
  const checksummed = getAddress(value);
  if (checksummed.toLowerCase() === ZERO_EVM_ADDRESS) {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} must not be the zero address`);
  }
  return checksummed.toLowerCase();
}

function parseSolanaPubkeyExact(value, label, { allowDefault = false } = {}) {
  if (typeof value !== "string") {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} must be a Base58 public key`);
  }
  const parsed = parseSolanaPubkey(value, { allowDefault });
  if (parsed === null || parsed !== value) {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} is not a valid 32-byte Base58 public key`);
  }
  return value;
}

function parseSolanaKind(ticket, label = "kind") {
  const raw = ticket.kind ?? ticket.marketKind;
  const kind = typeof raw === "string" ? raw.trim().toLowerCase() : raw;
  if (kind === "core" || kind === 1 || kind === "1") return "core";
  if (kind === "pool" || kind === 2 || kind === "2") return "pool";
  throw new CompanionHttpError(400, "invalid_ticket", `${label} must be "core" or "pool"`);
}

function parseIntegerTicketId(value, label) {
  return parseUintValue(value, label, (1n << 256n) - 1n).toString();
}

function canonicalTicketMarketId(ticket, names) {
  for (const name of names) {
    if (ticket[name] !== undefined && ticket[name] !== null) {
      return parseIntegerTicketId(ticket[name], name);
    }
  }
  throw new CompanionHttpError(400, "invalid_ticket", `${names[0]} is required`);
}

function canonicalEvmSignature(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value) || value.length % 2 !== 0) {
    throw new CompanionHttpError(400, "invalid_ticket", "signature must be 0x-prefixed hex bytes");
  }
  if (value.length <= 2) {
    throw new CompanionHttpError(400, "invalid_ticket", "signature must not be empty");
  }
  return value;
}

function isLowSEcdsaSignatureShape(signature) {
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) return false;
  const r = BigInt(`0x${signature.slice(2, 66)}`);
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = Number.parseInt(signature.slice(130, 132), 16);
  return r > 0n && r < SECP256K1_N && s > 0n && s <= SECP256K1_HALF_N && (v === 27 || v === 28);
}

/* -------------------------------------------------------------------------- */
/* Configuration loading                                                      */
/* -------------------------------------------------------------------------- */

function normalizeKeyedMap(input, aliases = []) {
  const result = {};
  if (!input) return result;
  if (input instanceof Map) {
    for (const [key, value] of input.entries()) result[String(key)] = value;
    return result;
  }
  if (Array.isArray(input)) {
    for (const entry of input) {
      if (!isPlainObject(entry)) continue;
      const key = entry.chainId ?? entry.cluster ?? entry.key ?? entry.id;
      const value = entry.rpcUrl ?? entry.url ?? entry.programId ?? entry.value;
      if (key !== undefined && value !== undefined) result[String(key)] = value;
    }
    return result;
  }
  if (isPlainObject(input)) {
    for (const [key, value] of Object.entries(input)) {
      if (value === undefined || value === null) continue;
      if (typeof value === "object" && !Array.isArray(value)) {
        const nested = value.rpcUrl ?? value.url ?? value.programId;
        result[String(key)] = nested ?? value;
      } else {
        result[String(key)] = value;
      }
    }
  }
  return result;
}

function parseOptionalBlockHeight(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "bigint") return raw >= 0n ? raw.toString() : null;
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^(?:0x[0-9a-fA-F]+|\d+)$/.test(trimmed)) return null;
    try {
      const parsed = BigInt(trimmed);
      return parsed >= 0n ? parsed.toString() : null;
    } catch {
      return null;
    }
  }
  return null;
}

function inferStartBlockFromBroadcast(repoRoot, chainId, poolAddress) {
  if (!repoRoot) return null;
  const targetPool = typeof poolAddress === "string" && poolAddress.length > 0
    ? poolAddress.toLowerCase()
    : null;
  if (!targetPool) return null;
  const scripts = ["DeployOpenBet.s.sol", "DeployLocalDev.s.sol"];
  for (const scriptName of scripts) {
    const candidate = path.join(repoRoot, "broadcast", scriptName, String(chainId), "run-latest.json");
    if (!fs.existsSync(candidate)) continue;
    try {
      const broadcast = JSON.parse(fs.readFileSync(candidate, "utf8"));
      if (!Array.isArray(broadcast?.receipts)) continue;
      for (const receipt of broadcast.receipts) {
        if (
          typeof receipt?.contractAddress !== "string" ||
          receipt.contractAddress.toLowerCase() !== targetPool
        ) {
          continue;
        }
        const blockStr = parseOptionalBlockHeight(receipt?.blockNumber);
        if (blockStr !== null) {
          return BigInt(blockStr).toString();
        }
      }
    } catch {
      // Ignore unreadable broadcast artifacts; try the next script or fall back safely.
    }
  }
  return null;
}

function normalizeEvmContractEntry(entry) {
  if (!isPlainObject(entry)) return null;
  const source = isPlainObject(entry.contracts) ? entry.contracts : entry;
  const contracts = {};
  for (const key of [
    "core",
    "pool",
    "socialMultisigResolver",
    "chainlinkPriceResolver",
    "optimisticBondResolver",
  ]) {
    const raw = source[key];
    if (raw === undefined || raw === null) continue;
    const normalized = tryNormalizeEvmAddress(raw);
    if (normalized) contracts[key] = normalized;
  }
  if (Object.keys(contracts).length === 0) return null;
  const startBlock = parseOptionalBlockHeight(
    entry.startBlock ?? entry.deployBlock ?? entry.blockNumber ?? source.startBlock,
  );
  return { contracts, startBlock };
}

export function normalizeEvmDeployments(input) {
  const result = {};
  if (!input) return result;
  const ingest = (chainId, entry) => {
    const normalized = normalizeEvmContractEntry(entry);
    if (!normalized) return;
    const id = Number(chainId);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    result[String(id)] = {
      chainId: id,
      contracts: normalized.contracts,
      ...(normalized.startBlock !== null ? { startBlock: normalized.startBlock } : {}),
    };
  };

  if (Array.isArray(input)) {
    for (const entry of input) {
      if (!isPlainObject(entry)) continue;
      const id = entry.chainId;
      if (id !== undefined) ingest(id, entry);
    }
    return result;
  }
  if (!isPlainObject(input)) return result;

  if (isPlainObject(input.contracts) && input.chainId !== undefined) {
    ingest(input.chainId, input);
    return result;
  }
  if (
    input.chainId !== undefined &&
    (isPlainObject(input.contracts) || input.core !== undefined || input.pool !== undefined)
  ) {
    ingest(input.chainId ?? input.chain, input);
    return result;
  }
  if (isPlainObject(input.contracts) && Object.keys(input).some((key) => ["core", "pool"].includes(key))) {
    ingest(input.chainId ?? input.chain ?? 0, input);
    return result;
  }
  for (const [key, value] of Object.entries(input)) {
    if (/^\d+$/.test(key)) {
      ingest(key, value);
      continue;
    }
    if (isPlainObject(value) && value.chainId !== undefined) {
      ingest(value.chainId, value);
    }
  }
  return result;
}

function loadEvmDeploymentPaths(inputPaths, repoRoot) {
  let merged = {};
  const paths = Array.isArray(inputPaths) ? inputPaths : [inputPaths];
  for (const rawPath of paths) {
    if (typeof rawPath !== "string" || rawPath.length === 0) continue;
    let resolved;
    if (path.isAbsolute(rawPath)) {
      resolved = rawPath;
    } else {
      const cwdCandidate = path.resolve(process.cwd(), rawPath);
      const rootCandidate = path.resolve(repoRoot, rawPath);
      resolved = fs.existsSync(cwdCandidate) ? cwdCandidate : rootCandidate;
    }
    const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
    const normalized = normalizeEvmDeployments(parsed);
    for (const [chainKey, entry] of Object.entries(normalized)) {
      if (entry.startBlock === undefined) {
        const inferred = inferStartBlockFromBroadcast(repoRoot, chainKey, entry.contracts?.pool);
        if (inferred !== null) {
          entry.startBlock = inferred;
        }
      }
    }
    merged = { ...merged, ...normalized };
  }
  return merged;
}

function normalizeFetchImpl(fetchImpl) {
  if (typeof fetchImpl === "function") return fetchImpl;
  return globalThis.fetch;
}

/* -------------------------------------------------------------------------- */
/* SQLite schema                                                              */
/* -------------------------------------------------------------------------- */

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS terms (
  terms_hash TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  cid_v1 TEXT NOT NULL,
  raw_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  market_key TEXT NOT NULL,
  ticket_kind TEXT NOT NULL,
  signer_canonical TEXT NOT NULL,
  intent_key TEXT NOT NULL,
  signature TEXT NOT NULL,
  deadline TEXT,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(market_key, ticket_kind, signer_canonical, intent_key)
);
CREATE INDEX IF NOT EXISTS idx_tickets_market_key ON tickets(market_key);

CREATE TABLE IF NOT EXISTS evm_markets (
  chain_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  contract_address TEXT NOT NULL,
  market_id TEXT NOT NULL,
  status INTEGER NOT NULL,
  status_name TEXT NOT NULL,
  final_outcome INTEGER,
  creator TEXT,
  maker TEXT,
  taker TEXT,
  gate_signer TEXT,
  token TEXT,
  resolver TEXT,
  resolver_kind TEXT,
  resolver_data TEXT,
  resolver_config_json TEXT,
  members_json TEXT,
  accept_deadline TEXT,
  locked_at TEXT,
  betting_close_time TEXT,
  expiry TEXT,
  resolve_deadline TEXT,
  active_outcomes_count INTEGER,
  num_outcomes INTEGER,
  max_stake_per_user TEXT,
  total_pool TEXT,
  outcome_pools_json TEXT,
  maker_stake TEXT,
  taker_stake TEXT,
  terms_hash TEXT,
  proposal_status INTEGER,
  proposal_proposed_outcome INTEGER,
  proposal_final_outcome INTEGER,
  proposal_refund_both_bonds INTEGER,
  proposal_proposed_at TEXT,
  proposal_challenge_deadline TEXT,
  proposal_resolve_deadline TEXT,
  proposal_proposer TEXT,
  proposal_challenger TEXT,
  proposal_bond_amount TEXT,
  proposal_json TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(chain_id, kind, contract_address, market_id)
);

CREATE TABLE IF NOT EXISTS evm_positions (
  chain_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  contract_address TEXT NOT NULL,
  market_id TEXT NOT NULL,
  account TEXT NOT NULL,
  total_stake TEXT NOT NULL,
  outcome_stakes_json TEXT,
  claimed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(chain_id, kind, contract_address, market_id, account)
);

CREATE TABLE IF NOT EXISTS evm_pool_bettors (
  chain_id INTEGER NOT NULL,
  contract_address TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  bettor TEXT NOT NULL,
  PRIMARY KEY(chain_id, contract_address, pool_id, bettor)
);

CREATE TABLE IF NOT EXISTS sync_cursors (
  cursor_key TEXT PRIMARY KEY,
  chain_or_cluster TEXT NOT NULL,
  cursor_value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS solana_sync_state (
  cluster TEXT NOT NULL,
  program_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(cluster, program_id)
);

CREATE TABLE IF NOT EXISTS solana_bets (
  cluster TEXT NOT NULL,
  program_id TEXT NOT NULL,
  address TEXT NOT NULL,
  status TEXT NOT NULL,
  final_outcome TEXT NOT NULL,
  maker TEXT NOT NULL,
  taker TEXT NOT NULL,
  mint TEXT,
  vault TEXT,
  bet_seed TEXT,
  created_slot TEXT NOT NULL,
  created_at TEXT,
  maker_stake TEXT,
  taker_stake TEXT,
  accept_deadline TEXT,
  locked_at TEXT,
  expiry TEXT,
  resolve_deadline TEXT,
  terms_hash TEXT,
  maker_claimed INTEGER NOT NULL DEFAULT 0,
  taker_claimed INTEGER NOT NULL DEFAULT 0,
  resolver_json TEXT NOT NULL,
  resolver_kind TEXT,
  members_json TEXT,
  lamports TEXT NOT NULL DEFAULT '0',
  sync_generation INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(cluster, program_id, address)
);

CREATE TABLE IF NOT EXISTS solana_pools (
  cluster TEXT NOT NULL,
  program_id TEXT NOT NULL,
  address TEXT NOT NULL,
  status TEXT NOT NULL,
  final_outcome INTEGER NOT NULL DEFAULT 0,
  num_outcomes INTEGER NOT NULL,
  active_outcomes_count INTEGER NOT NULL DEFAULT 0,
  creator TEXT NOT NULL,
  mint TEXT,
  vault TEXT,
  gate_signer TEXT,
  pool_seed TEXT,
  created_slot TEXT NOT NULL,
  created_at TEXT,
  betting_close_time TEXT,
  expiry TEXT,
  resolve_deadline TEXT,
  max_stake_per_user TEXT,
  total_pool TEXT,
  outcome_pools_json TEXT,
  terms_hash TEXT,
  resolver_json TEXT NOT NULL,
  resolver_kind TEXT,
  members_json TEXT,
  lamports TEXT NOT NULL DEFAULT '0',
  sync_generation INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(cluster, program_id, address)
);

CREATE TABLE IF NOT EXISTS solana_positions (
  cluster TEXT NOT NULL,
  program_id TEXT NOT NULL,
  address TEXT NOT NULL,
  pool TEXT NOT NULL,
  bettor TEXT NOT NULL,
  claimed INTEGER NOT NULL DEFAULT 0,
  total_stake TEXT NOT NULL,
  outcome_stakes_json TEXT,
  lamports TEXT NOT NULL DEFAULT '0',
  sync_generation INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(cluster, program_id, address)
);

CREATE TABLE IF NOT EXISTS solana_witness_sets (
  cluster TEXT NOT NULL,
  program_id TEXT NOT NULL,
  address TEXT NOT NULL,
  frozen INTEGER NOT NULL DEFAULT 0,
  set_seed TEXT,
  creator TEXT,
  witnesses_json TEXT NOT NULL,
  lamports TEXT NOT NULL DEFAULT '0',
  sync_generation INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(cluster, program_id, address)
);

CREATE TABLE IF NOT EXISTS solana_vote_tallies (
  cluster TEXT NOT NULL,
  program_id TEXT NOT NULL,
  address TEXT NOT NULL,
  market_kind TEXT NOT NULL,
  outcome INTEGER NOT NULL,
  payer TEXT NOT NULL,
  market TEXT NOT NULL,
  seen_mask INTEGER NOT NULL DEFAULT 0,
  lamports TEXT NOT NULL DEFAULT '0',
  sync_generation INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(cluster, program_id, address)
);

CREATE TABLE IF NOT EXISTS solana_optimistic_states (
  cluster TEXT NOT NULL,
  program_id TEXT NOT NULL,
  address TEXT NOT NULL,
  market_kind TEXT NOT NULL,
  status TEXT NOT NULL,
  proposed_outcome INTEGER NOT NULL,
  final_outcome INTEGER NOT NULL,
  refund_both_bonds INTEGER NOT NULL DEFAULT 0,
  proposer_claimed INTEGER NOT NULL DEFAULT 0,
  challenger_claimed INTEGER NOT NULL DEFAULT 0,
  market TEXT NOT NULL,
  proposer TEXT NOT NULL,
  challenger TEXT NOT NULL,
  bond_amount TEXT NOT NULL,
  proposed_at TEXT NOT NULL,
  challenge_deadline TEXT NOT NULL,
  lamports TEXT NOT NULL DEFAULT '0',
  sync_generation INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(cluster, program_id, address)
);

CREATE TABLE IF NOT EXISTS solana_optimistic_tallies (
  cluster TEXT NOT NULL,
  program_id TEXT NOT NULL,
  address TEXT NOT NULL,
  market_kind TEXT NOT NULL,
  ruling_outcome INTEGER NOT NULL,
  refund_both_bonds INTEGER NOT NULL DEFAULT 0,
  payer TEXT NOT NULL,
  market TEXT NOT NULL,
  seen_mask INTEGER NOT NULL DEFAULT 0,
  lamports TEXT NOT NULL DEFAULT '0',
  sync_generation INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(cluster, program_id, address)
);
`;

function initDatabase(dbPath) {
  let db;
  if (dbPath === ":memory:") {
    db = new DatabaseSync(":memory:");
  } else {
    const resolved = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    db = new DatabaseSync(resolved);
  }
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA_SQL);
  return db;
}

function withTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Preserve the original error.
    }
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* HTTP helpers                                                               */
/* -------------------------------------------------------------------------- */

function readLimitedBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let exceeded = false;
    const chunks = [];
    req.on("data", (chunk) => {
      if (!(chunk instanceof Uint8Array)) return;
      total += chunk.length;
      if (total > limitBytes) {
        exceeded = true;
        chunks.length = 0;
        return;
      }
      if (!exceeded) chunks.push(Buffer.from(chunk));
    });
    req.on("end", () => {
      if (exceeded) {
        resolve({ tooLarge: true, buffer: null });
        return;
      }
      resolve({ tooLarge: false, buffer: Buffer.concat(chunks) });
    });
    req.on("error", reject);
  });
}

function parseJsonBuffer(buffer, code = "invalid_json") {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new CompanionHttpError(400, code, "request body must be valid UTF-8");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new CompanionHttpError(400, code, "request body must be valid JSON");
  }
}

/* -------------------------------------------------------------------------- */
/* Programmatic server factory                                                */
/* -------------------------------------------------------------------------- */

export function createCompanionServer(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const dbPath = options.dbPath ?? options.db ?? ":memory:";
  const db = initDatabase(dbPath);
  const fetchImpl = normalizeFetchImpl(options.fetchImpl ?? options.fetch);
  const pollMs = Number.isFinite(options.pollMs) ? Math.max(0, Math.floor(options.pollMs)) : 0;
  const maxTicketsPerMarket =
    Number.isInteger(options.maxTicketsPerMarket) && options.maxTicketsPerMarket > 0
      ? options.maxTicketsPerMarket
      : MAX_TICKETS_PER_MARKET;
  const configuredWritesPerMinute =
    typeof options.rateLimit === "number"
      ? options.rateLimit
      : options.rateLimit?.capacity ??
        options.rateLimit?.writesPerMinute ??
        options.rateLimit?.maxWritesPerMinute ??
        options.writeRateLimit ??
        options.rateLimitPerMinute ??
        options.writesPerMinute ??
        60;
  const configuredRefillPerMinute =
    typeof options.rateLimit === "number"
      ? options.rateLimit
      : options.rateLimit?.refillPerMinute ??
        options.rateLimit?.writesPerMinute ??
        options.rateLimit?.maxWritesPerMinute ??
        options.writeRateLimit ??
        options.rateLimitPerMinute ??
        options.writesPerMinute ??
        60;
  const rateLimitConfig = options.rateLimit === false
    ? null
    : {
        capacity: Math.max(1, Number(configuredWritesPerMinute) || 60),
        refillPerMinute: Math.max(1, Number(configuredRefillPerMinute) || 60),
        overrides: new Map(),
      };

  const evmRpcs = normalizeKeyedMap(
    options.evmRpc ?? options.evmRpcs ?? options.evmRpcUrls ?? undefined,
  );
  let evmDeployments = {};
  if (Array.isArray(options.evm)) {
    for (const entry of options.evm) {
      if (!isPlainObject(entry)) continue;
      if (entry.chainId !== undefined) {
        if (entry.rpcUrl ?? entry.rpc ?? entry.url) {
          evmRpcs[String(entry.chainId)] = entry.rpcUrl ?? entry.rpc ?? entry.url;
        }
        evmDeployments = {
          ...evmDeployments,
          ...normalizeEvmDeployments([entry]),
        };
      }
    }
  } else if (isPlainObject(options.evm)) {
    if (options.evm.chainId !== undefined) {
      const entry = options.evm;
      const rpcUrl = entry.rpcUrl ?? entry.rpc ?? entry.url;
      if (rpcUrl) evmRpcs[String(entry.chainId)] = rpcUrl;
      evmDeployments = { ...evmDeployments, ...normalizeEvmDeployments([entry]) };
    } else {
      for (const [key, value] of Object.entries(options.evm)) {
        if (!isPlainObject(value)) continue;
        if (value.rpcUrl ?? value.rpc ?? value.url) {
          evmRpcs[String(key)] = value.rpcUrl ?? value.rpc ?? value.url;
        }
        if (value.contracts || value.core) {
          evmDeployments = {
            ...evmDeployments,
            ...normalizeEvmDeployments({ [key]: { ...value, chainId: value.chainId ?? Number(key) } }),
          };
        }
      }
    }
  }
  const deploymentInputs = [
    options.evmDeployment,
    options.evmDeployments,
    options.deployments,
  ];
  for (const input of deploymentInputs) {
    if (!input) continue;
    if (typeof input === "string") {
      evmDeployments = { ...evmDeployments, ...loadEvmDeploymentPaths(input, repoRoot) };
    } else if (Array.isArray(input)) {
      for (const item of input) {
        if (!item) continue;
        if (typeof item === "string") {
          evmDeployments = { ...evmDeployments, ...loadEvmDeploymentPaths(item, repoRoot) };
        } else {
          evmDeployments = { ...evmDeployments, ...normalizeEvmDeployments(item) };
        }
      }
    } else {
      evmDeployments = { ...evmDeployments, ...normalizeEvmDeployments(input) };
    }
  }
  const evmStartBlocks = normalizeKeyedMap(options.evmStartBlock ?? options.evmStartBlocks);
  for (const [chainKey, rawStart] of Object.entries(evmStartBlocks)) {
    const parsedStart = parseOptionalBlockHeight(rawStart);
    if (parsedStart === null) {
      throw new Error(`Invalid EVM startBlock for chain ${chainKey}: ${String(rawStart)}`);
    }
    if (evmDeployments[chainKey]) {
      evmDeployments[chainKey] = { ...evmDeployments[chainKey], startBlock: parsedStart };
    }
  }

  const solanaRpcs = normalizeKeyedMap(options.solanaRpc ?? options.solanaRpcs ?? options.solanaRpcUrls);
  const solanaPrograms = normalizeKeyedMap(
    options.solanaProgram ?? options.solanaPrograms ?? options.solanaProgramIds,
  );
  if (Array.isArray(options.solana)) {
    for (const entry of options.solana) {
      if (!isPlainObject(entry) || typeof entry.cluster !== "string") continue;
      if (entry.rpcUrl ?? entry.rpc ?? entry.url) {
        solanaRpcs[entry.cluster] = entry.rpcUrl ?? entry.rpc ?? entry.url;
      }
      if (entry.programId) solanaPrograms[entry.cluster] = entry.programId;
    }
  } else if (isPlainObject(options.solana)) {
    const entries =
      typeof options.solana.cluster === "string"
        ? { [options.solana.cluster]: options.solana }
        : options.solana;
    for (const [cluster, value] of Object.entries(entries)) {
      if (!isPlainObject(value)) continue;
      if (value.rpcUrl ?? value.rpc ?? value.url) {
        solanaRpcs[cluster] = value.rpcUrl ?? value.rpc ?? value.url;
      }
      if (value.programId) solanaPrograms[cluster] = value.programId;
    }
  }

  const evmClients = new Map();
  const solanaClients = new Map();
  const timeouts = options.timeoutMs ?? 30_000;

  function getEvmClient(chainId) {
    const key = String(chainId);
    const url = evmRpcs[key] ?? evmRpcs[chainId];
    if (!url) return null;
    if (!evmClients.has(key)) {
      evmClients.set(
        key,
        new EvmJsonRpcClient({ url, fetchImpl, timeoutMs: timeouts }),
      );
    }
    return evmClients.get(key);
  }

  function getSolanaClient(cluster) {
    const url = solanaRpcs[String(cluster)];
    if (!url) return null;
    if (!solanaClients.has(cluster)) {
      solanaClients.set(
        cluster,
        new SolanaRpcClient({ url, fetchImpl, timeoutMs: timeouts }),
      );
    }
    return solanaClients.get(cluster);
  }

  function resolveNowSeconds() {
    const candidate =
      options.nowSec !== undefined
        ? options.nowSec
        : typeof options.now === "function"
          ? options.now()
          : options.now;
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return Math.floor(candidate > 1e11 ? candidate / 1000 : candidate);
    }
    if (typeof candidate === "bigint") return Number(candidate);
    return Math.floor(Date.now() / 1000);
  }

  function resolveNowMs() {
    return resolveNowSeconds() * 1000;
  }

  const rateBuckets = new Map();
  function checkRateLimit(ip) {
    if (!rateLimitConfig) return true;
    const now = Date.now();
    let bucket = rateBuckets.get(ip);
    if (!bucket) {
      bucket = { tokens: rateLimitConfig.capacity, updatedAt: now };
      rateBuckets.set(ip, bucket);
    } else {
      const elapsedMs = Math.max(0, now - bucket.updatedAt);
      const refill = (elapsedMs / 60_000) * rateLimitConfig.refillPerMinute;
      bucket.tokens = Math.min(rateLimitConfig.capacity, bucket.tokens + refill);
      bucket.updatedAt = now;
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  function setCorsHeaders(res) {
    res.setHeader("Access-Control-Allow-Origin", options.corsOrigin ?? "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Max-Age", "86400");
  }

  function sendJson(res, status, body, extraHeaders = {}) {
    if (res.writableEnded) return;
    const payload = JSON.stringify(body);
    setCorsHeaders(res);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(payload),
      "Cache-Control": "no-store",
      ...extraHeaders,
    });
    res.end(payload);
  }

  function clientIp(req) {
    const raw = req.socket?.remoteAddress ?? "unknown";
    return raw.startsWith("::ffff:") ? raw.slice(7) : raw;
  }

  /* ---------------------------------------------------------------------- */
  /* Terms endpoints                                                        */
  /* ---------------------------------------------------------------------- */

  async function handlePutTerms(req, res, termsHashRaw) {
    const termsHash =
      typeof termsHashRaw === "string" ? termsHashRaw.toLowerCase() : "";
    if (!/^0x[0-9a-f]{64}$/.test(termsHash)) {
      throw new CompanionHttpError(400, "invalid_terms_hash", "termsHash must be 0x-prefixed 32-byte hex");
    }
    const { tooLarge, buffer } = await readLimitedBody(req, MAX_TERMS_BODY_BYTES);
    if (tooLarge) {
      throw new CompanionHttpError(413, "payload_too_large", "terms body exceeds 32768 bytes");
    }
    let parsedBody;
    try {
      parsedBody = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
    } catch {
      throw new CompanionHttpError(400, "invalid_terms", "terms body must be valid JSON");
    }

    let envelopeCandidate = parsedBody;
    if (
      isPlainObject(parsedBody) &&
      typeof parsedBody.payload === "string" &&
      parsedBody.v === undefined
    ) {
      let decodedBytes;
      try {
        decodedBytes = base64UrlToBytes(parsedBody.payload);
      } catch {
        throw new CompanionHttpError(400, "invalid_terms", "payload is not valid base64url");
      }
      try {
        envelopeCandidate = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decodedBytes));
      } catch {
        throw new CompanionHttpError(400, "invalid_terms", "decoded payload is not valid JSON");
      }
    }

    let encoded;
    try {
      encoded = encodeTermsPayload(envelopeCandidate);
    } catch (error) {
      throw new CompanionHttpError(400, "invalid_terms", error.message);
    }
    if (!verifyTermsHash(encoded.canonicalBytes, termsHash)) {
      throw new CompanionHttpError(
        400,
        "terms_hash_mismatch",
        "keccak256(canonical JSON) does not match the requested termsHash",
      );
    }

    const nowMs = resolveNowMs();
    db.prepare(
      `INSERT INTO terms (terms_hash, payload, cid_v1, raw_json, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(terms_hash) DO UPDATE SET
         payload = excluded.payload,
         cid_v1 = excluded.cid_v1,
         raw_json = excluded.raw_json`,
    ).run(termsHash, encoded.payload, encoded.cidV1, encoded.canonicalJson, nowMs);

    sendJson(res, 200, {
      ok: true,
      termsHash,
      payload: encoded.payload,
      cidV1: encoded.cidV1,
    });
  }

  function handleGetTerms(res, termsHashRaw) {
    const termsHash = typeof termsHashRaw === "string" ? termsHashRaw.toLowerCase() : "";
    if (!/^0x[0-9a-f]{64}$/.test(termsHash)) {
      throw new CompanionHttpError(400, "invalid_terms_hash", "termsHash must be 0x-prefixed 32-byte hex");
    }
    const row = db
      .prepare("SELECT terms_hash, payload, cid_v1 FROM terms WHERE terms_hash = ?")
      .get(termsHash);
    if (!row) {
      sendJson(res, 404, { ok: false, error: "not_found" });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      termsHash: row.terms_hash,
      payload: row.payload,
      cidV1: row.cid_v1,
    });
  }

  /* ---------------------------------------------------------------------- */
  /* EVM ticket verification helpers                                        */
  /* ---------------------------------------------------------------------- */

  function evmDeploymentContracts(chainId) {
    return evmDeployments[String(chainId)]?.contracts ?? {};
  }

  async function verifyEvmSigner({ chainId, signer, signature, digest }) {
    let recovered = null;
    if (isLowSEcdsaSignatureShape(signature)) {
      try {
        recovered = (await recoverAddress({ hash: digest, signature })).toLowerCase();
      } catch {
        recovered = null;
      }
    }
    if (recovered !== null && recovered === signer) {
      return { scheme: "eoa", recovered };
    }

    const client = getEvmClient(chainId);
    if (!client) {
      throw new CompanionHttpError(
        400,
        "erc1271_rpc_required",
        "signature does not recover to signer and no EVM RPC is configured for ERC-1271 verification",
      );
    }
    let code;
    try {
      code = await client.getCode(signer);
    } catch {
      throw new CompanionHttpError(400, "erc1271_validation_failed", "failed to read signer bytecode");
    }
    if (!code || code === "0x") {
      throw new CompanionHttpError(400, "invalid_signature", "invalid signature and signer has no contract bytecode");
    }
    let rawReturn;
    try {
      const data = encodeFunctionData({
        abi: IERC1271_ABI,
        functionName: "isValidSignature",
        args: [digest, signature],
      });
      rawReturn = await client.call(signer, data);
    } catch {
      throw new CompanionHttpError(400, "erc1271_validation_failed", "IERC1271.isValidSignature call failed");
    }
    if (
      typeof rawReturn !== "string" ||
      rawReturn.length !== 66 ||
      rawReturn.toLowerCase() !== IERC1271_MAGIC_RETURN
    ) {
      throw new CompanionHttpError(400, "invalid_signature", "IERC1271 magic value mismatch");
    }
    return { scheme: "erc1271", recovered: null };
  }

  function normalizeKindHint(kindHint) {
    if (kindHint === "core" || kindHint === "Core" || kindHint === 1 || kindHint === "1") return "core";
    if (kindHint === "pool" || kindHint === "Pool" || kindHint === 2 || kindHint === "2") return "pool";
    return null;
  }

  async function fetchEvmMarketForMembership({ chainId, contractAddress, marketId, kindHint }) {
    kindHint = normalizeKindHint(kindHint);
    const client = getEvmClient(chainId);
    if (!client) return null;
    const tryCore = async () => {
      const bet = await client.readContract({
        address: contractAddress,
        abi: OPENBET_CORE_ABI,
        functionName: "getBet",
        args: [BigInt(marketId)],
      });
      if (!bet || Number(bet.status) === 0) return null;
      return { kind: "core", market: bet, resolver: bet.resolver.toLowerCase(), resolverData: bet.resolverData };
    };
    const tryPool = async () => {
      const pool = await client.readContract({
        address: contractAddress,
        abi: OPENBET_POOL_ABI,
        functionName: "getPool",
        args: [BigInt(marketId)],
      });
      if (!pool || Number(pool.status) === 0) return null;
      return { kind: "pool", market: pool, resolver: pool.resolver.toLowerCase(), resolverData: pool.resolverData };
    };

    if (kindHint === "core") {
      try {
        return await tryCore();
      } catch {
        return null;
      }
    }
    if (kindHint === "pool") {
      try {
        return await tryPool();
      } catch {
        return null;
      }
    }
    try {
      const core = await tryCore();
      if (core) return core;
    } catch {
      // Try pool ABI next.
    }
    try {
      return await tryPool();
    } catch {
      return null;
    }
  }

  async function verifyEvmMembership(context) {
    const { ticketKind, chainId, signer, marketContract, marketId, ticketResolver, kindHint } = context;
    const rows = db
      .prepare(
        "SELECT * FROM evm_markets WHERE chain_id = ? AND contract_address = ? AND market_id = ?",
      )
      .all(chainId, marketContract.toLowerCase(), marketId);
    const row = rows.find((candidate) =>
      ticketKind === "evm-mutual-resolve"
        ? candidate.kind === "core"
        : ticketKind === "evm-pool-invite"
          ? candidate.kind === "pool"
          : true,
    );

    if (row) {
      if (ticketKind === "evm-mutual-resolve") {
        const maker = row.maker ? row.maker.toLowerCase() : "";
        const taker = row.taker ? row.taker.toLowerCase() : "";
        if (signer !== maker && signer !== taker) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the bet maker or taker");
        }
        return;
      }
      if (ticketKind === "evm-pool-invite") {
        const gateSigner = row.gate_signer ? row.gate_signer.toLowerCase() : "";
        if (!gateSigner || gateSigner === ZERO_EVM_ADDRESS || signer !== gateSigner) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the pool gateSigner");
        }
        return;
      }
      if (ticketKind === "evm-witness-vote") {
        if (ticketResolver && row.resolver && row.resolver.toLowerCase() !== ticketResolver) {
          throw new CompanionHttpError(400, "resolver_mismatch", "ticket resolver does not match market resolver");
        }
        const members = JSON.parse(row.members_json || "[]").map((address) => address.toLowerCase());
        if (row.resolver_kind !== RESOLVER_KIND.SOCIAL_MULTISIG) {
          throw new CompanionHttpError(403, "unauthorized_signer", "market does not use a social multisig resolver");
        }
        if (!members.includes(signer)) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not a configured witness");
        }
        const cfg = row.resolver_config_json ? JSON.parse(row.resolver_config_json) : null;
        if (cfg?.forbidStakedWitness && isEvmAccountStakedOnIndexedMarket(row, signer)) {
          throw new CompanionHttpError(403, "staked_member_forbidden", "staked witness is forbidden by market config");
        }
        return;
      }
      if (ticketKind === "evm-optimistic-arbitrate") {
        if (ticketResolver && row.resolver && row.resolver.toLowerCase() !== ticketResolver) {
          throw new CompanionHttpError(400, "resolver_mismatch", "ticket resolver does not match market resolver");
        }
        const members = JSON.parse(row.members_json || "[]").map((address) => address.toLowerCase());
        if (row.resolver_kind !== RESOLVER_KIND.OPTIMISTIC) {
          throw new CompanionHttpError(403, "unauthorized_signer", "market does not use OptimisticBondResolver");
        }
        if (!members.includes(signer)) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not a configured arbiter");
        }
        const cfg = row.resolver_config_json ? JSON.parse(row.resolver_config_json) : null;
        if (cfg?.forbidStakedArbiter && isEvmAccountStakedOnIndexedMarket(row, signer)) {
          throw new CompanionHttpError(403, "staked_member_forbidden", "staked arbiter is forbidden by market config");
        }
        return;
      }
    }

    const client = getEvmClient(chainId);
    if (!client) return; // Not indexed and no RPC configured: signature-only acceptance.

    let fetched;
    try {
      if (ticketKind === "evm-mutual-resolve") {
        const bet = await client.readContract({
          address: marketContract,
          abi: OPENBET_CORE_ABI,
          functionName: "getBet",
          args: [BigInt(marketId)],
        });
        if (bet && Number(bet.status) !== 0) {
          fetched = { kind: "core", market: bet, resolver: bet.resolver.toLowerCase(), resolverData: bet.resolverData };
        }
      } else if (ticketKind === "evm-pool-invite") {
        const pool = await client.readContract({
          address: marketContract,
          abi: OPENBET_POOL_ABI,
          functionName: "getPool",
          args: [BigInt(marketId)],
        });
        if (pool && Number(pool.status) !== 0) {
          fetched = { kind: "pool", market: pool, resolver: pool.resolver.toLowerCase(), resolverData: pool.resolverData };
        }
      } else {
        fetched = await fetchEvmMarketForMembership({
          chainId,
          contractAddress: marketContract,
          marketId,
          kindHint,
        });
      }
    } catch {
      throw new CompanionHttpError(400, "membership_check_failed", "failed to read market for membership verification");
    }

    if (!fetched) {
      throw new CompanionHttpError(403, "unauthorized_signer", "market not found for membership verification");
    }

    if (ticketKind === "evm-mutual-resolve") {
      const maker = String(fetched.market.maker).toLowerCase();
      const taker = String(fetched.market.taker).toLowerCase();
      if (signer !== maker && signer !== taker) {
        throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the bet maker or taker");
      }
      return;
    }
    if (ticketKind === "evm-pool-invite") {
      const gateSigner = String(fetched.market.gateSigner ?? fetched.market.gate_signer ?? "").toLowerCase();
      if (!gateSigner || gateSigner === ZERO_EVM_ADDRESS || signer !== gateSigner) {
        throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the pool gateSigner");
      }
      return;
    }

    if (ticketResolver && fetched.resolver !== ticketResolver) {
      throw new CompanionHttpError(400, "resolver_mismatch", "ticket resolver does not match market resolver");
    }
    const decoded = decodeResolverConfig({
      resolverAddress: fetched.resolver,
      resolverData: fetched.resolverData,
      deployments: evmDeployments[String(chainId)],
    });
    if (ticketKind === "evm-witness-vote") {
      if (decoded.kind !== RESOLVER_KIND.SOCIAL_MULTISIG) {
        throw new CompanionHttpError(403, "unauthorized_signer", "market does not use a social multisig resolver");
      }
    } else if (ticketKind === "evm-optimistic-arbitrate") {
      if (decoded.kind !== RESOLVER_KIND.OPTIMISTIC) {
        throw new CompanionHttpError(403, "unauthorized_signer", "market does not use OptimisticBondResolver");
      }
    }
    const members = getResolverMembers(decoded.kind, decoded.config);
    if (!members.includes(signer)) {
      throw new CompanionHttpError(403, "unauthorized_signer", "signer is not an authorized member");
    }
    const forbidStaked =
      ticketKind === "evm-witness-vote"
        ? Boolean(decoded.config?.forbidStakedWitness)
        : Boolean(decoded.config?.forbidStakedArbiter);
    if (forbidStaked) {
      let hasStake = false;
      if (fetched.kind === "core") {
        const status = Number(fetched.market.status);
        const maker = String(fetched.market.maker).toLowerCase();
        const taker = String(fetched.market.taker).toLowerCase();
        hasStake =
          (status === 1 && signer === maker) ||
          ((status === 2 || status === 4) && (signer === maker || signer === taker));
      } else {
        try {
          hasStake = Boolean(
            await client.readContract({
              address: marketContract,
              abi: OPENBET_POOL_ABI,
              functionName: "hasStake",
              args: [BigInt(marketId), signer],
            }),
          );
        } catch {
          const stake = BigInt(
            await client.readContract({
              address: marketContract,
              abi: OPENBET_POOL_ABI,
              functionName: "userTotalStake",
              args: [BigInt(marketId), signer],
            }),
          );
          hasStake = stake > 0n;
        }
      }
      if (hasStake) {
        throw new CompanionHttpError(403, "staked_member_forbidden", "staked member is forbidden by market config");
      }
    }
  }

  function isEvmAccountStakedOnIndexedMarket(row, accountLower) {
    if (row.kind === "core") {
      const status = Number(row.status);
      const maker = row.maker ? row.maker.toLowerCase() : "";
      const taker = row.taker ? row.taker.toLowerCase() : "";
      if (status === 1) return accountLower === maker;
      if (status === 2 || status === 4) {
        return accountLower === maker || (taker !== ZERO_EVM_ADDRESS && accountLower === taker);
      }
      return false;
    }
    const pos = db
      .prepare(
        "SELECT total_stake FROM evm_positions WHERE chain_id = ? AND kind = 'pool' AND contract_address = ? AND market_id = ? AND account = ?",
      )
      .get(row.chain_id, row.contract_address, row.market_id, accountLower);
    return Boolean(pos && BigInt(pos.total_stake ?? "0") > 0n);
  }

  async function verifyAndNormalizeEvmTicket(ticket) {
    const ticketKind = ticket.ticketKind;
    const chainId = parseChainId(ticket.chainId);
    const contracts = evmDeploymentContracts(chainId);
    const signer = parseEvmTicketAddress(ticket.signer, "signer");
    const signature = canonicalEvmSignature(ticket.signature);

    let digest;
    let normalized;
    let marketKeyDefault;
    let membership;
    let outcomeForIntent = null;
    let refundForIntent = null;
    let bettorCanonical = null;

    const nowSec = BigInt(resolveNowSeconds());

    if (ticketKind === "evm-mutual-resolve") {
      const core = parseEvmTicketAddress(
        ticket.core ?? ticket.coreAddress ?? ticket.verifyingContract ?? contracts.core,
        "core",
      );
      const betId = canonicalTicketMarketId(ticket, ["betId", "marketId"]);
      const outcome = parseTickOutcome(ticket.outcome, "outcome", { max: 2 });
      const deadlineVal = parseUintValue(ticket.deadline, "deadline");
      if (deadlineVal < nowSec) {
        throw new CompanionHttpError(400, "signature_expired", "mutual resolve ticket deadline has expired");
      }
      const deadline = deadlineVal.toString();
      digest = hashTypedData({
        domain: { name: "OpenBetCore", version: "1", chainId, verifyingContract: getAddress(core) },
        types: {
          MutualResolve: [
            { name: "betId", type: "uint256" },
            { name: "outcome", type: "uint8" },
            { name: "deadline", type: "uint256" },
          ],
        },
        primaryType: "MutualResolve",
        message: { betId: BigInt(betId), outcome, deadline: BigInt(deadline) },
      });
      normalized = {
        ...ticket,
        ticketKind,
        chainId,
        core,
        betId,
        outcome,
        deadline,
        signer,
        signature,
      };
      marketKeyDefault = `evm:${chainId}:core:${core}:${betId}`;
      membership = {
        ticketKind,
        chainId,
        signer,
        marketContract: core,
        marketId: betId,
        kindHint: "core",
      };
      outcomeForIntent = String(outcome);
    } else if (ticketKind === "evm-pool-invite") {
      const pool = parseEvmTicketAddress(
        ticket.pool ?? ticket.poolAddress ?? ticket.verifyingContract ?? contracts.pool,
        "pool",
      );
      const poolId = canonicalTicketMarketId(ticket, ["poolId", "marketId"]);
      const bettor = parseEvmBettor(ticket.bettor, "bettor");
      const deadlineVal = parseUintValue(ticket.deadline, "deadline");
      if (deadlineVal < nowSec) {
        throw new CompanionHttpError(400, "signature_expired", "pool invite ticket deadline has expired");
      }
      const deadline = deadlineVal.toString();
      digest = hashTypedData({
        domain: { name: "OpenBetPool", version: "1", chainId, verifyingContract: getAddress(pool) },
        types: {
          PoolInvite: [
            { name: "poolId", type: "uint256" },
            { name: "bettor", type: "address" },
            { name: "deadline", type: "uint256" },
          ],
        },
        primaryType: "PoolInvite",
        message: { poolId: BigInt(poolId), bettor: getAddress(bettor), deadline: BigInt(deadline) },
      });
      normalized = {
        ...ticket,
        ticketKind,
        chainId,
        pool,
        poolId,
        bettor,
        deadline,
        signer,
        signature,
      };
      marketKeyDefault = `evm:${chainId}:pool:${pool}:${poolId}`;
      membership = {
        ticketKind,
        chainId,
        signer,
        marketContract: pool,
        marketId: poolId,
        kindHint: "pool",
      };
      bettorCanonical = bettor;
    } else if (ticketKind === "evm-witness-vote") {
      const resolver = parseEvmTicketAddress(
        ticket.resolver ??
          ticket.resolverAddress ??
          ticket.verifyingContract ??
          contracts.socialMultisigResolver,
        "resolver",
      );
      const core = parseEvmTicketAddress(ticket.core ?? ticket.coreAddress ?? ticket.marketContract, "core");
      const marketId = canonicalTicketMarketId(ticket, ["marketId", "betId", "poolId"]);
      const outcome = parseTickOutcome(ticket.outcome, "outcome");
      digest = hashTypedData({
        domain: {
          name: "OpenBetSocialMultisigResolver",
          version: "1",
          chainId,
          verifyingContract: getAddress(resolver),
        },
        types: {
          WitnessVote: [
            { name: "core", type: "address" },
            { name: "marketId", type: "uint256" },
            { name: "outcome", type: "uint8" },
          ],
        },
        primaryType: "WitnessVote",
        message: { core: getAddress(core), marketId: BigInt(marketId), outcome },
      });
      normalized = {
        ...ticket,
        ticketKind,
        chainId,
        resolver,
        core,
        marketId,
        outcome,
        signer,
        signature,
      };
      marketKeyDefault = `evm:${chainId}:market:${core}:${marketId}`;
      membership = {
        ticketKind,
        chainId,
        signer,
        marketContract: core,
        marketId,
        ticketResolver: resolver,
        kindHint: ticket.marketKind ?? ticket.kind,
      };
      outcomeForIntent = String(outcome);
    } else if (ticketKind === "evm-optimistic-arbitrate") {
      const resolver = parseEvmTicketAddress(
        ticket.resolver ??
          ticket.optimisticBondResolver ??
          ticket.resolverAddress ??
          ticket.verifyingContract ??
          contracts.optimisticBondResolver,
        "resolver",
      );
      const core = parseEvmTicketAddress(ticket.core ?? ticket.coreAddress ?? ticket.marketContract, "core");
      const marketId = canonicalTicketMarketId(ticket, ["marketId", "betId", "poolId"]);
      const rulingOutcome = parseTickOutcome(ticket.rulingOutcome ?? ticket.outcome, "rulingOutcome");
      if (typeof ticket.refundBothBonds !== "boolean") {
        throw new CompanionHttpError(400, "invalid_ticket", "refundBothBonds must be a boolean");
      }
      const refundBothBonds = ticket.refundBothBonds;
      digest = hashTypedData({
        domain: {
          name: "OpenBetOptimisticBondResolver",
          version: "1",
          chainId,
          verifyingContract: getAddress(resolver),
        },
        types: {
          ArbitrateDispute: [
            { name: "core", type: "address" },
            { name: "marketId", type: "uint256" },
            { name: "rulingOutcome", type: "uint8" },
            { name: "refundBothBonds", type: "bool" },
          ],
        },
        primaryType: "ArbitrateDispute",
        message: {
          core: getAddress(core),
          marketId: BigInt(marketId),
          rulingOutcome,
          refundBothBonds,
        },
      });
      normalized = {
        ...ticket,
        ticketKind,
        chainId,
        resolver,
        core,
        marketId,
        rulingOutcome,
        refundBothBonds,
        signer,
        signature,
      };
      marketKeyDefault = `evm:${chainId}:market:${core}:${marketId}`;
      membership = {
        ticketKind,
        chainId,
        signer,
        marketContract: core,
        marketId,
        ticketResolver: resolver,
        kindHint: ticket.marketKind ?? ticket.kind,
      };
      outcomeForIntent = String(rulingOutcome);
      refundForIntent = refundBothBonds ? "1" : "0";
    } else {
      throw new CompanionHttpError(400, "unsupported_ticket_kind", `unsupported ticketKind: ${String(ticketKind)}`);
    }

    if (typeof digest !== "string") {
      throw new CompanionHttpError(400, "invalid_ticket", "failed to build EIP-712 digest");
    }
    const signatureInfo = await verifyEvmSigner({ chainId, signer, signature, digest });
    normalized.signatureScheme = signatureInfo.scheme;
    await verifyEvmMembership(membership);

    return {
      normalized,
      signerCanonical: signer,
      marketKeyDefault,
      outcomeForIntent,
      refundForIntent,
      bettorCanonical,
      deadlineCanonical: normalized.deadline ?? null,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Solana ticket verification helpers                                     */
  /* ---------------------------------------------------------------------- */

  function findSolanaClusterForProgram(programId, preferredCluster) {
    const configuredClustersForProgram = Object.entries(solanaPrograms)
      .filter(([, configuredProgram]) => configuredProgram === programId)
      .map(([cluster]) => cluster);

    if (preferredCluster && typeof preferredCluster === "string") {
      const configuredOnPreferred = solanaPrograms[preferredCluster];
      if (configuredOnPreferred && configuredOnPreferred !== programId) {
        throw new CompanionHttpError(
          400,
          "cluster_mismatch",
          `programId does not match configured program for Solana cluster ${preferredCluster}`,
        );
      }
      if (
        configuredClustersForProgram.length > 0 &&
        !configuredClustersForProgram.includes(preferredCluster)
      ) {
        throw new CompanionHttpError(
          400,
          "cluster_mismatch",
          `ticket cluster ${preferredCluster} does not match configured cluster for programId`,
        );
      }
      return preferredCluster;
    }

    if (configuredClustersForProgram.length > 0) {
      const withRpc = configuredClustersForProgram.find((c) => Boolean(solanaRpcs[c]));
      return withRpc ?? configuredClustersForProgram[0];
    }

    const rpcClusters = Object.keys(solanaRpcs);
    if (Object.keys(solanaPrograms).length === 0 && rpcClusters.length === 1) {
      return rpcClusters[0];
    }
    return null;
  }

  function indexedSolanaMarket(programId, address, preferredCluster) {
    if (preferredCluster) {
      const bet = db
        .prepare("SELECT * FROM solana_bets WHERE cluster = ? AND program_id = ? AND address = ?")
        .get(preferredCluster, programId, address);
      if (bet) return { kind: "core", row: bet, cluster: preferredCluster };
      const pool = db
        .prepare("SELECT * FROM solana_pools WHERE cluster = ? AND program_id = ? AND address = ?")
        .get(preferredCluster, programId, address);
      if (pool) return { kind: "pool", row: pool, cluster: preferredCluster };
    }
    const bet = db
      .prepare("SELECT * FROM solana_bets WHERE program_id = ? AND address = ? LIMIT 1")
      .get(programId, address);
    if (bet) return { kind: "core", row: bet, cluster: bet.cluster };
    const pool = db
      .prepare("SELECT * FROM solana_pools WHERE program_id = ? AND address = ? LIMIT 1")
      .get(programId, address);
    if (pool) return { kind: "pool", row: pool, cluster: pool.cluster };
    return null;
  }

  async function fetchSolanaAccountSafe(client, address) {
    try {
      const info = await client.getAccountInfo(address);
      if (!info) return null;
      return info;
    } catch {
      return null;
    }
  }

  async function resolveSolanaAccountMembers({ resolver, programId, client }) {
    if (!resolver) return [];
    if (resolver.kind === "SocialMultisigInline") {
      return resolver.config.witnesses ?? [];
    }
    if (resolver.kind === "SocialMultisigSet") {
      if (!client) return [];
      const info = await fetchSolanaAccountSafe(client, resolver.config.witnessSet);
      if (!info || info.owner !== programId) return [];
      try {
        return decodeWitnessSetAccount(info.data).witnesses;
      } catch {
        return [];
      }
    }
    if (resolver.kind === "OptimisticBond") {
      const arbiters = resolver.config.arbiters;
      if (arbiters.kind === "Inline") return arbiters.witnesses ?? [];
      if (arbiters.kind === "Set") {
        if (!client) return [];
        const info = await fetchSolanaAccountSafe(client, arbiters.witnessSet);
        if (!info || info.owner !== programId) return [];
        try {
          return decodeWitnessSetAccount(info.data).witnesses;
        } catch {
          return [];
        }
      }
    }
    return [];
  }

  async function verifySolanaMembership(context) {
    const {
      ticketKind,
      programId,
      marketAddress,
      createdSlot,
      signer,
      preferredCluster,
      bettor,
    } = context;

    // Validate cluster/program consistency up front before indexed or live-RPC checks.
    const resolvedCluster = findSolanaClusterForProgram(programId, preferredCluster);

    const indexed = indexedSolanaMarket(programId, marketAddress, preferredCluster);
    if (indexed) {
      if (preferredCluster && indexed.cluster && preferredCluster !== indexed.cluster) {
        throw new CompanionHttpError(
          400,
          "cluster_mismatch",
          `ticket cluster ${preferredCluster} does not match indexed market cluster ${indexed.cluster}`,
        );
      }
      if (ticketKind === "solana-mutual-resolve") {
        if (indexed.kind !== "core") {
          throw new CompanionHttpError(400, "invalid_ticket", "mutual resolve ticket must target a BetAccount");
        }
        if (String(indexed.row.created_slot) !== createdSlot) {
          throw new CompanionHttpError(400, "invalid_ticket", "createdSlot does not match indexed bet");
        }
        const maker = indexed.row.maker;
        const taker = indexed.row.taker;
        if (signer !== maker && !(taker !== SYSTEM_PROGRAM_ID && signer === taker)) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the bet maker or taker");
        }
        return;
      }
      if (ticketKind === "solana-pool-invite") {
        if (indexed.kind !== "pool") {
          throw new CompanionHttpError(400, "invalid_ticket", "pool invite ticket must target a PoolAccount");
        }
        if (String(indexed.row.created_slot) !== createdSlot) {
          throw new CompanionHttpError(400, "invalid_ticket", "createdSlot does not match indexed pool");
        }
        const gateSigner = indexed.row.gate_signer;
        if (!gateSigner || gateSigner === SYSTEM_PROGRAM_ID || signer !== gateSigner) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the pool gateSigner");
        }
        if (bettor !== undefined && bettor === SYSTEM_PROGRAM_ID) {
          throw new CompanionHttpError(400, "invalid_ticket", "bettor must not be the default pubkey");
        }
        return;
      }
      if (indexed.kind === "core" && String(indexed.row.created_slot) !== createdSlot) {
        throw new CompanionHttpError(400, "invalid_ticket", "createdSlot does not match indexed bet");
      }
      if (indexed.kind === "pool" && String(indexed.row.created_slot) !== createdSlot) {
        throw new CompanionHttpError(400, "invalid_ticket", "createdSlot does not match indexed pool");
      }
      const resolver = JSON.parse(indexed.row.resolver_json || "null");
      let members = JSON.parse(indexed.row.members_json || "[]");
      if (ticketKind === "solana-witness-vote") {
        if (!resolver || !["SocialMultisigInline", "SocialMultisigSet"].includes(resolver.kind)) {
          throw new CompanionHttpError(403, "unauthorized_signer", "market does not use a social multisig resolver");
        }
        if (members.length === 0) {
          const client = getSolanaClient(indexed.cluster);
          members = await resolveSolanaAccountMembers({
            resolver,
            programId,
            client,
          });
        }
        if (!members.includes(signer)) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not a configured witness");
        }
        if (resolver.config?.forbidStakedWitness && isSolanaAccountStakedOnIndexedMarket(indexed, signer)) {
          throw new CompanionHttpError(403, "staked_member_forbidden", "staked witness is forbidden by market config");
        }
        return;
      }
      if (ticketKind === "solana-optimistic-arbitrate") {
        if (!resolver || resolver.kind !== "OptimisticBond") {
          throw new CompanionHttpError(403, "unauthorized_signer", "market does not use OptimisticBond");
        }
        if (members.length === 0) {
          const client = getSolanaClient(indexed.cluster);
          members = await resolveSolanaAccountMembers({
            resolver,
            programId,
            client,
          });
        }
        if (!members.includes(signer)) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not a configured arbiter");
        }
        if (resolver.config?.forbidStakedArbiter && isSolanaAccountStakedOnIndexedMarket(indexed, signer)) {
          throw new CompanionHttpError(403, "staked_member_forbidden", "staked arbiter is forbidden by market config");
        }
        return;
      }
    }

    const client = resolvedCluster ? getSolanaClient(resolvedCluster) : null;
    if (!client) {
      if (Object.keys(solanaRpcs).length > 0) {
        if (preferredCluster && !solanaRpcs[preferredCluster]) {
          throw new CompanionHttpError(
            400,
            "cluster_mismatch",
            `no Solana RPC is configured for requested cluster ${preferredCluster}`,
          );
        }
        throw new CompanionHttpError(
          403,
          "unauthorized_signer",
          "ticket programId is not configured on this companion server",
        );
      }
      return; // Not indexed and no Solana RPC configured: signature-only acceptance.
    }

    const info = await fetchSolanaAccountSafe(client, marketAddress);
    if (!info || info.owner !== programId) {
      throw new CompanionHttpError(403, "unauthorized_signer", "market account not found for membership verification");
    }

    let kind = null;
    let account = null;
    const header = bytesToHex(info.data.subarray(0, 8));
    if (header === bytesToHex(BET_DISCRIMINATOR)) {
      kind = "core";
      try {
        account = decodeBetAccount(info.data);
      } catch {
        throw new CompanionHttpError(400, "membership_check_failed", "malformed BetAccount data");
      }
    } else if (header === bytesToHex(POOL_DISCRIMINATOR)) {
      kind = "pool";
      try {
        account = decodePoolAccount(info.data);
      } catch {
        throw new CompanionHttpError(400, "membership_check_failed", "malformed PoolAccount data");
      }
    } else {
      throw new CompanionHttpError(403, "unauthorized_signer", "market account discriminator mismatch");
    }

    if (String(account.createdSlot) !== createdSlot) {
      throw new CompanionHttpError(400, "invalid_ticket", "createdSlot does not match on-chain market");
    }

    if (ticketKind === "solana-mutual-resolve") {
      if (kind !== "core") {
        throw new CompanionHttpError(400, "invalid_ticket", "mutual resolve ticket must target a BetAccount");
      }
      const maker = account.maker;
      const taker = account.taker;
      if (signer !== maker && !(taker !== SYSTEM_PROGRAM_ID && signer === taker)) {
        throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the bet maker or taker");
      }
      return;
    }
    if (ticketKind === "solana-pool-invite") {
      if (kind !== "pool") {
        throw new CompanionHttpError(400, "invalid_ticket", "pool invite ticket must target a PoolAccount");
      }
      const gateSigner = account.gateSigner;
      if (!gateSigner || gateSigner === SYSTEM_PROGRAM_ID || signer !== gateSigner) {
        throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the pool gateSigner");
      }
      if (bettor !== undefined && bettor === SYSTEM_PROGRAM_ID) {
        throw new CompanionHttpError(400, "invalid_ticket", "bettor must not be the default pubkey");
      }
      return;
    }

    let members = [];
    if (ticketKind === "solana-witness-vote") {
      if (!["SocialMultisigInline", "SocialMultisigSet"].includes(account.resolver.kind)) {
        throw new CompanionHttpError(403, "unauthorized_signer", "market does not use a social multisig resolver");
      }
      members = await resolveSolanaAccountMembers({ resolver: account.resolver, programId, client });
    } else if (ticketKind === "solana-optimistic-arbitrate") {
      if (account.resolver.kind !== "OptimisticBond") {
        throw new CompanionHttpError(403, "unauthorized_signer", "market does not use OptimisticBond");
      }
      members = await resolveSolanaAccountMembers({ resolver: account.resolver, programId, client });
    }
    if (!members.includes(signer)) {
      throw new CompanionHttpError(403, "unauthorized_signer", "signer is not an authorized member");
    }
    const forbidStaked =
      ticketKind === "solana-witness-vote"
        ? Boolean(account.resolver.config?.forbidStakedWitness)
        : Boolean(account.resolver.config?.forbidStakedArbiter);
    if (forbidStaked) {
      let hasStake = false;
      if (kind === "core") {
        hasStake =
          (account.status === "Open" && signer === account.maker) ||
          ((account.status === "Locked" || account.status === "Resolved") &&
            (signer === account.maker || (account.taker !== SYSTEM_PROGRAM_ID && signer === account.taker)));
      } else {
        const posPda = derivePositionPda(programId, marketAddress, signer);
        const posInfo = await fetchSolanaAccountSafe(client, posPda);
        if (posInfo && posInfo.owner === programId && posInfo.data.length >= 8) {
          try {
            hasStake = decodePoolPositionAccount(posInfo.data).totalStake > 0n;
          } catch {
            hasStake = false;
          }
        }
      }
      if (hasStake) {
        throw new CompanionHttpError(403, "staked_member_forbidden", "staked member is forbidden by market config");
      }
    }
  }

  function isSolanaAccountStakedOnIndexedMarket(indexed, account) {
    if (indexed.kind === "core") {
      const status = indexed.row.status;
      if (status === "Open") return account === indexed.row.maker;
      if (status === "Locked" || status === "Resolved") {
        return (
          account === indexed.row.maker ||
          (indexed.row.taker !== SYSTEM_PROGRAM_ID && account === indexed.row.taker)
        );
      }
      return false;
    }
    const pos = db
      .prepare(
        "SELECT total_stake FROM solana_positions WHERE cluster = ? AND program_id = ? AND pool = ? AND bettor = ?",
      )
      .get(indexed.cluster, indexed.row.program_id, indexed.row.address, account);
    return Boolean(pos && BigInt(pos.total_stake ?? "0") > 0n);
  }

  async function inferSolanaTicketKind(programId, marketPda, preferredCluster) {
    const indexed = indexedSolanaMarket(programId, marketPda, preferredCluster);
    if (indexed) return indexed.kind;
    const cluster = findSolanaClusterForProgram(programId, preferredCluster);
    const client = cluster ? getSolanaClient(cluster) : null;
    if (!client) return null;
    const info = await fetchSolanaAccountSafe(client, marketPda);
    if (!info || (info.owner && info.owner !== programId) || info.data.length < 8) return null;
    const header = bytesToHex(info.data.subarray(0, 8));
    if (header === bytesToHex(BET_DISCRIMINATOR)) return "core";
    if (header === bytesToHex(POOL_DISCRIMINATOR)) return "pool";
    return null;
  }

  async function verifyAndNormalizeSolanaTicket(ticket) {
    const ticketKind = ticket.ticketKind;
    const programId = parseSolanaPubkeyExact(ticket.programId, "programId");
    const signer = parseSolanaPubkeyExact(ticket.signer, "signer");
    if (typeof ticket.signature !== "string" || ticket.signature.length === 0) {
      throw new CompanionHttpError(400, "invalid_ticket", "signature is required");
    }
    const signature = ticket.signature;
    const preferredCluster = typeof ticket.cluster === "string" && ticket.cluster.length > 0 ? ticket.cluster : null;
    const createdSlot = parseUintValue(ticket.createdSlot ?? ticket.slot, "createdSlot", (1n << 64n) - 1n).toString();
    const nowSec = BigInt(resolveNowSeconds());

    let normalized;
    let message;
    let marketKeyDefault;
    let marketAddress;
    let outcomeForIntent = null;
    let refundForIntent = null;
    let bettorCanonical = null;
    let deadlineCanonical = null;

    if (ticketKind === "solana-mutual-resolve") {
      const betPda = parseSolanaPubkeyExact(
        ticket.betPda ?? ticket.bet ?? ticket.marketPda ?? ticket.market,
        "betPda",
      );
      const outcome = parseTickOutcome(ticket.outcome, "outcome", { max: 2 });
      const deadline = parseDeadlineValue(ticket.deadline, "deadline");
      if (deadline < nowSec) {
        throw new CompanionHttpError(400, "signature_expired", "mutual resolve ticket deadline has expired");
      }
      deadlineCanonical = deadline.toString();
      message = formatSolanaMutualResolveMessage({
        programId,
        betPda,
        createdSlot,
        outcome,
        deadline,
      });
      normalized = {
        ...ticket,
        ticketKind,
        programId,
        bet: betPda,
        betPda,
        createdSlot,
        outcome,
        deadline: deadline.toString(),
        signer,
        signature,
      };
      marketAddress = betPda;
      marketKeyDefault = `solana:${programId}:${betPda}`;
      outcomeForIntent = String(outcome);
    } else if (ticketKind === "solana-pool-invite") {
      const poolPda = parseSolanaPubkeyExact(
        ticket.poolPda ?? ticket.pool ?? ticket.marketPda ?? ticket.market,
        "poolPda",
      );
      const bettor = parseSolanaPubkeyExact(ticket.bettor, "bettor");
      const deadline = parseDeadlineValue(ticket.deadline, "deadline");
      if (deadline < nowSec) {
        throw new CompanionHttpError(400, "signature_expired", "pool invite ticket deadline has expired");
      }
      deadlineCanonical = deadline.toString();
      message = formatSolanaPoolInviteMessage({
        programId,
        poolPda,
        createdSlot,
        bettor,
        deadline,
      });
      normalized = {
        ...ticket,
        ticketKind,
        programId,
        pool: poolPda,
        poolPda,
        createdSlot,
        bettor,
        deadline: deadline.toString(),
        signer,
        signature,
      };
      marketAddress = poolPda;
      marketKeyDefault = `solana:${programId}:${poolPda}`;
      bettorCanonical = bettor;
    } else if (ticketKind === "solana-witness-vote") {
      const marketPda = parseSolanaPubkeyExact(
        ticket.marketPda ?? ticket.market ?? ticket.betPda ?? ticket.poolPda,
        "marketPda",
      );
      let kind;
      if (ticket.kind !== undefined || ticket.marketKind !== undefined) {
        kind = parseSolanaKind(ticket);
      } else {
        kind = await inferSolanaTicketKind(programId, marketPda, preferredCluster);
      }
      const outcome = parseTickOutcome(ticket.outcome, "outcome");
      if (kind) {
        message = formatSolanaWitnessVoteMessage({
          programId,
          kind,
          marketPda,
          createdSlot,
          outcome,
        });
      } else {
        for (const candidate of ["core", "pool"]) {
          const candidateMessage = formatSolanaWitnessVoteMessage({
            programId,
            kind: candidate,
            marketPda,
            createdSlot,
            outcome,
          });
          if (verifySolanaOffchainSignature(signer, candidateMessage, signature)) {
            kind = candidate;
            message = candidateMessage;
            break;
          }
        }
        if (!kind) {
          throw new CompanionHttpError(
            400,
            "invalid_signature",
            "Ed25519 signature does not match canonical WitnessVote message",
          );
        }
      }
      normalized = {
        ...ticket,
        ticketKind,
        programId,
        kind,
        market: marketPda,
        marketPda,
        createdSlot,
        outcome,
        signer,
        signature,
      };
      marketAddress = marketPda;
      marketKeyDefault = `solana:${programId}:${marketPda}`;
      outcomeForIntent = String(outcome);
    } else if (ticketKind === "solana-optimistic-arbitrate") {
      const marketPda = parseSolanaPubkeyExact(
        ticket.marketPda ?? ticket.market ?? ticket.betPda ?? ticket.poolPda,
        "marketPda",
      );
      let kind;
      if (ticket.kind !== undefined || ticket.marketKind !== undefined) {
        kind = parseSolanaKind(ticket);
      } else {
        kind = await inferSolanaTicketKind(programId, marketPda, preferredCluster);
      }
      const rulingOutcome = parseTickOutcome(ticket.rulingOutcome ?? ticket.outcome, "rulingOutcome");
      if (typeof ticket.refundBothBonds !== "boolean") {
        throw new CompanionHttpError(400, "invalid_ticket", "refundBothBonds must be a boolean");
      }
      const refundBothBonds = ticket.refundBothBonds;
      if (kind) {
        message = formatSolanaArbitrateVoteMessage({
          programId,
          kind,
          marketPda,
          createdSlot,
          rulingOutcome,
          refundBothBonds,
        });
      } else {
        for (const candidate of ["core", "pool"]) {
          const candidateMessage = formatSolanaArbitrateVoteMessage({
            programId,
            kind: candidate,
            marketPda,
            createdSlot,
            rulingOutcome,
            refundBothBonds,
          });
          if (verifySolanaOffchainSignature(signer, candidateMessage, signature)) {
            kind = candidate;
            message = candidateMessage;
            break;
          }
        }
        if (!kind) {
          throw new CompanionHttpError(
            400,
            "invalid_signature",
            "Ed25519 signature does not match canonical ArbitrateVote message",
          );
        }
      }
      normalized = {
        ...ticket,
        ticketKind,
        programId,
        kind,
        market: marketPda,
        marketPda,
        createdSlot,
        rulingOutcome,
        refundBothBonds,
        signer,
        signature,
      };
      marketAddress = marketPda;
      marketKeyDefault = `solana:${programId}:${marketPda}`;
      outcomeForIntent = String(rulingOutcome);
      refundForIntent = refundBothBonds ? "1" : "0";
    } else {
      throw new CompanionHttpError(400, "unsupported_ticket_kind", `unsupported ticketKind: ${String(ticketKind)}`);
    }

    if (!verifySolanaOffchainSignature(signer, message, signature)) {
      throw new CompanionHttpError(400, "invalid_signature", "Ed25519 signature does not match canonical message");
    }

    await verifySolanaMembership({
      ticketKind,
      programId,
      marketAddress,
      createdSlot,
      signer,
      preferredCluster,
      bettor: normalized.bettor,
    });

    return {
      normalized,
      signerCanonical: signer,
      marketKeyDefault,
      outcomeForIntent,
      refundForIntent,
      bettorCanonical,
      deadlineCanonical,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Ticket storage                                                         */
  /* ---------------------------------------------------------------------- */

  function parseCanonicalTicketMarketKey(key) {
    if (typeof key !== "string" || key.length === 0) return { family: "invalid" };
    if (key.startsWith("evm:")) {
      const parts = key.split(":");
      if (
        parts.length === 4 &&
        /^\d+$/.test(parts[1]) &&
        /^0x[0-9a-fA-F]{40}$/.test(parts[2]) &&
        /^\d+$/.test(parts[3])
      ) {
        return {
          family: "evm",
          segment: null,
          chainId: BigInt(parts[1]).toString(),
          contract: parts[2].toLowerCase(),
          marketId: BigInt(parts[3]).toString(),
        };
      }
      if (
        parts.length === 5 &&
        /^\d+$/.test(parts[1]) &&
        (parts[2] === "core" || parts[2] === "pool" || parts[2] === "market") &&
        /^0x[0-9a-fA-F]{40}$/.test(parts[3]) &&
        /^\d+$/.test(parts[4])
      ) {
        return {
          family: "evm",
          segment: parts[2],
          chainId: BigInt(parts[1]).toString(),
          contract: parts[3].toLowerCase(),
          marketId: BigInt(parts[4]).toString(),
        };
      }
      return { family: "invalid" };
    }
    if (key.startsWith("solana:")) {
      const parts = key.split(":");
      if (parts.length === 3 && parts[1].length > 0 && parts[2].length > 0) {
        return {
          family: "solana",
          cluster: null,
          programId: parts[1],
          marketAddress: parts[2],
        };
      }
      if (
        parts.length === 4 &&
        (parts[1] === "mainnet-beta" || parts[1] === "devnet" || parts[1] === "localnet") &&
        parts[2].length > 0 &&
        parts[3].length > 0
      ) {
        return {
          family: "solana",
          cluster: parts[1],
          programId: parts[2],
          marketAddress: parts[3],
        };
      }
      return { family: "invalid" };
    }
    return { family: "custom", key };
  }

  function expandMarketKeyAliases(marketKey, { includeAllEvmSegments = false } = {}) {
    const parsed = parseCanonicalTicketMarketKey(marketKey);
    if (parsed.family === "evm") {
      if (!includeAllEvmSegments && parsed.segment) {
        return [
          `evm:${parsed.chainId}:${parsed.segment}:${parsed.contract}:${parsed.marketId}`,
          `evm:${parsed.chainId}:${parsed.contract}:${parsed.marketId}`,
        ];
      }
      return [
        `evm:${parsed.chainId}:${parsed.contract}:${parsed.marketId}`,
        `evm:${parsed.chainId}:core:${parsed.contract}:${parsed.marketId}`,
        `evm:${parsed.chainId}:pool:${parsed.contract}:${parsed.marketId}`,
        `evm:${parsed.chainId}:market:${parsed.contract}:${parsed.marketId}`,
      ];
    }
    if (parsed.family === "solana") {
      if (parsed.cluster) {
        return [
          `solana:${parsed.cluster}:${parsed.programId}:${parsed.marketAddress}`,
          `solana:${parsed.programId}:${parsed.marketAddress}`,
        ];
      }
      return [
        `solana:${parsed.programId}:${parsed.marketAddress}`,
        `solana:mainnet-beta:${parsed.programId}:${parsed.marketAddress}`,
        `solana:devnet:${parsed.programId}:${parsed.marketAddress}`,
        `solana:localnet:${parsed.programId}:${parsed.marketAddress}`,
      ];
    }
    return [marketKey];
  }

  function validateExplicitMarketKey(explicitMarketKey, verifiedMarketKeyDefault) {
    const parsedExplicit = parseCanonicalTicketMarketKey(explicitMarketKey);
    if (parsedExplicit.family === "invalid") {
      throw new CompanionHttpError(400, "invalid_ticket", "malformed canonical marketKey");
    }
    if (parsedExplicit.family === "custom") return;
    const parsedDefault = parseCanonicalTicketMarketKey(verifiedMarketKeyDefault);
    if (parsedExplicit.family !== parsedDefault.family) {
      throw new CompanionHttpError(400, "invalid_ticket", "marketKey family does not match signed ticket");
    }
    if (parsedExplicit.family === "evm") {
      if (
        parsedExplicit.chainId !== parsedDefault.chainId ||
        parsedExplicit.contract !== parsedDefault.contract ||
        parsedExplicit.marketId !== parsedDefault.marketId
      ) {
        throw new CompanionHttpError(400, "invalid_ticket", "marketKey does not match signed EVM ticket target");
      }
      return;
    }
    if (
      parsedExplicit.programId !== parsedDefault.programId ||
      parsedExplicit.marketAddress !== parsedDefault.marketAddress
    ) {
      throw new CompanionHttpError(400, "invalid_ticket", "marketKey does not match signed Solana ticket target");
    }
    if (parsedExplicit.cluster) {
      findSolanaClusterForProgram(parsedExplicit.programId, parsedExplicit.cluster);
    }
  }

  function mapInnerTicketKindAlias(innerKind, outerKind) {
    if (typeof innerKind !== "string" || innerKind.length === 0) {
      throw new CompanionHttpError(400, "invalid_ticket", "inner ticketKind must be a non-empty string");
    }
    if (TICKET_KINDS.has(innerKind)) return innerKind;
    const isEvm = EVM_TICKET_KINDS.has(outerKind);
    if (innerKind === "mutual-resolve") {
      return isEvm ? "evm-mutual-resolve" : "solana-mutual-resolve";
    }
    if (innerKind === "pool-invite") {
      return isEvm ? "evm-pool-invite" : "solana-pool-invite";
    }
    if (innerKind === "witness-vote") {
      return isEvm ? "evm-witness-vote" : "solana-witness-vote";
    }
    if (innerKind === "arbitrate-vote" || innerKind === "optimistic-arbitrate") {
      return isEvm ? "evm-optimistic-arbitrate" : "solana-optimistic-arbitrate";
    }
    throw new CompanionHttpError(400, "invalid_ticket", `unsupported inner ticketKind: ${innerKind}`);
  }

  function unwrapTicketEnvelope(body) {
    if (!isPlainObject(body)) {
      throw new CompanionHttpError(400, "invalid_ticket", "ticket must be a JSON object");
    }
    if (typeof body.ticketKind !== "string" || !TICKET_KINDS.has(body.ticketKind)) {
      throw new CompanionHttpError(
        400,
        "unsupported_ticket_kind",
        `ticketKind must be one of ${[...TICKET_KINDS].join(", ")}`,
      );
    }
    if (body.rawTicket === undefined) {
      return { ticket: body, preservedRawTicket: null };
    }
    let inner;
    let preservedRawTicket;
    if (typeof body.rawTicket === "string") {
      const trimmed = body.rawTicket.trim();
      if (trimmed.length === 0) {
        throw new CompanionHttpError(400, "invalid_ticket", "rawTicket must be a non-empty JSON string");
      }
      try {
        inner = JSON.parse(trimmed);
      } catch {
        throw new CompanionHttpError(400, "invalid_ticket", "rawTicket is not valid JSON");
      }
      if (!isPlainObject(inner)) {
        throw new CompanionHttpError(400, "invalid_ticket", "rawTicket must decode to a JSON object");
      }
      preservedRawTicket = body.rawTicket;
    } else if (isPlainObject(body.rawTicket)) {
      inner = body.rawTicket;
      preservedRawTicket = JSON.stringify(body.rawTicket);
    } else {
      throw new CompanionHttpError(400, "invalid_ticket", "rawTicket must be a JSON string or object");
    }

    if (inner.ticketKind !== undefined) {
      const mappedInner = mapInnerTicketKindAlias(inner.ticketKind, body.ticketKind);
      if (mappedInner !== body.ticketKind) {
        throw new CompanionHttpError(
          400,
          "invalid_ticket",
          `inner ticketKind (${String(inner.ticketKind)}) does not match outer ticketKind (${body.ticketKind})`,
        );
      }
    }
    if (
      typeof inner.marketKey === "string" &&
      inner.marketKey.length > 0 &&
      typeof body.marketKey === "string" &&
      body.marketKey.length > 0 &&
      !expandMarketKeyAliases(body.marketKey).includes(inner.marketKey)
    ) {
      throw new CompanionHttpError(400, "invalid_ticket", "inner marketKey does not match outer marketKey");
    }

    let inferredCluster = null;
    if (typeof body.marketKey === "string" && body.marketKey.startsWith("solana:")) {
      const parsedKey = parseCanonicalTicketMarketKey(body.marketKey);
      if (parsedKey.family === "solana" && parsedKey.cluster) {
        inferredCluster = parsedKey.cluster;
      }
    }

    const merged = {
      ...inner,
      ticketKind: body.ticketKind,
      ...(body.marketKey !== undefined ? { marketKey: body.marketKey } : {}),
      ...(inferredCluster && inner.cluster === undefined ? { cluster: inferredCluster } : {}),
    };
    delete merged.rawTicket;
    return { ticket: merged, preservedRawTicket };
  }

  function handlePostTicket(res, rawBody) {
    const { ticket, preservedRawTicket } = unwrapTicketEnvelope(rawBody);
    return (EVM_TICKET_KINDS.has(ticket.ticketKind)
      ? Promise.resolve(verifyAndNormalizeEvmTicket(ticket))
      : verifyAndNormalizeSolanaTicket(ticket)
    ).then((verified) => {
      const explicitMarketKey = ticket.marketKey;
      let marketKey = verified.marketKeyDefault;
      if (explicitMarketKey !== undefined && explicitMarketKey !== null) {
        if (
          typeof explicitMarketKey !== "string" ||
          explicitMarketKey.length === 0 ||
          explicitMarketKey.length > 256
        ) {
          throw new CompanionHttpError(400, "invalid_ticket", "marketKey must be a non-empty string (<=256 chars)");
        }
        validateExplicitMarketKey(explicitMarketKey, verified.marketKeyDefault);
        if (
          !EVM_TICKET_KINDS.has(ticket.ticketKind) &&
          typeof ticket.cluster === "string" &&
          ticket.cluster.length > 0
        ) {
          const parsedExplicit = parseCanonicalTicketMarketKey(explicitMarketKey);
          if (
            parsedExplicit.family === "solana" &&
            parsedExplicit.cluster &&
            parsedExplicit.cluster !== ticket.cluster
          ) {
            throw new CompanionHttpError(
              400,
              "cluster_mismatch",
              "ticket.cluster does not match canonical marketKey cluster",
            );
          }
        }
        marketKey = explicitMarketKey;
      }
      const keyAliases = [
        ...new Set([marketKey, ...expandMarketKeyAliases(marketKey, { includeAllEvmSegments: true })]),
      ];
      const keyPlaceholders = keyAliases.map(() => "?").join(", ");
      const intentKey = `${verified.outcomeForIntent ?? ""}:${verified.refundForIntent ?? ""}:${
        verified.bettorCanonical ?? ""
      }`;
      const payload = {
        ...verified.normalized,
        ...(preservedRawTicket !== null ? { rawTicket: preservedRawTicket } : {}),
        marketKey,
        intentKey,
      };
      const nowMs = resolveNowMs();
      const outcome = withTransaction(db, () => {
        const existing = db
          .prepare(
            `SELECT * FROM tickets WHERE market_key IN (${keyPlaceholders}) AND ticket_kind = ? AND signer_canonical = ? AND intent_key = ? LIMIT 1`,
          )
          .get(...keyAliases, ticket.ticketKind, verified.signerCanonical, intentKey);

        if (existing) {
          const existingDeadline = existing.deadline === null ? -1n : BigInt(existing.deadline);
          const incomingDeadline =
            verified.deadlineCanonical === null ? -1n : BigInt(verified.deadlineCanonical);
          if (incomingDeadline < existingDeadline) {
            throw new CompanionHttpError(409, "stale_ticket", "incoming ticket deadline is older than stored ticket");
          }
          db.prepare(
            `UPDATE tickets
             SET market_key = ?, signature = ?, deadline = ?, payload_json = ?, updated_at = ?
             WHERE id = ?`,
          ).run(
            marketKey,
            verified.normalized.signature,
            verified.deadlineCanonical,
            JSON.stringify(payload),
            nowMs,
            existing.id,
          );
          return { replaced: true, updated: true };
        }

        const countRow = db
          .prepare(`SELECT COUNT(*) AS count FROM tickets WHERE market_key IN (${keyPlaceholders})`)
          .get(...keyAliases);
        if (Number(countRow?.count ?? 0) >= maxTicketsPerMarket) {
          throw new CompanionHttpError(
            429,
            "market_ticket_cap_reached",
            `market ${marketKey} already has ${maxTicketsPerMarket} stored tickets`,
          );
        }
        db.prepare(
          `INSERT INTO tickets
            (market_key, ticket_kind, signer_canonical, intent_key, signature, deadline, payload_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          marketKey,
          ticket.ticketKind,
          verified.signerCanonical,
          intentKey,
          verified.normalized.signature,
          verified.deadlineCanonical,
          JSON.stringify(payload),
          nowMs,
          nowMs,
        );
        return { replaced: false, updated: false };
      });

      sendJson(res, 200, {
        ok: true,
        updated: outcome.updated,
        replaced: outcome.replaced,
        ticket: payload,
      });
    });
  }

  function handleGetTickets(res, searchParams) {
    const filters = [];
    const values = [];
    const marketKey = searchParams.get("marketKey");
    if (marketKey) {
      const aliases = [...new Set([marketKey, ...expandMarketKeyAliases(marketKey)])];
      filters.push(`market_key IN (${aliases.map(() => "?").join(", ")})`);
      values.push(...aliases);
    }
    const ticketKind = searchParams.get("ticketKind");
    if (ticketKind) {
      if (!TICKET_KINDS.has(ticketKind)) {
        throw new CompanionHttpError(400, "unsupported_ticket_kind", `unsupported ticketKind: ${ticketKind}`);
      }
      filters.push("ticket_kind = ?");
      values.push(ticketKind);
    }
    const signer = searchParams.get("signer");
    if (signer) {
      const normalizedSigner = signer.startsWith("0x") ? signer.toLowerCase() : signer;
      filters.push("signer_canonical = ?");
      values.push(normalizedSigner);
    }
    const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
    const rows = db
      .prepare(`SELECT payload_json FROM tickets ${where} ORDER BY id ASC`)
      .all(...values);
    const tickets = rows.map((row) => JSON.parse(row.payload_json));
    sendJson(res, 200, { ok: true, tickets, count: tickets.length });
  }

  /* ---------------------------------------------------------------------- */
  /* EVM indexer                                                            */
  /* ---------------------------------------------------------------------- */

  function normalizeEvmCoreMarket(row) {
    const status = Number(row.status);
    return {
      family: "evm",
      chainId: Number(row.chain_id),
      kind: "core",
      contract: row.contract_address,
      marketId: row.market_id,
      marketKey: `evm:${row.chain_id}:core:${row.contract_address}:${row.market_id}`,
      status,
      statusName: row.status_name,
      maker: row.maker,
      taker: row.taker,
      token: row.token,
      resolver: row.resolver,
      resolverKind: row.resolver_kind,
      resolverConfig: row.resolver_config_json ? JSON.parse(row.resolver_config_json) : null,
      members: row.members_json ? JSON.parse(row.members_json) : [],
      makerStake: row.maker_stake,
      takerStake: row.taker_stake,
      acceptDeadline: row.accept_deadline,
      lockedAt: row.locked_at,
      expiry: row.expiry,
      resolveDeadline: row.resolve_deadline,
      finalOutcome: row.final_outcome,
      termsHash: row.terms_hash,
      proposal: row.proposal_json ? JSON.parse(row.proposal_json) : null,
    };
  }

  function normalizeEvmPoolMarket(row) {
    const status = Number(row.status);
    return {
      family: "evm",
      chainId: Number(row.chain_id),
      kind: "pool",
      contract: row.contract_address,
      marketId: row.market_id,
      marketKey: `evm:${row.chain_id}:pool:${row.contract_address}:${row.market_id}`,
      status,
      statusName: row.status_name,
      creator: row.creator,
      gateSigner: row.gate_signer,
      token: row.token,
      resolver: row.resolver,
      resolverKind: row.resolver_kind,
      resolverConfig: row.resolver_config_json ? JSON.parse(row.resolver_config_json) : null,
      members: row.members_json ? JSON.parse(row.members_json) : [],
      numOutcomes: row.num_outcomes,
      activeOutcomesCount: row.active_outcomes_count,
      finalOutcome: row.final_outcome,
      bettingCloseTime: row.betting_close_time,
      expiry: row.expiry,
      resolveDeadline: row.resolve_deadline,
      maxStakePerUser: row.max_stake_per_user,
      totalPool: row.total_pool,
      outcomePools: row.outcome_pools_json ? JSON.parse(row.outcome_pools_json) : [],
      termsHash: row.terms_hash,
      proposal: row.proposal_json ? JSON.parse(row.proposal_json) : null,
    };
  }

  function parseProposal(proposal) {
    if (!proposal) return null;
    const status = Number(proposal.status);
    return {
      status,
      statusName: PROPOSAL_STATUS_NAMES[status] ?? "UNKNOWN",
      marketKind: Number(proposal.marketKind),
      proposedOutcome: Number(proposal.proposedOutcome),
      finalOutcome: Number(proposal.finalOutcome),
      refundBothBonds: Boolean(proposal.refundBothBonds),
      proposerClaimed: Boolean(proposal.proposerClaimed),
      challengerClaimed: Boolean(proposal.challengerClaimed),
      token: proposal.token ? String(proposal.token).toLowerCase() : null,
      proposer: proposal.proposer ? String(proposal.proposer).toLowerCase() : null,
      challenger: proposal.challenger ? String(proposal.challenger).toLowerCase() : null,
      bondAmount: String(proposal.bondAmount),
      observationStart: String(proposal.observationStart),
      proposedAt: String(proposal.proposedAt),
      challengeDeadline: String(proposal.challengeDeadline),
      resolveDeadline: String(proposal.resolveDeadline),
    };
  }

  async function syncEvmOnce(chainIdInput) {
    const chainId = Number(chainIdInput);
    if (!Number.isSafeInteger(chainId) || chainId <= 0) {
      throw new Error(`Invalid chainId: ${String(chainIdInput)}`);
    }
    const client = getEvmClient(chainId);
    if (!client) throw new Error(`No EVM RPC configured for chain ${chainId}`);
    const deployment = evmDeployments[String(chainId)];
    const contracts = deployment?.contracts ?? {};
    if (!contracts.core || !contracts.pool) {
      throw new Error(`No EVM deployment with core/pool configured for chain ${chainId}`);
    }
    const coreAddress = contracts.core;
    const poolAddress = contracts.pool;
    const optimisticAddress = contracts.optimisticBondResolver ?? null;

    const nextBetId = BigInt(
      await client.readContract({
        address: coreAddress,
        abi: OPENBET_CORE_ABI,
        functionName: "nextBetId",
        args: [],
      }),
    );
    const nextPoolId = BigInt(
      await client.readContract({
        address: poolAddress,
        abi: OPENBET_POOL_ABI,
        functionName: "nextPoolId",
        args: [],
      }),
    );

    const EVM_REORG_LOOKBACK_BLOCKS = 64n;
    const maxLogChunk = BigInt(
      Number.isInteger(options.evmLogChunkSize) && options.evmLogChunkSize > 0
        ? options.evmLogChunkSize
        : 2000,
    );
    const cursorKey = `evm:${chainId}:${poolAddress.toLowerCase()}:bet_placed`;

    let latestBlock = null;
    try {
      latestBlock = await client.getBlockNumber();
    } catch (error) {
      const code = error?.code ?? error?.rpcError?.code ?? null;
      const msg = String(error?.message ?? "");
      if (code === -32601 || /unknown|unsupported|not found|not implemented/i.test(msg)) {
        try {
          const blk = await client.getBlockByNumber("latest", false);
          if (blk && typeof blk.number === "string" && blk.number.startsWith("0x")) {
            latestBlock = BigInt(blk.number);
          }
        } catch {
          latestBlock = null;
        }
      } else {
        throw error;
      }
    }

    const bettorsByPool = new Map();
    const persistedBettors = db
      .prepare(
        "SELECT pool_id, bettor FROM evm_pool_bettors WHERE chain_id = ? AND contract_address = ?",
      )
      .all(chainId, poolAddress.toLowerCase());
    for (const row of persistedBettors) {
      if (!bettorsByPool.has(row.pool_id)) bettorsByPool.set(row.pool_id, new Map());
      const map = bettorsByPool.get(row.pool_id);
      if (!map.has(row.bettor)) map.set(row.bettor, new Set());
    }

    const allLogs = [];
    if (latestBlock !== null) {
      const cursorRow = db
        .prepare("SELECT cursor_value FROM sync_cursors WHERE cursor_key = ?")
        .get(cursorKey);
      const prevCursor =
        cursorRow && /^\d+$/.test(String(cursorRow.cursor_value))
          ? BigInt(cursorRow.cursor_value)
          : null;
      const startBlock =
        prevCursor !== null
          ? prevCursor > EVM_REORG_LOOKBACK_BLOCKS
            ? prevCursor - EVM_REORG_LOOKBACK_BLOCKS
            : 0n
          : deployment?.startBlock !== undefined
            ? BigInt(deployment.startBlock)
            : nextPoolId <= 1n
              ? latestBlock
              : 0n;
      for (let fromBlock = startBlock; fromBlock <= latestBlock; fromBlock += maxLogChunk) {
        const toBlock =
          fromBlock + maxLogChunk - 1n < latestBlock ? fromBlock + maxLogChunk - 1n : latestBlock;
        const chunkLogs = await client.getLogs({
          address: poolAddress,
          fromBlock: `0x${fromBlock.toString(16)}`,
          toBlock: `0x${toBlock.toString(16)}`,
          topics: [BET_PLACED_TOPIC],
        });
        for (const item of chunkLogs) allLogs.push(item);
      }
    } else {
      const fullLogs = await client.getLogs({
        address: poolAddress,
        fromBlock: "0x0",
        toBlock: "latest",
        topics: [BET_PLACED_TOPIC],
      });
      for (const item of fullLogs) allLogs.push(item);
    }

    for (const log of allLogs) {
      if (!log || !Array.isArray(log.topics) || log.topics.length < 4) continue;
      let poolId;
      let outcomeId;
      try {
        poolId = BigInt(log.topics[1]).toString();
        outcomeId = Number(BigInt(log.topics[3]));
      } catch {
        continue;
      }
      const bettorTopic = String(log.topics[2]);
      if (!/^0x[0-9a-fA-F]{64}$/.test(bettorTopic)) continue;
      const bettor = `0x${bettorTopic.slice(-40)}`.toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(bettor)) continue;
      if (!bettorsByPool.has(poolId)) bettorsByPool.set(poolId, new Map());
      const map = bettorsByPool.get(poolId);
      if (!map.has(bettor)) map.set(bettor, new Set());
      map.get(bettor).add(outcomeId);
    }

    const markets = [];
    const positions = [];
    const nowMs = resolveNowMs();

    const prevProposalByMarket = new Map();
    const existingProposalRows = db
      .prepare(
        "SELECT kind, contract_address, market_id, proposal_json FROM evm_markets WHERE chain_id = ? AND proposal_json IS NOT NULL",
      )
      .all(chainId);
    for (const row of existingProposalRows) {
      try {
        prevProposalByMarket.set(
          `${row.kind}:${String(row.contract_address).toLowerCase()}:${row.market_id}`,
          JSON.parse(row.proposal_json),
        );
      } catch {
        // Ignore malformed legacy proposal_json.
      }
    }

    const readOptimisticProposal = async (marketKind, marketResolver, targetContract, id) => {
      const isKnownOptimistic = Boolean(optimisticAddress && marketResolver === optimisticAddress);
      try {
        const rawProposal = await client.readContract({
          address: marketResolver,
          abi: OPTIMISTIC_BOND_RESOLVER_ABI,
          functionName: "getProposal",
          args: [targetContract, id],
        });
        return {
          marketKind: Number(rawProposal.marketKind),
          status: Number(rawProposal.status),
          proposedOutcome: Number(rawProposal.proposedOutcome),
          finalOutcome: Number(rawProposal.finalOutcome),
          refundBothBonds: Boolean(rawProposal.refundBothBonds),
          proposerClaimed: Boolean(rawProposal.proposerClaimed),
          challengerClaimed: Boolean(rawProposal.challengerClaimed),
          token: rawProposal.token,
          proposer: rawProposal.proposer,
          challenger: rawProposal.challenger,
          bondAmount: BigInt(rawProposal.bondAmount).toString(),
          observationStart: BigInt(rawProposal.observationStart).toString(),
          proposedAt: BigInt(rawProposal.proposedAt).toString(),
          challengeDeadline: BigInt(rawProposal.challengeDeadline).toString(),
          resolveDeadline: BigInt(rawProposal.resolveDeadline).toString(),
        };
      } catch (error) {
        if (!isKnownOptimistic) {
          // For unconfigured custom resolver addresses, a hostile permissive-fallback
          // contract can accept createBet (returning 0x on validateConfig) and return
          // 0x or revert/OOG on getProposal. Preserve any prior proposal snapshot for
          // legitimate custom optimistic resolvers without letting a foreign contract
          // block chain-wide indexing.
          return (
            prevProposalByMarket.get(
              `${marketKind}:${targetContract.toLowerCase()}:${id.toString()}`,
            ) ?? null
          );
        }
        throw error;
      }
    };

    for (let id = 1n; id < nextBetId; id += 1n) {
      const marketId = id.toString();
      const bet = await client.readContract({
        address: coreAddress,
        abi: OPENBET_CORE_ABI,
        functionName: "getBet",
        args: [id],
      });
      const status = Number(bet.status);
      if (status === 0) continue;
      const resolver = String(bet.resolver).toLowerCase();
      const decodedResolver = decodeResolverConfig({
        resolverAddress: resolver,
        resolverData: bet.resolverData,
        deployments: deployment,
      });
      let proposal = null;
      let proposalStatus = null;
      if (
        status !== 3 &&
        (decodedResolver.kind === RESOLVER_KIND.OPTIMISTIC ||
          (optimisticAddress && resolver === optimisticAddress))
      ) {
        proposal = await readOptimisticProposal("core", resolver, coreAddress, id);
        if (proposal) proposalStatus = proposal.status;
      }
      markets.push({
        chainId,
        kind: "core",
        contract: coreAddress,
        marketId,
        status,
        statusName: EVM_STATUS_NAMES.core[status] ?? "UNKNOWN",
        finalOutcome: Number(bet.finalOutcome),
        maker: String(bet.maker).toLowerCase(),
        taker: String(bet.taker).toLowerCase(),
        token: String(bet.token).toLowerCase(),
        resolver,
        resolverKind: decodedResolver.kind,
        resolverData: bet.resolverData,
        resolverConfig: decodedResolver.config,
        members: getResolverMembers(decodedResolver.kind, decodedResolver.config),
        acceptDeadline: BigInt(bet.acceptDeadline).toString(),
        lockedAt: BigInt(bet.lockedAt).toString(),
        expiry: BigInt(bet.expiry).toString(),
        resolveDeadline: BigInt(bet.resolveDeadline).toString(),
        makerStake: BigInt(bet.makerStake).toString(),
        takerStake: BigInt(bet.takerStake).toString(),
        termsHash: bet.termsHash,
        proposal,
        proposalStatus,
      });

      const accounts = [
        { account: String(bet.maker).toLowerCase(), stake: BigInt(bet.makerStake).toString() },
      ];
      const taker = String(bet.taker).toLowerCase();
      // Only include taker as a staked position once the bet has been accepted (LOCKED=2 or RESOLVED=4).
      if (taker !== ZERO_EVM_ADDRESS && (status === 2 || status === 4)) {
        accounts.push({ account: taker, stake: BigInt(bet.takerStake).toString() });
      }
      for (const entry of accounts) {
        const claimed = Boolean(
          await client.readContract({
            address: coreAddress,
            abi: OPENBET_CORE_ABI,
            functionName: "claimed",
            args: [id, entry.account],
          }),
        );
        positions.push({
          chainId,
          kind: "core",
          contract: coreAddress,
          marketId,
          account: entry.account,
          totalStake: entry.stake,
          outcomeStakes: null,
          claimed,
        });
      }
    }

    for (let id = 1n; id < nextPoolId; id += 1n) {
      const marketId = id.toString();
      const pool = await client.readContract({
        address: poolAddress,
        abi: OPENBET_POOL_ABI,
        functionName: "getPool",
        args: [id],
      });
      const status = Number(pool.status);
      if (status === 0) continue;
      const resolver = String(pool.resolver).toLowerCase();
      const decodedResolver = decodeResolverConfig({
        resolverAddress: resolver,
        resolverData: pool.resolverData,
        deployments: deployment,
      });
      let proposal = null;
      let proposalStatus = null;
      if (
        decodedResolver.kind === RESOLVER_KIND.OPTIMISTIC ||
        (optimisticAddress && resolver === optimisticAddress)
      ) {
        proposal = await readOptimisticProposal("pool", resolver, poolAddress, id);
        if (proposal) proposalStatus = proposal.status;
      }

      const numOutcomes = Number(pool.numOutcomes);
      const bettors = bettorsByPool.get(marketId) ?? new Map();
      const outcomeTotals = Array.from({ length: numOutcomes }, () => 0n);
      for (const [bettor] of bettors.entries()) {
        const totalStake = BigInt(
          await client.readContract({
            address: poolAddress,
            abi: OPENBET_POOL_ABI,
            functionName: "userTotalStake",
            args: [id, bettor],
          }),
        );
        const outcomeStakes = [];
        for (let outcomeId = 1; outcomeId <= numOutcomes; outcomeId += 1) {
          const stake = BigInt(
            await client.readContract({
              address: poolAddress,
              abi: OPENBET_POOL_ABI,
              functionName: "userOutcomeStake",
              args: [id, outcomeId, bettor],
            }),
          );
          outcomeStakes.push(stake.toString());
          outcomeTotals[outcomeId - 1] += stake;
        }
        const claimed = Boolean(
          await client.readContract({
            address: poolAddress,
            abi: OPENBET_POOL_ABI,
            functionName: "claimed",
            args: [id, bettor],
          }),
        );
        if (totalStake > 0n) {
          positions.push({
            chainId,
            kind: "pool",
            contract: poolAddress,
            marketId,
            account: bettor,
            totalStake: totalStake.toString(),
            outcomeStakes,
            claimed,
          });
        }
      }

      markets.push({
        chainId,
        kind: "pool",
        contract: poolAddress,
        marketId,
        status,
        statusName: EVM_STATUS_NAMES.pool[status] ?? "UNKNOWN",
        finalOutcome: Number(pool.finalOutcome),
        creator: String(pool.creator).toLowerCase(),
        gateSigner: String(pool.gateSigner).toLowerCase(),
        token: String(pool.token).toLowerCase(),
        resolver,
        resolverKind: decodedResolver.kind,
        resolverData: pool.resolverData,
        resolverConfig: decodedResolver.config,
        members: getResolverMembers(decodedResolver.kind, decodedResolver.config),
        numOutcomes,
        activeOutcomesCount: Number(pool.activeOutcomesCount),
        bettingCloseTime: BigInt(pool.bettingCloseTime).toString(),
        expiry: BigInt(pool.expiry).toString(),
        resolveDeadline: BigInt(pool.resolveDeadline).toString(),
        maxStakePerUser: BigInt(pool.maxStakePerUser).toString(),
        totalPool: BigInt(pool.totalPool).toString(),
        outcomePools: outcomeTotals.map((value) => value.toString()),
        termsHash: pool.termsHash,
        proposal,
        proposalStatus,
      });
    }

    withTransaction(db, () => {
      db.prepare("DELETE FROM evm_positions WHERE chain_id = ?").run(chainId);
      db.prepare("DELETE FROM evm_markets WHERE chain_id = ?").run(chainId);

      const insertMarket = db.prepare(
        `INSERT INTO evm_markets (
          chain_id, kind, contract_address, market_id, status, status_name, final_outcome,
          creator, maker, taker, gate_signer, token, resolver, resolver_kind, resolver_data,
          resolver_config_json, members_json, accept_deadline, locked_at, betting_close_time,
          expiry, resolve_deadline, active_outcomes_count, num_outcomes, max_stake_per_user,
          total_pool, outcome_pools_json, maker_stake, taker_stake, terms_hash,
          proposal_status, proposal_proposed_outcome, proposal_final_outcome,
          proposal_refund_both_bonds, proposal_proposed_at, proposal_challenge_deadline,
          proposal_resolve_deadline, proposal_proposer, proposal_challenger, proposal_bond_amount,
          proposal_json, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );
      for (const market of markets) {
        const proposal = market.proposal;
        insertMarket.run(
          market.chainId,
          market.kind,
          market.contract,
          market.marketId,
          market.status,
          market.statusName,
          market.finalOutcome ?? null,
          market.creator ?? null,
          market.maker ?? null,
          market.taker ?? null,
          market.gateSigner ?? null,
          market.token ?? null,
          market.resolver ?? null,
          market.resolverKind ?? null,
          market.resolverData ?? null,
          market.resolverConfig ? stringifyJson(market.resolverConfig) : null,
          JSON.stringify(market.members ?? []),
          market.acceptDeadline ?? null,
          market.lockedAt ?? null,
          market.bettingCloseTime ?? null,
          market.expiry ?? null,
          market.resolveDeadline ?? null,
          market.activeOutcomesCount ?? null,
          market.numOutcomes ?? null,
          market.maxStakePerUser ?? null,
          market.totalPool ?? null,
          market.outcomePools ? JSON.stringify(market.outcomePools) : null,
          market.makerStake ?? null,
          market.takerStake ?? null,
          market.termsHash ?? null,
          proposal ? proposal.status : null,
          proposal ? proposal.proposedOutcome : null,
          proposal ? proposal.finalOutcome : null,
          proposal ? (proposal.refundBothBonds ? 1 : 0) : null,
          proposal ? proposal.proposedAt : null,
          proposal ? proposal.challengeDeadline : null,
          proposal ? proposal.resolveDeadline : null,
          proposal ? String(proposal.proposer ?? "").toLowerCase() : null,
          proposal ? String(proposal.challenger ?? "").toLowerCase() : null,
          proposal ? proposal.bondAmount : null,
          proposal ? JSON.stringify(proposal) : null,
          nowMs,
        );
      }

      const insertPosition = db.prepare(
        `INSERT OR REPLACE INTO evm_positions (
          chain_id, kind, contract_address, market_id, account, total_stake,
          outcome_stakes_json, claimed, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?)`,
      );
      for (const position of positions) {
        insertPosition.run(
          position.chainId,
          position.kind,
          position.contract,
          position.marketId,
          position.account,
          position.totalStake,
          position.outcomeStakes ? JSON.stringify(position.outcomeStakes) : null,
          position.claimed ? 1 : 0,
          nowMs,
        );
      }

      db.prepare("DELETE FROM evm_pool_bettors WHERE chain_id = ? AND contract_address = ?").run(
        chainId,
        poolAddress.toLowerCase(),
      );
      const insertPoolBettor = db.prepare(
        "INSERT OR IGNORE INTO evm_pool_bettors (chain_id, contract_address, pool_id, bettor) VALUES (?, ?, ?, ?)",
      );
      for (const position of positions) {
        if (position.kind === "pool") {
          insertPoolBettor.run(chainId, poolAddress.toLowerCase(), position.marketId, position.account);
        }
      }

      if (latestBlock !== null) {
        db.prepare(
          `INSERT INTO sync_cursors (cursor_key, chain_or_cluster, cursor_value, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(cursor_key) DO UPDATE SET cursor_value=excluded.cursor_value, updated_at=excluded.updated_at`,
        ).run(cursorKey, String(chainId), latestBlock.toString(), nowMs);
      }
    });

    return {
      chainId,
      nextBetId: nextBetId.toString(),
      nextPoolId: nextPoolId.toString(),
      markets: markets.length,
      positions: positions.length,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Solana indexer                                                         */
  /* ---------------------------------------------------------------------- */

  function enrichSolanaResolver(resolver, witnessSets) {
    if (!resolver) return { members: [] };
    if (resolver.kind === "SocialMultisigInline") {
      return { members: resolver.config.witnesses ?? [] };
    }
    if (resolver.kind === "SocialMultisigSet") {
      const set = witnessSets.get(resolver.config.witnessSet);
      return { members: set?.witnesses ?? [] };
    }
    if (resolver.kind === "OptimisticBond") {
      const arbiters = resolver.config.arbiters;
      if (arbiters.kind === "Inline") return { members: arbiters.witnesses ?? [] };
      if (arbiters.kind === "Set") {
        const set = witnessSets.get(arbiters.witnessSet);
        return { members: set?.witnesses ?? [] };
      }
    }
    return { members: [] };
  }

  async function syncSolanaOnce(clusterInput, programIdInput) {
    const cluster = String(clusterInput ?? "");
    if (!cluster) throw new Error("solana cluster is required");
    const programRaw = programIdInput ?? solanaPrograms[cluster];
    const programId = parseSolanaPubkey(programRaw);
    if (!programId) throw new Error(`Invalid Solana programId for cluster ${cluster}: ${String(programRaw)}`);
    const client = getSolanaClient(cluster);
    if (!client) throw new Error(`No Solana RPC configured for cluster ${cluster}`);

    const entries = await client.getProgramAccounts(programId);
    const snapshot = {
      bets: [],
      pools: [],
      positions: [],
      witnessSets: [],
      voteTallies: [],
      optimisticStates: [],
      optimisticTallies: [],
    };
    const witnessSetMap = new Map();

    for (const entry of entries) {
      if (entry.owner !== programId) continue;
      if (!(entry.data instanceof Uint8Array) || entry.data.length < 8) continue;
      const header = bytesToHex(entry.data.subarray(0, 8));
      try {
        if (header === bytesToHex(BET_DISCRIMINATOR)) {
          snapshot.bets.push({ address: entry.pubkey, lamports: entry.lamports, data: decodeBetAccount(entry.data) });
        } else if (header === bytesToHex(POOL_DISCRIMINATOR)) {
          snapshot.pools.push({ address: entry.pubkey, lamports: entry.lamports, data: decodePoolAccount(entry.data) });
        } else if (header === bytesToHex(POOL_POSITION_DISCRIMINATOR)) {
          snapshot.positions.push({
            address: entry.pubkey,
            lamports: entry.lamports,
            data: decodePoolPositionAccount(entry.data),
          });
        } else if (header === bytesToHex(WITNESS_SET_DISCRIMINATOR)) {
          const decoded = decodeWitnessSetAccount(entry.data);
          witnessSetMap.set(entry.pubkey, decoded);
          snapshot.witnessSets.push({ address: entry.pubkey, lamports: entry.lamports, data: decoded });
        } else if (header === bytesToHex(VOTE_TALLY_DISCRIMINATOR)) {
          snapshot.voteTallies.push({
            address: entry.pubkey,
            lamports: entry.lamports,
            data: decodeVoteTallyAccount(entry.data),
          });
        } else if (header === bytesToHex(OPTIMISTIC_STATE_DISCRIMINATOR)) {
          snapshot.optimisticStates.push({
            address: entry.pubkey,
            lamports: entry.lamports,
            data: decodeOptimisticStateAccount(entry.data),
          });
        } else if (header === bytesToHex(OPTIMISTIC_TALLY_DISCRIMINATOR)) {
          snapshot.optimisticTallies.push({
            address: entry.pubkey,
            lamports: entry.lamports,
            data: decodeOptimisticTallyAccount(entry.data),
          });
        }
      } catch (error) {
        throw new Error(`Failed to decode Solana account ${entry.pubkey}: ${error.message}`);
      }
    }

    const nowMs = resolveNowMs();
    withTransaction(db, () => {
      const stateRow = db
        .prepare("SELECT generation FROM solana_sync_state WHERE cluster = ? AND program_id = ?")
        .get(cluster, programId);
      const nextGeneration = Number(stateRow?.generation ?? 0) + 1;

      const upsertBet = db.prepare(
        `INSERT INTO solana_bets (
          cluster, program_id, address, status, final_outcome, maker, taker, mint, vault,
          bet_seed, created_slot, created_at, maker_stake, taker_stake, accept_deadline,
          locked_at, expiry, resolve_deadline, terms_hash, maker_claimed, taker_claimed,
          resolver_json, resolver_kind, members_json, lamports, sync_generation, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          status=excluded.status, final_outcome=excluded.final_outcome, maker=excluded.maker,
          taker=excluded.taker, mint=excluded.mint, vault=excluded.vault, bet_seed=excluded.bet_seed,
          created_slot=excluded.created_slot, created_at=excluded.created_at, maker_stake=excluded.maker_stake,
          taker_stake=excluded.taker_stake, accept_deadline=excluded.accept_deadline, locked_at=excluded.locked_at,
          expiry=excluded.expiry, resolve_deadline=excluded.resolve_deadline, terms_hash=excluded.terms_hash,
          maker_claimed=excluded.maker_claimed, taker_claimed=excluded.taker_claimed,
          resolver_json=excluded.resolver_json, resolver_kind=excluded.resolver_kind,
          members_json=excluded.members_json, lamports=excluded.lamports,
          sync_generation=excluded.sync_generation, updated_at=excluded.updated_at`,
      );
      for (const item of snapshot.bets) {
        const bet = item.data;
        const enriched = enrichSolanaResolver(bet.resolver, witnessSetMap);
        upsertBet.run(
          cluster,
          programId,
          item.address,
          bet.status,
          bet.finalOutcome,
          bet.maker,
          bet.taker,
          bet.mint,
          bet.vault,
          bet.betSeed.toString(),
          bet.createdSlot.toString(),
          bet.createdAt.toString(),
          bet.makerStake.toString(),
          bet.takerStake.toString(),
          bet.acceptDeadline.toString(),
          bet.lockedAt.toString(),
          bet.expiry.toString(),
          bet.resolveDeadline.toString(),
          bet.termsHash,
          bet.makerClaimed ? 1 : 0,
          bet.takerClaimed ? 1 : 0,
          stringifyJson(bet.resolver),
          bet.resolver.kind,
          JSON.stringify(enriched.members),
          item.lamports.toString(),
          nextGeneration,
          nowMs,
        );
      }

      const upsertPool = db.prepare(
        `INSERT INTO solana_pools (
          cluster, program_id, address, status, final_outcome, num_outcomes, active_outcomes_count,
          creator, mint, vault, gate_signer, pool_seed, created_slot, created_at,
          betting_close_time, expiry, resolve_deadline, max_stake_per_user, total_pool,
          outcome_pools_json, terms_hash, resolver_json, resolver_kind, members_json,
          lamports, sync_generation, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          status=excluded.status, final_outcome=excluded.final_outcome, num_outcomes=excluded.num_outcomes,
          active_outcomes_count=excluded.active_outcomes_count, creator=excluded.creator, mint=excluded.mint,
          vault=excluded.vault, gate_signer=excluded.gate_signer, pool_seed=excluded.pool_seed,
          created_slot=excluded.created_slot, created_at=excluded.created_at,
          betting_close_time=excluded.betting_close_time, expiry=excluded.expiry,
          resolve_deadline=excluded.resolve_deadline, max_stake_per_user=excluded.max_stake_per_user,
          total_pool=excluded.total_pool, outcome_pools_json=excluded.outcome_pools_json,
          terms_hash=excluded.terms_hash, resolver_json=excluded.resolver_json,
          resolver_kind=excluded.resolver_kind, members_json=excluded.members_json,
          lamports=excluded.lamports, sync_generation=excluded.sync_generation, updated_at=excluded.updated_at`,
      );
      for (const item of snapshot.pools) {
        const pool = item.data;
        const enriched = enrichSolanaResolver(pool.resolver, witnessSetMap);
        upsertPool.run(
          cluster,
          programId,
          item.address,
          pool.status,
          pool.finalOutcome,
          pool.numOutcomes,
          pool.activeOutcomesCount,
          pool.creator,
          pool.mint,
          pool.vault,
          pool.gateSigner,
          pool.poolSeed.toString(),
          pool.createdSlot.toString(),
          pool.createdAt.toString(),
          pool.bettingCloseTime.toString(),
          pool.expiry.toString(),
          pool.resolveDeadline.toString(),
          pool.maxStakePerUser.toString(),
          pool.totalPool.toString(),
          JSON.stringify(pool.outcomePools.map((value) => value.toString())),
          pool.termsHash,
          stringifyJson(pool.resolver),
          pool.resolver.kind,
          JSON.stringify(enriched.members),
          item.lamports.toString(),
          nextGeneration,
          nowMs,
        );
      }

      const upsertPosition = db.prepare(
        `INSERT INTO solana_positions (
          cluster, program_id, address, pool, bettor, claimed, total_stake,
          outcome_stakes_json, lamports, sync_generation, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          pool=excluded.pool, bettor=excluded.bettor, claimed=excluded.claimed,
          total_stake=excluded.total_stake, outcome_stakes_json=excluded.outcome_stakes_json,
          lamports=excluded.lamports, sync_generation=excluded.sync_generation, updated_at=excluded.updated_at`,
      );
      for (const item of snapshot.positions) {
        const position = item.data;
        upsertPosition.run(
          cluster,
          programId,
          item.address,
          position.pool,
          position.bettor,
          position.claimed ? 1 : 0,
          position.totalStake.toString(),
          JSON.stringify(position.outcomeStakes.map((value) => value.toString())),
          item.lamports.toString(),
          nextGeneration,
          nowMs,
        );
      }

      const upsertWitnessSet = db.prepare(
        `INSERT INTO solana_witness_sets (
          cluster, program_id, address, frozen, set_seed, creator, witnesses_json,
          lamports, sync_generation, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          frozen=excluded.frozen, set_seed=excluded.set_seed, creator=excluded.creator,
          witnesses_json=excluded.witnesses_json, lamports=excluded.lamports,
          sync_generation=excluded.sync_generation, updated_at=excluded.updated_at`,
      );
      for (const item of snapshot.witnessSets) {
        const set = item.data;
        upsertWitnessSet.run(
          cluster,
          programId,
          item.address,
          set.frozen ? 1 : 0,
          set.setSeed.toString(),
          set.creator,
          JSON.stringify(set.witnesses),
          item.lamports.toString(),
          nextGeneration,
          nowMs,
        );
      }

      const upsertVoteTally = db.prepare(
        `INSERT INTO solana_vote_tallies (
          cluster, program_id, address, market_kind, outcome, payer, market, seen_mask,
          lamports, sync_generation, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          market_kind=excluded.market_kind, outcome=excluded.outcome, payer=excluded.payer,
          market=excluded.market, seen_mask=excluded.seen_mask, lamports=excluded.lamports,
          sync_generation=excluded.sync_generation, updated_at=excluded.updated_at`,
      );
      for (const item of snapshot.voteTallies) {
        const tally = item.data;
        upsertVoteTally.run(
          cluster,
          programId,
          item.address,
          tally.marketKind,
          tally.outcome,
          tally.payer,
          tally.market,
          tally.seenMask,
          item.lamports.toString(),
          nextGeneration,
          nowMs,
        );
      }

      const upsertOptimisticState = db.prepare(
        `INSERT INTO solana_optimistic_states (
          cluster, program_id, address, market_kind, status, proposed_outcome, final_outcome,
          refund_both_bonds, proposer_claimed, challenger_claimed, market, proposer, challenger,
          bond_amount, proposed_at, challenge_deadline, lamports, sync_generation, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          market_kind=excluded.market_kind, status=excluded.status,
          proposed_outcome=excluded.proposed_outcome, final_outcome=excluded.final_outcome,
          refund_both_bonds=excluded.refund_both_bonds, proposer_claimed=excluded.proposer_claimed,
          challenger_claimed=excluded.challenger_claimed, market=excluded.market,
          proposer=excluded.proposer, challenger=excluded.challenger,
          bond_amount=excluded.bond_amount, proposed_at=excluded.proposed_at,
          challenge_deadline=excluded.challenge_deadline, lamports=excluded.lamports,
          sync_generation=excluded.sync_generation, updated_at=excluded.updated_at`,
      );
      for (const item of snapshot.optimisticStates) {
        const state = item.data;
        upsertOptimisticState.run(
          cluster,
          programId,
          item.address,
          state.marketKind,
          state.status,
          state.proposedOutcome,
          state.finalOutcome,
          state.refundBothBonds ? 1 : 0,
          state.proposerClaimed ? 1 : 0,
          state.challengerClaimed ? 1 : 0,
          state.market,
          state.proposer,
          state.challenger,
          state.bondAmount.toString(),
          state.proposedAt.toString(),
          state.challengeDeadline.toString(),
          item.lamports.toString(),
          nextGeneration,
          nowMs,
        );
      }

      const upsertOptimisticTally = db.prepare(
        `INSERT INTO solana_optimistic_tallies (
          cluster, program_id, address, market_kind, ruling_outcome, refund_both_bonds,
          payer, market, seen_mask, lamports, sync_generation, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          market_kind=excluded.market_kind, ruling_outcome=excluded.ruling_outcome,
          refund_both_bonds=excluded.refund_both_bonds, payer=excluded.payer,
          market=excluded.market, seen_mask=excluded.seen_mask, lamports=excluded.lamports,
          sync_generation=excluded.sync_generation, updated_at=excluded.updated_at`,
      );
      for (const item of snapshot.optimisticTallies) {
        const tally = item.data;
        upsertOptimisticTally.run(
          cluster,
          programId,
          item.address,
          tally.marketKind,
          tally.rulingOutcome,
          tally.refundBothBonds ? 1 : 0,
          tally.payer,
          tally.market,
          tally.seenMask,
          item.lamports.toString(),
          nextGeneration,
          nowMs,
        );
      }

      const tables = [
        "solana_bets",
        "solana_pools",
        "solana_positions",
        "solana_witness_sets",
        "solana_vote_tallies",
        "solana_optimistic_states",
        "solana_optimistic_tallies",
      ];
      for (const table of tables) {
        db.prepare(
          `DELETE FROM ${table} WHERE cluster = ? AND program_id = ? AND sync_generation <> ?`,
        ).run(cluster, programId, nextGeneration);
      }
      db.prepare(
        `INSERT INTO solana_sync_state (cluster, program_id, generation, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(cluster, program_id) DO UPDATE SET generation=excluded.generation, updated_at=excluded.updated_at`,
      ).run(cluster, programId, nextGeneration, nowMs);
      db.prepare(
        `INSERT INTO sync_cursors (cursor_key, chain_or_cluster, cursor_value, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(cursor_key) DO UPDATE SET cursor_value=excluded.cursor_value, updated_at=excluded.updated_at`,
      ).run(`solana:${cluster}:${programId}`, cluster, String(nextGeneration), nowMs);
    });

    return {
      cluster,
      programId,
      accounts: entries.length,
      bets: snapshot.bets.length,
      pools: snapshot.pools.length,
      positions: snapshot.positions.length,
      optimisticStates: snapshot.optimisticStates.length,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Portfolio / markets snapshot                                           */
  /* ---------------------------------------------------------------------- */

  function evmProposalActionable(proposal, resolveDeadline, nowSec) {
    if (!proposal) return { actionable: false };
    if (
      resolveDeadline !== undefined &&
      resolveDeadline !== null &&
      BigInt(nowSec) > BigInt(resolveDeadline)
    ) {
      return { actionable: false };
    }
    const status = Number(proposal.status);
    if (status === 3) return { actionable: true, outcome: Number(proposal.finalOutcome), reason: "arbitrated" };
    if (status === 1 && BigInt(nowSec) > BigInt(proposal.challengeDeadline)) {
      return { actionable: true, outcome: Number(proposal.proposedOutcome), reason: "challenge_window_elapsed" };
    }
    return { actionable: false };
  }

  function computeEvmOptimisticBondEntitlements(proposal, marketUnresolved, resolveDeadline, nowSec) {
    if (!proposal) return { proposer: 0n, challenger: 0n };
    const status = Number(proposal.status);
    if (status === 0) return { proposer: 0n, challenger: 0n };
    const bond = BigInt(proposal.bondAmount ?? "0");
    const now = BigInt(nowSec);
    const hasChallenger =
      Boolean(proposal.challenger) && String(proposal.challenger).toLowerCase() !== ZERO_EVM_ADDRESS;
    if (status === 1) {
      const finalizable = now > BigInt(proposal.challengeDeadline ?? "0") || !marketUnresolved;
      return {
        proposer: finalizable && !Boolean(proposal.proposerClaimed) ? bond : 0n,
        challenger: 0n,
      };
    }
    if (status === 2) {
      const refundable =
        Boolean(proposal.refundBothBonds) ||
        Boolean(proposal.proposerClaimed) ||
        Boolean(proposal.challengerClaimed) ||
        now > BigInt(resolveDeadline ?? proposal.resolveDeadline ?? "0") ||
        !marketUnresolved;
      if (!refundable) return { proposer: 0n, challenger: 0n };
      return {
        proposer: !Boolean(proposal.proposerClaimed) ? bond : 0n,
        challenger: hasChallenger && !Boolean(proposal.challengerClaimed) ? bond : 0n,
      };
    }
    if (status === 3) {
      if (Boolean(proposal.refundBothBonds)) {
        return {
          proposer: !Boolean(proposal.proposerClaimed) ? bond : 0n,
          challenger: hasChallenger && !Boolean(proposal.challengerClaimed) ? bond : 0n,
        };
      }
      if (Number(proposal.finalOutcome) === Number(proposal.proposedOutcome)) {
        return {
          proposer: !Boolean(proposal.proposerClaimed) ? bond * 2n : 0n,
          challenger: 0n,
        };
      }
      return {
        proposer: 0n,
        challenger: hasChallenger && !Boolean(proposal.challengerClaimed) ? bond * 2n : 0n,
      };
    }
    return { proposer: 0n, challenger: 0n };
  }

  function computeEvmPortfolio({ account, chainId }) {
    const nowSec = resolveNowSeconds();
    const marketRows = chainId
      ? db.prepare("SELECT * FROM evm_markets WHERE chain_id = ? ORDER BY chain_id, kind, CAST(market_id AS INTEGER)").all(chainId)
      : db.prepare("SELECT * FROM evm_markets ORDER BY chain_id, kind, CAST(market_id AS INTEGER)").all();
    const positionRows = chainId
      ? db.prepare("SELECT * FROM evm_positions WHERE chain_id = ?").all(chainId)
      : db.prepare("SELECT * FROM evm_positions").all();
    const normalizedAccount = account ? account.toLowerCase() : null;

    const marketByKey = new Map();
    const poolBettorsByMarket = new Map();
    for (const row of marketRows) {
      marketByKey.set(`${row.chain_id}:${row.kind}:${row.contract_address}:${row.market_id}`, row);
    }
    for (const pos of positionRows) {
      const mKey = `${pos.chain_id}:${pos.kind}:${pos.contract_address}:${pos.market_id}`;
      if (!poolBettorsByMarket.has(mKey)) poolBettorsByMarket.set(mKey, new Set());
      poolBettorsByMarket.get(mKey).add(pos.account.toLowerCase());
    }

    const isAccountInvolvedInEvmMarket = (row, proposal) => {
      if (!normalizedAccount) return true;
      const mKey = `${row.chain_id}:${row.kind}:${row.contract_address}:${row.market_id}`;
      if (row.maker && row.maker.toLowerCase() === normalizedAccount) return true;
      if (row.taker && row.taker.toLowerCase() !== ZERO_EVM_ADDRESS && row.taker.toLowerCase() === normalizedAccount) {
        return true;
      }
      if (row.creator && row.creator.toLowerCase() === normalizedAccount) return true;
      if (row.gate_signer && row.gate_signer.toLowerCase() !== ZERO_EVM_ADDRESS && row.gate_signer.toLowerCase() === normalizedAccount) {
        return true;
      }
      if (poolBettorsByMarket.get(mKey)?.has(normalizedAccount)) return true;
      const members = row.members_json ? JSON.parse(row.members_json) : [];
      if (members.some((m) => String(m).toLowerCase() === normalizedAccount)) return true;
      if (proposal) {
        if (proposal.proposer && String(proposal.proposer).toLowerCase() === normalizedAccount) return true;
        if (
          proposal.challenger &&
          String(proposal.challenger).toLowerCase() !== ZERO_EVM_ADDRESS &&
          String(proposal.challenger).toLowerCase() === normalizedAccount
        ) {
          return true;
        }
      }
      return false;
    };

    const activePositions = [];
    const pendingActions = [];
    const claimablePayouts = [];
    const reclaimableRent = [];
    const markets = [];

    for (const row of marketRows) {
      const normalized =
        row.kind === "core" ? normalizeEvmCoreMarket(row) : normalizeEvmPoolMarket(row);
      markets.push(normalized);

      const marketKey = normalized.marketKey;
      const status = Number(row.status);
      const unresolved =
        (row.kind === "core" && status === 2) ||
        (row.kind === "pool" && status === 1);
      const proposal = row.proposal_json ? JSON.parse(row.proposal_json) : null;
      const involved = isAccountInvolvedInEvmMarket(row, proposal);
      const now = BigInt(nowSec);

      // Unaccepted OPEN Core bet with a designated taker: emit acceptBet pendingAction instead of activePosition.
      if (
        row.kind === "core" &&
        status === 1 &&
        row.taker &&
        row.taker.toLowerCase() !== ZERO_EVM_ADDRESS &&
        now <= BigInt(row.accept_deadline ?? "0") &&
        (!normalizedAccount || row.taker.toLowerCase() === normalizedAccount)
      ) {
        pendingActions.push({
          family: "evm",
          chainId: Number(row.chain_id),
          kind: "core",
          contract: row.contract_address,
          marketId: row.market_id,
          marketKey,
          account: row.taker.toLowerCase(),
          action: "acceptBet",
          amount: row.taker_stake,
          reason: "designated_taker",
        });
      }

      if (unresolved && involved) {
        const canResolvePool =
          row.kind !== "pool" ||
          (now >= BigInt(row.betting_close_time ?? "0") && Number(row.active_outcomes_count ?? 0) >= 2);
        const optimistic = canResolvePool
          ? evmProposalActionable(proposal, row.resolve_deadline, nowSec)
          : { actionable: false };
        if (optimistic.actionable) {
          pendingActions.push({
            family: "evm",
            chainId: Number(row.chain_id),
            kind: row.kind,
            contract: row.contract_address,
            marketId: row.market_id,
            marketKey,
            action: "resolve",
            resolver: "optimistic",
            proposalStatus: Number(proposal.status),
            proposalStatusName: PROPOSAL_STATUS_NAMES[Number(proposal.status)] ?? "UNKNOWN",
            outcome: optimistic.outcome,
            reason: optimistic.reason,
          });
        }

        // Witness / arbiter signing duties for the queried account.
        if (normalizedAccount) {
          const members = (row.members_json ? JSON.parse(row.members_json) : []).map((m) =>
            String(m).toLowerCase(),
          );
          const cfg = row.resolver_config_json ? JSON.parse(row.resolver_config_json) : null;
          if (
            row.resolver_kind === RESOLVER_KIND.SOCIAL_MULTISIG &&
            members.includes(normalizedAccount) &&
            now <= BigInt(row.resolve_deadline ?? "0") &&
            (Boolean(cfg?.allowEarlyResolve) || now >= BigInt(row.expiry ?? "0")) &&
            !(Boolean(cfg?.forbidStakedWitness) && isEvmAccountStakedOnIndexedMarket(row, normalizedAccount))
          ) {
            pendingActions.push({
              family: "evm",
              chainId: Number(row.chain_id),
              kind: row.kind,
              contract: row.contract_address,
              marketId: row.market_id,
              marketKey,
              account: normalizedAccount,
              action: "signWitnessVote",
              reason: "witness_duty",
            });
          }
          if (
            row.resolver_kind === RESOLVER_KIND.OPTIMISTIC &&
            proposal &&
            Number(proposal.status) === 2 &&
            members.includes(normalizedAccount) &&
            now <= BigInt(row.resolve_deadline ?? "0") &&
            !(Boolean(cfg?.forbidStakedArbiter) && isEvmAccountStakedOnIndexedMarket(row, normalizedAccount))
          ) {
            pendingActions.push({
              family: "evm",
              chainId: Number(row.chain_id),
              kind: row.kind,
              contract: row.contract_address,
              marketId: row.market_id,
              marketKey,
              account: normalizedAccount,
              action: "arbitrateDispute",
              reason: "arbiter_duty",
            });
          }
        }

        if (row.kind === "core") {
          const resolveDeadline = BigInt(row.resolve_deadline ?? "0");
          if (now > resolveDeadline) {
            pendingActions.push({
              family: "evm",
              chainId: Number(row.chain_id),
              kind: "core",
              contract: row.contract_address,
              marketId: row.market_id,
              marketKey,
              action: "triggerTimeoutVoid",
              reason: "resolve_deadline_passed",
            });
          }
        } else {
          const bettingCloseTime = BigInt(row.betting_close_time ?? "0");
          const resolveDeadline = BigInt(row.resolve_deadline ?? "0");
          if (now >= bettingCloseTime && Number(row.active_outcomes_count ?? 0) < 2) {
            pendingActions.push({
              family: "evm",
              chainId: Number(row.chain_id),
              kind: "pool",
              contract: row.contract_address,
              marketId: row.market_id,
              marketKey,
              action: "voidUnmatchedPool",
              reason: "unmatched_pool",
            });
          } else if (now > resolveDeadline) {
            pendingActions.push({
              family: "evm",
              chainId: Number(row.chain_id),
              kind: "pool",
              contract: row.contract_address,
              marketId: row.market_id,
              marketKey,
              action: "triggerTimeoutVoid",
              reason: "resolve_deadline_passed",
            });
          }
        }
      }

      if (proposal && Number(proposal.status) !== 0) {
        const entitlements = computeEvmOptimisticBondEntitlements(
          proposal,
          unresolved,
          row.resolve_deadline,
          nowSec,
        );
        const proposerAddr = proposal.proposer ? String(proposal.proposer).toLowerCase() : null;
        const challengerAddr = proposal.challenger ? String(proposal.challenger).toLowerCase() : null;
        if (
          proposerAddr &&
          proposerAddr !== ZERO_EVM_ADDRESS &&
          entitlements.proposer > 0n &&
          (!normalizedAccount || proposerAddr === normalizedAccount)
        ) {
          const bondEntry = {
            family: "evm",
            chainId: Number(row.chain_id),
            kind: row.kind,
            contract: row.contract_address,
            marketId: row.market_id,
            marketKey,
            account: proposerAddr,
            action: "claimBond",
            amount: entitlements.proposer.toString(),
            proposalStatus: Number(proposal.status),
            proposalStatusName: PROPOSAL_STATUS_NAMES[Number(proposal.status)] ?? "UNKNOWN",
            reason: "optimistic_bond",
          };
          claimablePayouts.push(bondEntry);
          pendingActions.push(bondEntry);
        } else if (
          proposerAddr &&
          proposerAddr !== ZERO_EVM_ADDRESS &&
          (Number(proposal.status) === 1 || Number(proposal.status) === 2) &&
          !Boolean(proposal.proposerClaimed) &&
          entitlements.proposer === 0n &&
          BigInt(proposal.bondAmount ?? "0") > 0n &&
          (!normalizedAccount || proposerAddr === normalizedAccount)
        ) {
          activePositions.push({
            family: "evm",
            chainId: Number(row.chain_id),
            kind: row.kind,
            contract: row.contract_address,
            marketId: row.market_id,
            marketKey,
            account: proposerAddr,
            role: "proposer",
            status,
            statusName: row.status_name,
            proposalStatus: Number(proposal.status),
            proposalStatusName: PROPOSAL_STATUS_NAMES[Number(proposal.status)] ?? "UNKNOWN",
            totalStake: String(proposal.bondAmount ?? "0"),
            bondAmount: String(proposal.bondAmount ?? "0"),
            outcomeStakes: null,
            claimed: false,
          });
        }
        if (
          challengerAddr &&
          challengerAddr !== ZERO_EVM_ADDRESS &&
          entitlements.challenger > 0n &&
          (!normalizedAccount || challengerAddr === normalizedAccount)
        ) {
          const bondEntry = {
            family: "evm",
            chainId: Number(row.chain_id),
            kind: row.kind,
            contract: row.contract_address,
            marketId: row.market_id,
            marketKey,
            account: challengerAddr,
            action: "claimBond",
            amount: entitlements.challenger.toString(),
            proposalStatus: Number(proposal.status),
            proposalStatusName: PROPOSAL_STATUS_NAMES[Number(proposal.status)] ?? "UNKNOWN",
            reason: "optimistic_bond",
          };
          claimablePayouts.push(bondEntry);
          pendingActions.push(bondEntry);
        } else if (
          challengerAddr &&
          challengerAddr !== ZERO_EVM_ADDRESS &&
          Number(proposal.status) === 2 &&
          !Boolean(proposal.challengerClaimed) &&
          entitlements.challenger === 0n &&
          BigInt(proposal.bondAmount ?? "0") > 0n &&
          (!normalizedAccount || challengerAddr === normalizedAccount)
        ) {
          activePositions.push({
            family: "evm",
            chainId: Number(row.chain_id),
            kind: row.kind,
            contract: row.contract_address,
            marketId: row.market_id,
            marketKey,
            account: challengerAddr,
            role: "challenger",
            status,
            statusName: row.status_name,
            proposalStatus: Number(proposal.status),
            proposalStatusName: PROPOSAL_STATUS_NAMES[Number(proposal.status)] ?? "UNKNOWN",
            totalStake: String(proposal.bondAmount ?? "0"),
            bondAmount: String(proposal.bondAmount ?? "0"),
            outcomeStakes: null,
            claimed: false,
          });
        }
      }
    }

    for (const position of positionRows) {
      if (normalizedAccount && position.account.toLowerCase() !== normalizedAccount) continue;
      const marketRow = marketByKey.get(
        `${position.chain_id}:${position.kind}:${position.contract_address}:${position.market_id}`,
      );
      if (!marketRow) continue;
      const marketKey = `evm:${position.chain_id}:${
        position.kind === "core" ? "core" : "pool"
      }:${position.contract_address}:${position.market_id}`;
      const normalizedMarket =
        position.kind === "core" ? normalizeEvmCoreMarket(marketRow) : normalizeEvmPoolMarket(marketRow);

      const status = Number(marketRow.status);
      const isActive =
        (position.kind === "core" && (status === 1 || status === 2)) ||
        (position.kind === "pool" && status === 1 && BigInt(position.total_stake) > 0n);
      if (isActive) {
        activePositions.push({
          family: "evm",
          chainId: Number(position.chain_id),
          kind: position.kind,
          contract: position.contract_address,
          marketId: position.market_id,
          marketKey: normalizedMarket.marketKey,
          account: position.account,
          status,
          statusName: marketRow.status_name,
          totalStake: position.total_stake,
          outcomeStakes: position.outcome_stakes_json
            ? JSON.parse(position.outcome_stakes_json)
            : null,
          claimed: Boolean(position.claimed),
        });
      }

      const isResolved =
        (position.kind === "core" && status === 4) ||
        (position.kind === "pool" && status === 2);
      if (isResolved && !Boolean(position.claimed)) {
        let payout = 0n;
        if (position.kind === "core") {
          payout = computeEvmCorePayout(normalizedMarket, position.account);
        } else {
          const outcomePools = marketRow.outcome_pools_json
            ? JSON.parse(marketRow.outcome_pools_json)
            : [];
          const poolLike = {
            finalOutcome: Number(marketRow.final_outcome),
            totalPool: BigInt(marketRow.total_pool ?? "0"),
            outcomePools,
          };
          const positionLike = {
            totalStake: BigInt(position.total_stake ?? "0"),
            outcomeStakes: position.outcome_stakes_json
              ? JSON.parse(position.outcome_stakes_json)
              : [],
          };
          payout = computeEvmPoolPayout(poolLike, positionLike);
        }
        if (payout > 0n) {
          claimablePayouts.push({
            family: "evm",
            chainId: Number(position.chain_id),
            kind: position.kind,
            contract: position.contract_address,
            marketId: position.market_id,
            marketKey: normalizedMarket.marketKey,
            account: position.account,
            amount: payout.toString(),
            finalOutcome: Number(marketRow.final_outcome),
          });
        }
      }
    }

    return {
      activePositions,
      pendingActions,
      claimablePayouts,
      reclaimableRent,
      markets,
    };
  }

  function computeSolanaPoolPayout(pool, position) {
    const finalOutcome = Number(pool.final_outcome ?? 0);
    const totalStake = BigInt(position.total_stake ?? "0");
    if (finalOutcome === 0) return totalStake;
    const outcomeStakes = JSON.parse(position.outcome_stakes_json || "[]");
    const winStake = BigInt(outcomeStakes[finalOutcome - 1] ?? "0");
    if (winStake === 0n) return 0n;
    const totalPool = BigInt(pool.total_pool ?? "0");
    const outcomePools = JSON.parse(pool.outcome_pools_json || "[]");
    const winPool = BigInt(outcomePools[finalOutcome - 1] ?? "0");
    if (winPool === 0n) return 0n;
    return (winStake * totalPool) / winPool;
  }

  function computeSolanaCorePayout(betRow, account) {
    const finalOutcome = betRow.final_outcome;
    if (finalOutcome === "Void") {
      if (account === betRow.maker) return BigInt(betRow.maker_stake ?? "0");
      if (account === betRow.taker) return BigInt(betRow.taker_stake ?? "0");
      return 0n;
    }
    const winner = finalOutcome === "MakerWins" ? betRow.maker : betRow.taker;
    if (account !== winner) return 0n;
    return BigInt(betRow.maker_stake ?? "0") + BigInt(betRow.taker_stake ?? "0");
  }

  function normalizeSolanaBet(row) {
    return {
      family: "solana",
      cluster: row.cluster,
      programId: row.program_id,
      kind: "core",
      address: row.address,
      marketId: row.address,
      marketKey: `solana:${row.program_id}:${row.address}`,
      status: row.status,
      finalOutcome: row.final_outcome,
      maker: row.maker,
      taker: row.taker,
      mint: row.mint,
      vault: row.vault,
      createdSlot: row.created_slot,
      createdAt: row.created_at,
      makerStake: row.maker_stake,
      takerStake: row.taker_stake,
      acceptDeadline: row.accept_deadline,
      lockedAt: row.locked_at,
      expiry: row.expiry,
      resolveDeadline: row.resolve_deadline,
      termsHash: row.terms_hash,
      makerClaimed: Boolean(row.maker_claimed),
      takerClaimed: Boolean(row.taker_claimed),
      resolver: JSON.parse(row.resolver_json || "null"),
      resolverKind: row.resolver_kind,
      members: JSON.parse(row.members_json || "[]"),
      lamports: row.lamports,
    };
  }

  function normalizeSolanaPool(row) {
    return {
      family: "solana",
      cluster: row.cluster,
      programId: row.program_id,
      kind: "pool",
      address: row.address,
      marketId: row.address,
      marketKey: `solana:${row.program_id}:${row.address}`,
      status: row.status,
      finalOutcome: Number(row.final_outcome ?? 0),
      numOutcomes: Number(row.num_outcomes),
      activeOutcomesCount: Number(row.active_outcomes_count),
      creator: row.creator,
      mint: row.mint,
      vault: row.vault,
      gateSigner: row.gate_signer,
      createdSlot: row.created_slot,
      createdAt: row.created_at,
      bettingCloseTime: row.betting_close_time,
      expiry: row.expiry,
      resolveDeadline: row.resolve_deadline,
      maxStakePerUser: row.max_stake_per_user,
      totalPool: row.total_pool,
      outcomePools: JSON.parse(row.outcome_pools_json || "[]"),
      termsHash: row.terms_hash,
      resolver: JSON.parse(row.resolver_json || "null"),
      resolverKind: row.resolver_kind,
      members: JSON.parse(row.members_json || "[]"),
      lamports: row.lamports,
    };
  }

  function computeSolanaPortfolio({ account, cluster }) {
    const nowSec = resolveNowSeconds();
    const clusterFilter = cluster ? "WHERE cluster = ?" : "";
    const clusterArgs = cluster ? [cluster] : [];
    const betRows = db
      .prepare(`SELECT * FROM solana_bets ${clusterFilter} ORDER BY cluster, program_id, address`)
      .all(...clusterArgs);
    const poolRows = db
      .prepare(`SELECT * FROM solana_pools ${clusterFilter} ORDER BY cluster, program_id, address`)
      .all(...clusterArgs);
    const positionRows = db
      .prepare(`SELECT * FROM solana_positions ${clusterFilter} ORDER BY cluster, program_id, address`)
      .all(...clusterArgs);
    const tallyRows = db
      .prepare(`SELECT * FROM solana_vote_tallies ${clusterFilter} ORDER BY cluster, program_id, address`)
      .all(...clusterArgs);
    const stateRows = db
      .prepare(`SELECT * FROM solana_optimistic_states ${clusterFilter} ORDER BY cluster, program_id, address`)
      .all(...clusterArgs);
    const optTallyRows = db
      .prepare(`SELECT * FROM solana_optimistic_tallies ${clusterFilter} ORDER BY cluster, program_id, address`)
      .all(...clusterArgs);

    const betByAddress = new Map();
    const poolByAddress = new Map();
    const stateByMarket = new Map();
    const bettorsBySolanaPool = new Map();
    for (const bet of betRows) betByAddress.set(`${bet.cluster}:${bet.program_id}:${bet.address}`, bet);
    for (const pool of poolRows) poolByAddress.set(`${pool.cluster}:${pool.program_id}:${pool.address}`, pool);
    for (const state of stateRows) {
      const key = `${state.cluster}:${state.program_id}:${state.market}`;
      if (!stateByMarket.has(key)) stateByMarket.set(key, state);
    }
    for (const position of positionRows) {
      if (BigInt(position.total_stake ?? "0") <= 0n) continue;
      const key = `${position.cluster}:${position.program_id}:${position.pool}`;
      if (!bettorsBySolanaPool.has(key)) bettorsBySolanaPool.set(key, new Set());
      bettorsBySolanaPool.get(key).add(position.bettor);
    }

    const isAccountInvolvedInSolanaBet = (bet, state) => {
      if (!account) return true;
      if (bet.maker === account) return true;
      if (bet.taker && bet.taker !== SYSTEM_PROGRAM_ID && bet.taker === account) return true;
      const members = JSON.parse(bet.members_json || "[]");
      if (members.includes(account)) return true;
      if (state) {
        if (state.proposer === account) return true;
        if (state.challenger !== SYSTEM_PROGRAM_ID && state.challenger === account) return true;
      }
      return false;
    };

    const isAccountInvolvedInSolanaPool = (pool, state) => {
      if (!account) return true;
      if (pool.creator === account) return true;
      if (pool.gate_signer && pool.gate_signer !== SYSTEM_PROGRAM_ID && pool.gate_signer === account) return true;
      if (bettorsBySolanaPool.get(`${pool.cluster}:${pool.program_id}:${pool.address}`)?.has(account)) return true;
      const members = JSON.parse(pool.members_json || "[]");
      if (members.includes(account)) return true;
      if (state) {
        if (state.proposer === account) return true;
        if (state.challenger !== SYSTEM_PROGRAM_ID && state.challenger === account) return true;
      }
      return false;
    };

    const activePositions = [];
    const pendingActions = [];
    const claimablePayouts = [];
    const reclaimableRent = [];
    const markets = [];

    for (const bet of betRows) {
      markets.push(normalizeSolanaBet(bet));
      const marketKey = `solana:${bet.program_id}:${bet.address}`;
      const now = BigInt(nowSec);
      const state = stateByMarket.get(`${bet.cluster}:${bet.program_id}:${bet.address}`);
      if (
        bet.status === "Open" &&
        bet.taker &&
        bet.taker !== SYSTEM_PROGRAM_ID &&
        now <= BigInt(bet.accept_deadline ?? "0") &&
        (!account || bet.taker === account)
      ) {
        pendingActions.push({
          family: "solana",
          cluster: bet.cluster,
          programId: bet.program_id,
          kind: "core",
          marketId: bet.address,
          marketKey,
          account: bet.taker,
          action: "AcceptBet",
          amount: bet.taker_stake,
          reason: "designated_taker",
        });
      }
      if (bet.status === "Locked" && isAccountInvolvedInSolanaBet(bet, state)) {
        if (now > BigInt(bet.resolve_deadline)) {
          pendingActions.push({
            family: "solana",
            cluster: bet.cluster,
            programId: bet.program_id,
            kind: "core",
            marketId: bet.address,
            marketKey,
            action: "TriggerTimeoutVoidBet",
            reason: "resolve_deadline_passed",
          });
        }
        const resolver = JSON.parse(bet.resolver_json || "null");
        const members = JSON.parse(bet.members_json || "[]");
        if (
          account &&
          (resolver?.kind === "SocialMultisigInline" || resolver?.kind === "SocialMultisigSet") &&
          members.includes(account) &&
          now <= BigInt(bet.resolve_deadline) &&
          (Boolean(resolver.config?.allowEarlyResolve) || now >= BigInt(bet.expiry)) &&
          !(Boolean(resolver.config?.forbidStakedWitness) && (account === bet.maker || account === bet.taker))
        ) {
          pendingActions.push({
            family: "solana",
            cluster: bet.cluster,
            programId: bet.program_id,
            kind: "core",
            marketId: bet.address,
            marketKey,
            account,
            action: "RecordWitnessVotes",
            reason: "witness_duty",
          });
        }
        if (resolver?.kind === "OptimisticBond") {
          if (
            account &&
            state &&
            state.status === "Challenged" &&
            members.includes(account) &&
            now <= BigInt(bet.resolve_deadline) &&
            !(Boolean(resolver.config?.forbidStakedArbiter) && (account === bet.maker || account === bet.taker))
          ) {
            pendingActions.push({
              family: "solana",
              cluster: bet.cluster,
              programId: bet.program_id,
              kind: "core",
              marketId: bet.address,
              marketKey,
              account,
              action: "RecordArbitrateVotes",
              reason: "arbiter_duty",
            });
          }
          if (
            state &&
            now <= BigInt(bet.resolve_deadline) &&
            ((state.status === "Proposed" && now > BigInt(state.challenge_deadline)) ||
              state.status === "Arbitrated")
          ) {
            const outcome =
              state.status === "Arbitrated"
                ? Number(state.final_outcome)
                : Number(state.proposed_outcome);
            pendingActions.push({
              family: "solana",
              cluster: bet.cluster,
              programId: bet.program_id,
              kind: "core",
              marketId: bet.address,
              marketKey,
              action: "ResolveBet",
              resolver: "optimistic",
              proofAccount: state.address,
              outcome,
              proposalStatus: state.status,
              reason:
                state.status === "Arbitrated"
                  ? "arbitrated"
                  : "challenge_window_elapsed",
            });
          }
        }
      }
    }

    for (const pool of poolRows) {
      markets.push(normalizeSolanaPool(pool));
      const marketKey = `solana:${pool.program_id}:${pool.address}`;
      const state = stateByMarket.get(`${pool.cluster}:${pool.program_id}:${pool.address}`);
      if (pool.status === "Open" && isAccountInvolvedInSolanaPool(pool, state)) {
        const now = BigInt(nowSec);
        const closeTime = BigInt(pool.betting_close_time ?? "0");
        const resolveDeadline = BigInt(pool.resolve_deadline ?? "0");
        if (now >= closeTime && Number(pool.active_outcomes_count) < 2) {
          pendingActions.push({
            family: "solana",
            cluster: pool.cluster,
            programId: pool.program_id,
            kind: "pool",
            marketId: pool.address,
            marketKey,
            action: "VoidUnmatchedPool",
            reason: "unmatched_pool",
          });
        }
        if (now > resolveDeadline) {
          pendingActions.push({
            family: "solana",
            cluster: pool.cluster,
            programId: pool.program_id,
            kind: "pool",
            marketId: pool.address,
            marketKey,
            action: "TriggerTimeoutVoidPool",
            reason: "resolve_deadline_passed",
          });
        }
        const resolver = JSON.parse(pool.resolver_json || "null");
        const members = JSON.parse(pool.members_json || "[]");
        const accountHasPoolStake =
          Boolean(account) &&
          Boolean(bettorsBySolanaPool.get(`${pool.cluster}:${pool.program_id}:${pool.address}`)?.has(account));
        if (
          account &&
          now >= closeTime &&
          Number(pool.active_outcomes_count) >= 2 &&
          (resolver?.kind === "SocialMultisigInline" || resolver?.kind === "SocialMultisigSet") &&
          members.includes(account) &&
          now <= resolveDeadline &&
          (Boolean(resolver.config?.allowEarlyResolve) || now >= BigInt(pool.expiry ?? "0")) &&
          !(Boolean(resolver.config?.forbidStakedWitness) && accountHasPoolStake)
        ) {
          pendingActions.push({
            family: "solana",
            cluster: pool.cluster,
            programId: pool.program_id,
            kind: "pool",
            marketId: pool.address,
            marketKey,
            account,
            action: "RecordWitnessVotes",
            reason: "witness_duty",
          });
        }
        if (resolver?.kind === "OptimisticBond") {
          if (
            account &&
            state &&
            state.status === "Challenged" &&
            members.includes(account) &&
            now <= resolveDeadline &&
            !(Boolean(resolver.config?.forbidStakedArbiter) && accountHasPoolStake)
          ) {
            pendingActions.push({
              family: "solana",
              cluster: pool.cluster,
              programId: pool.program_id,
              kind: "pool",
              marketId: pool.address,
              marketKey,
              account,
              action: "RecordArbitrateVotes",
              reason: "arbiter_duty",
            });
          }
          if (
            state &&
            now >= closeTime &&
            Number(pool.active_outcomes_count) >= 2 &&
            now <= resolveDeadline &&
            ((state.status === "Proposed" && now > BigInt(state.challenge_deadline)) ||
              state.status === "Arbitrated")
          ) {
            const outcome =
              state.status === "Arbitrated"
                ? Number(state.final_outcome)
                : Number(state.proposed_outcome);
            pendingActions.push({
              family: "solana",
              cluster: pool.cluster,
              programId: pool.program_id,
              kind: "pool",
              marketId: pool.address,
              marketKey,
              action: "ResolvePool",
              resolver: "optimistic",
              proofAccount: state.address,
              outcome,
              proposalStatus: state.status,
              reason:
                state.status === "Arbitrated" ? "arbitrated" : "challenge_window_elapsed",
            });
          }
        }
      }
    }

    for (const position of positionRows) {
      const pool = poolByAddress.get(`${position.cluster}:${position.program_id}:${position.pool}`);
      if (!pool) continue;
      const marketKey = `solana:${position.program_id}:${position.pool}`;
      const accountMatches = !account || position.bettor === account;
      if (accountMatches && pool.status === "Open" && BigInt(position.total_stake) > 0n) {
        activePositions.push({
          family: "solana",
          cluster: position.cluster,
          programId: position.program_id,
          kind: "pool",
          address: position.address,
          pool: position.pool,
          bettor: position.bettor,
          marketKey,
          status: pool.status,
          totalStake: position.total_stake,
          outcomeStakes: JSON.parse(position.outcome_stakes_json || "[]"),
          claimed: Boolean(position.claimed),
          lamports: position.lamports,
        });
      }
      const payout = computeSolanaPoolPayout(pool, position);
      const closeableRent =
        pool.status === "Resolved" && (Boolean(position.claimed) || payout === 0n);
      if (closeableRent && accountMatches) {
        reclaimableRent.push({
          family: "solana",
          cluster: position.cluster,
          programId: position.program_id,
          kind: "pool",
          marketKind: "Pool",
          marketId: position.pool,
          accountType: "pool_position",
          address: position.address,
          owner: position.bettor,
          lamports: position.lamports,
          marketKey,
        });
      }
      if (accountMatches && pool.status === "Resolved" && !Boolean(position.claimed) && payout > 0n) {
        claimablePayouts.push({
          family: "solana",
          cluster: position.cluster,
          programId: position.program_id,
          kind: "pool",
          marketId: position.pool,
          marketKey,
          account: position.bettor,
          positionAddress: position.address,
          amount: payout.toString(),
        });
      }
    }

    for (const bet of betRows) {
      const marketKey = `solana:${bet.program_id}:${bet.address}`;
      const accounts = [
        { account: bet.maker, stake: bet.maker_stake, claimed: Boolean(bet.maker_claimed) },
      ];
      // Designated taker only holds an active staked position once accepted (Locked or Resolved).
      if (
        bet.taker &&
        bet.taker !== SYSTEM_PROGRAM_ID &&
        (bet.status === "Locked" || bet.status === "Resolved")
      ) {
        accounts.push({ account: bet.taker, stake: bet.taker_stake, claimed: Boolean(bet.taker_claimed) });
      }
      for (const entry of accounts) {
        if (bet.status === "Open" || bet.status === "Locked") {
          if (!account || entry.account === account) {
            activePositions.push({
              family: "solana",
              cluster: bet.cluster,
              programId: bet.program_id,
              kind: "core",
              address: bet.address,
              marketId: bet.address,
              marketKey,
              account: entry.account,
              status: bet.status,
              totalStake: entry.stake,
            });
          }
        }
        if (bet.status === "Resolved" && !entry.claimed && (!account || entry.account === account)) {
          const payout = computeSolanaCorePayout(bet, entry.account);
          if (payout > 0n) {
            claimablePayouts.push({
              family: "solana",
              cluster: bet.cluster,
              programId: bet.program_id,
              kind: "core",
              marketId: bet.address,
              marketKey,
              account: entry.account,
              amount: payout.toString(),
            });
          }
        }
      }
    }

    for (const tally of tallyRows) {
      const market = tally.market_kind === "Core"
        ? betByAddress.get(`${tally.cluster}:${tally.program_id}:${tally.market}`)
        : poolByAddress.get(`${tally.cluster}:${tally.program_id}:${tally.market}`);
      const terminal =
        tally.market_kind === "Core"
          ? market && (market.status === "Resolved" || market.status === "Cancelled")
          : market && market.status === "Resolved";
      if (terminal && (!account || tally.payer === account)) {
        reclaimableRent.push({
          family: "solana",
          cluster: tally.cluster,
          programId: tally.program_id,
          kind: tally.market_kind === "Core" ? "core" : "pool",
          marketKind: tally.market_kind,
          marketId: tally.market,
          accountType: "vote_tally",
          address: tally.address,
          owner: tally.payer,
          lamports: tally.lamports,
          marketKey: `solana:${tally.program_id}:${tally.market}`,
        });
      }
    }

    for (const state of stateRows) {
      const market = state.market_kind === "Core"
        ? betByAddress.get(`${state.cluster}:${state.program_id}:${state.market}`)
        : poolByAddress.get(`${state.cluster}:${state.program_id}:${state.market}`);
      if (!market) continue;
      const kind = state.market_kind === "Core" ? "core" : "pool";
      const marketKey = `solana:${state.program_id}:${state.market}`;
      const now = BigInt(nowSec);
      const bond = BigInt(state.bond_amount ?? "0");
      const marketUnresolved =
        state.market_kind === "Core" ? market.status === "Locked" : market.status === "Open";
      let proposerEntitlement = 0n;
      let challengerEntitlement = 0n;
      if (state.status === "Proposed") {
        if (now > BigInt(state.challenge_deadline) || !marketUnresolved) proposerEntitlement = bond;
      } else if (state.status === "Challenged") {
        if (now > BigInt(market.resolve_deadline) || !marketUnresolved) {
          proposerEntitlement = bond;
          challengerEntitlement = bond;
        }
      } else if (state.status === "Arbitrated") {
        if (state.refund_both_bonds === 1 || state.refund_both_bonds === true) {
          proposerEntitlement = bond;
          challengerEntitlement = bond;
        } else if (Number(state.final_outcome) === Number(state.proposed_outcome)) {
          proposerEntitlement = bond * 2n;
        } else {
          challengerEntitlement = bond * 2n;
        }
      }

      if (
        proposerEntitlement > 0n &&
        !Boolean(state.proposer_claimed) &&
        (!account || state.proposer === account)
      ) {
        const bondItem = {
          family: "solana",
          cluster: state.cluster,
          programId: state.program_id,
          kind,
          marketId: state.market,
          marketKey,
          account: state.proposer,
          action: "ClaimOptimisticBond",
          amount: proposerEntitlement.toString(),
          proposalStatus: state.status,
          reason: "optimistic_bond",
        };
        claimablePayouts.push(bondItem);
        pendingActions.push(bondItem);
      } else if (
        (state.status === "Proposed" || state.status === "Challenged") &&
        proposerEntitlement === 0n &&
        !Boolean(state.proposer_claimed) &&
        bond > 0n &&
        (!account || state.proposer === account)
      ) {
        activePositions.push({
          family: "solana",
          cluster: state.cluster,
          programId: state.program_id,
          kind,
          address: state.address,
          marketId: state.market,
          marketKey,
          account: state.proposer,
          role: "proposer",
          status: market.status,
          proposalStatus: state.status,
          totalStake: state.bond_amount,
          bondAmount: state.bond_amount,
          claimed: false,
          lamports: state.lamports,
        });
      }
      if (
        state.challenger !== SYSTEM_PROGRAM_ID &&
        challengerEntitlement > 0n &&
        !Boolean(state.challenger_claimed) &&
        (!account || state.challenger === account)
      ) {
        const bondItem = {
          family: "solana",
          cluster: state.cluster,
          programId: state.program_id,
          kind,
          marketId: state.market,
          marketKey,
          account: state.challenger,
          action: "ClaimOptimisticBond",
          amount: challengerEntitlement.toString(),
          proposalStatus: state.status,
          reason: "optimistic_bond",
        };
        claimablePayouts.push(bondItem);
        pendingActions.push(bondItem);
      } else if (
        state.status === "Challenged" &&
        state.challenger !== SYSTEM_PROGRAM_ID &&
        challengerEntitlement === 0n &&
        !Boolean(state.challenger_claimed) &&
        bond > 0n &&
        (!account || state.challenger === account)
      ) {
        activePositions.push({
          family: "solana",
          cluster: state.cluster,
          programId: state.program_id,
          kind,
          address: state.address,
          marketId: state.market,
          marketKey,
          account: state.challenger,
          role: "challenger",
          status: market.status,
          proposalStatus: state.status,
          totalStake: state.bond_amount,
          bondAmount: state.bond_amount,
          claimed: false,
          lamports: state.lamports,
        });
      }

      const terminal =
        (state.market_kind === "Core" && (market.status === "Resolved" || market.status === "Cancelled")) ||
        (state.market_kind === "Pool" && market.status === "Resolved") ||
        now > BigInt(market.resolve_deadline);
      if (!terminal) continue;
      const owedProposer = proposerEntitlement > 0n;
      const owedChallenger = challengerEntitlement > 0n;
      const allClaimed =
        (!owedProposer || Boolean(state.proposer_claimed)) &&
        (!owedChallenger ||
          state.challenger === SYSTEM_PROGRAM_ID ||
          Boolean(state.challenger_claimed));
      if (allClaimed && (!account || state.proposer === account)) {
        reclaimableRent.push({
          family: "solana",
          cluster: state.cluster,
          programId: state.program_id,
          kind,
          marketKind: state.market_kind,
          marketId: state.market,
          accountType: "optimistic_state",
          address: state.address,
          owner: state.proposer,
          lamports: state.lamports,
          marketKey,
        });
      }
    }

    for (const tally of optTallyRows) {
      const market = tally.market_kind === "Core"
        ? betByAddress.get(`${tally.cluster}:${tally.program_id}:${tally.market}`)
        : poolByAddress.get(`${tally.cluster}:${tally.program_id}:${tally.market}`);
      const state = stateByMarket.get(`${tally.cluster}:${tally.program_id}:${tally.market}`);
      const now = BigInt(nowSec);
      const marketTerminal = market
        ? tally.market_kind === "Core"
          ? market.status === "Resolved" || market.status === "Cancelled"
          : market.status === "Resolved"
        : false;
      const deadlinePassed = market
        ? now > BigInt(market.resolve_deadline)
        : state
          ? now > BigInt(state.challenge_deadline)
          : false;
      const stateArbitratedOrClosed =
        !state || state.status === "Arbitrated";
      if ((marketTerminal || deadlinePassed || stateArbitratedOrClosed) && (!account || tally.payer === account)) {
        reclaimableRent.push({
          family: "solana",
          cluster: tally.cluster,
          programId: tally.program_id,
          kind: tally.market_kind === "Core" ? "core" : "pool",
          marketKind: tally.market_kind,
          marketId: tally.market,
          accountType: "optimistic_tally",
          address: tally.address,
          owner: tally.payer,
          lamports: tally.lamports,
          marketKey: `solana:${tally.program_id}:${tally.market}`,
        });
      }
    }

    return {
      activePositions,
      pendingActions,
      claimablePayouts,
      reclaimableRent,
      markets,
    };
  }

  function resolveFamily(queryFamily, account) {
    if (queryFamily === "evm" || queryFamily === "solana" || queryFamily === "all") {
      return queryFamily;
    }
    if (queryFamily !== null && queryFamily !== undefined && queryFamily !== "") {
      throw new CompanionHttpError(400, "bad_request", "family must be evm, solana, or all");
    }
    if (typeof account === "string" && account.startsWith("0x")) return "evm";
    if (typeof account === "string" && parseSolanaPubkey(account) !== null) return "solana";
    if (Object.keys(evmRpcs).length > 0 && Object.keys(solanaRpcs).length === 0) return "evm";
    if (Object.keys(solanaRpcs).length > 0 && Object.keys(evmRpcs).length === 0) return "solana";
    return "all";
  }

  function handleMarketsOrPortfolio(res, searchParams, includeMarkets) {
    const rawFamily = searchParams.get("family")?.toLowerCase() ?? null;
    const rawAccount = searchParams.get("account");
    const family = resolveFamily(rawFamily, rawAccount);
    const chainIdRaw = searchParams.get("chainId");
    const chainId = chainIdRaw ? Number(parseUintValue(chainIdRaw, "chainId", BigInt(Number.MAX_SAFE_INTEGER))) : null;
    const cluster = searchParams.get("cluster");

    let account = rawAccount;
    if (account && family === "evm") {
      try {
        account = normalizeEvmAddress(account, "account");
      } catch {
        throw new CompanionHttpError(400, "bad_request", "account must be a valid EVM address");
      }
    } else if (account && family === "solana") {
      account = parseSolanaPubkeyExact(account, "account", { allowDefault: true });
    }

    const evmData =
      family === "evm" || family === "all"
        ? computeEvmPortfolio({ account: family === "all" ? null : account, chainId })
        : { activePositions: [], pendingActions: [], claimablePayouts: [], reclaimableRent: [], markets: [] };
    const solanaData =
      family === "solana" || family === "all"
        ? computeSolanaPortfolio({ account: family === "all" ? null : account, cluster })
        : { activePositions: [], pendingActions: [], claimablePayouts: [], reclaimableRent: [], markets: [] };

    const result = {
      ok: true,
      family,
      account: account ?? null,
      activePositions: [...evmData.activePositions, ...solanaData.activePositions],
      pendingActions: [...evmData.pendingActions, ...solanaData.pendingActions],
      claimablePayouts: [...evmData.claimablePayouts, ...solanaData.claimablePayouts],
      reclaimableRent: [...evmData.reclaimableRent, ...solanaData.reclaimableRent],
    };
    if (includeMarkets) {
      const statusFilter = searchParams.get("status")?.trim().toLowerCase() ?? null;
      const participantRaw = searchParams.get("participant")?.trim() ?? null;
      const witnessRaw = searchParams.get("witness")?.trim() ?? null;
      const participantEvm = participantRaw && participantRaw.startsWith("0x") ? participantRaw.toLowerCase() : null;
      const witnessEvm = witnessRaw && witnessRaw.startsWith("0x") ? witnessRaw.toLowerCase() : null;

      const evmBettors = participantEvm
        ? new Set(
            db
              .prepare("SELECT chain_id, contract_address, market_id FROM evm_positions WHERE kind = 'pool' AND account = ?")
              .all(participantEvm)
              .map((r) => `${r.chain_id}:${r.contract_address}:${r.market_id}`),
          )
        : null;
      const solanaBettors =
        participantRaw && !participantEvm
          ? new Set(
              db
                .prepare("SELECT cluster, program_id, pool FROM solana_positions WHERE bettor = ? AND CAST(total_stake AS INTEGER) > 0")
                .all(participantRaw)
                .map((r) => `${r.cluster}:${r.program_id}:${r.pool}`),
            )
          : null;
      const solanaOptimisticParticipants =
        participantRaw && !participantEvm
          ? new Set(
              db
                .prepare(
                  "SELECT cluster, program_id, market FROM solana_optimistic_states WHERE proposer = ? OR (challenger != ? AND challenger = ?)",
                )
                .all(participantRaw, SYSTEM_PROGRAM_ID, participantRaw)
                .map((r) => `${r.cluster}:${r.program_id}:${r.market}`),
            )
          : null;

      let combinedMarkets = [...evmData.markets, ...solanaData.markets];
      if (statusFilter) {
        combinedMarkets = combinedMarkets.filter((m) => {
          const s1 = String(m.status ?? "").toLowerCase();
          const s2 = String(m.statusName ?? "").toLowerCase();
          return s1 === statusFilter || s2 === statusFilter;
        });
      }
      if (participantRaw) {
        combinedMarkets = combinedMarkets.filter((m) => {
          if (m.family === "evm") {
            if (!participantEvm) return false;
            if (m.maker && m.maker.toLowerCase() === participantEvm) return true;
            if (m.taker && m.taker.toLowerCase() !== ZERO_EVM_ADDRESS && m.taker.toLowerCase() === participantEvm) {
              return true;
            }
            if (m.creator && m.creator.toLowerCase() === participantEvm) return true;
            if (m.proposal?.proposer && String(m.proposal.proposer).toLowerCase() === participantEvm) return true;
            if (
              m.proposal?.challenger &&
              String(m.proposal.challenger).toLowerCase() !== ZERO_EVM_ADDRESS &&
              String(m.proposal.challenger).toLowerCase() === participantEvm
            ) {
              return true;
            }
            return Boolean(evmBettors?.has(`${m.chainId}:${m.contract}:${m.marketId}`));
          }
          if (m.maker === participantRaw) return true;
          if (m.taker && m.taker !== SYSTEM_PROGRAM_ID && m.taker === participantRaw) return true;
          if (m.creator === participantRaw) return true;
          if (solanaOptimisticParticipants?.has(`${m.cluster}:${m.programId}:${m.address}`)) {
            return true;
          }
          return Boolean(solanaBettors?.has(`${m.cluster}:${m.programId}:${m.address}`));
        });
      }
      if (witnessRaw) {
        combinedMarkets = combinedMarkets.filter((m) => {
          const members = Array.isArray(m.members) ? m.members : [];
          if (m.family === "evm") {
            if (!witnessEvm) return false;
            return members.some((entry) => String(entry).toLowerCase() === witnessEvm);
          }
          return members.includes(witnessRaw);
        });
      }
      result.markets = combinedMarkets;
    }
    sendJson(res, 200, result);
  }

  function handleHealth(res) {
    const evmRpcRedacted = {};
    for (const chainId of Object.keys(evmRpcs).sort((a, b) => Number(a) - Number(b))) {
      evmRpcRedacted[String(chainId)] = redactRpcUrl(evmRpcs[chainId]);
    }
    const solanaRpcRedacted = {};
    for (const cluster of Object.keys(solanaRpcs).sort()) {
      solanaRpcRedacted[cluster] = redactRpcUrl(solanaRpcs[cluster]);
    }
    const solanaProgramRedacted = {};
    for (const cluster of Object.keys(solanaPrograms).sort()) {
      solanaProgramRedacted[cluster] = solanaPrograms[cluster];
    }
    const cursorRows = db
      .prepare("SELECT cursor_key, chain_or_cluster, cursor_value, updated_at FROM sync_cursors ORDER BY cursor_key ASC")
      .all();
    const syncCursors = {};
    for (const row of cursorRows) {
      syncCursors[row.cursor_key] = {
        target: row.chain_or_cluster,
        cursor: row.cursor_value,
        updatedAt: row.updated_at,
      };
    }
    const counts = {
      terms: Number(db.prepare("SELECT COUNT(*) AS n FROM terms").get()?.n ?? 0),
      tickets: Number(db.prepare("SELECT COUNT(*) AS n FROM tickets").get()?.n ?? 0),
      evmMarkets: Number(db.prepare("SELECT COUNT(*) AS n FROM evm_markets").get()?.n ?? 0),
      solanaMarkets:
        Number(db.prepare("SELECT COUNT(*) AS n FROM solana_bets").get()?.n ?? 0) +
        Number(db.prepare("SELECT COUNT(*) AS n FROM solana_pools").get()?.n ?? 0),
    };
    sendJson(res, 200, {
      ok: true,
      service: "openbet-companion",
      host,
      db: dbPath,
      pollMs,
      evmRpc: evmRpcRedacted,
      solanaRpc: solanaRpcRedacted,
      solanaProgram: solanaProgramRedacted,
      evmChains: Object.keys(evmRpcs).sort((a, b) => Number(a) - Number(b)),
      solanaClusters: [...new Set([...Object.keys(solanaRpcs), ...Object.keys(solanaPrograms)])].sort(),
      syncCursors,
      counts,
      nowSec: resolveNowSeconds(),
    });
  }

  /* ---------------------------------------------------------------------- */
  /* HTTP routing                                                           */
  /* ---------------------------------------------------------------------- */

  async function handleRequest(req, res) {
    if (req.method === "OPTIONS") {
      setCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url, "http://127.0.0.1");
    const segments = url.pathname.split("/").filter(Boolean);
    try {
      if (segments.length === 2 && segments[0] === "v1" && segments[1] === "health" && req.method === "GET") {
        handleHealth(res);
        return;
      }

      if (segments.length === 3 && segments[0] === "v1" && segments[1] === "terms") {
        let termsHash;
        try {
          termsHash = decodeURIComponent(segments[2]);
        } catch {
          throw new CompanionHttpError(400, "invalid_terms_hash", "invalid termsHash encoding");
        }
        if (req.method === "PUT") {
          if (!checkRateLimit(clientIp(req))) {
            throw new CompanionHttpError(429, "rate_limited", "write rate limit exceeded");
          }
          await handlePutTerms(req, res, termsHash);
          return;
        }
        if (req.method === "GET") {
          handleGetTerms(res, termsHash);
          return;
        }
        throw new CompanionHttpError(405, "method_not_allowed", "method not allowed");
      }

      if (segments.length === 2 && segments[0] === "v1" && segments[1] === "tickets") {
        if (req.method === "POST") {
          if (!checkRateLimit(clientIp(req))) {
            throw new CompanionHttpError(429, "rate_limited", "write rate limit exceeded");
          }
          const { tooLarge, buffer } = await readLimitedBody(req, MAX_TICKET_BODY_BYTES);
          if (tooLarge) {
            throw new CompanionHttpError(413, "payload_too_large", "ticket body exceeds 16384 bytes");
          }
          const ticket = parseJsonBuffer(buffer, "invalid_ticket");
          await handlePostTicket(res, ticket);
          return;
        }
        if (req.method === "GET") {
          handleGetTickets(res, url.searchParams);
          return;
        }
        throw new CompanionHttpError(405, "method_not_allowed", "method not allowed");
      }

      if (segments.length === 2 && segments[0] === "v1" && segments[1] === "markets" && req.method === "GET") {
        handleMarketsOrPortfolio(res, url.searchParams, true);
        return;
      }

      if (segments.length === 2 && segments[0] === "v1" && segments[1] === "portfolio" && req.method === "GET") {
        handleMarketsOrPortfolio(res, url.searchParams, false);
        return;
      }

      throw new CompanionHttpError(404, "not_found", "route not found");
    } catch (error) {
      if (error instanceof CompanionHttpError) {
        sendJson(res, error.status, {
          ok: false,
          error: error.code,
          ...(error.message ? { message: error.message } : {}),
          ...(error.extra ?? {}),
        });
        return;
      }
      if (!res.writableEnded) {
        sendJson(res, 500, { ok: false, error: "internal_error", message: "internal server error" });
      }
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      if (!res.writableEnded) {
        sendJson(res, 500, { ok: false, error: "internal_error" });
      }
    });
  });

  let pollTimer = null;
  let pollRunning = false;
  let stopped = false;

  async function pollOnce() {
    if (pollRunning) return;
    pollRunning = true;
    try {
      for (const chainId of Object.keys(evmRpcs)) {
        if (!evmDeployments[String(chainId)]) continue;
        try {
          await syncEvmOnce(Number(chainId));
        } catch (error) {
          console.error(`[companion] EVM sync chain ${chainId} failed: ${error.message}`);
        }
      }
      for (const cluster of Object.keys(solanaPrograms)) {
        if (!solanaRpcs[cluster]) continue;
        try {
          await syncSolanaOnce(cluster, solanaPrograms[cluster]);
        } catch (error) {
          console.error(`[companion] Solana sync cluster ${cluster} failed: ${error.message}`);
        }
      }
    } finally {
      pollRunning = false;
    }
  }

  function start(portOverride) {
    if (server.listening) return Promise.resolve(getPort());
    const port = portOverride ?? requestedPort;
    return new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      server.once("error", onError);
      server.listen(port, host, () => {
        server.removeListener("error", onError);
        if (pollMs > 0) {
          pollTimer = setInterval(() => {
            pollOnce().catch(() => {});
          }, pollMs);
          pollTimer.unref?.();
        }
        resolve(getPort());
      });
    });
  }

  function getPort() {
    const address = server.address();
    if (address && typeof address === "object") return address.port;
    return requestedPort;
  }

  function stop() {
    if (stopped) return Promise.resolve();
    stopped = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    return new Promise((resolve) => {
      const finish = () => {
        try {
          db.close();
        } catch {
          // Ignore already-closed databases.
        }
        resolve();
      };
      if (!server.listening) {
        finish();
        return;
      }
      server.close(() => finish());
      server.closeAllConnections?.();
    });
  }

  return {
    server,
    db,
    start,
    stop,
    syncEvmOnce,
    syncSolanaOnce,
    getPort,
    pollOnce,
  };
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

function usage() {
  return [
    "Usage: node web/scripts/companion-server.mjs [options]",
    "",
    "Options:",
    "  --port <port>                       Listen port (default: 8787; 0 = ephemeral)",
    "  --host <host>                       Bind host (default: 127.0.0.1)",
    "  --db <path|:memory:>                SQLite database path (default: :memory:)",
    "  --evm-rpc <chainId=url>             Configure an EVM RPC (repeatable)",
    "  --evm-deployment <path>             Deployment manifest/registry JSON path (repeatable)",
    "  --evm-start-block <chainId=block>   Initial log scan block height for an EVM chain (repeatable)",
    "  --solana-rpc <cluster=url>          Configure a Solana RPC (repeatable)",
    "  --solana-program <cluster=programId> Configure an OpenBet Solana program id (repeatable)",
    "  --poll-ms <ms>                      Indexer poll interval (default: 15000; 0 disables)",
    "  --write-rate-limit <perMinute>      Per-IP write budget per minute (default: 60)",
    "  --max-tickets-per-market <n>        Per-market ticket cap (default: 128)",
    "  -h, --help                          Show this help",
  ].join("\n");
}

function parseKeyValuePairs(argv, flag, target) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== flag) continue;
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    const eq = value.indexOf("=");
    if (eq <= 0 || eq === value.length - 1) throw new Error(`${flag} expects <key=value>`);
    target[value.slice(0, eq)] = value.slice(eq + 1);
    i += 1;
  }
}

export function parseCompanionCliArgs(argv) {
  const envPort = Number(process.env.OPENBET_COMPANION_PORT ?? 8787);
  const envPollMs = Number(process.env.OPENBET_COMPANION_POLL_MS ?? 15_000);
  const envWriteRate = process.env.OPENBET_COMPANION_WRITE_RATE_LIMIT;
  const envMaxTickets = process.env.OPENBET_COMPANION_MAX_TICKETS_PER_MARKET;
  const options = {
    port: Number.isFinite(envPort) ? envPort : 8787,
    host: process.env.OPENBET_COMPANION_HOST || "127.0.0.1",
    dbPath: process.env.OPENBET_COMPANION_DB || ":memory:",
    pollMs: Number.isFinite(envPollMs) ? envPollMs : 15_000,
    writeRateLimit: envWriteRate !== undefined ? Number(envWriteRate) : undefined,
    maxTicketsPerMarket: envMaxTickets !== undefined ? Number(envMaxTickets) : undefined,
    evmRpc: {},
    evmDeployment: [],
    evmStartBlock: {},
    solanaRpc: {},
    solanaProgram: {},
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "--port" || arg === "--host" || arg === "--db" || arg === "--poll-ms" || arg === "--write-rate-limit" || arg === "--max-tickets-per-market") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      if (arg === "--port") options.port = Number(value);
      else if (arg === "--host") options.host = value;
      else if (arg === "--db") options.dbPath = value;
      else if (arg === "--poll-ms") options.pollMs = Number(value);
      else if (arg === "--write-rate-limit") options.writeRateLimit = Number(value);
      else if (arg === "--max-tickets-per-market") options.maxTicketsPerMarket = Number(value);
      i += 1;
      continue;
    }
    if (arg === "--evm-deployment") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      options.evmDeployment.push(value);
      i += 1;
      continue;
    }
    if (
      arg === "--evm-rpc" ||
      arg === "--evm-start-block" ||
      arg === "--solana-rpc" ||
      arg === "--solana-program"
    ) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      const eq = value.indexOf("=");
      if (eq <= 0 || eq === value.length - 1) throw new Error(`${arg} expects <key=value>`);
      const key = value.slice(0, eq);
      const target =
        arg === "--evm-rpc"
          ? options.evmRpc
          : arg === "--evm-start-block"
            ? options.evmStartBlock
            : arg === "--solana-rpc"
              ? options.solanaRpc
              : options.solanaProgram;
      target[key] = value.slice(eq + 1);
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0)) {
    throw new Error("--port must be a non-negative integer");
  }
  return options;
}

async function main() {
  const options = parseCompanionCliArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  const companion = createCompanionServer(options);
  await companion.start();
  console.log(`OpenBet companion listening on http://${options.host}:${companion.getPort()}`);
  for (const [chainId, url] of Object.entries(options.evmRpc)) {
    console.log(`  EVM ${chainId}: ${redactRpcUrl(url)}`);
  }
  for (const [cluster, url] of Object.entries(options.solanaRpc)) {
    console.log(`  Solana ${cluster}: ${redactRpcUrl(url)}`);
  }
  const shutdown = () => {
    companion.stop().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

export { redactRpcUrl };

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
const modulePath = fileURLToPath(import.meta.url);
if (
  invokedPath &&
  (invokedPath === modulePath ||
    (fs.existsSync(invokedPath) && fs.realpathSync(invokedPath) === fs.realpathSync(modulePath)))
) {
  main().catch((error) => {
    console.error(`companion-server failed: ${error.message}`);
    process.exitCode = 1;
  });
}
