"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import { usePublicClient } from "wagmi";

import { AggregatorV3InterfaceABI } from "../abi/AggregatorV3Interface";
import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { OpenBetOrderABI } from "../abi/OpenBetOrder";
import { OpenBetPoolABI } from "../abi/OpenBetPool";
import { getSupportedChain } from "../config/chains";
import {
  classifyPriceFeed,
  classifyResolver,
  verifyMarketContract,
  type ResolvedDeployment,
} from "../config/deployments";
import type { SupportedEvmCollateralSet } from "../config/tokens";
import { formatTemplate, type TranslationDictionary } from "../i18n";
import {
  decodeChainlinkConfig,
  deriveChainlinkOutcomeLabels,
  encodeChainlinkConfig,
  type ChainlinkConfig,
  type ChainlinkOutcomeLabels,
  type PriceMode,
  type TermsEnvelopeV1,
} from "../lib";
import { buildMarketQuery, sanitizeDisplayText } from "../lib/links";
import { useChainTimestamp, useDeploymentOverride, useI18n } from "./Providers";
import { buildPoolOutcomeLabels, formatChainlinkFeedSymbol, parseIntegerBigInt } from "./guards";
import { useContractSupportedEvmTokens } from "./hooks";
import { readTrackedLocalEvmMarkets, useRuntimeEndpoints } from "./runtime-settings";
import {
  LiveSyncBadge,
  MarketExplorerShell,
  MarketSummaryCard,
  MarketSummaryGrid,
  MarketSummaryGridSkeleton,
  forgetSummaryTermsMisses,
  formatPotLabel,
  loadSummaryTerms,
  normalizeSummaryTermsHash,
  useCompanionLiveSync,
  type MarketSummaryBadge,
  type MarketSummaryCardProps,
  type OddsSplitBarProps,
} from "./shared";
import { ExplorerEmptyState } from "./shared/ExplorerEmptyState";
import { formatCorePotLabel, formatOrderPotLabel, formatPotAmount } from "./shared/MarketSummaryCard";
import { InlineAlert, SMALL_BUTTON_CLASS, useNavigateQuery, type StatusPillTone } from "./ui";

const PAGE_SIZE = 5;
const MAX_PAGES = 10;
const CORE_STATUS_KEYS = ["NONE", "OPEN", "LOCKED", "CANCELLED", "RESOLVED"] as const;
const POOL_STATUS_KEYS = ["NONE", "OPEN", "RESOLVED"] as const;
const ORDER_STATUS_KEYS = ["NONE", "OPEN", "CANCELLED", "RESOLVED"] as const;
const FEED_READ_CONCURRENCY = 5;
/** Anyone can deploy a feed, so its description must not flood a card. */
const MAX_FEED_DESCRIPTION_CHARS = 64;
const CHAINLINK_MODE_KEYS = ["EXPIRY_GTE", "EXPIRY_LTE", "TOUCH_GTE", "TOUCH_LTE"] as const;

type FilterKind = "all" | "core" | "pool" | "order";
type JumpKind = "core" | "pool" | "order";

interface FeedMetadata {
  decimals: number;
  description: string | null;
}

/** Feed metadata is immutable in practice, so it outlives the explorer. */
const feedMetadataCache = new Map<string, FeedMetadata>();

function feedMetadataKey(chainId: number, priceFeed: string): string {
  return `${chainId}:${priceFeed.toLowerCase()}`;
}

/**
 * One market row. The optional fields come from the on-chain struct, the
 * Companion index, or both; see `mergeExplorerItems` for the precedence.
 */
interface ExplorerItem {
  chainId: number;
  kind: "core" | "pool" | "order";
  id: bigint;
  status: number;
  token: Address;
  resolver: Address;
  primary: Address;
  contract: Address;
  makerStake?: bigint;
  takerStake?: bigint;
  totalPool?: bigint;
  outcomePools?: readonly bigint[];
  totalMakerStake?: bigint;
  totalTakerStake?: bigint;
  filledTakerStake?: bigint;
  matchedMakerStake?: bigint;
  numOutcomes?: number;
  closeTime?: bigint;
  expiry?: bigint;
  finalOutcome?: number;
  termsHash?: Hex;
  /** On-chain bytes, or the Companion's decoded Chainlink config re-encoded. */
  resolverData?: Hex;
}

