import { createPublicClient, getAddress, http, type Address } from "viem";
import { mainnet } from "viem/chains";
import { normalize } from "viem/ens";

import { getChainRpcUrl } from "../config/chains";
import { parseSolanaPubkey } from "../solana/base58";
import {
  getAddressBookSnapshot,
  listAddressBookEntries,
  lookupAddressNickname,
  normalizeBookAddress,
  type AddressBookFamily,
  type AddressBookSnapshot,
} from "./address-book";

const POSITIVE_TTL_MS = 15 * 60 * 1000;
const NEGATIVE_TTL_MS = 2 * 60 * 1000;
const DEFAULT_SNS_PROXY_URL = "https://sns-sdk-proxy.bonfida.workers.dev";
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;

interface CacheEntry<T> {
  readonly value: T | null;
  readonly expiresAt: number;
}

const forwardCache = new Map<string, CacheEntry<string>>();
const reverseCache = new Map<string, CacheEntry<string>>();
const inflightForward = new Map<string, Promise<string | null>>();
const inflightReverse = new Map<string, Promise<string | null>>();

export interface EnsClientLike {
  getEnsName: (args: { address: Address }) => Promise<string | null>;
  getEnsAddress: (args: { name: string }) => Promise<Address | null>;
}

let cachedMainnetClient: EnsClientLike | null = null;

function getEnsMainnetClient(): EnsClientLike {
  if (cachedMainnetClient) return cachedMainnetClient;
  const rpcUrl = getChainRpcUrl(1);
  cachedMainnetClient = createPublicClient({
    chain: mainnet,
    transport: http(rpcUrl, {
      timeout: DEFAULT_REQUEST_TIMEOUT_MS,
      retryCount: 0,
    }),
  });
  return cachedMainnetClient;
}

function readCache(cache: Map<string, CacheEntry<string>>, key: string): {
  hit: boolean;
  value: string | null;
} {
  const entry = cache.get(key);
  if (!entry) return { hit: false, value: null };
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return { hit: false, value: null };
  }
  return { hit: true, value: entry.value };
}

function writeCache(
  cache: Map<string, CacheEntry<string>>,
  key: string,
  value: string | null,
): void {
  cache.set(key, {
    value,
    expiresAt: Date.now() + (value !== null ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS),
  });
}

/** Resets all cached ENS/SNS resolution entries (primarily for tests). */
export function clearNameResolutionCache(): void {
  forwardCache.clear();
  reverseCache.clear();
  inflightForward.clear();
  inflightReverse.clear();
  cachedMainnetClient = null;
}

/** Seeds a reverse lookup cache entry (e.g. after resolving a forward name). */
export function primeReverseNameCache(
  family: AddressBookFamily,
  address: string,
  name: string,
): void {
  const normalized = normalizeBookAddress(family, address);
  if (!normalized) return;
  writeCache(reverseCache, `${family}:${normalized.key}`, name);
}

/** Returns true for `.eth` and Basenames (`*.base.eth`) identifiers. */
export function isEnsLikeName(input: string): boolean {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed || trimmed.includes(" ") || trimmed.length > 255) return false;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.eth$/.test(trimmed);
}

/** Returns true for Solana Name Service (`*.sol`) identifiers. */
export function isSnsName(input: string): boolean {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed || trimmed.includes(" ") || trimmed.length > 255) return false;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.sol$/.test(trimmed);
}

/** Shortens an address for compact monochrome badge display. */
export function shortenDisplayAddress(
  family: AddressBookFamily,
  address: string,
): string {
  const trimmed = address.trim();
  if (family === "evm") {
    return trimmed.length > 12 ? `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}` : trimmed;
  }
  return trimmed.length > 10 ? `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}` : trimmed;
}

/**
 * Resolves an ENS / Basenames domain (`*.eth`, `*.base.eth`) to a checksummed
 * EVM address using viem's mainnet `publicClient`. Silently returns `null` when
 * offline, unconfigured, or unresolved.
 */
export async function resolveEvmNameToAddress(
  rawName: string,
  options?: { client?: EnsClientLike },
): Promise<Address | null> {
  if (!isEnsLikeName(rawName)) return null;
  let normalizedName: string;
  try {
    normalizedName = normalize(rawName.trim());
  } catch {
    return null;
  }

  const cacheKey = `evm:${normalizedName}`;
  const cached = readCache(forwardCache, cacheKey);
  if (cached.hit) return cached.value as Address | null;

  const existing = inflightForward.get(cacheKey);
  if (existing) return (await existing) as Address | null;

  const promise = (async () => {
    try {
      const client = options?.client ?? getEnsMainnetClient();
      const resolved = await client.getEnsAddress({ name: normalizedName });
      if (!resolved) {
        writeCache(forwardCache, cacheKey, null);
        return null;
      }
      const checksummed = getAddress(resolved);
      writeCache(forwardCache, cacheKey, checksummed);
      primeReverseNameCache("evm", checksummed, normalizedName);
      return checksummed;
    } catch {
      writeCache(forwardCache, cacheKey, null);
      return null;
    } finally {
      inflightForward.delete(cacheKey);
    }
  })();

  inflightForward.set(cacheKey, promise);
  return (await promise) as Address | null;
}

