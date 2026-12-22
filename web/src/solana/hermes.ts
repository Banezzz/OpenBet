/**
 * Pyth Hermes v2 REST client and bounded on-chain `PriceUpdateV2` discovery.
 *
 * Fetching a price update from Hermes requires:
 *   GET <baseUrl>/v2/updates/price/latest?ids[]=<feed>&encoding=base64&parsed=true
 * or the historical timestamp variant:
 *   GET <baseUrl>/v2/updates/price/<unix_seconds>?ids[]=<feed>&encoding=base64&parsed=true
 *
 * On-chain discovery is deterministic and rate-limit friendly: it first checks
 * caller hints plus the Pyth Push Oracle shard PDAs `0..=4` in one batched
 * `getMultipleAccounts` call, then falls back to a filtered
 * `getProgramAccounts` query against the trusted Pyth Receiver program.
 */

import { encodeBase58, parseSolanaPubkey } from "./base58";
import { base64ToBytes, encodeU16LE, hexToBytes } from "./bytes";
import {
  decodePriceUpdateV2,
  isValidExpiryCrossingAnchor,
  PRICE_UPDATE_V2_DISCRIMINATOR,
  PYTH_RECEIVER_PROGRAM_ID,
  type PriceMode,
  type PriceUpdateV2Data,
} from "./codecs";
import { findProgramAddressSync } from "./pda";
import type { SolanaRpcAccountInfo } from "./rpc";

export const DEFAULT_PYTH_HERMES_URL = "https://hermes.pyth.network";

/** Pyth Push Oracle program owning the sharded price-update PDAs. */
export const PYTH_PUSH_ORACLE_PROGRAM_ID =
  "pythWSnswVUd12oZpeFP8e9CVaEqJg2fpJVtc2biRsT";

/** Default shard range checked via `getMultipleAccounts` (`0..=4`). */
export const DEFAULT_PYTH_SHARD_MAX = 4;

export class HermesError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "HermesError";
    this.status = status;
  }
}

const TRUSTED_PYTH_OWNER_PROGRAMS = new Set<string>([
  PYTH_RECEIVER_PROGRAM_ID,
]);

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HermesError(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function parseIntegerBigInt(value: unknown, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new HermesError(`${label} must be a safe integer, got ${String(value)}`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new HermesError(`${label} must be an integer string, got: ${value}`);
    }
    return BigInt(trimmed);
  }
  throw new HermesError(`${label} must be an integer, got: ${String(value)}`);
}

export function normalizePythFeedIdHex(feedIdHex: string): string {
  if (typeof feedIdHex !== "string") {
    throw new HermesError(`Pyth feed id must be a 32-byte hex string, got: ${String(feedIdHex)}`);
  }
  const trimmed = feedIdHex.trim();
  const body =
    trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed;
  if (!/^[0-9a-fA-F]{64}$/.test(body)) {
    throw new HermesError(`Pyth feed id must be 32 bytes of hex, got: ${feedIdHex}`);
  }
  return `0x${body.toLowerCase()}`;
}

export interface HermesPriceValue {
  readonly price: bigint;
  readonly conf: bigint;
  readonly expo: number;
  readonly publish_time: bigint;
  readonly publishTime: bigint;
}

export interface HermesPriceMetadata {
  readonly prev_publish_time: bigint | null;
  readonly prevPublishTime: bigint | null;
  readonly raw: Record<string, unknown> | null;
}

export interface HermesPriceUpdate {
  /** Raw feed id string returned by Hermes. */
  readonly id: string;
  /** Normalized `0x`-prefixed lowercase 32-byte feed id. */
  readonly feedId: string;
  readonly price: HermesPriceValue;
  readonly ema_price: HermesPriceValue;
  readonly emaPrice: HermesPriceValue;
  readonly prev_publish_time: bigint | null;
  readonly prevPublishTime: bigint | null;
  readonly metadata: HermesPriceMetadata;
  readonly binary: Uint8Array;
  readonly binaryData: Uint8Array;
  readonly binaryBase64: string;
  readonly raw: Record<string, unknown>;
}

export interface HermesFetchOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

