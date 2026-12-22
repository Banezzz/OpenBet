/**
 * Permissionless dual-stack OpenBet keeper CLI/library.
 *
 * Evaluates EVM and Solana markets, simulates EVM calls before broadcasting,
 * and never emits a Chainlink/Pyth no-touch settlement unless a complete scan
 * (or explicit historical coverage proof) confirms no touch occurred.
 *
 * Programmatic usage:
 *   `const result = await runKeeperCycle({ dryRun: true, evm: [...], solana: [...] });`
 *
 * CLI usage:
 *   `node web/scripts/keeper.mjs --once --dry-run --lock-file /tmp/openbet-keeper.lock`
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ed25519 } from "@noble/curves/ed25519";
import { encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { findExpiryProof, findTouchProof, encodeChainlinkProof } from "./lib/chainlink.mjs";
import {
  OPENBET_CORE_ABI,
  OPENBET_POOL_ABI,
  OPTIMISTIC_BOND_RESOLVER_ABI,
} from "./lib/evm-abis.mjs";
import {
  RESOLVER_KIND,
  decodeResolverConfig,
} from "./lib/evm-resolvers.mjs";
import { EvmJsonRpcClient, redactRpcUrl } from "./lib/rpc.mjs";
import {
  BET_DISCRIMINATOR,
  OPTIMISTIC_STATE_DISCRIMINATOR,
  POOL_DISCRIMINATOR,
  PRICE_UPDATE_V2_DISCRIMINATOR,
  PYTH_RECEIVER_PROGRAM_ID,
  SolanaRpcClient,
  bytesToBase64,
  bytesToHex,
  bytesToPubkey,
  compileLegacyTransactionMessage,
  decodeBetAccount,
  decodeOptimisticStateAccount,
  decodePoolAccount,
  decodePriceUpdateV2,
  decodeBase58,
  isValidExpiryCrossingAnchor,
  isTouchConditionMet,
  resolveExpiryOutcome,
  serializeLegacyTransactionPacket,
  buildResolveBetInstruction,
  buildResolvePoolInstruction,
  buildTriggerTimeoutVoidBetInstruction,
  buildTriggerTimeoutVoidPoolInstruction,
  buildVoidUnmatchedPoolInstruction,
  parseSolanaPubkey,
} from "./lib/solana-wire.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "../..");
const ZERO_EVM_ADDRESS = "0x0000000000000000000000000000000000000000";
const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
const DEFAULT_LOCK_STALE_MS = 10 * 60 * 1000;

export class KeeperLockError extends Error {
  constructor(message) {
    super(message);
    this.name = "KeeperLockError";
    this.code = "KEEPER_LOCK_HELD";
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* -------------------------------------------------------------------------- */
/* Lockfile                                                                   */
/* -------------------------------------------------------------------------- */

export function readKeeperLockMetadata(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (!isPlainObject(parsed)) return null;
    if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
    return {
      pid: parsed.pid,
      ...(typeof parsed.host === "string" && parsed.host.length > 0 ? { host: parsed.host } : {}),
      token: typeof parsed.token === "string" && parsed.token.length > 0 ? parsed.token : null,
      createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : null,
    };
  } catch {
    return null;
  }
}

function isPidMissing(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return Boolean(error && error.code === "ESRCH");
  }
}

const KEEPER_RECLAIM_GUARD_STALE_MS = 5000;

function reclaimStaleKeeperLock(lockPath, staleStat, staleMetadata) {
  const reclaimGuard = `${lockPath}.reclaim`;
  let guardFd;
  try {
    guardFd = fs.openSync(reclaimGuard, "wx", 0o600);
  } catch (error) {
    if (error && error.code === "EEXIST") {
      try {
        const guardStat = fs.lstatSync(reclaimGuard);
        if (Date.now() - guardStat.mtimeMs >= KEEPER_RECLAIM_GUARD_STALE_MS) {
          fs.rmSync(reclaimGuard, { force: true });
        }
      } catch {
        // Another contender may have already removed the stale guard.
      }
      return false;
    }
    return false;
  }

  try {
    let recheckStat = null;
    try {
      recheckStat = fs.lstatSync(lockPath);
    } catch (statError) {
      if (statError && statError.code === "ENOENT") return true;
      return false;
    }
    if (recheckStat && staleStat && recheckStat.ino === staleStat.ino) {
      const recheckMeta = readKeeperLockMetadata(lockPath);
      const sameToken = (recheckMeta?.token ?? null) === (staleMetadata?.token ?? null);
      const sameHost = !recheckMeta?.host || recheckMeta.host === os.hostname();
      const ownerAliveLocally =
        recheckMeta !== null &&
        sameHost &&
        (recheckMeta.pid === process.pid || !isPidMissing(recheckMeta.pid));
      if (sameToken && !ownerAliveLocally) {
        try {
          fs.rmSync(lockPath, { force: true });
          return true;
        } catch (removeError) {
          return Boolean(removeError && removeError.code === "ENOENT");
        }
      }
      return false;
    }
    return false;
  } finally {
    try {
      fs.closeSync(guardFd);
    } catch {
      // Ignore close error during guard cleanup.
    }
    try {
      fs.rmSync(reclaimGuard, { force: true });
    } catch {
      // Best-effort guard cleanup.
    }
  }
}

