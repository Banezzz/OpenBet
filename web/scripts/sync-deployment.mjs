import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress } from "viem";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "../..");

const REQUIRED_CONTRACTS = [
  { contractName: "OpenBetCore", key: "core" },
  { contractName: "OpenBetPool", key: "pool" },
  { contractName: "SocialMultisigResolver", key: "socialMultisigResolver" },
  { contractName: "ChainlinkPriceResolver", key: "chainlinkPriceResolver" },
];

// Optional v1.1/v1.2 contracts: older broadcast fixtures without them remain valid.
const OPTIONAL_CONTRACTS = [
  { contractName: "OptimisticBondResolver", key: "optimisticBondResolver" },
  { contractName: "OpenBetOrder", key: "order" },
  { contractName: "OpenBetNativeRouter", key: "nativeRouter" },
];

const ENV_VAR_BY_CONTRACT_KEY = [
  ["core", "NEXT_PUBLIC_OPENBET_CORE_ADDRESS"],
  ["pool", "NEXT_PUBLIC_OPENBET_POOL_ADDRESS"],
  ["socialMultisigResolver", "NEXT_PUBLIC_OPENBET_MULTISIG_RESOLVER_ADDRESS"],
  ["chainlinkPriceResolver", "NEXT_PUBLIC_OPENBET_CHAINLINK_RESOLVER_ADDRESS"],
  ["optimisticBondResolver", "NEXT_PUBLIC_OPENBET_OPTIMISTIC_RESOLVER_ADDRESS"],
  ["order", "NEXT_PUBLIC_OPENBET_ORDER_ADDRESS"],
  ["nativeRouter", "NEXT_PUBLIC_OPENBET_NATIVE_ROUTER_ADDRESS"],
];

const MOCK_TOKEN_CONTRACT = "LocalDevERC20";
const MOCK_WETH9_CONTRACT = "LocalDevWETH9";
const MOCK_PRICE_FEED_CONTRACT = "LocalDevAggregatorV3";
const DEFAULT_SCRIPTS = ["DeployOpenBet.s.sol", "DeployLocalDev.s.sol"];

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS_PATTERN = /^0x0{40}$/i;
const SCRIPT_NAME_PATTERN = /^[A-Za-z0-9_-]+\.s\.sol$/;

function normalizeChainId(value, label = "chainId") {
  const stringValue = typeof value === "number" ? String(value) : String(value ?? "").trim();
  if (!/^\d+$/.test(stringValue)) {
    throw new Error(`${label} must be a positive integer, got: ${String(value)}`);
  }
  const numeric = Number(stringValue);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) {
    throw new Error(`${label} must be a positive safe integer, got: ${String(value)}`);
  }
  return numeric;
}