function parseHermesPriceField(raw: unknown, label: string): HermesPriceValue {
  const record = requireRecord(raw, label);
  const price = parseIntegerBigInt(record.price, `${label}.price`);
  const conf = parseIntegerBigInt(record.conf, `${label}.conf`);
  if (conf < 0n) {
    throw new HermesError(`${label}.conf must be non-negative`);
  }
  const expoBig = parseIntegerBigInt(record.expo, `${label}.expo`);
  if (expoBig < -2147483648n || expoBig > 2147483647n) {
    throw new HermesError(`${label}.expo must fit an i32, got ${expoBig}`);
  }
  const publishTime = parseIntegerBigInt(record.publish_time, `${label}.publish_time`);
  return {
    price,
    conf,
    expo: Number(expoBig),
    publish_time: publishTime,
    publishTime,
  };
}

function parseHermesMetadata(raw: unknown): HermesPriceMetadata {
  if (raw === undefined || raw === null) {
    return { prev_publish_time: null, prevPublishTime: null, raw: null };
  }
  const record = requireRecord(raw, "parsed[0].metadata");
  const rawPrev = record.prev_publish_time;
  let prev: bigint | null = null;
  if (rawPrev !== undefined && rawPrev !== null) {
    prev = parseIntegerBigInt(rawPrev, "parsed[0].metadata.prev_publish_time");
  }
  return { prev_publish_time: prev, prevPublishTime: prev, raw: record };
}

function parseHermesBinary(raw: unknown): { bytes: Uint8Array; base64: string } {
  const record = requireRecord(raw, "Hermes response.binary");
  if (record.encoding !== undefined && record.encoding !== "base64") {
    throw new HermesError(
      `Hermes response.binary.encoding must be "base64", got: ${String(record.encoding)}`,
    );
  }
  const data = record.data;
  if (!Array.isArray(data) || data.length === 0 || typeof data[0] !== "string") {
    throw new HermesError("Hermes response.binary.data[0] must be a base64 string");
  }
  const base64 = data[0];
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(base64);
  } catch (error) {
    throw new HermesError(`Hermes binary.data[0] is not valid base64: ${(error as Error).message}`);
  }
  return { bytes, base64 };
}

function parseHermesResponse(payload: unknown, expectedFeedId: string): HermesPriceUpdate {
  const root = requireRecord(payload, "Hermes response");
  if (!Array.isArray(root.parsed) || root.parsed.length === 0) {
    throw new HermesError("Hermes response is missing parsed[0]");
  }
  const entry = requireRecord(root.parsed[0], "Hermes parsed[0]");
  if (typeof entry.id !== "string") {
    throw new HermesError("Hermes parsed[0].id must be a string");
  }
  const normalizedId = normalizePythFeedIdHex(entry.id);
  if (normalizedId !== expectedFeedId) {
    throw new HermesError(`Hermes returned feed ${normalizedId}, expected ${expectedFeedId}`);
  }
  const price = parseHermesPriceField(entry.price, "Hermes parsed[0].price");
  const emaPrice = parseHermesPriceField(entry.ema_price, "Hermes parsed[0].ema_price");
  const metadata = parseHermesMetadata(entry.metadata);
  const binary = parseHermesBinary(root.binary);
  return {
    id: entry.id,
    feedId: normalizedId,
    price,
    ema_price: emaPrice,
    emaPrice,
    prev_publish_time: metadata.prev_publish_time,
    prevPublishTime: metadata.prevPublishTime,
    metadata,
    binary: binary.bytes,
    binaryData: binary.bytes,
    binaryBase64: binary.base64,
    raw: entry,
  };
}

async function fetchHermesJson(url: string, options: HermesFetchOptions): Promise<unknown> {
  const fetchImpl =
    options.fetchImpl ??
    options.fetch ??
    (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
  if (fetchImpl === null) {
    throw new HermesError("No fetch implementation available for the Pyth Hermes client");
  }
  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer =
    controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const external = options.signal;
  const onAbort = () => controller?.abort();
  if (external) {
    if (external.aborted) controller?.abort();
    else external.addEventListener("abort", onAbort, { once: true });
  }
  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller?.signal ?? external,
      });
    } catch (error) {
      throw new HermesError(`Hermes request failed: ${(error as Error).message}`);
    }
    if (!response.ok) {
      throw new HermesError(
        `Hermes request failed with HTTP ${response.status}`,
        response.status,
      );
    }
    try {
      return await response.json();
    } catch (error) {
      throw new HermesError(`Hermes returned invalid JSON: ${(error as Error).message}`);
    }
  } finally {
    if (timer) clearTimeout(timer);
    external?.removeEventListener("abort", onAbort);
  }
}

