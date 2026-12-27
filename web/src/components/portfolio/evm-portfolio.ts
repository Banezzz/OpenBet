"use client";

import { useEffect, useState } from "react";
import type { Address, PublicClient } from "viem";
import { useAccount, usePublicClient } from "wagmi";

import { OpenBetCoreABI } from "../../abi/OpenBetCore";
import { OpenBetOrderABI } from "../../abi/OpenBetOrder";
import { OpenBetPoolABI } from "../../abi/OpenBetPool";
import { OptimisticBondResolverABI } from "../../abi/OptimisticBondResolver";
import { decodeOptimisticConfig } from "../../lib/codecs";
import { computeOrderFillerPayout, computeOrderMakerPayout } from "../../lib/math";
import { useChainTimestamp, useDeploymentOverride } from "../Providers";
import { parseAddressField } from "../guards";
import {
  readTrackedLocalEvmMarkets,
  useRuntimeEndpoints,
  type TrackedEvmMarketRef,
} from "../runtime-settings";
import { useCompanionLiveSync } from "../shared/companion-live-sync";
import type { CompanionSseStatus } from "../../lib/companion-sse";

/*
 * EVM portfolio snapshot: Companion indexer first, direct RPC scan as fallback.
 * Shared by the portfolio dashboard and the header action center.
 */

export type EvmPortfolioSource = "indexer" | "direct-rpc";
export type EvmPortfolioKind = "core" | "pool" | "order";

export interface EvmPortfolioItem {
  readonly key: string;
  readonly kind: EvmPortfolioKind;
  readonly contract: Address;
  readonly marketId: string;
  readonly status: string;
  readonly action: string;
  readonly amount: string;
  readonly reason: string;
}

export interface EvmPortfolioSnapshot {
  readonly activePositions: readonly EvmPortfolioItem[];
  readonly pendingActions: readonly EvmPortfolioItem[];
  readonly claimablePayouts: readonly EvmPortfolioItem[];
  readonly reclaimableRent: readonly EvmPortfolioItem[];
  /** Collateral by `marketTokenKey`; item amounts are raw units of this token. */
  readonly marketTokens: ReadonlyMap<string, Address>;
}

export const EMPTY_EVM_PORTFOLIO_SNAPSHOT: EvmPortfolioSnapshot = {
  activePositions: [],
  pendingActions: [],
  claimablePayouts: [],
  reclaimableRent: [],
  marketTokens: new Map(),
};

const COMPANION_TIMEOUT_MS = 5000;
const SCAN_WINDOW_SIZE = 25n;
const ZERO_ADDRESS_LOWER = "0x0000000000000000000000000000000000000000";
const CORE_STATUS_NAMES = ["NONE", "OPEN", "LOCKED", "CANCELLED", "RESOLVED"] as const;
const POOL_STATUS_NAMES = ["NONE", "OPEN", "RESOLVED"] as const;
const ORDER_STATUS_NAMES = ["NONE", "OPEN", "CANCELLED", "RESOLVED"] as const;
const PROPOSAL_STATUS_NAMES = ["NONE", "PROPOSED", "CHALLENGED", "ARBITRATED"] as const;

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

export function marketTokenKey(item: Pick<EvmPortfolioItem, "kind" | "contract" | "marketId">): string {
  return `${item.kind}:${item.contract.toLowerCase()}:${item.marketId}`;
}

/** Collateral amount in base units, or `null` when the item carries none. */
export function collateralAmount(item: EvmPortfolioItem): bigint | null {
  // Direct RPC reports the winning outcome index, not a stake, for resolutions.
  if (item.action === "resolve" || !/^\d+$/.test(item.amount)) return null;
  return BigInt(item.amount);
}

function normalizeCompanionItem(
  raw: unknown,
  chainId: number,
  mode: "position" | "action" | "payout",
  index: number,
): EvmPortfolioItem | null {
  if (!isRecord(raw)) return null;
  const rawChainId = raw.chainId;
  if (rawChainId !== undefined && rawChainId !== null && Number(rawChainId) !== chainId) {
    return null;
  }
  const kind = raw.kind === "core" || raw.kind === "pool" || raw.kind === "order" ? raw.kind : null;
  if (!kind) return null;
  const contract = typeof raw.contract === "string" ? parseAddressField(raw.contract) : null;
  if (!contract) return null;
  const marketId = readString(raw.marketId ?? raw.market_id ?? raw.id);
  if (!/^\d+$/.test(marketId)) return null;
  const status = readString(raw.statusName ?? raw.proposalStatusName ?? raw.status);
  const action =
    mode === "action"
      ? readString(raw.action)
      : mode === "payout"
        ? readString(raw.action) || "claim"
        : "";
  const amount =
    mode === "payout"
      ? readString(raw.amount)
      : mode === "position"
        ? readString(raw.totalStake ?? raw.amount)
        : readString(raw.amount);
  const reason = readString(raw.reason);
  return {
    key: `${mode}:${kind}:${contract.toLowerCase()}:${marketId}:${action}:${reason}:${index}`,
    kind,
    contract,
    marketId,
    status,
    action,
    amount,
    reason,
  };
}

