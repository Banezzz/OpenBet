import {
  encodeFunctionData,
  getAddress,
  isAddress,
  zeroAddress,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
} from "viem";

import { IERC20MetadataABI } from "../abi/IERC20Metadata";
import { OpenBetNativeRouterABI } from "../abi/OpenBetNativeRouter";
import type { ResolvedDeployment } from "../config/deployments";
import { readPublicEnv } from "../config/env";
import {
  beginTrackedTx,
  buildEvmTxExplorerUrl,
  safelyTrack,
  settleTrackedTx,
} from "./tx-tracker";

const WETH9_DEPOSIT_ABI = [
  {
    type: "function",
    name: "deposit",
    stateMutability: "payable",
    inputs: [],
    outputs: [],
  },
] as const;

/**
 * Canonical WETH9 addresses for the eight public EVM networks supported by v1.
 * Local Anvil (31337) is intentionally absent: its WETH9 address must come
 * from `resolvedDeployment.samples.weth9`, never from `samples.weth` (which is
 * a mintable LocalDevERC20 mWETH without deposit/withdraw).
 */
export const CANONICAL_WETH9_ADDRESSES: Readonly<Record<number, Address>> = Object.freeze({
  1: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  8453: "0x4200000000000000000000000000000000000006",
  10: "0x4200000000000000000000000000000000000006",
  42161: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
  11155111: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
  84532: "0x4200000000000000000000000000000000000006",
  11155420: "0x4200000000000000000000000000000000000006",
  421614: "0x980B62Da83eFf3D4576C647993b0c1D7faf17c73",
});

export const WETH9_ADDRESSES = CANONICAL_WETH9_ADDRESSES;
export const WETH9_BY_CHAIN_ID = CANONICAL_WETH9_ADDRESSES;
export const KNOWN_WETH9_ADDRESSES = CANONICAL_WETH9_ADDRESSES;

function parseNonZeroAddress(value: string | null | undefined, label: string): Address | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !isAddress(trimmed)) return null;
  try {
    const checksummed = getAddress(trimmed);
    return checksummed === zeroAddress ? null : checksummed;
  } catch {
    return null;
  }
}

/**
 * Resolves the WETH9 contract for a chain. Only Local Anvil (31337) is dynamic
 * and accepts `resolvedDeployment.samples.weth9`; `samples.weth` is a mock
 * ERC20 and is never treated as WETH9.
 */
export function getCanonicalWeth9Address(
  chainId: number,
  resolvedDeployment?: ResolvedDeployment,
): Address | null {
  if (chainId === 31337) {
    return parseNonZeroAddress(resolvedDeployment?.samples?.weth9, "samples.weth9");
  }
  return CANONICAL_WETH9_ADDRESSES[chainId] ?? null;
}

export const getWeth9Address = getCanonicalWeth9Address;
export const resolveWeth9Address = getCanonicalWeth9Address;

export interface PlannedEvmCall {
  to: Address;
  data: Hex;
  value?: Hex;
}

function bigintToHexQuantity(value: bigint): Hex {
  if (value < 0n) throw new RangeError("value must be non-negative");
  return `0x${value.toString(16)}` as Hex;
}

export interface PlanEvmFundingCallsParams {
  requiredStake: bigint;
  currentAllowance: bigint;
  spender: Address | string;
  useNativeEth?: boolean;
  currentWethBalance?: bigint;
  tokenAddress?: Address | string;
  token?: Address | string;
  stakeToken?: Address | string;
  weth9Address?: Address | string | null;
  wrapTokenAddress?: Address | string | null;
  weth9?: Address | string | null;
  chainId?: number;
  resolvedDeployment?: ResolvedDeployment;
}

export type EvmFundingPlan = PlannedEvmCall[] & {
  readonly calls: PlannedEvmCall[];
  readonly wrapDeficit: bigint;
};

function assertNonNegative(value: bigint, label: string): bigint {
  if (typeof value !== "bigint" || value < 0n) {
    throw new RangeError(`${label} must be a non-negative bigint`);
  }
  return value;
}

/**
 * Plans the exact funding calls for an EVM stake:
 *   1. wrap the native ETH deficit into WETH9 via `deposit()` when
 *      `useNativeEth` is enabled and the wallet lacks WETH9,
 *   2. approve the spender exactly for `requiredStake`, emitting a zero reset
 *      first whenever a non-zero allowance is too small (USDT-safe).
 */
export function planEvmFundingCalls(params: PlanEvmFundingCallsParams): EvmFundingPlan {
  const requiredStake = assertNonNegative(params.requiredStake, "requiredStake");
  const currentAllowance = assertNonNegative(params.currentAllowance, "currentAllowance");
  const currentWethBalance = assertNonNegative(params.currentWethBalance ?? 0n, "currentWethBalance");
  const useNativeEth = params.useNativeEth === true;
  const spender = parseNonZeroAddress(params.spender, "spender");
  if (!spender) throw new RangeError("spender must be a valid non-zero address");

  const wrapDeficit =
    useNativeEth && requiredStake > currentWethBalance
      ? requiredStake - currentWethBalance
      : 0n;

  const explicitWethRaw = params.weth9Address ?? params.wrapTokenAddress ?? params.weth9;
  let wethAddress: Address | null = null;
  if (typeof explicitWethRaw === "string" && explicitWethRaw.trim() !== "") {
    wethAddress = parseNonZeroAddress(explicitWethRaw, "weth9Address");
    if (!wethAddress) throw new RangeError("weth9Address must be a valid non-zero address");
  } else {
    const chainId = params.chainId ?? params.resolvedDeployment?.chainId;
    if (chainId !== undefined) {
      wethAddress = getCanonicalWeth9Address(chainId, params.resolvedDeployment);
    }
  }

  const explicitTokenRaw = params.tokenAddress ?? params.token ?? params.stakeToken;
  let tokenAddress: Address | null = null;
  if (typeof explicitTokenRaw === "string" && explicitTokenRaw.trim() !== "") {
    tokenAddress = parseNonZeroAddress(explicitTokenRaw, "tokenAddress");
    if (!tokenAddress) throw new RangeError("tokenAddress must be a valid non-zero address");
  }

  if (useNativeEth) {
    if (!wethAddress && tokenAddress) wethAddress = tokenAddress;
    if (!tokenAddress && wethAddress) tokenAddress = wethAddress;
    if (wrapDeficit > 0n && !wethAddress) {
      throw new RangeError("WETH9 address is required to wrap the native ETH deficit");
    }
  }
  if (currentAllowance < requiredStake && !tokenAddress) {
    throw new RangeError("tokenAddress is required to approve the required stake");
  }

  const calls: PlannedEvmCall[] = [];
  if (wrapDeficit > 0n && wethAddress) {
    calls.push({
      to: wethAddress,
      data: encodeFunctionData({
        abi: WETH9_DEPOSIT_ABI,
        functionName: "deposit",
      }),
      value: bigintToHexQuantity(wrapDeficit),
    });
  }

  if (currentAllowance < requiredStake && tokenAddress) {
    const approve = (amount: bigint): Hex =>
      encodeFunctionData({
        abi: IERC20MetadataABI,
        functionName: "approve",
        args: [spender, amount],
      });
    if (currentAllowance > 0n) {
      calls.push({ to: tokenAddress, data: approve(0n) });
    }
    calls.push({ to: tokenAddress, data: approve(requiredStake) });
  }

  Object.defineProperties(calls, {
    calls: { value: calls, enumerable: false },
    wrapDeficit: { value: wrapDeficit, enumerable: false },
  });
  return calls as EvmFundingPlan;
}

export type Eip1193RequestFn = (args: {
  method: string;
  // Intentionally broad so EIP-1193 provider mocks with narrower param types
  // (for example `params?: unknown[]`) remain assignable.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  params?: any;
}) => Promise<unknown>;

interface RequestSourceLike {
  request?: Eip1193RequestFn;
  provider?: { request?: Eip1193RequestFn };
  walletClient?: {
    request?: Eip1193RequestFn;
    chain?: { id?: number };
    account?: { address?: string } | string;
  };
  transport?: { request?: Eip1193RequestFn };
  chain?: { id?: number };
  account?: { address?: string } | string;
}

function resolveRequestCaller(source: unknown): Eip1193RequestFn | null {
  if (typeof source === "function") return source as Eip1193RequestFn;
  if (!source || typeof source !== "object") return null;
  const record = source as RequestSourceLike;
  if (typeof record.request === "function") {
    return (args) => record.request!(args);
  }
  if (record.provider && typeof record.provider.request === "function") {
    return (args) => record.provider!.request!(args);
  }
  if (record.walletClient && typeof record.walletClient.request === "function") {
    return (args) => record.walletClient!.request!(args);
  }
  const wallet = (record as { wallet?: { request?: Eip1193RequestFn } }).wallet;
  if (wallet && typeof wallet.request === "function") {
    return (args) => wallet.request!(args);
  }
  if (record.transport && typeof record.transport.request === "function") {
    return (args) => record.transport!.request!(args);
  }
  return null;
}

