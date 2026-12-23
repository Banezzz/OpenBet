"use client";

import { useEffect, useMemo, useState } from "react";
import { ArrowRight, RefreshCw } from "lucide-react";
import { getAddress, isAddress, zeroAddress, type Address } from "viem";
import { usePublicClient } from "wagmi";

import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { OpenBetOrderABI } from "../abi/OpenBetOrder";
import { OpenBetPoolABI } from "../abi/OpenBetPool";
import { buildMarketQuery } from "../lib/links";
import { useDeploymentOverride, useI18n } from "./Providers";
import { parseIntegerBigInt } from "./guards";
import { readTrackedLocalEvmMarkets, useRuntimeEndpoints } from "./runtime-settings";
import { LiveSyncBadge, useCompanionLiveSync } from "./shared";
import {
  Card,
  Field,
  InlineAlert,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
  StatusPill,
  useNavigateQuery,
} from "./ui";

const PAGE_SIZE = 5;
const MAX_PAGES = 10;
const CORE_STATUS_KEYS = ["NONE", "OPEN", "LOCKED", "CANCELLED", "RESOLVED"] as const;
const POOL_STATUS_KEYS = ["NONE", "OPEN", "RESOLVED"] as const;
const ORDER_STATUS_KEYS = ["NONE", "OPEN", "CANCELLED", "RESOLVED"] as const;

type FilterKind = "all" | "core" | "pool" | "order";
type JumpKind = "core" | "pool" | "order";

interface ExplorerItem {
  kind: "core" | "pool" | "order";
  id: bigint;
  status: number;
  token: Address;
  resolver: Address;
  primary: Address;
  contract: Address;
}

interface ExplorerCounts {
  bets: bigint;
  pools: bigint;
  orders?: bigint;
}