function normalizeAddress(value, label) {
  if (typeof value !== "string" || !ADDRESS_PATTERN.test(value)) {
    throw new Error(`${label} is not a valid 20-byte address: ${String(value)}`);
  }
  if (ZERO_ADDRESS_PATTERN.test(value)) {
    throw new Error(`${label} must not be the zero address`);
  }
  let normalized;
  try {
    normalized = getAddress(value);
  } catch (error) {
    throw new Error(`${label} failed EIP-55 checksum normalization (${value}): ${error.message}`);
  }

  const hexPart = value.slice(2);
  const isUniformCase = hexPart === hexPart.toLowerCase() || hexPart === hexPart.toUpperCase();
  if (!isUniformCase && value !== normalized) {
    throw new Error(`${label} has an invalid EIP-55 checksum: ${value}`);
  }
  return normalized;
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSuccessfulStatus(status) {
  return status === "0x1" || status === 1;
}

function isCreateTransaction(tx) {
  if (!isPlainObject(tx)) return false;
  const type = typeof tx.transactionType === "string" ? tx.transactionType.toUpperCase() : "";
  return type === "CREATE" || type === "CREATE2";
}

function findMatchingReceipt(tx, receipts, label) {
  const txHash =
    typeof tx.hash === "string" && tx.hash.length > 0
      ? tx.hash
      : typeof tx.transactionHash === "string" && tx.transactionHash.length > 0
        ? tx.transactionHash
        : null;

  if (txHash) {
    const normalizedHash = txHash.toLowerCase();
    return receipts.find(
      (receipt) =>
        isPlainObject(receipt) &&
        typeof receipt.transactionHash === "string" &&
        receipt.transactionHash.toLowerCase() === normalizedHash,
    );
  }

  if (typeof tx.contractAddress === "string" && tx.contractAddress.length > 0) {
    const normalizedAddress = tx.contractAddress.toLowerCase();
    return receipts.find(
      (receipt) =>
        isPlainObject(receipt) &&
        typeof receipt.contractAddress === "string" &&
        receipt.contractAddress.toLowerCase() === normalizedAddress,
    );
  }

  throw new Error(
    `CREATE transaction for ${label} is missing both transaction hash and contractAddress`,
  );
}

function validateCreateTransaction(tx, receipts, label) {
  const receipt = findMatchingReceipt(tx, receipts, label);
  if (!receipt) {
    throw new Error(`Missing matching receipt for ${label} CREATE transaction`);
  }
  if (!isSuccessfulStatus(receipt.status)) {
    throw new Error(
      `Refusing to sync unconfirmed ${label} deployment: receipt status is ${String(receipt.status)} (expected "0x1")`,
    );
  }
  if (typeof receipt.contractAddress !== "string" || !ADDRESS_PATTERN.test(receipt.contractAddress)) {
    throw new Error(`${label} receipt has a malformed contractAddress: ${String(receipt.contractAddress)}`);
  }

  const receiptAddress = normalizeAddress(receipt.contractAddress, `${label} receipt contractAddress`);

  if (tx.contractAddress !== undefined && tx.contractAddress !== null) {
    if (typeof tx.contractAddress !== "string" || !ADDRESS_PATTERN.test(tx.contractAddress)) {
      throw new Error(`${label} transaction has a malformed contractAddress: ${String(tx.contractAddress)}`);
    }
    const txAddress = normalizeAddress(tx.contractAddress, `${label} transaction contractAddress`);
    if (txAddress.toLowerCase() !== receiptAddress.toLowerCase()) {
      throw new Error(
        `Address mismatch for ${label}: transaction ${txAddress} does not match receipt ${receiptAddress}`,
      );
    }
  }

  return receiptAddress;
}

function extractMocks(transactions, receipts) {
  const mockTokens = {};
  const mockPriceFeed = null;
  const tokenAddresses = [];
  const feedAddresses = [];
  const weth9Addresses = [];

  transactions.forEach((tx) => {
    if (!isCreateTransaction(tx)) return;
    if (tx.contractName === MOCK_TOKEN_CONTRACT) {
      tokenAddresses.push(validateCreateTransaction(tx, receipts, MOCK_TOKEN_CONTRACT));
    } else if (tx.contractName === MOCK_WETH9_CONTRACT) {
      weth9Addresses.push(validateCreateTransaction(tx, receipts, MOCK_WETH9_CONTRACT));
    } else if (tx.contractName === MOCK_PRICE_FEED_CONTRACT) {
      feedAddresses.push(validateCreateTransaction(tx, receipts, MOCK_PRICE_FEED_CONTRACT));
    }
  });

  if (tokenAddresses.length > 0) {
    mockTokens.usdc = tokenAddresses[0];
  }
  if (tokenAddresses.length > 1) {
    mockTokens.weth = tokenAddresses[1];
  }
  if (tokenAddresses.length > 2) {
    mockTokens.usdt = tokenAddresses[2];
  }
  if (weth9Addresses.length > 0) {
    mockTokens.weth9 = weth9Addresses[0];
  }

  return {
    mockTokens,
    mockPriceFeed: feedAddresses.length > 0 ? feedAddresses[0] : mockPriceFeed,
  };
}

/**
 * Validate a Foundry broadcast JSON object and extract confirmed deployment addresses.
 * Pure function: does not touch the filesystem.
 */
export function parseBroadcastDeployment(broadcast, { chainId: expectedChainId } = {}) {
  if (!isPlainObject(broadcast)) {
    throw new Error("Broadcast JSON must be an object");
  }
  if (!Array.isArray(broadcast.transactions)) {
    throw new Error("Broadcast JSON is missing a transactions array");
  }
  if (!Array.isArray(broadcast.receipts) || broadcast.receipts.length === 0) {
    throw new Error(
      "Refusing to sync broadcast without receipts (simulated or unconfirmed runs cannot be synced)",
    );
  }

  const expected = expectedChainId === undefined || expectedChainId === null ? null : normalizeChainId(expectedChainId);
  const jsonChainRaw = broadcast.chain ?? broadcast.chainId;
  const jsonChain = jsonChainRaw === undefined || jsonChainRaw === null ? null : normalizeChainId(jsonChainRaw, "broadcast chain");
  if (expected !== null && jsonChain !== null && expected !== jsonChain) {
    throw new Error(`Chain ID mismatch: expected ${expected} but broadcast JSON says ${jsonChain}`);
  }
  const chainId = expected ?? jsonChain;

  const contracts = {};
  for (const { contractName, key } of REQUIRED_CONTRACTS) {
    const matching = [];
    for (const tx of broadcast.transactions) {
      if (isCreateTransaction(tx) && tx.contractName === contractName) {
        matching.push(tx);
      }
    }

    if (matching.length === 0) {
      throw new Error(`Broadcast is missing a CREATE/CREATE2 transaction for ${contractName}`);
    }

    let address = null;
    for (const tx of matching) {
      address = validateCreateTransaction(tx, broadcast.receipts, contractName);
    }
    contracts[key] = address;
  }

  for (const { contractName, key } of OPTIONAL_CONTRACTS) {
    const matching = [];
    for (const tx of broadcast.transactions) {
      if (isCreateTransaction(tx) && tx.contractName === contractName) {
        matching.push(tx);
      }
    }
    if (matching.length === 0) continue;

    let address = null;
    for (const tx of matching) {
      address = validateCreateTransaction(tx, broadcast.receipts, contractName);
    }
    contracts[key] = address;
  }

  const { mockTokens, mockPriceFeed } = extractMocks(broadcast.transactions, broadcast.receipts);

  return {
    chainId,
    contracts,
    mockTokens,
    mockPriceFeed,
  };
}

function normalizeOptionalStartBlock(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`Invalid startBlock: ${String(raw)}`);
    }
    return raw;
  }
  if (typeof raw === "bigint") {
    if (raw < 0n || raw > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Invalid startBlock: ${String(raw)}`);
    }
    return Number(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^(?:0x[0-9a-fA-F]+|\d+)$/.test(trimmed)) {
      throw new Error(`Invalid startBlock: ${raw}`);
    }
    const parsed = BigInt(trimmed);
    if (parsed < 0n || parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Invalid startBlock: ${raw}`);
    }
    return Number(parsed);
  }
  throw new Error(`Invalid startBlock: ${String(raw)}`);
}

