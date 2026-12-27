"use client";

import { useState } from "react";
import { ArrowRight, RefreshCw } from "lucide-react";

import { buildMarketQuery } from "../lib/links";
import { formatTokenAmount } from "../lib/math";
import { useDeploymentOverride, useI18n } from "./Providers";
import { shortenAddress } from "./guards";
import { useContractSupportedEvmTokens } from "./hooks";
import {
  collateralAmount,
  marketTokenKey,
  useEvmPortfolioSnapshot,
  type EvmPortfolioItem,
  type EvmPortfolioKind,
} from "./portfolio/evm-portfolio";
import { evmPortfolioActionLabel } from "./portfolio/action-labels";
import { LiveSyncBadge } from "./shared";
import { FilterPills } from "./shared/MarketSummaryCard";
import { UxDiagnosticsCard } from "./UxDiagnosticsCard";
import {
  Card,
  InlineAlert,
  SMALL_BUTTON_CLASS,
  Spinner,
  StatusPill,
  useNavigateQuery,
  type StatusPillTone,
} from "./ui";

const ITEM_STATUS_TONE: Readonly<Record<string, StatusPillTone | undefined>> = {
  OPEN: "yes",
  LOCKED: "warn",
  CANCELLED: "no",
  PROPOSED: "warn",
  CHALLENGED: "no",
  ARBITRATED: "warn",
};