export function acquireKeeperLock(lockPath, options = {}) {
  const resolved = path.resolve(lockPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = crypto.randomUUID();
    const content = `${JSON.stringify({ pid: process.pid, host: os.hostname(), token, createdAt: Date.now() })}\n`;
    const tempPath = `${resolved}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    let acquired = false;
    try {
      fs.writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
      try {
        fs.linkSync(tempPath, resolved);
        acquired = true;
      } catch (error) {
        if (!error || error.code !== "EEXIST") {
          if (error && ["EXDEV", "EPERM", "ENOSYS"].includes(error.code)) {
            try {
              const fd = fs.openSync(resolved, "wx", 0o600);
              try {
                fs.writeSync(fd, content);
                fs.closeSync(fd);
              } catch (writeError) {
                try {
                  fs.closeSync(fd);
                } catch {
                  // Ignore.
                }
                try {
                  fs.rmSync(resolved, { force: true });
                } catch {
                  // Ignore.
                }
                throw writeError;
              }
              acquired = true;
            } catch (fallbackError) {
              if (!fallbackError || fallbackError.code !== "EEXIST") throw fallbackError;
            }
          } else {
            throw error;
          }
        }
      }
    } finally {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // Ignore temp cleanup failure.
      }
    }

    if (acquired) {
      let ino = null;
      try {
        ino = fs.lstatSync(resolved).ino;
      } catch {
        ino = null;
      }
      return {
        path: resolved,
        token,
        ino,
        release() {
          try {
            const stat = fs.lstatSync(resolved);
            const metadata = readKeeperLockMetadata(resolved);
            const sameToken = metadata !== null && metadata.token === token;
            const sameInode = ino === null || stat.ino === ino;
            if (sameToken && sameInode) {
              fs.rmSync(resolved, { force: true });
            }
          } catch {
            // Best-effort compare-and-delete; never remove a successor lock.
          }
        },
      };
    }

    const metadata = readKeeperLockMetadata(resolved);
    let stat = null;
    try {
      stat = fs.lstatSync(resolved);
    } catch {
      stat = null;
    }
    const ageMs =
      stat !== null
        ? Date.now() - Math.min(metadata?.createdAt ?? stat.mtimeMs, stat.mtimeMs)
        : Number.POSITIVE_INFINITY;
    const stale = stat !== null && stat.isFile() && ageMs > staleMs;
    const sameHost = !metadata?.host || metadata.host === os.hostname();
    const ownerAliveLocally =
      metadata !== null &&
      sameHost &&
      (metadata.pid === process.pid || !isPidMissing(metadata.pid));
    const deadOwner =
      metadata !== null &&
      sameHost &&
      metadata.pid !== process.pid &&
      isPidMissing(metadata.pid);
    // Only reclaim a lock when no live local owner holds it and either it has
    // exceeded staleMs or its dead owner process exited >5s ago.
    if (attempt === 0 && !ownerAliveLocally && (stale || (deadOwner && ageMs > 5000))) {
      if (reclaimStaleKeeperLock(resolved, stat, metadata)) {
        continue;
      }
    }
    throw new KeeperLockError(`Keeper lock is already held: ${resolved}`);
  }
  throw new KeeperLockError(`Unable to acquire keeper lock: ${resolved}`);
}

export async function withKeeperLock(lockPath, options, fn) {
  const handle = acquireKeeperLock(lockPath, options);
  try {
    return await fn(handle);
  } finally {
    handle.release();
  }
}

/* -------------------------------------------------------------------------- */
/* Redaction / formatting                                                     */
/* -------------------------------------------------------------------------- */

function safeErrorMessage(error) {
  let message = String(error?.message ?? error ?? "unknown error");
  message = message.replace(/https?:\/\/[^\s'"]+/g, (match) => redactRpcUrl(match));
  if (message.length > 300) message = `${message.slice(0, 300)}...`;
  return message;
}

function isRevertLike(error) {
  if (!error) return false;
  const rpcError = error.rpcError ?? null;
  const code = rpcError?.code ?? error.code;
  const message = `${String(error.message ?? "")} ${String(rpcError?.message ?? "")}`.toLowerCase();
  if (/fetch failed|http \d|transport error|timeout|aborted|socket|econn/.test(message)) return false;
  if (code === 3) return true;
  return /revert|invalid opcode|execution failed|out of gas|invalid signature|sequencer|not reached|active|stale|expired|insufficient|not finalized|already|unauthorized|outcome/i.test(
    message,
  );
}

/* -------------------------------------------------------------------------- */
/* Configuration normalization                                                */
/* -------------------------------------------------------------------------- */

function normalizeChainMap(input) {
  const result = {};
  if (!input) return result;
  if (Array.isArray(input)) {
    for (const entry of input) {
      if (!isPlainObject(entry)) continue;
      const key = entry.chainId ?? entry.cluster ?? entry.id ?? entry.key;
      if (key !== undefined) result[String(key)] = entry;
    }
    return result;
  }
  if (isPlainObject(input)) {
    if (input.chainId !== undefined || input.cluster !== undefined) {
      const key = input.chainId ?? input.cluster;
      result[String(key)] = input;
      return result;
    }
    for (const [key, value] of Object.entries(input)) {
      if (value === undefined || value === null) continue;
      result[String(key)] = value;
    }
  }
  return result;
}

function normalizeStringMap(input) {
  const result = {};
  if (!input) return result;
  if (Array.isArray(input)) {
    for (const entry of input) {
      if (!isPlainObject(entry)) continue;
      const key = entry.chainId ?? entry.cluster ?? entry.key;
      const value = entry.rpcUrl ?? entry.url ?? entry.programId ?? entry.value;
      if (key !== undefined && value !== undefined) result[String(key)] = value;
    }
    return result;
  }
  if (isPlainObject(input)) {
    for (const [key, value] of Object.entries(input)) {
      if (typeof value === "string") result[String(key)] = value;
      else if (isPlainObject(value) && typeof (value.rpcUrl ?? value.url ?? value.programId) === "string") {
        result[String(key)] = value.rpcUrl ?? value.url ?? value.programId;
      }
    }
  }
  return result;
}

function normalizeContracts(entry, fallback = {}) {
  const source = isPlainObject(entry?.contracts) ? entry.contracts : entry ?? {};
  const merged = { ...fallback, ...source };
  const contracts = {};
  for (const key of [
    "core",
    "pool",
    "socialMultisigResolver",
    "chainlinkPriceResolver",
    "optimisticBondResolver",
  ]) {
    const raw = merged[key];
    if (typeof raw === "string" && /^0x[0-9a-fA-F]{40}$/.test(raw) && raw.toLowerCase() !== ZERO_EVM_ADDRESS) {
      contracts[key] = raw.toLowerCase();
    }
  }
  return contracts;
}

function loadDeploymentFile(filePath, repoRoot) {
  let resolved;
  if (path.isAbsolute(filePath)) {
    resolved = filePath;
  } else {
    const cwdCandidate = path.resolve(process.cwd(), filePath);
    const rootCandidate = path.resolve(repoRoot, filePath);
    resolved = fs.existsSync(cwdCandidate) ? cwdCandidate : rootCandidate;
  }
  const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
  const deployments = {};
  const ingest = (chainId, entry) => {
    const id = Number(chainId);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    const contracts = normalizeContracts(entry);
    if (Object.keys(contracts).length > 0) deployments[String(id)] = { contracts };
  };
  if (isPlainObject(parsed) && parsed.chainId !== undefined && parsed.contracts) {
    ingest(parsed.chainId, parsed);
  } else if (isPlainObject(parsed)) {
    for (const [key, value] of Object.entries(parsed)) {
      if (/^\d+$/.test(key)) ingest(key, value);
      else if (isPlainObject(value) && value.chainId !== undefined) ingest(value.chainId, value);
    }
  }
  return deployments;
}

function importDeploymentsFromConfig(config, repoRoot) {
  let deployments = {};
  const inputs = [config.evmDeployment, config.evmDeployments, config.deployments];
  for (const input of inputs) {
    if (!input) continue;
    if (typeof input === "string") {
      const loaded = loadDeploymentFile(input, repoRoot);
      for (const [key, value] of Object.entries(loaded)) {
        deployments[key] = { contracts: { ...(deployments[key]?.contracts ?? {}), ...value.contracts } };
      }
    } else if (Array.isArray(input)) {
      for (const item of input) {
        if (typeof item === "string") {
          const loaded = loadDeploymentFile(item, repoRoot);
          for (const [key, value] of Object.entries(loaded)) {
            deployments[key] = { contracts: { ...(deployments[key]?.contracts ?? {}), ...value.contracts } };
          }
        } else if (isPlainObject(item)) {
          for (const [key, value] of Object.entries(normalizeChainMap(item))) {
            const contracts = normalizeContracts(value);
            deployments[key] = { contracts: { ...(deployments[key]?.contracts ?? {}), ...contracts } };
          }
        }
      }
    } else if (isPlainObject(input)) {
      if (input.chainId !== undefined && input.contracts) {
        const contracts = normalizeContracts(input);
        deployments[String(input.chainId)] = { contracts };
      } else {
        for (const [key, value] of Object.entries(input)) {
          if (!/^\d+$/.test(key)) continue;
          const contracts = normalizeContracts(value);
          deployments[key] = { contracts: { ...(deployments[key]?.contracts ?? {}), ...contracts } };
        }
      }
    }
  }
  return deployments;
}

function normalizeKeeperEvmChains(config) {
  const repoRoot = path.resolve(config.repoRoot ?? DEFAULT_REPO_ROOT);
  const deployments = importDeploymentsFromConfig(config, repoRoot);
  const rpcMap = normalizeStringMap(config.evmRpc ?? config.evmRpcs ?? config.evmRpcUrls);
  const chainEntries = normalizeChainMap(config.evm ?? config.evmChains ?? config.chains);
  if (config.chainId !== undefined && (config.rpcUrl || config.contracts)) {
    chainEntries[String(config.chainId)] = {
      ...(chainEntries[String(config.chainId)] ?? {}),
      ...config,
      chainId: config.chainId,
    };
  }

  const mergedKeys = new Set([...Object.keys(chainEntries), ...Object.keys(rpcMap), ...Object.keys(deployments)]);
  const chains = [];
  for (const key of mergedKeys) {
    const chainId = Number(key);
    if (!Number.isSafeInteger(chainId) || chainId <= 0) continue;
    const entry = isPlainObject(chainEntries[key]) ? chainEntries[key] : {};
    const rpcUrl = entry.rpcUrl ?? entry.rpc ?? entry.url ?? rpcMap[key];
    if (!rpcUrl) continue;
    const fallbackContracts = deployments[key]?.contracts ?? {};
    const contracts = normalizeContracts(entry, fallbackContracts);
    if (!contracts.core || !contracts.pool) continue;
    const maxRoundScan =
      entry.maxRoundScan ??
      entry.maxTouchScanRounds ??
      config.maxRoundScan ??
      config.maxTouchScanRounds ??
      64;
    const maxPhaseProbe = entry.maxPhaseProbe ?? config.maxPhaseProbe ?? 64;
    chains.push({
      chainId,
      rpcUrl,
      contracts,
      privateKey: entry.privateKey ?? config.privateKey ?? null,
      dryRun: entry.dryRun ?? config.dryRun,
      maxRoundScan,
      maxPhaseProbe,
      nowSec: entry.nowSec ?? entry.now,
    });
  }
  chains.sort((a, b) => a.chainId - b.chainId);
  return chains;
}

function normalizeKeeperSolanaClusters(config) {
  const entries = normalizeChainMap(config.solana ?? config.solanaClusters);
  if (config.cluster !== undefined) {
    entries[String(config.cluster)] = {
      ...(entries[String(config.cluster)] ?? {}),
      ...config,
      cluster: config.cluster,
    };
  }
  const rpcMap = normalizeStringMap(config.solanaRpc ?? config.solanaRpcs ?? config.solanaRpcUrls);
  const programMap = normalizeStringMap(
    config.solanaProgram ?? config.solanaPrograms ?? config.solanaProgramIds,
  );
  const keys = new Set([...Object.keys(entries), ...Object.keys(rpcMap), ...Object.keys(programMap)]);
  const clusters = [];
  for (const cluster of keys) {
    const entry = isPlainObject(entries[cluster]) ? entries[cluster] : {};
    const rpcUrl = entry.rpcUrl ?? entry.rpc ?? entry.url ?? rpcMap[cluster];
    const programRaw = entry.programId ?? entry.program ?? programMap[cluster];
    if (!rpcUrl || !programRaw) continue;
    const programId = parseSolanaPubkey(programRaw);
    if (!programId) continue;
    clusters.push({
      cluster,
      rpcUrl,
      programId,
      secretKey: entry.secretKey ?? entry.keypair ?? config.solanaSecretKey ?? null,
      dryRun: entry.dryRun ?? config.dryRun,
      hermesUrl:
        entry.hermesUrl ??
        entry.pythHermesUrl ??
        config.hermesUrl ??
        config.pythHermesUrl ??
        process.env.PYTH_HERMES_URL ??
        null,
      nowSec: entry.nowSec ?? entry.now,
    });
  }
  clusters.sort((a, b) => a.cluster.localeCompare(b.cluster));
  return clusters;
}

function resolveNowSec(overrideValue, fallbackNowSec) {
  const value =
    overrideValue !== undefined
      ? overrideValue
      : typeof fallbackNowSec === "function"
        ? fallbackNowSec()
        : fallbackNowSec;
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.floor(value > 1e11 ? value / 1000 : value);
  }
  if (typeof value === "bigint") return Number(value);
  return Math.floor(Date.now() / 1000);
}

/* -------------------------------------------------------------------------- */
/* EVM keeper                                                                 */
/* -------------------------------------------------------------------------- */

function parseProposalStatus(proposal) {
  return Number(proposal?.status ?? 0);
}

function buildEvmSimulation(contracts, kind, action, marketId, proofHex) {
  if (kind === "core") {
    if (action === "triggerTimeoutVoid") {
      return {
        to: contracts.core,
        data: encodeFunctionData({
          abi: OPENBET_CORE_ABI,
          functionName: "triggerTimeoutVoid",
          args: [BigInt(marketId)],
        }),
      };
    }
    if (action === "resolve") {
      return {
        to: contracts.core,
        data: encodeFunctionData({
          abi: OPENBET_CORE_ABI,
          functionName: "resolve",
          args: [BigInt(marketId), proofHex],
        }),
      };
    }
  }
  if (kind === "pool") {
    if (action === "voidUnmatchedPool") {
      return {
        to: contracts.pool,
        data: encodeFunctionData({
          abi: OPENBET_POOL_ABI,
          functionName: "voidUnmatchedPool",
          args: [BigInt(marketId)],
        }),
      };
    }
    if (action === "triggerTimeoutVoid") {
      return {
        to: contracts.pool,
        data: encodeFunctionData({
          abi: OPENBET_POOL_ABI,
          functionName: "triggerTimeoutVoid",
          args: [BigInt(marketId)],
        }),
      };
    }
    if (action === "resolve") {
      return {
        to: contracts.pool,
        data: encodeFunctionData({
          abi: OPENBET_POOL_ABI,
          functionName: "resolve",
          args: [BigInt(marketId), proofHex],
        }),
      };
    }
  }
  throw new Error(`Unsupported EVM keeper action ${action} for ${kind}`);
}

async function broadcastEvmTransaction(client, chainId, privateKey, transaction) {
  const account = privateKeyToAccount(privateKey);
  const nonce = await client.getTransactionCount(account.address, "pending");
  const gas = await client.estimateGas({ from: account.address, to: transaction.to, data: transaction.data });
  const gasPrice = await client.gasPrice();
  const signed = await account.signTransaction({
    to: transaction.to,
    data: transaction.data,
    nonce,
    gas,
    gasPrice,
    chainId: Number(chainId),
    type: "legacy",
  });
  return client.sendRawTransaction(signed);
}

async function resolveEvmChainNow(client, chainCfg, config) {
  if (chainCfg.nowSec !== undefined) return resolveNowSec(chainCfg.nowSec);
  if (config.nowSec !== undefined || config.now !== undefined) {
    return resolveNowSec(undefined, config.nowSec ?? config.now);
  }
  try {
    const block = await client.getBlockByNumber("latest", false);
    if (block && block.timestamp !== undefined && block.timestamp !== null) {
      return Number(BigInt(block.timestamp));
    }
  } catch {
    // Fall back to wall clock when the RPC does not expose blocks.
  }
  return Math.floor(Date.now() / 1000);
}

function serializeProof(proof) {
  return {
    isTouchClaim: Boolean(proof.isTouchClaim),
    roundId: BigInt(proof.roundId).toString(),
    nextRoundId: BigInt(proof.nextRoundId).toString(),
  };
}

async function finalizeEvmDecision({
  client,
  chainCfg,
  config,
  decision,
  simulation,
  dryRun,
}) {
  if (!simulation) return decision;
  try {
    await client.ethCall(simulation);
  } catch (error) {
    if (isRevertLike(error)) {
      return {
        ...decision,
        status: "not_ready",
        reason: "simulation_reverted",
        simulationError: safeErrorMessage(error),
      };
    }
    return {
      ...decision,
      status: "rpc_error",
      reason: "simulation_rpc_error",
      error: safeErrorMessage(error),
    };
  }

  const readyDecision = { ...decision, status: "ready", simulated: true, executed: false };
  const privateKey = chainCfg.privateKey ?? config.privateKey ?? null;
  if (dryRun || !privateKey) {
    return { ...readyDecision, reason: readyDecision.reason ?? "dry_run" };
  }
  try {
    const txHash = await broadcastEvmTransaction(client, chainCfg.chainId, privateKey, simulation);
    return { ...readyDecision, executed: true, txHash };
  } catch (error) {
    return {
      ...readyDecision,
      status: "rpc_error",
      reason: "broadcast_failed",
      error: safeErrorMessage(error),
    };
  }
}

async function evaluateEvmMarketResolver({
  client,
  chainCfg,
  config,
  kind,
  marketId,
  contracts,
  market,
  nowSec,
}) {
  const observationStart =
    kind === "core" ? BigInt(market.lockedAt) : BigInt(market.bettingCloseTime);
  const expiry = BigInt(market.expiry);
  const resolveDeadline = BigInt(market.resolveDeadline);
  const resolver = String(market.resolver).toLowerCase();
  const decoded = decodeResolverConfig({
    resolverAddress: resolver,
    resolverData: market.resolverData,
    deployments: { contracts },
  });

  if (decoded.kind === RESOLVER_KIND.CHAINLINK) {
    const cfg = decoded.config;
    const maxRounds = chainCfg.maxRoundScan;
    const maxPhaseProbe = chainCfg.maxPhaseProbe;
    const isExpiryMode = cfg.mode === 0 || cfg.mode === 1;
    const proofResult = isExpiryMode
      ? await findExpiryProof(client, cfg.priceFeed, {
          expiry,
          maxStaleness: cfg.maxStaleness,
          now: nowSec,
          maxRounds,
          maxPhaseProbe,
        })
      : await findTouchProof(client, cfg.priceFeed, {
          mode: cfg.mode,
          targetPrice: cfg.targetPrice,
          observationStart,
          expiry,
          touchChallengeWindow: cfg.touchChallengeWindow,
          now: nowSec,
          maxRounds,
          maxPhaseProbe,
        });

    if (proofResult.status === "ready") {
      const proofHex = encodeChainlinkProof(proofResult.proof);
      return {
        kind: "candidate",
        action: "resolve",
        decisionBase: {
          family: "evm",
          chainId: chainCfg.chainId,
          kind,
          marketId: String(marketId),
          contract: kind === "core" ? contracts.core : contracts.pool,
          resolver: "chainlink",
          action: "resolve",
          proof: serializeProof(proofResult.proof),
          proofHex,
        },
        proofHex,
      };
    }
    if (proofResult.status === "rpc_error") {
      return {
        kind: "decision",
        decision: {
          family: "evm",
          chainId: chainCfg.chainId,
          kind,
          marketId: String(marketId),
          contract: kind === "core" ? contracts.core : contracts.pool,
          resolver: "chainlink",
          action: "resolve",
          status: "rpc_error",
          reason: proofResult.reason ?? "rpc_error",
        },
      };
    }
    if (proofResult.status === "touch_scan_truncated") {
      return {
        kind: "decision",
        decision: {
          family: "evm",
          chainId: chainCfg.chainId,
          kind,
          marketId: String(marketId),
          contract: kind === "core" ? contracts.core : contracts.pool,
          resolver: "chainlink",
          action: "resolve",
          status: "touch_scan_truncated",
          reason: proofResult.reason ?? "round_scan_truncated",
          scanned: proofResult.scanned,
        },
      };
    }
    return {
      kind: "decision",
      decision: {
        family: "evm",
        chainId: chainCfg.chainId,
        kind,
        marketId: String(marketId),
        contract: kind === "core" ? contracts.core : contracts.pool,
        resolver: "chainlink",
        action: "resolve",
        status: "not_ready",
        reason: proofResult.reason ?? "not_ready",
      },
    };
  }

  if (decoded.kind === RESOLVER_KIND.OPTIMISTIC) {
    const optimisticAddress = resolver;
    let proposal;
    try {
      proposal = await client.readContract({
        address: optimisticAddress,
        abi: OPTIMISTIC_BOND_RESOLVER_ABI,
        functionName: "getProposal",
        args: [kind === "core" ? contracts.core : contracts.pool, BigInt(marketId)],
      });
    } catch (error) {
      return {
        kind: "decision",
        decision: {
          family: "evm",
          chainId: chainCfg.chainId,
          kind,
          marketId: String(marketId),
          contract: kind === "core" ? contracts.core : contracts.pool,
          resolver: "optimistic",
          action: "resolve",
          status: isRevertLike(error) ? "not_ready" : "rpc_error",
          reason: isRevertLike(error) ? "proposal_read_reverted" : "proposal_rpc_error",
        },
      };
    }
    const status = parseProposalStatus(proposal);
    const challengeDeadline = BigInt(proposal.challengeDeadline);
    const actionable =
      (status === 1 && BigInt(nowSec) > challengeDeadline) || status === 3;
    if (!actionable) {
      return {
        kind: "decision",
        decision: {
          family: "evm",
          chainId: chainCfg.chainId,
          kind,
          marketId: String(marketId),
          contract: kind === "core" ? contracts.core : contracts.pool,
          resolver: "optimistic",
          action: "resolve",
          status: "not_ready",
          reason:
            status === 2
              ? "proposal_challenged"
              : status === 1
                ? "challenge_window_active"
                : "no_proposal",
          proposalStatus: status,
        },
      };
    }
    const outcome = status === 3 ? Number(proposal.finalOutcome) : Number(proposal.proposedOutcome);
    return {
      kind: "candidate",
      action: "resolve",
      decisionBase: {
        family: "evm",
        chainId: chainCfg.chainId,
        kind,
        marketId: String(marketId),
        contract: kind === "core" ? contracts.core : contracts.pool,
        resolver: "optimistic",
        action: "resolve",
        outcome,
        proposalStatus: status,
        reason:
          status === 3 ? "arbitrated" : "challenge_window_elapsed",
      },
      proofHex: "0x",
    };
  }

  return {
    kind: "decision",
    decision: {
      family: "evm",
      chainId: chainCfg.chainId,
      kind,
      marketId: String(marketId),
      contract: kind === "core" ? contracts.core : contracts.pool,
      resolver: decoded.kind,
      action: "resolve",
      status: "not_ready",
      reason: "unsupported_resolver",
    },
  };
}

async function evaluateEvmChain(chainCfg, config, fetchImpl) {
  const client = new EvmJsonRpcClient({
    url: chainCfg.rpcUrl,
    fetchImpl,
    timeoutMs: config.timeoutMs ?? 30_000,
  });
  const decisions = [];
  let nowSec;
  try {
    nowSec = await resolveEvmChainNow(client, chainCfg, config);
  } catch {
    nowSec = Math.floor(Date.now() / 1000);
  }
  const effectiveDryRun =
    config.dryRun === true ||
    chainCfg.dryRun === true ||
    !(chainCfg.privateKey ?? config.privateKey);

  let nextBetId;
  let nextPoolId;
  try {
    nextBetId = BigInt(
      await client.readContract({
        address: chainCfg.contracts.core,
        abi: OPENBET_CORE_ABI,
        functionName: "nextBetId",
        args: [],
      }),
    );
    nextPoolId = BigInt(
      await client.readContract({
        address: chainCfg.contracts.pool,
        abi: OPENBET_POOL_ABI,
        functionName: "nextPoolId",
        args: [],
      }),
    );
  } catch (error) {
    return {
      chainId: chainCfg.chainId,
      dryRun: effectiveDryRun,
      rpcUrl: redactRpcUrl(chainCfg.rpcUrl),
      decisions: [
        {
          family: "evm",
          chainId: chainCfg.chainId,
          kind: "chain",
          action: "scan",
          status: "rpc_error",
          reason: "chain_scan_failed",
          error: safeErrorMessage(error),
        },
      ],
    };
  }

  for (let id = 1n; id < nextBetId; id += 1n) {
    const marketId = id.toString();
    let bet;
    try {
      bet = await client.readContract({
        address: chainCfg.contracts.core,
        abi: OPENBET_CORE_ABI,
        functionName: "getBet",
        args: [id],
      });
    } catch (error) {
      decisions.push({
        family: "evm",
        chainId: chainCfg.chainId,
        kind: "core",
        marketId,
        contract: chainCfg.contracts.core,
        action: "evaluate",
        status: isRevertLike(error) ? "not_ready" : "rpc_error",
        reason: isRevertLike(error) ? "market_read_reverted" : "market_read_rpc_error",
      });
      continue;
    }
    const status = Number(bet.status);
    if (status !== 2) continue; // Only LOCKED core bets require keeper settlement/timeout.
    const resolveDeadline = BigInt(bet.resolveDeadline);

    if (BigInt(nowSec) > resolveDeadline) {
      const simulation = buildEvmSimulation(
        chainCfg.contracts,
        "core",
        "triggerTimeoutVoid",
        marketId,
      );
      decisions.push(
        await finalizeEvmDecision({
          client,
          chainCfg,
          config,
          decision: {
            family: "evm",
            chainId: chainCfg.chainId,
            kind: "core",
            marketId,
            contract: chainCfg.contracts.core,
            action: "triggerTimeoutVoid",
            reason: "resolve_deadline_passed",
          },
          simulation,
          dryRun: effectiveDryRun,
        }),
      );
      continue;
    }

    const resolverResult = await evaluateEvmMarketResolver({
      client,
      chainCfg,
      config,
      kind: "core",
      marketId,
      contracts: chainCfg.contracts,
      market: bet,
      nowSec,
    });
    if (resolverResult.kind === "decision") {
      decisions.push(resolverResult.decision);
      continue;
    }
    const simulation = buildEvmSimulation(
      chainCfg.contracts,
      "core",
      resolverResult.action,
      marketId,
      resolverResult.proofHex,
    );
    decisions.push(
      await finalizeEvmDecision({
        client,
        chainCfg,
        config,
        decision: resolverResult.decisionBase,
        simulation,
        dryRun: effectiveDryRun,
      }),
    );
  }

  for (let id = 1n; id < nextPoolId; id += 1n) {
    const marketId = id.toString();
    let pool;
    try {
      pool = await client.readContract({
        address: chainCfg.contracts.pool,
        abi: OPENBET_POOL_ABI,
        functionName: "getPool",
        args: [id],
      });
    } catch (error) {
      decisions.push({
        family: "evm",
        chainId: chainCfg.chainId,
        kind: "pool",
        marketId,
        contract: chainCfg.contracts.pool,
        action: "evaluate",
        status: isRevertLike(error) ? "not_ready" : "rpc_error",
        reason: isRevertLike(error) ? "market_read_reverted" : "market_read_rpc_error",
      });
      continue;
    }
    const status = Number(pool.status);
    if (status !== 1) continue; // Only OPEN pools.
    const bettingCloseTime = BigInt(pool.bettingCloseTime);
    const resolveDeadline = BigInt(pool.resolveDeadline);

    if (BigInt(nowSec) >= bettingCloseTime && Number(pool.activeOutcomesCount) < 2) {
      const simulation = buildEvmSimulation(
        chainCfg.contracts,
        "pool",
        "voidUnmatchedPool",
        marketId,
      );
      decisions.push(
        await finalizeEvmDecision({
          client,
          chainCfg,
          config,
          decision: {
            family: "evm",
            chainId: chainCfg.chainId,
            kind: "pool",
            marketId,
            contract: chainCfg.contracts.pool,
            action: "voidUnmatchedPool",
            reason: "unmatched_pool",
          },
          simulation,
          dryRun: effectiveDryRun,
        }),
      );
      continue;
    }

    if (BigInt(nowSec) > resolveDeadline) {
      const simulation = buildEvmSimulation(
        chainCfg.contracts,
        "pool",
        "triggerTimeoutVoid",
        marketId,
      );
      decisions.push(
        await finalizeEvmDecision({
          client,
          chainCfg,
          config,
          decision: {
            family: "evm",
            chainId: chainCfg.chainId,
            kind: "pool",
            marketId,
            contract: chainCfg.contracts.pool,
            action: "triggerTimeoutVoid",
            reason: "resolve_deadline_passed",
          },
          simulation,
          dryRun: effectiveDryRun,
        }),
      );
      continue;
    }

    if (BigInt(nowSec) < bettingCloseTime) {
      decisions.push({
        family: "evm",
        chainId: chainCfg.chainId,
        kind: "pool",
        marketId,
        contract: chainCfg.contracts.pool,
        action: "resolve",
        status: "not_ready",
        reason: "betting_not_closed",
      });
      continue;
    }

    const resolverResult = await evaluateEvmMarketResolver({
      client,
      chainCfg,
      config,
      kind: "pool",
      marketId,
      contracts: chainCfg.contracts,
      market: pool,
      nowSec,
    });
    if (resolverResult.kind === "decision") {
      decisions.push(resolverResult.decision);
      continue;
    }
    const simulation = buildEvmSimulation(
      chainCfg.contracts,
      "pool",
      resolverResult.action,
      marketId,
      resolverResult.proofHex,
    );
    decisions.push(
      await finalizeEvmDecision({
        client,
        chainCfg,
        config,
        decision: resolverResult.decisionBase,
        simulation,
        dryRun: effectiveDryRun,
      }),
    );
  }

  return {
    chainId: chainCfg.chainId,
    dryRun: effectiveDryRun,
    rpcUrl: redactRpcUrl(chainCfg.rpcUrl),
    decisions,
  };
}

/* -------------------------------------------------------------------------- */
/* Solana keeper                                                              */
/* -------------------------------------------------------------------------- */

function decodeSecretKeyMaterial(input) {
  let bytes;
  if (input instanceof Uint8Array) {
    bytes = input;
  } else if (Array.isArray(input)) {
    bytes = Uint8Array.from(input);
  } else if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("[")) {
      bytes = Uint8Array.from(JSON.parse(trimmed));
    } else if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
      bytes = hexToBytesLocal(trimmed);
    } else if (/^[1-9A-HJ-NP-Za-km-z]+$/.test(trimmed)) {
      try {
        bytes = decodeBase58(trimmed);
      } catch {
        bytes = null;
      }
    }
    if (!bytes && fs.existsSync(trimmed)) {
      const parsed = JSON.parse(fs.readFileSync(trimmed, "utf8"));
      bytes = Uint8Array.from(parsed);
    }
  }
  if (!bytes) throw new Error("Unsupported Solana secret key format");
  if (bytes.length === 64) return { seed: bytes.slice(0, 32), publicKey: bytesToPubkey(bytes.slice(32, 64)) };
  if (bytes.length === 32) return { seed: bytes, publicKey: bytesToPubkey(ed25519.getPublicKey(bytes)) };
  throw new Error("Solana secret key must be 32-byte seed or 64-byte keypair");
}

function hexToBytesLocal(value) {
  const hex = value.startsWith("0x") ? value.slice(2) : value;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function broadcastSolanaInstructions(client, secretKeyInput, programId, instructions) {
  const material = decodeSecretKeyMaterial(secretKeyInput);
  const latest = await client.getLatestBlockhash();
  const compiled = compileLegacyTransactionMessage({
    feePayer: material.publicKey,
    recentBlockhash: latest.blockhash,
    instructions,
  });
  const signature = ed25519.sign(compiled.messageBytes, material.seed);
  const packet = serializeLegacyTransactionPacket(compiled.messageBytes, [signature]);
  const txSignature = await client.sendTransaction(bytesToBase64(packet));
  return { txSignature, programId };
}

function decodeProgramAccountEntries(entries, programId) {
  const result = {
    bets: [],
    pools: [],
    witnessSets: new Map(),
    optimisticStates: new Map(),
    optimisticTallies: [],
    positions: [],
  };
  for (const entry of entries) {
    if (entry.owner !== programId) continue;
    if (!(entry.data instanceof Uint8Array) || entry.data.length < 8) continue;
    const header = bytesToHex(entry.data.subarray(0, 8));
    try {
      if (header === bytesToHex(BET_DISCRIMINATOR)) {
        result.bets.push({ address: entry.pubkey, account: decodeBetAccount(entry.data) });
      } else if (header === bytesToHex(POOL_DISCRIMINATOR)) {
        result.pools.push({ address: entry.pubkey, account: decodePoolAccount(entry.data) });
      } else if (header === bytesToHex(OPTIMISTIC_STATE_DISCRIMINATOR)) {
        const state = decodeOptimisticStateAccount(entry.data);
        result.optimisticStates.set(`${state.market}`, { address: entry.pubkey, account: state });
      }
    } catch {
      // Ignore accounts that fail decode; they cannot be acted on safely.
    }
  }
  return result;
}

function decodeOptimisticStates(entries, programId) {
  const map = new Map();
  for (const entry of entries) {
    if (entry.owner !== programId || !(entry.data instanceof Uint8Array) || entry.data.length < 139) continue;
    if (bytesToHex(entry.data.subarray(0, 8)) !== bytesToHex(OPTIMISTIC_STATE_DISCRIMINATOR)) continue;
    try {
      const state = decodeOptimisticStateAccount(entry.data);
      map.set(state.market, { address: entry.pubkey, account: state });
    } catch {
      // Skip malformed state.
    }
  }
  return map;
}

function decodePythUpdates(entries) {
  const updates = [];
  for (const entry of entries) {
    if (entry.owner !== PYTH_RECEIVER_PROGRAM_ID) continue;
    if (!(entry.data instanceof Uint8Array) || entry.data.length < 133) continue;
    try {
      for (let i = 0; i < 8; i += 1) {
        if (entry.data[i] !== PRICE_UPDATE_V2_DISCRIMINATOR[i]) throw new Error("bad discriminator");
      }
      const decoded = decodePriceUpdateV2(entry.data);
      if (decoded.price <= 0n || decoded.prevPublishTime <= 0n) continue;
      updates.push({ address: entry.pubkey, ...decoded });
    } catch {
      // Partial or malformed oracle accounts are skipped.
    }
  }
  return updates;
}

function pythUpdatesCoverWindow(updates, observationStart, expiry) {
  const sorted = [...updates].sort((a, b) =>
    a.publishTime === b.publishTime
      ? a.address.localeCompare(b.address)
      : a.publishTime < b.publishTime
        ? -1
        : 1,
  );
  let covered = observationStart;
  for (const update of sorted) {
    if (update.prevPublishTime <= 0n || update.publishTime <= observationStart) continue;
    if (update.prevPublishTime <= covered && update.publishTime > covered) {
      covered = update.publishTime;
      if (covered >= expiry) return true;
    }
  }
  return covered >= expiry;
}

async function queryHermesAvailable(fetchImpl, hermesUrl, feedId, options = {}) {
  if (!hermesUrl) return false;
  const base = hermesUrl === true ? "https://hermes.pyth.network" : String(hermesUrl);
  const cleanId = String(feedId).replace(/^0x/i, "").toLowerCase();
  const hasExpiry = options.expiry !== undefined && options.expiry !== null;
  const expiry = hasExpiry ? BigInt(options.expiry) : null;
  const maxStaleness =
    options.maxStaleness !== undefined && options.maxStaleness !== null
      ? BigInt(options.maxStaleness)
      : null;
  const maxConf =
    options.maxConf !== undefined && options.maxConf !== null ? BigInt(options.maxConf) : null;
  const expectedExpo =
    options.expectedExpo !== undefined && options.expectedExpo !== null
      ? Number(options.expectedExpo)
      : null;
  const url = hasExpiry
    ? `${base.replace(/\/$/, "")}/v2/updates/price/${expiry.toString()}?ids[]=${cleanId}&encoding=base64&parsed=true`
    : `${base.replace(/\/$/, "")}/v2/updates/price/latest?ids[]=${cleanId}`;
  try {
    const response = await fetchImpl(url, { method: "GET", headers: { Accept: "application/json" } });
    if (!response.ok) return false;
    const payload = await response.json();
    if (!hasExpiry) {
      if (Array.isArray(payload)) return payload.length > 0;
      if (isPlainObject(payload)) {
        if (Array.isArray(payload.parsedUpdates) && payload.parsedUpdates.length > 0) return true;
        if (Array.isArray(payload.parsed) && payload.parsed.length > 0) return true;
        if (payload.binary && Array.isArray(payload.binary.data) && payload.binary.data.length > 0) return true;
        if (Array.isArray(payload.data) && payload.data.length > 0) return true;
      }
      return false;
    }

    const parsedEntries = Array.isArray(payload)
      ? payload
      : isPlainObject(payload)
        ? Array.isArray(payload.parsed)
          ? payload.parsed
          : Array.isArray(payload.parsedUpdates)
            ? payload.parsedUpdates
            : null
        : null;
    if (
      isPlainObject(payload) &&
      payload.binary !== undefined &&
      (!Array.isArray(payload.binary?.data) || payload.binary.data.length === 0)
    ) {
      return false;
    }
    if (!parsedEntries || parsedEntries.length === 0) return false;

    for (const item of parsedEntries) {
      if (!isPlainObject(item)) continue;
      if (typeof item.id === "string" && item.id.replace(/^0x/i, "").toLowerCase() !== cleanId) {
        continue;
      }
      const priceObj = isPlainObject(item.price) ? item.price : item;
      const rawPub = priceObj.publish_time ?? priceObj.publishTime;
      if (rawPub === undefined || rawPub === null) continue;
      const publishTime = BigInt(rawPub);
      if (publishTime < expiry) continue;
      if (maxStaleness !== null && publishTime > expiry + maxStaleness) continue;
      if (priceObj.price !== undefined && BigInt(priceObj.price) <= 0n) continue;
      if (expectedExpo !== null && priceObj.expo !== undefined && Number(priceObj.expo) !== expectedExpo) {
        continue;
      }
      if (maxConf !== null && priceObj.conf !== undefined && BigInt(priceObj.conf) > maxConf) {
        continue;
      }
      const rawPrev =
        item.metadata?.prev_publish_time ??
        item.metadata?.prevPublishTime ??
        priceObj.prev_publish_time ??
        priceObj.prevPublishTime;
      if (rawPrev !== undefined && rawPrev !== null) {
        const prevPublishTime = BigInt(rawPrev);
        if (prevPublishTime <= 0n || prevPublishTime >= expiry) continue;
      }
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function evaluatePythMarket({
  client,
  clusterCfg,
  config,
  fetchImpl,
  kind,
  marketAddress,
  market,
  nowSec,
  pythUpdates,
  pythError,
}) {
  const cfg = market.resolver.config;
  const expiry = BigInt(market.expiry);
  const observationStart =
    kind === "core" ? BigInt(market.lockedAt) : BigInt(market.bettingCloseTime);
  const maxStaleness = BigInt(cfg.maxStaleness);
  const touchChallengeWindow = BigInt(cfg.touchChallengeWindow ?? 0n);
  const targetPrice = BigInt(cfg.targetPrice);
  const mode = cfg.mode;
  const isTouchMode = mode === "TouchGte" || mode === "TouchLte";

  if (pythError) {
    return {
      kind: "decision",
      decision: {
        family: "solana",
        cluster: clusterCfg.cluster,
        programId: clusterCfg.programId,
        kind,
        marketId: marketAddress,
        action: kind === "core" ? "ResolveBet" : "ResolvePool",
        status: "rpc_error",
        reason: "pyth_account_scan_failed",
      },
    };
  }

  const matchingUpdates = pythUpdates.filter(
    (update) =>
      update.feedId.toLowerCase() === String(cfg.feedId).toLowerCase() &&
      update.expo === Number(cfg.expectedExpo) &&
      update.price > 0n &&
      update.prevPublishTime > 0n &&
      update.conf <= BigInt(cfg.maxConf),
  );

  if (isTouchMode) {
    const touchMode = mode === "TouchGte" ? "TouchGte" : "TouchLte";
    const touchUpdate = [...matchingUpdates]
      .sort((a, b) =>
        a.publishTime === b.publishTime
          ? a.address.localeCompare(b.address)
          : b.publishTime > a.publishTime
            ? 1
            : -1,
      )
      .find(
        (update) =>
          update.publishTime >= observationStart &&
          update.publishTime <= expiry &&
          isTouchConditionMet(touchMode, update.price, targetPrice),
      );
    if (touchUpdate) {
      return {
        kind: "candidate",
        action: kind === "core" ? "ResolveBet" : "ResolvePool",
        proofAccount: touchUpdate.address,
        outcomeOrFlag: 1,
        decisionBase: {
          family: "solana",
          cluster: clusterCfg.cluster,
          programId: clusterCfg.programId,
          kind,
          marketId: marketAddress,
          action: kind === "core" ? "ResolveBet" : "ResolvePool",
          resolver: "pyth",
          proofAccount: touchUpdate.address,
          outcomeOrFlag: 1,
          isTouchClaim: true,
          reason: "touch_condition_met",
        },
      };
    }
    if (BigInt(nowSec) < expiry + touchChallengeWindow) {
      return {
        kind: "decision",
        decision: {
          family: "solana",
          cluster: clusterCfg.cluster,
          programId: clusterCfg.programId,
          kind,
          marketId: marketAddress,
          action: kind === "core" ? "ResolveBet" : "ResolvePool",
          resolver: "pyth",
          status: "not_ready",
          reason: "touch_challenge_window_active",
        },
      };
    }
    if (!pythUpdatesCoverWindow(matchingUpdates, observationStart, expiry)) {
      return {
        kind: "decision",
        decision: {
          family: "solana",
          cluster: clusterCfg.cluster,
          programId: clusterCfg.programId,
          kind,
          marketId: marketAddress,
          action: kind === "core" ? "ResolveBet" : "ResolvePool",
          resolver: "pyth",
          status: "touch_scan_truncated",
          reason: "price_history_coverage_incomplete",
        },
      };
    }
    return {
      kind: "candidate",
      action: kind === "core" ? "ResolveBet" : "ResolvePool",
      proofAccount: marketAddress,
      outcomeOrFlag: 0,
      decisionBase: {
        family: "solana",
        cluster: clusterCfg.cluster,
        programId: clusterCfg.programId,
        kind,
        marketId: marketAddress,
        action: kind === "core" ? "ResolveBet" : "ResolvePool",
        resolver: "pyth",
        proofAccount: marketAddress,
        outcomeOrFlag: 0,
        isTouchClaim: false,
        reason: "no_touch_verified",
      },
    };
  }

  if (BigInt(nowSec) < expiry) {
    return {
      kind: "decision",
      decision: {
        family: "solana",
        cluster: clusterCfg.cluster,
        programId: clusterCfg.programId,
        kind,
        marketId: marketAddress,
        action: kind === "core" ? "ResolveBet" : "ResolvePool",
        resolver: "pyth",
        status: "not_ready",
        reason: "expiry_not_reached",
      },
    };
  }

  const anchor = [...matchingUpdates]
    .sort((a, b) =>
      a.publishTime === b.publishTime
        ? a.address.localeCompare(b.address)
        : b.publishTime > a.publishTime
          ? 1
          : -1,
    )
    .find((update) =>
      isValidExpiryCrossingAnchor({
        prevPublishTime: update.prevPublishTime,
        publishTime: update.publishTime,
        expiry,
        maxStaleness,
      }),
    );
  if (!anchor) {
    const hermesAvailable = await queryHermesAvailable(fetchImpl, clusterCfg.hermesUrl, cfg.feedId, {
      expiry,
      maxStaleness,
      maxConf: BigInt(cfg.maxConf),
      expectedExpo: Number(cfg.expectedExpo),
    });
    return {
      kind: "decision",
      decision: {
        family: "solana",
        cluster: clusterCfg.cluster,
        programId: clusterCfg.programId,
        kind,
        marketId: marketAddress,
        action: kind === "core" ? "ResolveBet" : "ResolvePool",
        resolver: "pyth",
        status: "not_ready",
        reason: hermesAvailable ? "hermes_update_available_needs_post" : "no_onchain_price_update",
        ...(hermesAvailable ? { hermesUpdateAvailable: true } : {}),
      },
    };
  }
  const outcome = resolveExpiryOutcome(mode, anchor.price, targetPrice);
  return {
    kind: "candidate",
    action: kind === "core" ? "ResolveBet" : "ResolvePool",
    proofAccount: anchor.address,
    outcomeOrFlag: outcome,
    decisionBase: {
      family: "solana",
      cluster: clusterCfg.cluster,
      programId: clusterCfg.programId,
      kind,
      marketId: marketAddress,
      action: kind === "core" ? "ResolveBet" : "ResolvePool",
      resolver: "pyth",
      proofAccount: anchor.address,
      outcomeOrFlag: outcome,
      reason: "expiry_crossing_anchor",
    },
  };
}

function evaluateOptimisticSolanaMarket({
  clusterCfg,
  kind,
  marketAddress,
  nowSec,
  optimisticStates,
}) {
  const entry = optimisticStates.get(marketAddress);
  if (!entry) {
    return {
      kind: "decision",
      decision: {
        family: "solana",
        cluster: clusterCfg.cluster,
        programId: clusterCfg.programId,
        kind,
        marketId: marketAddress,
        action: kind === "core" ? "ResolveBet" : "ResolvePool",
        resolver: "optimistic",
        status: "not_ready",
        reason: "optimistic_not_finalized",
      },
    };
  }
  const state = entry.account;
  const now = BigInt(nowSec);
  if (state.status === "Proposed" && now > state.challengeDeadline) {
    return {
      kind: "candidate",
      action: kind === "core" ? "ResolveBet" : "ResolvePool",
      proofAccount: entry.address,
      outcomeOrFlag: state.proposedOutcome,
      decisionBase: {
        family: "solana",
        cluster: clusterCfg.cluster,
        programId: clusterCfg.programId,
        kind,
        marketId: marketAddress,
        action: kind === "core" ? "ResolveBet" : "ResolvePool",
        resolver: "optimistic",
        proofAccount: entry.address,
        outcome: state.proposedOutcome,
        outcomeOrFlag: state.proposedOutcome,
        proposalStatus: state.status,
        reason: "challenge_window_elapsed",
      },
    };
  }
  if (state.status === "Arbitrated") {
    return {
      kind: "candidate",
      action: kind === "core" ? "ResolveBet" : "ResolvePool",
      proofAccount: entry.address,
      outcomeOrFlag: state.finalOutcome,
      decisionBase: {
        family: "solana",
        cluster: clusterCfg.cluster,
        programId: clusterCfg.programId,
        kind,
        marketId: marketAddress,
        action: kind === "core" ? "ResolveBet" : "ResolvePool",
        resolver: "optimistic",
        proofAccount: entry.address,
        outcome: state.finalOutcome,
        outcomeOrFlag: state.finalOutcome,
        proposalStatus: state.status,
        reason: "arbitrated",
      },
    };
  }
  return {
    kind: "decision",
    decision: {
      family: "solana",
      cluster: clusterCfg.cluster,
      programId: clusterCfg.programId,
      kind,
      marketId: marketAddress,
      action: kind === "core" ? "ResolveBet" : "ResolvePool",
      resolver: "optimistic",
      status: "not_ready",
      reason:
        state.status === "Challenged" ? "proposal_challenged" : "challenge_window_active",
      proposalStatus: state.status,
    },
  };
}

function buildSolanaInstructionForDecision({
  programId,
  kind,
  marketAddress,
  action,
  proofAccount,
  outcomeOrFlag,
}) {
  if (action === "TriggerTimeoutVoidBet") {
    return buildTriggerTimeoutVoidBetInstruction({ programId, betPda: marketAddress });
  }
  if (action === "TriggerTimeoutVoidPool") {
    return buildTriggerTimeoutVoidPoolInstruction({ programId, poolPda: marketAddress });
  }
  if (action === "VoidUnmatchedPool") {
    return buildVoidUnmatchedPoolInstruction({ programId, poolPda: marketAddress });
  }
  if (action === "ResolveBet") {
    return buildResolveBetInstruction({
      programId,
      betPda: marketAddress,
      proofAccount,
      outcomeOrFlag,
    });
  }
  if (action === "ResolvePool") {
    return buildResolvePoolInstruction({
      programId,
      poolPda: marketAddress,
      proofAccount,
      outcomeOrFlag,
    });
  }
  throw new Error(`Unsupported Solana keeper action: ${action}`);
}

async function finalizeSolanaDecision({
  client,
  clusterCfg,
  config,
  decision,
  instruction,
  dryRun,
}) {
  const ready = {
    ...decision,
    status: "ready",
    instructionDataHex: bytesToHex(instruction.data),
    accountKeys: instruction.keys.map((key) => ({
      pubkey: key.pubkey,
      isSigner: Boolean(key.isSigner),
      isWritable: Boolean(key.isWritable),
    })),
    executed: false,
  };
  const secretKey = clusterCfg.secretKey ?? config.solanaSecretKey ?? null;
  if (dryRun || !secretKey) return ready;
  try {
    const { txSignature } = await broadcastSolanaInstructions(
      client,
      secretKey,
      clusterCfg.programId,
      [instruction],
    );
    return { ...ready, executed: true, txSignature };
  } catch (error) {
    return {
      ...ready,
      status: "rpc_error",
      reason: "broadcast_failed",
      error: safeErrorMessage(error),
    };
  }
}

async function evaluateSolanaCluster(clusterCfg, config, fetchImpl) {
  const client = new SolanaRpcClient({
    url: clusterCfg.rpcUrl,
    fetchImpl,
    timeoutMs: config.timeoutMs ?? 30_000,
  });
  const effectiveDryRun =
    config.dryRun === true ||
    clusterCfg.dryRun === true ||
    !(clusterCfg.secretKey ?? config.solanaSecretKey);

  let nowSec;
  if (clusterCfg.nowSec !== undefined) {
    nowSec = resolveNowSec(clusterCfg.nowSec);
  } else if (config.nowSec !== undefined || config.now !== undefined) {
    nowSec = resolveNowSec(undefined, config.nowSec ?? config.now);
  } else {
    try {
      nowSec = Number(await client.getClockUnixTimestamp());
    } catch {
      nowSec = Math.floor(Date.now() / 1000);
    }
  }

  let entries;
  try {
    entries = await client.getProgramAccounts(clusterCfg.programId);
  } catch (error) {
    return {
      cluster: clusterCfg.cluster,
      programId: clusterCfg.programId,
      dryRun: effectiveDryRun,
      rpcUrl: redactRpcUrl(clusterCfg.rpcUrl),
      decisions: [
        {
          family: "solana",
          cluster: clusterCfg.cluster,
          programId: clusterCfg.programId,
          kind: "cluster",
          action: "scan",
          status: "rpc_error",
          reason: "program_scan_failed",
          error: safeErrorMessage(error),
        },
      ],
    };
  }

  const decoded = decodeProgramAccountEntries(entries, clusterCfg.programId);
  const optimisticStates = decodeOptimisticStates(entries, clusterCfg.programId);

  const needsPyth = [...decoded.bets, ...decoded.pools].some(
    (item) => item.account.resolver?.kind === "PythPrice",
  );
  let pythUpdates = [];
  let pythError = null;
  if (needsPyth) {
    try {
      const pythEntries = await client.getProgramAccounts(PYTH_RECEIVER_PROGRAM_ID);
      pythUpdates = decodePythUpdates(pythEntries);
    } catch (error) {
      pythError = error;
    }
  }

  const decisions = [];

  for (const betEntry of decoded.bets) {
    const bet = betEntry.account;
    if (bet.status !== "Locked") continue;
    const marketAddress = betEntry.address;
    const resolveDeadline = bet.resolveDeadline;

    if (BigInt(nowSec) > resolveDeadline) {
      const instruction = buildSolanaInstructionForDecision({
        programId: clusterCfg.programId,
        kind: "core",
        marketAddress,
        action: "TriggerTimeoutVoidBet",
      });
      decisions.push(
        await finalizeSolanaDecision({
          client,
          clusterCfg,
          config,
          decision: {
            family: "solana",
            cluster: clusterCfg.cluster,
            programId: clusterCfg.programId,
            kind: "core",
            marketId: marketAddress,
            action: "TriggerTimeoutVoidBet",
            reason: "resolve_deadline_passed",
          },
          instruction,
          dryRun: effectiveDryRun,
        }),
      );
      continue;
    }

    if (bet.resolver.kind === "OptimisticBond") {
      const result = evaluateOptimisticSolanaMarket({
        clusterCfg,
        kind: "core",
        marketAddress,
        nowSec,
        optimisticStates,
      });
      if (result.kind === "decision") {
        decisions.push(result.decision);
        continue;
      }
      const instruction = buildSolanaInstructionForDecision({
        programId: clusterCfg.programId,
        kind: "core",
        marketAddress,
        action: result.action,
        proofAccount: result.proofAccount,
        outcomeOrFlag: result.outcomeOrFlag,
      });
      decisions.push(
        await finalizeSolanaDecision({
          client,
          clusterCfg,
          config,
          decision: result.decisionBase,
          instruction,
          dryRun: effectiveDryRun,
        }),
      );
      continue;
    }

    if (bet.resolver.kind === "PythPrice") {
      const result = await evaluatePythMarket({
        client,
        clusterCfg,
        config,
        fetchImpl,
        kind: "core",
        marketAddress,
        market: bet,
        nowSec,
        pythUpdates,
        pythError,
      });
      if (result.kind === "decision") {
        decisions.push(result.decision);
        continue;
      }
      const instruction = buildSolanaInstructionForDecision({
        programId: clusterCfg.programId,
        kind: "core",
        marketAddress,
        action: result.action,
        proofAccount: result.proofAccount,
        outcomeOrFlag: result.outcomeOrFlag,
      });
      decisions.push(
        await finalizeSolanaDecision({
          client,
          clusterCfg,
          config,
          decision: result.decisionBase,
          instruction,
          dryRun: effectiveDryRun,
        }),
      );
      continue;
    }

    decisions.push({
      family: "solana",
      cluster: clusterCfg.cluster,
      programId: clusterCfg.programId,
      kind: "core",
      marketId: marketAddress,
      action: "ResolveBet",
      status: "not_ready",
      reason: "unsupported_resolver",
    });
  }

  for (const poolEntry of decoded.pools) {
    const pool = poolEntry.account;
    if (pool.status !== "Open") continue;
    const marketAddress = poolEntry.address;
    const closeTime = pool.bettingCloseTime;
    const resolveDeadline = pool.resolveDeadline;

    if (BigInt(nowSec) >= closeTime && pool.activeOutcomesCount < 2) {
      const instruction = buildSolanaInstructionForDecision({
        programId: clusterCfg.programId,
        kind: "pool",
        marketAddress,
        action: "VoidUnmatchedPool",
      });
      decisions.push(
        await finalizeSolanaDecision({
          client,
          clusterCfg,
          config,
          decision: {
            family: "solana",
            cluster: clusterCfg.cluster,
            programId: clusterCfg.programId,
            kind: "pool",
            marketId: marketAddress,
            action: "VoidUnmatchedPool",
            reason: "unmatched_pool",
          },
          instruction,
          dryRun: effectiveDryRun,
        }),
      );
      continue;
    }

    if (BigInt(nowSec) > resolveDeadline) {
      const instruction = buildSolanaInstructionForDecision({
        programId: clusterCfg.programId,
        kind: "pool",
        marketAddress,
        action: "TriggerTimeoutVoidPool",
      });
      decisions.push(
        await finalizeSolanaDecision({
          client,
          clusterCfg,
          config,
          decision: {
            family: "solana",
            cluster: clusterCfg.cluster,
            programId: clusterCfg.programId,
            kind: "pool",
            marketId: marketAddress,
            action: "TriggerTimeoutVoidPool",
            reason: "resolve_deadline_passed",
          },
          instruction,
          dryRun: effectiveDryRun,
        }),
      );
      continue;
    }

    if (BigInt(nowSec) < closeTime) {
      decisions.push({
        family: "solana",
        cluster: clusterCfg.cluster,
        programId: clusterCfg.programId,
        kind: "pool",
        marketId: marketAddress,
        action: "ResolvePool",
        status: "not_ready",
        reason: "betting_not_closed",
      });
      continue;
    }

    if (pool.resolver.kind === "OptimisticBond") {
      const result = evaluateOptimisticSolanaMarket({
        clusterCfg,
        kind: "pool",
        marketAddress,
        nowSec,
        optimisticStates,
      });
      if (result.kind === "decision") {
        decisions.push(result.decision);
        continue;
      }
      const instruction = buildSolanaInstructionForDecision({
        programId: clusterCfg.programId,
        kind: "pool",
        marketAddress,
        action: result.action,
        proofAccount: result.proofAccount,
        outcomeOrFlag: result.outcomeOrFlag,
      });
      decisions.push(
        await finalizeSolanaDecision({
          client,
          clusterCfg,
          config,
          decision: result.decisionBase,
          instruction,
          dryRun: effectiveDryRun,
        }),
      );
      continue;
    }

    if (pool.resolver.kind === "PythPrice") {
      if (pool.numOutcomes !== 2) {
        decisions.push({
          family: "solana",
          cluster: clusterCfg.cluster,
          programId: clusterCfg.programId,
          kind: "pool",
          marketId: marketAddress,
          action: "ResolvePool",
          status: "not_ready",
          reason: "unsupported_outcome_count",
        });
        continue;
      }
      const result = await evaluatePythMarket({
        client,
        clusterCfg,
        config,
        fetchImpl,
        kind: "pool",
        marketAddress,
        market: pool,
        nowSec,
        pythUpdates,
        pythError,
      });
      if (result.kind === "decision") {
        decisions.push(result.decision);
        continue;
      }
      const instruction = buildSolanaInstructionForDecision({
        programId: clusterCfg.programId,
        kind: "pool",
        marketAddress,
        action: result.action,
        proofAccount: result.proofAccount,
        outcomeOrFlag: result.outcomeOrFlag,
      });
      decisions.push(
        await finalizeSolanaDecision({
          client,
          clusterCfg,
          config,
          decision: result.decisionBase,
          instruction,
          dryRun: effectiveDryRun,
        }),
      );
      continue;
    }

    decisions.push({
      family: "solana",
      cluster: clusterCfg.cluster,
      programId: clusterCfg.programId,
      kind: "pool",
      marketId: marketAddress,
      action: "ResolvePool",
      status: "not_ready",
      reason: "unsupported_resolver",
    });
  }

  return {
    cluster: clusterCfg.cluster,
    programId: clusterCfg.programId,
    dryRun: effectiveDryRun,
    rpcUrl: redactRpcUrl(clusterCfg.rpcUrl),
    decisions,
  };
}

/* -------------------------------------------------------------------------- */
/* Public cycle entry                                                         */
/* -------------------------------------------------------------------------- */

export async function runKeeperCycle(config = {}) {
  const fetchImpl = config.fetchImpl ?? config.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("No fetch implementation available for keeper RPC calls");
  }
  const lockPath =
    config.lockFile === false
      ? null
      : config.lockFile ?? path.join(os.tmpdir(), "openbet-keeper.lock");
  const lockOptions = {
    staleMs: config.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
  };

  const execute = async () => {
    const evmChains = normalizeKeeperEvmChains(config);
    const solanaClusters = normalizeKeeperSolanaClusters(config);
    const hasAnyKey =
      evmChains.some((chain) => Boolean(chain.privateKey)) ||
      solanaClusters.some((cluster) => Boolean(cluster.secretKey)) ||
      Boolean(config.privateKey || config.solanaSecretKey);
    const effectiveDryRun = config.dryRun === true || !hasAnyKey;

    const evm = [];
    for (const chainCfg of evmChains) {
      evm.push(await evaluateEvmChain(chainCfg, config, fetchImpl));
    }
    const solana = [];
    for (const clusterCfg of solanaClusters) {
      solana.push(await evaluateSolanaCluster(clusterCfg, config, fetchImpl));
    }

    const decisions = [
      ...evm.flatMap((group) => group.decisions),
      ...solana.flatMap((group) => group.decisions),
    ];
    return {
      ok: true,
      dryRun: effectiveDryRun,
      evm,
      solana,
      decisions,
    };
  };

  if (!lockPath) return execute();
  return withKeeperLock(lockPath, lockOptions, execute);
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

function usage() {
  return [
    "Usage: node web/scripts/keeper.mjs [options]",
    "",
    "Options:",
    "  --once                              Run one keeper cycle and exit (default)",
    "  --loop                              Run continuously",
    "  --interval-ms <ms>                  Loop interval (default: 15000)",
    "  --dry-run                           Simulate/print decisions without broadcasting",
    "  --lock-file <path>                  Single-instance lockfile (default: OS tmpdir)",
    "  --config <path>                     Load a JSON keeper config file",
    "  --evm-rpc <chainId=url>             Configure an EVM RPC (repeatable)",
    "  --evm-deployment <path>             Deployment manifest/registry JSON path (repeatable)",
    "  --solana-rpc <cluster=url>          Configure a Solana RPC (repeatable)",
    "  --solana-program <cluster=programId> Configure an OpenBet Solana program id (repeatable)",
    "  --private-key <0x...>               EVM keeper key (omit to run dry-run)",
    "  --solana-secret-key <key>           Solana fee-payer key (omit to run dry-run)",
    "  --hermes-url <url>                  Optional Pyth Hermes v2 base URL",
    "  --now <unixSeconds>                 Override wall/chain clock for deterministic runs",
    "  -h, --help                          Show this help",
  ].join("\n");
}

export function parseKeeperCliArgs(argv) {
  const envInterval = Number(process.env.KEEPER_INTERVAL_MS ?? 15_000);
  const options = {
    once: false,
    loop: false,
    intervalMs: Number.isFinite(envInterval) ? envInterval : 15_000,
    dryRun: process.env.KEEPER_DRY_RUN === "true" || process.env.KEEPER_DRY_RUN === "1",
    lockFile: process.env.KEEPER_LOCK_FILE || undefined,
    evmRpc: {},
    evmDeployment: [],
    solanaRpc: {},
    solanaProgram: {},
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "--once") {
      options.once = true;
      continue;
    }
    if (arg === "--loop") {
      options.loop = true;
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    const valueFlags = {
      "--interval-ms": "intervalMs",
      "--lock-file": "lockFile",
      "--config": "configPath",
      "--evm-deployment": "evmDeployment",
      "--private-key": "privateKey",
      "--solana-secret-key": "solanaSecretKey",
      "--hermes-url": "hermesUrl",
      "--now": "nowSec",
    };
    if (valueFlags[arg]) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      const key = valueFlags[arg];
      if (key === "evmDeployment") options.evmDeployment.push(value);
      else if (["intervalMs", "nowSec"].includes(key)) options[key] = Number(value);
      else options[key] = value;
      i += 1;
      continue;
    }
    if (arg === "--evm-rpc" || arg === "--solana-rpc" || arg === "--solana-program") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      const eq = value.indexOf("=");
      if (eq <= 0 || eq === value.length - 1) throw new Error(`${arg} expects <key=value>`);
      const key = value.slice(0, eq);
      const target =
        arg === "--evm-rpc"
          ? options.evmRpc
          : arg === "--solana-rpc"
            ? options.solanaRpc
            : options.solanaProgram;
      target[key] = value.slice(eq + 1);
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}\n\n${usage()}`);
  }
  return options;
}

