"use client";

import React, { useEffect, useState } from "react";
import { ArrowRight, RefreshCw } from "lucide-react";

import type { SolanaCluster } from "../../config/solana";
import { buildSolanaMarketQuery } from "../../lib/links";
import { formatTokenAmount } from "../../lib/math";
import { parseSolanaPubkey } from "../../solana/base58";
import {
  buildCloseClaimedPositionInstruction,
  buildCloseOptimisticStateInstruction,
  buildCloseOptimisticTallyInstruction,
  buildCloseOrderFillInstruction,
  buildCloseVoteTallyInstruction,
  buildCreateAssociatedTokenAccountIdempotentInstruction,
  computeSolanaOrderFillerPayout,
  computeSolanaOrderMakerPayout,
  decodeSolanaOpenBetError,
  deriveAssociatedTokenAddress,
  deriveOptimisticAuthPda,
  deriveOptimisticVaultPda,
  type MarketKind,
  type SolanaInstruction,
} from "../../solana";
import {
  CLOSED_MARKET_TOMBSTONE_LEN,
  decodeBetAccount,
  decodeOptimisticStateAccount,
  decodeOptimisticTallyAccount,
  decodeOrderAccount,
  decodePoolAccount,
  type BetAccountData,
  type OptimisticStateAccountData,
  type OrderAccountData,
  type OrderFillAccountData,
  type PoolAccountData,
  type PoolPositionAccountData,
  type ResolverSpec,
} from "../../solana/codecs";
import { deriveOptimisticStatePda } from "../../solana/pda";
import type { SolanaRpcClient, SolanaUserPositionsAndDuties } from "../../solana/rpc";
import { useI18n, useSolana } from "../Providers";
import { shortenAddress } from "../guards";
import { useRuntimeEndpoints } from "../runtime-settings";
import { FilterPills } from "../shared/MarketSummaryCard";
import {
  Card,
  InlineAlert,
  SECONDARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
  StatusPill,
  useNavigateQuery,
  type StatusPillTone,
} from "../ui";
import { rentExemptLamports, resolveSolanaCollateral } from "./SolanaCoreBetDetail";
import {
  buildMainMarketCloseInstructions,
  isBetCloseSettled,
  isOrderCloseSettled,
  isPoolCloseSettled,
  requiresUpgradeableProgramAck,
} from "./solana-view-helpers";

type SolanaPortfolioSource = "indexer" | "direct-rpc";
type SolanaPortfolioKind = "core" | "pool" | "order";

export interface SolanaPortfolioItem {
  readonly key: string;
  readonly kind: SolanaPortfolioKind | null;
  readonly program: string | null;
  readonly market: string;
  readonly account: string | null;
  readonly status: string;
  readonly action: string;
  readonly amount: string;
  readonly accountType: string;
  readonly lamports: string;
  readonly mint?: string;
  readonly executable?: boolean;
  readonly optimisticRequired?: boolean;
  readonly rulingOutcome?: number;
  readonly refundBothBonds?: boolean;
  readonly optimisticStateProposer?: string;
}

export interface SolanaPortfolioSnapshot {
  readonly activePositions: readonly SolanaPortfolioItem[];
  readonly pendingActions: readonly SolanaPortfolioItem[];
  readonly claimablePayouts: readonly SolanaPortfolioItem[];
  readonly reclaimableRent: readonly SolanaPortfolioItem[];
}

interface SolanaRentCandidate {
  readonly key: string;
  readonly kind: SolanaPortfolioKind | null;
  readonly program: string;
  readonly market: string;
  readonly account: string;
  readonly status: string;
  readonly accountType: string;
  readonly mint?: string;
  readonly executable?: boolean;
  readonly optimisticRequired?: boolean;
  readonly rulingOutcome?: number;
  readonly refundBothBonds?: boolean;
  readonly optimisticStateProposer?: string;
}

function portfolioKindToMarketKind(kind: SolanaPortfolioKind): MarketKind {
  if (kind === "core") return "Core";
  if (kind === "pool") return "Pool";
  return "Order";
}

const EMPTY_SNAPSHOT: SolanaPortfolioSnapshot = {
  activePositions: [],
  pendingActions: [],
  claimablePayouts: [],
  reclaimableRent: [],
};

const COMPANION_TIMEOUT_MS = 5000;
const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function readString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return value.toString();
  return "";
}

function readBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return Number.isFinite(value) ? BigInt(Math.trunc(value)) : 0n;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    try {
      return BigInt(value.trim());
    } catch {
      return 0n;
    }
  }
  return 0n;
}

function parseMarketKey(value: unknown): { program: string | null; market: string } {
  if (typeof value !== "string") return { program: null, market: "" };
  const parts = value.split(":");
  if (
    parts.length === 4 &&
    parts[0] === "solana" &&
    (parts[1] === "mainnet-beta" || parts[1] === "devnet" || parts[1] === "localnet")
  ) {
    return { program: parts[2] || null, market: parts[3] || "" };
  }
  if (parts.length >= 3 && parts[0] === "solana") {
    return { program: parts[1] || null, market: parts.slice(2).join(":") };
  }
  return { program: null, market: "" };
}

function normalizeCompanionAccountType(accountType: string): string {
  if (accountType === "bet") return "bet_main";
  if (accountType === "pool") return "pool_main";
  if (accountType === "order") return "order_main";
  return accountType;
}

function inferSolanaKind(
  raw: Record<string, unknown>,
  accountType: string,
): SolanaPortfolioKind | null {
  if (raw.kind === "core" || raw.kind === "pool" || raw.kind === "order") {
    return raw.kind;
  }
  const action = readString(raw.action);
  if (
    action === "AcceptBet" ||
    action === "acceptBet" ||
    action === "TriggerTimeoutVoidBet" ||
    action === "ResolveBet" ||
    action === "ClaimBet"
  ) {
    return "core";
  }
  if (
    action === "TriggerTimeoutVoidPool" ||
    action === "VoidUnmatchedPool" ||
    action === "ResolvePool" ||
    action === "ClaimPool"
  ) {
    return "pool";
  }
  if (
    action === "FillOrder" ||
    action === "fillOrder" ||
    action === "CancelOrder" ||
    action === "VoidUnmatchedOrder" ||
    action === "WithdrawUnmatchedOrder" ||
    action === "ResolveOrder" ||
    action === "TriggerTimeoutVoidOrder" ||
    action === "ClaimOrder" ||
    action === "CloseOrder" ||
    action === "CloseOrderFill"
  ) {
    return "order";
  }
  if (accountType === "bet" || accountType === "bet_main") return "core";
  if (accountType === "pool_position" || accountType === "pool" || accountType === "pool_main") {
    return "pool";
  }
  if (
    accountType === "order_fill" ||
    accountType === "order" ||
    accountType === "order_main"
  ) {
    return "order";
  }
  const marketKind = readString(raw.marketKind ?? raw.market_kind).toLowerCase();
  if (marketKind === "core" || marketKind === "1") return "core";
  if (marketKind === "pool" || marketKind === "2") return "pool";
  if (marketKind === "order" || marketKind === "3") return "order";
  return null;
}

export function normalizeCompanionSolanaItem(
  raw: unknown,
  cluster: string,
  mode: "position" | "action" | "payout" | "rent",
  index: number,
  marketMints?: ReadonlyMap<string, string>,
): SolanaPortfolioItem | null {
  if (!isRecord(raw)) return null;
  const rawCluster = readString(raw.cluster);
  if (rawCluster && rawCluster !== cluster) return null;
  const rawAccountType = mode === "rent" ? readString(raw.accountType) : "";
  const accountType =
    mode === "rent" ? normalizeCompanionAccountType(rawAccountType) : rawAccountType;
  const kind = inferSolanaKind(raw, accountType);
  const marketKey = parseMarketKey(raw.marketKey);
  let market = readString(raw.marketId);
  if (!market && kind === "pool") market = readString(raw.pool);
  if (!market && kind === "order") market = readString(raw.order);
  if (!market) market = readString(raw.market);
  if (!market && kind === "core") market = readString(raw.address);
  if (!market) market = marketKey.market;
  if (!market) return null;
  const program = readString(raw.programId) || marketKey.program;
  const status = readString(
    raw.statusName ?? raw.status ?? raw.proposalStatusName ?? raw.proposalStatus,
  );
  const action = mode === "rent" ? "closeAccount" : readString(raw.action);
  const amount =
    mode === "payout"
      ? readString(raw.amount)
      : mode === "position"
        ? readString(raw.totalStake ?? raw.amount)
        : readString(raw.amount);
  const lamports = mode === "rent" ? readString(raw.lamports) : "";
  // Companion rent rows expose the closeable PDA in `address` and the
  // owner/payer in `owner`; non-rent rows keep their wallet account mapping.
  const account =
    (mode === "rent"
      ? readString(raw.address) ||
        readString(raw.account ?? raw.bettor ?? raw.filler ?? raw.owner)
      : readString(raw.account ?? raw.bettor ?? raw.filler ?? raw.owner)) || null;
  const mint =
    readString(raw.mint) ||
    marketMints?.get(market) ||
    marketMints?.get(readString(raw.marketKey)) ||
    undefined;
  const optimisticRequired =
    typeof raw.optimisticRequired === "boolean"
      ? raw.optimisticRequired
      : readString(raw.resolverKind).toLowerCase().includes("optimistic") || undefined;
  const optimisticStateProposer =
    readString(raw.optimisticStateProposer ?? raw.proposer) || undefined;
  const rulingOutcome =
    typeof raw.rulingOutcome === "number" && Number.isFinite(raw.rulingOutcome)
      ? raw.rulingOutcome
      : undefined;
  const refundBothBonds =
    typeof raw.refundBothBonds === "boolean" ? raw.refundBothBonds : undefined;
  return {
    key: `${mode}:${program}:${market}:${readString(raw.address)}:${action}:${index}`,
    kind,
    program: program || null,
    market,
    account,
    status,
    action,
    amount,
    accountType,
    lamports,
    ...(mode === "rent" ? { executable: true } : {}),
    ...(mint ? { mint } : {}),
    ...(optimisticRequired !== undefined ? { optimisticRequired } : {}),
    ...(optimisticStateProposer ? { optimisticStateProposer } : {}),
    ...(rulingOutcome !== undefined ? { rulingOutcome } : {}),
    ...(refundBothBonds !== undefined ? { refundBothBonds } : {}),
  };
}

