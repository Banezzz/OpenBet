import { sha256 } from "@noble/hashes/sha2";
import { keccak256, zeroHash, type Hex } from "viem";

import {
  isValidIpfsRawCidV1,
  verifyTermsPayload,
  type TermsEnvelopeV1,
  type TermsVerificationResult,
  type TermsVerificationStatus,
} from "./links";

export const TERMS_CACHE_STORAGE_KEY = "openbet:terms:v1";
export const TERMS_CACHE_KEY = TERMS_CACHE_STORAGE_KEY;
export const LEGACY_TERMS_STORAGE_PREFIX = "openbet.terms.";
export const MAX_ENTRIES = 256;
export const MAX_TERMS_CACHE_ENTRIES = MAX_ENTRIES;
export const MAX_TERMS_BYTES = 32_768;

const BASE32_LOWER_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_LOOKUP: ReadonlyMap<string, number> = new Map(
  Array.from(BASE64URL_ALPHABET).map((char, index) => [char, index]),
);

function base32LowerEncode(bytes: Uint8Array): string {
  let output = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32_LOWER_ALPHABET[(buffer >> bits) & 0x1f];
    }
    buffer &= bits > 0 ? (1 << bits) - 1 : 0;
  }
  if (bits > 0) {
    output += BASE32_LOWER_ALPHABET[(buffer << (5 - bits)) & 0x1f];
  }
  return output;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let output = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : undefined;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : undefined;
    output += BASE64URL_ALPHABET[b0 >> 2];
    output += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    if (b1 !== undefined) {
      output += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    }
    if (b2 !== undefined) {
      output += BASE64URL_ALPHABET[b2 & 0x3f];
    }
  }
  return output;
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed || !/^[A-Za-z0-9_-]+={0,2}$/.test(trimmed)) return null;
  const unpadded = trimmed.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) return null;
  const bytes: number[] = [];
  for (let i = 0; i < unpadded.length; i += 4) {
    const remaining = unpadded.length - i;
    const c0 = BASE64URL_LOOKUP.get(unpadded[i]);
    const c1 = BASE64URL_LOOKUP.get(unpadded[i + 1]);
    if (c0 === undefined || c1 === undefined) return null;
    const c2 = remaining > 2 ? BASE64URL_LOOKUP.get(unpadded[i + 2]) : undefined;
    const c3 = remaining > 3 ? BASE64URL_LOOKUP.get(unpadded[i + 3]) : undefined;
    if (remaining > 2 && c2 === undefined) return null;
    if (remaining > 3 && c3 === undefined) return null;

    bytes.push((c0 << 2) | (c1 >> 4));
    if (c2 !== undefined) {
      bytes.push(((c1 & 0x0f) << 4) | (c2 >> 2));
      if (c3 !== undefined) {
        bytes.push(((c2 & 0x03) << 6) | c3);
      }
    }
  }
  return Uint8Array.from(bytes);
}

/**
 * Computes the canonical IPFS CIDv1 for raw bytes:
 *   multibase = "b" (lowercase base32, no padding),
 *   multicodec = 0x55 (raw),
 *   multihash = 0x12 0x20 + sha256(bytes).
 * The result is always a 59-character `bafkrei...` string.
 */
export function computeIpfsRawCidV1(rawBytes: Uint8Array): string {
  if (!(rawBytes instanceof Uint8Array)) {
    throw new TypeError("rawBytes must be a Uint8Array");
  }
  const digest = sha256(rawBytes);
  const cidBytes = new Uint8Array(4 + digest.length);
  cidBytes[0] = 0x01;
  cidBytes[1] = 0x55;
  cidBytes[2] = 0x12;
  cidBytes[3] = 0x20;
  cidBytes.set(digest, 4);
  return `b${base32LowerEncode(cidBytes)}`;
}

export interface CachedTermsEntry {
  payload: string;
  cidV1: string;
  updatedAt: number;
}

type StoredTermsCache = Record<string, CachedTermsEntry>;

function getLocalStorage(): Storage | null {
  try {
    const candidate = (globalThis as { localStorage?: Storage }).localStorage;
    if (
      candidate &&
      typeof candidate.getItem === "function" &&
      typeof candidate.setItem === "function"
    ) {
      return candidate;
    }
  } catch {
    // Storage access can throw in restrictive browser contexts.
  }
  return null;
}

function normalizeTermsHash(value: unknown): Hex | null {
  if (typeof value !== "string") return null;
  const lowered = value.trim().toLowerCase();
  return /^0x[0-9a-f]{64}$/.test(lowered) ? (lowered as Hex) : null;
}

