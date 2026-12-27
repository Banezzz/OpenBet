"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";

import type { SolanaCluster } from "../../config/solana";
import { getSupportedSolanaMints } from "../../config/tokens";
import type { TranslationDictionary } from "../../i18n";
import type { TermsEnvelopeV1 } from "../../lib";
import { buildSolanaMarketQuery } from "../../lib/links";
import { parseSolanaPubkey } from "../../solana/base58";
import {
  BET_OUTCOME_CODES,
  type BetAccountData,
  type OrderAccountData,
  type PoolAccountData,
  type ResolverSpec,
} from "../../solana/codecs";
import type {
  SolanaBetMarketSummary,
  SolanaPoolMarketSummary,
  SolanaUserAccount,
} from "../../solana/rpc";
import { useI18n, useSolana } from "../Providers";
import { shortenAddress } from "../guards";
import { useRuntimeEndpoints } from "../runtime-settings";
import {
  MarketExplorerShell,
  MarketSummaryCard,
  MarketSummaryGrid,
  MarketSummaryGridSkeleton,
  forgetSummaryTermsMisses,
  formatPotLabel,
  loadSummaryTerms,
  normalizeSummaryTermsHash,
  type MarketSummaryBadge,
  type MarketSummaryCardProps,
  type OddsSplitBarProps,
} from "../shared";
import { ExplorerEmptyState } from "../shared/ExplorerEmptyState";
import { formatCorePotLabel, formatOrderPotLabel, formatPotAmount } from "../shared/MarketSummaryCard";
import {
  InlineAlert,
  SMALL_BUTTON_CLASS,
  StatusPill,
  useNavigateQuery,
  type StatusPillTone,
} from "../ui";
import {
  buildSolanaOutcomeLabels,
  formatPythFeedSymbol,
  formatSolanaLiveSyncLabel,
  useSolanaLiveSync,
} from "./solana-view-helpers";

type FilterKind = "all" | "core" | "pool" | "order";
type MarketKind = "core" | "pool" | "order";

/**
 * One market row. Everything optional is absent on the 168-byte header
 * summaries, and tombstones carry nothing but their kind and address.
 */
interface ExplorerMarketItem {
  kind: MarketKind;
  address: string;
  status: string;
  mint: string;
  primary: string;
  createdSlot: bigint;
  createdAt: bigint;
  tombstoned?: boolean;
  makerStake?: bigint;
  takerStake?: bigint;
  totalPool?: bigint;
  outcomePools?: readonly bigint[];
  numOutcomes?: number;
  totalMakerStake?: bigint;
  totalTakerStake?: bigint;
  filledTakerStake?: bigint;
  matchedMakerStake?: bigint;
  closeTime?: bigint;
  expiry?: bigint;
  finalOutcome?: number;
  termsHash?: string;
  resolver?: ResolverSpec;
}

const TOMBSTONED_STATUS = "Tombstoned";
const PAGE_SIZE = 24;

function compareMarketsDescending(
  a: ExplorerMarketItem,
  b: ExplorerMarketItem,
): number {
  if (Boolean(a.tombstoned) !== Boolean(b.tombstoned)) return a.tombstoned ? 1 : -1;
  if (a.createdSlot !== b.createdSlot) return a.createdSlot > b.createdSlot ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? -1 : 1;
  return 0;
}

function toCoreSummaryItem(market: SolanaBetMarketSummary): ExplorerMarketItem {
  return {
    kind: "core",
    address: market.address,
    status: market.status,
    mint: market.mint,
    primary: market.maker,
    createdSlot: market.createdSlot,
    createdAt: market.createdAt,
    finalOutcome: BET_OUTCOME_CODES[market.finalOutcome],
  };
}

function toPoolSummaryItem(market: SolanaPoolMarketSummary): ExplorerMarketItem {
  return {
    kind: "pool",
    address: market.address,
    status: market.status,
    mint: market.mint,
    primary: market.creator,
    createdSlot: market.createdSlot,
    createdAt: market.createdAt,
    numOutcomes: market.numOutcomes,
    finalOutcome: market.finalOutcome,
  };
}

