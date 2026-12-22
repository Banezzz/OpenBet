"use client";

import { useEffect, useRef, useState } from "react";

import {
  subscribeCompanionEvents,
  type CompanionEventType,
  type CompanionSseEvent,
  type CompanionSseStatus,
} from "../../lib/companion-sse";

export interface UseCompanionLiveSyncParams {
  companionUrl?: string | null;
  marketKey?: string;
  termsHash?: string;
  family?: string;
  chainId?: number | string;
  cluster?: string;
  onUpdate?: () => void;
  /** Polling fallback cadence when SSE is unavailable or disabled. */
  pollIntervalMs?: number;
}

export interface CompanionLiveSyncState {
  syncStatus: CompanionSseStatus;
}

const LIVE_EVENT_TYPES: ReadonlySet<CompanionEventType> = new Set([
  "market.updated",
  "proposal.updated",
  "ticket.published",
  "terms.published",
]);

const DEFAULT_POLL_INTERVAL_MS = 15_000;

/**
 * Canonical 5-part SSE market key broadcast by the Companion indexer:
 * `evm:<chainId>:<kind>:<lowercase contract>:<id>`.
 */
export function buildEvmLiveMarketKey(params: {
  chainId: number;
  kind: "core" | "pool" | "order";
  contract: string;
  id: bigint | string | number;
}): string {
  return `evm:${params.chainId}:${params.kind}:${params.contract.toLowerCase()}:${params.id.toString()}`;
}

function normalizeValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text.toLowerCase() : null;
}

function collectMarketKeys(data: Record<string, unknown>): string[] {
  const keys: string[] = [];
  if (typeof data.marketKey === "string" && data.marketKey.trim() !== "") {
    keys.push(data.marketKey);
  }
  if (Array.isArray(data.marketKeys)) {
    for (const entry of data.marketKeys) {
      if (typeof entry === "string" && entry.trim() !== "") keys.push(entry);
    }
  }
  return keys;
}

interface ParsedEvmMarketKey {
  readonly family: "evm";
  readonly chainId: string;
  readonly kind: string | null;
  readonly contract: string;
  readonly id: string;
}

interface ParsedSolanaMarketKey {
  readonly family: "solana";
  readonly cluster: string | null;
  readonly program: string;
  readonly market: string;
}

type ParsedMarketKey = ParsedEvmMarketKey | ParsedSolanaMarketKey;

function normalizeDecimalKey(value: string): string {
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    try {
      return BigInt(trimmed).toString();
    } catch {
      return trimmed;
    }
  }
  return trimmed.toLowerCase();
}

function parseComparableMarketKey(key: string): ParsedMarketKey | null {
  const trimmed = key.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(":");
  const family = parts[0]?.toLowerCase();
  if (family === "evm") {
    if (parts.length === 4) {
      const [, chainId, contract, id] = parts;
      if (!chainId || !contract || !id) return null;
      return {
        family: "evm",
        chainId: normalizeDecimalKey(chainId),
        kind: null,
        contract: contract.toLowerCase(),
        id: normalizeDecimalKey(id),
      };
    }
    if (parts.length === 5) {
      const [, chainId, kind, contract, id] = parts;
      if (!chainId || !kind || !contract || !id) return null;
      const normalizedKind = kind.toLowerCase();
      return {
        family: "evm",
        chainId: normalizeDecimalKey(chainId),
        // Companion may emit `market` when a ticket omitted an explicit market kind.
        kind: normalizedKind === "market" ? null : normalizedKind,
        contract: contract.toLowerCase(),
        id: normalizeDecimalKey(id),
      };
    }
    return null;
  }
  if (family === "solana") {
    if (parts.length === 3) {
      const [, program, market] = parts;
      if (!program || !market) return null;
      return { family: "solana", cluster: null, program, market };
    }
    if (parts.length === 4) {
      const [, cluster, program, market] = parts;
      if (!cluster || !program || !market) return null;
      return {
        family: "solana",
        cluster: cluster.toLowerCase(),
        program,
        market,
      };
    }
  }
  return null;
}

