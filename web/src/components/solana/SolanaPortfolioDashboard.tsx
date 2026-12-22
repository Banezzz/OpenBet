"use client";

import { useEffect, useState } from "react";
import { ArrowRight, RefreshCw } from "lucide-react";

import { buildSolanaMarketQuery } from "../../lib/links";
import { parseSolanaPubkey } from "../../solana/base58";
import type {
  BetAccountData,
  OptimisticStateAccountData,
  PoolAccountData,
  PoolPositionAccountData,
} from "../../solana/codecs";
import { deriveOptimisticStatePda } from "../../solana/pda";
import type { SolanaRpcClient, SolanaUserPositionsAndDuties } from "../../solana/rpc";
import { useI18n, useSolana } from "../Providers";
import { shortenAddress } from "../guards";
import { useRuntimeEndpoints } from "../runtime-settings";
import {
  Card,
  InlineAlert,
  SMALL_BUTTON_CLASS,
  Spinner,
  StatusPill,
  useNavigateQuery,
} from "../ui";

type SolanaPortfolioSource = "indexer" | "direct-rpc";
type SolanaPortfolioKind = "core" | "pool";

interface SolanaPortfolioItem {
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
}

interface SolanaPortfolioSnapshot {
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

function inferSolanaKind(
  raw: Record<string, unknown>,
  accountType: string,
): SolanaPortfolioKind | null {
  if (raw.kind === "core" || raw.kind === "pool") return raw.kind;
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
  if (accountType === "pool_position") return "pool";
  const marketKind = readString(raw.marketKind ?? raw.market_kind).toLowerCase();
  if (marketKind === "core" || marketKind === "1") return "core";
  if (marketKind === "pool" || marketKind === "2") return "pool";
  return null;
}

function normalizeCompanionSolanaItem(
  raw: unknown,
  cluster: string,
  mode: "position" | "action" | "payout" | "rent",
  index: number,
): SolanaPortfolioItem | null {
  if (!isRecord(raw)) return null;
  const rawCluster = readString(raw.cluster);
  if (rawCluster && rawCluster !== cluster) return null;
  const accountType = mode === "rent" ? readString(raw.accountType) : "";
  const kind = inferSolanaKind(raw, accountType);
  const marketKey = parseMarketKey(raw.marketKey);
  let market = readString(raw.marketId);
  if (!market && kind === "pool") market = readString(raw.pool);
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
  const account = readString(raw.account ?? raw.bettor ?? raw.owner) || null;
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
  };
}