function normalizeLegacyStorageKey(legacyMarketKey: string | null | undefined): string | null {
  if (typeof legacyMarketKey !== "string") return null;
  const trimmed = legacyMarketKey.trim();
  if (!trimmed) return null;
  return trimmed.startsWith(LEGACY_TERMS_STORAGE_PREFIX)
    ? trimmed
    : `${LEGACY_TERMS_STORAGE_PREFIX}${trimmed}`;
}

function readCacheMap(storage: Storage): StoredTermsCache {
  let parsed: unknown;
  try {
    const raw = storage.getItem(TERMS_CACHE_STORAGE_KEY);
    if (!raw) return {};
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const result: StoredTermsCache = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^0x[0-9a-f]{64}$/.test(key)) continue;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    if (
      typeof entry.payload !== "string" ||
      typeof entry.cidV1 !== "string" ||
      typeof entry.updatedAt !== "number" ||
      !Number.isFinite(entry.updatedAt)
    ) {
      continue;
    }
    result[key] = {
      payload: entry.payload,
      cidV1: entry.cidV1,
      updatedAt: entry.updatedAt,
    };
  }
  return result;
}

function writeCacheMap(storage: Storage, map: StoredTermsCache): boolean {
  try {
    storage.setItem(TERMS_CACHE_STORAGE_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

function trimCacheMap(map: StoredTermsCache): void {
  const keys = Object.keys(map);
  if (keys.length <= MAX_ENTRIES) return;
  for (const key of keys.slice(0, keys.length - MAX_ENTRIES)) {
    delete map[key];
  }
}

function payloadCid(payload: string): { cidV1: string; rawBytes: Uint8Array } | null {
  const rawBytes = base64UrlToBytes(payload);
  if (!rawBytes) return null;
  return { cidV1: computeIpfsRawCidV1(rawBytes), rawBytes };
}

/**
 * Verifies a base64url TermsEnvelopeV1 payload against `expectedTermsHash`
 * before caching it in the bounded unified LRU. Returns false for tampered,
 * malformed, or uncommitted payloads, and never overwrites a valid cache entry
 * with an unverified payload.
 */
export function cacheVerifiedTermsPayload(
  payload: string,
  expectedTermsHash: Hex | string,
  legacyMarketKey?: string | null,
): boolean {
  const termsHash = normalizeTermsHash(expectedTermsHash);
  if (!termsHash || typeof payload !== "string") return false;
  const verification = verifyTermsPayload(payload, termsHash);
  if (verification.status !== "verified" || verification.envelope === null) {
    return false;
  }
  const cidResult = payloadCid(payload);
  if (!cidResult) return false;

  const storage = getLocalStorage();
  if (!storage) return false;
  const map = readCacheMap(storage);
  // Delete first so the touched entry moves to the most-recent position.
  delete map[termsHash];
  map[termsHash] = {
    payload,
    cidV1: cidResult.cidV1,
    updatedAt: Date.now(),
  };
  trimCacheMap(map);
  const stored = writeCacheMap(storage, map);

  const legacyKey = normalizeLegacyStorageKey(legacyMarketKey);
  if (legacyKey) {
    try {
      storage.setItem(legacyKey, payload);
    } catch {
      // The unified cache write is authoritative; legacy mirroring is best-effort.
    }
  }
  return stored;
}

/**
 * Returns a verified cached payload for `termsHash`, checking the unified LRU
 * first and then the legacy `openbet.terms.<legacyMarketKey>` slot. A valid
 * legacy payload is verified and automatically migrated into the unified cache.
 */
export function getCachedTermsPayload(
  termsHash: Hex | string,
  legacyMarketKey?: string | null,
): string | null {
  return getCachedTermsEntry(termsHash, legacyMarketKey)?.payload ?? null;
}

export function getCachedTermsEntry(
  termsHash: Hex | string,
  legacyMarketKey?: string | null,
): CachedTermsEntry | null {
  const normalized = normalizeTermsHash(termsHash);
  if (!normalized) return null;
  const storage = getLocalStorage();
  if (!storage) return null;

  const map = readCacheMap(storage);
  const existing = map[normalized];
  if (existing) {
    const verification = verifyTermsPayload(existing.payload, normalized);
    if (verification.status === "verified" && verification.envelope !== null) {
      // Touch LRU order without changing the entry's recorded timestamp.
      delete map[normalized];
      map[normalized] = existing;
      writeCacheMap(storage, map);
      return existing;
    }
    delete map[normalized];
    writeCacheMap(storage, map);
  }

  const legacyKey = normalizeLegacyStorageKey(legacyMarketKey);
  if (!legacyKey) return null;
  let legacyPayload: string | null = null;
  try {
    legacyPayload = storage.getItem(legacyKey);
  } catch {
    legacyPayload = null;
  }
  if (!legacyPayload) return null;
  const legacyVerification = verifyTermsPayload(legacyPayload, normalized);
  if (
    legacyVerification.status !== "verified" ||
    legacyVerification.envelope === null
  ) {
    return null;
  }
  const cidResult = payloadCid(legacyPayload);
  if (!cidResult) return null;
  const entry: CachedTermsEntry = {
    payload: legacyPayload,
    cidV1: cidResult.cidV1,
    updatedAt: Date.now(),
  };
  delete map[normalized];
  map[normalized] = entry;
  trimCacheMap(map);
  writeCacheMap(storage, map);
  return entry;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  throw error;
}

function resolveFetch(fetchImpl?: typeof fetch): typeof fetch {
  const candidate = fetchImpl ?? (globalThis as { fetch?: typeof fetch }).fetch;
  if (typeof candidate !== "function") {
    throw new Error("fetch is not available");
  }
  return candidate;
}

function normalizeBaseUrl(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\/+$/, "");
  return trimmed ? trimmed : null;
}

function isResponseOk(response: unknown): boolean {
  if (!response || typeof response !== "object") return false;
  const candidate = response as { ok?: unknown; status?: unknown };
  if (typeof candidate.ok === "boolean") return candidate.ok;
  if (typeof candidate.status === "number") {
    return candidate.status >= 200 && candidate.status < 300;
  }
  return true;
}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

type BoundedReadResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; tooLarge: boolean };

async function readBoundedResponseBytes(
  response: unknown,
  limit: number,
): Promise<BoundedReadResult> {
  if (!response || typeof response !== "object") return { ok: false, tooLarge: false };
  const candidate = response as {
    headers?: { get?: (name: string) => string | null };
    body?: { getReader?: () => ReadableStreamDefaultReader<Uint8Array> };
    arrayBuffer?: () => Promise<ArrayBuffer>;
    text?: () => Promise<string>;
    json?: () => Promise<unknown>;
  };

  if (candidate.headers && typeof candidate.headers.get === "function") {
    const contentLength = candidate.headers.get("content-length");
    if (contentLength !== null && contentLength !== undefined) {
      const trimmed = contentLength.trim();
      if (/^\d+$/.test(trimmed) && Number(trimmed) > limit) {
        return { ok: false, tooLarge: true };
      }
    }
  }

  if (candidate.body && typeof candidate.body.getReader === "function") {
    const reader = candidate.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const chunk =
          value instanceof Uint8Array ? value : new Uint8Array(value as unknown as ArrayBuffer);
        total += chunk.byteLength;
        if (total > limit) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancellation failures on untrusted streams.
          }
          return { ok: false, tooLarge: true };
        }
        chunks.push(chunk);
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // Ignore release errors.
      }
    }
    return { ok: true, bytes: concatChunks(chunks, total) };
  }

  if (typeof candidate.arrayBuffer === "function") {
    const buffer = await candidate.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > limit) return { ok: false, tooLarge: true };
    return { ok: true, bytes };
  }

  if (typeof candidate.text === "function") {
    const text = await candidate.text();
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > limit) return { ok: false, tooLarge: true };
    return { ok: true, bytes };
  }

  if (typeof candidate.json === "function") {
    const value = await candidate.json();
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    if (bytes.byteLength > limit) return { ok: false, tooLarge: true };
    return { ok: true, bytes };
  }

  return { ok: false, tooLarge: false };
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function extractCompanionPayload(bytes: Uint8Array): string | null {
  const text = decodeUtf8(bytes);
  if (text === null) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") || trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed.trim() || null;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        for (const key of ["payload", "termsPayload"] as const) {
          if (typeof record[key] === "string") {
            const value = (record[key] as string).trim();
            if (value) return value;
          }
        }
        for (const key of ["data", "result"] as const) {
          const nested = record[key];
          if (
            nested &&
            typeof nested === "object" &&
            !Array.isArray(nested) &&
            typeof (nested as Record<string, unknown>).payload === "string"
          ) {
            const value = ((nested as Record<string, unknown>).payload as string).trim();
            if (value) return value;
          }
        }
      }
      return null;
    } catch {
      return null;
    }
  }
  return trimmed;
}