/**
 * Compares two market keys across their canonical 4-part / 5-part EVM and
 * 3-part / 4-part Solana alias shapes. EVM addresses compare case-insensitively
 * while Solana Base58 program and market pubkeys stay case-sensitive. The
 * EVM `market` kind is a wildcard that matches `core`, `pool`, and `order`.
 */
export function marketKeysMatch(
  wantedKey: string,
  candidateKey: string,
  clusterHint?: string | null,
): boolean {
  const wantedRaw = wantedKey.trim();
  const candidateRaw = candidateKey.trim();
  if (!wantedRaw || !candidateRaw) return false;
  if (wantedRaw === candidateRaw) return true;
  const wanted = parseComparableMarketKey(wantedRaw);
  const candidate = parseComparableMarketKey(candidateRaw);
  if (!wanted || !candidate) {
    return normalizeValue(wantedRaw) === normalizeValue(candidateRaw);
  }
  if (wanted.family !== candidate.family) return false;
  if (wanted.family === "evm" && candidate.family === "evm") {
    if (wanted.chainId !== candidate.chainId) return false;
    if (wanted.contract !== candidate.contract) return false;
    if (wanted.id !== candidate.id) return false;
    if (wanted.kind !== null && candidate.kind !== null && wanted.kind !== candidate.kind) {
      return false;
    }
    return true;
  }
  if (wanted.family === "solana" && candidate.family === "solana") {
    if (wanted.program !== candidate.program) return false;
    if (wanted.market !== candidate.market) return false;
    if (wanted.cluster !== null && candidate.cluster !== null) {
      return wanted.cluster === candidate.cluster;
    }
    // A missing cluster on either side is compatible with any cluster hint.
    void clusterHint;
    return true;
  }
  return false;
}

