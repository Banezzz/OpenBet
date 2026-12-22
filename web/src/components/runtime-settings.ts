"use client";

import { useSyncExternalStore } from "react";
import { getAddress, isAddress, zeroAddress, type Address } from "viem";

import { readPublicEnv, type EnvRecord } from "../config/env";
import { DEFAULT_PYTH_HERMES_URL } from "../solana/hermes";

export const RUNTIME_ENDPOINTS_STORAGE_KEY = "openbet:endpoints:v1";
export const TRACKED_EVM_MARKETS_STORAGE_KEY = "openbet:tracked-evm-markets:v1";
const ENDPOINTS_CHANGE_EVENT = "openbet:endpoints-changed";
const MAX_TRACKED_EVM_MARKETS = 128;

export interface RuntimeEndpoints {
  readonly companionUrl: string | null;
  readonly ipfsGatewayUrl: string | null;
  readonly evmPaymasterUrl: string | null;
  readonly pythHermesUrl: string;
  readonly autoPublishTerms: boolean;
}

export interface RuntimeEndpointOverrides {
  companionUrl?: string | null;
  ipfsGatewayUrl?: string | null;
  evmPaymasterUrl?: string | null;
  pythHermesUrl?: string | null;
  autoPublishTerms?: boolean;
}

export interface TrackedEvmMarketRef {
  readonly chainId: number;
  readonly kind: "core" | "pool" | "order";
  readonly contract: Address;
  readonly id: string;
}

function normalizeOptionalUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  return trimmed;
}

function readLocalStorageItem(key: string): string | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocalStorageItem(key: string, value: string | null): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (value === null) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Ignore restricted browser storage failures.
  }
}

export function readStoredEndpointOverrides(): RuntimeEndpointOverrides {
  const raw = readLocalStorageItem(RUNTIME_ENDPOINTS_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const result: RuntimeEndpointOverrides = {};
    for (const key of [
      "companionUrl",
      "ipfsGatewayUrl",
      "evmPaymasterUrl",
      "pythHermesUrl",
    ] as const) {
      if (record[key] === null || record[key] === "") {
        result[key] = null;
      } else if (typeof record[key] === "string") {
        const normalized = normalizeOptionalUrl(record[key]);
        if (normalized) result[key] = normalized;
      }
    }
    if (typeof record.autoPublishTerms === "boolean") {
      result.autoPublishTerms = record.autoPublishTerms;
    }
    return result;
  } catch {
    return {};
  }
}

export function resolveRuntimeEndpoints(
  overrides: RuntimeEndpointOverrides = readStoredEndpointOverrides(),
  env: EnvRecord = readPublicEnv(),
): RuntimeEndpoints {
  const companionUrl =
    overrides.companionUrl !== undefined
      ? normalizeOptionalUrl(overrides.companionUrl)
      : normalizeOptionalUrl(env.NEXT_PUBLIC_OPENBET_COMPANION_URL);
  const ipfsGatewayUrl =
    overrides.ipfsGatewayUrl !== undefined
      ? normalizeOptionalUrl(overrides.ipfsGatewayUrl)
      : normalizeOptionalUrl(env.NEXT_PUBLIC_OPENBET_IPFS_GATEWAY_URL);
  const evmPaymasterUrl =
    overrides.evmPaymasterUrl !== undefined
      ? normalizeOptionalUrl(overrides.evmPaymasterUrl)
      : normalizeOptionalUrl(env.NEXT_PUBLIC_EVM_PAYMASTER_URL);
  const pythHermesCandidate =
    overrides.pythHermesUrl !== undefined
      ? normalizeOptionalUrl(overrides.pythHermesUrl)
      : normalizeOptionalUrl(env.NEXT_PUBLIC_PYTH_HERMES_URL);
  const rawEnvAutoPublish = env.NEXT_PUBLIC_OPENBET_AUTO_PUBLISH_TERMS?.trim().toLowerCase();
  const envAutoPublish =
    rawEnvAutoPublish === "false" || rawEnvAutoPublish === "0" || rawEnvAutoPublish === "off"
      ? false
      : true;
  const autoPublishTerms =
    typeof overrides.autoPublishTerms === "boolean" ? overrides.autoPublishTerms : envAutoPublish;
  return {
    companionUrl,
    ipfsGatewayUrl,
    evmPaymasterUrl,
    pythHermesUrl: pythHermesCandidate ?? DEFAULT_PYTH_HERMES_URL,
    autoPublishTerms,
  };
}

let cachedSnapshotJson = "";
let cachedSnapshotValue: RuntimeEndpoints | null = null;

function getClientEndpointsSnapshot(): RuntimeEndpoints {
  const next = resolveRuntimeEndpoints();
  const nextJson = JSON.stringify(next);
  if (cachedSnapshotValue && nextJson === cachedSnapshotJson) {
    return cachedSnapshotValue;
  }
  cachedSnapshotJson = nextJson;
  cachedSnapshotValue = next;
  return next;
}