function normalizeBaseUrl(baseUrl: string | undefined): string {
  const trimmed = (baseUrl ?? DEFAULT_PYTH_HERMES_URL).trim();
  if (trimmed.length === 0) {
    throw new HermesError("Hermes baseUrl must not be empty");
  }
  return trimmed.replace(/\/+$/, "");
}

/** Fetches the latest Hermes v2 price update for one feed. */
export async function fetchHermesLatestPriceUpdate(
  feedIdHex: string,
  options: HermesFetchOptions = {},
): Promise<HermesPriceUpdate> {
  const feedId = normalizePythFeedIdHex(feedIdHex);
  const url = `${normalizeBaseUrl(options.baseUrl)}/v2/updates/price/latest?ids[]=${feedId}&encoding=base64&parsed=true`;
  const payload = await fetchHermesJson(url, options);
  return parseHermesResponse(payload, feedId);
}

/** Fetches the Hermes v2 price update closest to `publishTimeUnix` (seconds). */
export async function fetchHermesTimestampPriceUpdate(
  feedIdHex: string,
  publishTimeUnix: number | bigint,
  options: HermesFetchOptions = {},
): Promise<HermesPriceUpdate> {
  const feedId = normalizePythFeedIdHex(feedIdHex);
  let timestamp: bigint;
  if (typeof publishTimeUnix === "bigint") {
    timestamp = publishTimeUnix;
  } else if (typeof publishTimeUnix === "number" && Number.isSafeInteger(publishTimeUnix)) {
    timestamp = BigInt(publishTimeUnix);
  } else {
    throw new HermesError(
      `publishTimeUnix must be an integer Unix timestamp, got: ${String(publishTimeUnix)}`,
    );
  }
  if (timestamp < 0n) {
    throw new HermesError(`publishTimeUnix must be non-negative, got: ${timestamp}`);
  }
  const url = `${normalizeBaseUrl(options.baseUrl)}/v2/updates/price/${timestamp.toString()}?ids[]=${feedId}&encoding=base64&parsed=true`;
  const payload = await fetchHermesJson(url, options);
  return parseHermesResponse(payload, feedId);
}

/**
 * Deterministic Pyth Push Oracle shard PDA:
 * `find_program_address([u16LE(shardId), feedIdBytes], PYTH_PUSH_ORACLE_PROGRAM_ID)`.
 */
export function derivePythPushFeedShardPda(shardId: number, feedIdBytes: Uint8Array): string {
  if (!Number.isInteger(shardId) || shardId < 0 || shardId > 0xffff) {
    throw new HermesError(`Pyth shard id must be a u16, got: ${String(shardId)}`);
  }
  if (!(feedIdBytes instanceof Uint8Array) || feedIdBytes.length !== 32) {
    throw new HermesError("Pyth feed id bytes must be exactly 32 bytes");
  }
  return findProgramAddressSync(
    [encodeU16LE(shardId), feedIdBytes],
    PYTH_PUSH_ORACLE_PROGRAM_ID,
  ).address;
}

export interface DiscoveredPythPriceUpdate {
  readonly address: string;
  readonly owner: string;
  readonly data: Uint8Array;
  readonly decoded: PriceUpdateV2Data;
}

export interface DiscoverOnChainPythOptions {
  /** Caller-supplied candidate account addresses checked first. */
  readonly candidateAccounts?: readonly string[];
  readonly hints?: readonly string[];
  readonly shardIds?: readonly number[];
  /** Highest shard id derived when `shardIds` is omitted (default 4 => 0..=4). */
  readonly maxShardId?: number;
  /** Optional override of trusted oracle account owner program IDs (defaults strictly to PYTH_RECEIVER_PROGRAM_ID). */
  readonly trustedOwners?: readonly string[];
  /** Set true only when callers intentionally want hint/shard probes without getProgramAccounts. */
  readonly skipProgramAccounts?: boolean;
}