async function main() {
  const cli = parseKeeperCliArgs(process.argv.slice(2));
  if (cli.help) {
    console.log(usage());
    return;
  }
  let config = {};
  if (cli.configPath) {
    const resolved = path.resolve(cli.configPath);
    config = JSON.parse(fs.readFileSync(resolved, "utf8"));
  }
  const privateKey =
    cli.privateKey ?? process.env.KEEPER_PRIVATE_KEY ?? process.env.KEEPER_EVM_PRIVATE_KEY;
  const solanaSecretKey =
    cli.solanaSecretKey ??
    process.env.KEEPER_SOLANA_SECRET_KEY ??
    process.env.KEEPER_SOLANA_KEYPAIR_PATH;
  config = {
    ...config,
    ...(cli.dryRun ? { dryRun: true } : {}),
    ...(privateKey ? { privateKey } : {}),
    ...(solanaSecretKey ? { solanaSecretKey } : {}),
    ...(cli.lockFile ? { lockFile: cli.lockFile } : {}),
    ...(cli.hermesUrl ? { hermesUrl: cli.hermesUrl } : {}),
    ...(cli.nowSec !== undefined ? { nowSec: cli.nowSec } : {}),
    evmRpc: { ...(config.evmRpc ?? {}), ...cli.evmRpc },
    solanaRpc: { ...(config.solanaRpc ?? {}), ...cli.solanaRpc },
    solanaProgram: { ...(config.solanaProgram ?? {}), ...cli.solanaProgram },
    evmDeployment: [
      ...(Array.isArray(config.evmDeployment)
        ? config.evmDeployment
        : config.evmDeployment
          ? [config.evmDeployment]
          : []),
      ...cli.evmDeployment,
    ],
  };

  const runOnce = async () => {
    const result = await runKeeperCycle(config);
    console.log(JSON.stringify(result, null, 2));
  };

  if (cli.loop) {
    const intervalMs = Number.isFinite(cli.intervalMs) && cli.intervalMs > 0 ? cli.intervalMs : 15_000;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      try {
        await runOnce();
      } catch (error) {
        console.error(`keeper cycle failed: ${safeErrorMessage(error)}`);
        if (error instanceof KeeperLockError) process.exitCode = 1;
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  } else {
    await runOnce();
  }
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
    console.error(`keeper failed: ${safeErrorMessage(error)}`);
    process.exitCode = 1;
  });
}
