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

function eventMatches(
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
    const wanted = normalizeValue(params.marketKey);
    if (marketKeys.length > 0 && !marketKeys.some((key) => normalizeValue(key) === wanted)) {
      return false;
    }
  }

  if (params.termsHash) {
    const eventTermsHash = normalizeValue(data.termsHash ?? data.terms_hash);
    if (eventTermsHash && eventTermsHash !== normalizeValue(params.termsHash)) {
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
    const wanted = normalizeValue(params.chainId);
    const eventChainId = normalizeValue(data.chainId ?? data.chain_id);
    if (eventChainId && eventChainId !== wanted) return false;
    if (!eventChainId && marketKeys.length > 0 && wanted) {
      if (
        !marketKeys.some((key) => key.toLowerCase().startsWith(`evm:${wanted}:`))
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
      if (!marketKeys.some((key) => key.toLowerCase().startsWith(`solana:${wanted}:`))) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Subscribes to Companion SSE updates for a market. Matching
 * `market.updated`, `proposal.updated`, `ticket.published`, and
 * `terms.published` frames invoke `onUpdate`, while polling stays active as a
 * fallback whenever SSE is `"polling-fallback"` or `"disabled"`.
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
    const hasCompanion =
      typeof companionUrl === "string" && companionUrl.trim().length > 0;
    const shouldPoll =
      !hasCompanion || syncStatus === "polling-fallback" || syncStatus === "disabled";
    if (!shouldPoll || typeof setInterval !== "function") return;
    const intervalMs =
      typeof pollIntervalMs === "number" && Number.isFinite(pollIntervalMs) && pollIntervalMs >= 1000
        ? Math.floor(pollIntervalMs)
        : DEFAULT_POLL_INTERVAL_MS;
    const handle = setInterval(() => {
      onUpdateRef.current?.();
    }, intervalMs);
    const maybeUnref = handle as unknown as { unref?: () => void };
    if (typeof maybeUnref.unref === "function") maybeUnref.unref();
    return () => clearInterval(handle);
  }, [companionUrl, syncStatus, pollIntervalMs]);

  return { syncStatus };
}