export interface DiscoveredPythPriceUpdatesResult {
  readonly accounts: readonly DiscoveredPythPriceUpdate[];
  readonly rpcLimited: boolean;
}

/** Minimal `SolanaRpcClient` surface used for deterministic unit testing. */
export interface PythDiscoveryRpcClient {
  getMultipleAccountsInfo(pubkeys: readonly string[]): Promise<Array<SolanaRpcAccountInfo | null>>;
  request<T>(method: string, params: unknown[]): Promise<T>;
}

function toDiscoveredAccount(
  address: string,
  info: SolanaRpcAccountInfo | null,
  expectedFeedId: string,
  trustedOwners: ReadonlySet<string>,
): DiscoveredPythPriceUpdate | null {
  if (info === null) return null;
  if (!trustedOwners.has(info.owner)) return null;
  if (info.data.length < 133) return null;
  let decoded: PriceUpdateV2Data;
  try {
    decoded = decodePriceUpdateV2(info.data);
  } catch {
    return null;
  }
  if (decoded.feedId !== expectedFeedId) return null;
  if (decoded.price <= 0n || decoded.prevPublishTime <= 0n) return null;
  return { address, owner: info.owner, data: info.data, decoded };
}

function decodeRawRpcAccount(value: unknown): SolanaRpcAccountInfo | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  let data: Uint8Array;
  try {
    const raw = record.data;
    if (Array.isArray(raw) && typeof raw[0] === "string") {
      data = base64ToBytes(raw[0]);
    } else if (typeof raw === "string") {
      data = base64ToBytes(raw);
    } else {
      data = new Uint8Array(0);
    }
  } catch {
    return null;
  }
  let lamports = 0n;
  if (typeof record.lamports === "number" || typeof record.lamports === "string") {
    try {
      lamports = BigInt(record.lamports);
    } catch {
      lamports = 0n;
    }
  }
  let rentEpoch = 0n;
  if (typeof record.rentEpoch === "number" || typeof record.rentEpoch === "string") {
    try {
      rentEpoch = BigInt(record.rentEpoch);
    } catch {
      rentEpoch = 0n;
    }
  }
  return {
    lamports,
    owner: typeof record.owner === "string" ? record.owner : "",
    executable: record.executable === true,
    rentEpoch,
    space: typeof record.space === "number" ? record.space : data.length,
    data,
  };
}

/**
 * Discovers on-chain `Full` `PriceUpdateV2` accounts for `feedIdHex`.
 *
 * 1. Batched `getMultipleAccounts` over caller hints + deterministic shard PDAs
 *    `0..=4` (works on public RPCs that reject `getProgramAccounts`).
 * 2. Fallback `getProgramAccounts` on the Pyth Receiver program with exact
 *    discriminator, `Full` verification tag, and feed-id `memcmp` filters.
 *    Rate-limit / `-32005` failures never throw: they return `rpcLimited: true`.
 */