function parseCompanionSnapshot(
  payload: Record<string, unknown>,
  chainId: number,
): EvmPortfolioSnapshot {
  const map = (mode: "position" | "action" | "payout", value: unknown) =>
    toArray(value)
      .map((entry, index) => normalizeCompanionItem(entry, chainId, mode, index))
      .filter((entry): entry is EvmPortfolioItem => entry !== null);
  return {
    activePositions: map("position", payload.activePositions),
    pendingActions: map("action", payload.pendingActions),
    claimablePayouts: map("payout", payload.claimablePayouts),
    reclaimableRent: [],
    marketTokens: new Map(),
  };
}

export async function fetchCompanionPortfolio(
  companionUrl: string,
  chainId: number,
  account: Address | null,
): Promise<EvmPortfolioSnapshot | null> {
  if (typeof fetch !== "function") return null;
  const params = new URLSearchParams({
    family: "evm",
    chainId: chainId.toString(),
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
    return parseCompanionSnapshot(payload, chainId);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The Companion portfolio omits collateral addresses, so read them from each
 * referenced market. Unreadable markets are left out and show no amount.
 */
export async function loadMarketTokens(
  publicClient: PublicClient,
  snapshot: EvmPortfolioSnapshot,
): Promise<ReadonlyMap<string, Address>> {
  const markets = new Map<string, EvmPortfolioItem>();
  for (const item of [
    ...snapshot.activePositions,
    ...snapshot.pendingActions,
    ...snapshot.claimablePayouts,
  ]) {
    if (collateralAmount(item) !== null) markets.set(marketTokenKey(item), item);
  }
  const tokens = new Map<string, Address>();
  await Promise.all(
    Array.from(markets, async ([key, item]) => {
      const args = [BigInt(item.marketId)] as const;
      const address = item.contract;
      try {
        const market =
          item.kind === "core"
            ? await publicClient.readContract({
                address,
                abi: OpenBetCoreABI,
                functionName: "getBet",
                args,
              })
            : item.kind === "pool"
              ? await publicClient.readContract({
                  address,
                  abi: OpenBetPoolABI,
                  functionName: "getPool",
                  args,
                })
              : await publicClient.readContract({
                  address,
                  abi: OpenBetOrderABI,
                  functionName: "getOrder",
                  args,
                });
        const token = parseAddressField(String(market.token));
        if (token) tokens.set(key, token);
      } catch {
        // Amounts without a known token stay hidden.
      }
    }),
  );
  return tokens;
}

function latestIds(nextId: bigint): bigint[] {
  const ids: bigint[] = [];
  if (nextId <= 1n) return ids;
  const available = nextId - 1n;
  const count = available > SCAN_WINDOW_SIZE ? Number(SCAN_WINDOW_SIZE) : Number(available);
  for (let index = 0; index < count; index += 1) {
    const id = available - BigInt(index);
    if (id <= 0n) break;
    ids.push(id);
  }
  return ids;
}

function mergeIds(base: bigint[], extra: bigint[]): bigint[] {
  const seen = new Set<string>();
  const merged: bigint[] = [];
  for (const id of [...base, ...extra]) {
    const key = id.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(id);
  }
  return merged;
}

function trackedIdsForKind(
  tracked: readonly TrackedEvmMarketRef[],
  chainId: number,
  kind: EvmPortfolioKind,
  contract: Address,
): bigint[] {
  const ids: bigint[] = [];
  for (const entry of tracked) {
    if (entry.chainId !== chainId || entry.kind !== kind) continue;
    if (entry.contract.toLowerCase() !== contract.toLowerCase()) continue;
    try {
      const id = BigInt(entry.id);
      if (id > 0n) ids.push(id);
    } catch {
      // Ignore malformed tracked IDs.
    }
  }
  return ids;
}

interface CoreBetRecord {
  readonly maker: string;
  readonly taker: string;
  readonly token: string;
  readonly resolver: string;
  readonly resolverData: `0x${string}`;
  readonly makerStake: bigint;
  readonly takerStake: bigint;
  readonly status: number;
  readonly finalOutcome: number;
  readonly acceptDeadline: bigint;
  readonly resolveDeadline: bigint;
}

interface PoolRecord {
  readonly creator: string;
  readonly token: string;
  readonly resolver: string;
  readonly resolverData: `0x${string}`;
  readonly bettingCloseTime: bigint;
  readonly resolveDeadline: bigint;
  readonly numOutcomes: number;
  readonly activeOutcomesCount: number;
  readonly finalOutcome: number;
  readonly status: number;
  readonly totalPool: bigint;
}

interface OrderRecord {
  readonly maker: string;
  readonly token: string;
  readonly resolver: string;
  readonly resolverData: `0x${string}`;
  readonly totalMakerStake: bigint;
  readonly totalTakerStake: bigint;
  readonly filledTakerStake: bigint;
  readonly matchedMakerStake: bigint;
  readonly minFillAmount: bigint;
  readonly maxFillPerUser: bigint;
  readonly fillCloseTime: bigint;
  readonly expiry: bigint;
  readonly resolveDeadline: bigint;
  readonly status: number;
  readonly finalOutcome: number;
  readonly unmatchedWithdrawn: boolean;
}

interface ProposalRecord {
  readonly status: number;
  readonly proposedOutcome: number;
  readonly finalOutcome: number;
  readonly refundBothBonds: boolean;
  readonly proposerClaimed: boolean;
  readonly challengerClaimed: boolean;
  readonly proposer: string;
  readonly challenger: string;
  readonly bondAmount: bigint;
  readonly challengeDeadline: bigint;
}

async function readProposalRecord(
  publicClient: PublicClient,
  resolver: Address,
  marketContract: Address,
  marketId: bigint,
): Promise<ProposalRecord | null> {
  try {
    const proposal = await publicClient.readContract({
      address: resolver,
      abi: OptimisticBondResolverABI,
      functionName: "getProposal",
      args: [marketContract, marketId],
    });
    return {
      status: Number(proposal.status),
      proposedOutcome: Number(proposal.proposedOutcome),
      finalOutcome: Number(proposal.finalOutcome),
      refundBothBonds: Boolean(proposal.refundBothBonds),
      proposerClaimed: Boolean(proposal.proposerClaimed),
      challengerClaimed: Boolean(proposal.challengerClaimed),
      proposer: String(proposal.proposer),
      challenger: String(proposal.challenger),
      bondAmount: readBigInt(proposal.bondAmount),
      challengeDeadline: readBigInt(proposal.challengeDeadline),
    };
  } catch {
    return null;
  }
}

function isOptimisticMarketResolver(
  resolver: string,
  resolverData: `0x${string}`,
  configuredOptimistic: Address | null,
): boolean {
  if (configuredOptimistic && resolver.toLowerCase() === configuredOptimistic.toLowerCase()) {
    return true;
  }
  try {
    const decoded = decodeOptimisticConfig(resolverData);
    return decoded.arbiters.length > 0 && decoded.bondAmount > 0n;
  } catch {
    return false;
  }
}

function collectOptimisticDuties(params: {
  proposal: ProposalRecord | null;
  kind: EvmPortfolioKind;
  contract: Address;
  marketId: bigint;
  marketUnresolved: boolean;
  canResolveMarket: boolean;
  resolveDeadline: bigint;
  accountLower: string | null;
  nowSeconds: bigint;
  activePositions: EvmPortfolioItem[];
  pendingActions: EvmPortfolioItem[];
  claimablePayouts: EvmPortfolioItem[];
}): void {
  const {
    proposal,
    kind,
    contract,
    marketId,
    marketUnresolved,
    canResolveMarket,
    resolveDeadline,
    accountLower,
    nowSeconds,
    activePositions,
    pendingActions,
    claimablePayouts,
  } = params;
  if (!proposal || proposal.status === 0) return;

  if (marketUnresolved && canResolveMarket && nowSeconds <= resolveDeadline) {
    if (proposal.status === 3) {
      pendingActions.push({
        key: `action:${kind}:${marketId}:optimistic-resolve:arbitrated`,
        kind,
        contract,
        marketId: marketId.toString(),
        status: PROPOSAL_STATUS_NAMES[proposal.status],
        action: "resolve",
        amount: proposal.finalOutcome.toString(),
        reason: "arbitrated",
      });
    } else if (proposal.status === 1 && nowSeconds > proposal.challengeDeadline) {
      pendingActions.push({
        key: `action:${kind}:${marketId}:optimistic-resolve:proposed`,
        kind,
        contract,
        marketId: marketId.toString(),
        status: PROPOSAL_STATUS_NAMES[proposal.status],
        action: "resolve",
        amount: proposal.proposedOutcome.toString(),
        reason: "challenge_window_elapsed",
      });
    }
  }

  if (!accountLower) return;
  const isProposer = proposal.proposer.toLowerCase() === accountLower;
  const challenger = proposal.challenger.toLowerCase();
  const isChallenger = challenger !== ZERO_ADDRESS_LOWER && challenger === accountLower;
  if (!isProposer && !isChallenger) return;

  let claimable = 0n;
  if (proposal.status === 1) {
    const finalizable = nowSeconds > proposal.challengeDeadline || !marketUnresolved;
    if (isProposer && !proposal.proposerClaimed && finalizable) {
      claimable = proposal.bondAmount;
    }
  } else if (proposal.status === 2) {
    const refundable = nowSeconds > resolveDeadline || !marketUnresolved;
    if (refundable) {
      if (isProposer && !proposal.proposerClaimed) {
        claimable = proposal.bondAmount;
      } else if (isChallenger && !proposal.challengerClaimed) {
        claimable = proposal.bondAmount;
      }
    }
  } else if (proposal.status === 3) {
    if (proposal.refundBothBonds) {
      if (isProposer && !proposal.proposerClaimed) {
        claimable = proposal.bondAmount;
      } else if (isChallenger && !proposal.challengerClaimed) {
        claimable = proposal.bondAmount;
      }
    } else if (proposal.finalOutcome === proposal.proposedOutcome) {
      if (isProposer && !proposal.proposerClaimed) {
        claimable = proposal.bondAmount * 2n;
      }
    } else if (isChallenger && !proposal.challengerClaimed) {
      claimable = proposal.bondAmount * 2n;
    }
  }

  if (claimable > 0n) {
    pendingActions.push({
      key: `action:${kind}:${marketId}:claimBond`,
      kind,
      contract,
      marketId: marketId.toString(),
      status: PROPOSAL_STATUS_NAMES[proposal.status],
      action: "claimBond",
      amount: claimable.toString(),
      reason: "optimistic_bond",
    });
    claimablePayouts.push({
      key: `payout:${kind}:${marketId}:claimBond`,
      kind,
      contract,
      marketId: marketId.toString(),
      status: PROPOSAL_STATUS_NAMES[proposal.status],
      action: "claimBond",
      amount: claimable.toString(),
      reason: "optimistic_bond",
    });
  } else if (proposal.bondAmount > 0n) {
    if (
      isProposer &&
      (proposal.status === 1 || proposal.status === 2) &&
      !proposal.proposerClaimed
    ) {
      activePositions.push({
        key: `position:${kind}:${marketId}:bondProposer`,
        kind,
        contract,
        marketId: marketId.toString(),
        status: PROPOSAL_STATUS_NAMES[proposal.status],
        action: "proposeOutcome",
        amount: proposal.bondAmount.toString(),
        reason: "optimistic_bond",
      });
    }
    if (isChallenger && proposal.status === 2 && !proposal.challengerClaimed) {
      activePositions.push({
        key: `position:${kind}:${marketId}:bondChallenger`,
        kind,
        contract,
        marketId: marketId.toString(),
        status: PROPOSAL_STATUS_NAMES[proposal.status],
        action: "challengeOutcome",
        amount: proposal.bondAmount.toString(),
        reason: "optimistic_bond",
      });
    }
  }
}

async function readPoolPayout(params: {
  publicClient: PublicClient;
  poolAddress: Address;
  poolId: bigint;
  pool: PoolRecord;
  account: Address;
  userTotalStake: bigint;
}): Promise<bigint> {
  const { publicClient, poolAddress, poolId, pool, account, userTotalStake } = params;
  if (pool.finalOutcome === 0) return userTotalStake;
  if (pool.finalOutcome > pool.numOutcomes) return 0n;
  try {
    const [winStake, winPool] = await Promise.all([
      publicClient.readContract({
        address: poolAddress,
        abi: OpenBetPoolABI,
        functionName: "userOutcomeStake",
        args: [poolId, pool.finalOutcome, account],
      }),
      publicClient.readContract({
        address: poolAddress,
        abi: OpenBetPoolABI,
        functionName: "outcomePool",
        args: [poolId, pool.finalOutcome],
      }),
    ]);
    const winStakeValue = readBigInt(winStake);
    const winPoolValue = readBigInt(winPool);
    if (winStakeValue <= 0n || winPoolValue <= 0n) return 0n;
    return (winStakeValue * pool.totalPool) / winPoolValue;
  } catch {
    return 0n;
  }
}

interface EvmPortfolioContracts {
  readonly core: Address;
  readonly pool: Address;
  readonly order?: Address;
  readonly optimisticBondResolver?: Address;
}

export async function loadDirectRpcPortfolio(params: {
  publicClient: PublicClient;
  chainId: number;
  contracts: EvmPortfolioContracts;
  account: Address | null;
  nowSeconds: bigint;
  tracked: readonly TrackedEvmMarketRef[];
  optimisticResolver: Address | null;
}): Promise<EvmPortfolioSnapshot> {
  const {
    publicClient,
    chainId,
    contracts,
    account,
    nowSeconds,
    tracked,
    optimisticResolver,
  } = params;
  const activePositions: EvmPortfolioItem[] = [];
  const pendingActions: EvmPortfolioItem[] = [];
  const claimablePayouts: EvmPortfolioItem[] = [];
  const accountLower = account ? account.toLowerCase() : null;
  const marketTokens = new Map<string, Address>();
  const rememberToken = (kind: EvmPortfolioKind, contract: Address, id: bigint, rawToken: string) => {
    const token = parseAddressField(rawToken);
    if (token) marketTokens.set(marketTokenKey({ kind, contract, marketId: id.toString() }), token);
  };

  let nextBetId = 0n;
  let nextPoolId = 0n;
  try {
    nextBetId = readBigInt(
      await publicClient.readContract({
        address: contracts.core,
        abi: OpenBetCoreABI,
        functionName: "nextBetId",
      }),
    );
  } catch {
    nextBetId = 0n;
  }
  try {
    nextPoolId = readBigInt(
      await publicClient.readContract({
        address: contracts.pool,
        abi: OpenBetPoolABI,
        functionName: "nextPoolId",
      }),
    );
  } catch {
    nextPoolId = 0n;
  }
  let nextOrderId = 0n;
  if (contracts.order) {
    try {
      nextOrderId = readBigInt(
        await publicClient.readContract({
          address: contracts.order,
          abi: OpenBetOrderABI,
          functionName: "nextOrderId",
        }),
      );
    } catch {
      nextOrderId = 0n;
    }
  }

  const coreIds = mergeIds(
    latestIds(nextBetId),
    trackedIdsForKind(tracked, chainId, "core", contracts.core),
  );
  const poolIds = mergeIds(
    latestIds(nextPoolId),
    trackedIdsForKind(tracked, chainId, "pool", contracts.pool),
  );
  const orderIds = contracts.order
    ? mergeIds(
        latestIds(nextOrderId),
        trackedIdsForKind(tracked, chainId, "order", contracts.order),
      )
    : [];

  const loadCoreBets = await Promise.all(
    coreIds.map(async (id) => {
      try {
        const raw = await publicClient.readContract({
          address: contracts.core,
          abi: OpenBetCoreABI,
          functionName: "getBet",
          args: [id],
        });
        const bet: CoreBetRecord = {
          maker: String(raw.maker),
          taker: String(raw.taker),
          token: String(raw.token),
          resolver: String(raw.resolver),
          resolverData: (typeof raw.resolverData === "string" && raw.resolverData.startsWith("0x")
            ? raw.resolverData
            : "0x") as `0x${string}`,
          makerStake: readBigInt(raw.makerStake),
          takerStake: readBigInt(raw.takerStake),
          status: Number(raw.status),
          finalOutcome: Number(raw.finalOutcome),
          acceptDeadline: readBigInt(raw.acceptDeadline),
          resolveDeadline: readBigInt(raw.resolveDeadline),
        };
        return { id, bet };
      } catch {
        return null;
      }
    }),
  );

  const loadPools = await Promise.all(
    poolIds.map(async (id) => {
      try {
        const raw = await publicClient.readContract({
          address: contracts.pool,
          abi: OpenBetPoolABI,
          functionName: "getPool",
          args: [id],
        });
        const pool: PoolRecord = {
          creator: String(raw.creator),
          token: String(raw.token),
          resolver: String(raw.resolver),
          resolverData: (typeof raw.resolverData === "string" && raw.resolverData.startsWith("0x")
            ? raw.resolverData
            : "0x") as `0x${string}`,
          bettingCloseTime: readBigInt(raw.bettingCloseTime),
          resolveDeadline: readBigInt(raw.resolveDeadline),
          numOutcomes: Number(raw.numOutcomes),
          activeOutcomesCount: Number(raw.activeOutcomesCount),
          finalOutcome: Number(raw.finalOutcome),
          status: Number(raw.status),
          totalPool: readBigInt(raw.totalPool),
        };
        return { id, pool };
      } catch {
        return null;
      }
    }),
  );

  const orderContract = contracts.order;
  const loadOrders = orderContract
    ? await Promise.all(
        orderIds.map(async (id) => {
          try {
            const raw = await publicClient.readContract({
              address: orderContract,
              abi: OpenBetOrderABI,
              functionName: "getOrder",
              args: [id],
            });
            const order: OrderRecord = {
              maker: String(raw.maker),
              token: String(raw.token),
              resolver: String(raw.resolver),
              resolverData: (typeof raw.resolverData === "string" && raw.resolverData.startsWith("0x")
                ? raw.resolverData
                : "0x") as `0x${string}`,
              totalMakerStake: readBigInt(raw.totalMakerStake),
              totalTakerStake: readBigInt(raw.totalTakerStake),
              filledTakerStake: readBigInt(raw.filledTakerStake),
              matchedMakerStake: readBigInt(raw.matchedMakerStake),
              minFillAmount: readBigInt(raw.minFillAmount),
              maxFillPerUser: readBigInt(raw.maxFillPerUser),
              fillCloseTime: readBigInt(raw.fillCloseTime),
              expiry: readBigInt(raw.expiry),
              resolveDeadline: readBigInt(raw.resolveDeadline),
              status: Number(raw.status),
              finalOutcome: Number(raw.finalOutcome),
              unmatchedWithdrawn: Boolean(raw.unmatchedWithdrawn),
            };
            return { id, order };
          } catch {
            return null;
          }
        }),
      )
    : [];

  for (const entry of loadCoreBets) {
    if (!entry) continue;
    const { id, bet } = entry;
    if (bet.status === 0) continue;
    rememberToken("core", contracts.core, id, bet.token);
    const statusName = CORE_STATUS_NAMES[bet.status] ?? "UNKNOWN";
    const makerLower = bet.maker.toLowerCase();
    const takerLower = bet.taker.toLowerCase();
    const isMaker = accountLower !== null && accountLower === makerLower;
    const isTaker =
      accountLower !== null &&
      takerLower !== ZERO_ADDRESS_LOWER &&
      accountLower === takerLower;
    const isOpen = bet.status === 1;
    const isLocked = bet.status === 2;
    const isResolved = bet.status === 4;
    const marketUnresolved = isLocked;

    if (account && ((isOpen && isMaker) || (isLocked && (isMaker || isTaker)))) {
      const stake = isMaker ? bet.makerStake : bet.takerStake;
      activePositions.push({
        key: `position:core:${id.toString()}`,
        kind: "core",
        contract: contracts.core,
        marketId: id.toString(),
        status: statusName,
        action: "",
        amount: stake.toString(),
        reason: "",
      });
    }

    if (account && isOpen && isTaker && nowSeconds <= bet.acceptDeadline) {
      pendingActions.push({
        key: `action:core:${id.toString()}:acceptBet`,
        kind: "core",
        contract: contracts.core,
        marketId: id.toString(),
        status: statusName,
        action: "acceptBet",
        amount: bet.takerStake.toString(),
        reason: "designated_taker",
      });
    }

    if (isLocked && nowSeconds > bet.resolveDeadline) {
      pendingActions.push({
        key: `action:core:${id.toString()}:timeoutVoid`,
        kind: "core",
        contract: contracts.core,
        marketId: id.toString(),
        status: statusName,
        action: "triggerTimeoutVoid",
        amount: "",
        reason: "resolve_deadline_passed",
      });
    }

    if (account && isResolved) {
      try {
        const alreadyClaimed = await publicClient.readContract({
          address: contracts.core,
          abi: OpenBetCoreABI,
          functionName: "claimed",
          args: [id, account],
        });
        if (!alreadyClaimed) {
          const totalPot = bet.makerStake + bet.takerStake;
          let payout = 0n;
          if (bet.finalOutcome === 0) {
            payout = isMaker ? bet.makerStake : isTaker ? bet.takerStake : 0n;
          } else if (bet.finalOutcome === 1) {
            payout = isMaker ? totalPot : 0n;
          } else if (bet.finalOutcome === 2) {
            payout = isTaker ? totalPot : 0n;
          }
          if (payout > 0n) {
            claimablePayouts.push({
              key: `payout:core:${id.toString()}`,
              kind: "core",
              contract: contracts.core,
              marketId: id.toString(),
              status: statusName,
              action: "claim",
              amount: payout.toString(),
              reason: "",
            });
          }
        }
      } catch {
        // Skip unreadable claim state for this market.
      }
    }

    const coreResolverAddr = parseAddressField(bet.resolver);
    if (
      coreResolverAddr &&
      isOptimisticMarketResolver(bet.resolver, bet.resolverData, optimisticResolver)
    ) {
      const proposal = await readProposalRecord(publicClient, coreResolverAddr, contracts.core, id);
      collectOptimisticDuties({
        proposal,
        kind: "core",
        contract: contracts.core,
        marketId: id,
        marketUnresolved,
        canResolveMarket: true,
        resolveDeadline: bet.resolveDeadline,
        accountLower,
        nowSeconds,
        activePositions,
        pendingActions,
        claimablePayouts,
      });
    }
  }

  for (const entry of loadPools) {
    if (!entry) continue;
    const { id, pool } = entry;
    if (pool.status === 0) continue;
    rememberToken("pool", contracts.pool, id, pool.token);
    const statusName = POOL_STATUS_NAMES[pool.status] ?? "UNKNOWN";
    const isOpen = pool.status === 1;
    const isResolved = pool.status === 2;
    const marketUnresolved = isOpen;

    let userTotalStake = 0n;
    if (account) {
      try {
        userTotalStake = readBigInt(
          await publicClient.readContract({
            address: contracts.pool,
            abi: OpenBetPoolABI,
            functionName: "userTotalStake",
            args: [id, account],
          }),
        );
      } catch {
        userTotalStake = 0n;
      }
    }

    if (account && isOpen && userTotalStake > 0n) {
      activePositions.push({
        key: `position:pool:${id.toString()}`,
        kind: "pool",
        contract: contracts.pool,
        marketId: id.toString(),
        status: statusName,
        action: "",
        amount: userTotalStake.toString(),
        reason: "",
      });
    }

    if (isOpen) {
      if (nowSeconds >= pool.bettingCloseTime && pool.activeOutcomesCount < 2) {
        pendingActions.push({
          key: `action:pool:${id.toString()}:voidUnmatched`,
          kind: "pool",
          contract: contracts.pool,
          marketId: id.toString(),
          status: statusName,
          action: "voidUnmatchedPool",
          amount: "",
          reason: "unmatched_pool",
        });
      }
      if (nowSeconds > pool.resolveDeadline) {
        pendingActions.push({
          key: `action:pool:${id.toString()}:timeoutVoid`,
          kind: "pool",
          contract: contracts.pool,
          marketId: id.toString(),
          status: statusName,
          action: "triggerTimeoutVoid",
          amount: "",
          reason: "resolve_deadline_passed",
        });
      }
    }

    if (account && isResolved && userTotalStake > 0n) {
      try {
        const alreadyClaimed = await publicClient.readContract({
          address: contracts.pool,
          abi: OpenBetPoolABI,
          functionName: "claimed",
          args: [id, account],
        });
        if (!alreadyClaimed) {
          const payout = await readPoolPayout({
            publicClient,
            poolAddress: contracts.pool,
            poolId: id,
            pool,
            account,
            userTotalStake,
          });
          if (payout > 0n) {
            claimablePayouts.push({
              key: `payout:pool:${id.toString()}`,
              kind: "pool",
              contract: contracts.pool,
              marketId: id.toString(),
              status: statusName,
              action: "claim",
              amount: payout.toString(),
              reason: "",
            });
          }
        }
      } catch {
        // Skip unreadable claim state for this pool.
      }
    }

    const poolResolverAddr = parseAddressField(pool.resolver);
    if (
      poolResolverAddr &&
      isOptimisticMarketResolver(pool.resolver, pool.resolverData, optimisticResolver)
    ) {
      const proposal = await readProposalRecord(publicClient, poolResolverAddr, contracts.pool, id);
      collectOptimisticDuties({
        proposal,
        kind: "pool",
        contract: contracts.pool,
        marketId: id,
        marketUnresolved,
        canResolveMarket: nowSeconds >= pool.bettingCloseTime && pool.activeOutcomesCount >= 2,
        resolveDeadline: pool.resolveDeadline,
        accountLower,
        nowSeconds,
        activePositions,
        pendingActions,
        claimablePayouts,
      });
    }
  }

  for (const entry of loadOrders) {
    if (!entry) continue;
    const { id, order } = entry;
    if (order.status === 0) continue;
    if (contracts.order) rememberToken("order", contracts.order, id, order.token);
    const statusName = ORDER_STATUS_NAMES[order.status] ?? "UNKNOWN";
    const isOpen = order.status === 1;
    const isResolved = order.status === 3;
    const makerLower = order.maker.toLowerCase();
    const isMaker = accountLower !== null && accountLower === makerLower;
    let userFill = 0n;
    let userMatchedMaker = 0n;
    let userClaimed = false;
    if (account && contracts.order) {
      try {
        const [fillRaw, matchedRaw, claimedRaw] = await Promise.all([
          publicClient.readContract({
            address: contracts.order,
            abi: OpenBetOrderABI,
            functionName: "userFill",
            args: [id, account],
          }),
          publicClient.readContract({
            address: contracts.order,
            abi: OpenBetOrderABI,
            functionName: "userMatchedMaker",
            args: [id, account],
          }),
          publicClient.readContract({
            address: contracts.order,
            abi: OpenBetOrderABI,
            functionName: "claimed",
            args: [id, account],
          }),
        ]);
        userFill = readBigInt(fillRaw);
        userMatchedMaker = readBigInt(matchedRaw);
        userClaimed = Boolean(claimedRaw);
      } catch {
        userFill = 0n;
        userMatchedMaker = 0n;
        userClaimed = false;
      }
    }

    if (account && contracts.order && isOpen && (isMaker || userFill > 0n)) {
      activePositions.push({
        key: `position:order:${id.toString()}`,
        kind: "order",
        contract: contracts.order,
        marketId: id.toString(),
        status: statusName,
        action: "",
        amount: isMaker ? order.totalMakerStake.toString() : userFill.toString(),
        reason: "",
      });
    }

    if (contracts.order && isOpen) {
      if (nowSeconds > order.resolveDeadline) {
        pendingActions.push({
          key: `action:order:${id.toString()}:timeoutVoid`,
          kind: "order",
          contract: contracts.order,
          marketId: id.toString(),
          status: statusName,
          action: "triggerTimeoutVoid",
          amount: "",
          reason: "resolve_deadline_passed",
        });
      } else if (nowSeconds >= order.fillCloseTime && order.filledTakerStake === 0n) {
        pendingActions.push({
          key: `action:order:${id.toString()}:voidUnmatched`,
          kind: "order",
          contract: contracts.order,
          marketId: id.toString(),
          status: statusName,
          action: "voidUnmatchedOrder",
          amount: "",
          reason: "unmatched_order",
        });
      }
      const unmatchedMakerStake = order.totalMakerStake - order.matchedMakerStake;
      if (
        account &&
        isMaker &&
        order.filledTakerStake > 0n &&
        !order.unmatchedWithdrawn &&
        unmatchedMakerStake > 0n &&
        (nowSeconds >= order.fillCloseTime || order.filledTakerStake === order.totalTakerStake)
      ) {
        pendingActions.push({
          key: `action:order:${id.toString()}:withdrawUnmatched`,
          kind: "order",
          contract: contracts.order,
          marketId: id.toString(),
          status: statusName,
          action: "withdrawUnmatched",
          amount: unmatchedMakerStake.toString(),
          reason: "",
        });
      }
    }

    if (account && contracts.order && isResolved && !userClaimed) {
      let payout = 0n;
      try {
        if (isMaker) {
          payout = computeOrderMakerPayout({
            totalMakerStake: order.totalMakerStake,
            matchedMakerStake: order.matchedMakerStake,
            filledTakerStake: order.filledTakerStake,
            finalOutcome: order.finalOutcome,
            unmatchedWithdrawn: order.unmatchedWithdrawn,
          }).totalPayout;
        } else {
          payout = computeOrderFillerPayout({
            userFill,
            userMatchedMaker,
            finalOutcome: order.finalOutcome,
          });
        }
      } catch {
        payout = 0n;
      }
      if (payout > 0n) {
        claimablePayouts.push({
          key: `payout:order:${id.toString()}`,
          kind: "order",
          contract: contracts.order,
          marketId: id.toString(),
          status: statusName,
          action: "claim",
          amount: payout.toString(),
          reason: "",
        });
      }
    }

    const orderResolverAddr = parseAddressField(order.resolver);
    if (
      contracts.order &&
      orderResolverAddr &&
      isOptimisticMarketResolver(order.resolver, order.resolverData, optimisticResolver)
    ) {
      const proposal = await readProposalRecord(
        publicClient,
        orderResolverAddr,
        contracts.order,
        id,
      );
      collectOptimisticDuties({
        proposal,
        kind: "order",
        contract: contracts.order,
        marketId: id,
        marketUnresolved: isOpen,
        canResolveMarket:
          nowSeconds >= order.fillCloseTime && order.filledTakerStake > 0n,
        resolveDeadline: order.resolveDeadline,
        accountLower,
        nowSeconds,
        activePositions,
        pendingActions,
        claimablePayouts,
      });
    }
  }

  return {
    activePositions,
    pendingActions,
    claimablePayouts,
    reclaimableRent: [],
    marketTokens,
  };
}

export interface EvmPortfolioLoadResult {
  readonly snapshot: EvmPortfolioSnapshot;
  readonly source: EvmPortfolioSource;
}

/** In-flight loads, so a `join` consumer reuses a load another consumer started. */
const inflightEvmLoads = new Map<string, Promise<EvmPortfolioLoadResult>>();

/**
 * Runs `load` under `key`. `lead` always starts a fresh load (an explicit
 * refresh must not reuse an older request); `join` reuses a pending one.
 */
export function shareInflightLoad<T>(
  registry: Map<string, Promise<T>>,
  key: string,
  mode: "lead" | "join",
  load: () => Promise<T>,
): Promise<T> {
  if (mode === "join") {
    const pending = registry.get(key);
    if (pending) return pending;
  }
  const promise = load();
  registry.set(key, promise);
  const release = () => {
    if (registry.get(key) === promise) registry.delete(key);
  };
  promise.then(release, release);
  return promise;
}

export interface UseEvmPortfolioSnapshotOptions {
  /** When false nothing is loaded and the snapshot stays empty. */
  readonly enabled?: boolean;
  /** `join` reuses a load the dashboard already has in flight. */
  readonly mode?: "lead" | "join";
  /** Read collateral tokens for indexer rows (needed to format amounts). */
  readonly withMarketTokens?: boolean;
}

export interface EvmPortfolioState {
  readonly source: EvmPortfolioSource;
  readonly snapshot: EvmPortfolioSnapshot;
  readonly isLoading: boolean;
  readonly loadError: boolean;
  readonly syncStatus: CompanionSseStatus;
  readonly account: Address | null;
  readonly chainId: number;
  readonly refresh: () => void;
}

/**
 * Loads the connected account's EVM portfolio for the active chain and reloads
 * on Companion live updates. SSR tests feed `useState` positionally, so the
 * five states and the live-sync hook keep their original order.
 */
export function useEvmPortfolioSnapshot(
  options: UseEvmPortfolioSnapshotOptions = {},
): EvmPortfolioState {
  const { enabled = true, mode = "lead", withMarketTokens = true } = options;
  const { activeChainId, resolvedDeployment } = useDeploymentOverride();
  const { chainNow } = useChainTimestamp(activeChainId);
  const { address } = useAccount();
  const publicClient = usePublicClient({ chainId: activeChainId });
  const runtimeEndpoints = useRuntimeEndpoints();
  const companionUrl = runtimeEndpoints.companionUrl;

  const [source, setSource] = useState<EvmPortfolioSource>("direct-rpc");
  const [snapshot, setSnapshot] = useState<EvmPortfolioSnapshot>(EMPTY_EVM_PORTFOLIO_SNAPSHOT);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  const contracts = resolvedDeployment?.contracts ?? null;
  const coreAddress = contracts?.core ?? null;
  const poolAddress = contracts?.pool ?? null;
  const orderAddress = contracts?.order ?? null;
  const optimisticAddress = contracts?.optimisticBondResolver ?? null;
  const clockReady = chainNow !== null;

  const { syncStatus } = useCompanionLiveSync({
    companionUrl: enabled ? companionUrl : null,
    family: "evm",
    chainId: activeChainId,
    onUpdate: () => setRefreshKey((value) => value + 1),
  });

  useEffect(() => {
    let cancelled = false;
    if (!enabled) {
      setSnapshot(EMPTY_EVM_PORTFOLIO_SNAPSHOT);
      setIsLoading(false);
      setLoadError(false);
      return;
    }
    const loadKey = JSON.stringify([
      activeChainId,
      address ?? null,
      companionUrl ?? null,
      coreAddress,
      poolAddress,
      orderAddress,
      optimisticAddress,
    ]);
    const load = async (): Promise<EvmPortfolioLoadResult> => {
      const nowSeconds = chainNow ?? BigInt(Math.floor(Date.now() / 1000));
      if (companionUrl) {
        const indexed = await fetchCompanionPortfolio(companionUrl, activeChainId, address ?? null);
        if (indexed) return { snapshot: indexed, source: "indexer" };
      }
      if (
        publicClient &&
        coreAddress &&
        poolAddress &&
        typeof publicClient.readContract === "function"
      ) {
        const tracked = readTrackedLocalEvmMarkets(activeChainId);
        const direct = await loadDirectRpcPortfolio({
          publicClient,
          chainId: activeChainId,
          contracts: {
            core: coreAddress,
            pool: poolAddress,
            ...(orderAddress ? { order: orderAddress } : {}),
            ...(optimisticAddress ? { optimisticBondResolver: optimisticAddress } : {}),
          },
          account: address ?? null,
          nowSeconds,
          tracked,
          optimisticResolver: optimisticAddress,
        });
        return { snapshot: direct, source: "direct-rpc" };
      }
      return { snapshot: EMPTY_EVM_PORTFOLIO_SNAPSHOT, source: "direct-rpc" };
    };
    const run = async () => {
      setIsLoading(true);
      setLoadError(false);
      const result = await shareInflightLoad(inflightEvmLoads, loadKey, mode, load);
      if (cancelled) return;
      setSnapshot(result.snapshot);
      setSource(result.source);
      setIsLoading(false);

      if (withMarketTokens && result.source === "indexer" && address && publicClient) {
        const marketTokens = await loadMarketTokens(publicClient, result.snapshot);
        if (!cancelled) setSnapshot({ ...result.snapshot, marketTokens });
      }
    };

    void run().catch(() => {
      if (cancelled) return;
      setSnapshot(EMPTY_EVM_PORTFOLIO_SNAPSHOT);
      setSource("direct-rpc");
      setIsLoading(false);
      setLoadError(true);
    });

    return () => {
      cancelled = true;
    };
    // `chainNow` is read once per load; `clockReady` reloads when it first arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enabled,
    activeChainId,
    address,
    companionUrl,
    coreAddress,
    poolAddress,
    orderAddress,
    optimisticAddress,
    publicClient,
    refreshKey,
    clockReady,
  ]);

  return {
    source,
    snapshot,
    isLoading,
    loadError,
    syncStatus,
    account: address ?? null,
    chainId: activeChainId,
    refresh: () => setRefreshKey((value) => value + 1),
  };
}