type SolanaAccountInfoReader = Pick<SolanaRpcClient, "getAccountInfo">;

function decodeMainMarket(
  kind: SolanaPortfolioKind,
  data: Uint8Array,
): BetAccountData | PoolAccountData | OrderAccountData {
  if (kind === "core") return decodeBetAccount(data);
  if (kind === "pool") return decodePoolAccount(data);
  return decodeOrderAccount(data);
}

async function recoverMainMarketMintAndOptimisticFlag(
  rpc: SolanaAccountInfoReader | null | undefined,
  kind: "core" | "pool" | "order",
  market: string,
): Promise<{ mint: string; optimisticRequired: boolean } | null> {
  if (!rpc || typeof rpc.getAccountInfo !== "function") return null;
  try {
    const info = await rpc.getAccountInfo(market);
    if (!info || !(info.data instanceof Uint8Array)) return null;
    const decoded = decodeMainMarket(kind, info.data);
    return {
      mint: decoded.mint,
      optimisticRequired: decoded.resolver.kind === "OptimisticBond",
    };
  } catch {
    return null;
  }
}

async function recoverOptimisticStateProposer(
  rpc: SolanaAccountInfoReader | null | undefined,
  stateAddress: string,
): Promise<string | null> {
  if (!rpc || typeof rpc.getAccountInfo !== "function") return null;
  try {
    const info = await rpc.getAccountInfo(stateAddress);
    if (!info || !(info.data instanceof Uint8Array)) return null;
    return decodeOptimisticStateAccount(info.data).proposer;
  } catch {
    return null;
  }
}

async function recoverOptimisticTallyArgs(
  rpc: SolanaAccountInfoReader | null | undefined,
  tallyAddress: string,
): Promise<{ rulingOutcome: number; refundBothBonds: boolean } | null> {
  if (!rpc || typeof rpc.getAccountInfo !== "function") return null;
  try {
    const info = await rpc.getAccountInfo(tallyAddress);
    if (!info || !(info.data instanceof Uint8Array)) return null;
    const tally = decodeOptimisticTallyAccount(info.data);
    return { rulingOutcome: tally.rulingOutcome, refundBothBonds: tally.refundBothBonds };
  } catch {
    return null;
  }
}

/** Mints of the payload's market rows by address, market ID, and market key. */
function collectCompanionMarketMints(
  markets: unknown,
  cluster: string,
): ReadonlyMap<string, string> {
  const mints = new Map<string, string>();
  for (const entry of toArray(markets)) {
    if (!isRecord(entry)) continue;
    const rawCluster = readString(entry.cluster);
    if (rawCluster && rawCluster !== cluster) continue;
    const mint = parseSolanaPubkey(readString(entry.mint));
    if (mint === null || mint === SYSTEM_PROGRAM_ID) continue;
    for (const key of [entry.address, entry.marketId, entry.marketKey].map(readString)) {
      if (key) mints.set(key, mint);
    }
  }
  return mints;
}

export function parseCompanionSolanaSnapshot(
  payload: Record<string, unknown>,
  cluster: string,
): SolanaPortfolioSnapshot {
  const marketMints = collectCompanionMarketMints(payload.markets, cluster);
  const map = (mode: "position" | "action" | "payout" | "rent", value: unknown) =>
    toArray(value)
      .map((entry, index) => normalizeCompanionSolanaItem(entry, cluster, mode, index, marketMints))
      .filter((entry): entry is SolanaPortfolioItem => entry !== null);
  return {
    activePositions: map("position", payload.activePositions),
    pendingActions: map("action", payload.pendingActions),
    claimablePayouts: map("payout", payload.claimablePayouts),
    reclaimableRent: map("rent", payload.reclaimableRent),
  };
}

/**
 * Reads the mints the Companion left out from the market accounts, in one
 * batch. Returns the same snapshot when nothing could be resolved; rent rows
 * are paid in lamports and need no mint here.
 */
export async function backfillSolanaPortfolioMints(
  rpc: Pick<SolanaRpcClient, "getMultipleAccountsInfo"> | null | undefined,
  snapshot: SolanaPortfolioSnapshot,
): Promise<SolanaPortfolioSnapshot> {
  if (!rpc || typeof rpc.getMultipleAccountsInfo !== "function") return snapshot;
  const kinds = new Map<string, SolanaPortfolioKind>();
  for (const item of [
    ...snapshot.activePositions,
    ...snapshot.pendingActions,
    ...snapshot.claimablePayouts,
  ]) {
    if (item.mint || !item.kind || readBigInt(item.amount) <= 0n) continue;
    if (parseSolanaPubkey(item.market) !== null) kinds.set(item.market, item.kind);
  }
  if (kinds.size === 0) return snapshot;

  const mints = new Map<string, string>();
  try {
    const markets = Array.from(kinds);
    const infos = await rpc.getMultipleAccountsInfo(markets.map(([market]) => market));
    markets.forEach(([market, kind], index) => {
      const data = infos[index]?.data;
      if (!(data instanceof Uint8Array)) return;
      try {
        mints.set(market, decodeMainMarket(kind, data).mint);
      } catch {
        // Closed markets are 9-byte tombstones without a mint.
      }
    });
  } catch {
    return snapshot;
  }
  if (mints.size === 0) return snapshot;
  const fill = (items: readonly SolanaPortfolioItem[]): SolanaPortfolioItem[] =>
    items.map((item) => {
      const mint = item.mint ?? mints.get(item.market);
      return mint ? { ...item, mint } : item;
    });
  return {
    ...snapshot,
    activePositions: fill(snapshot.activePositions),
    pendingActions: fill(snapshot.pendingActions),
    claimablePayouts: fill(snapshot.claimablePayouts),
  };
}