interface ExplorerCounts {
  bets: bigint;
  pools: bigint;
  orders?: bigint;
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

/** Companion JSON carries uint256 values as decimal strings. */
function parseUintValue(value: unknown): bigint | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined;
  }
  return typeof value === "string" ? (parseIntegerBigInt(value) ?? undefined) : undefined;
}

function parseSmallUint(value: unknown): number | undefined {
  const parsed = parseUintValue(value);
  return parsed !== undefined && parsed <= 255n ? Number(parsed) : undefined;
}

function parseOutcomePools(value: unknown): readonly bigint[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const pools = value.map(parseUintValue);
  return pools.every((pool): pool is bigint => pool !== undefined) ? pools : undefined;
}

/**
 * The Companion serves resolver configs decoded. Re-encoding a Chainlink config
 * validates it like the on-chain bytes and lets both sources share one path;
 * anything else, including other resolver kinds, yields `undefined`.
 */
function encodeCompanionChainlinkConfig(value: unknown): Hex | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const targetPrice = parseUintValue(raw.targetPrice);
  const mode = parseSmallUint(raw.mode);
  const maxStaleness = parseUintValue(raw.maxStaleness);
  const touchChallengeWindow = parseUintValue(raw.touchChallengeWindow);
  if (
    targetPrice === undefined ||
    mode === undefined ||
    maxStaleness === undefined ||
    touchChallengeWindow === undefined
  ) {
    return undefined;
  }
  try {
    return encodeChainlinkConfig({
      priceFeed: parseAddressValue(raw.priceFeed),
      targetPrice,
      mode: mode as PriceMode,
      maxStaleness,
      touchChallengeWindow,
    });
  } catch {
    return undefined;
  }
}

function itemKey(item: ExplorerItem): string {
  return `${item.chainId}:${item.kind}:${item.contract.toLowerCase()}:${item.id.toString()}`;
}

/**
 * Overlays on-chain rows on Companion rows. On-chain values always win; the
 * Companion only contributes what `getPool` does not return (`outcomePools`)
 * and markets outside the current page.
 */
function mergeExplorerItems(
  onChainItems: readonly ExplorerItem[],
  companionItems: readonly ExplorerItem[],
): ExplorerItem[] {
  const merged = new Map<string, ExplorerItem>();
  for (const item of onChainItems) merged.set(itemKey(item), item);
  for (const item of companionItems) {
    const key = itemKey(item);
    merged.set(key, { ...item, ...merged.get(key) });
  }
  return Array.from(merged.values());
}

export function parseCompanionMarkets(payload: unknown, chainId: number): ExplorerItem[] {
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
    const termsHash = normalizeSummaryTermsHash(
      typeof entry.termsHash === "string" ? entry.termsHash : null,
    );
    const resolverData = encodeCompanionChainlinkConfig(entry.resolverConfig);
    items.push({
      chainId,
      kind,
      id,
      status: Number(entry.status ?? 0),
      token: parseAddressValue(entry.token),
      resolver: parseAddressValue(entry.resolver),
      primary: parseAddressValue(primaryRaw),
      contract,
      makerStake: parseUintValue(entry.makerStake),
      takerStake: parseUintValue(entry.takerStake),
      totalPool: parseUintValue(entry.totalPool),
      outcomePools: parseOutcomePools(entry.outcomePools),
      totalMakerStake: parseUintValue(entry.totalMakerStake),
      totalTakerStake: parseUintValue(entry.totalTakerStake),
      filledTakerStake: parseUintValue(entry.filledTakerStake),
      matchedMakerStake: parseUintValue(entry.matchedMakerStake),
      numOutcomes: parseSmallUint(entry.numOutcomes),
      closeTime: parseUintValue(
        kind === "core"
          ? entry.acceptDeadline
          : kind === "pool"
            ? entry.bettingCloseTime
            : entry.fillCloseTime,
      ),
      expiry: parseUintValue(entry.expiry),
      finalOutcome: parseSmallUint(entry.finalOutcome),
      ...(termsHash ? { termsHash } : {}),
      ...(resolverData ? { resolverData } : {}),
    });
  }
  return items;
}

