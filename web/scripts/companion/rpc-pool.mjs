/**
 * Multi-endpoint JSON-RPC pools with automatic failover, endpoint cooldowns,
 * redacted diagnostics, and health metrics for EVM and Solana.
 */

import { decodeFunctionResult, encodeFunctionData } from "viem";

import { EvmJsonRpcClient, EvmRpcError, redactRpcUrl } from "../lib/rpc.mjs";
import {
  SYSVAR_CLOCK_ID,
  SolanaRpcClient,
  SolanaRpcError,
  decodeAccountValue,
  parseSolanaPubkey,
  readI64LE,
} from "../lib/solana-wire.mjs";

const DEFAULT_COOLDOWN_MS = 1500;

function normalizeUrlList(input) {
  const result = [];
  const push = (value) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed) return;
    if (!result.includes(trimmed)) result.push(trimmed);
  };
  const pushMany = (value) => {
    if (typeof value === "string") {
      // Allow comma-separated fallback lists in CLI/env configuration.
      if (value.includes(",")) {
        for (const part of value.split(",")) push(part);
      } else {
        push(value);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) pushMany(item);
    }
  };
  if (typeof input === "string" || Array.isArray(input)) {
    pushMany(input);
  } else if (input && typeof input === "object") {
    pushMany(input.urls ?? input.rpcUrls ?? input.endpoints);
    push(input.primary ?? input.rpcUrl ?? input.url);
    pushMany(input.fallbacks ?? input.fallbackUrls ?? input.rpcFallbacks ?? input.fallbackRpcUrls);
  }
  return result;
}

function isFailoverStatusMessage(message) {
  return /HTTP (?:5\d\d|429)\b|transport error|timeout|timed out|aborted|abort|fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(
    message,
  );
}

function isEvmFailoverError(error) {
  if (!error) return false;
  const code = error.rpcError?.code ?? error.code ?? null;
  if (code === -32005 || code === 429) return true;
  const message = `${String(error.message ?? "")} ${String(error.rpcError?.message ?? "")}`;
  if (isFailoverStatusMessage(message)) return true;
  if (code === null && error instanceof EvmRpcError) return true;
  return false;
}

function isSolanaFailoverError(error) {
  if (!error) return false;
  const code = error.rpcError?.code ?? error.code ?? null;
  if (code === -32005 || code === 429) return true;
  const message = `${String(error.message ?? "")} ${String(error.rpcError?.message ?? "")}`;
  if (isFailoverStatusMessage(message)) return true;
  if (code === null && error instanceof SolanaRpcError) return true;
  return false;
}

function createEndpointState(url, index) {
  return {
    url,
    index,
    failures: 0,
    successes: 0,
    lastError: null,
    lastSuccessAt: null,
    cooldownUntil: 0,
    requests: 0,
  };
}

class BaseRpcPool {
  constructor(endpointFactory, healthLabel) {
    this.endpoints = [];
    this.healthLabel = healthLabel;
    this.failoversTotal = 0;
    this.requestsTotal = 0;
    this.errorsTotal = 0;
    this.lastFailoverAt = null;
    this._endpointFactory = endpointFactory;
  }

  _seedUrls(urls) {
    for (const url of urls) {
      const index = this.endpoints.length;
      this.endpoints.push({
        ...createEndpointState(url, index),
        client: this._endpointFactory(url),
      });
    }
  }

  _orderedEndpoints() {
    const now = Date.now();
    const ready = [];
    const cooling = [];
    for (const endpoint of this.endpoints) {
      if (endpoint.cooldownUntil <= now) ready.push(endpoint);
      else cooling.push(endpoint);
    }
    cooling.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    return [...ready, ...cooling];
  }

  _recordSuccess(endpoint) {
    endpoint.failures = 0;
    endpoint.lastError = null;
    endpoint.cooldownUntil = 0;
    endpoint.lastSuccessAt = Date.now();
    endpoint.successes += 1;
  }

  _recordFailure(endpoint, error, cooldownMs) {
    endpoint.failures += 1;
    endpoint.lastError = error?.message ? String(error.message).slice(0, 300) : "unknown error";
    endpoint.cooldownUntil = Date.now() + cooldownMs;
  }

