import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Kept fully self-contained (Node built-ins only) so this script runs on clean
// checkouts without `web/node_modules` or any transitive dependency such as viem.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "../..");

export const SOLANA_CLUSTERS = ["localnet", "devnet", "mainnet-beta"];
const SOLANA_CLUSTER_SET = new Set(SOLANA_CLUSTERS);
const SYS_PROGRAM_ID = "11111111111111111111111111111111";

/** Official Solana cluster genesis hashes (cryptographic cluster binding). */
export const MAINNET_BETA_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE58_ALPHABET.length; i += 1) {
    table[BASE58_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

const SYNC_LOCK_FILE = ".sync-solana-deployment.lock";
const SYNC_LOCK_TIMEOUT_MS = 5000;
const SYNC_LOCK_STALE_MS = 30_000;
const SYNC_LOCK_POLL_MS = 25;
const SYNC_RECLAIM_GUARD_STALE_MS = 5000;

const SHA256_PATTERN = /^[0-9a-fA-F]{64}$/;
const CANONICAL_MANIFEST_PATTERN = /^solana-(localnet|devnet|mainnet-beta)\.json$/;
const DEFAULT_RECEIPT_DIR = "solana/target/deploy";
const DEFAULT_REGISTRY_PATH = "web/src/config/solana-deployments.json";

/* -------------------------------------------------------------------------- */
/* Base58 helpers (mirrors web/src/solana/base58.ts)                          */
/* -------------------------------------------------------------------------- */

function encodeBase58(bytes) {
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
  for (let i = digits.length - 1; i >= 0; i -= 1) out += BASE58_ALPHABET[digits[i]];
  return out;
}

function decodeBase58(value) {
  if (typeof value !== "string") {
    throw new Error(`Expected a Base58 string, got: ${typeof value}`);
  }
  let zeros = 0;
  while (zeros < value.length && value[zeros] === "1") zeros += 1;
  const bytes = [];
  for (let i = zeros; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const digit = code < 128 ? BASE58_LOOKUP[code] : -1;
    if (digit < 0) {
      throw new Error(`Invalid Base58 character: ${value[i]}`);
    }
    let carry = digit;
    for (let j = 0; j < bytes.length; j += 1) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    out[zeros + bytes.length - 1 - i] = bytes[i];
  }
  return out;
}

/**
 * Validates a canonical Base58 value that decodes to exactly `expectedLength`
 * bytes. Returns the canonical encoding.
 */
function parseBase58FixedBytes(value, expectedLength, label, { allowAllZero = false } = {}) {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a Base58 string, got: ${typeof value}`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  let bytes;
  try {
    bytes = decodeBase58(trimmed);
  } catch (error) {
    throw new Error(`${label} is not valid Base58: ${error.message}`);
  }
  if (bytes.length !== expectedLength) {
    throw new Error(
      `${label} must decode to ${expectedLength} bytes, got ${bytes.length}: ${trimmed}`,
    );
  }
  if (!allowAllZero) {
    let allZero = true;
    for (const byte of bytes) {
      if (byte !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      throw new Error(`${label} must not be the all-zero (System Program) address`);
    }
  }
  const canonical = encodeBase58(bytes);
  if (canonical !== trimmed) {
    throw new Error(`${label} is not canonically Base58-encoded: ${trimmed}`);
  }
  return canonical;
}

function parseProgramId(value, label = "programId") {
  const canonical = parseBase58FixedBytes(value, 32, label);
  if (canonical === SYS_PROGRAM_ID) {
    throw new Error(`${label} must not be the System Program address (${SYS_PROGRAM_ID})`);
  }
  return canonical;
}

function requirePositiveInteger(value, label) {
  const numeric = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof numeric !== "number" || !Number.isSafeInteger(numeric) || numeric <= 0) {
    throw new Error(`${label} must be a positive integer, got: ${String(value)}`);
  }
  return numeric;
}

function normalizeUpgradeAuthority(value, cluster) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new Error(`upgradeAuthority must be null or a Base58 public key, got: ${String(value)}`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "none") return null;
  let normalized;
  try {
    normalized = parseBase58FixedBytes(trimmed, 32, "upgradeAuthority");
  } catch (error) {
    throw new Error(`upgradeAuthority must be null or a valid 32-byte Base58 public key: ${error.message}`);
  }
  if (cluster === "mainnet-beta" && normalized !== null) {
    throw new Error(
      `Refusing to publish an upgradeable mainnet-beta program: upgradeAuthority ${normalized} must be null ` +
        "(deploy with --final, or run `solana program set-upgrade-authority <PROGRAM_ID> --final` and then " +
        "`./solana/scripts/deploy-solana.sh --cluster mainnet-beta --refresh-receipt --rpc-url <RPC_URL>`)",
    );
  }
  return normalized;
}

function assertClusterGenesisBinding(cluster, genesisHash) {
  if (cluster === "mainnet-beta" && genesisHash !== MAINNET_BETA_GENESIS_HASH) {
    throw new Error(
      `mainnet-beta receipt genesisHash must equal ${MAINNET_BETA_GENESIS_HASH}, got: ${genesisHash}`,
    );
  }
  if (cluster === "devnet" && genesisHash !== DEVNET_GENESIS_HASH) {
    throw new Error(
      `devnet receipt genesisHash must equal ${DEVNET_GENESIS_HASH}, got: ${genesisHash}`,
    );
  }
  if (
    cluster === "localnet" &&
    (genesisHash === MAINNET_BETA_GENESIS_HASH || genesisHash === DEVNET_GENESIS_HASH)
  ) {
    throw new Error(
      `localnet receipt genesisHash must not equal a public cluster genesis hash (${genesisHash}); ` +
        "refusing to mislabel mainnet-beta/devnet as localnet",
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Receipt validation                                                         */
/* -------------------------------------------------------------------------- */

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    const numericKeys = keys.length > 0 && keys.every((key) => /^\d+$/.test(key));
    keys.sort((a, b) => {
      if (numericKeys) {
        const diff = Number(a) - Number(b);
        if (diff !== 0) return diff;
      }
      return a < b ? -1 : a > b ? 1 : 0;
    });
    const sorted = {};
    for (const key of keys) {
      sorted[key] = sortJsonValue(value[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Deterministic, key-sorted JSON serialization with a trailing newline
 * (identical to `stringifySortedJson` in `sync-deployment.mjs`).
 */
export function stringifySortedJson(value) {
  return `${JSON.stringify(sortJsonValue(value), null, 2)}\n`;
}

/**
 * Validates a Solana deployment receipt and returns its normalized form.
 * Pure function: does not touch the filesystem.
 *
 * Enforced invariants:
 *   - cluster is one of localnet | devnet | mainnet-beta
 *   - programId is a 32-byte non-System Base58 public key
 *   - executable === true, dataLen > 0, slot > 0
 *   - 64-byte Base58 deploymentSignature, 32-byte Base58 genesisHash, 64-hex sha256
 *   - genesisHash cryptographically bound to the cluster (mainnet-beta / devnet
 *     official genesis hashes; localnet must not match either public cluster)
 *   - mainnet-beta MUST be immutable (upgradeAuthority === null / "none")
 */
export function parseSolanaDeploymentReceipt(receipt) {
  if (!isPlainObject(receipt)) {
    throw new Error("Solana deployment receipt must be a JSON object");
  }

  const cluster = receipt.cluster;
  if (typeof cluster !== "string" || !SOLANA_CLUSTER_SET.has(cluster)) {
    throw new Error(
      `Invalid Solana cluster in receipt: ${String(cluster)} (expected one of ${SOLANA_CLUSTERS.join(", ")})`,
    );
  }

  const programId = parseProgramId(receipt.programId, "receipt programId");

  if (receipt.executable !== true) {
    throw new Error(
      "Refusing to sync a Solana receipt whose program account is not executable (executable must be true)",
    );
  }

  const dataLen = requirePositiveInteger(receipt.dataLen, "receipt dataLen");
  const slot = requirePositiveInteger(receipt.slot, "receipt slot");
  const deploymentSignature = parseBase58FixedBytes(
    receipt.deploymentSignature,
    64,
    "receipt deploymentSignature",
  );
  const genesisHash = parseBase58FixedBytes(receipt.genesisHash, 32, "receipt genesisHash");
  assertClusterGenesisBinding(cluster, genesisHash);

  if (typeof receipt.binarySha256 !== "string" || !SHA256_PATTERN.test(receipt.binarySha256)) {
    throw new Error(
      `receipt binarySha256 must be a 64-character hex SHA-256 digest, got: ${String(receipt.binarySha256)}`,
    );
  }
  const binarySha256 = receipt.binarySha256.toLowerCase();

  const upgradeAuthority = normalizeUpgradeAuthority(receipt.upgradeAuthority, cluster);

  if (typeof receipt.deployedAt !== "string" || Number.isNaN(Date.parse(receipt.deployedAt))) {
    throw new Error(
      `receipt deployedAt must be an ISO-8601 timestamp string, got: ${String(receipt.deployedAt)}`,
    );
  }

  return {
    cluster,
    programId,
    deploymentSignature,
    slot,
    executable: true,
    dataLen,
    upgradeAuthority,
    genesisHash,
    binarySha256,
    deployedAt: receipt.deployedAt,
  };
}

/** Builds the canonical `deployments/solana-<cluster>.json` entry. */
export function buildSolanaDeploymentEntry({ receipt, updatedAt } = {}) {
  const normalized = parseSolanaDeploymentReceipt(receipt);
  return {
    cluster: normalized.cluster,
    programId: normalized.programId,
    deploymentSignature: normalized.deploymentSignature,
    slot: normalized.slot,
    executable: true,
    dataLen: normalized.dataLen,
    upgradeAuthority: normalized.upgradeAuthority,
    genesisHash: normalized.genesisHash,
    binarySha256: normalized.binarySha256,
    deployedAt: normalized.deployedAt,
    updatedAt:
      typeof updatedAt === "string" && updatedAt.length > 0 ? updatedAt : new Date().toISOString(),
  };
}

function normalizeDeploymentEntry(value, label) {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  const normalized = parseSolanaDeploymentReceipt(value);
  const updatedAt =
    typeof value.updatedAt === "string" && value.updatedAt.length > 0
      ? value.updatedAt
      : normalized.deployedAt;
  // Canonical fields override any raw/whitespace-padded input, while unknown
  // manifest metadata is retained so reconciliation can heal the registry.
  return { ...value, ...normalized, updatedAt };
}

function assertNoCrossClusterProgramIdReuse(entriesByCluster, incomingCluster, incomingProgramId) {
  for (const [cluster, entry] of Object.entries(entriesByCluster)) {
    if (cluster === incomingCluster || !isPlainObject(entry)) continue;
    if (entry.programId === incomingProgramId) {
      throw new Error(
        `Cross-cluster programId reuse forbidden: ${incomingProgramId} is already used on ${cluster}`,
      );
    }
  }
}

/**
 * Merges one cluster entry into the multi-cluster registry, rejecting
 * cross-cluster `programId` reuse and preserving every other cluster entry.
 */
export function mergeSolanaDeploymentRegistry(existingRegistry, cluster, entry) {
  if (existingRegistry !== undefined && existingRegistry !== null && !isPlainObject(existingRegistry)) {
    throw new Error("Existing Solana deployments registry must be a JSON object keyed by cluster");
  }
  if (typeof cluster !== "string" || !SOLANA_CLUSTER_SET.has(cluster)) {
    throw new Error(`Invalid Solana cluster: ${String(cluster)}`);
  }
  const normalizedEntry = normalizeDeploymentEntry(entry, "Solana deployment entry");
  if (normalizedEntry.cluster !== cluster) {
    throw new Error(
      `Solana deployment entry cluster mismatch: registry key ${cluster} but entry says ${normalizedEntry.cluster}`,
    );
  }

  const merged = {};
  const existing = isPlainObject(existingRegistry) ? existingRegistry : {};
  for (const [key, value] of Object.entries(existing)) {
    if (!isPlainObject(value)) {
      if (key !== cluster) merged[key] = value;
      continue;
    }
    const normalized = assertExistingEntryValid(key, value);
    if (key !== cluster) merged[key] = normalized;
  }

  // Existing entries were normalized above, so padded/aliased programIds
  // cannot evade either this pairwise check or the incoming-entry check.
  const existingClusters = Object.keys(merged);
  for (let i = 0; i < existingClusters.length; i += 1) {
    for (let j = i + 1; j < existingClusters.length; j += 1) {
      const a = merged[existingClusters[i]];
      const b = merged[existingClusters[j]];
      if (isPlainObject(a) && isPlainObject(b) && a.programId === b.programId) {
        throw new Error(
          `Cross-cluster programId reuse forbidden: ${a.programId} is used on both ${existingClusters[i]} and ${existingClusters[j]}`,
        );
      }
    }
  }

  assertNoCrossClusterProgramIdReuse(merged, cluster, normalizedEntry.programId);
  merged[cluster] = normalizedEntry;
  return merged;
}

function assertExistingEntryValid(clusterKey, value, label = `Existing registry entry ${clusterKey}`) {
  if (isPlainObject(value) && typeof value.cluster === "string" && value.cluster !== clusterKey) {
    throw new Error(
      `Existing registry entry ${clusterKey} cluster mismatch: entry says ${value.cluster}`,
    );
  }
  let normalized;
  try {
    normalized = normalizeDeploymentEntry(value, label);
  } catch (error) {
    throw new Error(`Existing registry entry ${clusterKey} is invalid: ${error.message}`);
  }
  if (normalized.cluster !== clusterKey) {
    throw new Error(
      `Existing registry entry ${clusterKey} cluster mismatch: entry says ${normalized.cluster}`,
    );
  }
  return normalized;
}

/* -------------------------------------------------------------------------- */
/* Symlink-chain guard, JSON IO, staging & atomic writes                      */
/* -------------------------------------------------------------------------- */

function lstatIfExists(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
}

const SYSTEM_SHIM_PATHS = new Set(["/", "/var", "/tmp", "/private", "/private/var", "/private/tmp"]);

function assertNoSymlinkChain(rootDir, targetPath, label) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);

  const rootStat = lstatIfExists(resolvedRoot);
  if (rootStat && rootStat.isSymbolicLink()) {
    throw new Error(`${label} must not traverse a symbolic link: ${resolvedRoot}`);
  }

  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === "") return;
  const escapesRoot =
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../") ||
    path.isAbsolute(rel);
  if (!escapesRoot) {
    // A directory named e.g. "..evil" is inside repoRoot; walk every segment
    // instead of mistaking the leading ".." for an out-of-root path.
    let current = resolvedRoot;
    for (const segment of rel.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      const stat = lstatIfExists(current);
      if (!stat) break;
      if (stat.isSymbolicLink()) {
        throw new Error(`${label} must not traverse a symbolic link: ${current}`);
      }
    }
    return;
  }

  // Targets genuinely outside the repo root: walk from the deepest common
  // ancestor when it is more specific than OS-level shims (/var, /tmp, ...).
  let shared = resolvedRoot;
  while (
    shared !== path.dirname(shared) &&
    resolvedTarget !== shared &&
    !resolvedTarget.startsWith(`${shared}${path.sep}`)
  ) {
    shared = path.dirname(shared);
  }
  if (
    !SYSTEM_SHIM_PATHS.has(shared) &&
    (resolvedTarget === shared || resolvedTarget.startsWith(`${shared}${path.sep}`))
  ) {
    let current = shared;
    for (const segment of path.relative(shared, resolvedTarget).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      const stat = lstatIfExists(current);
      if (!stat) break;
      if (stat.isSymbolicLink()) {
        throw new Error(`${label} must not traverse a symbolic link: ${current}`);
      }
    }
    return;
  }

  // Fall back to walking down from tmpdir when the target lives under it, or
  // checking the target plus up to five parent levels, without ever lstat'ing
  // OS-level symlinks like /var -> /private/var.
  const lexicalTmp = path.resolve(os.tmpdir());
  let realTmp = lexicalTmp;
  try {
    realTmp = fs.realpathSync(lexicalTmp);
  } catch {
    // Keep the lexical temp directory when realpath fails.
  }
  for (const base of [lexicalTmp, realTmp, "/tmp", "/private/tmp"]) {
    if (!resolvedTarget.startsWith(`${base}${path.sep}`)) continue;
    let current = base;
    for (const segment of path.relative(base, resolvedTarget).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      const stat = lstatIfExists(current);
      if (!stat) break;
      if (stat.isSymbolicLink()) {
        throw new Error(`${label} must not traverse a symbolic link: ${current}`);
      }
    }
    return;
  }

  let candidate = resolvedTarget;
  for (let depth = 0; depth < 6; depth += 1) {
    if (SYSTEM_SHIM_PATHS.has(candidate)) break;
    const stat = lstatIfExists(candidate);
    if (stat && stat.isSymbolicLink()) {
      throw new Error(`${label} must not traverse a symbolic link: ${candidate}`);
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
}

function readJsonFile(filePath, label, repoRoot) {
  assertNoSymlinkChain(repoRoot, filePath, label);
  const stat = lstatIfExists(filePath);
  if (!stat) {
    throw new Error(`${label} not found: ${filePath}`);
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} must not traverse a symbolic link: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`${label} is not a regular file: ${filePath}`);
  }

  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(`Failed to read ${label} at ${filePath}: ${error.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Failed to parse ${label} JSON at ${filePath}: ${error.message}`);
  }
}

function stageTempFile(targetPath, content, repoRoot) {
  assertNoSymlinkChain(repoRoot, targetPath, "Output file");
  const directory = path.dirname(targetPath);
  assertNoSymlinkChain(repoRoot, directory, "Output directory");
  fs.mkdirSync(directory, { recursive: true });
  const tempPath = path.join(
    directory,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
    return tempPath;
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup; preserve the original error.
    }
    throw error;
  }
}

function writeJsonAtomic(targetPath, content, repoRoot) {
  assertNoSymlinkChain(repoRoot, targetPath, "Output file");
  const tempPath = stageTempFile(targetPath, content, repoRoot);
  try {
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup; preserve the original error.
    }
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Cross-process lock (atomic linkSync + UUID token / inode compare-and-delete) */
/* -------------------------------------------------------------------------- */

function sleepSync(ms) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, ms);
}

export function readSolanaLockMetadata(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (!isPlainObject(parsed)) return null;
    const pid =
      typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0
        ? parsed.pid
        : null;
    const createdAt =
      typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)
        ? parsed.createdAt
        : null;
    const token =
      typeof parsed.token === "string" && parsed.token.length > 0 ? parsed.token : null;
    if (pid === null) return null;
    return { pid, createdAt, token };
  } catch {
    return null;
  }
}

function isProcessMissing(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return Boolean(error && error.code === "ESRCH");
  }
}

function reclaimStaleLock(lockPath, staleStat, staleMetadata) {
  const reclaimGuard = `${lockPath}.reclaim`;
  let guardFd;
  try {
    guardFd = fs.openSync(reclaimGuard, "wx", 0o600);
  } catch (error) {
    if (error && error.code === "EEXIST") {
      const guardStat = lstatIfExists(reclaimGuard);
      if (guardStat && Date.now() - guardStat.mtimeMs >= SYNC_RECLAIM_GUARD_STALE_MS) {
        try {
          fs.rmSync(reclaimGuard, { force: true });
        } catch {
          // Another waiter may have removed or replaced the stale guard first.
        }
      }
      return false;
    }
    throw error;
  }

  try {
    // Re-check the inode under the reclaim guard so a waiter that already
    // unlinked the stale lock and published a fresh successor lock is never
    // clobbered by a second reclaimer.
    const recheckStat = lstatIfExists(lockPath);
    if (recheckStat && recheckStat.ino === staleStat.ino) {
      const recheckMetadata = readSolanaLockMetadata(lockPath);
      const sameToken =
        (recheckMetadata?.token ?? null) === (staleMetadata?.token ?? null);
      if (sameToken) {
        try {
          fs.rmSync(lockPath, { force: true });
        } catch (removeError) {
          if (!removeError || removeError.code !== "ENOENT") throw removeError;
        }
      }
    }
    return true;
  } finally {
    try {
      fs.closeSync(guardFd);
    } catch {
      // Ignore close failure while releasing the reclaim guard.
    }
    try {
      fs.rmSync(reclaimGuard, { force: true });
    } catch {
      // Best-effort cleanup of the short-lived reclaim guard.
    }
  }
}

export function acquireSolanaSyncLock(lockPath, label) {
  const deadline = Date.now() + SYNC_LOCK_TIMEOUT_MS;
  for (;;) {
    const token = crypto.randomUUID();
    const createdAt = Date.now();
    const lockTmp = `${lockPath}.${process.pid}.${createdAt}.${Math.random().toString(16).slice(2)}.tmp`;
    const lockContent = `${JSON.stringify({ pid: process.pid, token, createdAt })}\n`;
    let lockExists = false;

    try {
      // Write the complete lock payload to a private temp file first, then
      // publish it atomically with linkSync so a crash cannot leave a 0-byte
      // or partially-written lock file behind.
      fs.writeFileSync(lockTmp, lockContent, { encoding: "utf8", flag: "wx", mode: 0o600 });
      try {
        fs.linkSync(lockTmp, lockPath);
        const acquiredStat = lstatIfExists(lockPath);
        return { token, ino: acquiredStat?.ino ?? null };
      } catch (error) {
        if (error && error.code === "EEXIST") {
          lockExists = true;
        } else if (
          error &&
          (error.code === "EXDEV" || error.code === "EPERM" || error.code === "ENOSYS")
        ) {
          // Filesystems without hard-link support fall back to exclusive create.
          try {
            const fd = fs.openSync(lockPath, "wx", 0o600);
            try {
              fs.writeSync(fd, lockContent);
              fs.closeSync(fd);
            } catch (writeError) {
              try {
                fs.closeSync(fd);
              } catch {
                // Ignore close failure while cleaning up.
              }
              try {
                fs.rmSync(lockPath, { force: true });
              } catch {
                // Preserve the original write error.
              }
              throw writeError;
            }
            const acquiredStat = lstatIfExists(lockPath);
            return { token, ino: acquiredStat?.ino ?? null };
          } catch (fallbackError) {
            if (fallbackError && fallbackError.code === "EEXIST") {
              lockExists = true;
            } else {
              throw fallbackError;
            }
          }
        } else {
          throw error;
        }
      }
    } finally {
      try {
        fs.rmSync(lockTmp, { force: true });
      } catch {
        // Best-effort cleanup of the private lock temp file.
      }
    }

    if (!lockExists) throw new Error(`Failed to acquire sync lock: ${lockPath}`);

    const stat = lstatIfExists(lockPath);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new Error(`${label} must not traverse a symbolic link: ${lockPath}`);
    }

    const metadata = readSolanaLockMetadata(lockPath);
    const metadataCreatedAt = metadata?.createdAt ?? stat.mtimeMs;
    const age = Date.now() - Math.min(metadataCreatedAt, stat.mtimeMs);
    const stale = age > SYNC_LOCK_STALE_MS;
    const deadOwner =
      metadata !== null && metadata.pid !== process.pid && isProcessMissing(metadata.pid);
    if (stale || deadOwner) {
      const reclaimed = reclaimStaleLock(lockPath, stat, metadata);
      if (!reclaimed) {
        if (Date.now() >= deadline) {
          throw new Error(`Timed out after ${SYNC_LOCK_TIMEOUT_MS}ms waiting for sync lock: ${lockPath}`);
        }
        sleepSync(SYNC_LOCK_POLL_MS);
      }
      continue;
    }

    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${SYNC_LOCK_TIMEOUT_MS}ms waiting for sync lock: ${lockPath}`);
    }
    sleepSync(SYNC_LOCK_POLL_MS);
  }
}