function toCoreAccountItem({
  address,
  account,
}: SolanaUserAccount<BetAccountData>): ExplorerMarketItem {
  return {
    kind: "core",
    address,
    status: account.status,
    mint: account.mint,
    primary: account.maker,
    createdSlot: account.createdSlot,
    createdAt: account.createdAt,
    makerStake: account.makerStake,
    takerStake: account.takerStake,
    closeTime: account.acceptDeadline,
    expiry: account.expiry,
    finalOutcome: BET_OUTCOME_CODES[account.finalOutcome],
    termsHash: account.termsHash,
    resolver: account.resolver,
  };
}

function toPoolAccountItem({
  address,
  account,
}: SolanaUserAccount<PoolAccountData>): ExplorerMarketItem {
  return {
    kind: "pool",
    address,
    status: account.status,
    mint: account.mint,
    primary: account.creator,
    createdSlot: account.createdSlot,
    createdAt: account.createdAt,
    totalPool: account.totalPool,
    outcomePools: account.outcomePools,
    numOutcomes: account.numOutcomes,
    closeTime: account.bettingCloseTime,
    expiry: account.expiry,
    finalOutcome: account.finalOutcome,
    termsHash: account.termsHash,
    resolver: account.resolver,
  };
}

function toOrderAccountItem({
  address,
  account,
}: SolanaUserAccount<OrderAccountData>): ExplorerMarketItem {
  return {
    kind: "order",
    address,
    status: account.status,
    mint: account.mint,
    primary: account.maker,
    createdSlot: account.createdSlot,
    createdAt: account.createdAt,
    totalMakerStake: account.totalMakerStake,
    totalTakerStake: account.totalTakerStake,
    filledTakerStake: account.filledTakerStake,
    matchedMakerStake: account.matchedMakerStake,
    closeTime: account.fillCloseTime,
    expiry: account.expiry,
    finalOutcome: BET_OUTCOME_CODES[account.finalOutcome],
    termsHash: account.termsHash,
    resolver: account.resolver,
  };
}

function resolveCollateral(
  mint: string,
  cluster: SolanaCluster,
): { symbol: string; decimals: number } | null {
  // Devnet programs accept both the devnet and the mainnet stablecoin mints.
  for (const set of [getSupportedSolanaMints(cluster), getSupportedSolanaMints("mainnet-beta")]) {
    if (mint === set.sol) return { symbol: "SOL", decimals: 9 };
    if (mint === set.usdc) return { symbol: "USDC", decimals: 6 };
    if (mint === set.usdt) return { symbol: "USDT", decimals: 6 };
  }
  return null;
}

const STATUS_TONES: Readonly<Record<string, StatusPillTone>> = {
  Open: "yes",
  Locked: "warn",
  Resolved: "accent",
};

function resolveStatusLabel(item: ExplorerMarketItem, dict: TranslationDictionary): string {
  if (item.tombstoned) return dict.rentReclaim.tombstonedBadge;
  const labels: Readonly<Record<string, string>> =
    item.kind === "core"
      ? dict.solana.coreDetail.status
      : item.kind === "pool"
        ? dict.solana.poolDetail.status
        : dict.order.status;
  return (
    labels[item.kind === "order" ? item.status.toUpperCase() : item.status] ?? dict.common.unknown
  );
}

type SolanaCardModel = Omit<MarketSummaryCardProps, "nowSec" | "onOpen" | "className">;