  _selectActiveUrl() {
    const now = Date.now();
    let active = null;
    let bestSuccess = -1;
    for (const endpoint of this.endpoints) {
      if (endpoint.lastSuccessAt !== null && endpoint.lastSuccessAt >= bestSuccess) {
        if (endpoint.cooldownUntil <= now) {
          bestSuccess = endpoint.lastSuccessAt;
          active = endpoint;
        }
      }
    }
    if (active) return active.url;
    return this.endpoints.find((endpoint) => endpoint.cooldownUntil <= now)?.url ?? this.endpoints[0]?.url ?? null;
  }

  getPoolHealth() {
    const now = Date.now();
    const activeUrl = this._selectActiveUrl();
    return {
      service: this.healthLabel,
      failoversTotal: this.failoversTotal,
      requestsTotal: this.requestsTotal,
      errorsTotal: this.errorsTotal,
      lastFailoverAt: this.lastFailoverAt,
      activeEndpoint: activeUrl ? redactRpcUrl(activeUrl) : null,
      endpoints: this.endpoints.map((endpoint) => ({
        url: redactRpcUrl(endpoint.url),
        healthy: endpoint.cooldownUntil <= now,
        inCooldown: endpoint.cooldownUntil > now,
        cooldownUntil: endpoint.cooldownUntil > now ? endpoint.cooldownUntil : null,
        failures: endpoint.failures,
        successes: endpoint.successes,
        requests: endpoint.requests,
        lastError: endpoint.lastError,
        lastSuccessAt: endpoint.lastSuccessAt,
      })),
    };
  }
}

export class EvmRpcPool extends BaseRpcPool {
  constructor(arg, options = {}) {
    let urls;
    let opts = { ...options };
    if (typeof arg === "string" || Array.isArray(arg)) {
      urls = normalizeUrlList(arg);
      for (const extra of normalizeUrlList(opts)) {
        if (!urls.includes(extra)) urls.push(extra);
      }
    } else if (arg && typeof arg === "object") {
      opts = { ...arg, ...options };
      urls = normalizeUrlList(opts);
    }
    if (!urls || urls.length === 0) {
      throw new EvmRpcError("EvmRpcPool requires at least one non-empty RPC URL");
    }
    const fetchImpl = opts.fetchImpl ?? opts.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new EvmRpcError("No fetch implementation available for EVM JSON-RPC pool");
    }
    const timeoutMs = opts.timeoutMs ?? 30_000;
    super(
      (url) => new EvmJsonRpcClient({ url, fetchImpl, timeoutMs }),
      opts.healthLabel ?? "evm-rpc-pool",
    );
    this.timeoutMs = timeoutMs;
    this.cooldownMs =
      Number.isFinite(opts.cooldownMs) && opts.cooldownMs >= 0
        ? opts.cooldownMs
        : DEFAULT_COOLDOWN_MS;
    this.chainId = opts.chainId ?? null;
    this._seedUrls(urls);
  }

  get url() {
    return this._selectActiveUrl();
  }

  async request(method, params) {
    let lastError = null;
    let attempted = 0;
    const candidates = this._orderedEndpoints();
    for (let i = 0; i < candidates.length; i += 1) {
      const endpoint = candidates[i];
      endpoint.requests += 1;
      this.requestsTotal += 1;
      attempted += 1;
      try {
        const result = await endpoint.client.request(method, params);
        this._recordSuccess(endpoint);
        return result;
      } catch (error) {
        lastError = error;
        if (!isEvmFailoverError(error)) {
          this._recordSuccess(endpoint);
          this.errorsTotal += 1;
          throw error;
        }
        this._recordFailure(endpoint, error, this.cooldownMs);
        this.errorsTotal += 1;
        const hasNext = i < candidates.length - 1;
        if (hasNext) {
          this.failoversTotal += 1;
          this.lastFailoverAt = Date.now();
        }
      }
    }
    if (lastError) throw lastError;
    throw new EvmRpcError(`EVM RPC pool has no endpoints available for ${method}`);
  }

  async getChainId() {
    const result = await this.request("eth_chainId", []);
    return Number(BigInt(result));
  }

  async ethCall(transaction, blockTag = "latest") {
    return this.request("eth_call", [transaction, blockTag]);
  }

  async call(to, data, options = {}) {
    const tx = { to, data };
    if (options.from) tx.from = options.from;
    if (options.value !== undefined) tx.value = options.value;
    const result = await this.ethCall(tx, options.blockTag ?? "latest");
    if (typeof result !== "string" || !result.startsWith("0x")) {
      throw new EvmRpcError(`eth_call returned malformed result for ${to}`);
    }
    return result;
  }

  async readContract({ address, abi, functionName, args = [], blockTag = "latest", from }) {
    const data = encodeFunctionData({ abi, functionName, args });
    const raw = await this.call(address, data, { blockTag, from });
    const fnAbi = abi.find((item) => item.type === "function" && item.name === functionName);
    if (!fnAbi) throw new EvmRpcError(`Unknown ABI function: ${functionName}`);
    if (!fnAbi.outputs || fnAbi.outputs.length === 0) {
      if (raw === "0x" || raw === "") return undefined;
      return decodeFunctionResult({ abi, functionName, data: raw });
    }
    if (raw === "0x" || raw === "") {
      throw new EvmRpcError(`eth_call returned empty data for ${functionName}`);
    }
    return decodeFunctionResult({ abi, functionName, data: raw });
  }

  async getCode(address, blockTag = "latest") {
    const result = await this.request("eth_getCode", [address, blockTag]);
    return typeof result === "string" ? result : "0x";
  }

  async getLogs(filter) {
    const result = await this.request("eth_getLogs", [filter]);
    return Array.isArray(result) ? result : [];
  }

  async getBlockNumber() {
    const result = await this.request("eth_blockNumber", []);
    return BigInt(result);
  }

  async getBlockByNumber(blockTag = "latest", fullTransactions = false) {
    return this.request("eth_getBlockByNumber", [blockTag, fullTransactions]);
  }

  async getTransactionCount(address, blockTag = "pending") {
    const result = await this.request("eth_getTransactionCount", [address, blockTag]);
    return Number(BigInt(result));
  }

  async estimateGas(transaction) {
    const result = await this.request("eth_estimateGas", [transaction]);
    return BigInt(result);
  }

  async gasPrice() {
    const result = await this.request("eth_gasPrice", []);
    return BigInt(result);
  }

  async sendRawTransaction(rawTransaction) {
    return this.request("eth_sendRawTransaction", [rawTransaction]);
  }
}