function parseChainId(value: unknown): number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError("chainId must be a positive safe integer");
    }
    return value;
  }
  if (typeof value === "bigint") {
    if (value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError("chainId must be a positive safe integer");
    }
    return Number(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    const parsed = /^0x[0-9a-fA-F]+$/.test(trimmed)
      ? Number(BigInt(trimmed))
      : /^\d+$/.test(trimmed)
        ? Number(trimmed)
        : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new RangeError("chainId must be a positive safe integer");
    }
    return parsed;
  }
  throw new RangeError("chainId is required");
}

function chainIdToHex(chainId: number): Hex {
  return `0x${chainId.toString(16)}` as Hex;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractChainCapabilities(
  raw: unknown,
  chainId: number,
): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  if ("atomicBatch" in raw || "atomic" in raw || "paymasterService" in raw) {
    return raw;
  }
  const target = BigInt(chainId);
  for (const [key, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue;
    let parsed: bigint | null = null;
    try {
      const normalizedKey = key.trim().toLowerCase();
      if (/^0x[0-9a-f]+$/.test(normalizedKey)) parsed = BigInt(normalizedKey);
      else if (/^\d+$/.test(normalizedKey)) parsed = BigInt(normalizedKey);
    } catch {
      parsed = null;
    }
    if (parsed === target) return value;
  }
  return null;
}

function readAtomicBatchSupported(capabilities: Record<string, unknown> | null): boolean {
  if (!capabilities) return false;
  const atomicBatch = capabilities.atomicBatch;
  if (isRecord(atomicBatch) && atomicBatch.supported === true) return true;
  const atomic = capabilities.atomic;
  if (isRecord(atomic) && (atomic.status === "supported" || atomic.status === "ready")) {
    return true;
  }
  return false;
}

function readPaymasterSupported(capabilities: Record<string, unknown> | null): boolean {
  if (!capabilities) return false;
  const paymasterService = capabilities.paymasterService;
  return isRecord(paymasterService) && paymasterService.supported === true;
}

export interface EvmBatchCapabilities {
  readonly atomicBatchSupported: boolean;
  readonly paymasterServiceSupported: boolean;
  readonly supportsAtomicBatch: boolean;
  readonly supportsPaymaster: boolean;
  readonly supportsPaymasterService: boolean;
  readonly atomicBatch: boolean;
  readonly paymasterService: boolean;
}

function makeCapabilities(
  atomicBatchSupported: boolean,
  paymasterServiceSupported: boolean,
): EvmBatchCapabilities {
  const result = {
    atomicBatchSupported,
    paymasterServiceSupported,
  } as EvmBatchCapabilities;
  Object.defineProperties(result, {
    supportsAtomicBatch: { value: atomicBatchSupported, enumerable: false },
    supportsPaymaster: { value: paymasterServiceSupported, enumerable: false },
    supportsPaymasterService: { value: paymasterServiceSupported, enumerable: false },
    atomicBatch: { value: atomicBatchSupported, enumerable: false },
    paymasterService: { value: paymasterServiceSupported, enumerable: false },
  });
  return result;
}

function isInvalidParamsError(error: unknown): boolean {
  return extractRpcErrorCodes(error).some((code) => code === -32602);
}

function extractRpcErrorCodes(error: unknown): number[] {
  const codes: number[] = [];
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  for (let index = 0; index < queue.length && index < 24; index += 1) {
    const current = queue[index];
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const record = current as Record<string, unknown>;
    const rawCode = record.code;
    if (typeof rawCode === "number" && Number.isInteger(rawCode)) {
      codes.push(rawCode);
    } else if (typeof rawCode === "string") {
      const trimmed = rawCode.trim();
      if (/^-?\d+$/.test(trimmed)) codes.push(Number(trimmed));
      else if (/^-?0x[0-9a-fA-F]+$/.test(trimmed)) codes.push(Number.parseInt(trimmed, 16));
    }
    for (const key of ["cause", "originalError", "error", "data", "info"] as const) {
      const next = record[key];
      if (next && typeof next === "object") queue.push(next);
    }
  }
  return codes;
}

export interface EvmBatchCapabilityProbeParams extends RequestSourceLike {
  chainId?: number | string | bigint;
  address?: string;
}

/**
 * Probes EIP-5792 `wallet_getCapabilities` for one chain. Supports both the
 * finalized `atomic.status` capability and the earlier `atomicBatch.supported`
 * shape, plus EIP-7677 `paymasterService.supported`.
 */
export async function detectEvmBatchCapabilities(
  input: EvmBatchCapabilityProbeParams | Eip1193RequestFn | null | undefined,
  maybeChainId?: number | string | bigint,
): Promise<EvmBatchCapabilities> {
  const request = resolveRequestCaller(input);
  if (!request) return makeCapabilities(false, false);

  const source = isRecord(input) ? (input as EvmBatchCapabilityProbeParams) : {};
  const rawChainId =
    source.chainId ??
    maybeChainId ??
    source.walletClient?.chain?.id ??
    source.chain?.id;
  if (rawChainId === undefined || rawChainId === null) {
    throw new RangeError("chainId is required to probe wallet capabilities");
  }
  const chainId = parseChainId(rawChainId);
  const chainIdHex = chainIdToHex(chainId);
  const rawAddress =
    source.address ??
    (typeof source.account === "string"
      ? source.account
      : source.account?.address) ??
    (typeof source.walletClient?.account === "string"
      ? source.walletClient.account
      : source.walletClient?.account?.address);
  const address = rawAddress && isAddress(rawAddress) ? getAddress(rawAddress) : undefined;

  const tryProbe = async (params: unknown[]): Promise<unknown> => {
    try {
      return await request({ method: "wallet_getCapabilities", params });
    } catch (error) {
      throw error;
    }
  };

  let rawCapabilities: unknown;
  try {
    if (address) {
      try {
        rawCapabilities = await tryProbe([address, [chainIdHex]]);
      } catch (error) {
        if (!isInvalidParamsError(error)) throw error;
        rawCapabilities = await tryProbe([chainIdHex]);
      }
    } else {
      try {
        rawCapabilities = await tryProbe([chainIdHex]);
      } catch (error) {
        if (!isInvalidParamsError(error)) throw error;
        rawCapabilities = await tryProbe([]);
      }
    }
  } catch {
    return makeCapabilities(false, false);
  }

  const capabilities = extractChainCapabilities(rawCapabilities, chainId);
  return makeCapabilities(
    readAtomicBatchSupported(capabilities),
    readPaymasterSupported(capabilities),
  );
}

export interface EvmBatchCall {
  to: Address | string;
  data?: Hex | string;
  value?: Hex | string | bigint;
}

interface NormalizedBatchCall {
  to: Address;
  data?: Hex;
  value?: Hex;
}

function normalizeBatchCall(call: EvmBatchCall): NormalizedBatchCall {
  if (!call || typeof call !== "object") {
    throw new TypeError("Each call must be an object");
  }
  const to = parseNonZeroAddress(call.to, "call.to");
  if (!to) throw new RangeError("call.to must be a valid non-zero address");
  let data: Hex | undefined;
  if (call.data !== undefined) {
    if (typeof call.data !== "string" || !/^0x[0-9a-fA-F]*$/.test(call.data)) {
      throw new RangeError("call.data must be a hex string");
    }
    data = call.data as Hex;
  }
  let value: Hex | undefined;
  if (call.value !== undefined) {
    if (typeof call.value === "bigint") {
      value = bigintToHexQuantity(call.value);
    } else if (typeof call.value === "number") {
      if (!Number.isSafeInteger(call.value) || call.value < 0) {
        throw new RangeError("call.value must be non-negative");
      }
      value = bigintToHexQuantity(BigInt(call.value));
    } else if (typeof call.value === "string") {
      const trimmed = call.value.trim();
      if (/^0x[0-9a-fA-F]+$/.test(trimmed)) value = trimmed as Hex;
      else if (/^\d+$/.test(trimmed)) value = bigintToHexQuantity(BigInt(trimmed));
      else throw new RangeError("call.value must be a hex quantity or integer");
    } else {
      throw new RangeError("call.value must be a hex quantity or integer");
    }
  }
  return { to, ...(data !== undefined ? { data } : {}), ...(value !== undefined ? { value } : {}) };
}

function isRetryableBatchError(error: unknown): boolean {
  const codes = extractRpcErrorCodes(error);
  if (codes.some((code) => RETRYABLE_BATCH_ERROR_CODES.has(code))) return true;
  if (codes.length > 0) return false;
  const message =
    error instanceof Error
      ? `${error.message ?? ""} ${(error as { details?: string }).details ?? ""}`.toLowerCase()
      : typeof error === "string"
        ? error.toLowerCase()
        : "";
  return (
    message.includes("method not found") ||
    message.includes("not supported") ||
    message.includes("unsupported") ||
    message.includes("atomic") ||
    message.includes("paymaster")
  );
}

const RETRYABLE_BATCH_ERROR_CODES = new Set<number>([
  5700,
  5710,
  5760,
  4200,
  -32601,
  -32602,
]);

const METHOD_UNSUPPORTED_CODES = new Set<number>([4200, -32601]);
const TERMINAL_CALLS_STATUS_CODES = new Set<number>([
  4001,
  4200,
  5730,
  5740,
  5750,
  -32601,
]);

function isMethodUnsupportedError(error: unknown): boolean {
  const codes = extractRpcErrorCodes(error);
  if (codes.some((code) => METHOD_UNSUPPORTED_CODES.has(code))) return true;
  if (codes.length > 0) return false;
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return message.includes("method not found") || message.includes("does not exist");
}

function extractBatchId(response: unknown): string | null {
  if (typeof response === "string" && response.trim() !== "") return response;
  if (isRecord(response)) {
    if (typeof response.id === "string") return response.id;
    if (typeof response.batchId === "string") return response.batchId;
  }
  return null;
}

function extractTxHash(response: unknown): Hex | null {
  if (typeof response === "string" && /^0x[0-9a-fA-F]+$/.test(response)) {
    return response as Hex;
  }
  if (isRecord(response) && typeof response.hash === "string") {
    return /^0x[0-9a-fA-F]+$/.test(response.hash) ? (response.hash as Hex) : null;
  }
  return null;
}

export interface ExecuteEvmBatchOrSequentialParams {
  chainId?: number | string | bigint;
  calls: readonly EvmBatchCall[];
  request?: Eip1193RequestFn;
  provider?: { request?: Eip1193RequestFn };
  walletClient?: {
    request?: Eip1193RequestFn;
    sendTransaction?: (args: Record<string, unknown>) => Promise<unknown> | unknown;
    chain?: { id?: number };
    account?: { address?: string } | string;
  };
  wallet?: {
    request?: Eip1193RequestFn;
    sendTransaction?: (args: Record<string, unknown>) => Promise<unknown> | unknown;
    chain?: { id?: number };
    account?: { address?: string } | string;
  };
  transport?: { request?: Eip1193RequestFn };
  address?: string;
  from?: string;
  paymasterUrl?: string | null;
  capabilities?: Partial<EvmBatchCapabilities> | Record<string, unknown>;
  atomicBatchSupported?: boolean;
  paymasterServiceSupported?: boolean;
  sendSequentialCall?: (call: PlannedEvmCall, index: number) => Promise<unknown> | unknown;
  sendSequential?: (call: PlannedEvmCall, index: number) => Promise<unknown> | unknown;
  sendCall?: (call: PlannedEvmCall, index: number) => Promise<unknown> | unknown;
  sequentialSend?: (call: PlannedEvmCall, index: number) => Promise<unknown> | unknown;
  executeSequential?: (call: PlannedEvmCall, index: number) => Promise<unknown> | unknown;
  sendTransaction?: (call: PlannedEvmCall, index: number) => Promise<unknown> | unknown;
  signal?: AbortSignal;
}

export interface ExecuteEvmBatchOrSequentialResult {
  mode: "eip5792" | "sequential";
  batchId: string | null;
  id: string | null;
  hashes: Hex[];
  paymasterUsed: boolean;
  readonly usedBatch: boolean;
}

function makeBatchResult(
  batchId: string | null,
  paymasterUsed: boolean,
): ExecuteEvmBatchOrSequentialResult {
  const result = {
    mode: "eip5792",
    batchId,
    id: batchId,
    hashes: [],
    paymasterUsed,
  } as unknown as ExecuteEvmBatchOrSequentialResult;
  Object.defineProperty(result, "usedBatch", { value: true, enumerable: false });
  return result as unknown as ExecuteEvmBatchOrSequentialResult;
}

function makeSequentialResult(hashes: Hex[]): ExecuteEvmBatchOrSequentialResult {
  const result = {
    mode: "sequential",
    batchId: null,
    id: null,
    hashes,
    paymasterUsed: false,
  } as unknown as ExecuteEvmBatchOrSequentialResult;
  Object.defineProperty(result, "usedBatch", { value: false, enumerable: false });
  return result as unknown as ExecuteEvmBatchOrSequentialResult;
}

function readCapabilityBoolean(
  source: Record<string, unknown> | undefined,
  keys: readonly string[],
): boolean | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

/**
 * Executes a bundle through EIP-5792 (`wallet_sendCalls`) when atomic batching
 * is available or the bundle has multiple calls, with EIP-7677 paymaster
 * capability negotiation. Retryable capability/version rejections remove the
 * paymaster and fall back to 1.0 before degrading to sequential EOA steps.
 * Once `wallet_sendCalls` accepts a batch (returns a batch id), it is never
 * re-submitted or replayed sequentially.
 */
export async function executeEvmBatchOrSequential(
  params: ExecuteEvmBatchOrSequentialParams,
): Promise<ExecuteEvmBatchOrSequentialResult>;
export async function executeEvmBatchOrSequential(
  request: Eip1193RequestFn,
  params: Omit<ExecuteEvmBatchOrSequentialParams, "request">,
): Promise<ExecuteEvmBatchOrSequentialResult>;
export async function executeEvmBatchOrSequential(
  paramsOrRequest: ExecuteEvmBatchOrSequentialParams | Eip1193RequestFn,
  maybeParams?: Omit<ExecuteEvmBatchOrSequentialParams, "request">,
): Promise<ExecuteEvmBatchOrSequentialResult> {
  const params: ExecuteEvmBatchOrSequentialParams =
    typeof paramsOrRequest === "function"
      ? { ...(maybeParams as ExecuteEvmBatchOrSequentialParams), request: paramsOrRequest }
      : paramsOrRequest;

  if (!params || typeof params !== "object") {
    throw new TypeError("executeEvmBatchOrSequential requires a params object");
  }
  const rawCalls = Array.isArray(params.calls) ? params.calls : [];
  const calls = rawCalls.map(normalizeBatchCall);
  if (calls.length === 0) {
    return makeSequentialResult([]);
  }

  const request = resolveRequestCaller(params);
  const rawChainId =
    params.chainId ??
    params.walletClient?.chain?.id ??
    params.wallet?.chain?.id ??
    (params as RequestSourceLike).chain?.id;
  const chainId = rawChainId === undefined ? null : parseChainId(rawChainId);
  const rawFrom =
    params.address ??
    params.from ??
    (typeof params.walletClient?.account === "string"
      ? params.walletClient.account
      : params.walletClient?.account?.address) ??
    (typeof params.wallet?.account === "string"
      ? params.wallet.account
      : params.wallet?.account?.address);
  const from = rawFrom && isAddress(rawFrom) ? rawFrom : undefined;

  let atomicBatchSupported = false;
  let paymasterServiceSupported = false;
  const explicitCapabilities =
    params.capabilities && typeof params.capabilities === "object"
      ? (params.capabilities as Record<string, unknown>)
      : undefined;
  const explicitAtomic =
    readCapabilityBoolean(explicitCapabilities, [
      "atomicBatchSupported",
      "supportsAtomicBatch",
    ]) ?? params.atomicBatchSupported;
  const explicitPaymaster =
    readCapabilityBoolean(explicitCapabilities, [
      "paymasterServiceSupported",
      "supportsPaymaster",
      "supportsPaymasterService",
    ]) ?? params.paymasterServiceSupported;

  if (explicitCapabilities || explicitAtomic !== undefined || explicitPaymaster !== undefined) {
    atomicBatchSupported =
      explicitAtomic ?? readAtomicBatchSupported(explicitCapabilities ?? null);
    paymasterServiceSupported =
      explicitPaymaster ?? readPaymasterSupported(explicitCapabilities ?? null);
  } else if (request && chainId !== null) {
    const detected = await detectEvmBatchCapabilities({
      request,
      chainId,
      address: from,
    });
    atomicBatchSupported = detected.atomicBatchSupported;
    paymasterServiceSupported = detected.paymasterServiceSupported;
  }

  const configuredPaymaster =
    params.paymasterUrl !== undefined
      ? params.paymasterUrl
      : readPublicEnv().NEXT_PUBLIC_EVM_PAYMASTER_URL;
  const paymasterUrl =
    typeof configuredPaymaster === "string" && configuredPaymaster.trim() !== ""
      ? configuredPaymaster.trim()
      : null;
  let paymasterEligible = paymasterServiceSupported && Boolean(paymasterUrl);

  const shouldTryBatch =
    Boolean(request) &&
    chainId !== null &&
    (atomicBatchSupported || calls.length >= 2);

  if (shouldTryBatch && request && chainId !== null) {
    const chainIdHex = chainIdToHex(chainId);
    const buildPayload = (
      version: "2.0.0" | "1.0",
      includePaymaster: boolean,
    ): Record<string, unknown> => {
      const payload: Record<string, unknown> = {
        version,
        chainId: chainIdHex,
        calls: calls.map((call) => ({
          to: call.to,
          ...(call.data !== undefined ? { data: call.data } : {}),
          ...(call.value !== undefined ? { value: call.value } : {}),
        })),
      };
      if (version === "2.0.0") payload.atomicRequired = true;
      if (from) payload.from = from;
      if (includePaymaster && paymasterUrl) {
        payload.capabilities = {
          paymasterService: { url: paymasterUrl },
        };
      }
      return payload;
    };

    let version: "2.0.0" | "1.0" = "2.0.0";
    let includePaymaster = paymasterEligible;
    let triedVersion1 = false;

    for (;;) {
      const payload = buildPayload(version, includePaymaster);
      try {
        const response = await request({
          method: "wallet_sendCalls",
          params: [payload],
        });
        return makeBatchResult(extractBatchId(response), includePaymaster);
      } catch (error) {
        if (!isRetryableBatchError(error)) {
          throw error;
        }
        if (isMethodUnsupportedError(error)) {
          break;
        }
        const codes = extractRpcErrorCodes(error);
        if (codes.includes(5760)) {
          if (!triedVersion1) {
            version = "1.0";
            triedVersion1 = true;
            includePaymaster = false;
            continue;
          }
          break;
        }
        if (includePaymaster) {
          includePaymaster = false;
          paymasterEligible = false;
          continue;
        }
        if (!triedVersion1) {
          version = "1.0";
          triedVersion1 = true;
          includePaymaster = false;
          continue;
        }
        break;
      }
    }
  }

  const sequentialSender =
    params.sendSequentialCall ??
    params.sendSequential ??
    params.sendCall ??
    params.sequentialSend ??
    params.executeSequential ??
    params.sendTransaction;

  const hashes: Hex[] = [];
  if (typeof sequentialSender === "function") {
    for (let index = 0; index < calls.length; index += 1) {
      const call = calls[index];
      const planned: PlannedEvmCall = {
        to: call.to,
        data: call.data ?? "0x",
        ...(call.value !== undefined ? { value: call.value } : {}),
      };
      const response = await sequentialSender(planned, index);
      const hash = extractTxHash(response);
      if (hash) hashes.push(hash);
    }
    return makeSequentialResult(hashes);
  }

  const activeWallet = params.walletClient ?? params.wallet;
  if (activeWallet && typeof activeWallet.sendTransaction === "function") {
    const account =
      typeof activeWallet.account === "string"
        ? activeWallet.account
        : activeWallet.account?.address;
    for (const call of calls) {
      const args: Record<string, unknown> = {
        to: call.to,
      };
      if (call.data !== undefined) args.data = call.data;
      if (call.value !== undefined) args.value = BigInt(call.value);
      if (account) args.account = account;
      const response = await activeWallet.sendTransaction(args);
      const hash = extractTxHash(response);
      if (hash) hashes.push(hash);
    }
    return makeSequentialResult(hashes);
  }

  if (request) {
    for (const call of calls) {
      const tx: Record<string, unknown> = { to: call.to };
      if (call.data !== undefined) tx.data = call.data;
      if (call.value !== undefined) tx.value = call.value;
      if (from) tx.from = from;
      const response = await request({
        method: "eth_sendTransaction",
        params: [tx],
      });
      const hash = extractTxHash(response);
      if (hash) hashes.push(hash);
    }
    return makeSequentialResult(hashes);
  }

  throw new Error("No wallet request or sequential transaction sender is available");
}

export interface EvmBatchReceiptLog {
  address: Address;
  data: Hex;
  topics: [Hex, ...Hex[]] | [];
}

export interface EvmBatchReceipt {
  transactionHash?: Hex;
  blockHash?: Hex;
  blockNumber?: Hex | bigint;
  status?: string | number;
  logs: EvmBatchReceiptLog[];
}

export interface WaitForEvmBatchConfirmationParams extends RequestSourceLike {
  batchId: string | null | undefined;
  publicClient?: {
    getTransactionReceipt?: (args: { hash: Hex }) => Promise<{
      transactionHash: Hex;
      blockHash: Hex;
      blockNumber: bigint;
      status: "success" | "reverted";
      logs: Array<{
        address: Address;
        data: Hex;
        topics: [Hex, ...Hex[]] | [];
      }>;
    }>;
  } | null;
  pollIntervalMs?: number;
  maxAttempts?: number;
  callTimeoutMs?: number;
  totalTimeoutMs?: number;
  requireReceipts?: boolean;
}

export class EvmBatchPendingTimeoutError extends Error {
  readonly batchId: string;

  constructor(batchId: string, lastError?: unknown) {
    const suffix =
      lastError instanceof Error && lastError.message
        ? `: ${lastError.message}`
        : "";
    super(`Timed out waiting for EIP-5792 batch confirmation${suffix}`);
    this.name = "EvmBatchPendingTimeoutError";
    this.batchId = batchId;
  }
}

export interface EvmBatchConfirmationResult {
  status: string | number;
  receipts: EvmBatchReceipt[];
}

function classifyCallsStatus(rawStatus: unknown): "confirmed" | "failed" | "pending" {
  if (typeof rawStatus === "number" && Number.isFinite(rawStatus)) {
    if (rawStatus >= 200 && rawStatus < 300) return "confirmed";
    if (rawStatus >= 400) return "failed";
    return "pending";
  }
  if (typeof rawStatus === "string") {
    const normalized = rawStatus.trim().toLowerCase();
    if (
      normalized === "confirmed" ||
      normalized === "success" ||
      normalized === "completed" ||
      normalized === "200"
    ) {
      return "confirmed";
    }
    if (
      normalized === "failed" ||
      normalized === "reverted" ||
      normalized === "failure" ||
      normalized === "cancelled" ||
      normalized === "canceled" ||
      normalized === "rejected" ||
      /^[456]\d\d$/.test(normalized)
    ) {
      return "failed";
    }
    return "pending";
  }
  return "pending";
}

function isFailedSubReceiptStatus(rawStatus: unknown): boolean {
  if (rawStatus === 0 || rawStatus === false) return true;
  if (typeof rawStatus === "string") {
    const normalized = rawStatus.trim().toLowerCase();
    if (
      normalized === "0" ||
      normalized === "0x0" ||
      normalized === "0x00" ||
      normalized === "reverted" ||
      normalized === "failed" ||
      normalized === "failure"
    ) {
      return true;
    }
  }
  return false;
}

function normalizeReceiptLogs(rawLogs: unknown): EvmBatchReceiptLog[] {
  if (!Array.isArray(rawLogs)) return [];
  const logs: EvmBatchReceiptLog[] = [];
  for (const entry of rawLogs) {
    if (!isRecord(entry)) continue;
    const address =
      typeof entry.address === "string" && isAddress(entry.address)
        ? getAddress(entry.address)
        : null;
    if (!address) continue;
    const data =
      typeof entry.data === "string" && /^0x[0-9a-fA-F]*$/.test(entry.data)
        ? (entry.data as Hex)
        : ("0x" as Hex);
    const rawTopics = Array.isArray(entry.topics) ? entry.topics : [];
    const topics = rawTopics.filter(
      (topic): topic is Hex => typeof topic === "string" && /^0x[0-9a-fA-F]+$/.test(topic),
    ) as [Hex, ...Hex[]] | [];
    logs.push({ address, data, topics });
  }
  return logs;
}

function isTerminalCallsStatusError(error: unknown): boolean {
  const codes = extractRpcErrorCodes(error);
  if (codes.some((code) => TERMINAL_CALLS_STATUS_CODES.has(code))) return true;
  if (isMethodUnsupportedError(error)) return true;
  if (error instanceof Error) {
    const lower = error.message.toLowerCase();
    if (
      lower.includes("unknown bundle") ||
      lower.includes("bundle not found") ||
      lower.includes("unknown call bundle") ||
      lower.includes("user rejected")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Polls EIP-5792 `wallet_getCallsStatus` until the batch reaches a terminal
 * confirmed state (`200` / `"CONFIRMED"`) or fails closed on sub-receipt revert,
 * terminal failure status (`>= 400` / `"FAILED"`), terminal RPC error (`5730`/`4001`),
 * or wall-clock timeout (`totalTimeoutMs`, default `120_000` ms).
 *
 * The bundle is reported to the global transaction tracker while it is
 * pending; on confirmation the entry switches to the first sub-receipt's
 * transaction hash so the toaster can link to the block explorer.
 */
export async function waitForEvmBatchConfirmation(
  params: WaitForEvmBatchConfirmationParams,
): Promise<EvmBatchConfirmationResult> {
  const batchId = typeof params?.batchId === "string" ? params.batchId.trim() : "";
  if (!batchId || !resolveRequestCaller(params)) {
    return pollEvmBatchConfirmation(params);
  }
  const chain = (params.publicClient as { chain?: Chain } | null | undefined)?.chain;
  const trackId = safelyTrack(() =>
    beginTrackedTx({
      family: "evm",
      hash: batchId,
      kind: "bundle",
      ...(chain ? { chainId: chain.id, networkName: chain.name } : {}),
    }),
  );
  try {
    const result = await pollEvmBatchConfirmation(params);
    if (trackId) {
      const txHash = result.receipts.find((receipt) => receipt.transactionHash)?.transactionHash;
      safelyTrack(() =>
        settleTrackedTx(
          trackId,
          "success",
          txHash ? { hash: txHash, kind: "tx", explorerUrl: buildEvmTxExplorerUrl(chain, txHash) } : {},
        ),
      );
    }
    return result;
  } catch (error) {
    if (trackId) {
      safelyTrack(() =>
        settleTrackedTx(trackId, "failed", {
          failure: error instanceof EvmBatchPendingTimeoutError ? "unconfirmed" : "reverted",
        }),
      );
    }
    throw error;
  }
}

async function pollEvmBatchConfirmation(
  params: WaitForEvmBatchConfirmationParams,
): Promise<EvmBatchConfirmationResult> {
  const request = resolveRequestCaller(params);
  if (!request) {
    throw new Error("EIP-1193 request function is required to confirm EIP-5792 batch");
  }
  const batchId = typeof params.batchId === "string" ? params.batchId.trim() : "";
  if (!batchId) {
    throw new Error("EIP-5792 batchId is required to confirm batch");
  }
  const pollIntervalMs =
    params.pollIntervalMs !== undefined ? Math.max(0, Math.trunc(params.pollIntervalMs)) : 400;
  const maxAttempts =
    params.maxAttempts !== undefined ? Math.max(1, Math.trunc(params.maxAttempts)) : 300;
  const callTimeoutMs =
    params.callTimeoutMs !== undefined ? Math.max(25, Math.trunc(params.callTimeoutMs)) : 8_000;
  const totalTimeoutMs =
    params.totalTimeoutMs !== undefined
      ? Math.max(50, Math.trunc(params.totalTimeoutMs))
      : 120_000;
  const requireReceipts = params.requireReceipts === true;
  const startedAt = Date.now();
  const deadline = startedAt + totalTimeoutMs;

  const delay = (ms: number) =>
    new Promise<void>((resolve) => {
      if (ms <= 0 || typeof setTimeout !== "function") {
        resolve();
        return;
      }
      setTimeout(resolve, ms);
    });
  const callWithTimeout = <T>(promise: Promise<T>, budgetMs: number): Promise<T> => {
    if (typeof setTimeout !== "function") return promise;
    const effectiveMs = Math.max(25, Math.min(callTimeoutMs, budgetMs));
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`wallet_getCallsStatus RPC timed out after ${effectiveMs}ms`));
      }, effectiveMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
  };

  let lastError: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const remainingBeforeCall = deadline - Date.now();
    if (attempt > 0 && remainingBeforeCall <= 0) break;
    const callBudget = Math.max(25, remainingBeforeCall);
    try {
      const response = await callWithTimeout(
        request({
          method: "wallet_getCallsStatus",
          params: [batchId],
        }),
        callBudget,
      );
      if (isRecord(response)) {
        const rawReceipts = Array.isArray(response.receipts) ? response.receipts : [];
        for (const item of rawReceipts) {
          if (isRecord(item) && isFailedSubReceiptStatus(item.status)) {
            throw new Error("EIP-5792 batch sub-call reverted");
          }
        }
        const classification = classifyCallsStatus(response.status);
        if (classification === "failed") {
          throw new Error(`EIP-5792 batch failed with status ${String(response.status)}`);
        }
        if (classification === "confirmed") {
          const receipts: EvmBatchReceipt[] = [];
          for (const item of rawReceipts) {
            if (!isRecord(item)) continue;
            const rawHash =
              typeof item.transactionHash === "string"
                ? item.transactionHash
                : typeof item.hash === "string"
                  ? item.hash
                  : null;
            const transactionHash =
              rawHash && /^0x[0-9a-fA-F]{64}$/.test(rawHash) ? (rawHash as Hex) : undefined;
            let logs = normalizeReceiptLogs(item.logs);
            if (
              logs.length === 0 &&
              transactionHash &&
              typeof params.publicClient?.getTransactionReceipt === "function"
            ) {
              const fullReceipt = await callWithTimeout(
                params.publicClient.getTransactionReceipt({
                  hash: transactionHash,
                }),
                Math.max(25, deadline - Date.now()),
              );
              if (fullReceipt.status === "reverted") {
                throw new Error("EIP-5792 batch sub-call reverted");
              }
              logs = normalizeReceiptLogs(fullReceipt.logs);
            }
            receipts.push({
              ...(transactionHash ? { transactionHash } : {}),
              ...(typeof item.blockHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(item.blockHash)
                ? { blockHash: item.blockHash as Hex }
                : {}),
              ...(typeof item.blockNumber === "string" || typeof item.blockNumber === "bigint"
                ? { blockNumber: item.blockNumber as Hex | bigint }
                : {}),
              ...(typeof item.status === "string" || typeof item.status === "number"
                ? { status: item.status }
                : {}),
              logs,
            });
          }
          if (requireReceipts && receipts.length === 0) {
            lastError = new Error("confirmed EIP-5792 batch returned empty receipts");
          } else {
            return {
              status:
                typeof response.status === "string" || typeof response.status === "number"
                  ? response.status
                  : 200,
              receipts,
            };
          }
        }
      }
    } catch (error) {
      if (
        (error instanceof Error && error.message.startsWith("EIP-5792 batch ")) ||
        isTerminalCallsStatusError(error)
      ) {
        throw error;
      }
      lastError = error;
    }
    const remainingAfterCall = deadline - Date.now();
    if (remainingAfterCall <= 0) break;
    if (attempt + 1 < maxAttempts) {
      await delay(Math.min(pollIntervalMs, remainingAfterCall));
    }
  }

  throw new EvmBatchPendingTimeoutError(batchId, lastError);
}