export function eventMatches(
  params: Pick<
    UseCompanionLiveSyncParams,
    "marketKey" | "termsHash" | "family" | "chainId" | "cluster"
  >,
  event: CompanionSseEvent,
): boolean {
  if (!LIVE_EVENT_TYPES.has(event.type)) return false;
  const data = (event.data ?? {}) as Record<string, unknown>;
  const marketKeys = collectMarketKeys(data);

  if (params.marketKey) {
    const wanted = params.marketKey;
    if (
      marketKeys.length > 0 &&
      !marketKeys.some((key) => marketKeysMatch(wanted, key, params.cluster))
    ) {
      return false;
    }
  }

  if (params.termsHash) {
    const wantedTermsHash = normalizeValue(params.termsHash);
    const eventTermsHash = normalizeValue(data.termsHash ?? data.terms_hash);
    if (eventTermsHash && eventTermsHash !== wantedTermsHash) {
      return false;
    }
    // A terms.published event with a different hash but no market key must
    // never trigger a refresh for this market.
    if (
      event.type === "terms.published" &&
      !eventTermsHash &&
      params.marketKey &&
      marketKeys.length === 0
    ) {
      return false;
    }
  }

  if (params.family) {
    const wanted = normalizeValue(params.family);
    const eventFamily = normalizeValue(data.family);
    if (eventFamily && eventFamily !== wanted) return false;
    if (!eventFamily && marketKeys.length > 0 && wanted) {
      if (!marketKeys.some((key) => key.toLowerCase().startsWith(`${wanted}:`))) return false;
    }
  }

  if (params.chainId !== undefined && params.chainId !== null) {
    const wanted = normalizeDecimalKey(String(params.chainId));
    const rawEventChainId = data.chainId ?? data.chain_id;
    const eventChainId =
      rawEventChainId === undefined || rawEventChainId === null
        ? null
        : normalizeDecimalKey(String(rawEventChainId));
    if (eventChainId && eventChainId !== wanted) return false;
    if (!eventChainId && marketKeys.length > 0) {
      if (
        !marketKeys.some((key) => {
          const parsed = parseComparableMarketKey(key);
          if (parsed && parsed.family === "evm") return parsed.chainId === wanted;
          return key.toLowerCase().startsWith(`evm:${wanted}:`);
        })
      ) {
        return false;
      }
    }
  }

  if (params.cluster) {
    const wanted = normalizeValue(params.cluster);
    const eventCluster = normalizeValue(data.cluster);
    if (eventCluster && eventCluster !== wanted) return false;
    if (!eventCluster && marketKeys.length > 0 && wanted) {
      if (
        !marketKeys.some((key) => {
          const parsed = parseComparableMarketKey(key);
          if (parsed && parsed.family === "solana") {
            return parsed.cluster === null || parsed.cluster === wanted;
          }
          return key.toLowerCase().startsWith(`solana:${wanted}:`);
        })
      ) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Subscribes to Companion SSE updates for a market. Matching
 * `market.updated`, `proposal.updated`, `ticket.published`, and
 * `terms.published` frames invoke `onUpdate`, while polling stays active at
 * the normal cadence whenever SSE is `"polling-fallback"`, `"disabled"`, or
 * `"reconnecting"`, and at a low-frequency safety cadence while `"connected"`
 * so dropped or buffered frames cannot leave market detail views stale.
 */
export function useCompanionLiveSync(
  params: UseCompanionLiveSyncParams = {},
): CompanionLiveSyncState {
  const {
    companionUrl,
    marketKey,
    termsHash,
    family,
    chainId,
    cluster,
    onUpdate,
    pollIntervalMs,
  } = params;
  const normalizedCompanionUrl =
    typeof companionUrl === "string" ? companionUrl.trim().replace(/\/+$/, "") : "";
  const [syncStatus, setSyncStatus] = useState<CompanionSseStatus>(() =>
    normalizedCompanionUrl ? "reconnecting" : "disabled",
  );
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;

  useEffect(() => {
    let cancelled = false;
    const base = typeof companionUrl === "string" ? companionUrl.trim().replace(/\/+$/, "") : "";
    if (!base) {
      setSyncStatus("disabled");
      return;
    }
    setSyncStatus("reconnecting");
    const subscription = subscribeCompanionEvents({
      companionUrl: base,
      marketKey,
      termsHash,
      family,
      chainId,
      cluster,
      onEvent: (event) => {
        if (cancelled) return;
        if (
          !eventMatches({ marketKey, termsHash, family, chainId, cluster }, event)
        ) {
          return;
        }
        onUpdateRef.current?.();
      },
      onStatusChange: (status) => {
        if (!cancelled) setSyncStatus(status);
      },
    });
    if (cancelled) {
      subscription.unsubscribe();
    }
    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, [companionUrl, marketKey, termsHash, family, chainId, cluster]);

  useEffect(() => {
    if (typeof setInterval !== "function") return;
    const hasCompanion =
      typeof companionUrl === "string" && companionUrl.trim().length > 0;
    const baseIntervalMs =
      typeof pollIntervalMs === "number" && Number.isFinite(pollIntervalMs) && pollIntervalMs >= 1000
        ? Math.floor(pollIntervalMs)
        : DEFAULT_POLL_INTERVAL_MS;
    const intervalMs =
      hasCompanion && syncStatus === "connected"
        ? Math.max(baseIntervalMs * 4, 60_000)
        : baseIntervalMs;
    const handle = setInterval(() => {
      onUpdateRef.current?.();
    }, intervalMs);
    const maybeUnref = handle as unknown as { unref?: () => void };
    if (typeof maybeUnref.unref === "function") maybeUnref.unref();
    return () => clearInterval(handle);
  }, [companionUrl, syncStatus, pollIntervalMs]);

  return { syncStatus };
}