export async function discoverOnChainPythPriceUpdates(
  rpcClient: PythDiscoveryRpcClient,
  feedIdHex: string,
  options: DiscoverOnChainPythOptions = {},
): Promise<DiscoveredPythPriceUpdatesResult> {
  const normalizedFeedId = normalizePythFeedIdHex(feedIdHex);
  const feedIdBytes = hexToBytes(normalizedFeedId);

  const candidateAddresses: string[] = [];
  const seenCandidates = new Set<string>();
  const pushCandidate = (value: unknown): void => {
    if (typeof value !== "string") return;
    const parsed = parseSolanaPubkey(value, { allowDefault: true });
    if (parsed === null || seenCandidates.has(parsed)) return;
    seenCandidates.add(parsed);
    candidateAddresses.push(parsed);
  };
  for (const hint of options.candidateAccounts ?? []) pushCandidate(hint);
  for (const hint of options.hints ?? []) pushCandidate(hint);

  let shardIds: readonly number[];
  if (options.shardIds !== undefined) {
    shardIds = options.shardIds;
  } else {
    const maxShardId = options.maxShardId ?? DEFAULT_PYTH_SHARD_MAX;
    if (!Number.isInteger(maxShardId) || maxShardId < 0 || maxShardId > 0xffff) {
      throw new HermesError(`maxShardId must be a u16, got: ${String(maxShardId)}`);
    }
    shardIds = Array.from({ length: Math.min(maxShardId + 1, 256) }, (_, index) => index);
  }
  for (const shardId of shardIds) {
    pushCandidate(derivePythPushFeedShardPda(shardId, feedIdBytes));
  }

  let rpcLimited = false;
  const accounts: DiscoveredPythPriceUpdate[] = [];
  const seenDiscoveredAddresses = new Set<string>();
  const trustedOwners =
    options.trustedOwners !== undefined && options.trustedOwners.length > 0
      ? new Set<string>(options.trustedOwners)
      : TRUSTED_PYTH_OWNER_PROGRAMS;

  if (candidateAddresses.length > 0) {
    try {
      const infos = await rpcClient.getMultipleAccountsInfo(candidateAddresses);
      for (let i = 0; i < candidateAddresses.length; i += 1) {
        const address = candidateAddresses[i];
        if (seenDiscoveredAddresses.has(address)) continue;
        const discovered = toDiscoveredAccount(
          address,
          infos[i] ?? null,
          normalizedFeedId,
          trustedOwners,
        );
        if (discovered !== null) {
          seenDiscoveredAddresses.add(address);
          accounts.push(discovered);
        }
      }
    } catch {
      // Candidate batch failed (for example rate limited); fall through to
      // getProgramAccounts and only flag rpcLimited if that also fails.
    }
  }

  if (!options.skipProgramAccounts) {
    try {
      const ownerPrograms = [...trustedOwners];
      for (const ownerProgram of ownerPrograms) {
        const rawResult = await rpcClient.request<
          | Array<{ pubkey: string; account: unknown }>
          | { value?: Array<{ pubkey: string; account: unknown }> }
        >("getProgramAccounts", [
          ownerProgram,
          {
            encoding: "base64",
            filters: [
              {
                memcmp: {
                  offset: 0,
                  bytes: encodeBase58(PRICE_UPDATE_V2_DISCRIMINATOR),
                },
              },
              {
                memcmp: {
                  offset: 40,
                  bytes: encodeBase58(new Uint8Array([1])),
                },
              },
              {
                memcmp: {
                  offset: 41,
                  bytes: encodeBase58(feedIdBytes),
                },
              },
            ],
          },
        ]);
        const entries = Array.isArray(rawResult)
          ? rawResult
          : Array.isArray(rawResult?.value)
            ? rawResult.value
            : [];
        for (const entry of entries) {
          if (typeof entry?.pubkey !== "string") continue;
          const address = parseSolanaPubkey(entry.pubkey, { allowDefault: true });
          if (address === null || seenDiscoveredAddresses.has(address)) continue;
          const info = decodeRawRpcAccount(entry.account);
          const discovered = toDiscoveredAccount(
            address,
            info,
            normalizedFeedId,
            trustedOwners,
          );
          if (discovered !== null) {
            seenDiscoveredAddresses.add(address);
            accounts.push(discovered);
          }
        }
      }
    } catch {
      rpcLimited = true;
    }
  }

  return { accounts, rpcLimited };
}

export interface PythAccountSelectionCriteria {
  readonly purpose?: "creation" | "expiry" | "touch";
  readonly feedId?: string;
  readonly expectedExpo?: number;
  readonly maxConf?: bigint;
  readonly targetPrice?: bigint;
  readonly mode?: PriceMode;
  readonly expiry?: bigint;
  readonly maxStaleness?: bigint;
  readonly observationStart?: bigint;
  readonly now?: bigint | number;
  readonly nowUnix?: bigint | number;
}

function toCriteriaBigInt(value: bigint | number | undefined, label: string): bigint | null {
  if (value === undefined) return null;
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  throw new HermesError(`${label} must be an integer, got: ${String(value)}`);
}