function describeSolanaItem(
  item: ExplorerMarketItem,
  terms: TermsEnvelopeV1 | null,
  cluster: SolanaCluster,
  nowSec: number | null,
  dict: TranslationDictionary,
): SolanaCardModel {
  const collateral = resolveCollateral(item.mint, cluster);
  const isPyth = item.resolver?.kind === "PythPrice";
  const labelsFor = (numOutcomes: number): string[] | null =>
    item.resolver
      ? buildSolanaOutcomeLabels({
          numOutcomes,
          resolver: item.resolver,
          termsOutcomes: terms?.outcomes,
          dict,
        })
      : null;

  const badges: MarketSummaryBadge[] = [];
  if (item.resolver?.kind === "PythPrice") {
    badges.push(
      formatPythFeedSymbol(item.resolver.config.feedId).verified
        ? { label: dict.uiV2.oracleProtectedBadge, tone: "yes" }
        : { label: dict.solana.warnings.unverifiedPythBadge, tone: "warn" },
    );
  }

  const winningOutcome = item.status === "Resolved" ? (item.finalOutcome ?? null) : null;
  let odds: OddsSplitBarProps | null = null;
  let potLabel: string | null = null;
  if (item.kind === "pool") {
    if (item.totalPool !== undefined && collateral) {
      potLabel = formatPotLabel(item.totalPool, collateral.decimals, collateral.symbol);
    }
    const numOutcomes = item.numOutcomes ?? 0;
    const labels = labelsFor(numOutcomes);
    // The account always stores 32 slots, so the labels bound the breakdown.
    odds =
      item.outcomePools && item.totalPool !== undefined && labels && labels.length > 0
        ? {
            outcomes: labels.map((label, index) => ({
              index: index + 1,
              label,
              amount: item.outcomePools?.[index] ?? 0n,
            })),
            totalPool: item.totalPool,
            winningOutcome,
          }
        : { numOutcomes };
  } else {
    const isOrder = item.kind === "order";
    const sideAStake = isOrder ? item.totalMakerStake : item.makerStake;
    const sideBStake = isOrder ? item.totalTakerStake : item.takerStake;
    if (sideAStake !== undefined && sideBStake !== undefined) {
      if (!isOrder && collateral) {
        potLabel = formatCorePotLabel(
          { makerStake: sideAStake, takerStake: sideBStake },
          item.status === "Cancelled" ? "cancelled" : item.status === "Open" ? "open" : "funded",
          (amount) => formatPotAmount(amount, collateral.decimals),
          collateral.symbol,
        );
      } else if (
        collateral &&
        item.filledTakerStake !== undefined &&
        item.matchedMakerStake !== undefined
      ) {
        const fillClosed =
          nowSec !== null && item.closeTime !== undefined && BigInt(nowSec) >= item.closeTime;
        potLabel = formatOrderPotLabel(
          {
            totalMakerStake: sideAStake,
            totalTakerStake: sideBStake,
            filledTakerStake: item.filledTakerStake,
            matchedMakerStake: item.matchedMakerStake,
          },
          item.status === "Open" && !fillClosed,
          (amount) => formatPotAmount(amount, collateral.decimals),
          collateral.symbol,
        );
      }
      const labels = isPyth || terms?.outcomes ? labelsFor(2) : null;
      odds = {
        sideAStake,
        sideBStake,
        sideALabel: labels?.[0] ?? dict.solana.coreDetail.makerLabel,
        sideBLabel: labels?.[1] ?? dict.solana.coreDetail.takerLabel,
        winningOutcome,
        fillRatioBps:
          isOrder && item.filledTakerStake !== undefined && sideBStake > 0n
            ? Number((item.filledTakerStake * 10_000n) / sideBStake)
            : null,
      };
    }
  }

  return {
    kindLabel:
      item.kind === "core"
        ? dict.solana.program.kindCore
        : item.kind === "pool"
          ? dict.solana.program.kindPool
          : dict.order.title,
    statusLabel: resolveStatusLabel(item, dict),
    statusTone: STATUS_TONES[item.status] ?? "neutral",
    title: terms?.title ?? null,
    marketLabel: shortenAddress(item.address, 8, 8),
    awaitingTerms: terms === null && normalizeSummaryTermsHash(item.termsHash) !== null,
    // Outcome 1 states the full condition, so a spoofed title cannot hide it.
    oracleCondition: isPyth ? (labelsFor(2)?.[0] ?? null) : null,
    badges,
    closeTime: item.status === "Open" ? (item.closeTime ?? null) : null,
    expiry: item.expiry ?? null,
    settled: item.status !== "Open" && item.status !== "Locked",
    odds,
    tombstoned: item.tombstoned,
    potLabel,
    primaryLabel:
      item.kind === "core"
        ? dict.solana.coreDetail.makerLabel
        : item.kind === "pool"
          ? dict.solana.poolDetail.creatorLabel
          : dict.order.makerLabel,
    primaryAddress: item.primary || null,
  };
}