function getServerEndpointsSnapshot(): RuntimeEndpoints {
  return resolveRuntimeEndpoints({}, readPublicEnv());
}

function notifyEndpointsChanged(): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new Event(ENDPOINTS_CHANGE_EVENT));
  } catch {
    // Ignore synthetic event environments without Event constructor.
  }
}

export function writeRuntimeEndpoints(overrides: RuntimeEndpointOverrides): void {
  const cleaned: RuntimeEndpointOverrides = {};
  for (const key of [
    "companionUrl",
    "ipfsGatewayUrl",
    "evmPaymasterUrl",
    "pythHermesUrl",
  ] as const) {
    const raw = overrides[key];
    if (raw === undefined) continue;
    if (raw === null || (typeof raw === "string" && raw.trim() === "")) {
      cleaned[key] = null;
      continue;
    }
    const normalized = normalizeOptionalUrl(raw);
    if (normalized) cleaned[key] = normalized;
  }
  if (typeof overrides.autoPublishTerms === "boolean") {
    cleaned.autoPublishTerms = overrides.autoPublishTerms;
  }
  if (Object.keys(cleaned).length === 0) {
    writeLocalStorageItem(RUNTIME_ENDPOINTS_STORAGE_KEY, null);
  } else {
    writeLocalStorageItem(RUNTIME_ENDPOINTS_STORAGE_KEY, JSON.stringify(cleaned));
  }
  cachedSnapshotValue = null;
  notifyEndpointsChanged();
}

export function clearRuntimeEndpoints(): void {
  writeLocalStorageItem(RUNTIME_ENDPOINTS_STORAGE_KEY, null);
  cachedSnapshotValue = null;
  notifyEndpointsChanged();
}

function subscribeRuntimeEndpoints(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {};
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === RUNTIME_ENDPOINTS_STORAGE_KEY) {
      cachedSnapshotValue = null;
      onStoreChange();
    }
  };
  window.addEventListener(ENDPOINTS_CHANGE_EVENT, onStoreChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(ENDPOINTS_CHANGE_EVENT, onStoreChange);
    window.removeEventListener("storage", onStorage);
  };
}

/**
 * Reactive v1.1 service endpoints hook backed by `useSyncExternalStore`.
 * Deliberately uses zero `useState` hooks so component state-slot order in
 * existing SSR tests never shifts.
 */
export function useRuntimeEndpoints(): RuntimeEndpoints {
  return useSyncExternalStore(
    subscribeRuntimeEndpoints,
    getClientEndpointsSnapshot,
    getServerEndpointsSnapshot,
  );
}

export function readTrackedLocalEvmMarkets(chainId?: number): TrackedEvmMarketRef[] {
  const raw = readLocalStorageItem(TRACKED_EVM_MARKETS_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const entries: TrackedEvmMarketRef[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const cid = Number(record.chainId);
      if (!Number.isSafeInteger(cid) || cid <= 0) continue;
      if (chainId !== undefined && cid !== chainId) continue;
      const kind =
        record.kind === "core"
          ? "core"
          : record.kind === "pool"
            ? "pool"
            : record.kind === "order"
              ? "order"
              : null;
      if (!kind) continue;
      if (typeof record.contract !== "string" || !isAddress(record.contract)) continue;
      const contract = getAddress(record.contract);
      if (contract === zeroAddress) continue;
      if (typeof record.id !== "string" || !/^\d+$/.test(record.id)) continue;
      const id = BigInt(record.id).toString();
      const dedupeKey = `${cid}:${kind}:${contract.toLowerCase()}:${id}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      entries.push({ chainId: cid, kind, contract, id });
    }
    return entries;
  } catch {
    return [];
  }
}

export function trackLocalEvmMarket(ref: {
  chainId: number;
  kind: "core" | "pool" | "order";
  contract: string;
  id: bigint | string | number;
}): void {
  if (!Number.isSafeInteger(ref.chainId) || ref.chainId <= 0) return;
  if (ref.kind !== "core" && ref.kind !== "pool" && ref.kind !== "order") return;
  if (typeof ref.contract !== "string" || !isAddress(ref.contract)) return;
  const contract = getAddress(ref.contract);
  if (contract === zeroAddress) return;
  let id: string;
  try {
    id = BigInt(ref.id).toString();
  } catch {
    return;
  }
  const existing = readTrackedLocalEvmMarkets();
  const dedupeKey = `${ref.chainId}:${ref.kind}:${contract.toLowerCase()}:${id}`;
  const filtered = existing.filter(
    (entry) =>
      `${entry.chainId}:${entry.kind}:${entry.contract.toLowerCase()}:${entry.id}` !== dedupeKey,
  );
  filtered.push({ chainId: ref.chainId, kind: ref.kind, contract, id });
  const trimmed =
    filtered.length > MAX_TRACKED_EVM_MARKETS
      ? filtered.slice(filtered.length - MAX_TRACKED_EVM_MARKETS)
      : filtered;
  writeLocalStorageItem(TRACKED_EVM_MARKETS_STORAGE_KEY, JSON.stringify(trimmed));
}