/**
 * Reverse-resolves an EVM address to its primary ENS name via mainnet
 * `publicClient`. Silently returns `null` on failure or offline environments.
 */
export async function resolveEvmAddressToName(
  rawAddress: string,
  options?: { client?: EnsClientLike },
): Promise<string | null> {
  const normalized = normalizeBookAddress("evm", rawAddress);
  if (!normalized) return null;

  const cacheKey = `evm:${normalized.key}`;
  const cached = readCache(reverseCache, cacheKey);
  if (cached.hit) return cached.value;

  const existing = inflightReverse.get(cacheKey);
  if (existing) return existing;

  const promise = (async () => {
    try {
      const client = options?.client ?? getEnsMainnetClient();
      const name = await client.getEnsName({
        address: normalized.displayAddress as Address,
      });
      const cleaned = typeof name === "string" && name.trim() ? name.trim() : null;
      writeCache(reverseCache, cacheKey, cleaned);
      return cleaned;
    } catch {
      writeCache(reverseCache, cacheKey, null);
      return null;
    } finally {
      inflightReverse.delete(cacheKey);
    }
  })();

  inflightReverse.set(cacheKey, promise);
  return promise;
}

async function fetchJsonWithTimeout(
  url: string,
  fetchFn: typeof fetch,
): Promise<unknown | null> {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer =
    controller !== null
      ? setTimeout(() => controller.abort(), DEFAULT_REQUEST_TIMEOUT_MS)
      : null;
  try {
    const response = await fetchFn(url, {
      headers: { Accept: "application/json" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Resolves a `.sol` domain via the public Bonfida SNS proxy when reachable,
 * degrading cleanly to `null` when offline.
 */
export async function resolveSnsNameToAddress(
  rawName: string,
  options?: { fetchFn?: typeof fetch; proxyUrl?: string },
): Promise<string | null> {
  if (!isSnsName(rawName)) return null;
  const lower = rawName.trim().toLowerCase();
  const domainLabel = lower.slice(0, -4);
  const cacheKey = `solana:${lower}`;

  const cached = readCache(forwardCache, cacheKey);
  if (cached.hit) return cached.value;

  const existing = inflightForward.get(cacheKey);
  if (existing) return existing;

  const fetchImpl = options?.fetchFn ?? (typeof fetch === "function" ? fetch : null);
  if (!fetchImpl) return null;
  const baseUrl = (options?.proxyUrl ?? DEFAULT_SNS_PROXY_URL).replace(/\/+$/, "");

  const promise = (async () => {
    try {
      const payload = await fetchJsonWithTimeout(
        `${baseUrl}/resolve/${encodeURIComponent(domainLabel)}`,
        fetchImpl,
      );
      const result =
        payload && typeof payload === "object"
          ? (payload as Record<string, unknown>).result
          : null;
      const pubkey = typeof result === "string" ? parseSolanaPubkey(result) : null;
      writeCache(forwardCache, cacheKey, pubkey);
      if (pubkey) {
        primeReverseNameCache("solana", pubkey, lower);
      }
      return pubkey;
    } catch {
      writeCache(forwardCache, cacheKey, null);
      return null;
    } finally {
      inflightForward.delete(cacheKey);
    }
  })();

  inflightForward.set(cacheKey, promise);
  return promise;
}

/**
 * Reverse-resolves a Solana pubkey to its favorite `.sol` domain when
 * reachable, degrading cleanly to `null` when offline.
 */
export async function resolveSnsAddressToName(
  rawAddress: string,
  options?: { fetchFn?: typeof fetch; proxyUrl?: string },
): Promise<string | null> {
  const normalized = normalizeBookAddress("solana", rawAddress);
  if (!normalized) return null;

  const cacheKey = `solana:${normalized.key}`;
  const cached = readCache(reverseCache, cacheKey);
  if (cached.hit) return cached.value;

  const existing = inflightReverse.get(cacheKey);
  if (existing) return existing;

  const fetchImpl = options?.fetchFn ?? (typeof fetch === "function" ? fetch : null);
  if (!fetchImpl) return null;
  const baseUrl = (options?.proxyUrl ?? DEFAULT_SNS_PROXY_URL).replace(/\/+$/, "");

  const promise = (async () => {
    try {
      const payload = await fetchJsonWithTimeout(
        `${baseUrl}/favorite-domain/${encodeURIComponent(normalized.displayAddress)}`,
        fetchImpl,
      );
      const result =
        payload && typeof payload === "object"
          ? (payload as Record<string, unknown>).result
          : null;
      const rawDomain =
        typeof result === "string"
          ? result.trim()
          : result && typeof result === "object" && typeof (result as Record<string, unknown>).reverse === "string"
            ? String((result as Record<string, unknown>).reverse).trim()
            : null;
      const domain = rawDomain
        ? rawDomain.toLowerCase().endsWith(".sol")
          ? rawDomain.toLowerCase()
          : `${rawDomain.toLowerCase()}.sol`
        : null;
      writeCache(reverseCache, cacheKey, domain);
      return domain;
    } catch {
      writeCache(reverseCache, cacheKey, null);
      return null;
    } finally {
      inflightReverse.delete(cacheKey);
    }
  })();

  inflightReverse.set(cacheKey, promise);
  return promise;
}

export interface ResolvedDisplayLabel {
  readonly label: string;
  readonly source: "friend" | "name" | "address";
  readonly shortAddress: string;
  readonly fullAddress: string;
}

/**
 * Synchronous, non-blocking display label lookup:
 * Priority 1: local friend nickname (`address-book.ts`)
 * Priority 2: cached ENS / SNS reverse name
 * Fallback: shortened wallet address
 */
export function resolveDisplayLabel(params: {
  family: AddressBookFamily;
  address: string;
  snapshot?: AddressBookSnapshot;
}): ResolvedDisplayLabel {
  const normalized = normalizeBookAddress(params.family, params.address);
  const fullAddress = normalized?.displayAddress ?? params.address.trim();
  const shortAddress = shortenDisplayAddress(params.family, fullAddress);

  if (normalized) {
    const friendNickname = lookupAddressNickname(
      params.family,
      normalized.displayAddress,
      params.snapshot ?? getAddressBookSnapshot(),
    );
    if (friendNickname) {
      return {
        label: friendNickname,
        source: "friend",
        shortAddress,
        fullAddress,
      };
    }

    const cached = readCache(reverseCache, `${params.family}:${normalized.key}`);
    if (cached.hit && cached.value) {
      return {
        label: cached.value,
        source: "name",
        shortAddress,
        fullAddress,
      };
    }
  }

  return {
    label: shortAddress,
    source: "address",
    shortAddress,
    fullAddress,
  };
}

export interface ResolvedAddressInput {
  readonly address: string;
  readonly label: string;
  readonly source: "friend" | "ens" | "sns" | "address";
}

/**
 * Resolves a user-typed input (saved friend nickname, raw address, `.eth` /
 * `.base.eth`, or `.sol` name) into a canonical wallet address.
 * Local friend nicknames always win over remote resolution.
 */
export async function resolveInputToAddress(params: {
  family: AddressBookFamily;
  query: string;
  snapshot?: AddressBookSnapshot;
  ensClient?: EnsClientLike;
  fetchFn?: typeof fetch;
  snsProxyUrl?: string;
}): Promise<ResolvedAddressInput | null> {
  const trimmed = params.query.trim();
  if (!trimmed) return null;

  const snapshot = params.snapshot ?? getAddressBookSnapshot();
  const exactFriend = listAddressBookEntries(params.family, snapshot).find(
    (entry) => entry.nickname.toLowerCase() === trimmed.toLowerCase(),
  );
  if (exactFriend) {
    return {
      address: exactFriend.displayAddress,
      label: exactFriend.nickname,
      source: "friend",
    };
  }

  const direct = normalizeBookAddress(params.family, trimmed);
  if (direct) {
    const nickname = lookupAddressNickname(params.family, direct.displayAddress, snapshot);
    return {
      address: direct.displayAddress,
      label: nickname ?? shortenDisplayAddress(params.family, direct.displayAddress),
      source: nickname ? "friend" : "address",
    };
  }

  if (params.family === "evm" && isEnsLikeName(trimmed)) {
    const resolved = await resolveEvmNameToAddress(trimmed, {
      client: params.ensClient,
    });
    if (resolved) {
      return { address: resolved, label: trimmed.toLowerCase(), source: "ens" };
    }
    return null;
  }

  if (params.family === "solana" && isSnsName(trimmed)) {
    const resolved = await resolveSnsNameToAddress(trimmed, {
      fetchFn: params.fetchFn,
      proxyUrl: params.snsProxyUrl,
    });
    if (resolved) {
      return { address: resolved, label: trimmed.toLowerCase(), source: "sns" };
    }
    return null;
  }

  return null;
}