export function PortfolioDashboard() {
  const { dict } = useI18n();
  const navigateQuery = useNavigateQuery();
  const {
    source,
    snapshot,
    isLoading,
    loadError,
    syncStatus,
    account: address,
    chainId: activeChainId,
    refresh,
  } = useEvmPortfolioSnapshot();
  const isConnected = address !== null;
  const { resolvedDeployment } = useDeploymentOverride();
  const collateralTokens = useContractSupportedEvmTokens(
    activeChainId,
    resolvedDeployment?.contracts?.core ?? null,
    resolvedDeployment,
  );

  // SSR tests feed the hooks above through a positional queue: append only.
  const [kindFilter, setKindFilter] = useState<"all" | EvmPortfolioKind>("all");

  const openMarket = (item: EvmPortfolioItem) => {
    try {
      navigateQuery(
        buildMarketQuery({
          chainId: activeChainId,
          kind: item.kind,
          contract: item.contract,
          id: item.marketId,
        }),
      );
    } catch {
      // Ignore malformed market references.
    }
  };

  const statusLabel = (item: EvmPortfolioItem): string => {
    const raw = item.status.trim();
    if (!raw) return "";
    const upper = raw.toUpperCase();
    const coreStatuses = dict.core.status as Record<string, string>;
    const poolStatuses = dict.pool.status as Record<string, string>;
    const orderStatuses = dict.order.status as Record<string, string>;
    const proposalStatuses = dict.resolvers.optimisticBond.status as Record<string, string>;
    if (proposalStatuses[upper]) return proposalStatuses[upper];
    if (item.kind === "core" && coreStatuses[upper]) return coreStatuses[upper];
    if (item.kind === "pool" && poolStatuses[upper]) return poolStatuses[upper];
    if (item.kind === "order" && orderStatuses[upper]) return orderStatuses[upper];
    return raw;
  };

  const actionLabel = (item: EvmPortfolioItem): string => evmPortfolioActionLabel(item, dict);

  const describeCollateral = (
    item: EvmPortfolioItem,
  ): { symbol: string; decimals: number } | null => {
    const token = snapshot.marketTokens.get(marketTokenKey(item))?.toLowerCase();
    if (!token) return null;
    if (collateralTokens.weth?.toLowerCase() === token) return { symbol: "ETH", decimals: 18 };
    if (collateralTokens.usdc?.toLowerCase() === token) return { symbol: "USDC", decimals: 6 };
    if (collateralTokens.usdt?.toLowerCase() === token) return { symbol: "USDT", decimals: 6 };
    return null;
  };

  const amountLabel = (item: EvmPortfolioItem): string | null => {
    if (item.action === "resolve" && item.amount) {
      return `${dict.common.outcome}: ${item.amount}`;
    }
    const amount = collateralAmount(item);
    const collateral = describeCollateral(item);
    if (amount === null || collateral === null) return null;
    return `${formatTokenAmount(amount, collateral.decimals)} ${collateral.symbol}`;
  };

  /** One exact total per token; empty when any amount cannot be attributed. */
  const tokenTotals = (items: readonly EvmPortfolioItem[]): string[] => {
    const totals = new Map<string, { amount: bigint; decimals: number }>();
    for (const item of items) {
      const amount = collateralAmount(item);
      if (amount === null) continue;
      const collateral = describeCollateral(item);
      if (collateral === null) return [];
      const previous = totals.get(collateral.symbol)?.amount ?? 0n;
      totals.set(collateral.symbol, {
        amount: previous + amount,
        decimals: collateral.decimals,
      });
    }
    return Array.from(
      totals,
      ([symbol, { amount, decimals }]) => `${formatTokenAmount(amount, decimals)} ${symbol}`,
    );
  };

  const sections: ReadonlyArray<{
    id: string;
    title: string;
    items: readonly EvmPortfolioItem[];
    totals: readonly string[];
    accent: string;
  }> = [
    {
      id: "portfolio-active",
      title: dict.portfolio.activePositions,
      items: snapshot.activePositions,
      totals: tokenTotals(snapshot.activePositions),
      accent: "bg-[var(--fg)]",
    },
    {
      id: "portfolio-pending",
      title: dict.portfolio.pendingActions,
      items: snapshot.pendingActions,
      // Mixes stakes to pay with bonds to collect, so a sum would be meaningless.
      totals: [],
      accent: "bg-[var(--warn)]",
    },
    {
      id: "portfolio-claimable",
      title: dict.portfolio.claimablePayouts,
      items: snapshot.claimablePayouts,
      totals: tokenTotals(snapshot.claimablePayouts),
      accent: "bg-[var(--yes)]",
    },
    {
      id: "portfolio-rent",
      title: dict.portfolio.reclaimableRent,
      items: snapshot.reclaimableRent,
      totals: tokenTotals(snapshot.reclaimableRent),
      accent: "bg-[var(--muted)]",
    },
  ];

  // KPI tiles stay account-wide; the kind filter only narrows the lists.
  const visibleSections = sections.map((section) => ({
    ...section,
    items: section.items.filter((item) => kindFilter === "all" || item.kind === kindFilter),
  }));
  const [activeSection, pendingSection, claimableSection] = sections;
  const kpiTiles = [
    { ...activeSection, label: dict.uiV2.kpiActiveCount, count: activeSection.items.length },
    { ...pendingSection, label: dict.uiV2.kpiPendingCount, count: pendingSection.items.length },
    {
      ...claimableSection,
      label: dict.uiV2.kpiClaimableCount,
      count: claimableSection.items.length,
    },
    {
      // EVM markets hold no reclaimable rent, so the last tile sums the others.
      id: activeSection.id,
      label: dict.portfolio.title,
      count: new Set(
        [...activeSection.items, ...pendingSection.items, ...claimableSection.items].map(
          (entry) => `${entry.kind}:${entry.contract.toLowerCase()}:${entry.marketId}`,
        ),
      ).size,
      totals: [],
      accent: "bg-[var(--muted)]",
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="max-w-2xl">
          <h1 className="text-3xl font-semibold tracking-tight">{dict.portfolio.title}</h1>
          <p className="mt-2 text-base leading-relaxed text-[var(--muted)]">
            {dict.portfolio.subtitle}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <LiveSyncBadge status={syncStatus} />
          {/* E2E expects this pill to be the only standalone source label. */}
          <StatusPill>
            {source === "indexer"
              ? dict.portfolio.sourceIndexer
              : dict.portfolio.sourceDirectRpc}
          </StatusPill>
          <button
            type="button"
            onClick={refresh}
            className={SMALL_BUTTON_CLASS}
          >
            <RefreshCw
              aria-hidden
              className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`}
            />
            {dict.portfolio.refreshAction}
          </button>
        </div>
      </div>

      {loadError ? <InlineAlert tone="strong">{dict.common.rpcError}</InlineAlert> : null}
      {!isConnected || !address ? (
        <InlineAlert tone="plain">{dict.wallet.connect}</InlineAlert>
      ) : null}

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        {kpiTiles.map((tile) => (
          <a
            key={tile.label}
            href={`#${tile.id}`}
            className="flex min-w-0 flex-col rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] p-4 shadow-[0_1px_3px_rgba(0,0,0,0.04)] outline-none transition hover:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-strong)] sm:p-5"
          >
            <span className="flex items-center gap-2 text-xs font-medium text-[var(--muted)] sm:text-sm">
              <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${tile.accent}`} />
              <span className="min-w-0 break-words">{tile.label}</span>
            </span>
            <span className="mt-3 font-mono-tabular text-4xl font-semibold tracking-tight">
              {tile.count.toString()}
            </span>
            {tile.totals.map((total) => (
              <span
                key={total}
                className="mt-1 break-all font-mono-tabular text-xs text-[var(--muted)]"
              >
                {total}
              </span>
            ))}
          </a>
        ))}
      </div>

      {isLoading ? (
        <div className="flex items-center gap-2 text-sm text-[var(--muted)]">
          <Spinner />
          {dict.common.loading}
        </div>
      ) : null}

      <FilterPills
        label={dict.solana.program.marketKindLabel}
        filter={kindFilter}
        filters={[
          { value: "all", label: dict.uiV2.allMarketsTab },
          { value: "core", label: dict.nav.core },
          { value: "pool", label: dict.nav.pool },
          { value: "order", label: dict.order.title },
        ]}
        onFilterChange={setKindFilter}
      />

      <div className="grid items-start gap-6 lg:grid-cols-2">
        {visibleSections.map((section) => (
          <div key={section.id} id={section.id} className="min-w-0 scroll-mt-28">
            <Card title={section.title}>
              {section.items.length === 0 ? (
                <p className="py-4 text-center text-sm text-[var(--muted)]">
                  {dict.portfolio.emptySection}
                </p>
              ) : (
                <ul className="space-y-2.5">
                  {section.items.map((item, index) => {
                    const status = statusLabel(item);
                    const action = actionLabel(item);
                    const amount = amountLabel(item);
                    return (
                      <li key={`${item.key}:${index}`}>
                        <button
                          type="button"
                          onClick={() => openMarket(item)}
                          className="group flex w-full items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] p-4 text-left outline-none transition hover:border-[var(--border-strong)] hover:bg-[var(--surface)] focus-visible:ring-2 focus-visible:ring-[var(--border-strong)]"
                        >
                          <span className="min-w-0 space-y-1.5">
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="font-mono-tabular text-sm font-semibold">
                                {`${item.kind === "core" ? "CORE" : item.kind === "pool" ? "POOL" : "ORDER"} #${item.marketId}`}
                              </span>
                              {status ? (
                                <StatusPill tone={ITEM_STATUS_TONE[item.status.toUpperCase()]}>
                                  {status}
                                </StatusPill>
                              ) : null}
                            </span>
                            <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--muted)]">
                              {action ? (
                                <span className="font-medium text-[var(--fg)]">{action}</span>
                              ) : null}
                              <span className="font-mono-tabular">
                                {shortenAddress(item.contract)}
                              </span>
                            </span>
                          </span>
                          <span className="flex min-w-0 items-center gap-3">
                            {amount ? (
                              <span className="break-all text-right font-mono-tabular text-sm font-semibold">
                                {amount}
                              </span>
                            ) : null}
                            <ArrowRight
                              aria-hidden
                              className="h-4 w-4 shrink-0 text-[var(--muted)] transition group-hover:translate-x-0.5 group-hover:text-[var(--fg)]"
                            />
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Card>
          </div>
        ))}
      </div>

      <UxDiagnosticsCard />
    </div>
  );
}