/**
 * Build the canonical deployments/<chainId>.json entry.
 */
export function buildDeploymentEntry({
  chainId,
  contracts,
  mockTokens,
  mockPriceFeed,
  startBlock,
  updatedAt,
} = {}) {
  const normalizedChainId = normalizeChainId(chainId);
  const normalizedStartBlock = normalizeOptionalStartBlock(startBlock);
  if (!isPlainObject(contracts)) {
    throw new Error("Deployment entry requires a contracts object");
  }

  const normalizedContracts = {};
  for (const { contractName, key } of REQUIRED_CONTRACTS) {
    normalizedContracts[key] = normalizeAddress(contracts[key], `${contractName} (${key})`);
  }
  for (const { contractName, key } of OPTIONAL_CONTRACTS) {
    if (contracts[key] === undefined || contracts[key] === null) continue;
    normalizedContracts[key] = normalizeAddress(contracts[key], `${contractName} (${key})`);
  }

  const entry = {
    chainId: normalizedChainId,
    contracts: normalizedContracts,
  };

  const samples = {};
  if (isPlainObject(mockTokens)) {
    if (mockTokens.usdc !== undefined && mockTokens.usdc !== null) {
      samples.usdc = normalizeAddress(mockTokens.usdc, "samples.usdc");
    }
    if (mockTokens.weth !== undefined && mockTokens.weth !== null) {
      samples.weth = normalizeAddress(mockTokens.weth, "samples.weth");
    }
    if (mockTokens.usdt !== undefined && mockTokens.usdt !== null) {
      samples.usdt = normalizeAddress(mockTokens.usdt, "samples.usdt");
    }
    if (mockTokens.weth9 !== undefined && mockTokens.weth9 !== null) {
      samples.weth9 = normalizeAddress(mockTokens.weth9, "samples.weth9");
    }
  }
  if (mockPriceFeed !== undefined && mockPriceFeed !== null) {
    samples.ethUsdFeed = normalizeAddress(mockPriceFeed, "samples.ethUsdFeed");
  }
  if (Object.keys(samples).length > 0) {
    entry.samples = samples;
  }
  if (normalizedStartBlock !== null) {
    entry.startBlock = normalizedStartBlock;
  }

  entry.updatedAt = typeof updatedAt === "string" && updatedAt.length > 0 ? updatedAt : new Date().toISOString();
  return entry;
}

/**
 * Merge a single chain entry into an existing multi-chain registry without dropping other chains.
 */