export interface CanUnwrapWethClaimParams {
  chainId: number;
  tokenAddress: string | null | undefined;
  connectedAddress: string | null | undefined;
  recipientAddress: string | null | undefined;
  weth9Address?: string | null | undefined;
  resolvedDeployment?: ResolvedDeployment;
}

/**
 * True only when the claim token is the chain's WETH9 and the connected wallet
 * is also the chosen recipient. A payout sent to a third-party recipient can
 * never be unwrapped by the connected wallet.
 */
export function canUnwrapWethClaim(params: CanUnwrapWethClaimParams): boolean {
  if (!params || typeof params !== "object") return false;
  if (!Number.isInteger(params.chainId) || params.chainId <= 0) return false;
  const token = parseNonZeroAddress(params.tokenAddress, "tokenAddress");
  if (!token) return false;
  const weth9 =
    parseNonZeroAddress(params.weth9Address, "weth9Address") ??
    getCanonicalWeth9Address(params.chainId, params.resolvedDeployment);
  if (!weth9 || weth9.toLowerCase() !== token.toLowerCase()) return false;

  const connected = parseNonZeroAddress(params.connectedAddress, "connectedAddress");
  const recipient = parseNonZeroAddress(params.recipientAddress, "recipientAddress");
  if (!connected || !recipient) return false;
  return connected.toLowerCase() === recipient.toLowerCase();
}