async function fetchCompanionSolanaPortfolio(
  companionUrl: string,
  cluster: string,
  account: string | null,
): Promise<SolanaPortfolioSnapshot | null> {
  if (typeof fetch !== "function") return null;
  const params = new URLSearchParams({
    family: "solana",
    cluster,
  });
  if (account) params.set("account", account);
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), COMPANION_TIMEOUT_MS)
    : null;
  try {
    const baseUrl = companionUrl.replace(/\/+$/, "");
    const response = await fetch(`${baseUrl}/v1/portfolio?${params.toString()}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller?.signal,
    });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    if (!isRecord(payload) || payload.ok !== true) return null;
    return parseCompanionSolanaSnapshot(payload, cluster);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function solanaBetPayout(bet: BetAccountData, isMaker: boolean): bigint {
  const totalPot = bet.makerStake + bet.takerStake;
  if (bet.finalOutcome === "Void") return isMaker ? bet.makerStake : bet.takerStake;
  if (bet.finalOutcome === "MakerWins") return isMaker ? totalPot : 0n;
  if (bet.finalOutcome === "TakerWins") return isMaker ? 0n : totalPot;
  return 0n;
}

function solanaPoolPayout(pool: PoolAccountData, position: PoolPositionAccountData): bigint {
  if (pool.finalOutcome === 0) return position.totalStake;
  if (pool.finalOutcome > pool.numOutcomes) return 0n;
  const winIndex = pool.finalOutcome - 1;
  const winStake = position.outcomeStakes[winIndex] ?? 0n;
  if (winStake <= 0n) return 0n;
  const winPool = pool.outcomePools[winIndex] ?? 0n;
  if (winPool <= 0n) return 0n;
  return (winStake * pool.totalPool) / winPool;
}

function solanaBondEntitlements(
  state: OptimisticStateAccountData,
  marketUnresolved: boolean,
  nowSeconds: bigint,
  resolveDeadline: bigint,
): { proposer: bigint; challenger: bigint } {
  const bond = state.bondAmount;
  if (state.status === "Proposed") {
    if (nowSeconds > state.challengeDeadline || !marketUnresolved) {
      return { proposer: bond, challenger: 0n };
    }
    return { proposer: 0n, challenger: 0n };
  }
  if (state.status === "Challenged") {
    if (nowSeconds > resolveDeadline || !marketUnresolved) {
      return { proposer: bond, challenger: bond };
    }
    return { proposer: 0n, challenger: 0n };
  }
  if (state.status === "Arbitrated") {
    if (state.refundBothBonds) {
      return { proposer: bond, challenger: bond };
    }
    if (state.finalOutcome === state.proposedOutcome) {
      return { proposer: bond * 2n, challenger: 0n };
    }
    return { proposer: 0n, challenger: bond * 2n };
  }
  return { proposer: 0n, challenger: 0n };
}

interface SolanaRpcLike {
  listUserPositionsAndDuties?: (
    programId: string,
    walletPubkey: string,
  ) => Promise<SolanaUserPositionsAndDuties>;
  getPoolAccount?: (poolPda: string, expectedProgramId?: string) => Promise<PoolAccountData | null>;
  getBetAccount?: (betPda: string, expectedProgramId?: string) => Promise<BetAccountData | null>;
  getOrderAccount?: (
    orderPda: string,
    expectedProgramId?: string,
  ) => Promise<OrderAccountData | null>;
  fetchOptimisticState?: (
    programId: string,
    marketPda: string,
  ) => Promise<OptimisticStateAccountData | null>;
  getAccountInfo?: (pubkey: string) => Promise<{ lamports: bigint } | null>;
}

async function loadDirectRpcSolanaPortfolio(params: {
  rpc: SolanaRpcClient;
  programIds: readonly string[];
  walletPublicKey: string;
  nowSeconds: bigint;
}): Promise<SolanaPortfolioSnapshot> {
  const { rpc, programIds, walletPublicKey, nowSeconds } = params;
  const rpcLike = rpc as unknown as SolanaRpcLike;
  if (
    typeof rpcLike.listUserPositionsAndDuties !== "function" ||
    parseSolanaPubkey(walletPublicKey) === null
  ) {
    return EMPTY_SNAPSHOT;
  }

  const uniquePrograms: string[] = [];
  const seenPrograms = new Set<string>();
  for (const program of programIds) {
    if (typeof program !== "string" || !program || seenPrograms.has(program)) continue;
    if (parseSolanaPubkey(program) === null) continue;
    seenPrograms.add(program);
    uniquePrograms.push(program);
  }

  const loaded = await Promise.all(
    uniquePrograms.map(async (program) => {
      try {
        const result = await rpcLike.listUserPositionsAndDuties!(program, walletPublicKey);
        return { program, result };
      } catch {
        return null;
      }
    }),
  );

  const activePositions: SolanaPortfolioItem[] = [];
  const pendingActions: SolanaPortfolioItem[] = [];
  const claimablePayouts: SolanaPortfolioItem[] = [];
  const rentCandidates: SolanaRentCandidate[] = [];
  const seenKeys = new Set<string>();
  const rentKeys = new Set<string>();

  const pushUnique = (list: SolanaPortfolioItem[], item: SolanaPortfolioItem) => {
    if (seenKeys.has(item.key)) return;
    seenKeys.add(item.key);
    list.push(item);
  };
  const pushRent = (candidate: SolanaRentCandidate) => {
    if (rentKeys.has(candidate.key)) return;
    rentKeys.add(candidate.key);
    rentCandidates.push(candidate);
  };

  for (const entry of loaded) {
    if (!entry) continue;
    const { program, result } = entry;
    const bets = Array.isArray(result.bets) ? result.bets : [];
    const pools = Array.isArray(result.pools) ? result.pools : [];
    const orders = Array.isArray(result.orders) ? result.orders : [];
    const orderFills = Array.isArray(result.orderFills)
      ? result.orderFills
      : [];
    const positions = Array.isArray(result.poolPositions) ? result.poolPositions : [];
    const voteTallies = Array.isArray(result.voteTallies) ? result.voteTallies : [];
    const optimisticTallies = Array.isArray(result.optimisticTallies)
      ? result.optimisticTallies
      : [];
    const optimisticStates = Array.isArray(result.optimisticStates)
      ? [...result.optimisticStates]
      : [];

    const betByAddress = new Map<string, BetAccountData>();
    for (const betEntry of bets) {
      if (betEntry?.address && betEntry.account) {
        betByAddress.set(betEntry.address, betEntry.account);
      }
    }

    const poolByAddress = new Map<string, PoolAccountData>();
    for (const poolEntry of pools) {
      if (poolEntry?.address && poolEntry.account) {
        poolByAddress.set(poolEntry.address, poolEntry.account);
      }
    }

    const orderByAddress = new Map<string, OrderAccountData>();
    for (const orderEntry of orders) {
      if (orderEntry?.address && orderEntry.account) {
        orderByAddress.set(orderEntry.address, orderEntry.account);
      }
    }

    const ensurePool = async (poolAddress: string): Promise<PoolAccountData | null> => {
      const existing = poolByAddress.get(poolAddress);
      if (existing) return existing;
      if (typeof rpcLike.getPoolAccount !== "function") return null;
      try {
        const pool = await rpcLike.getPoolAccount(poolAddress, program);
        if (pool) {
          poolByAddress.set(poolAddress, pool);
          return pool;
        }
      } catch {
        // Ignore unreadable auxiliary pool accounts.
      }
      return null;
    };

    const ensureBet = async (betAddress: string): Promise<BetAccountData | null> => {
      const existing = betByAddress.get(betAddress);
      if (existing) return existing;
      if (typeof rpcLike.getBetAccount !== "function") return null;
      try {
        const bet = await rpcLike.getBetAccount(betAddress, program);
        if (bet) {
          betByAddress.set(betAddress, bet);
          return bet;
        }
      } catch {
        // Ignore unreadable auxiliary bet accounts.
      }
      return null;
    };

    const ensureOrder = async (
      orderAddress: string,
    ): Promise<OrderAccountData | null> => {
      const existing = orderByAddress.get(orderAddress);
      if (existing) return existing;
      if (typeof rpcLike.getOrderAccount !== "function") return null;
      try {
        const order = await rpcLike.getOrderAccount(orderAddress, program);
        if (order) {
          orderByAddress.set(orderAddress, order);
          return order;
        }
      } catch {
        // Ignore unreadable auxiliary order accounts.
      }
      return null;
    };

    await Promise.all([
      ...positions.map(async (positionEntry) => {
        const poolAddress = positionEntry?.account?.pool;
        if (poolAddress) await ensurePool(poolAddress);
      }),
      ...orderFills.map(async (fillEntry) => {
        const orderAddress = fillEntry?.account?.order;
        if (orderAddress) await ensureOrder(orderAddress);
      }),
    ]);

    const missingCoreMarkets = new Set<string>();
    const missingPoolMarkets = new Set<string>();
    const missingOrderMarkets = new Set<string>();
    const addMissingMarket = (
      marketKind: string | undefined,
      marketAddress: string | undefined,
    ) => {
      if (!marketAddress) return;
      if (marketKind === "Core") missingCoreMarkets.add(marketAddress);
      else if (marketKind === "Pool") missingPoolMarkets.add(marketAddress);
      else if (marketKind === "Order") missingOrderMarkets.add(marketAddress);
    };
    for (const tallyEntry of voteTallies) {
      addMissingMarket(
        tallyEntry?.account?.marketKind,
        tallyEntry?.account?.market,
      );
    }
    for (const tallyEntry of optimisticTallies) {
      addMissingMarket(
        tallyEntry?.account?.marketKind,
        tallyEntry?.account?.market,
      );
    }
    for (const stateEntry of optimisticStates) {
      addMissingMarket(
        stateEntry?.account?.marketKind,
        stateEntry?.account?.market,
      );
    }
    await Promise.all([
      ...Array.from(missingCoreMarkets).map(async (marketAddress) => {
        await ensureBet(marketAddress);
      }),
      ...Array.from(missingPoolMarkets).map(async (marketAddress) => {
        await ensurePool(marketAddress);
      }),
      ...Array.from(missingOrderMarkets).map(async (marketAddress) => {
        await ensureOrder(marketAddress);
      }),
    ]);

    const stateByMarket = new Map<
      string,
      { address: string; account: OptimisticStateAccountData }
    >();
    for (const stateEntry of optimisticStates) {
      if (stateEntry?.address && stateEntry.account) {
        stateByMarket.set(stateEntry.account.market, stateEntry);
      }
    }

    const optimisticCheckedMarkets = new Set<string>(
      Array.from(stateByMarket.keys()),
    );
    const optimisticStateFetchFailed = new Set<string>();
    if (typeof rpcLike.fetchOptimisticState === "function") {
      const marketsWithoutState: Array<{ kind: SolanaPortfolioKind; market: string }> = [];
      const seenMarkets = new Set<string>();
      const enqueueOptimisticMarket = (
        kind: SolanaPortfolioKind,
        address: string | undefined,
        resolver: ResolverSpec | undefined,
      ) => {
        if (!address) return;
        if (!resolver || resolver.kind !== "OptimisticBond") return;
        if (stateByMarket.has(address) || seenMarkets.has(address)) return;
        seenMarkets.add(address);
        marketsWithoutState.push({ kind, market: address });
      };
      for (const betEntry of bets) {
        enqueueOptimisticMarket(
          "core",
          betEntry?.address,
          betEntry?.account?.resolver,
        );
      }
      for (const [poolAddress, pool] of poolByAddress.entries()) {
        enqueueOptimisticMarket("pool", poolAddress, pool.resolver);
      }
      for (const [orderAddress, order] of orderByAddress.entries()) {
        enqueueOptimisticMarket("order", orderAddress, order.resolver);
      }
      await Promise.all(
        marketsWithoutState.map(async ({ market }) => {
          try {
            const state = await rpcLike.fetchOptimisticState!(program, market);
            optimisticCheckedMarkets.add(market);
            if (state) {
              stateByMarket.set(market, {
                address: deriveOptimisticStatePda(program, market),
                account: state,
              });
            }
          } catch {
            optimisticStateFetchFailed.add(market);
          }
        }),
      );
    }
    const isOptimisticClosedFor = (
      resolver: ResolverSpec | undefined,
      marketAddress: string,
    ): boolean => {
      if (!resolver || resolver.kind !== "OptimisticBond") return true;
      if (stateByMarket.has(marketAddress)) return false;
      if (optimisticStateFetchFailed.has(marketAddress)) return false;
      return optimisticCheckedMarkets.has(marketAddress);
    };

    for (const betEntry of bets) {
      if (!betEntry?.address || !betEntry.account) continue;
      const bet = betEntry.account;
      const betAddress = betEntry.address;
      const isMaker = walletPublicKey === bet.maker;
      const isTaker = bet.taker !== SYSTEM_PROGRAM_ID && walletPublicKey === bet.taker;
      const isOpen = bet.status === "Open";
      const isLocked = bet.status === "Locked";
      const isResolved = bet.status === "Resolved";

      if ((isOpen && isMaker) || (isLocked && (isMaker || isTaker))) {
        const stake = isMaker ? bet.makerStake : bet.takerStake;
        pushUnique(activePositions, {
          key: `position:core:${program}:${betAddress}:${walletPublicKey}`,
          kind: "core",
          program,
          market: betAddress,
          account: walletPublicKey,
          status: bet.status,
          action: "",
          amount: stake.toString(),
          accountType: "",
          lamports: "",
          mint: bet.mint,
        });
      }

      if (isOpen && isTaker && nowSeconds <= bet.acceptDeadline) {
        pushUnique(pendingActions, {
          key: `action:core:${program}:${betAddress}:acceptBet`,
          kind: "core",
          program,
          market: betAddress,
          account: walletPublicKey,
          status: bet.status,
          action: "AcceptBet",
          amount: bet.takerStake.toString(),
          accountType: "",
          lamports: "",
          mint: bet.mint,
        });
      }

      if (isLocked && nowSeconds > bet.resolveDeadline) {
        pushUnique(pendingActions, {
          key: `action:core:${program}:${betAddress}:timeout`,
          kind: "core",
          program,
          market: betAddress,
          account: null,
          status: bet.status,
          action: "TriggerTimeoutVoidBet",
          amount: "",
          accountType: "",
          lamports: "",
          mint: bet.mint,
        });
      }

      if (isResolved) {
        if (isMaker && !bet.makerClaimed) {
          const payout = solanaBetPayout(bet, true);
          if (payout > 0n) {
            pushUnique(claimablePayouts, {
              key: `payout:core:${program}:${betAddress}:${walletPublicKey}`,
              kind: "core",
              program,
              market: betAddress,
              account: walletPublicKey,
              status: bet.status,
              action: "ClaimBet",
              amount: payout.toString(),
              accountType: "",
              lamports: "",
              mint: bet.mint,
            });
          }
        }
        if (isTaker && !bet.takerClaimed) {
          const payout = solanaBetPayout(bet, false);
          if (payout > 0n) {
            pushUnique(claimablePayouts, {
              key: `payout:core:${program}:${betAddress}:${walletPublicKey}`,
              kind: "core",
              program,
              market: betAddress,
              account: walletPublicKey,
              status: bet.status,
              action: "ClaimBet",
              amount: payout.toString(),
              accountType: "",
              lamports: "",
              mint: bet.mint,
            });
          }
        }
      }

      if (
        isMaker &&
        isBetCloseSettled(bet) &&
        isOptimisticClosedFor(bet.resolver, betAddress)
      ) {
        pushRent({
          key: `rent:bet_main:${program}:${betAddress}`,
          kind: "core",
          program,
          market: betAddress,
          account: betAddress,
          status: bet.status,
          accountType: "bet_main",
          mint: bet.mint,
          executable: true,
          optimisticRequired: bet.resolver.kind === "OptimisticBond",
        });
      }
    }

    for (const [poolAddress, pool] of poolByAddress.entries()) {
      if (pool.status === "Open") {
        if (nowSeconds >= pool.bettingCloseTime && pool.activeOutcomesCount < 2) {
          pushUnique(pendingActions, {
            key: `action:pool:${program}:${poolAddress}:voidUnmatched`,
            kind: "pool",
            program,
            market: poolAddress,
            account: null,
            status: pool.status,
            action: "VoidUnmatchedPool",
            amount: "",
            accountType: "",
            lamports: "",
            mint: pool.mint,
          });
        }
        if (nowSeconds > pool.resolveDeadline) {
          pushUnique(pendingActions, {
            key: `action:pool:${program}:${poolAddress}:timeout`,
            kind: "pool",
            program,
            market: poolAddress,
            account: null,
            status: pool.status,
            action: "TriggerTimeoutVoidPool",
            amount: "",
            accountType: "",
            lamports: "",
            mint: pool.mint,
          });
        }
      }
      if (
        pool.creator === walletPublicKey &&
        isPoolCloseSettled(pool) &&
        isOptimisticClosedFor(pool.resolver, poolAddress)
      ) {
        pushRent({
          key: `rent:pool_main:${program}:${poolAddress}`,
          kind: "pool",
          program,
          market: poolAddress,
          account: poolAddress,
          status: pool.status,
          accountType: "pool_main",
          mint: pool.mint,
          executable: true,
          optimisticRequired: pool.resolver.kind === "OptimisticBond",
        });
      }
    }

    for (const orderEntry of orders) {
      if (!orderEntry?.address || !orderEntry.account) continue;
      const order = orderEntry.account;
      const orderAddress = orderEntry.address;
      const isMaker = walletPublicKey === order.maker;
      const isOpen = order.status === "Open";
      const isResolved = order.status === "Resolved";
      const unmatched =
        order.totalMakerStake > order.matchedMakerStake
          ? order.totalMakerStake - order.matchedMakerStake
          : 0n;

      if (isOpen && isMaker) {
        pushUnique(activePositions, {
          key: `position:order:${program}:${orderAddress}:${walletPublicKey}`,
          kind: "order",
          program,
          market: orderAddress,
          account: walletPublicKey,
          status: order.status,
          action: "",
          amount: order.totalMakerStake.toString(),
          accountType: "",
          lamports: "",
          mint: order.mint,
        });
      }

      if (isOpen) {
        if (order.filledTakerStake === 0n && nowSeconds >= order.fillCloseTime) {
          pushUnique(pendingActions, {
            key: `action:order:${program}:${orderAddress}:voidUnmatched`,
            kind: "order",
            program,
            market: orderAddress,
            account: null,
            status: order.status,
            action: "VoidUnmatchedOrder",
            amount: "",
            accountType: "",
            lamports: "",
            mint: order.mint,
          });
        }
        if (nowSeconds > order.resolveDeadline) {
          pushUnique(pendingActions, {
            key: `action:order:${program}:${orderAddress}:timeout`,
            kind: "order",
            program,
            market: orderAddress,
            account: null,
            status: order.status,
            action: "TriggerTimeoutVoidOrder",
            amount: "",
            accountType: "",
            lamports: "",
            mint: order.mint,
          });
        }
        if (
          order.filledTakerStake > 0n &&
          nowSeconds >= order.fillCloseTime &&
          nowSeconds <= order.resolveDeadline
        ) {
          pushUnique(pendingActions, {
            key: `action:order:${program}:${orderAddress}:resolve`,
            kind: "order",
            program,
            market: orderAddress,
            account: null,
            status: order.status,
            action: "ResolveOrder",
            amount: "",
            accountType: "",
            lamports: "",
            mint: order.mint,
          });
        }
        if (isMaker && order.filledTakerStake === 0n) {
          pushUnique(pendingActions, {
            key: `action:order:${program}:${orderAddress}:cancel`,
            kind: "order",
            program,
            market: orderAddress,
            account: walletPublicKey,
            status: order.status,
            action: "CancelOrder",
            amount: order.totalMakerStake.toString(),
            accountType: "",
            lamports: "",
            mint: order.mint,
          });
        }
        if (
          isMaker &&
          order.filledTakerStake > 0n &&
          !order.unmatchedWithdrawn &&
          unmatched > 0n &&
          (nowSeconds >= order.fillCloseTime ||
            order.filledTakerStake === order.totalTakerStake)
        ) {
          pushUnique(pendingActions, {
            key: `action:order:${program}:${orderAddress}:withdrawUnmatched`,
            kind: "order",
            program,
            market: orderAddress,
            account: walletPublicKey,
            status: order.status,
            action: "WithdrawUnmatchedOrder",
            amount: unmatched.toString(),
            accountType: "",
            lamports: "",
            mint: order.mint,
          });
        }
      }

      if (isResolved && isMaker && !order.makerClaimed) {
        let payout = 0n;
        try {
          payout = computeSolanaOrderMakerPayout(order);
        } catch {
          payout = 0n;
        }
        if (payout > 0n) {
          pushUnique(claimablePayouts, {
            key: `payout:order:${program}:${orderAddress}:${walletPublicKey}`,
            kind: "order",
            program,
            market: orderAddress,
            account: walletPublicKey,
            status: order.status,
            action: "ClaimOrder",
            amount: payout.toString(),
            accountType: "",
            lamports: "",
            mint: order.mint,
          });
        }
      }

      if (
        isMaker &&
        isOrderCloseSettled(order) &&
        isOptimisticClosedFor(order.resolver, orderAddress)
      ) {
        pushRent({
          key: `rent:order_main:${program}:${orderAddress}`,
          kind: "order",
          program,
          market: orderAddress,
          account: orderAddress,
          status: order.status,
          accountType: "order_main",
          mint: order.mint,
          executable: true,
          optimisticRequired: order.resolver.kind === "OptimisticBond",
        });
      }
    }

    for (const fillEntry of orderFills) {
      if (!fillEntry?.address || !fillEntry.account) continue;
      const fill = fillEntry.account;
      if (fill.filler !== walletPublicKey) continue;
      const orderAddress = fill.order;
      if (fillEntry.parentTombstoned || fillEntry.immediatelyClosable) {
        pushRent({
          key: `rent:order_fill:${program}:${fillEntry.address}`,
          kind: "order",
          program,
          market: orderAddress,
          account: fillEntry.address,
          status: "Tombstoned",
          accountType: "order_fill",
          executable: true,
        });
        continue;
      }
      const order = orderByAddress.get(orderAddress);
      if (!order) continue;

      if (order.status === "Open") {
        pushUnique(activePositions, {
          key: `position:order_fill:${program}:${orderAddress}:${walletPublicKey}`,
          kind: "order",
          program,
          market: orderAddress,
          account: walletPublicKey,
          status: order.status,
          action: "",
          amount: fill.takerStake.toString(),
          accountType: "",
          lamports: "",
          mint: order.mint,
        });
      }

      if (order.status === "Resolved" && !fill.claimed) {
        const payout = computeSolanaOrderFillerPayout(order, fill);
        if (payout > 0n) {
          pushUnique(claimablePayouts, {
            key: `payout:order_fill:${program}:${orderAddress}:${walletPublicKey}`,
            kind: "order",
            program,
            market: orderAddress,
            account: walletPublicKey,
            status: order.status,
            action: "ClaimOrder",
            amount: payout.toString(),
            accountType: "",
            lamports: "",
            mint: order.mint,
          });
        }
      }

      if (
        order.status === "Resolved" &&
        (fill.claimed || order.finalOutcome === "MakerWins")
      ) {
        pushRent({
          key: `rent:order_fill:${program}:${fillEntry.address}`,
          kind: "order",
          program,
          market: orderAddress,
          account: fillEntry.address,
          status: order.status,
          accountType: "order_fill",
          executable: true,
        });
      }
    }

    for (const positionEntry of positions) {
      if (!positionEntry?.address || !positionEntry.account) continue;
      const position = positionEntry.account;
      if (position.bettor !== walletPublicKey) continue;
      const poolAddress = position.pool;
      if (positionEntry.parentTombstoned || positionEntry.immediatelyClosable) {
        pushRent({
          key: `rent:pool_position:${program}:${positionEntry.address}`,
          kind: "pool",
          program,
          market: poolAddress,
          account: positionEntry.address,
          status: "Tombstoned",
          accountType: "pool_position",
          executable: true,
        });
        continue;
      }
      const pool = poolByAddress.get(poolAddress);
      if (!pool) continue;

      if (pool.status === "Open" && position.totalStake > 0n) {
        pushUnique(activePositions, {
          key: `position:pool:${program}:${poolAddress}:${position.bettor}`,
          kind: "pool",
          program,
          market: poolAddress,
          account: position.bettor,
          status: pool.status,
          action: "",
          amount: position.totalStake.toString(),
          accountType: "",
          lamports: "",
          mint: pool.mint,
        });
      }

      const payout = solanaPoolPayout(pool, position);
      if (pool.status === "Resolved" && !position.claimed && payout > 0n) {
        pushUnique(claimablePayouts, {
          key: `payout:pool:${program}:${poolAddress}:${position.bettor}`,
          kind: "pool",
          program,
          market: poolAddress,
          account: position.bettor,
          status: pool.status,
          action: "ClaimPool",
          amount: payout.toString(),
          accountType: "",
          lamports: "",
          mint: pool.mint,
        });
      }

      if (pool.status === "Resolved" && (position.claimed || payout === 0n)) {
        pushRent({
          key: `rent:pool_position:${program}:${positionEntry.address}`,
          kind: "pool",
          program,
          market: poolAddress,
          account: positionEntry.address,
          status: pool.status,
          accountType: "pool_position",
          executable: true,
        });
      }
    }

    for (const stateEntry of stateByMarket.values()) {
      const state = stateEntry.account;
      const kind: SolanaPortfolioKind =
        state.marketKind === "Core"
          ? "core"
          : state.marketKind === "Pool"
            ? "pool"
            : "order";
      const bet = state.marketKind === "Core" ? betByAddress.get(state.market) : undefined;
      const pool = state.marketKind === "Pool" ? poolByAddress.get(state.market) : undefined;
      const order = state.marketKind === "Order" ? orderByAddress.get(state.market) : undefined;
      if (!bet && !pool && !order) continue;
      const marketUnresolved = bet
        ? bet.status === "Locked"
        : pool
          ? pool.status === "Open"
          : order
            ? order.status === "Open"
            : false;
      const resolveDeadline = bet
        ? bet.resolveDeadline
        : pool
          ? pool.resolveDeadline
          : order
            ? order.resolveDeadline
            : 0n;
      const marketMint = bet ? bet.mint : pool ? pool.mint : order ? order.mint : undefined;

      const canResolvePool =
        !pool || (nowSeconds >= pool.bettingCloseTime && pool.activeOutcomesCount >= 2);
      const canResolveOrder =
        !order ||
        (order.filledTakerStake > 0n && nowSeconds >= order.fillCloseTime);

      if (
        marketUnresolved &&
        canResolvePool &&
        canResolveOrder &&
        nowSeconds <= resolveDeadline &&
        (state.status === "Arbitrated" ||
          (state.status === "Proposed" && nowSeconds > state.challengeDeadline))
      ) {
        pushUnique(pendingActions, {
          key: `action:${kind}:${program}:${state.market}:optimisticResolve`,
          kind,
          program,
          market: state.market,
          account: null,
          status: state.status,
          action:
            kind === "core"
              ? "ResolveBet"
              : kind === "pool"
                ? "ResolvePool"
                : "ResolveOrder",
          amount: "",
          accountType: "",
          lamports: "",
          mint: marketMint,
        });
      }

      const entitlements = solanaBondEntitlements(
        state,
        marketUnresolved,
        nowSeconds,
        resolveDeadline,
      );
      if (
        walletPublicKey === state.proposer &&
        entitlements.proposer > 0n &&
        !state.proposerClaimed
      ) {
        pushUnique(pendingActions, {
          key: `action:${kind}:${program}:${state.market}:claimBondProposer`,
          kind,
          program,
          market: state.market,
          account: walletPublicKey,
          status: state.status,
          action: "ClaimOptimisticBond",
          amount: entitlements.proposer.toString(),
          accountType: "",
          lamports: "",
          mint: marketMint,
        });
        pushUnique(claimablePayouts, {
          key: `payout:${kind}:${program}:${state.market}:claimBondProposer`,
          kind,
          program,
          market: state.market,
          account: walletPublicKey,
          status: state.status,
          action: "ClaimOptimisticBond",
          amount: entitlements.proposer.toString(),
          accountType: "",
          lamports: "",
          mint: marketMint,
        });
      } else if (
        walletPublicKey === state.proposer &&
        (state.status === "Proposed" || state.status === "Challenged") &&
        entitlements.proposer === 0n &&
        !state.proposerClaimed &&
        state.bondAmount > 0n
      ) {
        pushUnique(activePositions, {
          key: `position:${kind}:${program}:${state.market}:bondProposer`,
          kind,
          program,
          market: state.market,
          account: walletPublicKey,
          status: state.status,
          action: "ProposeOptimisticOutcome",
          amount: state.bondAmount.toString(),
          accountType: "optimistic_bond",
          lamports: "",
          mint: marketMint,
        });
      }
      if (
        state.challenger !== SYSTEM_PROGRAM_ID &&
        walletPublicKey === state.challenger &&
        entitlements.challenger > 0n &&
        !state.challengerClaimed
      ) {
        pushUnique(pendingActions, {
          key: `action:${kind}:${program}:${state.market}:claimBondChallenger`,
          kind,
          program,
          market: state.market,
          account: walletPublicKey,
          status: state.status,
          action: "ClaimOptimisticBond",
          amount: entitlements.challenger.toString(),
          accountType: "",
          lamports: "",
          mint: marketMint,
        });
        pushUnique(claimablePayouts, {
          key: `payout:${kind}:${program}:${state.market}:claimBondChallenger`,
          kind,
          program,
          market: state.market,
          account: walletPublicKey,
          status: state.status,
          action: "ClaimOptimisticBond",
          amount: entitlements.challenger.toString(),
          accountType: "",
          lamports: "",
          mint: marketMint,
        });
      } else if (
        state.challenger !== SYSTEM_PROGRAM_ID &&
        walletPublicKey === state.challenger &&
        state.status === "Challenged" &&
        entitlements.challenger === 0n &&
        !state.challengerClaimed &&
        state.bondAmount > 0n
      ) {
        pushUnique(activePositions, {
          key: `position:${kind}:${program}:${state.market}:bondChallenger`,
          kind,
          program,
          market: state.market,
          account: walletPublicKey,
          status: state.status,
          action: "ChallengeOptimisticOutcome",
          amount: state.bondAmount.toString(),
          accountType: "optimistic_bond",
          lamports: "",
          mint: marketMint,
        });
      }

      const marketTerminal = bet
        ? bet.status === "Resolved" ||
          bet.status === "Cancelled" ||
          nowSeconds > bet.resolveDeadline
        : pool
          ? pool.status === "Resolved" || nowSeconds > pool.resolveDeadline
          : order
            ? order.status === "Resolved" ||
              order.status === "Cancelled" ||
              nowSeconds > order.resolveDeadline
            : false;
      const allClaimed =
        (entitlements.proposer === 0n || state.proposerClaimed) &&
        (entitlements.challenger === 0n ||
          state.challenger === SYSTEM_PROGRAM_ID ||
          state.challengerClaimed);
      // Permissionless closure: any signer may reclaim state + vault rent,
      // with destination routed to `state.proposer` when caller differs.
      if (marketTerminal && allClaimed) {
        pushRent({
          key: `rent:optimistic_state:${program}:${stateEntry.address}`,
          kind,
          program,
          market: state.market,
          account: stateEntry.address,
          status: state.status,
          accountType: "optimistic_state",
          mint: marketMint,
          executable: true,
          optimisticStateProposer: state.proposer,
        });
      }
    }

    for (const tallyEntry of voteTallies) {
      if (!tallyEntry?.address || !tallyEntry.account) continue;
      const tally = tallyEntry.account;
      if (tally.payer !== walletPublicKey) continue;
      const tallyKind: SolanaPortfolioKind =
        tally.marketKind === "Core"
          ? "core"
          : tally.marketKind === "Pool"
            ? "pool"
            : "order";
      if (tallyEntry.parentTombstoned || tallyEntry.immediatelyClosable) {
        pushRent({
          key: `rent:vote_tally:${program}:${tallyEntry.address}`,
          kind: tallyEntry.parentTombstone?.kindName ?? tallyKind,
          program,
          market: tally.market,
          account: tallyEntry.address,
          status: "Tombstoned",
          accountType: "vote_tally",
          executable: true,
        });
        continue;
      }
      if (tally.marketKind === "Core") {
        const bet = betByAddress.get(tally.market);
        const terminal = Boolean(
          bet && (bet.status === "Resolved" || bet.status === "Cancelled"),
        );
        if (!terminal) continue;
      } else if (tally.marketKind === "Pool") {
        const pool = poolByAddress.get(tally.market);
        if (!pool || pool.status !== "Resolved") continue;
      } else {
        const order = orderByAddress.get(tally.market);
        if (!order || (order.status !== "Resolved" && order.status !== "Cancelled")) {
          continue;
        }
      }
      pushRent({
        key: `rent:vote_tally:${program}:${tallyEntry.address}`,
        kind: tallyKind,
        program,
        market: tally.market,
        account: tallyEntry.address,
        status: "Resolved",
        accountType: "vote_tally",
        executable: true,
      });
    }

    for (const tallyEntry of optimisticTallies) {
      if (!tallyEntry?.address || !tallyEntry.account) continue;
      const tally = tallyEntry.account;
      if (tally.payer !== walletPublicKey) continue;
      const kind: SolanaPortfolioKind =
        tally.marketKind === "Core"
          ? "core"
          : tally.marketKind === "Pool"
            ? "pool"
            : "order";
      if (tallyEntry.parentTombstoned || tallyEntry.immediatelyClosable) {
        pushRent({
          key: `rent:optimistic_tally:${program}:${tallyEntry.address}`,
          kind: tallyEntry.parentTombstone?.kindName ?? kind,
          program,
          market: tally.market,
          account: tallyEntry.address,
          status: "Tombstoned",
          accountType: "optimistic_tally",
          executable: true,
          rulingOutcome: tally.rulingOutcome,
          refundBothBonds: tally.refundBothBonds,
        });
        continue;
      }
      const bet = tally.marketKind === "Core" ? betByAddress.get(tally.market) : undefined;
      const pool = tally.marketKind === "Pool" ? poolByAddress.get(tally.market) : undefined;
      const order = tally.marketKind === "Order" ? orderByAddress.get(tally.market) : undefined;
      const stateEntry = stateByMarket.get(tally.market);
      const state = stateEntry?.account;
      const marketTerminal = bet
        ? bet.status === "Resolved" || bet.status === "Cancelled"
        : pool
          ? pool.status === "Resolved"
          : order
            ? order.status === "Resolved" || order.status === "Cancelled"
            : false;
      const deadlinePassed = bet
        ? nowSeconds > bet.resolveDeadline
        : pool
          ? nowSeconds > pool.resolveDeadline
          : order
            ? nowSeconds > order.resolveDeadline
            : state
              ? nowSeconds > state.challengeDeadline
              : false;
      const stateArbitratedOrClosed = !state || state.status === "Arbitrated";
      if (!marketTerminal && !deadlinePassed && !stateArbitratedOrClosed) continue;
      pushRent({
        key: `rent:optimistic_tally:${program}:${tallyEntry.address}`,
        kind,
        program,
        market: tally.market,
        account: tallyEntry.address,
        status: state?.status ?? "",
        accountType: "optimistic_tally",
        executable: true,
        rulingOutcome: tally.rulingOutcome,
        refundBothBonds: tally.refundBothBonds,
      });
    }
  }

  const reclaimableRent = await Promise.all(
    rentCandidates.map(async (candidate): Promise<SolanaPortfolioItem> => {
      let lamports = 0n;
      if (typeof rpcLike.getAccountInfo === "function") {
        try {
          const info = await rpcLike.getAccountInfo(candidate.account);
          if (info) lamports = readBigInt(info.lamports);
        } catch {
          lamports = 0n;
        }
      }
      return {
        key: candidate.key,
        kind: candidate.kind,
        program: candidate.program,
        market: candidate.market,
        account: candidate.account,
        status: candidate.status,
        action: "closeAccount",
        amount: "",
        accountType: candidate.accountType,
        lamports: lamports.toString(),
        ...(candidate.mint ? { mint: candidate.mint } : {}),
        ...(candidate.executable ? { executable: true } : {}),
        ...(candidate.optimisticRequired ? { optimisticRequired: true } : {}),
        ...(candidate.rulingOutcome !== undefined
          ? { rulingOutcome: candidate.rulingOutcome }
          : {}),
        ...(candidate.refundBothBonds !== undefined
          ? { refundBothBonds: candidate.refundBothBonds }
          : {}),
        ...(candidate.optimisticStateProposer
          ? { optimisticStateProposer: candidate.optimisticStateProposer }
          : {}),
      };
    }),
  );

  return {
    activePositions,
    pendingActions,
    claimablePayouts,
    reclaimableRent,
  };
}

const LAMPORT_DECIMALS = 9;

function formatLamports(lamports: bigint): string {
  return `${formatTokenAmount(lamports, LAMPORT_DECIMALS, 6)} SOL`;
}

/** `null` without known decimals: raw base units would read as token amounts. */
function formatPortfolioAmount(
  amount: bigint,
  mint: string | undefined,
  cluster: SolanaCluster,
): string | null {
  const collateral = resolveSolanaCollateral(mint, cluster);
  return collateral
    ? `${formatTokenAmount(amount, collateral.decimals)} ${collateral.symbol}`
    : null;
}

interface PortfolioMintTotals {
  readonly byMint: ReadonlyMap<string, bigint>;
  /** Rows with an amount whose mint, and so its decimals, is not known. */
  readonly unknownCount: number;
}

/** Never adds amounts across mints: their decimals and value differ. */
function sumAmountsByMint(
  items: readonly SolanaPortfolioItem[],
  cluster: SolanaCluster,
): PortfolioMintTotals {
  const byMint = new Map<string, bigint>();
  let unknownCount = 0;
  for (const item of items) {
    const amount = readBigInt(item.amount);
    if (amount <= 0n) continue;
    if (item.mint && resolveSolanaCollateral(item.mint, cluster)) {
      byMint.set(item.mint, (byMint.get(item.mint) ?? 0n) + amount);
    } else {
      unknownCount += 1;
    }
  }
  return { byMint, unknownCount };
}

/**
 * Lamports `item` releases: a closed main market keeps the rent of its 9-byte
 * tombstone. SPL vault rent is not reported per row, so it is not included.
 */
function reclaimableLamports(item: SolanaPortfolioItem): bigint {
  const lamports = readBigInt(item.lamports);
  const isMainMarket =
    item.accountType === "bet_main" ||
    item.accountType === "pool_main" ||
    item.accountType === "order_main";
  if (!isMainMarket) return lamports;
  const retained = rentExemptLamports(CLOSED_MARKET_TOMBSTONE_LEN);
  return lamports > retained ? lamports - retained : 0n;
}

const PORTFOLIO_STATUS_TONES: Readonly<Record<string, StatusPillTone>> = {
  OPEN: "yes",
  LOCKED: "warn",
  PROPOSED: "warn",
  CHALLENGED: "no",
  CANCELLED: "no",
};

function PortfolioKpiCard({
  label,
  value,
  details = [],
  tone,
}: {
  label: string;
  value: string;
  details?: readonly string[];
  tone: "yes" | "warn" | "neutral";
}) {
  return (
    <div
      className={`flex min-w-0 flex-col justify-between gap-4 rounded-2xl border p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] ${
        tone === "yes"
          ? "border-[var(--yes-border)] bg-[var(--yes-soft)]"
          : tone === "warn"
            ? "border-[var(--warn-border)] bg-[var(--warn-soft)]"
            : "border-[var(--border)] bg-[var(--surface-elevated)]"
      }`}
    >
      <dt className="text-sm font-medium text-[var(--muted)]">{label}</dt>
      <dd className="min-w-0">
        <span
          className={`block break-words font-mono-tabular text-3xl font-semibold tracking-tight ${
            tone === "yes"
              ? "text-[var(--yes-fg)]"
              : tone === "warn"
                ? "text-[var(--warn-fg)]"
                : ""
          }`}
        >
          {value}
        </span>
        {details.map((detail) => (
          <span
            key={detail}
            className="mt-1 block break-words font-mono-tabular text-xs text-[var(--muted)]"
          >
            {detail}
          </span>
        ))}
      </dd>
    </div>
  );
}

export function SolanaPortfolioDashboard() {
  const { dict } = useI18n();
  const {
    activeCluster,
    resolvedSolanaDeployment,
    solanaWallet,
    solanaClockNow,
    rpc,
    programImmutability,
    submitInstructions,
    refreshSolanaClock,
  } = useSolana();
  const navigateQuery = useNavigateQuery();
  const runtimeEndpoints = useRuntimeEndpoints();
  const companionUrl = runtimeEndpoints.companionUrl;

  const [source, setSource] = useState<SolanaPortfolioSource>("direct-rpc");
  const [snapshot, setSnapshot] = useState<SolanaPortfolioSnapshot>(EMPTY_SNAPSHOT);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [reclaimingKey, setReclaimingKey] = useState<string | null>(null);
  const [reclaimError, setReclaimError] = useState<string | null>(null);
  const [reclaimNotice, setReclaimNotice] = useState<string | null>(null);

  const programId = resolvedSolanaDeployment?.programId ?? null;
  const legacyProgramIds = resolvedSolanaDeployment?.legacyProgramIds ?? [];
  const programIds = programId ? [programId, ...legacyProgramIds] : [...legacyProgramIds];
  const programIdsKey = programIds.join("|");
  const trustedPrograms = new Set(programIds);
  const walletPublicKey = solanaWallet?.publicKey ?? null;
  const clockReady = solanaClockNow !== null;

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      setIsLoading(true);
      setLoadError(false);
      const nowSeconds =
        solanaClockNow ?? BigInt(Math.floor(Date.now() / 1000));

      let nextSnapshot: SolanaPortfolioSnapshot | null = null;
      let nextSource: SolanaPortfolioSource = "direct-rpc";
      if (companionUrl) {
        nextSnapshot = await fetchCompanionSolanaPortfolio(
          companionUrl,
          activeCluster,
          walletPublicKey,
        );
        if (nextSnapshot) {
          nextSource = "indexer";
        }
      }
      if (cancelled) return;

      if (!nextSnapshot) {
        if (rpc && walletPublicKey && programIdsKey.length > 0) {
          nextSnapshot = await loadDirectRpcSolanaPortfolio({
            rpc,
            programIds: programIdsKey.split("|").filter(Boolean),
            walletPublicKey,
            nowSeconds,
          });
        } else {
          nextSnapshot = EMPTY_SNAPSHOT;
        }
        nextSource = "direct-rpc";
      }

      if (cancelled) return;
      setSnapshot(nextSnapshot);
      setSource(nextSource);
      setIsLoading(false);

      if (nextSource !== "indexer") return;
      // Shown first without amounts, so a slow RPC never delays the list.
      const backfilled = await backfillSolanaPortfolioMints(rpc, nextSnapshot);
      if (!cancelled && backfilled !== nextSnapshot) setSnapshot(backfilled);
    };

    void run().catch(() => {
      if (cancelled) return;
      setSnapshot(EMPTY_SNAPSHOT);
      setSource("direct-rpc");
      setIsLoading(false);
      setLoadError(true);
    });

    return () => {
      cancelled = true;
    };
  }, [
    activeCluster,
    companionUrl,
    walletPublicKey,
    programIdsKey,
    rpc,
    refreshKey,
    clockReady,
  ]);

  // SSR tests feed the hooks above through a positional queue: append only.
  const [kindFilter, setKindFilter] = useState<"all" | SolanaPortfolioKind>("all");

  const openMarket = (item: SolanaPortfolioItem) => {
    const kind = item.kind;
    const program = item.program ?? programId;
    if (!kind || !program) return;
    try {
      navigateQuery(
        buildSolanaMarketQuery({
          cluster: activeCluster,
          kind,
          program,
          market: item.market,
        }),
      );
    } catch {
      // Ignore malformed market references.
    }
  };

  const canOpenMarket = (item: SolanaPortfolioItem): boolean => {
    const kind = item.kind;
    const program = item.program ?? programId;
    if (!kind || !program) return false;
    return parseSolanaPubkey(program) !== null && parseSolanaPubkey(item.market) !== null;
  };

  /**
   * Rows may come from an untrusted Companion, so an inline write needs a program
   * of the resolved deployment. Mainnet also needs proof that the active program
   * is immutable. Anything else has to go through the detail view, which renders
   * the rogue-program and upgrade-authority gates.
   */
  const allowsInlineWrite = (item: SolanaPortfolioItem): boolean => {
    if (item.program === null || !trustedPrograms.has(item.program)) return false;
    if (activeCluster !== "mainnet-beta") return true;
    return (
      item.program === programId &&
      programImmutability?.programId === programId &&
      !requiresUpgradeableProgramAck(activeCluster, programImmutability)
    );
  };

  const handleReclaimRent = async (item: SolanaPortfolioItem) => {
    if (!allowsInlineWrite(item)) return;
    setReclaimError(null);
    setReclaimNotice(null);
    if (
      !item.executable ||
      !item.kind ||
      !item.program ||
      !item.account ||
      !item.accountType ||
      !walletPublicKey
    ) {
      return;
    }
    if (typeof submitInstructions !== "function") {
      setReclaimError(dict.solana.tx.notConnected);
      return;
    }
    const wallet = parseSolanaPubkey(walletPublicKey);
    if (wallet === null) {
      setReclaimError(dict.solana.tx.invalidPubkey);
      return;
    }
    setReclaimingKey(item.key);
    try {
      const kind = item.kind;
      const program = item.program;
      const market = item.market;
      const account = item.account;
      const accountType = normalizeCompanionAccountType(item.accountType);
      let instructions: SolanaInstruction[] = [];
      if (
        accountType === "bet_main" ||
        accountType === "pool_main" ||
        accountType === "order_main"
      ) {
        const closeKind: "core" | "pool" | "order" =
          accountType === "bet_main"
            ? "core"
            : accountType === "pool_main"
              ? "pool"
              : "order";
        let mint = item.mint;
        let optimisticRequired = item.optimisticRequired;
        if (!mint || optimisticRequired === undefined) {
          const recovered = await recoverMainMarketMintAndOptimisticFlag(
            rpc,
            closeKind,
            market,
          );
          if (recovered) {
            if (!mint) mint = recovered.mint;
            if (optimisticRequired === undefined) {
              optimisticRequired = recovered.optimisticRequired;
            }
          }
        }
        if (!mint) {
          throw new Error(dict.solana.tx.invalidAmount);
        }
        instructions = await buildMainMarketCloseInstructions({
          rpc,
          programId: program,
          kind: closeKind,
          marketPda: market,
          mint,
          signer: wallet,
          destinationLamports: wallet,
          optimisticStatePda: optimisticRequired
            ? deriveOptimisticStatePda(program, market)
            : undefined,
        });
      } else if (accountType === "pool_position") {
        instructions = [
          buildCloseClaimedPositionInstruction({
            programId: program,
            bettor: wallet,
            poolPda: market,
            positionPda: account,
            destinationLamports: wallet,
          }),
        ];
      } else if (accountType === "order_fill") {
        instructions = [
          buildCloseOrderFillInstruction({
            programId: program,
            filler: wallet,
            orderPda: market,
            orderFillPda: account,
            destinationLamports: wallet,
          }),
        ];
      } else if (accountType === "vote_tally") {
        instructions = [
          buildCloseVoteTallyInstruction({
            programId: program,
            payer: wallet,
            marketPda: market,
            tallyPda: account,
            destinationLamports: wallet,
          }),
        ];
      } else if (accountType === "optimistic_tally") {
        let rulingOutcome = item.rulingOutcome;
        let refundBothBonds = item.refundBothBonds;
        if (rulingOutcome === undefined || refundBothBonds === undefined) {
          const recovered = await recoverOptimisticTallyArgs(rpc, account);
          if (recovered) {
            if (rulingOutcome === undefined) rulingOutcome = recovered.rulingOutcome;
            if (refundBothBonds === undefined) refundBothBonds = recovered.refundBothBonds;
          }
        }
        instructions = [
          buildCloseOptimisticTallyInstruction({
            programId: program,
            payer: wallet,
            marketPda: market,
            optimisticTallyPda: account,
            optimisticStatePda: deriveOptimisticStatePda(program, market),
            destinationLamports: wallet,
            args: {
              marketKind: portfolioKindToMarketKind(kind),
              rulingOutcome: rulingOutcome ?? 0,
              refundBothBonds: refundBothBonds ?? false,
            },
          }),
        ];
      } else if (accountType === "optimistic_state") {
        let mint = item.mint;
        let proposer = item.optimisticStateProposer;
        if (!mint || !proposer) {
          if (!proposer) {
            const recoveredProposer = await recoverOptimisticStateProposer(rpc, account);
            if (recoveredProposer) proposer = recoveredProposer;
          }
          if (!mint) {
            const recoveredMarket = await recoverMainMarketMintAndOptimisticFlag(
              rpc,
              kind,
              market,
            );
            if (recoveredMarket) mint = recoveredMarket.mint;
          }
        }
        if (!mint || !proposer) {
          throw new Error(dict.solana.tx.invalidInput);
        }
        const destination = wallet === proposer ? wallet : proposer;
        const dustAta = deriveAssociatedTokenAddress(wallet, mint);
        instructions = [
          buildCreateAssociatedTokenAccountIdempotentInstruction({
            payer: wallet,
            owner: wallet,
            mint,
            ata: dustAta,
          }),
          buildCloseOptimisticStateInstruction({
            programId: program,
            caller: wallet,
            proposer,
            marketPda: market,
            optimisticStatePda: account,
            optimisticAuthPda: deriveOptimisticAuthPda(program, market),
            optimisticVaultPda: deriveOptimisticVaultPda(program, market),
            mint,
            dustRecipientTokenAccount: dustAta,
            destinationLamports: destination,
            args: { marketKind: portfolioKindToMarketKind(kind) },
          }),
        ];
      } else {
        setReclaimError(dict.common.invalidInput);
        return;
      }
      await submitInstructions(instructions, { cluster: activeCluster });
      setReclaimNotice(dict.rentReclaim.success);
      setRefreshKey((value) => value + 1);
      if (typeof refreshSolanaClock === "function") {
        void refreshSolanaClock();
      }
    } catch (error) {
      setReclaimError(
        decodeSolanaOpenBetError(error, dict, item.program ?? undefined),
      );
    } finally {
      setReclaimingKey(null);
    }
  };

  const statusLabel = (item: SolanaPortfolioItem): string => {
    const raw = item.status.trim();
    if (!raw) return "";
    if (raw === "Tombstoned") return dict.rentReclaim.tombstonedBadge;
    const upper = raw.toUpperCase();
    const capitalized = raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
    const proposalStatuses = dict.resolvers.optimisticBond.status as Record<string, string>;
    if (proposalStatuses[upper]) return proposalStatuses[upper];
    const coreStatuses = dict.solana.coreDetail.status as Record<string, string>;
    const poolStatuses = dict.solana.poolDetail.status as Record<string, string>;
    const orderStatuses = dict.order.status as Record<string, string>;
    if (item.kind === "order" && orderStatuses[upper]) return orderStatuses[upper];
    if (item.kind === "pool" && poolStatuses[capitalized]) return poolStatuses[capitalized];
    if (item.kind === "core" && coreStatuses[capitalized]) return coreStatuses[capitalized];
    if (poolStatuses[capitalized]) return poolStatuses[capitalized];
    if (coreStatuses[capitalized]) return coreStatuses[capitalized];
    return raw;
  };

  const accountTypeLabel = (rawAccountType: string): string => {
    const accountType = normalizeCompanionAccountType(rawAccountType);
    if (accountType === "bet_main") return dict.rentReclaim.closeBet;
    if (accountType === "pool_main") return dict.rentReclaim.closePool;
    if (accountType === "order_main") return dict.rentReclaim.closeOrder;
    if (accountType === "order_fill") return dict.rentReclaim.closeOrderFill;
    if (accountType === "pool_position") return dict.solana.poolDetail.closePositionAction;
    if (accountType === "vote_tally") return dict.solana.witness.closeTallyAction;
    if (accountType === "optimistic_state") {
      return dict.rentReclaim.closeOptimisticState;
    }
    if (accountType === "optimistic_tally") return dict.solana.rent.closeTallyAction;
    return accountType;
  };

  const actionLabel = (item: SolanaPortfolioItem): string => {
    const action = item.action;
    if (!action) {
      return item.accountType ? accountTypeLabel(item.accountType) : "";
    }
    if (action === "TriggerTimeoutVoidBet" || action === "triggerTimeoutVoid") {
      return item.kind === "pool"
        ? dict.solana.poolDetail.timeoutVoidAction
        : dict.solana.coreDetail.timeoutVoidAction;
    }
    if (action === "TriggerTimeoutVoidPool") return dict.solana.poolDetail.timeoutVoidAction;
    if (action === "TriggerTimeoutVoidOrder") return dict.order.timeoutVoidAction;
    if (action === "VoidUnmatchedPool" || action === "voidUnmatchedPool") {
      return dict.solana.poolDetail.voidUnmatchedAction;
    }
    if (action === "VoidUnmatchedOrder") return dict.order.voidUnmatchedAction;
    if (action === "CancelOrder") return dict.order.cancelAction;
    if (action === "WithdrawUnmatchedOrder") {
      return dict.order.withdrawUnmatchedAction;
    }
    if (action === "FillOrder" || action === "fillOrder") {
      return dict.order.fillAction;
    }
    if (action === "ResolveBet") return dict.solana.coreDetail.resolveTitle;
    if (action === "ResolvePool" || action === "resolve") {
      return item.kind === "pool"
        ? dict.solana.poolDetail.resolveTitle
        : dict.solana.coreDetail.resolveTitle;
    }
    if (action === "ResolveOrder") return dict.order.resolveTitle;
    if (action === "ClaimBet" || action === "ClaimPool" || action === "claim") {
      return item.kind === "pool"
        ? dict.solana.poolDetail.claimAction
        : dict.solana.coreDetail.claimAction;
    }
    if (action === "ClaimOrder") return dict.order.claimAction;
    if (action === "AcceptBet" || action === "acceptBet") {
      return dict.solana.coreDetail.acceptAction;
    }
    if (action === "ClaimOptimisticBond" || action === "claimBond") {
      return dict.resolvers.optimisticBond.claimBondAction;
    }
    if (action === "closeAccount") return accountTypeLabel(item.accountType);
    return action;
  };

  const describeTotals = (items: readonly SolanaPortfolioItem[]): string[] => {
    const { byMint, unknownCount } = sumAmountsByMint(items, activeCluster);
    const lines = Array.from(byMint, ([mint, amount]) =>
      formatPortfolioAmount(amount, mint, activeCluster),
    ).filter((line) => line !== null);
    if (unknownCount > 0) lines.push(`${dict.common.unknown}: ${unknownCount}`);
    return lines;
  };
  // Closing someone else's optimistic state refunds its proposer, not the caller.
  const ownRentItems = snapshot.reclaimableRent.filter(
    (item) =>
      item.optimisticStateProposer === undefined ||
      item.optimisticStateProposer === walletPublicKey,
  );
  const totalReclaimable = ownRentItems.reduce(
    (sum, item) => sum + reclaimableLamports(item),
    0n,
  );

  const renderItem = (
    item: SolanaPortfolioItem,
    index: number,
    allowReclaim: boolean,
  ) => {
    const status = statusLabel(item);
    const action = actionLabel(item);
    const kindLabel =
      item.kind === "core"
        ? dict.solana.program.kindCore
        : item.kind === "pool"
          ? dict.solana.program.kindPool
          : item.kind === "order"
            ? dict.nav.orderDesk
            : "";
    const openable = canOpenMarket(item);
    const canReclaim =
      allowReclaim &&
      item.executable === true &&
      item.accountType !== "" &&
      walletPublicKey !== null &&
      allowsInlineWrite(item);
    const amount = readBigInt(item.amount);
    const lamports = reclaimableLamports(item);
    const headline =
      lamports > 0n
        ? formatLamports(lamports)
        : amount > 0n
          ? formatPortfolioAmount(amount, item.mint, activeCluster)
          : null;
    const content = (
      <>
        <span className="flex w-full flex-wrap items-center gap-2">
          {kindLabel ? (
            <span className="text-xs font-semibold text-[var(--muted)]">{kindLabel}</span>
          ) : null}
          {status ? (
            <StatusPill tone={PORTFOLIO_STATUS_TONES[item.status.trim().toUpperCase()]}>
              {status}
            </StatusPill>
          ) : null}
          {openable ? (
            <ArrowRight
              aria-hidden
              className="ml-auto h-4 w-4 shrink-0 text-[var(--muted)] transition-transform group-hover:translate-x-0.5"
            />
          ) : null}
        </span>
        <span className="block w-full min-w-0">
          {headline ? (
            <span
              title={lamports > 0n ? `${item.lamports} lamports` : item.amount}
              className={`block break-all font-mono-tabular text-xl font-semibold tracking-tight ${
                allowReclaim ? "text-[var(--yes-fg)]" : ""
              }`}
            >
              {headline}
            </span>
          ) : null}
          {action ? <span className="mt-1 block text-sm font-medium">{action}</span> : null}
        </span>
        <span className="flex w-full flex-wrap gap-x-4 gap-y-1 font-mono-tabular text-xs text-[var(--muted)]">
          <span title={item.market}>{shortenAddress(item.market)}</span>
          {item.account && item.account !== item.market ? (
            <span title={item.account}>{shortenAddress(item.account)}</span>
          ) : null}
          {item.program ? (
            <span title={item.program}>{shortenAddress(item.program)}</span>
          ) : null}
        </span>
      </>
    );
    const bodyClass = "flex w-full flex-1 flex-col items-start gap-3 p-4 text-left";
    return (
      <li
        key={`${item.key}:${index}`}
        className={`group flex min-w-0 flex-col rounded-xl border border-[var(--border)] bg-[var(--surface)] transition ${
          openable
            ? "focus-within:border-[var(--border-strong)] hover:border-[var(--border-strong)] hover:shadow-[0_8px_24px_rgba(0,0,0,0.08)]"
            : ""
        }`}
      >
        {openable ? (
          <button
            type="button"
            onClick={() => openMarket(item)}
            className={`${bodyClass} rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-strong)]`}
          >
            {content}
          </button>
        ) : (
          <div className={bodyClass}>{content}</div>
        )}
        {canReclaim ? (
          <div className="border-t border-[var(--border)] p-3">
            <button
              type="button"
              onClick={() => void handleReclaimRent(item)}
              disabled={reclaimingKey !== null}
              className={`${SECONDARY_BUTTON_CLASS} w-full`}
            >
              {reclaimingKey === item.key ? <Spinner /> : null}
              {dict.rentReclaim.action}
            </button>
          </div>
        ) : null}
      </li>
    );
  };

  // KPI cards stay account-wide; the kind filter only narrows the lists.
  const renderSection = (
    title: string,
    sectionItems: readonly SolanaPortfolioItem[],
    allowReclaim = false,
  ) => {
    const items = sectionItems.filter(
      (item) => kindFilter === "all" || item.kind === kindFilter,
    );
    return (
      <Card title={title} badge={<StatusPill>{items.length.toString()}</StatusPill>}>
        {items.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--border)] px-4 py-8 text-center text-sm text-[var(--muted)]">
            {dict.portfolio.emptySection}
          </p>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2">
            {items.map((item, index) => renderItem(item, index, allowReclaim))}
          </ul>
        )}
      </Card>
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="max-w-2xl">
          <h1 className="text-3xl font-semibold tracking-tight">{dict.portfolio.title}</h1>
          <p className="mt-2 text-sm leading-relaxed text-[var(--muted)]">
            {dict.portfolio.subtitle}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone={source === "indexer" ? "yes" : "neutral"}>
            {source === "indexer"
              ? dict.portfolio.sourceIndexer
              : dict.portfolio.sourceDirectRpc}
          </StatusPill>
          <button
            type="button"
            onClick={() => setRefreshKey((value) => value + 1)}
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

      {!walletPublicKey ? (
        <InlineAlert tone="plain">{dict.solana.wallet.connect}</InlineAlert>
      ) : null}
      {loadError ? <InlineAlert tone="strong">{dict.common.rpcError}</InlineAlert> : null}
      {reclaimError ? <InlineAlert tone="strong">{reclaimError}</InlineAlert> : null}
      {reclaimNotice ? <InlineAlert tone="success">{reclaimNotice}</InlineAlert> : null}

      <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <PortfolioKpiCard
          label={dict.uiV2.kpiActiveCount}
          value={snapshot.activePositions.length.toString()}
          details={describeTotals(snapshot.activePositions)}
          tone="neutral"
        />
        <PortfolioKpiCard
          label={dict.uiV2.kpiPendingCount}
          value={snapshot.pendingActions.length.toString()}
          tone={snapshot.pendingActions.length > 0 ? "warn" : "neutral"}
        />
        <PortfolioKpiCard
          label={dict.uiV2.kpiClaimableCount}
          value={snapshot.claimablePayouts.length.toString()}
          details={describeTotals(snapshot.claimablePayouts)}
          tone={snapshot.claimablePayouts.length > 0 ? "yes" : "neutral"}
        />
        <PortfolioKpiCard
          label={dict.uiV2.kpiRentReclaimable}
          value={formatLamports(totalReclaimable)}
          tone={totalReclaimable > 0n ? "yes" : "neutral"}
        />
      </dl>

      {isLoading ? (
        <div
          role="status"
          className="flex items-center gap-2 text-sm text-[var(--muted)]"
        >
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
        {renderSection(dict.portfolio.activePositions, snapshot.activePositions)}
        {renderSection(dict.portfolio.pendingActions, snapshot.pendingActions)}
        {renderSection(dict.portfolio.claimablePayouts, snapshot.claimablePayouts)}
        {renderSection(dict.portfolio.reclaimableRent, snapshot.reclaimableRent, true)}
      </div>
    </div>
  );
}