interface EvmCardContext {
  resolvedDeployment: ResolvedDeployment;
  tokens: Pick<SupportedEvmCollateralSet, "weth" | "usdc" | "usdt">;
  terms: TermsEnvelopeV1 | null;
  feedMetadata: ReadonlyMap<string, FeedMetadata>;
  nowSec: number | null;
  dict: TranslationDictionary;
}

type EvmCardModel = Omit<MarketSummaryCardProps, "nowSec" | "onOpen" | "className">;

function resolveCollateral(
  token: Address,
  tokens: EvmCardContext["tokens"],
): { symbol: string; decimals: number } | null {
  const lower = token.toLowerCase();
  if (tokens.weth?.toLowerCase() === lower) return { symbol: "ETH", decimals: 18 };
  if (tokens.usdc?.toLowerCase() === lower) return { symbol: "USDC", decimals: 6 };
  if (tokens.usdt?.toLowerCase() === lower) return { symbol: "USDT", decimals: 6 };
  return null;
}

function resolveStatus(
  item: ExplorerItem,
  dict: TranslationDictionary,
): { label: string; tone: StatusPillTone; state: "open" | "locked" | "settled"; resolved: boolean } {
  const key =
    item.kind === "core"
      ? (CORE_STATUS_KEYS[item.status] ?? "NONE")
      : item.kind === "pool"
        ? (POOL_STATUS_KEYS[item.status] ?? "NONE")
        : (ORDER_STATUS_KEYS[item.status] ?? "NONE");
  const labels: Record<string, string> =
    item.kind === "core"
      ? dict.core.status
      : item.kind === "pool"
        ? dict.pool.status
        : dict.order.status;
  const tones: Record<typeof key, StatusPillTone> = {
    NONE: "neutral",
    OPEN: "yes",
    LOCKED: "warn",
    CANCELLED: "neutral",
    RESOLVED: "accent",
  };
  return {
    label: labels[key],
    tone: tones[key],
    state: key === "OPEN" ? "open" : key === "LOCKED" ? "locked" : "settled",
    resolved: key === "RESOLVED",
  };
}

function decodeItemChainlinkConfig(item: ExplorerItem): ChainlinkConfig | null {
  if (!item.resolverData) return null;
  try {
    return decodeChainlinkConfig(item.resolverData);
  } catch {
    return null;
  }
}

interface ChainlinkDescription {
  /** `null` while the protocol threshold is unknown. */
  condition: string | null;
  badge: MarketSummaryBadge;
  /** Protocol names of outcomes 1 and 2; generic until the feed is readable. */
  outcomeLabels: readonly [string, string];
}

/**
 * Settlement condition, side names, and trust badge for Chainlink markets,
 * derived only from the on-chain resolver config and feed. Without the feed
 * decimals the condition shows the raw target instead of guessing its scale,
 * so markets with different thresholds never look identical.
 */
function describeChainlink(
  item: ExplorerItem,
  { resolvedDeployment, feedMetadata, dict }: EvmCardContext,
): ChainlinkDescription {
  const copy = dict.resolvers.chainlinkPrice;
  const genericLabels = [
    formatTemplate(dict.pool.outcomeLabel, { index: 1 }),
    formatTemplate(dict.pool.outcomeLabel, { index: 2 }),
  ] as const;
  const config = decodeItemChainlinkConfig(item);
  if (!config) {
    // Without a valid config the feed cannot be vouched for.
    return {
      condition: null,
      badge: item.resolverData
        ? { label: copy.unverifiedFeedBadge, tone: "warn" }
        : { label: copy.title, tone: "neutral" },
      outcomeLabels: genericLabels,
    };
  }
  const classification = classifyPriceFeed(item.chainId, config.priceFeed, resolvedDeployment);
  const badge: MarketSummaryBadge = classification.verified
    ? { label: dict.uiV2.oracleProtectedBadge, tone: "yes" }
    : { label: copy.unverifiedFeedBadge, tone: "warn" };
  const metadata = feedMetadata.get(feedMetadataKey(item.chainId, config.priceFeed));
  const symbol = formatChainlinkFeedSymbol({
    classification,
    feedAddress: config.priceFeed,
    feedDescription: metadata?.description,
  });
  let derived: ChainlinkOutcomeLabels | null = null;
  if (metadata) {
    try {
      derived = deriveChainlinkOutcomeLabels(config, metadata.decimals, symbol, dict);
    } catch {
      derived = null;
    }
  }
  if (!derived) {
    const mode = copy.modes[CHAINLINK_MODE_KEYS[config.mode]];
    return {
      condition: `${symbol} · ${mode} · ${copy.targetPriceLabel}: ${config.targetPrice.toString()}`,
      badge,
      outcomeLabels: genericLabels,
    };
  }
  return {
    condition: derived.outcome1,
    badge,
    outcomeLabels: [derived.outcome1, derived.outcome2],
  };
}

