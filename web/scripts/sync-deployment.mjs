import fs from "node:fs";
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

const MOCK_TOKEN_CONTRACT = "LocalDevERC20";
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

function findMatchingReceipt(tx, index, receipts) {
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

  if (Number.isInteger(index) && index >= 0 && index < receipts.length && isPlainObject(receipts[index])) {
    return receipts[index];
  }

  return undefined;
}

function validateCreateTransaction(tx, index, receipts, label) {
  const receipt = findMatchingReceipt(tx, index, receipts);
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

  transactions.forEach((tx, index) => {
    if (!isCreateTransaction(tx)) return;
    if (tx.contractName === MOCK_TOKEN_CONTRACT) {
      tokenAddresses.push(validateCreateTransaction(tx, index, receipts, MOCK_TOKEN_CONTRACT));
    } else if (tx.contractName === MOCK_PRICE_FEED_CONTRACT) {
      feedAddresses.push(validateCreateTransaction(tx, index, receipts, MOCK_PRICE_FEED_CONTRACT));
    }
  });

  if (tokenAddresses.length > 0) {
    mockTokens.usdc = tokenAddresses[0];
  }
  if (tokenAddresses.length > 1) {
    mockTokens.weth = tokenAddresses[1];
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
    broadcast.transactions.forEach((tx, index) => {
      if (isCreateTransaction(tx) && tx.contractName === contractName) {
        matching.push({ tx, index });
      }
    });

    if (matching.length === 0) {
      throw new Error(`Broadcast is missing a CREATE/CREATE2 transaction for ${contractName}`);
    }

    let address = null;
    for (const { tx, index } of matching) {
      address = validateCreateTransaction(tx, index, broadcast.receipts, contractName);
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

/**
 * Build the canonical deployments/<chainId>.json entry.
 */
export function buildDeploymentEntry({ chainId, contracts, mockTokens, mockPriceFeed, updatedAt } = {}) {
  const normalizedChainId = normalizeChainId(chainId);
  if (!isPlainObject(contracts)) {
    throw new Error("Deployment entry requires a contracts object");
  }

  const normalizedContracts = {};
  for (const { contractName, key } of REQUIRED_CONTRACTS) {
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
  }
  if (mockPriceFeed !== undefined && mockPriceFeed !== null) {
    samples.ethUsdFeed = normalizeAddress(mockPriceFeed, "samples.ethUsdFeed");
  }
  if (Object.keys(samples).length > 0) {
    entry.samples = samples;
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

function assertNotSymlink(targetPath, label) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (error) {
    if (error && error.code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} must not be a symbolic link: ${targetPath}`);
  }
}

function readJsonFile(filePath, label) {
  assertNotSymlink(filePath, label);
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new Error(`${label} not found: ${filePath}`);
    }
    throw error;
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

function writeJsonAtomic(targetPath, content) {
  assertNotSymlink(targetPath, "Output file");
  const directory = path.dirname(targetPath);
  assertNotSymlink(directory, "Output directory");
  fs.mkdirSync(directory, { recursive: true });
  const tempPath = path.join(
    directory,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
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
    return path.isAbsolute(broadcastPath) ? broadcastPath : path.resolve(process.cwd(), broadcastPath);
  }

  if (chainId !== undefined && chainId !== null) {
    const normalizedChainId = normalizeChainId(chainId);
    const candidates = script !== undefined && script !== null ? [normalizeScriptName(script)] : DEFAULT_SCRIPTS;
    const attempted = [];
    for (const candidate of candidates) {
      const candidatePath = path.join(repoRoot, "broadcast", candidate, String(normalizedChainId), "run-latest.json");
      attempted.push(candidatePath);
      let stat;
      try {
        stat = fs.lstatSync(candidatePath);
      } catch (error) {
        if (error && error.code === "ENOENT") continue;
        throw error;
      }
      if (stat.isSymbolicLink()) {
        throw new Error(`Broadcast input must not be a symbolic link: ${candidatePath}`);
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
export function syncDeployment(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const broadcastPath = resolveBroadcastPath({
    repoRoot,
    broadcastPath: options.broadcastPath,
    chainId: options.chainId,
    script: options.script,
  });

  assertNotSymlink(broadcastPath, "Broadcast input");
  const broadcast = readJsonFile(broadcastPath, "Broadcast input");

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
  const chainId = parsed.chainId;

  const deploymentsDir = path.resolve(repoRoot, options.deploymentsDir ?? "deployments");
  const registryPath = path.resolve(repoRoot, options.registryPath ?? "web/src/config/deployments.json");
  const canonicalPath = path.join(deploymentsDir, `${chainId}.json`);

  assertNotSymlink(deploymentsDir, "Deployments directory");
  assertNotSymlink(path.dirname(registryPath), "Registry directory");
  assertNotSymlink(canonicalPath, "Canonical deployment file");
  assertNotSymlink(registryPath, "Deployment registry");

  let existingRegistry = {};
  let registryStat;
  try {
    registryStat = fs.lstatSync(registryPath);
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
  }
  if (registryStat) {
    if (registryStat.isSymbolicLink()) {
      throw new Error(`Deployment registry must not be a symbolic link: ${registryPath}`);
    }
    if (!registryStat.isFile()) {
      throw new Error(`Deployment registry is not a regular file: ${registryPath}`);
    }
    const parsedRegistry = readJsonFile(registryPath, "Deployment registry");
    if (!isPlainObject(parsedRegistry)) {
      throw new Error(`Deployment registry must contain a JSON object keyed by chainId: ${registryPath}`);
    }
    existingRegistry = parsedRegistry;
  }

  const updatedAt =
    options.updatedAt instanceof Date
      ? options.updatedAt.toISOString()
      : typeof options.updatedAt === "string" && options.updatedAt.length > 0
        ? options.updatedAt
        : new Date().toISOString();

  const entry = buildDeploymentEntry({
    chainId,
    contracts: parsed.contracts,
    mockTokens: parsed.mockTokens,
    mockPriceFeed: parsed.mockPriceFeed,
    updatedAt,
  });

  const mergedRegistry = mergeDeploymentRegistry(existingRegistry, chainId, entry);
  const canonicalContent = stringifySortedJson(entry);
  const registryContent = stringifySortedJson(mergedRegistry);

  assertNotSymlink(deploymentsDir, "Deployments directory");
  assertNotSymlink(path.dirname(registryPath), "Registry directory");
  fs.mkdirSync(deploymentsDir, { recursive: true });
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });
  writeJsonAtomic(canonicalPath, canonicalContent);
  writeJsonAtomic(registryPath, registryContent);

  return {
    chainId,
    entry,
    canonicalPath,
    registryPath,
    registry: mergedRegistry,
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

function main() {
  const cliOptions = parseCliArgs(process.argv.slice(2));
  if (cliOptions.help) {
    console.log(usage());
    return;
  }
  const result = syncDeployment(resolveCliBroadcastPath(cliOptions));
  const repoRoot = path.resolve(cliOptions.repoRoot ?? DEFAULT_REPO_ROOT);
  const relativeCanonical = path.relative(repoRoot, result.canonicalPath) || result.canonicalPath;
  const relativeRegistry = path.relative(repoRoot, result.registryPath) || result.registryPath;
  console.log(`Synced chain ${result.chainId}`);
  console.log(`  core: ${result.entry.contracts.core}`);
  console.log(`  pool: ${result.entry.contracts.pool}`);
  console.log(`  socialMultisigResolver: ${result.entry.contracts.socialMultisigResolver}`);
  console.log(`  chainlinkPriceResolver: ${result.entry.contracts.chainlinkPriceResolver}`);
  if (result.entry.samples) {
    console.log(`  samples: ${JSON.stringify(result.entry.samples)}`);
  }
  console.log(`Wrote ${relativeCanonical}`);
  console.log(`Updated ${relativeRegistry}`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath && (invokedPath === modulePath || (fs.existsSync(invokedPath) && fs.realpathSync(invokedPath) === fs.realpathSync(modulePath)))) {
  try {
    main();
  } catch (error) {
    console.error(`sync-deployment failed: ${error.message}`);
    process.exitCode = 1;
  }
}