function parseCompanionSolanaSnapshot(
  payload: Record<string, unknown>,
  cluster: string,
): SolanaPortfolioSnapshot {
  const map = (mode: "position" | "action" | "payout" | "rent", value: unknown) =>
    toArray(value)
      .map((entry, index) => normalizeCompanionSolanaItem(entry, cluster, mode, index))
      .filter((entry): entry is SolanaPortfolioItem => entry !== null);
  return {
    activePositions: map("position", payload.activePositions),
    pendingActions: map("action", payload.pendingActions),
    claimablePayouts: map("payout", payload.claimablePayouts),
    reclaimableRent: map("rent", payload.reclaimableRent),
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

  const pushUnique = (list: SolanaPortfolioItem[], item: SolanaPortfolioItem) => {
    if (seenKeys.has(item.key)) return;
    seenKeys.add(item.key);
    list.push(item);
  };

  for (const entry of loaded) {
    if (!entry) continue;
    const { program, result } = entry;
    const bets = Array.isArray(result.bets) ? result.bets : [];
    const pools = Array.isArray(result.pools) ? result.pools : [];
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

    await Promise.all(
      positions.map(async (positionEntry) => {
        const poolAddress = positionEntry?.account?.pool;
        if (poolAddress) await ensurePool(poolAddress);
      }),
    );

    const missingCoreMarkets = new Set<string>();
    const missingPoolMarkets = new Set<string>();
    for (const tallyEntry of voteTallies) {
      if (tallyEntry?.account?.marketKind === "Core") {
        missingCoreMarkets.add(tallyEntry.account.market);
      } else if (tallyEntry?.account?.marketKind === "Pool") {
        missingPoolMarkets.add(tallyEntry.account.market);
      }
    }
    for (const tallyEntry of optimisticTallies) {
      if (tallyEntry?.account?.marketKind === "Core") {
        missingCoreMarkets.add(tallyEntry.account.market);
      } else if (tallyEntry?.account?.marketKind === "Pool") {
        missingPoolMarkets.add(tallyEntry.account.market);
      }
    }
    for (const stateEntry of optimisticStates) {
      if (stateEntry?.account?.marketKind === "Core") {
        missingCoreMarkets.add(stateEntry.account.market);
      } else if (stateEntry?.account?.marketKind === "Pool") {
        missingPoolMarkets.add(stateEntry.account.market);
      }
    }
    await Promise.all([
      ...Array.from(missingCoreMarkets).map(async (marketAddress) => {
        await ensureBet(marketAddress);
      }),
      ...Array.from(missingPoolMarkets).map(async (marketAddress) => {
        await ensurePool(marketAddress);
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

    if (typeof rpcLike.fetchOptimisticState === "function") {
      const marketsWithoutState: Array<{ kind: SolanaPortfolioKind; market: string }> = [];
      const seenMarkets = new Set<string>();
      for (const betEntry of bets) {
        if (
          betEntry?.address &&
          betEntry.account?.resolver?.kind === "OptimisticBond" &&
          betEntry.account.status === "Locked" &&
          !stateByMarket.has(betEntry.address) &&
          !seenMarkets.has(betEntry.address)
        ) {
          seenMarkets.add(betEntry.address);
          marketsWithoutState.push({ kind: "core", market: betEntry.address });
        }
      }
      for (const [poolAddress, pool] of poolByAddress.entries()) {
        if (
          pool.resolver?.kind === "OptimisticBond" &&
          pool.status === "Open" &&
          !stateByMarket.has(poolAddress) &&
          !seenMarkets.has(poolAddress)
        ) {
          seenMarkets.add(poolAddress);
          marketsWithoutState.push({ kind: "pool", market: poolAddress });
        }
      }
      await Promise.all(
        marketsWithoutState.map(async ({ market }) => {
          try {
            const state = await rpcLike.fetchOptimisticState!(program, market);
            if (state) {
              stateByMarket.set(market, {
                address: deriveOptimisticStatePda(program, market),
                account: state,
              });
            }
          } catch {
            // Ignore missing optimistic state accounts.
          }
        }),
      );
    }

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
            });
          }
        }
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
          });
        }
      }
    }

    for (const positionEntry of positions) {
      if (!positionEntry?.address || !positionEntry.account) continue;
      const position = positionEntry.account;
      if (position.bettor !== walletPublicKey) continue;
      const poolAddress = position.pool;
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
        });
      }

      if (pool.status === "Resolved" && (position.claimed || payout === 0n)) {
        rentCandidates.push({
          key: `rent:pool_position:${program}:${positionEntry.address}`,
          kind: "pool",
          program,
          market: poolAddress,
          account: positionEntry.address,
          status: pool.status,
          accountType: "pool_position",
        });
      }
    }

    for (const stateEntry of stateByMarket.values()) {
      const state = stateEntry.account;
      const kind: SolanaPortfolioKind = state.marketKind === "Core" ? "core" : "pool";
      const bet = state.marketKind === "Core" ? betByAddress.get(state.market) : undefined;
      const pool = state.marketKind === "Pool" ? poolByAddress.get(state.market) : undefined;
      if (!bet && !pool) continue;
      const marketUnresolved = bet ? bet.status === "Locked" : pool ? pool.status === "Open" : false;
      const resolveDeadline = bet ? bet.resolveDeadline : pool ? pool.resolveDeadline : 0n;

      const canResolvePool =
        !pool || (nowSeconds >= pool.bettingCloseTime && pool.activeOutcomesCount >= 2);

      if (
        marketUnresolved &&
        canResolvePool &&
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
          action: kind === "core" ? "ResolveBet" : "ResolvePool",
          amount: "",
          accountType: "",
          lamports: "",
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
        });
      }

      const marketTerminal = bet
        ? bet.status === "Resolved" ||
          bet.status === "Cancelled" ||
          nowSeconds > bet.resolveDeadline
        : pool
          ? pool.status === "Resolved" || nowSeconds > pool.resolveDeadline
          : false;
      const allClaimed =
        (entitlements.proposer === 0n || state.proposerClaimed) &&
        (entitlements.challenger === 0n ||
          state.challenger === SYSTEM_PROGRAM_ID ||
          state.challengerClaimed);
      if (marketTerminal && allClaimed && state.proposer === walletPublicKey) {
        rentCandidates.push({
          key: `rent:optimistic_state:${program}:${stateEntry.address}`,
          kind,
          program,
          market: state.market,
          account: stateEntry.address,
          status: state.status,
          accountType: "optimistic_state",
        });
      }
    }

    for (const tallyEntry of voteTallies) {
      if (!tallyEntry?.address || !tallyEntry.account) continue;
      const tally = tallyEntry.account;
      if (tally.payer !== walletPublicKey) continue;
      if (tally.marketKind === "Core") {
        const bet = betByAddress.get(tally.market);
        const terminal = Boolean(
          bet && (bet.status === "Resolved" || bet.status === "Cancelled"),
        );
        if (!terminal) continue;
      } else {
        const pool = poolByAddress.get(tally.market);
        if (!pool || pool.status !== "Resolved") continue;
      }
      rentCandidates.push({
        key: `rent:vote_tally:${program}:${tallyEntry.address}`,
        kind: tally.marketKind === "Core" ? "core" : "pool",
        program,
        market: tally.market,
        account: tallyEntry.address,
        status: "Resolved",
        accountType: "vote_tally",
      });
    }

    for (const tallyEntry of optimisticTallies) {
      if (!tallyEntry?.address || !tallyEntry.account) continue;
      const tally = tallyEntry.account;
      if (tally.payer !== walletPublicKey) continue;
      const kind: SolanaPortfolioKind = tally.marketKind === "Core" ? "core" : "pool";
      const bet = tally.marketKind === "Core" ? betByAddress.get(tally.market) : undefined;
      const pool = tally.marketKind === "Pool" ? poolByAddress.get(tally.market) : undefined;
      const stateEntry = stateByMarket.get(tally.market);
      const state = stateEntry?.account;
      const marketTerminal = bet
        ? bet.status === "Resolved" || bet.status === "Cancelled"
        : pool
          ? pool.status === "Resolved"
          : false;
      const deadlinePassed = bet
        ? nowSeconds > bet.resolveDeadline
        : pool
          ? nowSeconds > pool.resolveDeadline
          : state
            ? nowSeconds > state.challengeDeadline
            : false;
      const stateArbitratedOrClosed = !state || state.status === "Arbitrated";
      if (!marketTerminal && !deadlinePassed && !stateArbitratedOrClosed) continue;
      rentCandidates.push({
        key: `rent:optimistic_tally:${program}:${tallyEntry.address}`,
        kind,
        program,
        market: tally.market,
        account: tallyEntry.address,
        status: state?.status ?? "",
        accountType: "optimistic_tally",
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

export function SolanaPortfolioDashboard() {
  const { dict } = useI18n();
  const {
    activeCluster,
    resolvedSolanaDeployment,
    solanaWallet,
    solanaClockNow,
    rpc,
  } = useSolana();
  const navigateQuery = useNavigateQuery();
  const runtimeEndpoints = useRuntimeEndpoints();
  const companionUrl = runtimeEndpoints.companionUrl;

  const [source, setSource] = useState<SolanaPortfolioSource>("direct-rpc");
  const [snapshot, setSnapshot] = useState<SolanaPortfolioSnapshot>(EMPTY_SNAPSHOT);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  const programId = resolvedSolanaDeployment?.programId ?? null;
  const legacyProgramIds = resolvedSolanaDeployment?.legacyProgramIds ?? [];
  const programIds = programId ? [programId, ...legacyProgramIds] : [...legacyProgramIds];
  const programIdsKey = programIds.join("|");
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

  const statusLabel = (item: SolanaPortfolioItem): string => {
    const raw = item.status.trim();
    if (!raw) return "";
    const upper = raw.toUpperCase();
    const capitalized = raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
    const proposalStatuses = dict.resolvers.optimisticBond.status as Record<string, string>;
    if (proposalStatuses[upper]) return proposalStatuses[upper];
    const coreStatuses = dict.solana.coreDetail.status as Record<string, string>;
    const poolStatuses = dict.solana.poolDetail.status as Record<string, string>;
    if (item.kind === "pool" && poolStatuses[capitalized]) return poolStatuses[capitalized];
    if (item.kind === "core" && coreStatuses[capitalized]) return coreStatuses[capitalized];
    if (poolStatuses[capitalized]) return poolStatuses[capitalized];
    if (coreStatuses[capitalized]) return coreStatuses[capitalized];
    return raw;
  };

  const accountTypeLabel = (accountType: string): string => {
    if (accountType === "pool_position") return dict.solana.poolDetail.closePositionAction;
    if (accountType === "vote_tally") return dict.solana.witness.closeTallyAction;
    if (accountType === "optimistic_state" || accountType === "optimistic_tally") {
      return dict.resolvers.optimisticBond.closeStateAction;
    }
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
    if (action === "VoidUnmatchedPool" || action === "voidUnmatchedPool") {
      return dict.solana.poolDetail.voidUnmatchedAction;
    }
    if (action === "ResolveBet") return dict.solana.coreDetail.resolveTitle;
    if (action === "ResolvePool" || action === "resolve") {
      return item.kind === "pool"
        ? dict.solana.poolDetail.resolveTitle
        : dict.solana.coreDetail.resolveTitle;
    }
    if (action === "ClaimBet" || action === "ClaimPool" || action === "claim") {
      return item.kind === "pool"
        ? dict.solana.poolDetail.claimAction
        : dict.solana.coreDetail.claimAction;
    }
    if (action === "AcceptBet" || action === "acceptBet") {
      return dict.solana.coreDetail.acceptAction;
    }
    if (action === "ClaimOptimisticBond" || action === "claimBond") {
      return dict.resolvers.optimisticBond.claimBondAction;
    }
    if (action === "closeAccount") return accountTypeLabel(item.accountType);
    return action;
  };

  const renderSection = (title: string, items: readonly SolanaPortfolioItem[]) => (
    <Card title={title}>
      {items.length === 0 ? (
        <p className="text-sm text-[var(--muted)]">{dict.portfolio.emptySection}</p>
      ) : (
        <div className="space-y-2">
          {items.map((item, index) => {
            const status = statusLabel(item);
            const action = actionLabel(item);
            const kindLabel =
              item.kind === "core"
                ? dict.solana.program.kindCore
                : item.kind === "pool"
                  ? dict.solana.program.kindPool
                  : "";
            const openable = canOpenMarket(item);
            const content = (
              <>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono-tabular text-sm font-semibold">
                      {kindLabel
                        ? `${kindLabel} · ${shortenAddress(item.market)}`
                        : shortenAddress(item.market)}
                    </span>
                    {status ? <StatusPill>{status}</StatusPill> : null}
                    {action ? <span className="text-xs">{action}</span> : null}
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--muted)]">
                    {item.program ? (
                      <span className="font-mono-tabular">{shortenAddress(item.program)}</span>
                    ) : null}
                    {item.account ? (
                      <span className="font-mono-tabular">{shortenAddress(item.account)}</span>
                    ) : null}
                    {item.amount ? (
                      <span className="font-mono-tabular">
                        {`${dict.common.amount}: ${item.amount}`}
                      </span>
                    ) : null}
                    {item.lamports ? (
                      <span className="font-mono-tabular">{`lamports: ${item.lamports}`}</span>
                    ) : null}
                  </div>
                </div>
                {openable ? (
                  <ArrowRight aria-hidden className="h-4 w-4 shrink-0 text-[var(--muted)]" />
                ) : null}
              </>
            );
            return openable ? (
              <button
                key={`${item.key}:${index}`}
                type="button"
                onClick={() => openMarket(item)}
                className="flex w-full items-center justify-between gap-3 border border-[var(--border)] bg-[var(--surface-elevated)] px-3 py-2 text-left transition-colors hover:border-[var(--border-strong)]"
              >
                {content}
              </button>
            ) : (
              <div
                key={`${item.key}:${index}`}
                className="flex w-full items-center justify-between gap-3 border border-[var(--border)] bg-[var(--surface-elevated)] px-3 py-2 text-left"
              >
                {content}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{dict.portfolio.title}</h1>
          <p className="mt-1 text-sm text-[var(--muted)]">{dict.portfolio.subtitle}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill>
            {source === "indexer"
              ? dict.portfolio.sourceIndexer
              : dict.portfolio.sourceDirectRpc}
          </StatusPill>
          <button
            type="button"
            onClick={() => setRefreshKey((value) => value + 1)}
            className={SMALL_BUTTON_CLASS}
          >
            <RefreshCw aria-hidden className="h-3.5 w-3.5" />
            {dict.portfolio.refreshAction}
          </button>
        </div>
      </div>

      {isLoading ? (
        <div className="flex items-center gap-2 text-sm text-[var(--muted)]">
          <Spinner />
          {dict.common.loading}
        </div>
      ) : null}

      {loadError ? <InlineAlert tone="strong">{dict.common.rpcError}</InlineAlert> : null}

      {!walletPublicKey ? (
        <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm text-[var(--muted)]">
          {dict.solana.wallet.connect}
        </p>
      ) : null}

      {renderSection(dict.portfolio.activePositions, snapshot.activePositions)}
      {renderSection(dict.portfolio.pendingActions, snapshot.pendingActions)}
      {renderSection(dict.portfolio.claimablePayouts, snapshot.claimablePayouts)}
      {renderSection(dict.portfolio.reclaimableRent, snapshot.reclaimableRent)}
    </div>
  );
}
