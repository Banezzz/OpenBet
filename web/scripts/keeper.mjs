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
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ed25519 } from "@noble/curves/ed25519";
import { encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { findExpiryProof, findTouchProof, encodeChainlinkProof } from "./lib/chainlink.mjs";
import {
  OPENBET_CORE_ABI,
  OPENBET_ORDER_ABI,
  OPENBET_POOL_ABI,
  OPTIMISTIC_BOND_RESOLVER_ABI,
} from "./lib/evm-abis.mjs";
import {
  RESOLVER_KIND,
  decodeResolverConfig,
} from "./lib/evm-resolvers.mjs";
import { redactRpcUrl } from "./lib/rpc.mjs";
import { EvmRpcPool, SolanaRpcPool } from "./companion/rpc-pool.mjs";
import {
  BET_DISCRIMINATOR,
  OPTIMISTIC_STATE_DISCRIMINATOR,
  ORDER_DISCRIMINATOR,
  POOL_DISCRIMINATOR,
  PRICE_UPDATE_V2_DISCRIMINATOR,
  PYTH_RECEIVER_PROGRAM_ID,
  bytesToBase64,
  bytesToHex,
  bytesToPubkey,
  compileLegacyTransactionMessage,
  decodeBetAccount,
  decodeOptimisticStateAccount,
  decodeOrderAccount,
  decodePoolAccount,
  decodePriceUpdateV2,
  decodeBase58,
  isValidExpiryCrossingAnchor,
  isTouchConditionMet,
  resolveExpiryOutcome,
  serializeLegacyTransactionPacket,
  buildResolveBetInstruction,
  buildResolveOrderInstruction,
  buildResolvePoolInstruction,
  buildSetComputeUnitLimitInstruction,
  buildSetComputeUnitPriceInstruction,
  buildTriggerTimeoutVoidBetInstruction,
  buildTriggerTimeoutVoidOrderInstruction,
  buildTriggerTimeoutVoidPoolInstruction,
  buildVoidUnmatchedOrderInstruction,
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

/* -------------------------------------------------------------------------- */
/* Metrics registry + HTTP /health & /metrics server                          */
/* -------------------------------------------------------------------------- */

function cloneJsonRecord(value) {
  try {
    const cloned = JSON.parse(JSON.stringify(value ?? {}));
    return cloned && typeof cloned === "object" && !Array.isArray(cloned) ? cloned : {};
  } catch {
    return {};
  }
}

export function createKeeperMetricsRegistry() {
  return {
    cyclesTotal: 0,
    ticksTotal: 0,
    actionsExecutedTotal: 0,
    actionsSkippedGasTotal: 0,
    gasSkippedTotal: 0,
    errorsTotal: 0,
    rpcFailoversTotal: 0,
    lastCycleAt: null,
    lastTickDurationMs: null,
    actionsTotal: {},
    balances: {},
    lowBalance: false,
    rpcHealth: { evm: {}, solana: {} },
    pendingMarkets: { evm: 0, solana: 0 },
    snapshot() {
      return {
        cyclesTotal: Number(this.cyclesTotal ?? 0),
        ticksTotal: Number(this.ticksTotal ?? this.cyclesTotal ?? 0),
        actionsExecutedTotal: Number(this.actionsExecutedTotal ?? 0),
        actionsSkippedGasTotal: Number(this.actionsSkippedGasTotal ?? 0),
        gasSkippedTotal: Number(this.gasSkippedTotal ?? this.actionsSkippedGasTotal ?? 0),
        errorsTotal: Number(this.errorsTotal ?? 0),
        rpcFailoversTotal: Number(this.rpcFailoversTotal ?? 0),
        lastCycleAt: this.lastCycleAt ?? null,
        lastTickDurationMs:
          this.lastTickDurationMs === null || this.lastTickDurationMs === undefined
            ? null
            : Number(this.lastTickDurationMs),
        actionsTotal: cloneJsonRecord(this.actionsTotal),
        balances: cloneJsonRecord(this.balances),
        lowBalance: Boolean(this.lowBalance),
        rpcHealth: cloneJsonRecord(this.rpcHealth),
        pendingMarkets: {
          evm: Number(this.pendingMarkets?.evm ?? 0),
          solana: Number(this.pendingMarkets?.solana ?? 0),
        },
      };
    },
    reset() {
      this.cyclesTotal = 0;
      this.ticksTotal = 0;
      this.actionsExecutedTotal = 0;
      this.actionsSkippedGasTotal = 0;
      this.gasSkippedTotal = 0;
      this.errorsTotal = 0;
      this.rpcFailoversTotal = 0;
      this.lastCycleAt = null;
      this.lastTickDurationMs = null;
      this.actionsTotal = {};
      this.balances = {};
      this.lowBalance = false;
      this.rpcHealth = { evm: {}, solana: {} };
      this.pendingMarkets = { evm: 0, solana: 0 };
    },
  };
}

const defaultKeeperMetricsRegistry = createKeeperMetricsRegistry();

function bumpRegistryCounter(registry, field, amount = 1) {
  if (!registry || amount <= 0) return;
  const current = Number(registry[field] ?? 0);
  registry[field] = current + amount;
}

function bumpActionCounter(registry, stack, action, result, amount = 1) {
  if (!registry || amount <= 0) return;
  if (!isPlainObject(registry.actionsTotal)) registry.actionsTotal = {};
  const stackKey = String(stack ?? "unknown");
  const actionKey = String(action ?? "unknown");
  const resultKey = String(result ?? "unknown");
  if (!isPlainObject(registry.actionsTotal[stackKey])) registry.actionsTotal[stackKey] = {};
  if (!isPlainObject(registry.actionsTotal[stackKey][actionKey])) {
    registry.actionsTotal[stackKey][actionKey] = {};
  }
  const bucket = registry.actionsTotal[stackKey][actionKey];
  bucket[resultKey] = Number(bucket[resultKey] ?? 0) + amount;
}

function escapePrometheusLabel(value) {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"');
}

function snapshotKeeperMetrics(registry) {
  if (!registry) {
    return {
      cyclesTotal: 0,
      ticksTotal: 0,
      actionsExecutedTotal: 0,
      actionsSkippedGasTotal: 0,
      gasSkippedTotal: 0,
      errorsTotal: 0,
      rpcFailoversTotal: 0,
      lastCycleAt: null,
      lastTickDurationMs: null,
      actionsTotal: {},
      balances: {},
      lowBalance: false,
      rpcHealth: { evm: {}, solana: {} },
      pendingMarkets: { evm: 0, solana: 0 },
    };
  }
  const rawSnapshot =
    typeof registry.snapshot === "function" ? registry.snapshot() : registry;
  const snapshot = isPlainObject(rawSnapshot) ? rawSnapshot : {};
  return {
    cyclesTotal: Number(snapshot.cyclesTotal ?? 0),
    ticksTotal: Number(snapshot.ticksTotal ?? snapshot.cyclesTotal ?? 0),
    actionsExecutedTotal: Number(snapshot.actionsExecutedTotal ?? 0),
    actionsSkippedGasTotal: Number(snapshot.actionsSkippedGasTotal ?? 0),
    gasSkippedTotal: Number(snapshot.gasSkippedTotal ?? snapshot.actionsSkippedGasTotal ?? 0),
    errorsTotal: Number(snapshot.errorsTotal ?? 0),
    rpcFailoversTotal: Number(snapshot.rpcFailoversTotal ?? 0),
    lastCycleAt: snapshot.lastCycleAt ?? null,
    lastTickDurationMs:
      snapshot.lastTickDurationMs === null || snapshot.lastTickDurationMs === undefined
        ? null
        : Number(snapshot.lastTickDurationMs),
    actionsTotal: cloneJsonRecord(snapshot.actionsTotal),
    balances: cloneJsonRecord(snapshot.balances),
    lowBalance: Boolean(snapshot.lowBalance),
    rpcHealth: cloneJsonRecord(snapshot.rpcHealth),
    pendingMarkets: {
      evm: Number(snapshot.pendingMarkets?.evm ?? 0),
      solana: Number(snapshot.pendingMarkets?.solana ?? 0),
    },
  };
}

function renderKeeperPrometheusMetrics(registry) {
  const snapshot = snapshotKeeperMetrics(registry);
  const lastCycleSeconds =
    snapshot.lastCycleAt !== null && snapshot.lastCycleAt !== undefined
      ? Math.floor(Number(snapshot.lastCycleAt) / 1000)
      : 0;
  const lines = [
    "# HELP openbet_keeper_cycles_total Total keeper cycles completed",
    "# TYPE openbet_keeper_cycles_total counter",
    `openbet_keeper_cycles_total ${snapshot.cyclesTotal}`,
    "# HELP openbet_keeper_ticks_total Total keeper ticks processed",
    "# TYPE openbet_keeper_ticks_total counter",
    `openbet_keeper_ticks_total ${snapshot.ticksTotal}`,
    "# HELP openbet_keeper_actions_executed_total Total keeper actions broadcast",
    "# TYPE openbet_keeper_actions_executed_total counter",
    `openbet_keeper_actions_executed_total ${snapshot.actionsExecutedTotal}`,
    "# HELP openbet_keeper_actions_skipped_gas_total Total keeper actions skipped due to gas ceiling",
    "# TYPE openbet_keeper_actions_skipped_gas_total counter",
    `openbet_keeper_actions_skipped_gas_total ${snapshot.actionsSkippedGasTotal}`,
    "# HELP openbet_keeper_gas_skipped_total Total keeper actions skipped due to gas ceiling",
    "# TYPE openbet_keeper_gas_skipped_total counter",
    `openbet_keeper_gas_skipped_total ${snapshot.gasSkippedTotal}`,
    "# HELP openbet_keeper_rpc_failovers_total Total RPC failover attempts",
    "# TYPE openbet_keeper_rpc_failovers_total counter",
    `openbet_keeper_rpc_failovers_total ${snapshot.rpcFailoversTotal}`,
    "# HELP openbet_keeper_errors_total Total keeper RPC errors observed",
    "# TYPE openbet_keeper_errors_total counter",
    `openbet_keeper_errors_total ${snapshot.errorsTotal}`,
    "# HELP openbet_keeper_last_cycle_timestamp_seconds Unix timestamp of the last keeper cycle",
    "# TYPE openbet_keeper_last_cycle_timestamp_seconds gauge",
    `openbet_keeper_last_cycle_timestamp_seconds ${lastCycleSeconds}`,
    "# HELP openbet_keeper_actions_total Total keeper decisions by stack, action, and result",
    "# TYPE openbet_keeper_actions_total counter",
  ];
  const actionsTotal = snapshot.actionsTotal ?? {};
  for (const stack of Object.keys(actionsTotal).sort()) {
    const actions = isPlainObject(actionsTotal[stack]) ? actionsTotal[stack] : {};
    for (const action of Object.keys(actions).sort()) {
      const results = isPlainObject(actions[action]) ? actions[action] : {};
      for (const result of Object.keys(results).sort()) {
        lines.push(
          `openbet_keeper_actions_total{stack="${escapePrometheusLabel(stack)}",action="${escapePrometheusLabel(action)}",result="${escapePrometheusLabel(result)}"} ${Number(results[result]) || 0}`,
        );
      }
    }
  }
  lines.push(
    "# HELP openbet_keeper_balance_native Native signer balance by stack and network",
    "# TYPE openbet_keeper_balance_native gauge",
  );
  const balances = snapshot.balances ?? {};
  const balanceEntries = Object.entries(balances).sort(([a], [b]) => a.localeCompare(b));
  for (const [key, rawValue] of balanceEntries) {
    const separator = key.indexOf(":");
    const stack = separator >= 0 ? key.slice(0, separator) : key;
    const network = separator >= 0 ? key.slice(separator + 1) : "default";
    const numeric = Number(rawValue);
    lines.push(
      `openbet_keeper_balance_native{stack="${escapePrometheusLabel(stack)}",network="${escapePrometheusLabel(network)}"} ${Number.isFinite(numeric) ? numeric : 0}`,
    );
  }
  if (!balanceEntries.some(([key]) => key.startsWith("evm:"))) {
    lines.push(`openbet_keeper_balance_native{stack="evm",network="default"} 0`);
  }
  if (!balanceEntries.some(([key]) => key.startsWith("solana:"))) {
    lines.push(`openbet_keeper_balance_native{stack="solana",network="default"} 0`);
  }
  lines.push(
    "# HELP openbet_keeper_pending_markets Pending keeper markets by stack",
    "# TYPE openbet_keeper_pending_markets gauge",
    `openbet_keeper_pending_markets{stack="evm"} ${Number(snapshot.pendingMarkets?.evm ?? 0)}`,
    `openbet_keeper_pending_markets{stack="solana"} ${Number(snapshot.pendingMarkets?.solana ?? 0)}`,
    "",
  );
  return lines.join("\n");
}

export async function startKeeperMetricsServer({
  port = 0,
  host = "127.0.0.1",
  registry: providedRegistry = undefined,
  metricsRegistry = null,
} = {}) {
  const registry = providedRegistry ?? metricsRegistry ?? defaultKeeperMetricsRegistry;
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        const snapshot = snapshotKeeperMetrics(registry);
        const payload = JSON.stringify({
          ok: true,
          cyclesTotal: snapshot.cyclesTotal,
          actionsExecutedTotal: snapshot.actionsExecutedTotal,
          actionsSkippedGasTotal: snapshot.actionsSkippedGasTotal,
          errorsTotal: snapshot.errorsTotal,
          rpcFailoversTotal: snapshot.rpcFailoversTotal,
          lastCycleAt: snapshot.lastCycleAt,
          lastTickDurationMs: snapshot.lastTickDurationMs,
          balances: snapshot.balances,
          lowBalance: snapshot.lowBalance,
          rpcHealth: snapshot.rpcHealth,
        });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(payload),
          "Cache-Control": "no-store",
        });
        res.end(payload);
        return;
      }
      if (req.method === "GET" && url.pathname === "/metrics") {
        const body = renderKeeperPrometheusMetrics(registry);
        res.writeHead(200, {
          "Content-Type": "text/plain; version=0.0.4",
          "Content-Length": Buffer.byteLength(body),
          "Cache-Control": "no-store",
        });
        res.end(body);
        return;
      }
      const payload = JSON.stringify({ ok: false, error: "not_found" });
      res.writeHead(404, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(payload);
    } catch {
      if (!res.headersSent) {
        const payload = JSON.stringify({ ok: false, error: "bad_request" });
        res.writeHead(400, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(payload),
          "Cache-Control": "no-store",
        });
        res.end(payload);
      } else {
        try {
          res.end();
        } catch {
          // Ignore response teardown errors.
        }
      }
    }
  });

  const actualPort = await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(Number(port) || 0, host, () => {
      server.removeListener("error", onError);
      server.unref?.();
      const address = server.address();
      resolve(address && typeof address === "object" ? address.port : Number(port) || 0);
    });
  });

  return {
    server,
    registry,
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    close() {
      return new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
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

function collectUrlList(...sources) {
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
      push(value.rpcUrls ?? value.urls ?? value.rpcUrl ?? value.url ?? value.rpc ?? value.primary);
      push(value.rpcFallbacks ?? value.fallbackUrls ?? value.fallbackRpcUrls ?? value.fallbacks);
    }
  };
  for (const source of sources) push(source);
  return urls;
}

