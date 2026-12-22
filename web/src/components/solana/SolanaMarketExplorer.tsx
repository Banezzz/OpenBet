"use client";

import { useEffect, useMemo, useState } from "react";
import { ArrowRight, RefreshCw } from "lucide-react";

import { buildSolanaMarketQuery } from "../../lib/links";
import { parseSolanaPubkey } from "../../solana/base58";
import type { SolanaBetMarketSummary, SolanaPoolMarketSummary } from "../../solana/rpc";
import { useI18n, useSolana } from "../Providers";
import { shortenAddress } from "../guards";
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
} from "../ui";

type FilterKind = "all" | "core" | "pool";
type MarketKind = "core" | "pool";

interface ExplorerMarketItem {
  kind: MarketKind;
  address: string;
  status: string;
  mint: string;
  primary: string;
  createdSlot: bigint;
  createdAt: bigint;
}

function compareMarketsDescending(a: ExplorerMarketItem, b: ExplorerMarketItem): number {
  if (a.createdSlot !== b.createdSlot) return a.createdSlot > b.createdSlot ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? -1 : 1;
  return 0;
}

function toCoreItem(market: SolanaBetMarketSummary): ExplorerMarketItem {
  return {
    kind: "core",
    address: market.address,
    status: market.status,
    mint: market.mint,
    primary: market.maker,
    createdSlot: market.createdSlot,
    createdAt: market.createdAt,
  };
}

function toPoolItem(market: SolanaPoolMarketSummary): ExplorerMarketItem {
  return {
    kind: "pool",
    address: market.address,
    status: market.status,
    mint: market.mint,
    primary: market.creator,
    createdSlot: market.createdSlot,
    createdAt: market.createdAt,
  };
}