export function withSolanaSyncLock(lockPath, label, fn) {
  const handle = acquireSolanaSyncLock(lockPath, label);
  try {
    return fn();
  } finally {
    try {
      const currentStat = lstatIfExists(lockPath);
      if (currentStat !== null) {
        const currentMeta = readSolanaLockMetadata(lockPath);
        const sameInode = handle.ino !== null && currentStat.ino === handle.ino;
        const sameToken = currentMeta?.token === handle.token;
        if (sameInode || sameToken) {
          fs.rmSync(lockPath, { force: true });
        }
      }
    } catch {
      // Best-effort lock release; preserve the critical-section result or error.
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Registry reconciliation & dual-file commit                                 */
/* -------------------------------------------------------------------------- */

function readExistingRegistry(registryPath, repoRoot) {
  assertNoSymlinkChain(repoRoot, path.dirname(registryPath), "Registry directory");
  assertNoSymlinkChain(repoRoot, registryPath, "Solana deployment registry");
  const stat = lstatIfExists(registryPath);
  if (!stat) return {};
  if (stat.isSymbolicLink()) {
    throw new Error(`Solana deployment registry must not traverse a symbolic link: ${registryPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Solana deployment registry is not a regular file: ${registryPath}`);
  }
  const parsedRegistry = readJsonFile(registryPath, "Solana deployment registry", repoRoot);
  if (!isPlainObject(parsedRegistry)) {
    throw new Error(
      `Solana deployment registry must contain a JSON object keyed by cluster: ${registryPath}`,
    );
  }
  return parsedRegistry;
}

function reconcileCanonicalManifests(repoRoot, deploymentsDir, existingRegistry, skipCluster) {
  const reconciled = { ...existingRegistry };
  let entries;
  try {
    entries = fs.readdirSync(deploymentsDir);
  } catch (error) {
    if (error && error.code === "ENOENT") return reconciled;
    throw error;
  }

  for (const name of entries) {
    const match = CANONICAL_MANIFEST_PATTERN.exec(name);
    if (!match) continue;
    const fileCluster = match[1];
    if (fileCluster === skipCluster) continue;

    const filePath = path.join(deploymentsDir, name);
    assertNoSymlinkChain(repoRoot, filePath, "Canonical Solana deployment file");
    const stat = lstatIfExists(filePath);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new Error(`Canonical Solana deployment file must not traverse a symbolic link: ${filePath}`);
    }
    if (!stat.isFile()) continue;

    const parsedFile = readJsonFile(filePath, "Canonical Solana deployment file", repoRoot);
    if (!isPlainObject(parsedFile)) {
      throw new Error(`Canonical Solana deployment file must contain a JSON object: ${filePath}`);
    }
    if (parsedFile.cluster !== fileCluster) continue;
    const normalized = normalizeDeploymentEntry(
      parsedFile,
      `Canonical Solana deployment file ${name}`,
    );
    // Store the normalized entry so padded/aliased fields cannot bypass the
    // cross-cluster `programId` check during reconciliation.
    reconciled[fileCluster] = normalized;
  }

  // Validate that pre-existing canonical manifests never collide either.
  const clusters = Object.keys(reconciled).filter((cluster) => cluster !== skipCluster);
  for (let i = 0; i < clusters.length; i += 1) {
    for (let j = i + 1; j < clusters.length; j += 1) {
      const a = reconciled[clusters[i]];
      const b = reconciled[clusters[j]];
      if (isPlainObject(a) && isPlainObject(b) && a.programId === b.programId) {
        throw new Error(
          `Cross-cluster programId reuse forbidden: ${a.programId} is used on both ${clusters[i]} and ${clusters[j]}`,
        );
      }
    }
  }

  return reconciled;
}

function writeCanonicalAndRegistry({
  canonicalPath,
  canonicalContent,
  registryPath,
  registryContent,
  repoRoot,
}) {
  assertNoSymlinkChain(repoRoot, canonicalPath, "Canonical Solana deployment file");
  assertNoSymlinkChain(repoRoot, path.dirname(canonicalPath), "Deployments directory");
  assertNoSymlinkChain(repoRoot, registryPath, "Solana deployment registry");
  assertNoSymlinkChain(repoRoot, path.dirname(registryPath), "Registry directory");

  let hadPreviousCanonical = false;
  let previousCanonicalBytes = null;
  const existingCanonicalStat = lstatIfExists(canonicalPath);
  if (existingCanonicalStat) {
    if (existingCanonicalStat.isSymbolicLink()) {
      throw new Error(`Canonical Solana deployment file must not traverse a symbolic link: ${canonicalPath}`);
    }
    if (!existingCanonicalStat.isFile()) {
      throw new Error(`Canonical Solana deployment file is not a regular file: ${canonicalPath}`);
    }
    hadPreviousCanonical = true;
    previousCanonicalBytes = fs.readFileSync(canonicalPath);
  }

  const canonicalTmp = stageTempFile(canonicalPath, canonicalContent, repoRoot);
  let registryTmp;
  try {
    registryTmp = stageTempFile(registryPath, registryContent, repoRoot);
  } catch (error) {
    try {
      fs.rmSync(canonicalTmp, { force: true });
    } catch {
      // Preserve the original staging error.
    }
    throw error;
  }

  try {
    fs.renameSync(canonicalTmp, canonicalPath);
  } catch (error) {
    try {
      fs.rmSync(canonicalTmp, { force: true });
    } catch {
      // Preserve the original rename error.
    }
    try {
      fs.rmSync(registryTmp, { force: true });
    } catch {
      // Preserve the original rename error.
    }
    throw error;
  }

  try {
    fs.renameSync(registryTmp, registryPath);
  } catch (error) {
    try {
      fs.rmSync(registryTmp, { force: true });
    } catch {
      // Preserve the original rename error.
    }
    try {
      if (hadPreviousCanonical && previousCanonicalBytes !== null) {
        writeJsonAtomic(canonicalPath, previousCanonicalBytes, repoRoot);
      } else {
        fs.rmSync(canonicalPath, { force: true });
      }
    } catch (rollbackError) {
      if (error && typeof error === "object" && error.cause === undefined) {
        error.cause = rollbackError;
      }
    }
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Path resolution & sync entry point                                          */
/* -------------------------------------------------------------------------- */

function resolveReceiptPath({ repoRoot, receiptPath, cluster }) {
  if (receiptPath !== undefined && receiptPath !== null) {
    if (typeof receiptPath !== "string" || receiptPath.length === 0) {
      throw new Error("--receipt requires a file path");
    }
    const cwdCandidate = path.resolve(process.cwd(), receiptPath);
    if (path.isAbsolute(receiptPath) || fs.existsSync(cwdCandidate)) {
      return cwdCandidate;
    }
    return path.resolve(repoRoot, receiptPath);
  }

  if (cluster !== undefined && cluster !== null) {
    if (typeof cluster !== "string" || !SOLANA_CLUSTER_SET.has(cluster)) {
      throw new Error(
        `Invalid Solana cluster: ${String(cluster)} (expected one of ${SOLANA_CLUSTERS.join(", ")})`,
      );
    }
    return path.join(repoRoot, DEFAULT_RECEIPT_DIR, `receipt-${cluster}.json`);
  }

  throw new Error("Provide either a receiptPath or a cluster to sync");
}

/**
 * Reads a Solana deployment receipt, verifies every deployment invariant, and
 * atomically syncs:
 *   - deployments/solana-<cluster>.json        (canonical per-cluster manifest)
 *   - web/src/config/solana-deployments.json   (multi-cluster registry)
 */
export function syncSolanaDeployment(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const receiptPath = resolveReceiptPath({
    repoRoot,
    receiptPath: options.receiptPath,
    cluster: options.cluster,
  });

  assertNoSymlinkChain(repoRoot, receiptPath, "Solana deployment receipt");
  const rawReceipt = readJsonFile(receiptPath, "Solana deployment receipt", repoRoot);
  const receipt = parseSolanaDeploymentReceipt(rawReceipt);

  if (
    options.cluster !== undefined &&
    options.cluster !== null &&
    options.cluster !== receipt.cluster
  ) {
    throw new Error(
      `Cluster mismatch: expected ${options.cluster} but receipt says ${receipt.cluster}`,
    );
  }

  const cluster = receipt.cluster;
  const deploymentsDir = path.resolve(repoRoot, options.deploymentsDir ?? "deployments");
  const registryPath = path.resolve(repoRoot, options.registryPath ?? DEFAULT_REGISTRY_PATH);
  const canonicalPath = path.join(deploymentsDir, `solana-${cluster}.json`);

  // Validate every output path component before creating directories or writing anything.
  assertNoSymlinkChain(repoRoot, deploymentsDir, "Deployments directory");
  assertNoSymlinkChain(repoRoot, canonicalPath, "Canonical Solana deployment file");
  assertNoSymlinkChain(repoRoot, path.dirname(registryPath), "Registry directory");
  assertNoSymlinkChain(repoRoot, registryPath, "Solana deployment registry");

  fs.mkdirSync(deploymentsDir, { recursive: true });
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });

  const lockPath = path.join(deploymentsDir, SYNC_LOCK_FILE);

  const updatedAt =
    options.updatedAt instanceof Date
      ? options.updatedAt.toISOString()
      : typeof options.updatedAt === "string" && options.updatedAt.length > 0
        ? options.updatedAt
        : new Date().toISOString();

  const entry = buildSolanaDeploymentEntry({ receipt, updatedAt });
  const canonicalContent = stringifySortedJson(entry);

  const mergedRegistry = withSolanaSyncLock(lockPath, "Solana sync lock", () => {
    assertNoSymlinkChain(repoRoot, deploymentsDir, "Deployments directory");
    assertNoSymlinkChain(repoRoot, canonicalPath, "Canonical Solana deployment file");
    assertNoSymlinkChain(repoRoot, path.dirname(registryPath), "Registry directory");
    assertNoSymlinkChain(repoRoot, registryPath, "Solana deployment registry");

    // Read and merge inside the exclusive lock so concurrent cluster syncs
    // serialize cleanly and preserve each other's entries. Canonical manifests
    // are the write-ahead source of truth and heal a crash between the two
    // atomic renames.
    const existingRegistry = readExistingRegistry(registryPath, repoRoot);
    const reconciledRegistry = reconcileCanonicalManifests(
      repoRoot,
      deploymentsDir,
      existingRegistry,
      cluster,
    );
    const merged = mergeSolanaDeploymentRegistry(reconciledRegistry, cluster, entry);
    const registryContent = stringifySortedJson(merged);
    writeCanonicalAndRegistry({
      canonicalPath,
      canonicalContent,
      registryPath,
      registryContent,
      repoRoot,
    });
    return merged;
  });

  return {
    cluster,
    entry,
    canonicalPath,
    registryPath,
    registry: mergedRegistry,
  };
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                         */
/* -------------------------------------------------------------------------- */

function usage() {
  return [
    "Usage: node scripts/sync-solana-deployment.mjs [options]",
    "",
    "Options:",
    "  --receipt <receipt-<cluster>.json>  Path to a Solana deployment receipt",
    "  --cluster <localnet|devnet|mainnet-beta>",
    "                                      Resolve solana/target/deploy/receipt-<cluster>.json",
    "  --deployments-dir <dir>             Override deployments output directory",
    "  --registry <path>                   Override web/src/config/solana-deployments.json path",
    "  --repo-root <dir>                   Override repository root (defaults to this repo)",
    "  -h, --help                          Show this help",
  ].join("\n");
}

function parseCliArgs(argv) {
  const parsed = {};
  const valueFlags = {
    "--receipt": "receiptPath",
    "--cluster": "cluster",
    "--deployments-dir": "deploymentsDir",
    "--registry": "registryPath",
    "--repo-root": "repoRoot",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      continue;
    }
    const key = valueFlags[arg];
    if (!key) {
      throw new Error(`Unknown argument: ${arg}\n\n${usage()}`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for ${arg}`);
    }
    parsed[key] = value;
    i += 1;
  }

  if (!parsed.help && parsed.receiptPath === undefined && parsed.cluster === undefined) {
    throw new Error(`Provide either --receipt <path> or --cluster <cluster>\n\n${usage()}`);
  }
  return parsed;
}

function main() {
  const cliOptions = parseCliArgs(process.argv.slice(2));
  if (cliOptions.help) {
    console.log(usage());
    return;
  }
  const result = syncSolanaDeployment(cliOptions);
  const repoRoot = path.resolve(cliOptions.repoRoot ?? DEFAULT_REPO_ROOT);
  const relativeCanonical = path.relative(repoRoot, result.canonicalPath) || result.canonicalPath;
  const relativeRegistry = path.relative(repoRoot, result.registryPath) || result.registryPath;
  console.log(`Synced Solana cluster ${result.cluster}`);
  console.log(`  programId: ${result.entry.programId}`);
  console.log(`  deploymentSignature: ${result.entry.deploymentSignature}`);
  console.log(`  slot: ${result.entry.slot}`);
  console.log(`  dataLen: ${result.entry.dataLen}`);
  console.log(`  upgradeAuthority: ${result.entry.upgradeAuthority ?? "none (immutable)"}`);
  console.log(`  binarySha256: ${result.entry.binarySha256}`);
  console.log(`Wrote ${relativeCanonical}`);
  console.log(`Updated ${relativeRegistry}`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
const modulePath = fileURLToPath(import.meta.url);
if (
  invokedPath &&
  (invokedPath === modulePath ||
    (fs.existsSync(invokedPath) && fs.realpathSync(invokedPath) === fs.realpathSync(modulePath)))
) {
  try {
    main();
  } catch (error) {
    console.error(`sync-solana-deployment failed: ${error.message}`);
    process.exitCode = 1;
  }
}