export function SolanaMarketExplorer() {
  const { dict } = useI18n();
  const { activeCluster, resolvedSolanaDeployment, rpc, solanaClockNow } = useSolana();
  const { companionUrl } = useRuntimeEndpoints();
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
  const [termsByHash, setTermsByHash] = useState<Readonly<Record<string, TermsEnvelopeV1>>>({});
  const [page, setPage] = useState(0);
  const itemsScopeRef = useRef<string | null>(null);

  const liveSync = useSolanaLiveSync({
    companionUrl,
    cluster: activeCluster,
    onRefresh: () => {
      // The refresh may announce freshly published terms.
      forgetSummaryTermsMisses();
      setRefreshKey((value) => value + 1);
    },
    pollingIntervalMs: 20_000,
  });

  useEffect(() => {
    let cancelled = false;
    // Background refreshes keep the current grid; markets of another cluster or
    // program must disappear at once because links are built from the active one.
    const scope = `${activeCluster}:${programId ?? ""}`;
    if (itemsScopeRef.current !== scope) {
      itemsScopeRef.current = scope;
      setItems([]);
      setPage(0);
    }
    setIsError(false);
    if (programId === null) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    void (async () => {
      try {
        let nextItems: ExplorerMarketItem[];
        if (typeof rpc.listProgramMarkets === "function") {
          const markets = await rpc.listProgramMarkets(programId);
          nextItems = [
            ...markets.bets.map(toCoreAccountItem),
            ...markets.pools.map(toPoolAccountItem),
            ...markets.orders.map(toOrderAccountItem),
            ...markets.tombstones.map((tombstone): ExplorerMarketItem => ({
              kind: tombstone.kindName,
              address: tombstone.address,
              status: TOMBSTONED_STATUS,
              mint: "",
              primary: "",
              createdSlot: 0n,
              createdAt: 0n,
              tombstoned: true,
            })),
          ];
        } else {
          const [bets, pools] = await Promise.all([
            rpc.listRecentMarkets(programId, "core"),
            rpc.listRecentMarkets(programId, "pool"),
          ]);
          nextItems = [...bets.map(toCoreSummaryItem), ...pools.map(toPoolSummaryItem)];
        }
        if (cancelled) return;
        setItems(nextItems.sort(compareMarketsDescending));
        setIsLoading(false);
      } catch {
        if (cancelled) return;
        setItems([]);
        setIsLoading(false);
        setIsError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeCluster, programId, rpc, refreshKey]);

  const filteredItems = useMemo(
    () => (filter === "all" ? items : items.filter((item) => item.kind === filter)),
    [items, filter],
  );
  const pageCount = Math.ceil(filteredItems.length / PAGE_SIZE);
  // Clamped on read: a refresh can shrink the list below the selected page.
  const currentPage = Math.min(page, Math.max(0, pageCount - 1));
  const visibleItems = useMemo(
    () => filteredItems.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE),
    [filteredItems, currentPage],
  );

  const visibleTermsKey = useMemo(
    () =>
      Array.from(
        new Set(visibleItems.map((item) => normalizeSummaryTermsHash(item.termsHash))),
      )
        .filter((hash) => hash !== null)
        .join(","),
    [visibleItems],
  );

  useEffect(() => {
    if (!visibleTermsKey) return;
    const controller = new AbortController();
    void loadSummaryTerms({
      termsHashes: visibleTermsKey.split(","),
      companionUrl,
      signal: controller.signal,
      onTerms: (termsHash, envelope) =>
        setTermsByHash((previous) =>
          previous[termsHash] === envelope ? previous : { ...previous, [termsHash]: envelope },
        ),
    });
    return () => controller.abort();
  }, [visibleTermsKey, companionUrl, refreshKey]);

  const nowSec = solanaClockNow !== null ? Number(solanaClockNow) : null;
  const cards = useMemo(
    () =>
      visibleItems.map((item) => {
        const termsHash = normalizeSummaryTermsHash(item.termsHash);
        return {
          item,
          model: describeSolanaItem(
            item,
            termsHash ? (termsByHash[termsHash] ?? null) : null,
            activeCluster,
            nowSec,
            dict,
          ),
        };
      }),
    [visibleItems, termsByHash, activeCluster, nowSec, dict],
  );

  const handleRefresh = () => {
    forgetSummaryTermsMisses();
    setRefreshKey((value) => value + 1);
  };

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

  const countLabel = (target: FilterKind): string | undefined => {
    if (items.length === 0 && (isLoading || isError || programId === null)) return undefined;
    return (
      target === "all" ? items.length : items.filter((item) => item.kind === target).length
    ).toString();
  };

  const activeFilterLabel =
    filter === "core"
      ? dict.nav.core
      : filter === "pool"
        ? dict.nav.pool
        : filter === "order"
          ? dict.order.title
          : dict.uiV2.allMarketsTab;

  return (
    <MarketExplorerShell<MarketKind, FilterKind>
      title={dict.solana.explorer.title}
      description={dict.solana.explorer.description}
      syncBadge={
        <StatusPill tone={liveSync.status === "live" ? "yes" : "neutral"}>
          {`${dict.liveSync.label}: ${formatSolanaLiveSyncLabel(liveSync.status, dict)}`}
        </StatusPill>
      }
      actions={[
        { label: dict.nav.createBet, onSelect: () => navigateQuery("family=solana&view=core") },
        { label: dict.nav.createPool, onSelect: () => navigateQuery("family=solana&view=pool") },
        {
          label: dict.order.createTitle,
          onSelect: () => navigateQuery("family=solana&view=order"),
        },
      ]}
      quickOpen={{
        kind,
        kinds: [
          { value: "core", label: dict.solana.program.kindCore },
          { value: "pool", label: dict.solana.program.kindPool },
          { value: "order", label: dict.order.title },
        ],
        onKindChange: setKind,
        value: marketInput,
        onValueChange: setMarketInput,
        valueLabel: dict.solana.program.marketPdaLabel,
        error: openError,
        submitLabel: dict.solana.explorer.openAction,
        onSubmit: handleOpenByPda,
      }}
      filter={filter}
      filters={[
        { value: "all", label: dict.uiV2.allMarketsTab, count: countLabel("all") },
        { value: "core", label: dict.nav.core, count: countLabel("core") },
        { value: "pool", label: dict.nav.pool, count: countLabel("pool") },
        { value: "order", label: dict.order.title, count: countLabel("order") },
      ]}
      onFilterChange={(next) => {
        setFilter(next);
        setPage(0);
      }}
      refreshLabel={dict.solana.explorer.refreshAction}
      onRefresh={handleRefresh}
      isRefreshing={isLoading}
      pagination={{ page: currentPage, pageCount, onPageChange: setPage }}
    >
      {isError && cards.length > 0 ? (
        <InlineAlert tone="strong">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>{dict.solana.explorer.loadError}</span>
            <button type="button" onClick={handleRefresh} className={SMALL_BUTTON_CLASS}>
              <RefreshCw aria-hidden className="h-3.5 w-3.5" />
              {dict.common.retry}
            </button>
          </div>
        </InlineAlert>
      ) : null}
      {cards.length > 0 ? (
        <MarketSummaryGrid>
          {cards.map(({ item, model }) => (
            <MarketSummaryCard
              key={`${item.kind}:${item.address}`}
              {...model}
              nowSec={nowSec}
              onOpen={() => handleOpenMarket(item)}
            />
          ))}
        </MarketSummaryGrid>
      ) : isLoading ? (
        <MarketSummaryGridSkeleton />
      ) : isError ? (
        <ExplorerEmptyState
          mode="rpc-or-offline"
          family="solana"
          errorMessage={dict.solana.explorer.loadError}
          onRetry={handleRefresh}
        />
      ) : programId === null ? (
        <ExplorerEmptyState
          mode="rpc-or-offline"
          family="solana"
          errorMessage={dict.solana.explorer.noProgram}
          onRetry={handleRefresh}
        />
      ) : filter !== "all" && items.length > 0 ? (
        <ExplorerEmptyState
          mode="filtered-empty"
          family="solana"
          activeFilterSummary={activeFilterLabel}
          onClearFilters={() => {
            setFilter("all");
            setPage(0);
          }}
        />
      ) : (
        <ExplorerEmptyState
          mode="no-markets"
          family="solana"
          networkName={dict.solana.clusters[activeCluster]}
          onCreateMarket={() => navigateQuery("family=solana&view=create")}
        />
      )}
    </MarketExplorerShell>
  );
}