export class SolanaRpcPool extends BaseRpcPool {
  constructor(arg, options = {}) {
    let urls;
    let opts = { ...options };
    if (typeof arg === "string" || Array.isArray(arg)) {
      urls = normalizeUrlList(arg);
      for (const extra of normalizeUrlList(opts)) {
        if (!urls.includes(extra)) urls.push(extra);
      }
    } else if (arg && typeof arg === "object") {
      opts = { ...arg, ...options };
      urls = normalizeUrlList(opts);
    }
    if (!urls || urls.length === 0) {
      throw new SolanaRpcError("SolanaRpcPool requires at least one non-empty RPC URL");
    }
    const fetchImpl = opts.fetchImpl ?? opts.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new SolanaRpcError("No fetch implementation available for Solana JSON-RPC pool");
    }
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const commitment = opts.commitment ?? "confirmed";
    super(
      (url) => new SolanaRpcClient({ url, fetchImpl, timeoutMs, commitment }),
      opts.healthLabel ?? "solana-rpc-pool",
    );
    this.timeoutMs = timeoutMs;
    this.commitment = commitment;
    this.cooldownMs =
      Number.isFinite(opts.cooldownMs) && opts.cooldownMs >= 0
        ? opts.cooldownMs
        : DEFAULT_COOLDOWN_MS;
    this._seedUrls(urls);
  }

  get url() {
    return this._selectActiveUrl();
  }

  async request(method, params) {
    let lastError = null;
    const candidates = this._orderedEndpoints();
    for (let i = 0; i < candidates.length; i += 1) {
      const endpoint = candidates[i];
      endpoint.requests += 1;
      this.requestsTotal += 1;
      try {
        const result = await endpoint.client.request(method, params);
        this._recordSuccess(endpoint);
        return result;
      } catch (error) {
        lastError = error;
        if (!isSolanaFailoverError(error)) {
          this._recordSuccess(endpoint);
          this.errorsTotal += 1;
          throw error;
        }
        this._recordFailure(endpoint, error, this.cooldownMs);
        this.errorsTotal += 1;
        if (i < candidates.length - 1) {
          this.failoversTotal += 1;
          this.lastFailoverAt = Date.now();
        }
      }
    }
    if (lastError) throw lastError;
    throw new SolanaRpcError(`Solana RPC pool has no endpoints available for ${method}`);
  }

  async getGenesisHash() {
    const result = await this.request("getGenesisHash", []);
    const parsed = parseSolanaPubkey(result, { allowDefault: true });
    if (parsed === null) throw new SolanaRpcError(`getGenesisHash returned malformed hash: ${String(result)}`);
    return parsed;
  }

  async getSlot(commitment = this.commitment) {
    return this.request("getSlot", [{ commitment }]);
  }

  async getLatestBlockhash(commitment = this.commitment) {
    const result = await this.request("getLatestBlockhash", [{ commitment }]);
    const blockhash = parseSolanaPubkey(result?.value?.blockhash, { allowDefault: true });
    if (blockhash === null || !Number.isInteger(result?.value?.lastValidBlockHeight)) {
      throw new SolanaRpcError("getLatestBlockhash returned a malformed result");
    }
    return { blockhash, lastValidBlockHeight: result.value.lastValidBlockHeight };
  }

  async getAccountInfo(pubkey, options = {}) {
    const config = { encoding: "base64", commitment: options.commitment ?? this.commitment };
    if (options.dataSlice) config.dataSlice = options.dataSlice;
    const result = await this.request("getAccountInfo", [pubkey, config]);
    return decodeAccountValue(result?.value);
  }

  async getAccountData(pubkey) {
    const info = await this.getAccountInfo(pubkey);
    return info ? info.data : null;
  }

  async getProgramAccounts(programId, options = {}) {
    if (typeof programId !== "string" || parseSolanaPubkey(programId) === null) {
      throw new SolanaRpcError(`Invalid Solana programId: ${String(programId)}`);
    }
    const config = {
      encoding: "base64",
      commitment: options.commitment ?? this.commitment,
    };
    if (options.filters) config.filters = options.filters;
    if (options.dataSlice) config.dataSlice = options.dataSlice;
    const rawResult = await this.request("getProgramAccounts", [programId, config]);
    const entries = Array.isArray(rawResult) ? rawResult : (rawResult?.value ?? []);
    const accounts = [];
    for (const entry of entries) {
      if (!entry || typeof entry.pubkey !== "string") continue;
      const info = decodeAccountValue(entry.account);
      if (!info) continue;
      const address = parseSolanaPubkey(entry.pubkey, { allowDefault: true });
      if (address === null) continue;
      accounts.push({
        pubkey: address,
        ...info,
        owner: info.owner || programId,
      });
    }
    return accounts;
  }

  async getClockUnixTimestamp() {
    const data = await this.getAccountData(SYSVAR_CLOCK_ID);
    if (data === null || data.length < 40) {
      throw new SolanaRpcError("Clock sysvar account is missing or malformed");
    }
    return readI64LE(data, 32);
  }

  async sendTransaction(transaction, options = {}) {
    const encoded =
      typeof transaction === "string"
        ? transaction
        : Buffer.from(transaction).toString("base64");
    return this.request("sendTransaction", [
      encoded,
      {
        encoding: "base64",
        skipPreflight: options.skipPreflight ?? false,
        preflightCommitment: options.preflightCommitment ?? this.commitment,
        maxRetries: options.maxRetries ?? 3,
      },
    ]);
  }

  async getSignatureStatuses(signatures, searchTransactionHistory = false) {
    const result = await this.request("getSignatureStatuses", [
      [...signatures],
      { searchTransactionHistory },
    ]);
    return (result?.value ?? []).map((entry) => {
      if (!entry) return null;
      return {
        slot: entry.slot ?? 0,
        confirmations: entry.confirmations ?? null,
        err: entry.err ?? null,
        confirmationStatus: entry.confirmationStatus ?? null,
      };
    });
  }

  async getRecentPrioritizationFees(addresses = []) {
    const result = await this.request("getRecentPrioritizationFees", [
      Array.isArray(addresses) ? addresses : [addresses],
    ]);
    return Array.isArray(result) ? result : [];
  }
}

export function createEvmRpcPool(options) {
  return new EvmRpcPool(options);
}

export function createSolanaRpcPool(options) {
  return new SolanaRpcPool(options);
}