export type TermsResolutionSource = "manual" | "url" | "cache" | "companion" | "ipfs" | null;

export interface ResolvedTermsResult extends TermsVerificationResult {
  payload: string | null;
  source: TermsResolutionSource;
  cidV1?: string | null;
}

function verifiedResult(
  payload: string,
  verification: TermsVerificationResult,
  source: TermsResolutionSource,
  cidV1?: string | null,
): ResolvedTermsResult {
  return {
    status: verification.status,
    payload,
    envelope: verification.envelope,
    ...(verification.computedHash !== undefined
      ? { computedHash: verification.computedHash }
      : {}),
    source,
    ...(cidV1 !== undefined ? { cidV1 } : {}),
  };
}

export interface ResolveTermsForMarketParams {
  onchainTermsHash?: Hex | string;
  termsHash?: Hex | string;
  urlPayload?: string | null;
  manualPayload?: string | null;
  legacyMarketKey?: string | null;
  cidHint?: string | null;
  companionUrl?: string | null;
  ipfsGatewayUrl?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/**
 * Resolves and verifies TermsEnvelopeV1 for a market in strict precedence:
 *   1. explicit manual paste (verified synchronously),
 *   2. URL-supplied payload (tampered mismatch returns immediately and is
 *      never overwritten by a remote fetch),
 *   3. bounded local cache with legacy-slot migration,
 *   4. Companion `/v1/terms/<hash>`,
 *   5. IPFS gateway `/ipfs/<cid>?format=raw` with local CID + keccak re-check.
 */
export async function resolveTermsForMarket(
  params: ResolveTermsForMarketParams,
): Promise<ResolvedTermsResult> {
  const expectedHash = normalizeTermsHash(params.onchainTermsHash ?? params.termsHash);
  if (!expectedHash) {
    throw new RangeError("onchainTermsHash must be a 32-byte hex string");
  }
  throwIfAborted(params.signal);

  const manualPayload =
    typeof params.manualPayload === "string" ? params.manualPayload.trim() : "";
  if (manualPayload) {
    const verification = verifyTermsPayload(manualPayload, expectedHash);
    if (verification.status === "verified" && verification.envelope !== null) {
      cacheVerifiedTermsPayload(manualPayload, expectedHash, params.legacyMarketKey);
      return verifiedResult(
        manualPayload,
        verification,
        "manual",
        payloadCid(manualPayload)?.cidV1 ?? null,
      );
    }
    return {
      status: verification.status,
      payload: manualPayload,
      envelope: verification.envelope,
      ...(verification.computedHash !== undefined
        ? { computedHash: verification.computedHash }
        : {}),
      source: "manual",
    };
  }

  const urlPayload = typeof params.urlPayload === "string" ? params.urlPayload.trim() : "";
  if (urlPayload) {
    const verification = verifyTermsPayload(urlPayload, expectedHash);
    if (verification.status === "mismatch") {
      return {
        status: "mismatch",
        payload: urlPayload,
        envelope: verification.envelope,
        computedHash: verification.computedHash,
        source: "url",
      };
    }
    if (verification.status === "verified" && verification.envelope !== null) {
      cacheVerifiedTermsPayload(urlPayload, expectedHash, params.legacyMarketKey);
      return verifiedResult(
        urlPayload,
        verification,
        "url",
        payloadCid(urlPayload)?.cidV1 ?? null,
      );
    }
    if (verification.status === "uncommitted") {
      return verifiedResult(urlPayload, verification, "url");
    }
    // A matching hash over bytes that are not a valid TermsEnvelopeV1 must not
    // be treated as verified displayable terms.
    return {
      status: "mismatch",
      payload: urlPayload,
      envelope: null,
      computedHash: verification.computedHash,
      source: "url",
    };
  }

  if (expectedHash === zeroHash.toLowerCase()) {
    return {
      status: "uncommitted",
      payload: null,
      envelope: null,
      source: null,
    };
  }

  const cached = getCachedTermsEntry(expectedHash, params.legacyMarketKey);
  if (cached) {
    const verification = verifyTermsPayload(cached.payload, expectedHash);
    if (verification.status === "verified" && verification.envelope !== null) {
      return verifiedResult(cached.payload, verification, "cache", cached.cidV1);
    }
  }

  let fetchImpl: typeof fetch | null = null;
  try {
    fetchImpl = resolveFetch(params.fetchImpl);
  } catch {
    fetchImpl = null;
  }

  let mismatchResult: ResolvedTermsResult | null = null;

  const companionUrl = normalizeBaseUrl(params.companionUrl);
  if (companionUrl && fetchImpl) {
    try {
      throwIfAborted(params.signal);
      const response = await fetchImpl(`${companionUrl}/v1/terms/${expectedHash}`, {
        method: "GET",
        ...(params.signal ? { signal: params.signal } : {}),
      });
      if (isResponseOk(response)) {
        const read = await readBoundedResponseBytes(response, MAX_TERMS_BYTES);
        if (read.ok) {
          const payload = extractCompanionPayload(read.bytes);
          const rawPayloadBytes = payload ? base64UrlToBytes(payload) : null;
          if (
            payload &&
            rawPayloadBytes &&
            rawPayloadBytes.byteLength <= MAX_TERMS_BYTES
          ) {
            const verification = verifyTermsPayload(payload, expectedHash);
            if (verification.status === "verified" && verification.envelope !== null) {
              cacheVerifiedTermsPayload(payload, expectedHash, params.legacyMarketKey);
              return verifiedResult(
                payload,
                verification,
                "companion",
                computeIpfsRawCidV1(rawPayloadBytes),
              );
            }
            if (verification.status === "mismatch") {
              mismatchResult = {
                status: "mismatch",
                payload,
                envelope: verification.envelope,
                computedHash: verification.computedHash,
                source: "companion",
              };
            }
          }
        }
      }
    } catch (error) {
      if (
        params.signal?.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        throw error;
      }
      // Untrusted Companion failures fall through to the IPFS tier.
    }
  }

  const ipfsGatewayUrl = normalizeBaseUrl(params.ipfsGatewayUrl);
  const cidHint =
    typeof params.cidHint === "string" && isValidIpfsRawCidV1(params.cidHint)
      ? params.cidHint
      : null;
  if (cidHint && ipfsGatewayUrl && fetchImpl) {
    try {
      throwIfAborted(params.signal);
      const response = await fetchImpl(
        `${ipfsGatewayUrl}/ipfs/${cidHint}?format=raw`,
        {
          method: "GET",
          ...(params.signal ? { signal: params.signal } : {}),
        },
      );
      if (isResponseOk(response)) {
        const read = await readBoundedResponseBytes(response, MAX_TERMS_BYTES);
        if (read.ok && read.bytes.byteLength <= MAX_TERMS_BYTES) {
          const computedCid = computeIpfsRawCidV1(read.bytes);
          if (computedCid === cidHint) {
            const computedHash = keccak256(read.bytes);
            if (computedHash.toLowerCase() === expectedHash) {
              const payload = bytesToBase64Url(read.bytes);
              const verification = verifyTermsPayload(payload, expectedHash);
              if (
                verification.status === "verified" &&
                verification.envelope !== null
              ) {
                cacheVerifiedTermsPayload(payload, expectedHash, params.legacyMarketKey);
                return verifiedResult(payload, verification, "ipfs", cidHint);
              }
              mismatchResult = {
                status: "mismatch",
                payload,
                envelope: verification.envelope,
                computedHash: verification.computedHash,
                source: "ipfs",
              };
            } else {
              mismatchResult = {
                status: "mismatch",
                payload: null,
                envelope: null,
                computedHash,
                source: "ipfs",
              };
            }
          }
        }
      }
    } catch (error) {
      if (
        params.signal?.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        throw error;
      }
      // Untrusted IPFS gateway failures fail closed below.
    }
  }

  if (mismatchResult) return mismatchResult;
  return {
    status: "missing-payload",
    payload: null,
    envelope: null,
    source: null,
  };
}

/** Alias kept for callers that refer to the multi-tier resolver by its full name. */
export const resolveTermsFromRemote = resolveTermsForMarket;
export type ResolveTermsFromRemoteParams = ResolveTermsForMarketParams;

export interface PublishTermsToCompanionParams {
  companionUrl: string;
  payload: string;
  termsHash: Hex | string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/**
 * Publishes a verified terms payload to the Companion transport. Consumers
 * always re-verify the payload bytes against the on-chain termsHash, so the
 * Companion remains an untrusted availability cache.
 */
export async function publishTermsToCompanion(
  params: PublishTermsToCompanionParams,
): Promise<boolean> {
  const base = normalizeBaseUrl(params.companionUrl);
  if (!base) throw new RangeError("companionUrl must be a non-empty URL");
  const termsHash = normalizeTermsHash(params.termsHash);
  if (!termsHash) throw new RangeError("termsHash must be a 32-byte hex string");
  if (typeof params.payload !== "string" || params.payload.trim() === "") {
    throw new RangeError("payload must be a non-empty string");
  }
  throwIfAborted(params.signal);
  const fetchImpl = resolveFetch(params.fetchImpl);
  const response = await fetchImpl(`${base}/v1/terms/${termsHash}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ payload: params.payload }),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  return isResponseOk(response);
}

export { encodeCanonicalTermsBytes } from "./links";
export type { TermsEnvelopeV1 };
