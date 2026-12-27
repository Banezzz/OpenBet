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
  base64UrlToBytes,
  encodeTermsPayload,
  utf8ToBytes,
  verifyTermsHash,
} from "./lib/cid.mjs";
import {
  RESOLVER_KIND,
  computeEvmCorePayout,
  computeEvmOrderPayout,
  computeEvmPoolPayout,
  decodeResolverConfig,
  getResolverMembers,
  normalizeEvmAddress,
  tryNormalizeEvmAddress,
} from "./lib/evm-resolvers.mjs";
import { redactRpcUrl } from "./lib/rpc.mjs";
import { EvmRpcPool, SolanaRpcPool } from "./companion/rpc-pool.mjs";
import { CompanionHttpError, isPlainObject } from "./companion/errors.mjs";
import { createEvmIndexer, ensureEvmIndexerSchema } from "./companion/evm-indexer.mjs";
import {
  SolanaWsManager,
  createSolanaIndexer,
  deriveSolanaWsUrl,
  ensureSolanaIndexerSchema,
} from "./companion/solana-indexer.mjs";
import {
  EVM_TICKET_KINDS,
  TICKET_KINDS,
  createTicketVerifier,
} from "./companion/ticket-verifier.mjs";
import { createSseHub } from "./companion/sse-hub.mjs";
import { createShareCardService } from "./companion/share-card.mjs";
import { DEFAULT_PUSH_SCAN_MS, MAX_PUSH_BODY_BYTES, createPushService } from "./companion/push.mjs";
import { parseSolanaPubkey } from "./lib/solana-wire.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "../..");
const ZERO_EVM_ADDRESS = "0x0000000000000000000000000000000000000000";
const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
const PROPOSAL_STATUS_NAMES = ["NONE", "PROPOSED", "CHALLENGED", "ARBITRATED"];
const MAX_TERMS_BODY_BYTES = 32_768;
const MAX_TICKET_BODY_BYTES = 16_384;
const MAX_TICKETS_PER_MARKET = 128;

export { CompanionHttpError };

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

/* -------------------------------------------------------------------------- */
/* Configuration loading                                                      */
/* -------------------------------------------------------------------------- */