export function SolanaMarketExplorer() {
  const { dict } = useI18n();
  const { activeCluster, resolvedSolanaDeployment, rpc } = useSolana();
  const navigateQuery = useNavigateQuery();

  const programId = resolvedSolanaDeployment.programId;

  const [filter, setFilter] = useState<FilterKind>("all");
  const [items, setItems] = useState<ExplorerMarketItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isError, setIsError] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [kind, setKind] = useState<MarketKind>("core");
  const [marketInput, setMarketInput] = useState("");
  const [openError, setOpenError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (programId === null) {
      setItems([]);
      setIsLoading(false);
      setIsError(false);
      return;
    }
    setIsLoading(true);
    setIsError(false);
    void (async () => {
      try {
        const requests: Array<Promise<ExplorerMarketItem[]>> = [];
        if (filter === "all" || filter === "core") {
          requests.push(
            rpc
              .listRecentMarkets(programId, "core")
              .then((markets) => markets.map(toCoreItem).sort(compareMarketsDescending)),
          );
        }
        if (filter === "all" || filter === "pool") {
          requests.push(
            rpc
              .listRecentMarkets(programId, "pool")
              .then((markets) => markets.map(toPoolItem).sort(compareMarketsDescending)),
          );
        }
        const lists = await Promise.all(requests);
        if (!cancelled) {
          setItems(lists.flat());
          setIsLoading(false);
          setIsError(false);
        }
      } catch {
        if (!cancelled) {
          setItems([]);
          setIsLoading(false);
          setIsError(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [programId, rpc, filter, refreshKey]);

  const coreItems = useMemo(() => items.filter((item) => item.kind === "core"), [items]);
  const poolItems = useMemo(() => items.filter((item) => item.kind === "pool"), [items]);

  const handleOpenByPda = () => {
    setOpenError(null);
    if (programId === null) {
      setOpenError(dict.solana.explorer.noProgram);
      return;
    }
    const market = parseSolanaPubkey(marketInput);
    if (market === null) {
      setOpenError(dict.solana.tx.invalidPubkey);
      return;
    }
    navigateQuery(
      buildSolanaMarketQuery({
        cluster: activeCluster,
        kind,
        program: programId,
        market,
      }),
    );
  };

  const handleOpenMarket = (item: ExplorerMarketItem) => {
    if (programId === null) return;
    navigateQuery(
      buildSolanaMarketQuery({
        cluster: activeCluster,
        kind: item.kind,
        program: programId,
        market: item.address,
      }),
    );
  };

  const renderItem = (item: ExplorerMarketItem) => {
    const statusLabel =
      item.kind === "core"
        ? (dict.solana.coreDetail.status[
            item.status as keyof typeof dict.solana.coreDetail.status
          ] ?? dict.common.unknown)
        : (dict.solana.poolDetail.status[
            item.status as keyof typeof dict.solana.poolDetail.status
          ] ?? dict.common.unknown);
    const kindLabel =
      item.kind === "core" ? dict.solana.program.kindCore : dict.solana.program.kindPool;
    const primaryLabel =
      item.kind === "core" ? dict.solana.coreDetail.makerLabel : dict.solana.poolDetail.creatorLabel;
    return (
      <button
        key={`${item.kind}:${item.address}`}
        type="button"
        onClick={() => handleOpenMarket(item)}
        className="flex w-full items-center justify-between gap-4 border border-[var(--border)] bg-[var(--surface-elevated)] px-4 py-3 text-left transition-colors hover:border-[var(--border-strong)]"
      >
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono-tabular text-sm font-semibold">
              {`${kindLabel} · ${shortenAddress(item.address)}`}
            </span>
            <StatusPill>{statusLabel}</StatusPill>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--muted)]">
            <span className="font-mono-tabular">
              {`${dict.common.token}: ${shortenAddress(item.mint)}`}
            </span>
            <span className="font-mono-tabular">
              {`${primaryLabel}: ${shortenAddress(item.primary)}`}
            </span>
            <span className="font-mono-tabular">
              {`${dict.solana.program.createdSlotLabel}: ${item.createdSlot.toString()}`}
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
          <h1 className="text-2xl font-semibold tracking-tight">{dict.solana.explorer.title}</h1>
          <p className="mt-1 text-sm text-[var(--muted)]">{dict.solana.explorer.description}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => navigateQuery("family=solana&view=core")}
            className={PRIMARY_BUTTON_CLASS}
          >
            {dict.nav.createBet}
          </button>
          <button
            type="button"
            onClick={() => navigateQuery("family=solana&view=pool")}
            className={SECONDARY_BUTTON_CLASS}
          >
            {dict.nav.createPool}
          </button>
        </div>
      </div>

      {programId === null ? (
        <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm text-[var(--muted)]">
          {dict.solana.explorer.noProgram}
        </p>
      ) : null}

      <Card
        title={dict.solana.explorer.openByPdaTitle}
        description={dict.solana.explorer.openByPdaDescription}
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <Field label={dict.solana.program.marketKindLabel} className="sm:w-44">
            <select
              value={kind}
              onChange={(event) => setKind(event.target.value as MarketKind)}
              className={INPUT_CLASS}
            >
              <option value="core">{dict.solana.program.kindCore}</option>
              <option value="pool">{dict.solana.program.kindPool}</option>
            </select>
          </Field>
          <Field
            label={dict.solana.program.marketPdaLabel}
            error={openError}
            className="flex-1"
          >
            <input
              type="text"
              value={marketInput}
              onChange={(event) => setMarketInput(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              className={`${INPUT_CLASS} font-mono-tabular`}
            />
          </Field>
          <button type="button" onClick={handleOpenByPda} className={SECONDARY_BUTTON_CLASS}>
            {dict.solana.explorer.openAction}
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
          {dict.solana.explorer.refreshAction}
        </button>
      </div>

      {isLoading ? (
        <div className="flex items-center gap-2 text-sm text-[var(--muted)]">
          <Spinner />
          {dict.common.loading}
        </div>
      ) : isError ? (
        <InlineAlert tone="strong">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>{dict.solana.explorer.loadError}</span>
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
      ) : programId === null ? null : items.length === 0 ? (
        <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-6 text-center text-sm text-[var(--muted)]">
          {dict.solana.explorer.empty}
        </p>
      ) : (
        <div className="space-y-6">
          {coreItems.length > 0 ? (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold uppercase tracking-wide">
                {dict.solana.explorer.recentCore}
              </h2>
              <div className="space-y-2">{coreItems.map(renderItem)}</div>
            </section>
          ) : null}
          {poolItems.length > 0 ? (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold uppercase tracking-wide">
                {dict.solana.explorer.recentPool}
              </h2>
              <div className="space-y-2">{poolItems.map(renderItem)}</div>
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}
