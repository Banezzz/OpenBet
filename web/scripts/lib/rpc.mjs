/**
 * Shared RPC URL redaction and minimal EVM JSON-RPC client for Node 22 scripts.
 */

import { decodeFunctionResult, encodeFunctionData } from "viem";

/* -------------------------------------------------------------------------- */
/* RPC URL redaction                                                          */
/* -------------------------------------------------------------------------- */

const SAFE_PATH_SEGMENTS = new Set([
  "rpc",
  "api",
  "v1",
  "v2",
  "v3",
  "v4",
  "mainnet",
  "testnet",
  "devnet",
  "ethereum",
  "eth",
  "base",
  "arbitrum",
  "optimism",
  "solana",
  "node",
  "jsonrpc",
  "ws",
  "http",
  "https",
]);

function isLikelySecretSegment(segment) {
  if (!segment) return false;
  if (SAFE_PATH_SEGMENTS.has(segment.toLowerCase())) return false;
  if (/^v\d{1,3}$/i.test(segment)) return false;
  return true;
}

function redactFallback(raw) {
  let out = raw.replace(/\/\/[^/@\s]+@/g, "//");
  out = out.replace(/([?&][^=&\s]+)=([^&\s]*)/g, "$1=[redacted]");
  out = out.replace(/(\/)([A-Za-z0-9_-]{16,})/g, "$1[redacted]");
  return out;
}

/**
 * Removes userinfo, query values, and token-like path segments from an RPC URL.
 * Safe to log and to return from `GET /v1/health`.
 */
export function redactRpcUrl(value) {
  if (typeof value !== "string") return "[redacted]";
  const trimmed = value.trim();
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return redactFallback(trimmed);
  }

  parsed.username = "";
  parsed.password = "";

  const redactedSegments = parsed.pathname
    .split("/")
    .map((segment) => (isLikelySecretSegment(segment) ? "[redacted]" : segment));
  parsed.pathname = redactedSegments.join("/");

  if (parsed.search) {
    const params = new URLSearchParams();
    for (const key of parsed.searchParams.keys()) {
      params.append(key, "[redacted]");
    }
    parsed.search = `?${params.toString()}`;
  }
  parsed.hash = "";

  return parsed.toString();
}

/* -------------------------------------------------------------------------- */
/* EVM JSON-RPC client                                                        */
/* -------------------------------------------------------------------------- */

export class EvmRpcError extends Error {
  constructor(message, code = null, data = null) {
    super(message);
    this.name = "EvmRpcError";
    this.code = code;
    this.data = data;
  }
}

export class EvmJsonRpcClient {
  constructor(options = {}) {
    const url = typeof options.url === "string" ? options.url.trim() : "";
    if (!url) throw new EvmRpcError("EvmJsonRpcClient requires a non-empty RPC URL");
    this.url = url;
    this.fetchImpl = options.fetchImpl ?? options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") {
      throw new EvmRpcError("No fetch implementation available for EVM JSON-RPC");
    }
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.nextRequestId = 0;
  }

  async request(method, params) {
    this.nextRequestId += 1;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    const fetchFn = this.fetchImpl;
    try {
      const response = await fetchFn(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: this.nextRequestId, method, params }),
        signal: controller?.signal,
      });
      if (!response.ok) {
        throw new EvmRpcError(`EVM JSON-RPC HTTP ${response.status} for ${method}`);
      }
      const payload = await response.json();
      if (payload.error) {
        const error = new EvmRpcError(
          `EVM JSON-RPC ${method} failed (${payload.error.code ?? "unknown"}): ${payload.error.message ?? "unknown error"}`,
          payload.error.code ?? null,
          payload.error.data ?? null,
        );
        error.rpcError = payload.error;
        throw error;
      }
      return payload.result;
    } catch (error) {
      if (error instanceof EvmRpcError) throw error;
      throw new EvmRpcError(`EVM JSON-RPC ${method} transport error: ${error.message}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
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

export function createEvmRpcClient(options) {
  return new EvmJsonRpcClient(options);
}