export function mergeDeploymentRegistry(existingRegistry, chainId, entry) {
  if (existingRegistry !== undefined && existingRegistry !== null && !isPlainObject(existingRegistry)) {
    throw new Error("Existing deployments registry must be a JSON object keyed by chainId");
  }
  const normalizedChainId = normalizeChainId(chainId);
  if (!isPlainObject(entry)) {
    throw new Error("Deployment entry must be an object");
  }

  const merged = {};
  if (isPlainObject(existingRegistry)) {
    for (const [key, value] of Object.entries(existingRegistry)) {
      merged[key] = value;
    }
  }
  merged[String(normalizedChainId)] = entry;
  return merged;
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
 * Deterministic, key-sorted JSON serialization with a trailing newline.
 */
export function stringifySortedJson(value) {
  return `${JSON.stringify(sortJsonValue(value), null, 2)}\n`;
}

const SYNC_LOCK_FILE = ".sync-deployment.lock";
const SYNC_LOCK_TIMEOUT_MS = 5000;
const SYNC_LOCK_STALE_MS = 30_000;
const SYNC_LOCK_POLL_MS = 25;
const SYNC_RECLAIM_GUARD_STALE_MS = 5000;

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

/**
 * Renders a deterministic `.env.local`-style file for the synced deployment.
 */
export function buildDeploymentEnv(chainId, contracts) {
  const lines = [`NEXT_PUBLIC_OPENBET_CHAIN_ID=${normalizeChainId(chainId)}`];
  if (!isPlainObject(contracts)) return `${lines.join("\n")}\n`;
  for (const [key, envName] of ENV_VAR_BY_CONTRACT_KEY) {
    if (contracts[key] === undefined || contracts[key] === null) continue;
    lines.push(`${envName}=${getAddress(contracts[key])}`);
  }
  return `${lines.join("\n")}\n`;
}

function writeTextAtomic(targetPath, content, repoRoot) {
  assertNoSymlinkChain(repoRoot, targetPath, "Env output file");
  const tempPath = stageTempFile(targetPath, content, repoRoot);
  try {
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best-effort temp cleanup; preserve the original error.
    }
    throw error;
  }
}

export async function verifyDeploymentBytecode({
  rpcUrl,
  contracts,
  chainId = null,
  fetchImpl = globalThis.fetch,
  blockTag = "latest",
} = {}) {
  if (typeof rpcUrl !== "string" || rpcUrl.trim().length === 0) {
    throw new Error("verifyDeploymentBytecode requires a non-empty rpcUrl");
  }
  if (!isPlainObject(contracts) || Object.keys(contracts).length === 0) {
    throw new Error("verifyDeploymentBytecode requires at least one contract address");
  }
  const fetchFn = fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new Error("No fetch implementation available for bytecode verification");
  }
  const verified = {};
  let requestId = 0;
  for (const [key, rawAddress] of Object.entries(contracts)) {
    if (rawAddress === undefined || rawAddress === null) continue;
    const address = normalizeAddress(rawAddress, `${key} contract address`);
    requestId += 1;
    let response;
    try {
      response = await fetchFn(rpcUrl.trim(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          method: "eth_getCode",
          params: [address, blockTag],
        }),
      });
    } catch (error) {
      throw new Error(`eth_getCode transport error for ${key} (${address}): ${error.message}`);
    }
    if (!response.ok) {
      throw new Error(
        `eth_getCode HTTP ${response.status} for ${key} (${address})`,
      );
    }
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      throw new Error(`eth_getCode returned invalid JSON for ${key} (${address}): ${error.message}`);
    }
    if (payload?.error) {
      throw new Error(
        `eth_getCode failed for ${key} (${address}): ${payload.error.code ?? "unknown"} ${payload.error.message ?? ""}`.trim(),
      );
    }
    const code = payload?.result;
    if (
      typeof code !== "string" ||
      !code.startsWith("0x") ||
      code.length <= 2 ||
      code.length % 2 !== 0 ||
      !/^0x[0-9a-fA-F]+$/.test(code)
    ) {
      throw new Error(
        `Bytecode verification failed for ${key} (${address}): eth_getCode returned ${String(code)}`,
      );
    }
    verified[key] = {
      address,
      bytecodeBytes: (code.length - 2) / 2,
    };
  }
  return { chainId, rpcUrl: rpcUrl.trim(), blockTag, contracts: verified };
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

function sleepSync(ms) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, ms);
}