function describeEvmItem(item: ExplorerItem, context: EvmCardContext): EvmCardModel {
  const { dict, resolvedDeployment, terms, tokens, nowSec } = context;
  const collateral = resolveCollateral(item.token, tokens);
  const status = resolveStatus(item, dict);
  const resolverClass = classifyResolver(item.resolver, resolvedDeployment);
  const isChainlink = resolverClass === "chainlink-price";
  const chainlink = isChainlink ? describeChainlink(item, context) : null;

  const badges: MarketSummaryBadge[] = [];
  if (chainlink) badges.push(chainlink.badge);
  if (resolverClass === "custom-unknown") {
    badges.push({ label: dict.resolvers.custom.warningBadge, tone: "warn" });
  }
  if (
    verifyMarketContract(item.kind, item.contract, resolvedDeployment) === "unverified-contract"
  ) {
    badges.push({ label: dict.wallet.unverifiedContractBadge, tone: "no" });
  }

  // Creator-written outcome text never labels an oracle-settled side: it could
  // swap the two directions of the price condition.
  const termsOutcomes = isChainlink ? null : (terms?.outcomes ?? null);
  const labelsFor = (numOutcomes: number): readonly string[] =>
    chainlink && numOutcomes === 2
      ? chainlink.outcomeLabels
      : buildPoolOutcomeLabels({
          numOutcomes,
          resolverClass,
          chainlinkConfig: null,
          feedDecimals: null,
          feedSymbol: "",
          termsOutcomes,
          dict,
        });
  const winningOutcome = status.resolved ? (item.finalOutcome ?? null) : null;

  let odds: OddsSplitBarProps | null = null;
  // Raw base units would be misleading, so unknown tokens get no pot at all.
  let potLabel: string | null = null;
  if (item.kind === "pool") {
    if (item.totalPool !== undefined && collateral) {
      potLabel = formatPotLabel(item.totalPool, collateral.decimals, collateral.symbol);
    }
    const numOutcomes = item.numOutcomes ?? item.outcomePools?.length ?? 0;
    if (item.outcomePools && numOutcomes > 0) {
      const labels = labelsFor(numOutcomes);
      odds = {
        outcomes: labels.map((label, index) => ({
          index: index + 1,
          label,
          amount: item.outcomePools?.[index] ?? 0n,
        })),
        totalPool: item.totalPool ?? 0n,
        winningOutcome,
      };
    } else {
      odds = { numOutcomes };
    }
  } else {
    const isOrder = item.kind === "order";
    const sideAStake = isOrder ? item.totalMakerStake : item.makerStake;
    const sideBStake = isOrder ? item.totalTakerStake : item.takerStake;
    if (sideAStake !== undefined && sideBStake !== undefined) {
      if (!isOrder && collateral) {
        potLabel = formatCorePotLabel(
          { makerStake: sideAStake, takerStake: sideBStake },
          item.status === 3 ? "cancelled" : item.status === 1 ? "open" : "funded",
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
          status.state === "open" && !fillClosed,
          (amount) => formatPotAmount(amount, collateral.decimals),
          collateral.symbol,
        );
      }
      const [sideALabel, sideBLabel] =
        isChainlink || termsOutcomes
          ? labelsFor(2)
          : [
              isOrder ? dict.order.makerLabel : dict.core.makerLabel,
              dict.core.takerLabel,
            ];
      odds = {
        sideAStake,
        sideBStake,
        sideALabel,
        sideBLabel,
        winningOutcome,
        fillRatioBps:
          isOrder && item.filledTakerStake !== undefined && sideBStake > 0n
            ? Number((item.filledTakerStake * 10_000n) / sideBStake)
            : null,
      };
    }
  }

  const idLabel =
    item.kind === "core"
      ? dict.core.betIdLabel
      : item.kind === "pool"
        ? dict.pool.poolIdLabel
        : dict.order.orderIdLabel;
  // A creator title must not pass for the proposition of an oracle market whose
  // protocol threshold cannot be shown next to it.
  const title = chainlink && chainlink.condition === null ? null : (terms?.title ?? null);
  return {
    kindLabel:
      item.kind === "core"
        ? dict.nav.core
        : item.kind === "pool"
          ? dict.nav.pool
          : dict.order.title,
    statusLabel: status.label,
    statusTone: status.tone,
    title,
    marketLabel: `${idLabel} #${item.id.toString()}`,
    awaitingTerms: terms === null && normalizeSummaryTermsHash(item.termsHash) !== null,
    oracleCondition: chainlink?.condition ?? null,
    badges,
    closeTime: status.state === "open" ? (item.closeTime ?? null) : null,
    expiry: item.expiry ?? null,
    settled: status.state === "settled",
    odds,
    potLabel,
    primaryLabel:
      item.kind === "core"
        ? dict.core.makerLabel
        : item.kind === "pool"
          ? dict.pool.creatorLabel
          : dict.order.makerLabel,
    primaryAddress: item.primary === zeroAddress ? null : item.primary,
  };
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
  // SSR tests feed the hooks above through a positional queue: append only.
  const [termsByHash, setTermsByHash] = useState<Readonly<Record<string, TermsEnvelopeV1>>>({});
  const loadedCountsScopeRef = useRef<string | null>(null);

  const { chainNow } = useChainTimestamp(activeChainId);
  const { weth, usdc, usdt } = useContractSupportedEvmTokens(
    activeChainId,
    coreAddress ?? poolAddress ?? orderAddress,
    resolvedDeployment,
  );

  const { syncStatus } = useCompanionLiveSync({
    companionUrl,
    family: "evm",
    chainId: activeChainId,
    onUpdate: () => {
      // The update may announce freshly published terms.
      forgetSummaryTermsMisses();
      setRefreshKey((value) => value + 1);
    },
  });

  useEffect(() => {
    setPage(0);
  }, [activeChainId, filter]);

  useEffect(() => {
    let cancelled = false;
    // Background refreshes keep the current grid; only a different deployment
    // (or a retry after a failure) goes back to the loading state.
    const countsScope = [activeChainId, coreAddress, poolAddress, orderAddress].join(":");
    if (loadedCountsScopeRef.current !== countsScope) {
      loadedCountsScopeRef.current = null;
      setCountsLoaded(false);
    }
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
          loadedCountsScopeRef.current = countsScope;
          setCountsLoaded(true);
          setCountsError(false);
        }
      } catch {
        if (!cancelled) {
          loadedCountsScopeRef.current = null;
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
                chainId: activeChainId,
                kind: "core" as const,
                id: betId,
                status: Number(raw.status),
                token: raw.token,
                resolver: raw.resolver,
                primary: raw.maker,
                contract: coreAddress,
                makerStake: raw.makerStake,
                takerStake: raw.takerStake,
                closeTime: raw.acceptDeadline,
                expiry: raw.expiry,
                finalOutcome: Number(raw.finalOutcome),
                termsHash: raw.termsHash,
                resolverData: raw.resolverData,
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
                chainId: activeChainId,
                kind: "pool" as const,
                id: poolId,
                status: Number(raw.status),
                token: raw.token,
                resolver: raw.resolver,
                primary: raw.creator,
                contract: poolAddress,
                totalPool: raw.totalPool,
                numOutcomes: Number(raw.numOutcomes),
                closeTime: raw.bettingCloseTime,
                expiry: raw.expiry,
                finalOutcome: Number(raw.finalOutcome),
                termsHash: raw.termsHash,
                resolverData: raw.resolverData,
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
                chainId: activeChainId,
                kind: "order" as const,
                id: orderId,
                status: Number(raw.status),
                token: raw.token,
                resolver: raw.resolver,
                primary: raw.maker,
                contract: orderAddress,
                totalMakerStake: raw.totalMakerStake,
                totalTakerStake: raw.totalTakerStake,
                filledTakerStake: raw.filledTakerStake,
                matchedMakerStake: raw.matchedMakerStake,
                closeTime: raw.fillCloseTime,
                expiry: raw.expiry,
                finalOutcome: Number(raw.finalOutcome),
                termsHash: raw.termsHash,
                resolverData: raw.resolverData,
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
    activeChainId,
    countsLoaded,
    pageIds,
    coreAddress,
    poolAddress,
    orderAddress,
  ]);

  const visibleItems = useMemo(() => {
    // Rows from the previous chain can linger until the next fetch settles.
    const isCurrent = (item: ExplorerItem) =>
      item.chainId === activeChainId && (filter === "all" || item.kind === filter);
    const onChain = items.filter(isCurrent);
    const onChainKeys = new Set(onChain.map(itemKey));
    // Index-only markets are listed once, on the first page.
    const indexed = companionItems.filter(
      (item) => isCurrent(item) && (page === 0 || onChainKeys.has(itemKey(item))),
    );
    const settledRank = (item: ExplorerItem) =>
      resolveStatus(item, dict).state === "settled" ? 1 : 0;
    return mergeExplorerItems(onChain, indexed).sort((a, b) => settledRank(a) - settledRank(b));
  }, [items, companionItems, activeChainId, filter, page, dict]);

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

  const visibleFeedsKey = useMemo(() => {
    const feeds = new Set<string>();
    for (const item of visibleItems) {
      if (classifyResolver(item.resolver, resolvedDeployment) !== "chainlink-price") continue;
      const config = decodeItemChainlinkConfig(item);
      if (config) feeds.add(config.priceFeed.toLowerCase());
    }
    return Array.from(feeds).join(",");
  }, [visibleItems, resolvedDeployment]);

  // Append only, after every other `useState`. Snapshot of `feedMetadataCache`.
  const [feedMetadata, setFeedMetadata] = useState<ReadonlyMap<string, FeedMetadata>>(
    () => new Map(feedMetadataCache),
  );

  useEffect(() => {
    if (!visibleFeedsKey || !publicClient) return;
    let cancelled = false;
    const feeds = visibleFeedsKey.split(",") as Address[];
    const publish = () => {
      if (!cancelled) setFeedMetadata(new Map(feedMetadataCache));
    };
    const readFeed = async (address: Address): Promise<void> => {
      try {
        const [decimalsResult, descriptionResult] = await Promise.all([
          publicClient.readContract({
            address,
            abi: AggregatorV3InterfaceABI,
            functionName: "decimals",
          }),
          publicClient
            .readContract({
              address,
              abi: AggregatorV3InterfaceABI,
              functionName: "description",
            })
            .catch(() => ""),
        ]);
        const decimals = Number(decimalsResult);
        if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) return;
        const description = sanitizeDisplayText(String(descriptionResult ?? ""))
          .trim()
          .slice(0, MAX_FEED_DESCRIPTION_CHARS);
        feedMetadataCache.set(feedMetadataKey(activeChainId, address), {
          decimals,
          description: description || null,
        });
      } catch {
        // Stays uncached: the card keeps the raw target and a refresh retries.
      }
    };
    const pending = feeds.filter(
      (feed) => !feedMetadataCache.has(feedMetadataKey(activeChainId, feed)),
    );
    if (pending.length < feeds.length) publish();
    void (async () => {
      for (let start = 0; start < pending.length && !cancelled; start += FEED_READ_CONCURRENCY) {
        await Promise.all(pending.slice(start, start + FEED_READ_CONCURRENCY).map(readFeed));
        publish();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [visibleFeedsKey, publicClient, activeChainId, refreshKey]);

  const nowSec = chainNow !== null ? Number(chainNow) : null;
  const cards = useMemo(
    () =>
      visibleItems.map((item) => {
        const termsHash = normalizeSummaryTermsHash(item.termsHash);
        return {
          item,
          model: describeEvmItem(item, {
            resolvedDeployment,
            tokens: { weth, usdc, usdt },
            terms: termsHash ? (termsByHash[termsHash] ?? null) : null,
            feedMetadata,
            nowSec,
            dict,
          }),
        };
      }),
    [
      visibleItems,
      termsByHash,
      feedMetadata,
      nowSec,
      resolvedDeployment,
      weth,
      usdc,
      usdt,
      dict,
    ],
  );

  const handleRefresh = () => {
    forgetSummaryTermsMisses();
    setRefreshKey((value) => value + 1);
  };

  const handleMarketClick = (item: ExplorerItem) => {
    const query = buildMarketQuery({
      chainId: item.chainId,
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

  const busy = isLoading || !countsLoaded;
  const countLabel = (count: bigint): string | undefined =>
    countsLoaded && !countsError ? count.toString() : undefined;
  const activeChainName = getSupportedChain(activeChainId)?.name ?? `#${activeChainId}`;
  const hasAnyMarkets =
    counts.bets + counts.pools + ordersCount > 0n ||
    companionItems.some((item) => item.chainId === activeChainId);
  const activeFilterLabel =
    filter === "core"
      ? dict.nav.core
      : filter === "pool"
        ? dict.nav.pool
        : filter === "order"
          ? dict.order.title
          : dict.uiV2.allMarketsTab;

  return (
    <MarketExplorerShell<JumpKind, FilterKind>
      title={dict.uiV2.heroTitle}
      description={dict.meta.tagline}
      syncBadge={<LiveSyncBadge status={syncStatus} />}
      actions={[
        { label: dict.nav.createBet, onSelect: () => navigateQuery("view=core") },
        { label: dict.nav.createPool, onSelect: () => navigateQuery("view=pool") },
        { label: dict.order.createTitle, onSelect: () => navigateQuery("view=order") },
      ]}
      quickOpen={{
        kind: jumpKind,
        kinds: [
          { value: "core", label: dict.nav.core },
          { value: "pool", label: dict.nav.pool },
          { value: "order", label: dict.order.title },
        ],
        onKindChange: setJumpKind,
        value: jumpId,
        onValueChange: setJumpId,
        valueLabel:
          jumpKind === "core"
            ? dict.core.betIdLabel
            : jumpKind === "pool"
              ? dict.pool.poolIdLabel
              : dict.order.orderIdLabel,
        numeric: true,
        error: jumpError,
        submitLabel: dict.common.submit,
        onSubmit: handleJump,
      }}
      filter={filter}
      filters={[
        {
          value: "all",
          label: dict.uiV2.allMarketsTab,
          count: countLabel(counts.bets + counts.pools + ordersCount),
        },
        { value: "core", label: dict.nav.core, count: countLabel(counts.bets) },
        { value: "pool", label: dict.nav.pool, count: countLabel(counts.pools) },
        { value: "order", label: dict.order.title, count: countLabel(ordersCount) },
      ]}
      onFilterChange={setFilter}
      refreshLabel={dict.common.refresh}
      onRefresh={handleRefresh}
      isRefreshing={busy}
      pagination={{ page, pageCount, onPageChange: setPage }}
    >
      {!busy && isError && cards.length > 0 ? (
        <InlineAlert tone="strong">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>{dict.common.rpcError}</span>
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
              key={itemKey(item)}
              {...model}
              nowSec={nowSec}
              onOpen={() => handleMarketClick(item)}
            />
          ))}
        </MarketSummaryGrid>
      ) : busy ? (
        <MarketSummaryGridSkeleton />
      ) : isError ? (
        <ExplorerEmptyState
          mode="rpc-or-offline"
          family="evm"
          errorMessage={dict.common.rpcError}
          onRetry={handleRefresh}
        />
      ) : filter !== "all" && hasAnyMarkets ? (
        <ExplorerEmptyState
          mode="filtered-empty"
          family="evm"
          badgeLabel={dict.common.notFound}
          activeFilterSummary={activeFilterLabel}
          onClearFilters={() => setFilter("all")}
        />
      ) : (
        <ExplorerEmptyState
          mode="no-markets"
          family="evm"
          networkName={activeChainName}
          badgeLabel={dict.common.notFound}
          onCreateMarket={() => navigateQuery("view=create")}
        />
      )}
    </MarketExplorerShell>
  );
}