function inferSelectionPurpose(criteria: PythAccountSelectionCriteria): "creation" | "expiry" | "touch" {
  if (criteria.purpose !== undefined) return criteria.purpose;
  if (criteria.mode === "TouchGte" || criteria.mode === "TouchLte") return "touch";
  if (criteria.mode === "ExpiryGte" || criteria.mode === "ExpiryLte") return "expiry";
  if (criteria.observationStart !== undefined) return "touch";
  if (criteria.expiry !== undefined) return "expiry";
  return "creation";
}

/**
 * Selects the best discovered `Full` `PriceUpdateV2` account for creation
 * preflight, `Expiry*` unique crossing anchor, or `Touch*` proof criteria.
 */
export function selectBestPythAccountForMarket(
  accounts: readonly DiscoveredPythPriceUpdate[],
  criteria: PythAccountSelectionCriteria,
): DiscoveredPythPriceUpdate | null {
  const purpose = inferSelectionPurpose(criteria);
  const normalizedFeedId =
    criteria.feedId !== undefined ? normalizePythFeedIdHex(criteria.feedId) : null;
  const now = toCriteriaBigInt(criteria.nowUnix ?? criteria.now, "now");
  const maxStaleness = toCriteriaBigInt(criteria.maxStaleness, "maxStaleness");
  const expiry = toCriteriaBigInt(criteria.expiry, "expiry");
  const observationStart = toCriteriaBigInt(criteria.observationStart, "observationStart");
  const targetPrice = toCriteriaBigInt(criteria.targetPrice, "targetPrice");

  if (purpose === "expiry" && (expiry === null || maxStaleness === null)) {
    throw new HermesError("Expiry selection requires expiry and maxStaleness");
  }
  if (purpose === "touch" && (expiry === null || observationStart === null)) {
    throw new HermesError("Touch selection requires observationStart and expiry");
  }
  if (
    purpose === "touch" &&
    criteria.mode !== "TouchGte" &&
    criteria.mode !== "TouchLte"
  ) {
    throw new HermesError("Touch selection requires mode TouchGte or TouchLte");
  }
  if (purpose === "touch" && targetPrice === null) {
    throw new HermesError("Touch selection requires targetPrice");
  }

  const eligible = accounts.filter((account) => {
    const update = account.decoded;
    if (update.verificationLevel !== "Full") return false;
    if (normalizedFeedId !== null && update.feedId !== normalizedFeedId) return false;
    if (criteria.expectedExpo !== undefined && update.expo !== criteria.expectedExpo) {
      return false;
    }
    if (criteria.maxConf !== undefined && update.conf > criteria.maxConf) return false;
    if (update.price <= 0n || update.prevPublishTime <= 0n) return false;

    if (purpose === "creation") {
      if (now !== null && maxStaleness !== null) {
        if (maxStaleness < 0n || maxStaleness > (1n << 63n) - 1n) return false;
        const oldestAllowed = now - maxStaleness;
        if (update.publishTime < oldestAllowed) return false;
      }
      return true;
    }

    if (purpose === "expiry") {
      return isValidExpiryCrossingAnchor({
        prevPublishTime: update.prevPublishTime,
        publishTime: update.publishTime,
        expiry: expiry as bigint,
        maxStaleness: maxStaleness as bigint,
      });
    }

    const start = observationStart as bigint;
    const end = expiry as bigint;
    if (update.publishTime < start || update.publishTime > end) return false;
    const target = targetPrice as bigint;
    if (criteria.mode === "TouchGte") return update.price >= target;
    return update.price <= target;
  });

  if (eligible.length === 0) return null;

  const sorted = [...eligible].sort((left, right) => {
    const a = left.decoded;
    const b = right.decoded;
    if (purpose === "expiry" && expiry !== null) {
      const diffA = a.publishTime - expiry;
      const diffB = b.publishTime - expiry;
      if (diffA !== diffB) return diffA < diffB ? -1 : 1;
    }
    if (purpose === "touch" && a.price !== b.price) {
      if (criteria.mode === "TouchGte") return a.price > b.price ? -1 : 1;
      return a.price < b.price ? -1 : 1;
    }
    if (a.publishTime !== b.publishTime) return a.publishTime > b.publishTime ? -1 : 1;
    if (a.conf !== b.conf) return a.conf < b.conf ? -1 : 1;
    return left.address < right.address ? -1 : left.address > right.address ? 1 : 0;
  });
  return sorted[0];
}