export function readLockMetadata(lockPath) {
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
      const recheckMetadata = readLockMetadata(lockPath);
      const otherAliveOwner =
        recheckMetadata !== null &&
        recheckMetadata.pid !== process.pid &&
        !isProcessMissing(recheckMetadata.pid);
      const sameToken =
        (recheckMetadata?.token ?? null) === (staleMetadata?.token ?? null);
      if (sameToken && !otherAliveOwner) {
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

export function acquireSyncLock(lockPath, label) {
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

    const metadata = readLockMetadata(lockPath);
    const metadataCreatedAt = metadata?.createdAt ?? stat.mtimeMs;
    const age = Date.now() - Math.min(metadataCreatedAt, stat.mtimeMs);
    const stale = age > SYNC_LOCK_STALE_MS;
    const otherAliveOwner =
      metadata !== null && metadata.pid !== process.pid && !isProcessMissing(metadata.pid);
    const deadOwner =
      metadata !== null && metadata.pid !== process.pid && isProcessMissing(metadata.pid);
    if (!otherAliveOwner && (stale || deadOwner)) {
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

export function withSyncLock(lockPath, label, fn) {
  const handle = acquireSyncLock(lockPath, label);
  try {
    return fn();
  } finally {
    try {
      const currentStat = lstatIfExists(lockPath);
      if (currentStat !== null) {
        const currentMeta = readLockMetadata(lockPath);
        const sameInode = handle.ino === null || currentStat.ino === handle.ino;
        const sameToken = currentMeta !== null && currentMeta.token === handle.token;
        if (sameInode && sameToken) {
          fs.rmSync(lockPath, { force: true });
        }
      }
    } catch {
      // Best-effort lock release; preserve the critical-section result or error.
    }
  }
}

function readExistingRegistry(registryPath, repoRoot) {
  assertNoSymlinkChain(repoRoot, path.dirname(registryPath), "Registry directory");
  assertNoSymlinkChain(repoRoot, registryPath, "Deployment registry");
  const stat = lstatIfExists(registryPath);
  if (!stat) return {};
  if (stat.isSymbolicLink()) {
    throw new Error(`Deployment registry must not traverse a symbolic link: ${registryPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Deployment registry is not a regular file: ${registryPath}`);
  }
  const parsedRegistry = readJsonFile(registryPath, "Deployment registry", repoRoot);
  if (!isPlainObject(parsedRegistry)) {
    throw new Error(`Deployment registry must contain a JSON object keyed by chainId: ${registryPath}`);
  }
  return parsedRegistry;
}

const CANONICAL_MANIFEST_PATTERN = /^[1-9]\d*\.json$/;

function reconcileCanonicalManifests(repoRoot, deploymentsDir, existingRegistry, skipChainId) {
  const reconciled = { ...existingRegistry };
  let entries;
  try {
    entries = fs.readdirSync(deploymentsDir);
  } catch (error) {
    if (error && error.code === "ENOENT") return reconciled;
    throw error;
  }

  for (const name of entries) {
    if (!CANONICAL_MANIFEST_PATTERN.test(name)) continue;
    const stem = name.slice(0, -5);
    const fileChainId = Number(stem);
    if (!Number.isSafeInteger(fileChainId) || fileChainId <= 0) continue;
    if (String(fileChainId) !== stem) continue;
    if (fileChainId === skipChainId) continue;

    const filePath = path.join(deploymentsDir, name);
    assertNoSymlinkChain(repoRoot, filePath, "Canonical deployment file");
    const stat = lstatIfExists(filePath);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new Error(`Canonical deployment file must not traverse a symbolic link: ${filePath}`);
    }
    if (!stat.isFile()) continue;

    const parsedFile = readJsonFile(filePath, "Canonical deployment file", repoRoot);
    if (!isPlainObject(parsedFile)) {
      throw new Error(`Canonical deployment file must contain a JSON object: ${filePath}`);
    }
    if (parsedFile.chainId !== fileChainId) continue;
    const samples = isPlainObject(parsedFile.samples) ? parsedFile.samples : null;
    const normalizedEntry = buildDeploymentEntry({
      chainId: fileChainId,
      contracts: parsedFile.contracts,
      mockTokens: samples
        ? {
            usdc: samples.usdc,
            weth: samples.weth,
            usdt: samples.usdt,
            weth9: samples.weth9,
          }
        : undefined,
      mockPriceFeed: samples?.ethUsdFeed,
      startBlock: parsedFile.startBlock,
      updatedAt: typeof parsedFile.updatedAt === "string" ? parsedFile.updatedAt : undefined,
    });
    reconciled[String(fileChainId)] = {
      ...parsedFile,
      ...normalizedEntry,
      ...(samples
        ? {
            samples: {
              ...samples,
              ...(normalizedEntry.samples ?? {}),
            },
          }
        : {}),
    };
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
  assertNoSymlinkChain(repoRoot, canonicalPath, "Canonical deployment file");
  assertNoSymlinkChain(repoRoot, path.dirname(canonicalPath), "Deployments directory");
  assertNoSymlinkChain(repoRoot, registryPath, "Deployment registry");
  assertNoSymlinkChain(repoRoot, path.dirname(registryPath), "Registry directory");

  let hadPreviousCanonical = false;
  let previousCanonicalBytes = null;
  const existingCanonicalStat = lstatIfExists(canonicalPath);
  if (existingCanonicalStat) {
    if (existingCanonicalStat.isSymbolicLink()) {
      throw new Error(`Canonical deployment file must not traverse a symbolic link: ${canonicalPath}`);
    }
    if (!existingCanonicalStat.isFile()) {
      throw new Error(`Canonical deployment file is not a regular file: ${canonicalPath}`);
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

function normalizeScriptName(script) {
  if (typeof script !== "string" || !SCRIPT_NAME_PATTERN.test(script)) {
    throw new Error(`Invalid script name: ${String(script)}`);
  }
  return script;
}

function chainIdFromBroadcastPath(filePath) {
  const parentName = path.basename(path.dirname(filePath));
  if (/^\d+$/.test(parentName)) {
    const numeric = Number(parentName);
    if (Number.isSafeInteger(numeric) && numeric > 0) return numeric;
  }
  return null;
}

function resolveBroadcastPath({ repoRoot, broadcastPath, chainId, script }) {
  if (broadcastPath !== undefined && broadcastPath !== null) {
    if (typeof broadcastPath !== "string" || broadcastPath.length === 0) {
      throw new Error("--broadcast requires a file path");
    }
    const resolved = path.isAbsolute(broadcastPath)
      ? path.resolve(broadcastPath)
      : path.resolve(process.cwd(), broadcastPath);
    assertNoSymlinkChain(repoRoot, resolved, "Broadcast input");
    return resolved;
  }

  if (chainId !== undefined && chainId !== null) {
    const normalizedChainId = normalizeChainId(chainId);
    const candidates = script !== undefined && script !== null ? [normalizeScriptName(script)] : DEFAULT_SCRIPTS;
    const attempted = [];
    for (const candidate of candidates) {
      const candidatePath = path.join(repoRoot, "broadcast", candidate, String(normalizedChainId), "run-latest.json");
      attempted.push(candidatePath);
      assertNoSymlinkChain(repoRoot, candidatePath, "Broadcast input");
      let stat;
      try {
        stat = fs.lstatSync(candidatePath);
      } catch (error) {
        if (error && error.code === "ENOENT") continue;
        throw error;
      }
      if (stat.isSymbolicLink()) {
        throw new Error(`Broadcast input must not traverse a symbolic link: ${candidatePath}`);
      }
      if (!stat.isFile()) continue;
      return candidatePath;
    }
    throw new Error(
      `Broadcast file not found for chain ${normalizedChainId}. Checked: ${attempted.join(", ")}`,
    );
  }

  throw new Error("Provide either a broadcastPath or a chainId to sync");
}

/**
 * Read a Foundry broadcast file, verify receipts, and atomically sync:
 *   - deployments/<chainId>.json
 *   - web/src/config/deployments.json (merged with other chains)
 */
export function prepareSyncDeployment(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const broadcastPath = resolveBroadcastPath({
    repoRoot,
    broadcastPath: options.broadcastPath,
    chainId: options.chainId,
    script: options.script,
  });

  assertNoSymlinkChain(repoRoot, broadcastPath, "Broadcast input");
  const broadcast = readJsonFile(broadcastPath, "Broadcast input", repoRoot);

  const explicitChainId =
    options.chainId === undefined || options.chainId === null ? null : normalizeChainId(options.chainId);
  const pathChainId = chainIdFromBroadcastPath(broadcastPath);
  const expectedChainId = explicitChainId ?? pathChainId ?? undefined;

  const parsed = parseBroadcastDeployment(broadcast, { chainId: expectedChainId });
  if (parsed.chainId === null || parsed.chainId === undefined) {
    throw new Error(
      "Unable to determine chainId from broadcast JSON or path; pass --chain <chainId> explicitly",
    );
  }
  return { repoRoot, broadcastPath, chainId: parsed.chainId, parsed };
}

export async function syncDeploymentWithVerification(options = {}) {
  const prepared = prepareSyncDeployment(options);
  if (options.rpcUrl || options.verifyRpcUrl) {
    await verifyDeploymentBytecode({
      rpcUrl: options.rpcUrl ?? options.verifyRpcUrl,
      contracts: prepared.parsed.contracts,
      chainId: prepared.chainId,
      fetchImpl: options.fetchImpl,
    });
  }
  return syncDeployment({ ...options, prepared });
}

export function syncDeployment(options = {}) {
  if (!options.prepared && (options.rpcUrl || options.verifyRpcUrl)) {
    return syncDeploymentWithVerification(options);
  }
  const prepared = options.prepared ?? prepareSyncDeployment(options);
  const { repoRoot, parsed } = prepared;
  const chainId = prepared.chainId;

  const deploymentsDir = path.resolve(repoRoot, options.deploymentsDir ?? "deployments");
  const registryPath = path.resolve(repoRoot, options.registryPath ?? "web/src/config/deployments.json");
  const canonicalPath = path.join(deploymentsDir, `${chainId}.json`);
  const rawEnvOut = options.envOutPath ?? options.envOut ?? options.envOutput;
  const envOutPath =
    typeof rawEnvOut === "string" && rawEnvOut.trim().length > 0
      ? path.isAbsolute(rawEnvOut)
        ? rawEnvOut
        : path.resolve(repoRoot, rawEnvOut)
      : null;

  // Validate every output path component before creating directories or writing anything.
  assertNoSymlinkChain(repoRoot, deploymentsDir, "Deployments directory");
  assertNoSymlinkChain(repoRoot, canonicalPath, "Canonical deployment file");
  assertNoSymlinkChain(repoRoot, path.dirname(registryPath), "Registry directory");
  assertNoSymlinkChain(repoRoot, registryPath, "Deployment registry");

  fs.mkdirSync(deploymentsDir, { recursive: true });
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });

  const lockPath = path.join(deploymentsDir, SYNC_LOCK_FILE);

  const updatedAt =
    options.updatedAt instanceof Date
      ? options.updatedAt.toISOString()
      : typeof options.updatedAt === "string" && options.updatedAt.length > 0
        ? options.updatedAt
        : new Date().toISOString();

  let finalEntry = buildDeploymentEntry({
    chainId,
    contracts: parsed.contracts,
    mockTokens: parsed.mockTokens,
    mockPriceFeed: parsed.mockPriceFeed,
    startBlock: options.startBlock,
    updatedAt,
  });

  const mergedRegistry = withSyncLock(lockPath, "Sync lock", () => {
    assertNoSymlinkChain(repoRoot, deploymentsDir, "Deployments directory");
    assertNoSymlinkChain(repoRoot, canonicalPath, "Canonical deployment file");
    assertNoSymlinkChain(repoRoot, path.dirname(registryPath), "Registry directory");
    assertNoSymlinkChain(repoRoot, registryPath, "Deployment registry");

    // Read and merge inside the exclusive lock so concurrent chain syncs serialize
    // cleanly and preserve each other's entries. Canonical manifests are the
    // write-ahead source of truth and heal a crash between the two atomic renames.
    const existingRegistry = readExistingRegistry(registryPath, repoRoot);
    const reconciledRegistry = reconcileCanonicalManifests(
      repoRoot,
      deploymentsDir,
      existingRegistry,
      chainId,
    );
    if (options.startBlock === undefined || options.startBlock === null) {
      let existingStartBlock = null;
      const existingCanonicalStat = lstatIfExists(canonicalPath);
      if (existingCanonicalStat && existingCanonicalStat.isFile()) {
        try {
          const prevCanonical = readJsonFile(canonicalPath, "Canonical deployment file", repoRoot);
          if (
            isPlainObject(prevCanonical) &&
            typeof prevCanonical.contracts?.pool === "string" &&
            prevCanonical.contracts.pool.toLowerCase() === finalEntry.contracts.pool.toLowerCase() &&
            prevCanonical.startBlock !== undefined &&
            prevCanonical.startBlock !== null
          ) {
            existingStartBlock = prevCanonical.startBlock;
          }
        } catch {
          existingStartBlock = null;
        }
      }
      if (existingStartBlock === null) {
        const prevReg = existingRegistry[String(chainId)];
        if (
          isPlainObject(prevReg) &&
          typeof prevReg.contracts?.pool === "string" &&
          prevReg.contracts.pool.toLowerCase() === finalEntry.contracts.pool.toLowerCase() &&
          prevReg.startBlock !== undefined &&
          prevReg.startBlock !== null
        ) {
          existingStartBlock = prevReg.startBlock;
        }
      }
      if (existingStartBlock !== null) {
        finalEntry = buildDeploymentEntry({
          chainId,
          contracts: parsed.contracts,
          mockTokens: parsed.mockTokens,
          mockPriceFeed: parsed.mockPriceFeed,
          startBlock: existingStartBlock,
          updatedAt,
        });
      }
    }
    const canonicalContent = stringifySortedJson(finalEntry);
    const merged = mergeDeploymentRegistry(reconciledRegistry, chainId, finalEntry);
    const registryContent = stringifySortedJson(merged);
    writeCanonicalAndRegistry({
      canonicalPath,
      canonicalContent,
      registryPath,
      registryContent,
      repoRoot,
    });
    if (envOutPath) {
      writeTextAtomic(envOutPath, buildDeploymentEnv(chainId, finalEntry.contracts), repoRoot);
    }
    return merged;
  });

  return {
    chainId,
    entry: finalEntry,
    canonicalPath,
    registryPath,
    registry: mergedRegistry,
    envOutPath,
  };
}

function usage() {
  return [
    "Usage: node scripts/sync-deployment.mjs [options]",
    "",
    "Options:",
    "  --broadcast <run-latest.json>  Path to a Foundry broadcast JSON file",
    "  --chain <chainId>              Resolve broadcast/<script>/<chainId>/run-latest.json",
    "  --script <DeployOpenBet.s.sol|DeployLocalDev.s.sol>",
    "                                 Script name used with --chain (default: auto-detect)",
    "  --deployments-dir <dir>        Override deployments output directory",
    "  --registry <path>              Override web/src/config/deployments.json path",
    "  --repo-root <dir>              Override repository root (defaults to this repo)",
    "  --start-block <blockNumber>    Optional deployment block height for Companion log indexing",
    "  --env-out <path>               Write NEXT_PUBLIC_OPENBET_* addresses to an env file",
    "  --rpc-url <url>                Verify deployed bytecode via eth_getCode before syncing",
    "  -h, --help                     Show this help",
  ].join("\n");
}

function parseCliArgs(argv) {
  const parsed = {};
  const valueFlags = {
    "--broadcast": "broadcastPath",
    "--chain": "chainId",
    "--script": "script",
    "--deployments-dir": "deploymentsDir",
    "--registry": "registryPath",
    "--repo-root": "repoRoot",
    "--start-block": "startBlock",
    "--env-out": "envOutPath",
    "--env-file": "envOutPath",
  "--rpc-url": "rpcUrl",
  "--rpc": "rpcUrl",
  "--verify-rpc": "rpcUrl",
  "--verify-rpc-url": "rpcUrl",
  "--verify-bytecode-rpc": "rpcUrl",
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

  if (!parsed.help && parsed.broadcastPath === undefined && parsed.chainId === undefined) {
    throw new Error(`Provide either --broadcast <path> or --chain <chainId>\n\n${usage()}`);
  }
  return parsed;
}

function resolveCliBroadcastPath(cliOptions) {
  if (cliOptions.broadcastPath === undefined) return cliOptions;
  if (path.isAbsolute(cliOptions.broadcastPath)) return cliOptions;

  const cwdCandidate = path.resolve(process.cwd(), cliOptions.broadcastPath);
  if (fs.existsSync(cwdCandidate)) {
    return { ...cliOptions, broadcastPath: cwdCandidate };
  }
  const repoRoot = path.resolve(cliOptions.repoRoot ?? DEFAULT_REPO_ROOT);
  const rootCandidate = path.resolve(repoRoot, cliOptions.broadcastPath);
  if (fs.existsSync(rootCandidate)) {
    return { ...cliOptions, broadcastPath: rootCandidate };
  }
  return { ...cliOptions, broadcastPath: cwdCandidate };
}

async function main() {
  const cliOptions = parseCliArgs(process.argv.slice(2));
  if (cliOptions.help) {
    console.log(usage());
    return;
  }
  const resolvedOptions = resolveCliBroadcastPath(cliOptions);
  const prepared = prepareSyncDeployment(resolvedOptions);
  if (resolvedOptions.rpcUrl) {
    await verifyDeploymentBytecode({
      rpcUrl: resolvedOptions.rpcUrl,
      contracts: prepared.parsed.contracts,
      chainId: prepared.chainId,
    });
  }
  const result = syncDeployment({ ...resolvedOptions, prepared });
  const repoRoot = path.resolve(cliOptions.repoRoot ?? DEFAULT_REPO_ROOT);
  const relativeCanonical = path.relative(repoRoot, result.canonicalPath) || result.canonicalPath;
  const relativeRegistry = path.relative(repoRoot, result.registryPath) || result.registryPath;
  console.log(`Synced chain ${result.chainId}`);
  console.log(`  core: ${result.entry.contracts.core}`);
  console.log(`  pool: ${result.entry.contracts.pool}`);
  console.log(`  socialMultisigResolver: ${result.entry.contracts.socialMultisigResolver}`);
  console.log(`  chainlinkPriceResolver: ${result.entry.contracts.chainlinkPriceResolver}`);
  if (result.entry.contracts.optimisticBondResolver) {
    console.log(`  optimisticBondResolver: ${result.entry.contracts.optimisticBondResolver}`);
  }
  if (result.entry.contracts.order) {
    console.log(`  order: ${result.entry.contracts.order}`);
  }
  if (result.entry.contracts.nativeRouter) {
    console.log(`  nativeRouter: ${result.entry.contracts.nativeRouter}`);
  }
  if (result.entry.samples) {
    console.log(`  samples: ${JSON.stringify(result.entry.samples)}`);
  }
  console.log(`Wrote ${relativeCanonical}`);
  console.log(`Updated ${relativeRegistry}`);
  if (result.envOutPath) {
    console.log(`Wrote env ${result.envOutPath}`);
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath && (invokedPath === modulePath || (fs.existsSync(invokedPath) && fs.realpathSync(invokedPath) === fs.realpathSync(modulePath)))) {
  main().catch((error) => {
    console.error(`sync-deployment failed: ${error.message}`);
    process.exitCode = 1;
  });
}