function normalizeFallbackMap(input) {
  const result = {};
  if (!input) return result;
  const set = (key, value) => {
    if (key === undefined || key === null) return;
    const urls = collectUrlList(value);
    if (urls.length > 0) result[String(key)] = urls;
  };
  if (Array.isArray(input)) {
    for (const entry of input) {
      if (!isPlainObject(entry)) continue;
      set(entry.chainId ?? entry.cluster ?? entry.key, entry);
    }
  } else if (isPlainObject(input)) {
    if (input.chainId !== undefined || input.cluster !== undefined) {
      set(input.chainId ?? input.cluster, input);
    } else {
      for (const [key, value] of Object.entries(input)) set(key, value);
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
    "order",
    "nativeRouter",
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
  const rpcFallbackMap = normalizeFallbackMap(
    config.evmRpcFallbacks ?? config.evmFallbacks ?? config.evmRpcFallbackUrls,
  );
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
    const rpcUrls = collectUrlList(entry.rpcUrls);
    const rpcUrl =
      entry.rpcUrl ?? entry.rpc ?? entry.url ?? rpcUrls[0] ?? rpcMap[key];
    if (!rpcUrl) continue;
    const fallbackContracts = deployments[key]?.contracts ?? {};
    const contracts = normalizeContracts(entry, fallbackContracts);
    if (!contracts.core && !contracts.pool && !contracts.order) continue;
    const maxRoundScan =
      entry.maxRoundScan ??
      entry.maxTouchScanRounds ??
      config.maxRoundScan ??
      config.maxTouchScanRounds ??
      64;
    const maxPhaseProbe = entry.maxPhaseProbe ?? config.maxPhaseProbe ?? 64;
    const rpcFallbacks = collectUrlList(
      entry.rpcFallbacks ??
        entry.fallbackUrls ??
        entry.fallbackRpcUrls ??
        (rpcUrls.length > 1 ? rpcUrls.slice(1) : undefined),
      rpcFallbackMap[key],
    ).filter((url) => url !== rpcUrl);
    chains.push({
      chainId,
      rpcUrl,
      rpcFallbacks,
      contracts,
      privateKey: entry.privateKey ?? config.privateKey ?? null,
      dryRun: entry.dryRun ?? config.dryRun,
      maxRoundScan,
      maxPhaseProbe,
      nowSec: entry.nowSec ?? entry.now,
      maxFeeGwei: entry.maxFeeGwei ?? config.maxFeeGwei ?? 50,
      maxPriorityFeeGwei: entry.maxPriorityFeeGwei ?? config.maxPriorityFeeGwei,
      urgentMaxFeeGwei: entry.urgentMaxFeeGwei ?? config.urgentMaxFeeGwei ?? 150,
      urgentWindowSeconds:
        entry.urgentWindowSeconds ?? config.urgentWindowSeconds ?? 1800,
      urgentPriorityMultiplier:
        entry.urgentPriorityMultiplier ?? config.urgentPriorityMultiplier ?? 2,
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
  const rpcFallbackMap = normalizeFallbackMap(
    config.solanaRpcFallbacks ?? config.solanaFallbacks ?? config.solanaRpcFallbackUrls,
  );
  const programMap = normalizeStringMap(
    config.solanaProgram ?? config.solanaPrograms ?? config.solanaProgramIds,
  );
  const keys = new Set([...Object.keys(entries), ...Object.keys(rpcMap), ...Object.keys(programMap)]);
  const clusters = [];
  for (const cluster of keys) {
    const entry = isPlainObject(entries[cluster]) ? entries[cluster] : {};
    const rpcUrls = collectUrlList(entry.rpcUrls);
    const rpcUrl = entry.rpcUrl ?? entry.rpc ?? entry.url ?? rpcUrls[0] ?? rpcMap[cluster];
    const programRaw = entry.programId ?? entry.program ?? programMap[cluster];
    if (!rpcUrl || !programRaw) continue;
    const programId = parseSolanaPubkey(programRaw);
    if (!programId) continue;
    const rpcFallbacks = collectUrlList(
      entry.rpcFallbacks ??
        entry.fallbackUrls ??
        entry.fallbackRpcUrls ??
        (rpcUrls.length > 1 ? rpcUrls.slice(1) : undefined),
      rpcFallbackMap[cluster],
    ).filter((url) => url !== rpcUrl);
    clusters.push({
      cluster,
      rpcUrl,
      rpcFallbacks,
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
      defaultMicroLamports:
        entry.defaultMicroLamports ?? config.defaultMicroLamports ?? 0,
      minPriorityMicroLamports:
        entry.minPriorityMicroLamports ?? config.minPriorityMicroLamports ?? 0,
      maxPriorityMicroLamports:
        entry.maxPriorityMicroLamports ?? config.maxPriorityMicroLamports ?? 1_000_000,
      computeUnitLimit: entry.computeUnitLimit ?? config.computeUnitLimit ?? null,
      urgentPriorityMultiplier:
        entry.urgentPriorityMultiplier ?? config.urgentPriorityMultiplier ?? 2,
      urgentWindowSeconds:
        entry.urgentWindowSeconds ?? config.urgentWindowSeconds ?? 1800,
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
  if (kind === "order") {
    if (action === "voidUnmatchedOrder") {
      return {
        to: contracts.order,
        data: encodeFunctionData({
          abi: OPENBET_ORDER_ABI,
          functionName: "voidUnmatchedOrder",
          args: [BigInt(marketId)],
        }),
      };
    }
    if (action === "triggerTimeoutVoid") {
      return {
        to: contracts.order,
        data: encodeFunctionData({
          abi: OPENBET_ORDER_ABI,
          functionName: "triggerTimeoutVoid",
          args: [BigInt(marketId)],
        }),
      };
    }
    if (action === "resolve") {
      return {
        to: contracts.order,
        data: encodeFunctionData({
          abi: OPENBET_ORDER_ABI,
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

function gweiToWei(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return 0n;
  return BigInt(Math.round(numeric * 1e9));
}

function weiToGweiString(wei) {
  const value = BigInt(wei);
  const whole = value / 1_000_000_000n;
  const fraction = (value % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function formatDecimalUnits(value, decimals) {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = absolute / base;
  const fraction = (absolute % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

function isUrgentDeadline(resolveDeadline, nowSec, windowSeconds) {
  if (resolveDeadline === null || resolveDeadline === undefined) return false;
  let deadline;
  try {
    deadline = BigInt(resolveDeadline);
  } catch {
    return false;
  }
  const now = BigInt(Math.floor(nowSec ?? Date.now() / 1000));
  const remaining = deadline - now;
  if (remaining < 0n) return false;
  return remaining <= BigInt(Math.max(0, Math.floor(Number(windowSeconds) || 0)));
}

function scaleBigIntByMultiplier(value, multiplier) {
  const numeric = Number(multiplier);
  if (!Number.isFinite(numeric) || numeric <= 0) return value;
  return (value * BigInt(Math.round(numeric * 1000))) / 1000n;
}

async function broadcastEvmTransaction(
  client,
  chainId,
  privateKey,
  transaction,
  feeOptions = {},
) {
  const account = privateKeyToAccount(privateKey);
  const nonce = await client.getTransactionCount(account.address, "pending");
  const gas = await client.estimateGas({
    from: account.address,
    to: transaction.to,
    data: transaction.data,
  });
  const gasPriceWei = await client.gasPrice();
  let priorityFeeWei = null;
  try {
    const rawPriority = await client.request("eth_maxPriorityFeePerGas", []);
    if (rawPriority !== undefined && rawPriority !== null) {
      priorityFeeWei = BigInt(rawPriority);
    }
  } catch {
    priorityFeeWei = null;
  }
  if (priorityFeeWei === null || priorityFeeWei < 0n) {
    priorityFeeWei = gasPriceWei < 1_000_000_000n ? gasPriceWei : 1_000_000_000n;
  }
  const urgent = Boolean(feeOptions.urgent);
  const urgentMultiplier = feeOptions.urgentPriorityMultiplier ?? 2;
  if (urgent) {
    priorityFeeWei = scaleBigIntByMultiplier(priorityFeeWei, urgentMultiplier);
  }
  if (
    feeOptions.maxPriorityFeeGwei !== undefined &&
    feeOptions.maxPriorityFeeGwei !== null &&
    feeOptions.maxPriorityFeeGwei !== ""
  ) {
    const priorityCapWei = gweiToWei(feeOptions.maxPriorityFeeGwei);
    if (priorityFeeWei > priorityCapWei) priorityFeeWei = priorityCapWei;
  }
  const maxFeePerGas = gasPriceWei + priorityFeeWei;
  const ceilingGwei = urgent ? feeOptions.urgentMaxFeeGwei ?? 150 : feeOptions.maxFeeGwei ?? 50;
  const ceilingWei = gweiToWei(ceilingGwei);
  if (maxFeePerGas > ceilingWei || gasPriceWei > ceilingWei) {
    return {
      skippedGasCeiling: true,
      maxFeePerGas: maxFeePerGas.toString(),
      maxPriorityFeePerGas: priorityFeeWei.toString(),
      gasPriceGwei: weiToGweiString(maxFeePerGas),
      gasCeilingGwei: String(ceilingGwei),
      urgent,
    };
  }
  const signed = await account.signTransaction({
    to: transaction.to,
    data: transaction.data,
    nonce,
    gas,
    chainId: Number(chainId),
    type: "eip1559",
    maxFeePerGas,
    maxPriorityFeePerGas: priorityFeeWei,
  });
  const txHash = await client.sendRawTransaction(signed);
  return {
    skippedGasCeiling: false,
    txHash,
    nonce,
    gas,
    maxFeePerGas: maxFeePerGas.toString(),
    maxPriorityFeePerGas: priorityFeeWei.toString(),
    gasPriceGwei: weiToGweiString(maxFeePerGas),
    gasCeilingGwei: String(ceilingGwei),
    urgent,
  };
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
  resolveDeadline = null,
  nowSec = null,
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
    const urgent = isUrgentDeadline(
      resolveDeadline,
      nowSec,
      chainCfg.urgentWindowSeconds ?? config.urgentWindowSeconds ?? 1800,
    );
    const broadcast = await broadcastEvmTransaction(
      client,
      chainCfg.chainId,
      privateKey,
      simulation,
      {
        urgent,
        maxFeeGwei: chainCfg.maxFeeGwei ?? config.maxFeeGwei ?? 50,
        maxPriorityFeeGwei: chainCfg.maxPriorityFeeGwei ?? config.maxPriorityFeeGwei,
        urgentMaxFeeGwei: chainCfg.urgentMaxFeeGwei ?? config.urgentMaxFeeGwei ?? 150,
        urgentPriorityMultiplier:
          chainCfg.urgentPriorityMultiplier ?? config.urgentPriorityMultiplier ?? 2,
      },
    );
    if (broadcast.skippedGasCeiling) {
      return {
        ...readyDecision,
        status: "skipped_gas_ceiling",
        reason: "gas_ceiling_exceeded",
        executed: false,
        gasPriceGwei: broadcast.gasPriceGwei,
        gasCeilingGwei: broadcast.gasCeilingGwei,
        urgent: broadcast.urgent,
      };
    }
    return {
      ...readyDecision,
      executed: true,
      txHash: broadcast.txHash,
      gasPriceGwei: broadcast.gasPriceGwei,
      maxFeePerGas: broadcast.maxFeePerGas,
      maxPriorityFeePerGas: broadcast.maxPriorityFeePerGas,
      gasCeilingGwei: broadcast.gasCeilingGwei,
      urgent: broadcast.urgent,
    };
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
    kind === "core"
      ? BigInt(market.lockedAt)
      : kind === "order"
        ? BigInt(market.fillCloseTime ?? market.fill_close_time ?? 0n)
        : BigInt(market.bettingCloseTime);
  const expiry = BigInt(market.expiry);
  const resolveDeadline = BigInt(market.resolveDeadline);
  const resolver = String(market.resolver).toLowerCase();
  const targetContract =
    kind === "core" ? contracts.core : kind === "pool" ? contracts.pool : contracts.order;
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
          contract: targetContract,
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
          contract: targetContract,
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
          contract: targetContract,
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
        contract: targetContract,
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
        args: [targetContract, BigInt(marketId)],
      });
    } catch (error) {
      return {
        kind: "decision",
        decision: {
          family: "evm",
          chainId: chainCfg.chainId,
          kind,
          marketId: String(marketId),
          contract: targetContract,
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
          contract: targetContract,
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
        contract: targetContract,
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
      contract: targetContract,
      resolver: decoded.kind,
      action: "resolve",
      status: "not_ready",
      reason: "unsupported_resolver",
    },
  };
}

async function evaluateEvmChain(chainCfg, config, fetchImpl) {
  const client = new EvmRpcPool({
    urls: [chainCfg.rpcUrl, ...(chainCfg.rpcFallbacks ?? [])],
    fetchImpl,
    timeoutMs: config.timeoutMs ?? 30_000,
    chainId: chainCfg.chainId,
    cooldownMs: Number.isFinite(config.rpcCooldownMs) ? config.rpcCooldownMs : undefined,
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

  let nextBetId = 1n;
  let nextPoolId = 1n;
  try {
    if (chainCfg.contracts.core) {
      nextBetId = BigInt(
        await client.readContract({
          address: chainCfg.contracts.core,
          abi: OPENBET_CORE_ABI,
          functionName: "nextBetId",
          args: [],
        }),
      );
    }
    if (chainCfg.contracts.pool) {
      nextPoolId = BigInt(
        await client.readContract({
          address: chainCfg.contracts.pool,
          abi: OPENBET_POOL_ABI,
          functionName: "nextPoolId",
          args: [],
        }),
      );
    }
  } catch (error) {
    return {
      chainId: chainCfg.chainId,
      dryRun: effectiveDryRun,
      rpcUrl: redactRpcUrl(chainCfg.rpcUrl),
      rpcHealth: client.getPoolHealth(),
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
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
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
        resolveDeadline: resolveDeadline.toString(),
        nowSec,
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
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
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
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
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
        resolveDeadline: resolveDeadline.toString(),
        nowSec,
      }),
    );
  }

  if (chainCfg.contracts.order) {
    let nextOrderId = 1n;
    try {
      nextOrderId = BigInt(
        await client.readContract({
          address: chainCfg.contracts.order,
          abi: OPENBET_ORDER_ABI,
          functionName: "nextOrderId",
          args: [],
        }),
      );
    } catch (error) {
      decisions.push({
        family: "evm",
        chainId: chainCfg.chainId,
        kind: "order",
        contract: chainCfg.contracts.order,
        action: "scan",
        status: isRevertLike(error) ? "not_ready" : "rpc_error",
        reason: "order_scan_failed",
        error: safeErrorMessage(error),
      });
    }
    for (let id = 1n; id < nextOrderId; id += 1n) {
      const marketId = id.toString();
      let order;
      try {
        order = await client.readContract({
          address: chainCfg.contracts.order,
          abi: OPENBET_ORDER_ABI,
          functionName: "getOrder",
          args: [id],
        });
      } catch (error) {
        decisions.push({
          family: "evm",
          chainId: chainCfg.chainId,
          kind: "order",
          marketId,
          contract: chainCfg.contracts.order,
          action: "evaluate",
          status: isRevertLike(error) ? "not_ready" : "rpc_error",
          reason: isRevertLike(error) ? "market_read_reverted" : "market_read_rpc_error",
        });
        continue;
      }
      const status = Number(order.status);
      if (status !== 1) continue; // OpenBetOrder.OrderStatus.OPEN
      const fillCloseTime = BigInt(order.fillCloseTime);
      const resolveDeadline = BigInt(order.resolveDeadline);
      const filledTakerStake = BigInt(order.filledTakerStake);

      if (BigInt(nowSec) > resolveDeadline) {
        const simulation = buildEvmSimulation(
          chainCfg.contracts,
          "order",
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
              kind: "order",
              marketId,
              contract: chainCfg.contracts.order,
              action: "triggerTimeoutVoid",
              reason: "resolve_deadline_passed",
            },
            simulation,
            dryRun: effectiveDryRun,
            resolveDeadline: resolveDeadline.toString(),
            nowSec,
          }),
        );
        continue;
      }

      if (BigInt(nowSec) >= fillCloseTime && filledTakerStake === 0n) {
        const simulation = buildEvmSimulation(
          chainCfg.contracts,
          "order",
          "voidUnmatchedOrder",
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
              kind: "order",
              marketId,
              contract: chainCfg.contracts.order,
              action: "voidUnmatchedOrder",
              reason: "unmatched_order",
            },
            simulation,
            dryRun: effectiveDryRun,
            resolveDeadline: resolveDeadline.toString(),
            nowSec,
          }),
        );
        continue;
      }

      if (BigInt(nowSec) < fillCloseTime) {
        decisions.push({
          family: "evm",
          chainId: chainCfg.chainId,
          kind: "order",
          marketId,
          contract: chainCfg.contracts.order,
          action: "resolve",
          status: "not_ready",
          reason: "filling_not_closed",
        });
        continue;
      }

      const resolverResult = await evaluateEvmMarketResolver({
        client,
        chainCfg,
        config,
        kind: "order",
        marketId,
        contracts: chainCfg.contracts,
        market: order,
        nowSec,
      });
      if (resolverResult.kind === "decision") {
        decisions.push(resolverResult.decision);
        continue;
      }
      const simulation = buildEvmSimulation(
        chainCfg.contracts,
        "order",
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
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
        }),
      );
    }
  }

  const balances = {};
  const rawPrivateKey = chainCfg.privateKey ?? config.privateKey ?? null;
  if (rawPrivateKey) {
    try {
      const signer = privateKeyToAccount(rawPrivateKey);
      const hexBalance = await client.request("eth_getBalance", [signer.address, "latest"]);
      balances[`evm:${chainCfg.chainId}`] = formatDecimalUnits(BigInt(hexBalance), 18);
    } catch {
      // Balance observability is best effort and must never fail a cycle.
    }
  }
  return {
    chainId: chainCfg.chainId,
    dryRun: effectiveDryRun,
    rpcUrl: redactRpcUrl(chainCfg.rpcUrl),
    rpcHealth: client.getPoolHealth(),
    balances,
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
    orders: [],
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
      } else if (header === bytesToHex(ORDER_DISCRIMINATOR)) {
        result.orders.push({ address: entry.pubkey, account: decodeOrderAccount(entry.data) });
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
    kind === "core"
      ? BigInt(market.lockedAt)
      : kind === "order"
        ? BigInt(market.fillCloseTime ?? market.fill_close_time ?? 0n)
        : BigInt(market.bettingCloseTime);
  const action =
    kind === "core" ? "ResolveBet" : kind === "pool" ? "ResolvePool" : "ResolveOrder";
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
        action,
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
        action,
        proofAccount: touchUpdate.address,
        outcomeOrFlag: 1,
        decisionBase: {
          family: "solana",
          cluster: clusterCfg.cluster,
          programId: clusterCfg.programId,
          kind,
          marketId: marketAddress,
          action,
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
          action,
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
          action,
          resolver: "pyth",
          status: "touch_scan_truncated",
          reason: "price_history_coverage_incomplete",
        },
      };
    }
    return {
      kind: "candidate",
      action,
      proofAccount: marketAddress,
      outcomeOrFlag: 0,
      decisionBase: {
        family: "solana",
        cluster: clusterCfg.cluster,
        programId: clusterCfg.programId,
        kind,
        marketId: marketAddress,
        action,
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
        action,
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
        action,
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
    action,
    proofAccount: anchor.address,
    outcomeOrFlag: outcome,
    decisionBase: {
      family: "solana",
      cluster: clusterCfg.cluster,
      programId: clusterCfg.programId,
      kind,
      marketId: marketAddress,
      action,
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
  const action =
    kind === "core" ? "ResolveBet" : kind === "pool" ? "ResolvePool" : "ResolveOrder";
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
        action,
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
      action,
      proofAccount: entry.address,
      outcomeOrFlag: state.proposedOutcome,
      decisionBase: {
        family: "solana",
        cluster: clusterCfg.cluster,
        programId: clusterCfg.programId,
        kind,
        marketId: marketAddress,
        action,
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
      action,
      proofAccount: entry.address,
      outcomeOrFlag: state.finalOutcome,
      decisionBase: {
        family: "solana",
        cluster: clusterCfg.cluster,
        programId: clusterCfg.programId,
        kind,
        marketId: marketAddress,
        action,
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
      action,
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
  if (action === "VoidUnmatchedOrder") {
    return buildVoidUnmatchedOrderInstruction({ programId, order: marketAddress });
  }
  if (action === "ResolveOrder") {
    return buildResolveOrderInstruction({
      programId,
      order: marketAddress,
      proof: proofAccount,
      outcomeOrFlag,
    });
  }
  if (action === "TriggerTimeoutVoidOrder") {
    return buildTriggerTimeoutVoidOrderInstruction({ programId, order: marketAddress });
  }
  throw new Error(`Unsupported Solana keeper action: ${action}`);
}

async function computeSolanaPriorityFee({
  client,
  clusterCfg,
  config,
  marketAddress,
  nowSec,
  resolveDeadline,
}) {
  const min = BigInt(clusterCfg.minPriorityMicroLamports ?? config.minPriorityMicroLamports ?? 0);
  const max = BigInt(clusterCfg.maxPriorityMicroLamports ?? config.maxPriorityMicroLamports ?? 1_000_000);
  let fee = 0n;
  try {
    fee = BigInt(clusterCfg.defaultMicroLamports ?? config.defaultMicroLamports ?? 0);
  } catch {
    fee = 0n;
  }
  try {
    if (typeof client.getRecentPrioritizationFees === "function") {
      const recent = await client.getRecentPrioritizationFees([marketAddress]);
      const values = (Array.isArray(recent) ? recent : [])
        .map((entry) => {
          try {
            return BigInt(entry?.prioritizationFee ?? entry ?? 0);
          } catch {
            return 0n;
          }
        })
        .filter((value) => value >= 0n)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (values.length > 0) {
        const middle = Math.floor(values.length / 2);
        fee = values.length % 2 === 1 ? values[middle] : (values[middle - 1] + values[middle]) / 2n;
      }
    }
  } catch {
    // Fall back to the configured default when the RPC does not support
    // getRecentPrioritizationFees.
  }
  if (fee < min) fee = min;
  if (fee > max) fee = max;
  const urgent = isUrgentDeadline(
    resolveDeadline,
    nowSec,
    clusterCfg.urgentWindowSeconds ?? config.urgentWindowSeconds ?? 1800,
  );
  if (urgent) {
    fee = scaleBigIntByMultiplier(
      fee,
      clusterCfg.urgentPriorityMultiplier ?? config.urgentPriorityMultiplier ?? 2,
    );
    if (fee > max) fee = max;
  }
  return { feeMicroLamports: fee, urgent };
}

async function finalizeSolanaDecision({
  client,
  clusterCfg,
  config,
  decision,
  instruction,
  dryRun,
  resolveDeadline = null,
  nowSec = null,
}) {
  let priorityFeeMicroLamports = 0n;
  let urgent = false;
  try {
    const feeInfo = await computeSolanaPriorityFee({
      client,
      clusterCfg,
      config,
      marketAddress: decision.marketId,
      nowSec,
      resolveDeadline,
    });
    priorityFeeMicroLamports = feeInfo.feeMicroLamports;
    urgent = feeInfo.urgent;
  } catch {
    priorityFeeMicroLamports = 0n;
  }
  const computeUnitLimit = clusterCfg.computeUnitLimit ?? config.computeUnitLimit ?? null;
  const computeBudgetInstructions = [];
  if (computeUnitLimit !== null && computeUnitLimit !== undefined) {
    computeBudgetInstructions.push(buildSetComputeUnitLimitInstruction(Number(computeUnitLimit)));
  }
  if (priorityFeeMicroLamports > 0n) {
    computeBudgetInstructions.push(buildSetComputeUnitPriceInstruction(priorityFeeMicroLamports));
  }
  const ready = {
    ...decision,
    status: "ready",
    instructionDataHex: bytesToHex(instruction.data),
    accountKeys: instruction.keys.map((key) => ({
      pubkey: key.pubkey,
      isSigner: Boolean(key.isSigner),
      isWritable: Boolean(key.isWritable),
    })),
    priorityFeeMicroLamports: priorityFeeMicroLamports.toString(),
    urgent,
    computeBudget: {
      computeUnitLimit: computeUnitLimit === null || computeUnitLimit === undefined ? null : Number(computeUnitLimit),
      priorityFeeMicroLamports: priorityFeeMicroLamports.toString(),
      urgent,
      prependedInstructions: computeBudgetInstructions.length,
    },
    executed: false,
  };
  const secretKey = clusterCfg.secretKey ?? config.solanaSecretKey ?? null;
  if (dryRun || !secretKey) return ready;
  try {
    const { txSignature } = await broadcastSolanaInstructions(
      client,
      secretKey,
      clusterCfg.programId,
      [...computeBudgetInstructions, instruction],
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
  const client = new SolanaRpcPool({
    urls: [clusterCfg.rpcUrl, ...(clusterCfg.rpcFallbacks ?? [])],
    fetchImpl,
    timeoutMs: config.timeoutMs ?? 30_000,
    cooldownMs: Number.isFinite(config.rpcCooldownMs) ? config.rpcCooldownMs : undefined,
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
      rpcHealth: client.getPoolHealth(),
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

  const needsPyth = [...decoded.bets, ...decoded.pools, ...decoded.orders].some(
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
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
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
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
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
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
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
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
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
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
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
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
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
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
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

  for (const orderEntry of decoded.orders) {
    const order = orderEntry.account;
    if (order.status !== "Open") continue;
    const marketAddress = orderEntry.address;
    const fillCloseTime = order.fillCloseTime;
    const resolveDeadline = order.resolveDeadline;
    const filledTakerStake = order.filledTakerStake;

    if (BigInt(nowSec) > resolveDeadline) {
      const instruction = buildSolanaInstructionForDecision({
        programId: clusterCfg.programId,
        kind: "order",
        marketAddress,
        action: "TriggerTimeoutVoidOrder",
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
            kind: "order",
            marketId: marketAddress,
            action: "TriggerTimeoutVoidOrder",
            reason: "resolve_deadline_passed",
          },
          instruction,
          dryRun: effectiveDryRun,
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
        }),
      );
      continue;
    }

    if (BigInt(nowSec) >= fillCloseTime && filledTakerStake === 0n) {
      const instruction = buildSolanaInstructionForDecision({
        programId: clusterCfg.programId,
        kind: "order",
        marketAddress,
        action: "VoidUnmatchedOrder",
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
            kind: "order",
            marketId: marketAddress,
            action: "VoidUnmatchedOrder",
            reason: "unmatched_order",
          },
          instruction,
          dryRun: effectiveDryRun,
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
        }),
      );
      continue;
    }

    if (BigInt(nowSec) < fillCloseTime) {
      decisions.push({
        family: "solana",
        cluster: clusterCfg.cluster,
        programId: clusterCfg.programId,
        kind: "order",
        marketId: marketAddress,
        action: "ResolveOrder",
        status: "not_ready",
        reason: "filling_not_closed",
      });
      continue;
    }

    if (order.resolver.kind === "OptimisticBond") {
      const result = evaluateOptimisticSolanaMarket({
        clusterCfg,
        kind: "order",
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
        kind: "order",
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
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
        }),
      );
      continue;
    }

    if (order.resolver.kind === "PythPrice") {
      const result = await evaluatePythMarket({
        client,
        clusterCfg,
        config,
        fetchImpl,
        kind: "order",
        marketAddress,
        market: order,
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
        kind: "order",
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
          resolveDeadline: resolveDeadline.toString(),
          nowSec,
        }),
      );
      continue;
    }

    decisions.push({
      family: "solana",
      cluster: clusterCfg.cluster,
      programId: clusterCfg.programId,
      kind: "order",
      marketId: marketAddress,
      action: "ResolveOrder",
      status: "not_ready",
      reason: "unsupported_resolver",
    });
  }

  const balances = {};
  const rawSecretKey = clusterCfg.secretKey ?? config.solanaSecretKey ?? null;
  if (rawSecretKey) {
    try {
      const material = decodeSecretKeyMaterial(rawSecretKey);
      const balanceResult = await client.request("getBalance", [material.publicKey]);
      const lamportsValue =
        balanceResult && typeof balanceResult === "object" && "value" in balanceResult
          ? balanceResult.value
          : balanceResult;
      balances[`solana:${clusterCfg.cluster}`] = formatDecimalUnits(BigInt(lamportsValue ?? 0), 9);
    } catch {
      // Balance observability is best effort and must never fail a cycle.
    }
  }
  return {
    cluster: clusterCfg.cluster,
    programId: clusterCfg.programId,
    dryRun: effectiveDryRun,
    rpcUrl: redactRpcUrl(clusterCfg.rpcUrl),
    rpcHealth: client.getPoolHealth(),
    balances,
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
    const tickStartedAt = Date.now();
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
    const rpcFailovers =
      evm.reduce((sum, group) => sum + Number(group?.rpcHealth?.failoversTotal ?? 0), 0) +
      solana.reduce((sum, group) => sum + Number(group?.rpcHealth?.failoversTotal ?? 0), 0);
    const actionsExecuted = decisions.filter((decision) => decision?.executed === true).length;
    const actionsSkippedGas = decisions.filter(
      (decision) => decision?.status === "skipped_gas_ceiling",
    ).length;
    const errors = decisions.filter((decision) => decision?.status === "rpc_error").length;
    const registry = config.metricsRegistry ?? config.registry ?? defaultKeeperMetricsRegistry;
    const stackOf = (decision) =>
      decision?.family === "solana"
        ? "solana"
        : decision?.family === "evm"
          ? "evm"
          : String(decision?.family ?? "unknown");
    bumpRegistryCounter(registry, "cyclesTotal", 1);
    bumpRegistryCounter(registry, "ticksTotal", 1);
    bumpRegistryCounter(registry, "actionsExecutedTotal", actionsExecuted);
    bumpRegistryCounter(registry, "actionsSkippedGasTotal", actionsSkippedGas);
    bumpRegistryCounter(registry, "gasSkippedTotal", actionsSkippedGas);
    bumpRegistryCounter(registry, "errorsTotal", errors);
    bumpRegistryCounter(registry, "rpcFailoversTotal", rpcFailovers);
    for (const decision of decisions) {
      const action = typeof decision?.action === "string" ? decision.action : "unknown";
      const result =
        typeof decision?.status === "string"
          ? decision.status
          : decision?.executed === true
            ? "executed"
            : "unknown";
      bumpActionCounter(registry, stackOf(decision), action, result, 1);
    }
    const pendingMarkets = { evm: new Set(), solana: new Set() };
    for (const decision of decisions) {
      const stack = stackOf(decision);
      if (stack !== "evm" && stack !== "solana") continue;
      if (!["core", "pool", "order"].includes(decision?.kind)) continue;
      if (decision?.executed === true) continue;
      pendingMarkets[stack].add(`${decision.kind}:${decision.marketId}`);
    }
    const balances = {};
    for (const group of evm) {
      if (isPlainObject(group?.balances)) Object.assign(balances, group.balances);
    }
    for (const group of solana) {
      if (isPlainObject(group?.balances)) Object.assign(balances, group.balances);
    }
    const rpcHealth = { evm: {}, solana: {} };
    for (const group of evm) {
      if (group?.chainId !== undefined) {
        rpcHealth.evm[String(group.chainId)] = group.rpcHealth ?? null;
      }
    }
    for (const group of solana) {
      if (group?.cluster !== undefined) {
        rpcHealth.solana[String(group.cluster)] = group.rpcHealth ?? null;
      }
    }
    const previousBalances = isPlainObject(registry.balances) ? registry.balances : {};
    const mergedBalances = { ...previousBalances, ...balances };
    const previousRpcHealth = isPlainObject(registry.rpcHealth)
      ? registry.rpcHealth
      : { evm: {}, solana: {} };
    const mergedRpcHealth = {
      evm: {
        ...(isPlainObject(previousRpcHealth.evm) ? previousRpcHealth.evm : {}),
        ...rpcHealth.evm,
      },
      solana: {
        ...(isPlainObject(previousRpcHealth.solana) ? previousRpcHealth.solana : {}),
        ...rpcHealth.solana,
      },
    };
    const lowBalanceThresholdRaw = Number(
      config.lowBalanceThreshold ?? config.minBalanceNative ?? 0,
    );
    const lowBalanceThreshold = Number.isFinite(lowBalanceThresholdRaw)
      ? lowBalanceThresholdRaw
      : 0;
    const lowBalance = Object.values(mergedBalances).some((value) => {
      const numeric = Number(value);
      return Number.isFinite(numeric) && numeric <= lowBalanceThreshold;
    });
    registry.balances = mergedBalances;
    registry.rpcHealth = mergedRpcHealth;
    registry.pendingMarkets = {
      evm: pendingMarkets.evm.size,
      solana: pendingMarkets.solana.size,
    };
    registry.lowBalance = lowBalance;
    registry.lastTickDurationMs = Date.now() - tickStartedAt;
    registry.lastCycleAt = Date.now();
    return {
      ok: true,
      dryRun: effectiveDryRun,
      evm,
      solana,
      decisions,
      rpcFailovers,
      metrics: snapshotKeeperMetrics(registry),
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
    "  --evm-rpc-fallbacks <chainId=urls>  Comma-separated fallback EVM RPC URLs (repeatable)",
    "  --evm-deployment <path>             Deployment manifest/registry JSON path (repeatable)",
    "  --solana-rpc <cluster=url>          Configure a Solana RPC (repeatable)",
    "  --solana-rpc-fallbacks <cluster=urls> Comma-separated fallback Solana RPC URLs (repeatable)",
    "  --solana-program <cluster=programId> Configure an OpenBet Solana program id (repeatable)",
    "  --private-key <0x...>               EVM keeper key (omit to run dry-run)",
    "  --solana-secret-key <key>           Solana fee-payer key (omit to run dry-run)",
    "  --max-fee-gwei <gwei>               Normal EVM max fee ceiling (default: 50; env: KEEPER_MAX_FEE_GWEI)",
    "  --max-priority-fee-gwei <gwei>      EVM EIP-1559 maxPriorityFeePerGas cap (env: KEEPER_MAX_PRIORITY_FEE_GWEI)",
    "  --urgent-max-fee-gwei <gwei>        Urgent EVM max fee ceiling (default: 150)",
    "  --urgent-window-seconds <seconds>   Deadline window for urgent fees (default: 1800)",
    "  --urgent-priority-multiplier <n>    Urgent priority fee multiplier (default: 2)",
    "  --default-micro-lamports <n>        Fallback Solana priority fee (default: 0)",
    "  --min-priority-micro-lamports <n>   Solana priority fee floor (default: 0)",
    "  --max-priority-micro-lamports <n>   Solana priority fee cap (default: 1000000; env: KEEPER_SOLANA_MAX_PRIORITY_MICRO_LAMPORTS / KEEPER_MAX_PRIORITY_MICRO_LAMPORTS)",
    "  --solana-max-priority-micro-lamports <n> Alias for --max-priority-micro-lamports",
    "  --compute-unit-limit <n>            Optional Solana ComputeBudget limit instruction",
    "  --metrics-port <port>               Serve keeper /health and /metrics on HTTP (env: KEEPER_METRICS_PORT)",
    "  --metrics-host <host>               Metrics bind host (default: 127.0.0.1)",
    "  --hermes-url <url>                  Optional Pyth Hermes v2 base URL",
    "  --now <unixSeconds>                 Override wall/chain clock for deterministic runs",
    "  -h, --help                          Show this help",
  ].join("\n");
}

export function parseKeeperCliArgs(argv) {
  const envInterval = Number(process.env.KEEPER_INTERVAL_MS ?? 15_000);
  const readEnvNumber = (name) => {
    const raw = process.env[name];
    if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
    const numeric = Number(raw);
    return Number.isFinite(numeric) ? numeric : undefined;
  };
  const envMaxFeeGwei = readEnvNumber("KEEPER_MAX_FEE_GWEI");
  const envMaxPriorityFeeGwei = readEnvNumber("KEEPER_MAX_PRIORITY_FEE_GWEI");
  const envMaxPriorityMicroLamports =
    readEnvNumber("KEEPER_SOLANA_MAX_PRIORITY_MICRO_LAMPORTS") ??
    readEnvNumber("KEEPER_MAX_PRIORITY_MICRO_LAMPORTS");
  const envMetricsPort = readEnvNumber("KEEPER_METRICS_PORT");
  const options = {
    once: false,
    loop: false,
    intervalMs: Number.isFinite(envInterval) ? envInterval : 15_000,
    dryRun: process.env.KEEPER_DRY_RUN === "true" || process.env.KEEPER_DRY_RUN === "1",
    lockFile: process.env.KEEPER_LOCK_FILE || undefined,
    evmRpc: {},
    evmRpcFallbacks: {},
    evmDeployment: [],
    solanaRpc: {},
    solanaRpcFallbacks: {},
    solanaProgram: {},
    ...(envMaxFeeGwei !== undefined ? { maxFeeGwei: envMaxFeeGwei } : {}),
    ...(envMaxPriorityFeeGwei !== undefined ? { maxPriorityFeeGwei: envMaxPriorityFeeGwei } : {}),
    ...(envMaxPriorityMicroLamports !== undefined
      ? { maxPriorityMicroLamports: envMaxPriorityMicroLamports }
      : {}),
    ...(envMetricsPort !== undefined ? { metricsPort: envMetricsPort } : {}),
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
      "--max-fee-gwei": "maxFeeGwei",
      "--max-priority-fee-gwei": "maxPriorityFeeGwei",
      "--urgent-max-fee-gwei": "urgentMaxFeeGwei",
      "--urgent-window-seconds": "urgentWindowSeconds",
      "--urgent-priority-multiplier": "urgentPriorityMultiplier",
      "--default-micro-lamports": "defaultMicroLamports",
      "--min-priority-micro-lamports": "minPriorityMicroLamports",
      "--max-priority-micro-lamports": "maxPriorityMicroLamports",
      "--solana-max-priority-micro-lamports": "maxPriorityMicroLamports",
      "--compute-unit-limit": "computeUnitLimit",
      "--metrics-port": "metricsPort",
      "--metrics-host": "metricsHost",
    };
    if (valueFlags[arg]) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      const key = valueFlags[arg];
      if (key === "evmDeployment") options.evmDeployment.push(value);
      else if (
        [
          "intervalMs",
          "nowSec",
          "maxFeeGwei",
          "maxPriorityFeeGwei",
          "urgentMaxFeeGwei",
          "urgentWindowSeconds",
          "urgentPriorityMultiplier",
          "defaultMicroLamports",
          "minPriorityMicroLamports",
          "maxPriorityMicroLamports",
          "computeUnitLimit",
          "metricsPort",
        ].includes(key)
      ) {
        options[key] = Number(value);
      } else options[key] = value;
      i += 1;
      continue;
    }
    if (
      arg === "--evm-rpc" ||
      arg === "--evm-rpc-fallbacks" ||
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
            : arg === "--solana-rpc"
              ? options.solanaRpc
              : arg === "--solana-rpc-fallbacks"
                ? options.solanaRpcFallbacks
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
    ...(cli.maxFeeGwei !== undefined ? { maxFeeGwei: cli.maxFeeGwei } : {}),
    ...(cli.maxPriorityFeeGwei !== undefined
      ? { maxPriorityFeeGwei: cli.maxPriorityFeeGwei }
      : {}),
    ...(cli.urgentMaxFeeGwei !== undefined ? { urgentMaxFeeGwei: cli.urgentMaxFeeGwei } : {}),
    ...(cli.urgentWindowSeconds !== undefined ? { urgentWindowSeconds: cli.urgentWindowSeconds } : {}),
    ...(cli.urgentPriorityMultiplier !== undefined
      ? { urgentPriorityMultiplier: cli.urgentPriorityMultiplier }
      : {}),
    ...(cli.defaultMicroLamports !== undefined
      ? { defaultMicroLamports: cli.defaultMicroLamports }
      : {}),
    ...(cli.minPriorityMicroLamports !== undefined
      ? { minPriorityMicroLamports: cli.minPriorityMicroLamports }
      : {}),
    ...(cli.maxPriorityMicroLamports !== undefined
      ? { maxPriorityMicroLamports: cli.maxPriorityMicroLamports }
      : {}),
    ...(cli.computeUnitLimit !== undefined ? { computeUnitLimit: cli.computeUnitLimit } : {}),
    evmRpc: { ...(config.evmRpc ?? {}), ...cli.evmRpc },
    evmRpcFallbacks: { ...(config.evmRpcFallbacks ?? {}), ...cli.evmRpcFallbacks },
    solanaRpc: { ...(config.solanaRpc ?? {}), ...cli.solanaRpc },
    solanaRpcFallbacks: { ...(config.solanaRpcFallbacks ?? {}), ...cli.solanaRpcFallbacks },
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

  let metricsServer = null;
  if (cli.metricsPort !== undefined) {
    metricsServer = await startKeeperMetricsServer({
      port: cli.metricsPort,
      host: cli.metricsHost ?? "127.0.0.1",
    });
    console.error(`OpenBet keeper metrics listening on ${metricsServer.url}`);
  }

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