function shortAddress(value: string): string {
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

function parseAddressValue(value: unknown): Address {
  if (typeof value !== "string") return zeroAddress;
  const trimmed = value.trim();
  if (!isAddress(trimmed)) return zeroAddress;
  try {
    return getAddress(trimmed);
  } catch {
    return zeroAddress;
  }
}

function parseCompanionMarkets(payload: unknown, chainId: number): ExplorerItem[] {
  if (!payload || typeof payload !== "object") return [];
  const record = payload as Record<string, unknown>;
  if (record.ok !== true || !Array.isArray(record.markets)) return [];
  const items: ExplorerItem[] = [];
  const seen = new Set<string>();
  for (const raw of record.markets) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    if (entry.family !== undefined && entry.family !== "evm") continue;
    if (Number(entry.chainId) !== chainId) continue;
    const kind =
      entry.kind === "core" || entry.kind === "pool" || entry.kind === "order"
        ? entry.kind
        : null;
    if (!kind) continue;
    const contract = parseAddressValue(entry.contract);
    if (contract === zeroAddress) continue;
    const marketIdRaw = entry.marketId ?? entry.id;
    const marketId =
      typeof marketIdRaw === "string"
        ? marketIdRaw
        : typeof marketIdRaw === "number" && Number.isSafeInteger(marketIdRaw)
          ? marketIdRaw.toString()
          : "";
    if (!/^\d+$/.test(marketId) || marketId === "") continue;
    const id = BigInt(marketId);
    const key = `${kind}:${contract.toLowerCase()}:${id.toString()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const primaryRaw = kind === "pool" ? entry.creator : entry.maker;
    items.push({
      kind,
      id,
      status: Number(entry.status ?? 0),
      token: parseAddressValue(entry.token),
      resolver: parseAddressValue(entry.resolver),
      primary: parseAddressValue(primaryRaw),
      contract,
    });
  }
  return items;
}

export function MarketExplorer() {
  const { dict } = useI18n();
  const { activeChainId, resolvedDeployment } = useDeploymentOverride();
  const { companionUrl } = useRuntimeEndpoints();
  const publicClient = usePublicClient({ chainId: activeChainId });
  const navigateQuery = useNavigateQuery();

  const coreAddress = resolvedDeployment.contracts?.core ?? null;
  const poolAddress = resolvedDeployment.contracts?.pool ?? null;
  const orderAddress = resolvedDeployment.contracts?.order ?? null;

  const [filter, setFilter] = useState<FilterKind>("all");
  const [page, setPage] = useState(0);
  const [counts, setCounts] = useState<ExplorerCounts>({ bets: 0n, pools: 0n });
  const [countsLoaded, setCountsLoaded] = useState(false);
  const [countsError, setCountsError] = useState(false);
  const [items, setItems] = useState<ExplorerItem[]>([]);
  const [itemsError, setItemsError] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [jumpKind, setJumpKind] = useState<JumpKind>("core");
  const [jumpId, setJumpId] = useState("");
  const [jumpError, setJumpError] = useState<string | null>(null);
  const [companionItems, setCompanionItems] = useState<ExplorerItem[]>([]);

  const { syncStatus } = useCompanionLiveSync({
    companionUrl,
    family: "evm",
    chainId: activeChainId,
    onUpdate: () => setRefreshKey((value) => value + 1),
  });

  useEffect(() => {
    setPage(0);
  }, [activeChainId, filter]);

  useEffect(() => {
    let cancelled = false;
    setCountsLoaded(false);
    setCountsError(false);
    if (!publicClient) {
      setCounts({ bets: 0n, pools: 0n, orders: 0n });
      setCountsLoaded(true);
      return;
    }
    void (async () => {
      try {
        const [nextBetId, nextPoolId, nextOrderId] = await Promise.all([
          coreAddress
            ? publicClient.readContract({
                address: coreAddress,
                abi: OpenBetCoreABI,
                functionName: "nextBetId",
              })
            : Promise.resolve(1n),
          poolAddress
            ? publicClient.readContract({
                address: poolAddress,
                abi: OpenBetPoolABI,
                functionName: "nextPoolId",
              })
            : Promise.resolve(1n),
          orderAddress
            ? publicClient.readContract({
                address: orderAddress,
                abi: OpenBetOrderABI,
                functionName: "nextOrderId",
              })
            : Promise.resolve(1n),
        ]);
        let orders = nextOrderId > 1n ? nextOrderId - 1n : 0n;
        if (orderAddress) {
          const tracked = readTrackedLocalEvmMarkets(activeChainId).filter(
            (entry) =>
              entry.kind === "order" &&
              entry.contract.toLowerCase() === orderAddress.toLowerCase(),
          );
          if (BigInt(tracked.length) > orders) orders = BigInt(tracked.length);
        }
        if (!cancelled) {
          setCounts({
            bets: nextBetId > 1n ? nextBetId - 1n : 0n,
            pools: nextPoolId > 1n ? nextPoolId - 1n : 0n,
            orders,
          });
          setCountsLoaded(true);
          setCountsError(false);
        }
      } catch {
        if (!cancelled) {
          setCounts({ bets: 0n, pools: 0n, orders: 0n });
          setCountsLoaded(true);
          setCountsError(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    publicClient,
    activeChainId,
    coreAddress,
    poolAddress,
    orderAddress,
    refreshKey,
  ]);

  useEffect(() => {
    let cancelled = false;
    const base =
      typeof companionUrl === "string" ? companionUrl.trim().replace(/\/+$/, "") : "";
    if (!base || typeof fetch !== "function") {
      setCompanionItems([]);
      return;
    }
    const params = new URLSearchParams({
      family: "evm",
      chainId: activeChainId.toString(),
    });
    void (async () => {
      try {
        const response = await fetch(`${base}/v1/markets?${params.toString()}`, {
          method: "GET",
          headers: { Accept: "application/json" },
        });
        if (!response.ok) {
          if (!cancelled) setCompanionItems([]);
          return;
        }
        const payload: unknown = await response.json();
        if (!cancelled) setCompanionItems(parseCompanionMarkets(payload, activeChainId));
      } catch {
        if (!cancelled) setCompanionItems([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [companionUrl, activeChainId, refreshKey]);

  const isError = countsError || itemsError;
  const ordersCount = counts.orders ?? 0n;

  const totalCount =
    filter === "core"
      ? counts.bets
      : filter === "pool"
        ? counts.pools
        : filter === "order"
          ? ordersCount
          : [counts.bets, counts.pools, ordersCount].reduce(
              (max, value) => (value > max ? value : max),
              0n,
            );

  const pageCount = useMemo(() => {
    if (totalCount <= 0n) return 0;
    const pages = (totalCount + BigInt(PAGE_SIZE) - 1n) / BigInt(PAGE_SIZE);
    return Number(pages > BigInt(MAX_PAGES) ? BigInt(MAX_PAGES) : pages);
  }, [totalCount]);

  useEffect(() => {
    if (pageCount > 0 && page >= pageCount) setPage(pageCount - 1);
  }, [page, pageCount]);

  const pageIds = useMemo(() => {
    const offset = BigInt(page * PAGE_SIZE);
    const makeIds = (count: bigint): bigint[] => {
      if (offset >= count) return [];
      const result: bigint[] = [];
      const remaining = count - offset;
      const take = Number(remaining < BigInt(PAGE_SIZE) ? remaining : BigInt(PAGE_SIZE));
      for (let index = 0; index < take; index += 1) {
        result.push(count - offset - BigInt(index));
      }
      return result;
    };
    const orderIds = filter === "all" || filter === "order" ? makeIds(ordersCount) : [];
    if (
      orderAddress &&
      (filter === "all" || filter === "order") &&
      typeof window !== "undefined"
    ) {
      const seen = new Set(orderIds.map((id) => id.toString()));
      for (const entry of readTrackedLocalEvmMarkets(activeChainId)) {
        if (entry.kind !== "order") continue;
        if (entry.contract.toLowerCase() !== orderAddress.toLowerCase()) continue;
        if (seen.has(entry.id)) continue;
        try {
          const id = BigInt(entry.id);
          if (id > 0n) {
            seen.add(entry.id);
            orderIds.push(id);
          }
        } catch {
          // Ignore malformed tracked IDs.
        }
      }
    }
    return {
      bets: filter === "all" || filter === "core" ? makeIds(counts.bets) : [],
      pools: filter === "all" || filter === "pool" ? makeIds(counts.pools) : [],
      orders: orderIds,
    };
  }, [filter, page, counts, ordersCount, activeChainId, orderAddress]);

  useEffect(() => {
    let cancelled = false;
    if (!publicClient || !countsLoaded) {
      setItems([]);
      setIsLoading(false);
      return;
    }
    if (
      pageIds.bets.length === 0 &&
      pageIds.pools.length === 0 &&
      pageIds.orders.length === 0
    ) {
      setItems([]);
      setIsLoading(false);
      setItemsError(false);
      return;
    }
    setIsLoading(true);
    setItemsError(false);
    void (async () => {
      try {
        const results: ExplorerItem[] = [];
        if (coreAddress && pageIds.bets.length > 0) {
          const bets = await Promise.all(
            pageIds.bets.map(async (betId) => {
              const raw = await publicClient.readContract({
                address: coreAddress,
                abi: OpenBetCoreABI,
                functionName: "getBet",
                args: [betId],
              });
              return {
                kind: "core" as const,
                id: betId,
                status: Number(raw.status),
                token: raw.token,
                resolver: raw.resolver,
                primary: raw.maker,
                contract: coreAddress,
              };
            }),
          );
          results.push(...bets);
        }
        if (poolAddress && pageIds.pools.length > 0) {
          const pools = await Promise.all(
            pageIds.pools.map(async (poolId) => {
              const raw = await publicClient.readContract({
                address: poolAddress,
                abi: OpenBetPoolABI,
                functionName: "getPool",
                args: [poolId],
              });
              return {
                kind: "pool" as const,
                id: poolId,
                status: Number(raw.status),
                token: raw.token,
                resolver: raw.resolver,
                primary: raw.creator,
                contract: poolAddress,
              };
            }),
          );
          results.push(...pools);
        }
        if (orderAddress && pageIds.orders.length > 0) {
          const orders = await Promise.all(
            pageIds.orders.map(async (orderId) => {
              const raw = await publicClient.readContract({
                address: orderAddress,
                abi: OpenBetOrderABI,
                functionName: "getOrder",
                args: [orderId],
              });
              return {
                kind: "order" as const,
                id: orderId,
                status: Number(raw.status),
                token: raw.token,
                resolver: raw.resolver,
                primary: raw.maker,
                contract: orderAddress,
              };
            }),
          );
          results.push(...orders);
        }
        if (!cancelled) {
          setItems(results);
          setIsLoading(false);
        }
      } catch {
        if (!cancelled) {
          setItems([]);
          setIsLoading(false);
          setItemsError(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    publicClient,
    countsLoaded,
    pageIds,
    coreAddress,
    poolAddress,
    orderAddress,
  ]);

  const mergedItems = useMemo(() => {
    const seen = new Set<string>();
    const merged: ExplorerItem[] = [];
    for (const item of [...items, ...companionItems]) {
      const key = `${item.kind}:${item.contract.toLowerCase()}:${item.id.toString()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
    return merged;
  }, [items, companionItems]);

  const handleMarketClick = (item: ExplorerItem) => {
    const query = buildMarketQuery({
      chainId: activeChainId,
      kind: item.kind,
      contract: item.contract,
      id: item.id,
    });
    navigateQuery(query);
  };

  const handleJump = () => {
    setJumpError(null);
    const contract =
      jumpKind === "core"
        ? coreAddress
        : jumpKind === "pool"
          ? poolAddress
          : orderAddress;
    if (!contract) {
      setJumpError(dict.common.notFound);
      return;
    }
    const id = parseIntegerBigInt(jumpId);
    if (id === null || id === 0n) {
      setJumpError(dict.common.invalidInput);
      return;
    }
    const query = buildMarketQuery({
      chainId: activeChainId,
      kind: jumpKind,
      contract,
      id,
    });
    navigateQuery(query);
  };

  const coreItems = mergedItems.filter((item) => item.kind === "core");
  const poolItems = mergedItems.filter((item) => item.kind === "pool");
  const orderItems = mergedItems.filter((item) => item.kind === "order");

  const renderItem = (item: ExplorerItem) => {
    const statusLabel =
      item.kind === "core"
        ? dict.core.status[CORE_STATUS_KEYS[item.status] ?? "NONE"]
        : item.kind === "pool"
          ? dict.pool.status[POOL_STATUS_KEYS[item.status] ?? "NONE"]
          : dict.order.status[ORDER_STATUS_KEYS[item.status] ?? "NONE"];
    const idLabel =
      item.kind === "core"
        ? dict.core.betIdLabel
        : item.kind === "pool"
          ? dict.pool.poolIdLabel
          : dict.order.orderIdLabel;
    const primaryLabel =
      item.kind === "core"
        ? dict.core.makerLabel
        : item.kind === "pool"
          ? dict.pool.creatorLabel
          : dict.order.makerLabel;
    return (
      <button
        key={`${item.kind}:${item.id.toString()}`}
        type="button"
        onClick={() => handleMarketClick(item)}
        className="flex w-full items-center justify-between gap-4 border border-[var(--border)] bg-[var(--surface-elevated)] px-4 py-3 text-left transition-colors hover:border-[var(--border-strong)]"
      >
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono-tabular text-sm font-semibold">
              {`${idLabel} #${item.id.toString()}`}
            </span>
            <StatusPill>{statusLabel}</StatusPill>
            {item.kind === "order" ? <StatusPill>{dict.order.title}</StatusPill> : null}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--muted)]">
            <span className="font-mono-tabular">
              {`${dict.common.token}: ${shortAddress(item.token)}`}
            </span>
            <span className="font-mono-tabular">
              {`${dict.common.resolver}: ${shortAddress(item.resolver)}`}
            </span>
            <span className="font-mono-tabular">
              {`${primaryLabel}: ${shortAddress(item.primary)}`}
            </span>
          </div>
        </div>
        <ArrowRight aria-hidden className="h-4 w-4 shrink-0 text-[var(--muted)]" />
      </button>
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{dict.nav.home}</h1>
          <p className="mt-1 text-sm text-[var(--muted)]">{dict.meta.tagline}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <LiveSyncBadge status={syncStatus} />
          <button
            type="button"
            onClick={() => navigateQuery("view=core")}
            className={PRIMARY_BUTTON_CLASS}
          >
            {dict.nav.createBet}
          </button>
          <button
            type="button"
            onClick={() => navigateQuery("view=pool")}
            className={SECONDARY_BUTTON_CLASS}
          >
            {dict.nav.createPool}
          </button>
          <button
            type="button"
            onClick={() => navigateQuery("view=order")}
            className={SECONDARY_BUTTON_CLASS}
          >
            {dict.order.createTitle}
          </button>
        </div>
      </div>

      {!coreAddress && !poolAddress && !orderAddress ? (
        <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm text-[var(--muted)]">
          {dict.common.notFound}
        </p>
      ) : null}

      <Card title={dict.nav.joinByLink}>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <Field label={dict.common.outcome} className="sm:w-40">
            <select
              value={jumpKind}
              onChange={(event) => setJumpKind(event.target.value as JumpKind)}
              className={INPUT_CLASS}
            >
              <option value="core">{dict.nav.core}</option>
              <option value="pool">{dict.nav.pool}</option>
              <option value="order">{dict.order.title}</option>
            </select>
          </Field>
          <Field
            label={
              jumpKind === "core"
                ? dict.core.betIdLabel
                : jumpKind === "pool"
                  ? dict.pool.poolIdLabel
                  : dict.order.orderIdLabel
            }
            error={jumpError}
            className="flex-1"
          >
            <input
              type="text"
              inputMode="numeric"
              value={jumpId}
              onChange={(event) => setJumpId(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              className={`${INPUT_CLASS} font-mono-tabular`}
            />
          </Field>
          <button type="button" onClick={handleJump} className={SECONDARY_BUTTON_CLASS}>
            {dict.common.submit}
          </button>
        </div>
      </Card>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1">
          {(
            [
              { key: "all", label: dict.nav.home },
              { key: "core", label: dict.nav.core },
              { key: "pool", label: dict.nav.pool },
              { key: "order", label: dict.order.title },
            ] as Array<{ key: FilterKind; label: string }>
          ).map((tab) => {
            const active = filter === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => setFilter(tab.key)}
                aria-pressed={active}
                className={`border px-3 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]"
                    : "border-[var(--border)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--fg)]"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={() => setRefreshKey((value) => value + 1)}
          className={SMALL_BUTTON_CLASS}
        >
          <RefreshCw aria-hidden className="h-3.5 w-3.5" />
          {dict.common.refresh}
        </button>
      </div>

      {isLoading || !countsLoaded ? (
        <div className="flex items-center gap-2 text-sm text-[var(--muted)]">
          <Spinner />
          {dict.common.loading}
        </div>
      ) : isError ? (
        <InlineAlert tone="strong">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>{dict.common.rpcError}</span>
            <button
              type="button"
              onClick={() => setRefreshKey((value) => value + 1)}
              className={SMALL_BUTTON_CLASS}
            >
              <RefreshCw aria-hidden className="h-3.5 w-3.5" />
              {dict.common.retry}
            </button>
          </div>
        </InlineAlert>
      ) : mergedItems.length === 0 ? (
        <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-6 text-center text-sm text-[var(--muted)]">
          {dict.common.notFound}
        </p>
      ) : (
        <div className="space-y-6">
          {coreItems.length > 0 ? (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold uppercase tracking-wide">{dict.nav.core}</h2>
              <div className="space-y-2">{coreItems.map(renderItem)}</div>
            </section>
          ) : null}
          {poolItems.length > 0 ? (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold uppercase tracking-wide">{dict.nav.pool}</h2>
              <div className="space-y-2">{poolItems.map(renderItem)}</div>
            </section>
          ) : null}
          {orderItems.length > 0 ? (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold uppercase tracking-wide">
                {dict.order.title}
              </h2>
              <div className="space-y-2">{orderItems.map(renderItem)}</div>
            </section>
          ) : null}
        </div>
      )}

      {pageCount > 1 ? (
        <div className="flex flex-wrap items-center gap-1">
          {Array.from({ length: pageCount }, (_, index) => index).map((pageIndex) => (
            <button
              key={pageIndex}
              type="button"
              onClick={() => setPage(pageIndex)}
              aria-pressed={pageIndex === page}
              className={`border px-2.5 py-1 font-mono-tabular text-xs ${
                pageIndex === page
                  ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]"
                  : "border-[var(--border)] hover:border-[var(--border-strong)]"
              }`}
            >
              {(pageIndex + 1).toString()}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