/* -------------------------------------------------------------------------- */
/* OpenBetNativeRouter binding verification and single-tx call builders       */
/* -------------------------------------------------------------------------- */

export type NativeRouterTargetKind =
  | "core"
  | "pool"
  | "order"
  | "optimistic"
  | "optimisticResolver";

const NATIVE_ROUTER_TARGET_GETTER: Readonly<Record<string, string>> = {
  core: "CORE",
  pool: "POOL",
  order: "ORDER",
  optimistic: "OPTIMISTIC_RESOLVER",
  optimisticresolver: "OPTIMISTIC_RESOLVER",
  optimisticbond: "OPTIMISTIC_RESOLVER",
  optimisticbondresolver: "OPTIMISTIC_RESOLVER",
  resolver: "OPTIMISTIC_RESOLVER",
};

const TRUSTED_ROUTER_ABI = [
  {
    type: "function",
    name: "TRUSTED_ROUTER",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
] as const;

export interface NativeRouterReadClient {
  // Broad signature so viem PublicClient and lightweight test mocks are both assignable.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readContract: (...args: any[]) => Promise<unknown>;
}

export interface VerifyNativeRouterBindingParams {
  publicClient: NativeRouterReadClient;
  routerAddress: Address | string;
  expectedWeth: Address | string;
  targetKind: NativeRouterTargetKind;
  targetAddress: Address | string;
}

function parseAddressResult(value: unknown): Address | null {
  if (typeof value !== "string" || !isAddress(value)) return null;
  try {
    const checksummed = getAddress(value);
    return checksummed === zeroAddress ? null : checksummed;
  } catch {
    return null;
  }
}

/**
 * Verifies the immutable bidirectional binding between OpenBetNativeRouter
 * and one protocol target: router.WETH == expectedWeth, the target-specific
 * router getter returns targetAddress, and target.TRUSTED_ROUTER returns the
 * router address. Any mismatch or revert fails closed with `false`.
 */
export async function verifyNativeRouterBinding(
  params: VerifyNativeRouterBindingParams,
): Promise<boolean> {
  if (!params || typeof params !== "object") return false;
  const routerAddress = parseNonZeroAddress(params.routerAddress, "routerAddress");
  const expectedWeth = parseNonZeroAddress(params.expectedWeth, "expectedWeth");
  const targetAddress = parseNonZeroAddress(params.targetAddress, "targetAddress");
  const targetGetter = NATIVE_ROUTER_TARGET_GETTER[String(params.targetKind ?? "").toLowerCase()];
  const publicClient = params.publicClient;
  if (
    !routerAddress ||
    !expectedWeth ||
    !targetAddress ||
    !targetGetter ||
    !publicClient ||
    typeof publicClient.readContract !== "function"
  ) {
    return false;
  }

  const read = publicClient.readContract as unknown as (args: {
    address: Address;
    abi: readonly unknown[];
    functionName: string;
  }) => Promise<unknown>;

  try {
    const [rawRouterWeth, rawRouterTarget, rawTrustedRouter] = await Promise.all([
      read({ address: routerAddress, abi: OpenBetNativeRouterABI, functionName: "WETH" }),
      read({ address: routerAddress, abi: OpenBetNativeRouterABI, functionName: targetGetter }),
      read({ address: targetAddress, abi: TRUSTED_ROUTER_ABI, functionName: "TRUSTED_ROUTER" }),
    ]);
    const routerWeth = parseAddressResult(rawRouterWeth);
    const routerTarget = parseAddressResult(rawRouterTarget);
    const trustedRouter = parseAddressResult(rawTrustedRouter);
    if (!routerWeth || !routerTarget || !trustedRouter) return false;
    return (
      routerWeth.toLowerCase() === expectedWeth.toLowerCase() &&
      routerTarget.toLowerCase() === targetAddress.toLowerCase() &&
      trustedRouter.toLowerCase() === routerAddress.toLowerCase()
    );
  } catch {
    return false;
  }
}

export interface NativeRouterCallRequest {
  routerAddress?: Address | string;
  router?: Address | string;
  routerContract?: Address | string;
  entrypoint?: string;
  action?: string;
  operation?: string;
  functionName?: string;
  kind?: string;
  type?: string;
  name?: string;
  entry?: string;
  method?: string;
  call?: {
    entrypoint?: string;
    action?: string;
    functionName?: string;
    name?: string;
    args?: readonly unknown[] | Record<string, unknown>;
    value?: bigint | string | number;
    params?: unknown;
    [key: string]: unknown;
  } | null;
  args?: readonly unknown[] | Record<string, unknown>;
  params?: unknown;
  permit?: unknown;
  value?: bigint | string | number;
  msgValue?: bigint | string | number;
  amount?: bigint | string | number;
  fillAmount?: bigint | string | number;
  bondAmount?: bigint | string | number;
  betId?: bigint | string | number;
  orderId?: bigint | string | number;
  poolId?: bigint | string | number;
  outcomeId?: number | bigint | string;
  gateDeadline?: bigint | string | number;
  gateSig?: Hex | string;
  core?: Address | string;
  marketKind?: number | bigint | string;
  marketId?: bigint | string | number;
  proposedOutcome?: number | bigint | string;
  recipient?: Address | string;
  signer?: Address | string;
  deadline?: bigint | string | number;
  v?: number | bigint | string;
  r?: Hex | string;
  s?: Hex | string;
  permitValue?: bigint | string | number;
  permitDeadline?: bigint | string | number;
  permitV?: number | bigint | string;
  permitR?: Hex | string;
  permitS?: Hex | string;
  [key: string]: unknown;
}

type NativeRouterCallMode = "eth-deposit" | "permit-deposit" | "eth-unwrap";

type NativeRouterArgKind = "uint256" | "uint8" | "address" | "bytes" | "struct";

interface NativeRouterArgSpec {
  name: string;
  kind: NativeRouterArgKind;
  aliases?: readonly string[];
  defaultValue?: unknown;
  structFields?: readonly string[];
}

const CREATE_BET_PARAM_FIELDS = [
  "taker",
  "token",
  "resolver",
  "makerStake",
  "takerStake",
  "acceptDeadline",
  "expiry",
  "resolveDeadline",
  "termsHash",
  "resolverData",
] as const;

const CREATE_ORDER_PARAM_FIELDS = [
  "token",
  "resolver",
  "gateSigner",
  "totalMakerStake",
  "totalTakerStake",
  "minFillAmount",
  "maxFillPerUser",
  "fillCloseTime",
  "expiry",
  "resolveDeadline",
  "termsHash",
  "resolverData",
] as const;

const ETH_DEPOSIT_SPECS: Readonly<Record<string, readonly NativeRouterArgSpec[]>> = {
  createBetWithEth: [
    {
      name: "params",
      kind: "struct",
      aliases: ["params", "createBetParams"],
      structFields: CREATE_BET_PARAM_FIELDS,
    },
  ],
  acceptBetWithEth: [{ name: "betId", kind: "uint256" }],
  placeBetWithEth: [
    { name: "poolId", kind: "uint256" },
    { name: "outcomeId", kind: "uint8", aliases: ["outcomeId", "outcome"] },
    { name: "gateDeadline", kind: "uint256", defaultValue: 0n },
    { name: "gateSig", kind: "bytes", defaultValue: "0x" },
  ],
  createOrderWithEth: [
    {
      name: "params",
      kind: "struct",
      aliases: ["params", "createOrderParams"],
      structFields: CREATE_ORDER_PARAM_FIELDS,
    },
  ],
  fillOrderWithEth: [
    { name: "orderId", kind: "uint256" },
    { name: "gateDeadline", kind: "uint256", defaultValue: 0n },
    { name: "gateSig", kind: "bytes", defaultValue: "0x" },
  ],
  proposeOutcomeWithEth: [
    { name: "core", kind: "address", aliases: ["core", "coreAddress"] },
    { name: "marketKind", kind: "uint8" },
    { name: "marketId", kind: "uint256" },
    { name: "proposedOutcome", kind: "uint8", aliases: ["proposedOutcome", "outcome"] },
  ],
  challengeWithEth: [
    { name: "core", kind: "address", aliases: ["core", "coreAddress"] },
    { name: "marketId", kind: "uint256" },
  ],
};

const PERMIT_DEPOSIT_SPECS: Readonly<Record<string, readonly NativeRouterArgSpec[]>> = {
  createBetWithPermit: [
    {
      name: "params",
      kind: "struct",
      aliases: ["params", "createBetParams"],
      structFields: CREATE_BET_PARAM_FIELDS,
    },
  ],
  acceptBetWithPermit: [{ name: "betId", kind: "uint256" }],
  placeBetWithPermit: [
    { name: "poolId", kind: "uint256" },
    { name: "outcomeId", kind: "uint8", aliases: ["outcomeId", "outcome"] },
    { name: "amount", kind: "uint256" },
    { name: "gateDeadline", kind: "uint256", defaultValue: 0n },
    { name: "gateSig", kind: "bytes", defaultValue: "0x" },
  ],
  createOrderWithPermit: [
    {
      name: "params",
      kind: "struct",
      aliases: ["params", "createOrderParams"],
      structFields: CREATE_ORDER_PARAM_FIELDS,
    },
  ],
  fillOrderWithPermit: [
    { name: "orderId", kind: "uint256" },
    { name: "fillAmount", kind: "uint256" },
    { name: "gateDeadline", kind: "uint256", defaultValue: 0n },
    { name: "gateSig", kind: "bytes", defaultValue: "0x" },
  ],
  proposeOutcomeWithPermit: [
    { name: "core", kind: "address", aliases: ["core", "coreAddress"] },
    { name: "marketKind", kind: "uint8" },
    { name: "marketId", kind: "uint256" },
    { name: "proposedOutcome", kind: "uint8", aliases: ["proposedOutcome", "outcome"] },
  ],
  challengeWithPermit: [
    { name: "core", kind: "address", aliases: ["core", "coreAddress"] },
    { name: "marketId", kind: "uint256" },
  ],
};

const ETH_UNWRAP_SPECS: Readonly<Record<string, readonly NativeRouterArgSpec[]>> = {
  cancelBetWithEth: [
    { name: "betId", kind: "uint256" },
    { name: "recipient", kind: "address", aliases: ["recipient", "recipientAddress"] },
  ],
  claimBetWithEth: [
    { name: "betId", kind: "uint256" },
    { name: "recipient", kind: "address", aliases: ["recipient", "recipientAddress"] },
  ],
  claimPoolWithEth: [
    { name: "poolId", kind: "uint256" },
    { name: "recipient", kind: "address", aliases: ["recipient", "recipientAddress"] },
  ],
  cancelOrderWithEth: [
    { name: "orderId", kind: "uint256" },
    { name: "recipient", kind: "address", aliases: ["recipient", "recipientAddress"] },
  ],
  withdrawUnmatchedOrderWithEth: [
    { name: "orderId", kind: "uint256" },
    { name: "recipient", kind: "address", aliases: ["recipient", "recipientAddress"] },
  ],
  claimOrderWithEth: [
    { name: "orderId", kind: "uint256" },
    { name: "recipient", kind: "address", aliases: ["recipient", "recipientAddress"] },
  ],
  claimOptimisticBondWithEth: [
    { name: "core", kind: "address", aliases: ["core", "coreAddress"] },
    { name: "marketId", kind: "uint256" },
    { name: "recipient", kind: "address", aliases: ["recipient", "recipientAddress"] },
  ],
};

const DEPOSIT_BASE_ENTRYPOINTS = [
  "createBet",
  "acceptBet",
  "placeBet",
  "createOrder",
  "fillOrder",
  "proposeOutcome",
  "challenge",
] as const;

const UNWRAP_ENTRYPOINTS = [
  "cancelBetWithEth",
  "claimBetWithEth",
  "claimPoolWithEth",
  "cancelOrderWithEth",
  "withdrawUnmatchedOrderWithEth",
  "claimOrderWithEth",
  "claimOptimisticBondWithEth",
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeNativeRouterCallRequest(
  first: NativeRouterCallRequest | string,
  rest: readonly unknown[],
  mode: NativeRouterCallMode,
): NativeRouterCallRequest {
  if (typeof first === "string") {
    const request: NativeRouterCallRequest = { routerAddress: first };
    let index = 0;
    if (typeof rest[index] === "string") {
      request.entrypoint = rest[index] as string;
      index += 1;
    }
    let consumedBase = false;
    if (Array.isArray(rest[index])) {
      request.args = rest[index] as readonly unknown[];
      consumedBase = true;
      index += 1;
    } else if (isPlainRecord(rest[index])) {
      Object.assign(request, rest[index]);
      consumedBase = true;
      index += 1;
    }
    const next = rest[index];
    if (next !== undefined) {
      if (isPlainRecord(next)) {
        if (mode === "permit-deposit") {
          if (request.permit === undefined) request.permit = next;
          else Object.assign(request, next);
        } else if (mode === "eth-deposit" && "value" in next && request.value === undefined) {
          request.value = next.value as bigint | string | number;
        } else {
          Object.assign(request, next);
        }
      } else if (Array.isArray(next)) {
        request.args = next;
      } else if (consumedBase) {
        if (mode === "eth-deposit" && request.value === undefined) {
          request.value = next as bigint | string | number;
        } else if (mode === "permit-deposit" && request.permit === undefined) {
          request.permit = next;
        }
      } else {
        request._positional = rest.slice(index);
      }
    }
    return request;
  }

  const request: NativeRouterCallRequest = isPlainRecord(first)
    ? { ...(first as Record<string, unknown>) }
    : {};
  const next = rest[0];
  if (next !== undefined) {
    if (mode === "permit-deposit" && request.permit === undefined && isPlainRecord(next)) {
      request.permit = next;
    } else if (isPlainRecord(next)) {
      Object.assign(request, next);
    } else if (Array.isArray(next)) {
      request.args = next;
    } else if (request._positional === undefined) {
      request._positional = rest;
    }
  }
  return request;
}

function requireRouterAddress(request: NativeRouterCallRequest): Address {
  const raw =
    request.routerAddress ??
    request.router ??
    request.routerContract ??
    request.routerAddr ??
    request.nativeRouterAddress ??
    request.address ??
    request.to;
  if (typeof raw !== "string") {
    throw new RangeError("routerAddress must be a valid non-zero address");
  }
  const address = parseNonZeroAddress(raw, "routerAddress");
  if (!address) throw new RangeError("routerAddress must be a valid non-zero address");
  return address;
}

function extractNativeRouterEntrypoint(request: NativeRouterCallRequest): string {
  const call = isPlainRecord(request.call) ? request.call : null;
  const raw =
    request.entrypoint ??
    request.action ??
    request.operation ??
    request.functionName ??
    request.kind ??
    request.type ??
    request.name ??
    request.entry ??
    request.method ??
    call?.entrypoint ??
    call?.action ??
    call?.functionName ??
    call?.name;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new RangeError("Native router entrypoint is required");
  }
  return raw.trim();
}

function resolveNativeRouterEntrypoint(
  raw: string,
  mode: NativeRouterCallMode,
): string {
  if (mode === "eth-unwrap") {
    if ((UNWRAP_ENTRYPOINTS as readonly string[]).includes(raw)) return raw;
    const aliases: Record<string, string> = {
      cancelBet: "cancelBetWithEth",
      claimBet: "claimBetWithEth",
      claimPool: "claimPoolWithEth",
      cancelOrder: "cancelOrderWithEth",
      withdrawUnmatchedOrder: "withdrawUnmatchedOrderWithEth",
      withdrawUnmatched: "withdrawUnmatchedOrderWithEth",
      claimOrder: "claimOrderWithEth",
      claimOptimisticBond: "claimOptimisticBondWithEth",
    };
    const mapped = aliases[raw];
    if (mapped) return mapped;
    throw new RangeError(`Unsupported native router unwrap entrypoint: ${raw}`);
  }

  const suffix = mode === "eth-deposit" ? "WithEth" : "WithPermit";
  const withoutSuffix = raw.endsWith(suffix) ? raw.slice(0, -suffix.length) : raw;
  const base = withoutSuffix.replace(/With(?:Eth|Permit)$/, "");
  if ((DEPOSIT_BASE_ENTRYPOINTS as readonly string[]).includes(base)) {
    return `${base}${suffix}`;
  }
  throw new RangeError(`Unsupported native router ${mode} entrypoint: ${raw}`);
}

function extractNativeRouterArgsArray(
  request: NativeRouterCallRequest,
): readonly unknown[] | undefined {
  if (Array.isArray(request.args)) return request.args;
  const call = isPlainRecord(request.call) ? request.call : null;
  if (call && Array.isArray(call.args)) return call.args;
  return undefined;
}

function readNativeRouterArgsRecord(
  request: NativeRouterCallRequest,
): Record<string, unknown> | null {
  if (isPlainRecord(request.args)) return request.args;
  const call = isPlainRecord(request.call) ? request.call : null;
  if (call && isPlainRecord(call.args)) return call.args;
  return null;
}

function readNativeRouterField(
  request: NativeRouterCallRequest,
  names: readonly string[],
): unknown {
  for (const name of names) {
    if (request[name] !== undefined && request[name] !== null) return request[name];
  }
  const argsRecord = readNativeRouterArgsRecord(request);
  if (argsRecord) {
    for (const name of names) {
      if (argsRecord[name] !== undefined && argsRecord[name] !== null) return argsRecord[name];
    }
  }
  if (isPlainRecord(request.call)) {
    for (const name of names) {
      const value = request.call[name];
      if (value !== undefined && value !== null) return value;
    }
  }
  return undefined;
}

function toNativeRouterUint(value: unknown, label: string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) throw new RangeError(`${label} must be non-negative`);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${label} must be a non-negative safe integer`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^0x[0-9a-fA-F]+$/.test(trimmed)) return BigInt(trimmed);
    if (/^\d+$/.test(trimmed)) return BigInt(trimmed);
  }
  throw new RangeError(`${label} must be a non-negative integer`);
}

function toNativeRouterUint8(value: unknown, label: string): number {
  const parsed = toNativeRouterUint(value, label);
  if (parsed > 0xffn) throw new RangeError(`${label} must fit in uint8`);
  return Number(parsed);
}

function toNativeRouterHex(value: unknown, label: string): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]*$/.test(value) || value.length % 2 !== 0) {
    throw new RangeError(`${label} must be an even-length hex string`);
  }
  return value as Hex;
}

function resolveStructArg(
  request: NativeRouterCallRequest,
  spec: NativeRouterArgSpec,
  rawFromArray: unknown,
): Record<string, unknown> {
  if (isPlainRecord(rawFromArray)) return rawFromArray;
  const raw = readNativeRouterField(request, spec.aliases ?? [spec.name]);
  if (isPlainRecord(raw)) return raw;
  if (spec.structFields) {
    const argsRecord = readNativeRouterArgsRecord(request);
    const callRecord = isPlainRecord(request.call) ? request.call : null;
    const constructed: Record<string, unknown> = {};
    let found = false;
    for (const fieldName of spec.structFields) {
      const value =
        request[fieldName] !== undefined
          ? request[fieldName]
          : argsRecord?.[fieldName] !== undefined
            ? argsRecord[fieldName]
            : callRecord?.[fieldName];
      if (value !== undefined) {
        constructed[fieldName] = value;
        found = true;
      }
    }
    if (found) return constructed;
  }
  throw new RangeError(`${spec.name} is required`);
}

function convertNativeRouterArg(
  request: NativeRouterCallRequest,
  spec: NativeRouterArgSpec,
  rawFromArray: unknown,
  hasArrayValue: boolean,
): unknown {
  const raw = hasArrayValue ? rawFromArray : readNativeRouterField(request, [spec.name, ...(spec.aliases ?? [])]);
  if (spec.kind === "struct") {
    return resolveStructArg(request, spec, raw);
  }
  let value = raw;
  if (value === undefined || value === null) {
    if (spec.defaultValue !== undefined) {
      value = spec.defaultValue;
    } else {
      throw new RangeError(`${spec.name} is required`);
    }
  }
  if (spec.kind === "uint256") return toNativeRouterUint(value, spec.name);
  if (spec.kind === "uint8") return toNativeRouterUint8(value, spec.name);
  if (spec.kind === "address") {
    if (typeof value !== "string") throw new RangeError(`${spec.name} must be an address`);
    const address = parseNonZeroAddress(value, spec.name);
    if (!address) throw new RangeError(`${spec.name} must be a valid non-zero address`);
    return address;
  }
  return toNativeRouterHex(value, spec.name);
}

function buildNativeRouterArgs(
  request: NativeRouterCallRequest,
  specs: readonly NativeRouterArgSpec[],
  argsArray: readonly unknown[] | undefined,
): unknown[] {
  return specs.map((spec, index) => {
    const hasArrayValue = Boolean(argsArray && index < argsArray.length);
    return convertNativeRouterArg(
      request,
      spec,
      hasArrayValue ? argsArray![index] : undefined,
      hasArrayValue,
    );
  });
}

function normalizeNativeRouterPermit(raw: unknown): Record<string, unknown> {
  let values: readonly unknown[];
  if (Array.isArray(raw)) {
    if (raw.length < 5) {
      throw new RangeError("permit tuple must contain value, deadline, v, r, s");
    }
    values = raw;
  } else if (isPlainRecord(raw)) {
    values = [raw.value, raw.deadline, raw.v, raw.r, raw.s];
  } else {
    throw new RangeError("permit must be an object or 5-tuple");
  }
  return {
    value: toNativeRouterUint(values[0], "permit.value"),
    deadline: toNativeRouterUint(values[1], "permit.deadline"),
    v: toNativeRouterUint8(values[2], "permit.v"),
    r: toNativeRouterHex(values[3], "permit.r"),
    s: toNativeRouterHex(values[4], "permit.s"),
  };
}

function resolveNativeRouterPermit(request: NativeRouterCallRequest): Record<string, unknown> | null {
  const direct = readNativeRouterField(request, ["permit"]);
  if (direct !== undefined) return normalizeNativeRouterPermit(direct);

  const flatValue = readNativeRouterField(request, ["permitValue"]) ?? request.value;
  const flatDeadline = readNativeRouterField(request, ["permitDeadline"]) ?? request.deadline;
  const flatV = readNativeRouterField(request, ["permitV"]) ?? request.v;
  const flatR = readNativeRouterField(request, ["permitR"]) ?? request.r;
  const flatS = readNativeRouterField(request, ["permitS"]) ?? request.s;
  if (
    flatValue !== undefined ||
    flatDeadline !== undefined ||
    flatV !== undefined ||
    flatR !== undefined ||
    flatS !== undefined
  ) {
    return normalizeNativeRouterPermit({
      value: flatValue,
      deadline: flatDeadline,
      v: flatV,
      r: flatR,
      s: flatS,
    });
  }
  return null;
}

function resolveNativeRouterEthValue(
  request: NativeRouterCallRequest,
  entrypoint: string,
  args: readonly unknown[],
): bigint {
  const call = isPlainRecord(request.call) ? request.call : null;
  let candidate: unknown =
    request.value ??
    request.msgValue ??
    request.amount ??
    request.fillAmount ??
    request.bondAmount ??
    call?.value;

  if (candidate === undefined) {
    if (entrypoint === "createBetWithEth" && isPlainRecord(args[0])) {
      candidate = args[0].makerStake;
    } else if (entrypoint === "createOrderWithEth" && isPlainRecord(args[0])) {
      candidate = args[0].totalMakerStake;
    } else if (entrypoint === "acceptBetWithEth") {
      candidate = request.takerStake;
    } else if (entrypoint === "placeBetWithEth") {
      candidate = request.amount;
    } else if (entrypoint === "fillOrderWithEth") {
      candidate = request.fillAmount ?? request.amount;
    } else if (entrypoint === "proposeOutcomeWithEth" || entrypoint === "challengeWithEth") {
      candidate = request.bondAmount ?? request.amount;
    }
  }
  if (candidate === undefined || candidate === null) {
    throw new RangeError("msg.value is required for a native ETH deposit call");
  }
  return toNativeRouterUint(candidate, "value");
}

function encodeNativeRouterFunction(functionName: string, args: readonly unknown[]): Hex {
  const encode = encodeFunctionData as unknown as (input: {
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
  }) => Hex;
  return encode({
    abi: OpenBetNativeRouterABI,
    functionName,
    args,
  });
}

function makeNativeRouterCall(
  routerAddress: Address,
  functionName: string,
  args: readonly unknown[],
  value?: bigint,
): PlannedEvmCall {
  return {
    to: routerAddress,
    data: encodeNativeRouterFunction(functionName, args),
    ...(value !== undefined ? { value: bigintToHexQuantity(value) } : {}),
  };
}

/** Builds a single-tx payable native ETH deposit call for any of the 7 `*WithEth` entries. */
export function buildNativeRouterEthDepositCall(
  requestOrRouter: NativeRouterCallRequest | string,
  ...rest: unknown[]
): PlannedEvmCall {
  const request = mergeNativeRouterCallRequest(requestOrRouter, rest, "eth-deposit");
  const routerAddress = requireRouterAddress(request);
  const entrypoint = resolveNativeRouterEntrypoint(
    extractNativeRouterEntrypoint(request),
    "eth-deposit",
  );
  const specs = ETH_DEPOSIT_SPECS[entrypoint];
  if (!specs) throw new RangeError(`Unsupported native router deposit entrypoint: ${entrypoint}`);
  let argsArray = extractNativeRouterArgsArray(request);
  let positionalValue: unknown;
  if (!argsArray && Array.isArray(request._positional)) {
    const positional = request._positional;
    if (positional.length > specs.length) {
      positionalValue = positional[specs.length];
      argsArray = positional.slice(0, specs.length);
    } else {
      argsArray = positional;
    }
  }
  const args = buildNativeRouterArgs(request, specs, argsArray);
  const value =
    request.value !== undefined || request.msgValue !== undefined
      ? resolveNativeRouterEthValue(request, entrypoint, args)
      : positionalValue !== undefined
        ? toNativeRouterUint(positionalValue, "value")
        : resolveNativeRouterEthValue(request, entrypoint, args);
  return makeNativeRouterCall(routerAddress, entrypoint, args, value);
}

/** Builds a single-tx EIP-2612 permit-routed deposit call for any of the 7 `*WithPermit` entries. */
export function buildNativeRouterPermitDepositCall(
  requestOrRouter: NativeRouterCallRequest | string,
  ...rest: unknown[]
): PlannedEvmCall {
  const request = mergeNativeRouterCallRequest(requestOrRouter, rest, "permit-deposit");
  const routerAddress = requireRouterAddress(request);
  const entrypoint = resolveNativeRouterEntrypoint(
    extractNativeRouterEntrypoint(request),
    "permit-deposit",
  );
  const specs = PERMIT_DEPOSIT_SPECS[entrypoint];
  if (!specs) throw new RangeError(`Unsupported native router permit entrypoint: ${entrypoint}`);

  let argsArray = extractNativeRouterArgsArray(request);
  let permit: Record<string, unknown> | null = null;
  if (!argsArray && Array.isArray(request._positional)) {
    const positional = request._positional;
    if (positional.length > specs.length) {
      permit = normalizeNativeRouterPermit(positional[specs.length]);
      argsArray = positional.slice(0, specs.length);
    } else {
      argsArray = positional;
    }
  }
  if (argsArray && argsArray.length > specs.length) {
    permit = normalizeNativeRouterPermit(argsArray[specs.length]);
    argsArray = argsArray.slice(0, specs.length);
  } else if (!permit) {
    permit = resolveNativeRouterPermit(request);
  }
  if (!permit) throw new RangeError("permit is required for a native router permit deposit call");

  const args = buildNativeRouterArgs(request, specs, argsArray);
  return makeNativeRouterCall(routerAddress, entrypoint, [...args, permit]);
}

/** Builds a single-tx native ETH unwrap claim or refund call for any of the 7 exit entries. */
export function buildNativeRouterEthUnwrapCall(
  requestOrRouter: NativeRouterCallRequest | string,
  ...rest: unknown[]
): PlannedEvmCall {
  const request = mergeNativeRouterCallRequest(requestOrRouter, rest, "eth-unwrap");
  const routerAddress = requireRouterAddress(request);
  const entrypoint = resolveNativeRouterEntrypoint(
    extractNativeRouterEntrypoint(request),
    "eth-unwrap",
  );
  const specs = ETH_UNWRAP_SPECS[entrypoint];
  if (!specs) throw new RangeError(`Unsupported native router unwrap entrypoint: ${entrypoint}`);
  const argsArray =
    extractNativeRouterArgsArray(request) ??
    (Array.isArray(request._positional) ? request._positional : undefined);
  const args = buildNativeRouterArgs(request, specs, argsArray);
  return makeNativeRouterCall(routerAddress, entrypoint, args);
}