function normalizeSolanaClusterName(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-");
}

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
      const value =
        entry.rpcUrl ??
        entry.url ??
        entry.programId ??
        entry.value ??
        entry.rpcFallbacks ??
        entry.fallbackUrls ??
        entry.rpcUrls;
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
    "order",
    "nativeRouter",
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
  maker_claimed INTEGER NOT NULL DEFAULT 0,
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
  ensureEvmIndexerSchema(db);
  ensureSolanaIndexerSchema(db);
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
  const evmRpcFallbacks = normalizeKeyedMap(
    options.evmRpcFallbacks ?? options.evmFallbacks ?? options.evmFallbackRpcs ?? undefined,
  );
  const recordEvmEntryFallbacks = (key, entry) => {
    const fallback =
      entry.rpcFallbacks ??
      entry.fallbackUrls ??
      entry.fallbackRpcUrls ??
      (Array.isArray(entry.rpcUrls) ? entry.rpcUrls.slice(1) : undefined);
    if (fallback !== undefined && fallback !== null) {
      evmRpcFallbacks[String(key)] = fallback;
    }
    if (Array.isArray(entry.rpcUrls) && entry.rpcUrls.length > 0) {
      evmRpcs[String(key)] = entry.rpcUrls[0];
    }
  };
  let evmDeployments = {};
  if (Array.isArray(options.evm)) {
    for (const entry of options.evm) {
      if (!isPlainObject(entry)) continue;
      if (entry.chainId !== undefined) {
        entry.rpcUrl ?? entry.rpc ?? entry.url;
        recordEvmEntryFallbacks(entry.chainId, entry);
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
      recordEvmEntryFallbacks(entry.chainId, entry);
      const rpcUrl = entry.rpcUrl ?? entry.rpc ?? entry.url;
      if (rpcUrl) evmRpcs[String(entry.chainId)] = rpcUrl;
      evmDeployments = { ...evmDeployments, ...normalizeEvmDeployments([entry]) };
    } else {
      for (const [key, value] of Object.entries(options.evm)) {
        if (!isPlainObject(value)) continue;
        recordEvmEntryFallbacks(key, value);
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
  const solanaRpcFallbacks = normalizeKeyedMap(
    options.solanaRpcFallbacks ?? options.solanaFallbacks ?? options.solanaFallbackRpcs ?? undefined,
  );
  const solanaPrograms = normalizeKeyedMap(
    options.solanaProgram ?? options.solanaPrograms ?? options.solanaProgramIds,
  );
  const recordSolanaEntryFallbacks = (cluster, entry) => {
    const fallback =
      entry.rpcFallbacks ??
      entry.fallbackUrls ??
      entry.fallbackRpcUrls ??
      (Array.isArray(entry.rpcUrls) ? entry.rpcUrls.slice(1) : undefined);
    if (fallback !== undefined && fallback !== null) {
      solanaRpcFallbacks[String(cluster)] = fallback;
    }
    if (Array.isArray(entry.rpcUrls) && entry.rpcUrls.length > 0) {
      solanaRpcs[String(cluster)] = entry.rpcUrls[0];
    }
  };
  if (Array.isArray(options.solana)) {
    for (const entry of options.solana) {
      if (!isPlainObject(entry) || typeof entry.cluster !== "string") continue;
      recordSolanaEntryFallbacks(entry.cluster, entry);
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
      recordSolanaEntryFallbacks(cluster, value);
      if (value.rpcUrl ?? value.rpc ?? value.url) {
        solanaRpcs[cluster] = value.rpcUrl ?? value.rpc ?? value.url;
      }
      if (value.programId) solanaPrograms[cluster] = value.programId;
    }
  }

  function collectRpcUrls(...sources) {
    const urls = [];
    const push = (value) => {
      if (typeof value === "string") {
        for (const part of value.split(",")) {
          const trimmed = part.trim();
          if (trimmed && !urls.includes(trimmed)) urls.push(trimmed);
        }
      } else if (Array.isArray(value)) {
        for (const item of value) push(item);
      } else if (isPlainObject(value)) {
        push(
          value.rpcUrls ??
            value.urls ??
            value.rpcUrl ??
            value.primary ??
            value.url ??
            value.rpc,
        );
        push(
          value.rpcFallbacks ??
            value.fallbackUrls ??
            value.fallbackRpcUrls ??
            value.fallbacks,
        );
      }
    };
    for (const source of sources) push(source);
    return urls;
  }

  const evmClients = new Map();
  const solanaClients = new Map();
  const timeouts = options.timeoutMs ?? 30_000;
  const rpcCooldownMs = Number.isFinite(options.rpcCooldownMs) ? options.rpcCooldownMs : undefined;

  function getEvmClient(chainId) {
    const key = String(chainId);
    const urls = collectRpcUrls(
      evmRpcs[key] ?? evmRpcs[chainId],
      evmRpcFallbacks[key] ?? evmRpcFallbacks[chainId],
    );
    if (urls.length === 0) return null;
    if (!evmClients.has(key)) {
      evmClients.set(
        key,
        new EvmRpcPool(urls, {
          fetchImpl,
          timeoutMs: timeouts,
          cooldownMs: rpcCooldownMs,
          chainId: Number(key),
        }),
      );
    }
    return evmClients.get(key);
  }

  function getSolanaClient(cluster) {
    const urls = collectRpcUrls(
      solanaRpcs[String(cluster)],
      solanaRpcFallbacks[String(cluster)],
    );
    if (urls.length === 0) return null;
    if (!solanaClients.has(cluster)) {
      solanaClients.set(
        cluster,
        new SolanaRpcPool(urls, {
          fetchImpl,
          timeoutMs: timeouts,
          cooldownMs: rpcCooldownMs,
        }),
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

  const sseHub = createSseHub({
    maxConnectionsPerIp:
      Number.isInteger(options.maxSseConnectionsPerIp) && options.maxSseConnectionsPerIp > 0
        ? options.maxSseConnectionsPerIp
        : 16,
    setCorsHeaders: (res) => setCorsHeaders(res),
    heartbeatMs: options.sseHeartbeatMs,
  });
  const shareService = createShareCardService({
    db,
    deployments: evmDeployments,
    publicUrl: options.publicUrl ?? options.sharePublicUrl,
    webUrl: options.webUrl ?? options.shareWebUrl,
    maxRequestsPerMinute:
      Number.isInteger(options.maxShareRequestsPerMinute) && options.maxShareRequestsPerMinute > 0
        ? options.maxShareRequestsPerMinute
        : 120,
    resolveNowSeconds,
  });
  const pushService = createPushService({
    db,
    disabled: options.push === false,
    vapidPublicKey: options.vapidPublicKey,
    vapidPrivateKey: options.vapidPrivateKey,
    vapidSubject: options.vapidSubject,
    webUrl: options.pushWebUrl ?? options.webUrl,
    sender: options.pushSender,
    resolveNowSeconds,
    maxWatchesPerSubscription: options.maxPushWatchesPerSubscription,
    maxSubscriptions: options.maxPushSubscriptions,
    scanMs: Number.isFinite(options.pushScanMs)
      ? Math.max(0, Math.floor(options.pushScanMs))
      : pollMs > 0
        ? DEFAULT_PUSH_SCAN_MS
        : 0,
    verbose: options.verbose,
  });
  const onIndexedMarketUpdate = (payload) => {
    sseHub.broadcast("market.updated", payload);
    pushService.handleMarketUpdate(payload);
  };
  const ticketVerifier = createTicketVerifier({
    db,
    getEvmClient,
    getSolanaClient,
    evmDeployments,
    solanaPrograms,
    solanaRpcs,
    resolveNowSeconds,
  });
  const evmIndexer = createEvmIndexer({
    db,
    getClient: getEvmClient,
    deployments: evmDeployments,
    options,
    resolveNowMs,
    onMarketUpdate: onIndexedMarketUpdate,
    onProposalUpdate: (payload) => sseHub.broadcast("proposal.updated", payload),
  });
  const solanaIndexer = createSolanaIndexer({
    db,
    getClient: getSolanaClient,
    programs: solanaPrograms,
    options,
    resolveNowMs,
    onMarketUpdate: onIndexedMarketUpdate,
    onProposalUpdate: (payload) => sseHub.broadcast("proposal.updated", payload),
  });
  const solanaWsManagers = [];
  const lastLogSignatureByCluster = new Map();
  {
    const rawWs = options.solanaWsUrl ?? options.solanaWsUrls;
    const wsMap = {};
    let globalWsUrl = null;
    if (typeof rawWs === "string" && rawWs.trim().length > 0) {
      globalWsUrl = rawWs.trim();
      const clusters = [
        ...new Set([...Object.keys(solanaPrograms), ...Object.keys(solanaRpcs)]),
      ];
      if (clusters.length <= 1) {
        wsMap[normalizeSolanaClusterName(clusters[0] ?? "localnet")] = globalWsUrl;
      } else {
        for (const cluster of clusters) {
          wsMap[normalizeSolanaClusterName(cluster)] = globalWsUrl;
        }
      }
    } else if (isPlainObject(rawWs) || rawWs instanceof Map) {
      for (const [key, value] of Object.entries(normalizeKeyedMap(rawWs))) {
        if (typeof value !== "string" || value.trim().length === 0) continue;
        wsMap[normalizeSolanaClusterName(key)] = value.trim();
      }
    }
    const WebSocketImpl = options.WebSocketImpl ?? options.WebSocket ?? globalThis.WebSocket;
    const allowDerivedSolanaWs =
      options.solanaWs !== false && (pollMs > 0 || options.deriveSolanaWs === true);
    for (const cluster of Object.keys(solanaPrograms)) {
      const programId = solanaPrograms[cluster];
      const normalizedCluster = normalizeSolanaClusterName(cluster);
      let wsUrl = wsMap[normalizedCluster] ?? globalWsUrl ?? null;
      if (!wsUrl && allowDerivedSolanaWs) {
        const rpcUrl = solanaRpcs[cluster] ?? solanaRpcs[normalizedCluster];
        const rpcCandidates = Array.isArray(rpcUrl)
          ? rpcUrl
          : typeof rpcUrl === "string"
            ? rpcUrl.split(",").map((part) => part.trim()).filter(Boolean)
            : [];
        for (const candidate of rpcCandidates) {
          const derived = deriveSolanaWsUrl(candidate);
          if (derived) {
            wsUrl = derived;
            break;
          }
        }
      }
      if (!wsUrl || !WebSocketImpl) continue;
      const logSignatureKey = `${cluster}:${programId}`;
      solanaWsManagers.push(
        new SolanaWsManager({
          cluster,
          programId,
          wsUrl,
          WebSocketImpl,
          commitment: options.solanaWsCommitment ?? options.solanaCommitment ?? "confirmed",
          reconnectBaseMs: options.wsReconnectBaseMs,
          reconnectMaxMs: options.wsReconnectMaxMs,
          onOpen: ({ isReconnect }) => {
            if (!isReconnect) {
              if (pollMs > 0) return;
              // In WS-only mode (--poll-ms 0), seed the cold-start snapshot on first WS open.
              try {
                const initial = solanaIndexer.syncSolanaOnce?.(cluster, programId);
                if (initial && typeof initial.catch === "function") initial.catch(() => {});
              } catch {
                // Best-effort initial snapshot.
              }
              return;
            }
            const lastSignature = lastLogSignatureByCluster.get(logSignatureKey) ?? null;
            try {
              const pending = solanaIndexer.catchUpReconnect?.(cluster, programId, lastSignature);
              if (pending && typeof pending.catch === "function") pending.catch(() => {});
            } catch {
              // Reconnect catch-up is best-effort.
            }
          },
          onProgramNotification: ({ pubkey, account, slot }) =>
            solanaIndexer.applyProgramNotification({
              cluster,
              programId,
              pubkey,
              account,
              slot,
            }),
          onLogsNotification: (payload) => {
            if (typeof payload?.signature === "string" && payload.signature.length > 0) {
              lastLogSignatureByCluster.set(logSignatureKey, payload.signature);
            }
            return solanaIndexer.handleLogsNotification({
              cluster,
              programId,
              ...payload,
            });
          },
          onError: (error) => {
            if (options.verbose) {
              console.error(`[companion] Solana WS ${cluster} error: ${error?.message ?? error}`);
            }
          },
        }),
      );
    }
  }
  // Server-side helper aliases used by routes and portfolios.
  const findSolanaClusterForProgram = (programId, preferredCluster) =>
    ticketVerifier.findSolanaClusterForProgram(programId, preferredCluster);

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
    let termsHash = typeof termsHashRaw === "string" ? termsHashRaw.toLowerCase() : "";
    if (termsHash && !/^0x[0-9a-f]{64}$/.test(termsHash)) {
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
    if (termsHash && !verifyTermsHash(encoded.canonicalBytes, termsHash)) {
      throw new CompanionHttpError(
        400,
        "terms_hash_mismatch",
        "keccak256(canonical JSON) does not match the requested termsHash",
      );
    }
    if (!termsHash) termsHash = encoded.termsHash;

    const nowMs = resolveNowMs();
    db.prepare(
      `INSERT INTO terms (terms_hash, payload, cid_v1, raw_json, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(terms_hash) DO UPDATE SET
         payload = excluded.payload,
         cid_v1 = excluded.cid_v1,
         raw_json = excluded.raw_json`,
    ).run(termsHash, encoded.payload, encoded.cidV1, encoded.canonicalJson, nowMs);

    const marketKeys = [];
    const pushKey = (value) => {
      if (typeof value === "string" && value.length > 0 && !marketKeys.includes(value)) {
        marketKeys.push(value);
      }
    };
    pushKey(envelopeCandidate?.marketKey);
    if (Array.isArray(envelopeCandidate?.marketKeys)) {
      for (const value of envelopeCandidate.marketKeys) pushKey(value);
    }
    if (Array.isArray(envelopeCandidate?.markets)) {
      for (const entry of envelopeCandidate.markets) {
        if (typeof entry === "string") pushKey(entry);
        else if (isPlainObject(entry)) pushKey(entry.marketKey ?? entry.key);
      }
    }
    sseHub.broadcast("terms.published", {
      termsHash,
      cid: encoded.cidV1,
      marketKeys,
    });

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
  /* Ticket verification delegates (implemented in companion/ticket-verifier.mjs) */
  const verifyAndNormalizeEvmTicket = (ticket) =>
    ticketVerifier.verifyAndNormalizeEvmTicket(ticket);
  const verifyAndNormalizeSolanaTicket = (ticket) =>
    ticketVerifier.verifyAndNormalizeSolanaTicket(ticket);
  const isEvmAccountStakedOnIndexedMarket = (row, account) =>
    ticketVerifier.isEvmAccountStakedOnIndexedMarket(row, account);
  const isSolanaAccountStakedOnIndexedMarket = (indexed, account) =>
    ticketVerifier.isSolanaAccountStakedOnIndexedMarket(indexed, account);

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
        (parts[2] === "core" || parts[2] === "pool" || parts[2] === "market" || parts[2] === "order") &&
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
        `evm:${parsed.chainId}:order:${parsed.contract}:${parsed.marketId}`,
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
    if (innerKind === "order-invite") {
      return isEvm ? "evm-order-invite" : "solana-order-invite";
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

      sseHub.broadcast("ticket.published", {
        ticketKind: ticket.ticketKind,
        marketKey,
        signer: verified.signerCanonical,
        ticket: payload,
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

  function normalizeEvmOrderMarket(row) {
    const status = Number(row.status);
    return {
      family: "evm",
      chainId: Number(row.chain_id),
      kind: "order",
      contract: row.contract_address,
      marketId: row.market_id,
      marketKey: `evm:${row.chain_id}:order:${row.contract_address}:${row.market_id}`,
      status,
      statusName: row.status_name,
      maker: row.maker,
      gateSigner: row.gate_signer,
      token: row.token,
      resolver: row.resolver,
      resolverKind: row.resolver_kind,
      resolverConfig: row.resolver_config_json ? JSON.parse(row.resolver_config_json) : null,
      members: row.members_json ? JSON.parse(row.members_json) : [],
      makerStake: row.maker_stake,
      takerStake: row.taker_stake,
      totalMakerStake: row.maker_stake,
      totalTakerStake: row.taker_stake,
      filledTakerStake: row.filled_taker_stake,
      matchedMakerStake: row.matched_maker_stake,
      claimedFillerStake: row.claimed_filler_stake,
      minFillAmount: row.min_fill_amount,
      maxFillPerUser: row.max_fill_per_user,
      fillCloseTime: row.fill_close_time,
      expiry: row.expiry,
      resolveDeadline: row.resolve_deadline,
      finalOutcome: row.final_outcome,
      unmatchedWithdrawn: Boolean(row.unmatched_withdrawn),
      makerClaimed: Boolean(row.maker_claimed),
      fillerCount: row.filler_count,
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
    return evmIndexer.syncEvmOnce(chainIdInput);
  }

  /* ---------------------------------------------------------------------- */
  /* Solana indexer                                                         */
  /* ---------------------------------------------------------------------- */

  async function syncSolanaOnce(clusterInput, programIdInput) {
    return solanaIndexer.syncSolanaOnce(clusterInput, programIdInput);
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
    const orderPositionRows = chainId
      ? db.prepare("SELECT * FROM evm_order_positions WHERE chain_id = ?").all(chainId)
      : db.prepare("SELECT * FROM evm_order_positions").all();
    const normalizedAccount = account ? account.toLowerCase() : null;

    const marketByKey = new Map();
    const poolBettorsByMarket = new Map();
    const orderFillersByMarket = new Map();
    for (const row of marketRows) {
      marketByKey.set(`${row.chain_id}:${row.kind}:${row.contract_address}:${row.market_id}`, row);
    }
    for (const pos of positionRows) {
      const mKey = `${pos.chain_id}:${pos.kind}:${pos.contract_address}:${pos.market_id}`;
      if (!poolBettorsByMarket.has(mKey)) poolBettorsByMarket.set(mKey, new Set());
      poolBettorsByMarket.get(mKey).add(pos.account.toLowerCase());
    }
    for (const pos of orderPositionRows) {
      const mKey = `${pos.chain_id}:order:${pos.contract_address}:${pos.market_id}`;
      if (!orderFillersByMarket.has(mKey)) orderFillersByMarket.set(mKey, new Set());
      orderFillersByMarket.get(mKey).add(String(pos.user_address).toLowerCase());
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
      if (orderFillersByMarket.get(mKey)?.has(normalizedAccount)) return true;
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
        row.kind === "core"
          ? normalizeEvmCoreMarket(row)
          : row.kind === "pool"
            ? normalizeEvmPoolMarket(row)
            : normalizeEvmOrderMarket(row);
      markets.push(normalized);

      const marketKey = normalized.marketKey;
      const status = Number(row.status);
      const unresolved =
        (row.kind === "core" && status === 2) ||
        (row.kind === "pool" && status === 1) ||
        (row.kind === "order" && status === 1);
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
        const canResolveOrder =
          row.kind !== "order" ||
          (now >= BigInt(row.fill_close_time ?? "0") &&
            BigInt(row.filled_taker_stake ?? "0") > 0n);
        const optimistic = canResolvePool && canResolveOrder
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
        } else if (row.kind === "pool") {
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
        } else if (row.kind === "order") {
          const fillCloseTime = BigInt(row.fill_close_time ?? "0");
          const resolveDeadline = BigInt(row.resolve_deadline ?? "0");
          if (now > resolveDeadline) {
            pendingActions.push({
              family: "evm",
              chainId: Number(row.chain_id),
              kind: "order",
              contract: row.contract_address,
              marketId: row.market_id,
              marketKey,
              action: "triggerTimeoutVoid",
              reason: "resolve_deadline_passed",
            });
          } else if (
            now >= fillCloseTime &&
            BigInt(row.filled_taker_stake ?? "0") === 0n
          ) {
            pendingActions.push({
              family: "evm",
              chainId: Number(row.chain_id),
              kind: "order",
              contract: row.contract_address,
              marketId: row.market_id,
              marketKey,
              action: "voidUnmatchedOrder",
              reason: "unmatched_order",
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

    for (const orderPosition of orderPositionRows) {
      if (
        normalizedAccount &&
        String(orderPosition.user_address).toLowerCase() !== normalizedAccount
      ) {
        continue;
      }
      const marketRow = marketByKey.get(
        `${orderPosition.chain_id}:order:${orderPosition.contract_address}:${orderPosition.market_id}`,
      );
      if (!marketRow) continue;
      const normalizedOrder = normalizeEvmOrderMarket(marketRow);
      const status = Number(marketRow.status);
      const account = String(orderPosition.user_address).toLowerCase();
      const fillAmount = BigInt(orderPosition.fill_amount ?? "0");
      if (status === 1 && fillAmount > 0n) {
        activePositions.push({
          family: "evm",
          chainId: Number(orderPosition.chain_id),
          kind: "order",
          contract: orderPosition.contract_address,
          marketId: orderPosition.market_id,
          marketKey: normalizedOrder.marketKey,
          account,
          status,
          statusName: marketRow.status_name,
          totalStake: orderPosition.fill_amount,
          fillAmount: orderPosition.fill_amount,
          matchedMaker: orderPosition.matched_maker,
          outcomeStakes: null,
          claimed: Boolean(orderPosition.claimed),
        });
      }
      if (status === 3 && !Boolean(orderPosition.claimed)) {
        const payout = computeEvmOrderPayout(
          {
            status: 3,
            maker: marketRow.maker,
            finalOutcome: Number(marketRow.final_outcome ?? 0),
            totalMakerStake: marketRow.maker_stake,
            matchedMakerStake: marketRow.matched_maker_stake,
            filledTakerStake: marketRow.filled_taker_stake,
            unmatchedWithdrawn: Boolean(marketRow.unmatched_withdrawn),
          },
          orderPosition.fill_amount,
          orderPosition.matched_maker,
          account,
        );
        if (payout > 0n) {
          claimablePayouts.push({
            family: "evm",
            chainId: Number(orderPosition.chain_id),
            kind: "order",
            contract: orderPosition.contract_address,
            marketId: orderPosition.market_id,
            marketKey: normalizedOrder.marketKey,
            account,
            amount: payout.toString(),
            finalOutcome: Number(marketRow.final_outcome ?? 0),
          });
        }
      }
    }

    for (const marketRow of marketRows) {
      if (marketRow.kind !== "order") continue;
      const maker = String(marketRow.maker ?? "").toLowerCase();
      if (!maker) continue;
      if (normalizedAccount && maker !== normalizedAccount) continue;
      const normalizedOrder = normalizeEvmOrderMarket(marketRow);
      const status = Number(marketRow.status);
      if (status === 1) {
        activePositions.push({
          family: "evm",
          chainId: Number(marketRow.chain_id),
          kind: "order",
          role: "maker",
          contract: marketRow.contract_address,
          marketId: marketRow.market_id,
          marketKey: normalizedOrder.marketKey,
          account: maker,
          status,
          statusName: marketRow.status_name,
          totalStake: marketRow.maker_stake,
          matchedMaker: marketRow.matched_maker_stake,
          filledTakerStake: marketRow.filled_taker_stake,
          unmatchedWithdrawn: Boolean(marketRow.unmatched_withdrawn),
          outcomeStakes: null,
          claimed: Boolean(marketRow.maker_claimed),
        });
      } else if (status === 3 && !Boolean(marketRow.maker_claimed)) {
        const payout = computeEvmOrderPayout(
          {
            status: 3,
            maker: marketRow.maker,
            finalOutcome: Number(marketRow.final_outcome ?? 0),
            totalMakerStake: marketRow.maker_stake,
            matchedMakerStake: marketRow.matched_maker_stake,
            filledTakerStake: marketRow.filled_taker_stake,
            unmatchedWithdrawn: Boolean(marketRow.unmatched_withdrawn),
          },
          "0",
          "0",
          maker,
        );
        if (payout > 0n) {
          claimablePayouts.push({
            family: "evm",
            chainId: Number(marketRow.chain_id),
            kind: "order",
            contract: marketRow.contract_address,
            marketId: marketRow.market_id,
            marketKey: normalizedOrder.marketKey,
            account: maker,
            amount: payout.toString(),
            finalOutcome: Number(marketRow.final_outcome ?? 0),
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
      isTombstoned: Boolean(row.is_tombstoned),
      rentReclaimed: Boolean(row.rent_reclaimed),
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
      isTombstoned: Boolean(row.is_tombstoned),
      rentReclaimed: Boolean(row.rent_reclaimed),
    };
  }

  function normalizeSolanaOrder(row) {
    return {
      family: "solana",
      cluster: row.cluster,
      programId: row.program_id,
      kind: "order",
      address: row.address,
      marketId: row.address,
      marketKey: `solana:${row.program_id}:${row.address}`,
      status: row.status,
      finalOutcome: row.final_outcome,
      maker: row.maker,
      mint: row.mint,
      vault: row.vault,
      gateSigner: row.gate_signer,
      createdSlot: row.created_slot,
      createdAt: row.created_at,
      totalMakerStake: row.total_maker_stake,
      makerStake: row.total_maker_stake,
      totalTakerStake: row.total_taker_stake,
      takerStake: row.total_taker_stake,
      filledTakerStake: row.filled_taker_stake,
      matchedMakerStake: row.matched_maker_stake,
      claimedFillerStake: row.claimed_filler_stake,
      minFillAmount: row.min_fill_amount,
      maxFillPerUser: row.max_fill_per_user,
      fillCloseTime: row.fill_close_time,
      expiry: row.expiry,
      resolveDeadline: row.resolve_deadline,
      termsHash: row.terms_hash,
      makerClaimed: Boolean(row.maker_claimed),
      unmatchedWithdrawn: Boolean(row.unmatched_withdrawn),
      fillerCount: row.filler_count,
      resolver: JSON.parse(row.resolver_json || "null"),
      resolverKind: row.resolver_kind,
      members: JSON.parse(row.members_json || "[]"),
      lamports: row.lamports,
      isTombstoned: Boolean(row.is_tombstoned),
      rentReclaimed: Boolean(row.rent_reclaimed),
    };
  }

  function computeSolanaOrderFillerPayout(orderRow, fillRow) {
    if (!orderRow || orderRow.status !== "Resolved") return 0n;
    const outcome = orderRow.final_outcome;
    const takerStake = BigInt(fillRow.taker_stake ?? "0");
    const matched = BigInt(fillRow.matched_maker_stake ?? "0");
    if (outcome === "Void") return takerStake;
    if (outcome === "TakersWin") return takerStake + matched;
    return 0n;
  }

  function computeSolanaOrderMakerPayout(orderRow) {
    const totalMakerStake = BigInt(orderRow.total_maker_stake ?? "0");
    const matchedMakerStake = BigInt(orderRow.matched_maker_stake ?? "0");
    const filledTakerStake = BigInt(orderRow.filled_taker_stake ?? "0");
    const unmatchedRemaining = Boolean(orderRow.unmatched_withdrawn)
      ? 0n
      : totalMakerStake - matchedMakerStake;
    if (orderRow.final_outcome === "Void") return unmatchedRemaining + matchedMakerStake;
    if (orderRow.final_outcome === "MakerWins") {
      return unmatchedRemaining + matchedMakerStake + filledTakerStake;
    }
    if (orderRow.final_outcome === "TakersWin") return unmatchedRemaining;
    return 0n;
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
    const orderRows = db
      .prepare(`SELECT * FROM solana_orders ${clusterFilter} ORDER BY cluster, program_id, address`)
      .all(...clusterArgs);
    const orderFillRows = db
      .prepare(`SELECT * FROM solana_order_fills ${clusterFilter} ORDER BY cluster, program_id, address`)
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
    const orderByAddress = new Map();
    const stateByMarket = new Map();
    const bettorsBySolanaPool = new Map();
    for (const bet of betRows) betByAddress.set(`${bet.cluster}:${bet.program_id}:${bet.address}`, bet);
    for (const pool of poolRows) poolByAddress.set(`${pool.cluster}:${pool.program_id}:${pool.address}`, pool);
    for (const order of orderRows) {
      orderByAddress.set(`${order.cluster}:${order.program_id}:${order.address}`, order);
    }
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
    const orderFillersByOrder = new Map();
    const stakedOrderFillersByOrder = new Map();
    for (const fill of orderFillRows) {
      const key = `${fill.cluster}:${fill.program_id}:${fill.order}`;
      if (!orderFillersByOrder.has(key)) orderFillersByOrder.set(key, new Set());
      orderFillersByOrder.get(key).add(fill.filler);
      if (
        BigInt(fill.taker_stake ?? "0") > 0n ||
        BigInt(fill.matched_maker_stake ?? "0") > 0n
      ) {
        if (!stakedOrderFillersByOrder.has(key)) stakedOrderFillersByOrder.set(key, new Set());
        stakedOrderFillersByOrder.get(key).add(fill.filler);
      }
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

    const isAccountInvolvedInSolanaOrder = (order, state) => {
      if (!account) return true;
      if (order.maker === account) return true;
      if (
        orderFillersByOrder.get(`${order.cluster}:${order.program_id}:${order.address}`)?.has(account)
      ) {
        return true;
      }
      const members = JSON.parse(order.members_json || "[]");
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
      const betTombstoned = Number(bet.is_tombstoned) === 1;
      const state = stateByMarket.get(`${bet.cluster}:${bet.program_id}:${bet.address}`);
      if (
        !betTombstoned &&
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
      if (!betTombstoned && bet.status === "Locked" && isAccountInvolvedInSolanaBet(bet, state)) {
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
      const poolTombstoned = Number(pool.is_tombstoned) === 1;
      if (!poolTombstoned && pool.status === "Open" && isAccountInvolvedInSolanaPool(pool, state)) {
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

    for (const order of orderRows) {
      markets.push(normalizeSolanaOrder(order));
      const marketKey = `solana:${order.program_id}:${order.address}`;
      const tombstoned = Number(order.is_tombstoned) === 1;
      const state = stateByMarket.get(`${order.cluster}:${order.program_id}:${order.address}`);
      const orderInvolved = isAccountInvolvedInSolanaOrder(order, state);
      if (!tombstoned && order.status === "Open") {
        const now = BigInt(nowSec);
        const fillCloseTime = BigInt(order.fill_close_time ?? "0");
        const resolveDeadline = BigInt(order.resolve_deadline ?? "0");
        const resolver = JSON.parse(order.resolver_json || "null");
        const members = JSON.parse(order.members_json || "[]");
        const orderKey = `${order.cluster}:${order.program_id}:${order.address}`;
        const accountHasOrderStake =
          Boolean(account) &&
          (account === order.maker ||
            Boolean(stakedOrderFillersByOrder.get(orderKey)?.has(account)));
        if (orderInvolved && now > resolveDeadline) {
          pendingActions.push({
            family: "solana",
            cluster: order.cluster,
            programId: order.program_id,
            kind: "order",
            marketId: order.address,
            marketKey,
            action: "TriggerTimeoutVoidOrder",
            reason: "resolve_deadline_passed",
          });
        } else if (
          orderInvolved &&
          now >= fillCloseTime &&
          BigInt(order.filled_taker_stake ?? "0") === 0n
        ) {
          pendingActions.push({
            family: "solana",
            cluster: order.cluster,
            programId: order.program_id,
            kind: "order",
            marketId: order.address,
            marketKey,
            action: "VoidUnmatchedOrder",
            reason: "unmatched_order",
          });
        } else if (
          orderInvolved &&
          state &&
          now >= fillCloseTime &&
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
            cluster: order.cluster,
            programId: order.program_id,
            kind: "order",
            marketId: order.address,
            marketKey,
            action: "ResolveOrder",
            resolver: "optimistic",
            proofAccount: state.address,
            outcome,
            proposalStatus: state.status,
            reason: state.status === "Arbitrated" ? "arbitrated" : "challenge_window_elapsed",
          });
        }
        if (
          account &&
          now >= fillCloseTime &&
          BigInt(order.filled_taker_stake ?? "0") > 0n &&
          (resolver?.kind === "SocialMultisigInline" ||
            resolver?.kind === "SocialMultisigSet") &&
          members.includes(account) &&
          now <= resolveDeadline &&
          (Boolean(resolver.config?.allowEarlyResolve) ||
            now >= BigInt(order.expiry ?? "0")) &&
          !(Boolean(resolver.config?.forbidStakedWitness) && accountHasOrderStake)
        ) {
          pendingActions.push({
            family: "solana",
            cluster: order.cluster,
            programId: order.program_id,
            kind: "order",
            marketId: order.address,
            marketKey,
            account,
            action: "RecordWitnessVotes",
            reason: "witness_duty",
          });
        }
        if (
          account &&
          state &&
          state.status === "Challenged" &&
          resolver?.kind === "OptimisticBond" &&
          members.includes(account) &&
          now <= resolveDeadline &&
          !(Boolean(resolver.config?.forbidStakedArbiter) && accountHasOrderStake)
        ) {
          pendingActions.push({
            family: "solana",
            cluster: order.cluster,
            programId: order.program_id,
            kind: "order",
            marketId: order.address,
            marketKey,
            account,
            action: "RecordArbitrateVotes",
            reason: "arbiter_duty",
          });
        }
      }
      if (!tombstoned && (!account || order.maker === account)) {
        if (order.status === "Open") {
          activePositions.push({
            family: "solana",
            cluster: order.cluster,
            programId: order.program_id,
            kind: "order",
            role: "maker",
            address: order.address,
            marketId: order.address,
            marketKey,
            account: order.maker,
            status: order.status,
            totalStake: order.total_maker_stake,
            matchedMaker: order.matched_maker_stake,
            filledTakerStake: order.filled_taker_stake,
            claimed: Boolean(order.maker_claimed),
            lamports: order.lamports,
          });
        } else if (order.status === "Resolved" && !Boolean(order.maker_claimed)) {
          const payout = computeSolanaOrderMakerPayout(order);
          if (payout > 0n) {
            claimablePayouts.push({
              family: "solana",
              cluster: order.cluster,
              programId: order.program_id,
              kind: "order",
              marketId: order.address,
              marketKey,
              account: order.maker,
              amount: payout.toString(),
            });
          }
        }
      }
    }

    for (const orderFill of orderFillRows) {
      const order = orderByAddress.get(
        `${orderFill.cluster}:${orderFill.program_id}:${orderFill.order}`,
      );
      const parentClosed = !order || Number(order.is_tombstoned) === 1;
      const marketKey = `solana:${orderFill.program_id}:${orderFill.order}`;
      const ownerMatches = !account || orderFill.filler === account;
      if (!parentClosed) {
        if (ownerMatches && order.status === "Open" && BigInt(orderFill.taker_stake ?? "0") > 0n) {
          activePositions.push({
            family: "solana",
            cluster: orderFill.cluster,
            programId: orderFill.program_id,
            kind: "order",
            address: orderFill.address,
            marketId: orderFill.order,
            marketKey,
            account: orderFill.filler,
            status: order.status,
            totalStake: orderFill.taker_stake,
            fillAmount: orderFill.taker_stake,
            matchedMaker: orderFill.matched_maker_stake,
            claimed: Boolean(orderFill.claimed),
            lamports: orderFill.lamports,
          });
        }
        if (
          order.status === "Resolved" &&
          !Boolean(orderFill.claimed) &&
          ownerMatches
        ) {
          const payout = computeSolanaOrderFillerPayout(order, orderFill);
          if (payout > 0n) {
            claimablePayouts.push({
              family: "solana",
              cluster: orderFill.cluster,
              programId: orderFill.program_id,
              kind: "order",
              marketId: orderFill.order,
              marketKey,
              account: orderFill.filler,
              positionAddress: orderFill.address,
              amount: payout.toString(),
            });
          }
        }
      }
      const payout = parentClosed ? 0n : computeSolanaOrderFillerPayout(order, orderFill);
      const closeableRent =
        parentClosed ||
        (order.status === "Resolved" &&
          (Boolean(orderFill.claimed) || order.final_outcome === "MakerWins" || payout === 0n));
      if (closeableRent && ownerMatches) {
        reclaimableRent.push({
          family: "solana",
          cluster: orderFill.cluster,
          programId: orderFill.program_id,
          kind: "order",
          marketKind: "Order",
          marketId: orderFill.order,
          accountType: "order_fill",
          action: "CloseOrderFill",
          address: orderFill.address,
          owner: orderFill.filler,
          lamports: orderFill.lamports,
          marketKey,
        });
      }
    }

    for (const position of positionRows) {
      const pool = poolByAddress.get(`${position.cluster}:${position.program_id}:${position.pool}`);
      const parentClosed = !pool || Number(pool.is_tombstoned) === 1;
      const marketKey = `solana:${position.program_id}:${position.pool}`;
      const accountMatches = !account || position.bettor === account;
      if (!parentClosed && accountMatches && pool.status === "Open" && BigInt(position.total_stake) > 0n) {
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
      const payout = parentClosed ? 0n : computeSolanaPoolPayout(pool, position);
      const closeableRent =
        parentClosed ||
        (pool.status === "Resolved" && (Boolean(position.claimed) || payout === 0n));
      if (closeableRent && accountMatches) {
        reclaimableRent.push({
          family: "solana",
          cluster: position.cluster,
          programId: position.program_id,
          kind: "pool",
          marketKind: "Pool",
          marketId: position.pool,
          accountType: "pool_position",
          action: "CloseClaimedPosition",
          address: position.address,
          owner: position.bettor,
          lamports: position.lamports,
          marketKey,
        });
      }
      if (
        !parentClosed &&
        accountMatches &&
        pool.status === "Resolved" &&
        !Boolean(position.claimed) &&
        payout > 0n
      ) {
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
      if (Number(bet.is_tombstoned) === 1) continue;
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
      const makerClaimed = Boolean(bet.maker_claimed);
      const takerClaimed = Boolean(bet.taker_claimed);
      let settled = false;
      if (bet.status === "Cancelled") {
        settled = makerClaimed;
      } else if (bet.status === "Resolved") {
        if (bet.final_outcome === "Void") {
          settled = makerClaimed && (bet.taker === SYSTEM_PROGRAM_ID || takerClaimed);
        } else if (bet.final_outcome === "MakerWins") {
          settled = makerClaimed;
        } else if (bet.final_outcome === "TakerWins") {
          settled = takerClaimed;
        }
      }
      const betResolver = JSON.parse(bet.resolver_json || "null");
      const optimisticState = stateByMarket.get(
        `${bet.cluster}:${bet.program_id}:${bet.address}`,
      );
      const optimisticClosed = betResolver?.kind !== "OptimisticBond" || !optimisticState;
      if (
        settled &&
        optimisticClosed &&
        (!account || bet.maker === account)
      ) {
        reclaimableRent.push({
          family: "solana",
          cluster: bet.cluster,
          programId: bet.program_id,
          kind: "core",
          marketKind: "Core",
          marketId: bet.address,
          accountType: "bet",
          action: "CloseBet",
          address: bet.address,
          owner: bet.maker,
          lamports: bet.lamports,
          mint: bet.mint,
          optimisticRequired: betResolver?.kind === "OptimisticBond",
          marketKey,
        });
      }
    }

    for (const pool of poolRows) {
      if (Number(pool.is_tombstoned) === 1) continue;
      if (pool.status !== "Resolved") continue;
      if (account && pool.creator !== account) continue;
      const outcomePools = JSON.parse(pool.outcome_pools_json || "[]");
      const finalOutcome = Number(pool.final_outcome ?? 0);
      const requiredEligible =
        finalOutcome === 0
          ? BigInt(pool.total_pool ?? "0")
          : BigInt(outcomePools[finalOutcome - 1] ?? "0");
      const claimedEligible = BigInt(pool.claimed_eligible_stake ?? "0");
      const poolResolver = JSON.parse(pool.resolver_json || "null");
      const optimisticState = stateByMarket.get(
        `${pool.cluster}:${pool.program_id}:${pool.address}`,
      );
      const optimisticClosed = poolResolver?.kind !== "OptimisticBond" || !optimisticState;
      if (
        optimisticClosed &&
        (requiredEligible === 0n || claimedEligible === requiredEligible)
      ) {
        reclaimableRent.push({
          family: "solana",
          cluster: pool.cluster,
          programId: pool.program_id,
          kind: "pool",
          marketKind: "Pool",
          marketId: pool.address,
          accountType: "pool",
          action: "ClosePool",
          address: pool.address,
          owner: pool.creator,
          lamports: pool.lamports,
          mint: pool.mint,
          optimisticRequired: poolResolver?.kind === "OptimisticBond",
          marketKey: `solana:${pool.program_id}:${pool.address}`,
        });
      }
    }

    for (const order of orderRows) {
      if (Number(order.is_tombstoned) === 1) continue;
      if (account && order.maker !== account) continue;
      const makerClaimed = Boolean(order.maker_claimed);
      const unmatchedWithdrawn = Boolean(order.unmatched_withdrawn);
      const totalMakerStake = BigInt(order.total_maker_stake ?? "0");
      const matchedMakerStake = BigInt(order.matched_maker_stake ?? "0");
      const filledTakerStake = BigInt(order.filled_taker_stake ?? "0");
      const claimedFillerStake = BigInt(order.claimed_filler_stake ?? "0");
      const makerPayout = computeSolanaOrderMakerPayout(order);
      const unmatchedRemaining = unmatchedWithdrawn ? 0n : totalMakerStake - matchedMakerStake;
      let closeable = false;
      if (order.status === "Cancelled") {
        closeable = makerClaimed;
      } else if (order.status === "Resolved") {
        const makerSettled = makerPayout === 0n || makerClaimed;
        const unmatchedSettled = unmatchedRemaining === 0n || unmatchedWithdrawn;
        const requiredFillerStake = order.final_outcome === "MakerWins" ? 0n : filledTakerStake;
        const fillerSettled = claimedFillerStake === requiredFillerStake;
        closeable = makerSettled && unmatchedSettled && fillerSettled;
      }
      const orderResolver = JSON.parse(order.resolver_json || "null");
      const optimisticState = stateByMarket.get(
        `${order.cluster}:${order.program_id}:${order.address}`,
      );
      const optimisticClosed = orderResolver?.kind !== "OptimisticBond" || !optimisticState;
      if (closeable && optimisticClosed) {
        reclaimableRent.push({
          family: "solana",
          cluster: order.cluster,
          programId: order.program_id,
          kind: "order",
          marketKind: "Order",
          marketId: order.address,
          accountType: "order",
          action: "CloseOrder",
          address: order.address,
          owner: order.maker,
          lamports: order.lamports,
          mint: order.mint,
          optimisticRequired: orderResolver?.kind === "OptimisticBond",
          marketKey: `solana:${order.program_id}:${order.address}`,
        });
      }
    }

    for (const tally of tallyRows) {
      const market =
        tally.market_kind === "Core"
          ? betByAddress.get(`${tally.cluster}:${tally.program_id}:${tally.market}`)
          : tally.market_kind === "Pool"
            ? poolByAddress.get(`${tally.cluster}:${tally.program_id}:${tally.market}`)
            : orderByAddress.get(`${tally.cluster}:${tally.program_id}:${tally.market}`);
      const parentClosed = !market || Number(market.is_tombstoned) === 1;
      const terminal =
        parentClosed ||
        (tally.market_kind === "Core"
          ? market.status === "Resolved" || market.status === "Cancelled"
          : tally.market_kind === "Pool"
            ? market.status === "Resolved"
            : market.status === "Resolved" || market.status === "Cancelled");
      const kind =
        tally.market_kind === "Core" ? "core" : tally.market_kind === "Pool" ? "pool" : "order";
      if (terminal && (!account || tally.payer === account)) {
        reclaimableRent.push({
          family: "solana",
          cluster: tally.cluster,
          programId: tally.program_id,
          kind,
          marketKind: tally.market_kind,
          marketId: tally.market,
          accountType: "vote_tally",
          action: "CloseVoteTally",
          address: tally.address,
          owner: tally.payer,
          lamports: tally.lamports,
          marketKey: `solana:${tally.program_id}:${tally.market}`,
        });
      }
    }

    for (const state of stateRows) {
      const market =
        state.market_kind === "Core"
          ? betByAddress.get(`${state.cluster}:${state.program_id}:${state.market}`)
          : state.market_kind === "Pool"
            ? poolByAddress.get(`${state.cluster}:${state.program_id}:${state.market}`)
            : orderByAddress.get(`${state.cluster}:${state.program_id}:${state.market}`);
      const parentClosed = !market || Number(market.is_tombstoned) === 1;
      const kind =
        state.market_kind === "Core" ? "core" : state.market_kind === "Pool" ? "pool" : "order";
      const marketKey = `solana:${state.program_id}:${state.market}`;
      const now = BigInt(nowSec);
      const bond = BigInt(state.bond_amount ?? "0");
      const marketUnresolved =
        !parentClosed &&
        (state.market_kind === "Core"
          ? market.status === "Locked"
          : market.status === "Open");
      let proposerEntitlement = 0n;
      let challengerEntitlement = 0n;
      if (state.status === "Proposed") {
        if (now > BigInt(state.challenge_deadline) || !marketUnresolved) proposerEntitlement = bond;
      } else if (state.status === "Challenged") {
        const resolveDeadline = market?.resolve_deadline ?? state.challenge_deadline;
        if (now > BigInt(resolveDeadline) || !marketUnresolved) {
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
          status: market?.status ?? "Closed",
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
          status: market?.status ?? "Closed",
          proposalStatus: state.status,
          totalStake: state.bond_amount,
          bondAmount: state.bond_amount,
          claimed: false,
          lamports: state.lamports,
        });
      }

      const terminal =
        parentClosed ||
        (state.market_kind === "Core" &&
          (market.status === "Resolved" || market.status === "Cancelled")) ||
        (state.market_kind === "Pool" && market.status === "Resolved") ||
        (state.market_kind === "Order" &&
          (market.status === "Resolved" || market.status === "Cancelled")) ||
        (market?.resolve_deadline !== undefined &&
          market?.resolve_deadline !== null &&
          now > BigInt(market.resolve_deadline));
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
          action: "CloseOptimisticState",
          address: state.address,
          owner: state.proposer,
          lamports: state.lamports,
          mint: market?.mint ?? state.mint,
          optimisticStateProposer: state.proposer,
          marketKey,
        });
      }
    }

    for (const tally of optTallyRows) {
      const market =
        tally.market_kind === "Core"
          ? betByAddress.get(`${tally.cluster}:${tally.program_id}:${tally.market}`)
          : tally.market_kind === "Pool"
            ? poolByAddress.get(`${tally.cluster}:${tally.program_id}:${tally.market}`)
            : orderByAddress.get(`${tally.cluster}:${tally.program_id}:${tally.market}`);
      const parentClosed = !market || Number(market.is_tombstoned) === 1;
      const state = stateByMarket.get(`${tally.cluster}:${tally.program_id}:${tally.market}`);
      const now = BigInt(nowSec);
      const marketTerminal = parentClosed
        ? true
        : tally.market_kind === "Core"
          ? market.status === "Resolved" || market.status === "Cancelled"
          : tally.market_kind === "Pool"
            ? market.status === "Resolved"
            : market.status === "Resolved" || market.status === "Cancelled";
      const deadlinePassed =
        !parentClosed && market?.resolve_deadline !== undefined && market?.resolve_deadline !== null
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
          kind:
            tally.market_kind === "Core"
              ? "core"
              : tally.market_kind === "Pool"
                ? "pool"
                : "order",
          marketKind: tally.market_kind,
          marketId: tally.market,
          accountType: "optimistic_tally",
          action: "CloseOptimisticTally",
          address: tally.address,
          owner: tally.payer,
          lamports: tally.lamports,
          rulingOutcome: Number(tally.ruling_outcome ?? 0),
          refundBothBonds: Boolean(tally.refund_both_bonds),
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
      const evmOrderFillers = participantEvm
        ? new Set(
            db
              .prepare(
                "SELECT chain_id, contract_address, market_id FROM evm_order_positions WHERE user_address = ?",
              )
              .all(participantEvm)
              .map((r) => `${r.chain_id}:order:${r.contract_address}:${r.market_id}`),
          )
        : null;
      const solanaOrderFillers =
        participantRaw && !participantEvm
          ? new Set(
              db
                .prepare(
                  "SELECT cluster, program_id, \"order\" FROM solana_order_fills WHERE filler = ?",
                )
                .all(participantRaw)
                .map((r) => `${r.cluster}:${r.program_id}:${r.order}`),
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
            return Boolean(
              evmBettors?.has(`${m.chainId}:${m.contract}:${m.marketId}`) ||
                evmOrderFillers?.has(`${m.chainId}:order:${m.contract}:${m.marketId}`),
            );
          }
          if (m.maker === participantRaw) return true;
          if (m.taker && m.taker !== SYSTEM_PROGRAM_ID && m.taker === participantRaw) return true;
          if (m.creator === participantRaw) return true;
          if (solanaOptimisticParticipants?.has(`${m.cluster}:${m.programId}:${m.address}`)) {
            return true;
          }
          if (solanaOrderFillers?.has(`${m.cluster}:${m.programId}:${m.address}`)) {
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

  function handleResolverInbox(res, searchParams) {
    const rawFamily = searchParams.get("family")?.toLowerCase() ?? null;
    const rawAccount = searchParams.get("account");
    const family = resolveFamily(rawFamily, rawAccount);
    const chainIdRaw = searchParams.get("chainId");
    const chainId = chainIdRaw
      ? Number(parseUintValue(chainIdRaw, "chainId", BigInt(Number.MAX_SAFE_INTEGER)))
      : null;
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
    const pendingActions = [...evmData.pendingActions, ...solanaData.pendingActions];
    const claimablePayouts = [...evmData.claimablePayouts, ...solanaData.claimablePayouts];
    const markets = [...evmData.markets, ...solanaData.markets];
    sendJson(res, 200, {
      ok: true,
      family,
      account: account ?? null,
      markets,
      pendingActions,
      actions: pendingActions,
      items: pendingActions,
      inbox: pendingActions,
      claimablePayouts,
    });
  }

  function handleHealth(res) {
    const redactRpcEntry = (value) => {
      const urls = collectRpcUrls(value);
      if (urls.length === 0) return "";
      if (urls.length === 1) return redactRpcUrl(urls[0]);
      return urls.map((url) => redactRpcUrl(url)).join(", ");
    };
    const evmRpcRedacted = {};
    for (const chainId of Object.keys(evmRpcs).sort((a, b) => Number(a) - Number(b))) {
      evmRpcRedacted[String(chainId)] = redactRpcEntry(evmRpcs[chainId]);
    }
    const solanaRpcRedacted = {};
    for (const cluster of Object.keys(solanaRpcs).sort()) {
      solanaRpcRedacted[cluster] = redactRpcEntry(solanaRpcs[cluster]);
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
        Number(db.prepare("SELECT COUNT(*) AS n FROM solana_pools").get()?.n ?? 0) +
        Number(db.prepare("SELECT COUNT(*) AS n FROM solana_orders").get()?.n ?? 0),
      solanaOrders: Number(db.prepare("SELECT COUNT(*) AS n FROM solana_orders").get()?.n ?? 0),
      evmOrderPositions: Number(db.prepare("SELECT COUNT(*) AS n FROM evm_order_positions").get()?.n ?? 0),
    };
    const rpcHealth = {
      evm: {},
      solana: {},
    };
    for (const [chainId, pool] of evmClients.entries()) {
      rpcHealth.evm[chainId] = typeof pool.getPoolHealth === "function" ? pool.getPoolHealth() : null;
    }
    for (const [cluster, pool] of solanaClients.entries()) {
      rpcHealth.solana[cluster] = typeof pool.getPoolHealth === "function" ? pool.getPoolHealth() : null;
    }
    sendJson(res, 200, {
      ok: true,
      service: "openbet-companion",
      host,
      db: dbPath,
      pollMs,
      rpcHealth,
      sse: sseHub.getStats(),
      push: pushService.getStats(),
      solanaWs: solanaWsManagers.map((manager) => ({
        cluster: manager.cluster,
        programId: manager.programId,
        connected: Boolean(manager.socket),
      })),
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

      if (segments.length === 2 && segments[0] === "v1" && segments[1] === "terms" && req.method === "POST") {
        if (!checkRateLimit(clientIp(req))) {
          throw new CompanionHttpError(429, "rate_limited", "write rate limit exceeded");
        }
        await handlePutTerms(req, res, null);
        return;
      }

      if (segments.length === 3 && segments[0] === "v1" && segments[1] === "terms") {
        let termsHash;
        try {
          termsHash = decodeURIComponent(segments[2]);
        } catch {
          throw new CompanionHttpError(400, "invalid_terms_hash", "invalid termsHash encoding");
        }
        if (req.method === "PUT" || req.method === "POST") {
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

      if (segments.length === 2 && segments[0] === "v1" && segments[1] === "resolver-inbox" && req.method === "GET") {
        handleResolverInbox(res, url.searchParams);
        return;
      }

      if (segments.length === 2 && segments[0] === "v1" && segments[1] === "events" && req.method === "GET") {
        const accepted = sseHub.handleRequest(req, res, {
          ip: clientIp(req),
          searchParams: url.searchParams,
        });
        if (!accepted) {
          sendJson(res, 429, { ok: false, error: "too_many_sse_connections" });
        }
        return;
      }

      if (segments.length === 3 && segments[0] === "v1" && segments[1] === "push") {
        if (segments[2] === "config" && req.method === "GET") {
          sendJson(res, 200, pushService.getConfig());
          return;
        }
        if ((segments[2] === "subscribe" || segments[2] === "unsubscribe") && req.method === "POST") {
          if (!checkRateLimit(clientIp(req))) {
            throw new CompanionHttpError(429, "rate_limited", "write rate limit exceeded");
          }
          const { tooLarge, buffer } = await readLimitedBody(req, MAX_PUSH_BODY_BYTES);
          if (tooLarge) {
            throw new CompanionHttpError(
              413,
              "payload_too_large",
              `push body exceeds ${MAX_PUSH_BODY_BYTES} bytes`,
            );
          }
          const body = parseJsonBuffer(buffer, "invalid_push_request");
          const result =
            segments[2] === "subscribe" ? pushService.subscribe(body) : pushService.unsubscribe(body);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (segments[2] === "config" || segments[2] === "subscribe" || segments[2] === "unsubscribe") {
          throw new CompanionHttpError(405, "method_not_allowed", "method not allowed");
        }
      }

      if (segments.length === 2 && segments[0] === "v1" && segments[1] === "og.png" && req.method === "GET") {
        if (!shareService.checkRateLimit(clientIp(req))) {
          sendJson(res, 429, { ok: false, error: "rate_limited" });
          return;
        }
        const { card, buffer } = shareService.renderPng(url.searchParams);
        setCorsHeaders(res);
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": buffer.length,
          "Cache-Control": "public, max-age=60",
          "X-Content-Type-Options": "nosniff",
          "X-OpenBet-Market": card.found ? "hit" : "miss",
        });
        res.end(buffer);
        return;
      }

      if (segments.length === 2 && segments[0] === "v1" && segments[1] === "og.svg" && req.method === "GET") {
        if (!shareService.checkRateLimit(clientIp(req))) {
          sendJson(res, 429, { ok: false, error: "rate_limited" });
          return;
        }
        const { svg } = shareService.renderSvg(url.searchParams);
        setCorsHeaders(res);
        res.writeHead(200, {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Cache-Control": "public, max-age=60",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(svg);
        return;
      }

      if (segments.length === 2 && segments[0] === "v1" && segments[1] === "share" && req.method === "GET") {
        if (!shareService.checkRateLimit(clientIp(req))) {
          sendJson(res, 429, { ok: false, error: "rate_limited" });
          return;
        }
        const { html } = shareService.renderShare(url.searchParams);
        setCorsHeaders(res);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(html);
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
        for (const manager of solanaWsManagers) {
          try {
            manager.start();
          } catch {
            // WS failures are retried by the manager.
          }
        }
        pushService.start();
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
    try {
      sseHub.closeAll();
    } catch {
      // Ignore.
    }
    pushService.stop();
    for (const manager of solanaWsManagers) {
      try {
        manager.stop();
      } catch {
        // Ignore.
      }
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

  function getRpcHealth() {
    const evm = {};
    const solana = {};
    for (const [chainId, pool] of evmClients.entries()) {
      evm[chainId] = typeof pool.getPoolHealth === "function" ? pool.getPoolHealth() : null;
    }
    for (const [cluster, pool] of solanaClients.entries()) {
      solana[cluster] = typeof pool.getPoolHealth === "function" ? pool.getPoolHealth() : null;
    }
    return { evm, solana };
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
    getRpcHealth,
    sseHub,
    shareService,
    pushService,
    ticketVerifier,
    evmIndexer,
    solanaIndexer,
    solanaWsManagers,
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
    "  --evm-rpc-fallbacks <chainId=urls>  Comma-separated fallback EVM RPC URLs (repeatable)",
    "  --evm-deployment <path>             Deployment manifest/registry JSON path (repeatable)",
    "  --evm-start-block <chainId=block>   Initial log scan block height for an EVM chain (repeatable)",
    "  --evm-confirmations <n|chainId=n>   EVM confirmation lag (default: 0 on 31337, 2 on L1/L2)",
    "  --solana-rpc <cluster=url>          Configure a Solana RPC (repeatable)",
    "  --solana-rpc-fallbacks <cluster=urls> Comma-separated fallback Solana RPC URLs (repeatable)",
    "  --solana-program <cluster=programId> Configure an OpenBet Solana program id (repeatable)",
    "  --solana-ws-url <cluster=wsUrl|wsUrl> Solana WebSocket URL for live account updates",
    "  --public-url <url>                  Public companion base URL used in social cards",
    "  --web-url <url>                     Frontend base URL used in share CTAs",
    "  --max-sse-connections-per-ip <n>    Per-IP SSE connection cap (default: 16)",
    "  --max-share-requests-per-minute <n> Per-IP share endpoint budget (default: 120)",
    "  --poll-ms <ms>                      Indexer poll interval (default: 15000; 0 disables)",
    "  --write-rate-limit <perMinute>      Per-IP write budget per minute (default: 60)",
    "  --max-tickets-per-market <n>        Per-market ticket cap (default: 128)",
    "  -h, --help                          Show this help",
    "",
    "Web Push (optional; disabled unless all three VAPID variables are set):",
    "  OPENBET_VAPID_PUBLIC_KEY / OPENBET_VAPID_PRIVATE_KEY  VAPID key pair (npx web-push generate-vapid-keys)",
    "  OPENBET_VAPID_SUBJECT               mailto: or https: contact for push services",
    "  OPENBET_WEB_URL                     Public web app URL incl. basePath (notification links; --web-url default)",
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
  const envSolanaWsUrl = {};
  for (const [envName, envValue] of Object.entries(process.env)) {
    if (typeof envValue !== "string" || envValue.trim().length === 0) continue;
    let suffix = null;
    if (envName.startsWith("SOLANA_WS_URL_")) {
      suffix = envName.slice("SOLANA_WS_URL_".length);
    } else if (envName.startsWith("OPENBET_SOLANA_WS_URL_")) {
      suffix = envName.slice("OPENBET_SOLANA_WS_URL_".length);
    }
    if (!suffix) continue;
    const cluster = normalizeSolanaClusterName(suffix);
    if (!cluster) continue;
    envSolanaWsUrl[cluster] = envValue.trim();
  }
  for (const [envName, envValue] of Object.entries(process.env)) {
    if (typeof envValue !== "string" || envValue.trim().length === 0) continue;
    if (!envName.startsWith("OPENBET_SOLANA_WS_URL_")) continue;
    const cluster = normalizeSolanaClusterName(envName.slice("OPENBET_SOLANA_WS_URL_".length));
    if (!cluster) continue;
    envSolanaWsUrl[cluster] = envValue.trim();
  }
  const options = {
    port: Number.isFinite(envPort) ? envPort : 8787,
    host: process.env.OPENBET_COMPANION_HOST || "127.0.0.1",
    dbPath: process.env.OPENBET_COMPANION_DB || ":memory:",
    pollMs: Number.isFinite(envPollMs) ? envPollMs : 15_000,
    writeRateLimit: envWriteRate !== undefined ? Number(envWriteRate) : undefined,
    maxTicketsPerMarket: envMaxTickets !== undefined ? Number(envMaxTickets) : undefined,
    evmRpc: {},
    evmRpcFallbacks: {},
    evmDeployment: [],
    evmStartBlock: {},
    solanaRpc: {},
    solanaRpcFallbacks: {},
    solanaProgram: {},
    solanaWsUrl: Object.keys(envSolanaWsUrl).length > 0 ? envSolanaWsUrl : undefined,
    evmConfirmations: undefined,
    webUrl: process.env.OPENBET_WEB_URL || undefined,
    vapidPublicKey: process.env.OPENBET_VAPID_PUBLIC_KEY || undefined,
    vapidPrivateKey: process.env.OPENBET_VAPID_PRIVATE_KEY || undefined,
    vapidSubject: process.env.OPENBET_VAPID_SUBJECT || undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (
      arg === "--port" ||
      arg === "--host" ||
      arg === "--db" ||
      arg === "--poll-ms" ||
      arg === "--write-rate-limit" ||
      arg === "--max-tickets-per-market" ||
      arg === "--evm-confirmations" ||
      arg === "--public-url" ||
      arg === "--web-url" ||
      arg === "--max-sse-connections-per-ip" ||
      arg === "--max-share-requests-per-minute" ||
      arg === "--sse-heartbeat-ms" ||
      arg === "--solana-ws-url"
    ) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      if (arg === "--port") options.port = Number(value);
      else if (arg === "--host") options.host = value;
      else if (arg === "--db") options.dbPath = value;
      else if (arg === "--poll-ms") options.pollMs = Number(value);
      else if (arg === "--write-rate-limit") options.writeRateLimit = Number(value);
      else if (arg === "--max-tickets-per-market") options.maxTicketsPerMarket = Number(value);
      else if (arg === "--evm-confirmations") {
        const eq = value.indexOf("=");
        if (eq > 0) {
          if (!isPlainObject(options.evmConfirmations)) options.evmConfirmations = {};
          options.evmConfirmations[value.slice(0, eq)] = Number(value.slice(eq + 1));
        } else {
          options.evmConfirmations = Number(value);
        }
      } else if (arg === "--public-url") options.publicUrl = value;
      else if (arg === "--web-url") options.webUrl = value;
      else if (arg === "--max-sse-connections-per-ip") options.maxSseConnectionsPerIp = Number(value);
      else if (arg === "--max-share-requests-per-minute") options.maxShareRequestsPerMinute = Number(value);
      else if (arg === "--sse-heartbeat-ms") options.sseHeartbeatMs = Number(value);
      else if (arg === "--solana-ws-url") {
        const eq = value.indexOf("=");
        if (eq > 0 && /^[a-z0-9_-]+$/i.test(value.slice(0, eq))) {
          if (!isPlainObject(options.solanaWsUrl)) options.solanaWsUrl = {};
          options.solanaWsUrl[normalizeSolanaClusterName(value.slice(0, eq))] = value.slice(eq + 1);
        } else {
          options.solanaWsUrl = value;
        }
      }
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
      arg === "--evm-rpc-fallbacks" ||
      arg === "--evm-start-block" ||
      arg === "--solana-rpc" ||
      arg === "--solana-rpc-fallbacks" ||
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
          : arg === "--evm-rpc-fallbacks"
            ? options.evmRpcFallbacks
            : arg === "--evm-start-block"
              ? options.evmStartBlock
              : arg === "--solana-rpc"
                ? options.solanaRpc
                : arg === "--solana-rpc-fallbacks"
                  ? options.solanaRpcFallbacks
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
  console.log(`  Web Push: ${companion.pushService.enabled ? "enabled" : "disabled"}`);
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
