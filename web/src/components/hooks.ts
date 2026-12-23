"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePublicClient } from "wagmi";
import type { Address } from "viem";

import { AggregatorV3InterfaceABI } from "../abi/AggregatorV3Interface";
import { IERC20MetadataABI } from "../abi/IERC20Metadata";
import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { OpenBetOrderABI } from "../abi/OpenBetOrder";
import { OpenBetPoolABI } from "../abi/OpenBetPool";
import type { ResolvedDeployment } from "../config/deployments";
import {
  getSupportedEvmTokens,
  readOnChainSupportedEvmTokens,
  type OnChainEvmCollateralTokens,
  type SupportedEvmCollateralSet,
} from "../config/tokens";
import { sanitizeDisplayText } from "../lib/links";
import type { ChainlinkRoundData } from "../lib/math";

// SSE live sync lives in `shared/` so existing Vitest `./hooks` mocks keep
// stable exports; it remains re-exported here as part of the public hook API.
export { useCompanionLiveSync } from "./shared/companion-live-sync";
export type {
  UseCompanionLiveSyncParams,
  CompanionLiveSyncState,
} from "./shared/companion-live-sync";

/**
 * Reads the on-chain {WETH, USDC, USDT} collateral allowlist for Core, Pool,
 * and Order contracts (all expose `WETH()`, `USDC()`, and `USDT()`).
 */
export function useContractSupportedEvmTokens(
  chainId: number,
  contract: Address | null,
  resolvedDeployment?: ResolvedDeployment,
): SupportedEvmCollateralSet {
  const publicClient = usePublicClient({ chainId });
  const [onChain, setOnChain] = useState<{
    key: string;
    tokens: OnChainEvmCollateralTokens;
  } | null>(null);
  const targetKey = contract ? `${chainId}:${contract.toLowerCase()}` : null;

  useEffect(() => {
    let cancelled = false;
    if (!publicClient || !contract || !targetKey) {
      setOnChain(null);
      return;
    }
    void readOnChainSupportedEvmTokens(publicClient, contract).then((tokens) => {
      if (cancelled) return;
      if (tokens) {
        setOnChain({ key: targetKey, tokens });
      } else {
        setOnChain((previous) => (previous?.key === targetKey ? null : previous));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [publicClient, contract, targetKey]);

  const activeOnChain = onChain && onChain.key === targetKey ? onChain.tokens : null;
  return getSupportedEvmTokens(chainId, resolvedDeployment, activeOnChain);
}

export interface TokenInfoState {
  token: Address | null;
  symbol: string | null;
  decimals: number | null;
  balance: bigint | null;
  allowance: bigint | null;
  isLoading: boolean;
  isError: boolean;
  refresh: () => void;
}

export function useTokenInfo(
  token: Address | null,
  owner?: Address,
  spender?: Address,
  chainId?: number,
): TokenInfoState {
  const publicClient = usePublicClient({ chainId });
  const [refreshKey, setRefreshKey] = useState(0);
  const [state, setState] = useState<Omit<TokenInfoState, "refresh">>({
    token: null,
    symbol: null,
    decimals: null,
    balance: null,
    allowance: null,
    isLoading: false,
    isError: false,
  });

  const refresh = useCallback(() => setRefreshKey((value) => value + 1), []);
  const queryRef = useRef<{
    token: string | null;
    owner: string | null;
    spender: string | null;
  }>({ token: null, owner: null, spender: null });

  useEffect(() => {
    let cancelled = false;
    if (!publicClient || !token) {
      queryRef.current = { token: null, owner: null, spender: null };
      setState({
        token: null,
        symbol: null,
        decimals: null,
        balance: null,
        allowance: null,
        isLoading: false,
        isError: false,
      });
      return;
    }

    const tokenKey = token.toLowerCase();
    const ownerKey = owner ? owner.toLowerCase() : null;
    const spenderKey = spender ? spender.toLowerCase() : null;
    const previousQuery = queryRef.current;
    const tokenChanged = previousQuery.token !== tokenKey;
    const ownerOrSpenderChanged =
      previousQuery.owner !== ownerKey || previousQuery.spender !== spenderKey;
    queryRef.current = { token: tokenKey, owner: ownerKey, spender: spenderKey };

    if (tokenChanged) {
      // Never expose the previous token's metadata while the new token loads;
      // stale decimals would mis-scale stake inputs by orders of magnitude.
      setState({
        token,
        symbol: null,
        decimals: null,
        balance: null,
        allowance: null,
        isLoading: true,
        isError: false,
      });
    } else if (ownerOrSpenderChanged) {
      setState((previous) => ({
        ...previous,
        token,
        balance: null,
        allowance: null,
        isLoading: true,
        isError: false,
      }));
    } else {
      setState((previous) => ({ ...previous, token, isLoading: true, isError: false }));
    }

    void (async () => {
      try {
        const [symbolResult, decimalsResult] = await Promise.all([
          publicClient.readContract({
            address: token,
            abi: IERC20MetadataABI,
            functionName: "symbol",
          }),
          publicClient.readContract({
            address: token,
            abi: IERC20MetadataABI,
            functionName: "decimals",
          }),
        ]);
        const decimals = Number(decimalsResult);
        let balance: bigint | null = null;
        let allowance: bigint | null = null;
        if (owner) {
          try {
            balance = await publicClient.readContract({
              address: token,
              abi: IERC20MetadataABI,
              functionName: "balanceOf",
              args: [owner],
            });
          } catch {
            balance = null;
          }
        }
        if (owner && spender) {
          try {
            allowance = await publicClient.readContract({
              address: token,
              abi: IERC20MetadataABI,
              functionName: "allowance",
              args: [owner, spender],
            });
          } catch {
            allowance = null;
          }
        }
        if (!cancelled) {
          setState({
            token,
            symbol: symbolResult,
            decimals: Number.isInteger(decimals) ? decimals : null,
            balance,
            allowance,
            isLoading: false,
            isError: false,
          });
        }
      } catch {
        if (!cancelled) {
          setState({
            token,
            symbol: null,
            decimals: null,
            balance: null,
            allowance: null,
            isLoading: false,
            isError: true,
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [publicClient, token, owner, spender, refreshKey]);

  return { ...state, refresh };
}

export interface ChainlinkFeedState {
  feedAddress: Address | null;
  description: string;
  symbol: string;
  decimals: number | null;
  latestRound: ChainlinkRoundData | null;
  isLoading: boolean;
  isError: boolean;
  refresh: () => void;
}

export function useChainlinkFeed(feedAddress: Address | null, chainId?: number): ChainlinkFeedState {
  const publicClient = usePublicClient({ chainId });
  const [refreshKey, setRefreshKey] = useState(0);
  const [state, setState] = useState<Omit<ChainlinkFeedState, "refresh">>({
    feedAddress: null,
    description: "",
    symbol: "",
    decimals: null,
    latestRound: null,
    isLoading: false,
    isError: false,
  });

  const refresh = useCallback(() => setRefreshKey((value) => value + 1), []);
  const feedRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!publicClient || !feedAddress) {
      feedRef.current = null;
      setState({
        feedAddress: null,
        description: "",
        symbol: "",
        decimals: null,
        latestRound: null,
        isLoading: false,
        isError: false,
      });
      return;
    }

    const feedKey = feedAddress.toLowerCase();
    const feedChanged = feedRef.current !== feedKey;
    feedRef.current = feedKey;
    if (feedChanged) {
      // Clear metadata immediately when the feed address changes so a stale
      // decimals/description pair cannot be used for the newly entered feed.
      setState({
        feedAddress,
        description: "",
        symbol: "",
        decimals: null,
        latestRound: null,
        isLoading: true,
        isError: false,
      });
    } else {
      setState((previous) => ({ ...previous, feedAddress, isLoading: true, isError: false }));
    }

    void (async () => {
      try {
        const [descriptionResult, decimalsResult, latestResult] = await Promise.all([
          publicClient
            .readContract({
              address: feedAddress,
              abi: AggregatorV3InterfaceABI,
              functionName: "description",
            })
            .catch(() => ""),
          publicClient.readContract({
            address: feedAddress,
            abi: AggregatorV3InterfaceABI,
            functionName: "decimals",
          }),
          publicClient.readContract({
            address: feedAddress,
            abi: AggregatorV3InterfaceABI,
            functionName: "latestRoundData",
          }),
        ]);
        const decimals = Number(decimalsResult);
        const description = sanitizeDisplayText(String(descriptionResult ?? ""));
        const latestRound: ChainlinkRoundData = {
          roundId: latestResult[0],
          answer: latestResult[1],
          startedAt: latestResult[2],
          updatedAt: latestResult[3],
          answeredInRound: latestResult[4],
        };
        if (!cancelled) {
          setState({
            feedAddress,
            description,
            symbol: description || shortenFallback(feedAddress),
            decimals: Number.isInteger(decimals) ? decimals : null,
            latestRound,
            isLoading: false,
            isError: false,
          });
        }
      } catch {
        if (!cancelled) {
          setState({
            feedAddress,
            description: "",
            symbol: "",
            decimals: null,
            latestRound: null,
            isLoading: false,
            isError: true,
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [publicClient, feedAddress, refreshKey]);

  return { ...state, refresh };
}

function shortenFallback(address: Address): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export interface CoreBetData {
  maker: Address;
  taker: Address;
  token: Address;
  resolver: Address;
  makerStake: bigint;
  takerStake: bigint;
  acceptDeadline: bigint;
  lockedAt: bigint;
  expiry: bigint;
  resolveDeadline: bigint;
  status: number;
  finalOutcome: number;
  termsHash: `0x${string}`;
  resolverData: `0x${string}`;
}

export function useCoreBet(
  chainId: number,
  contract: Address | null,
  betId: bigint | null,
): {
  bet: CoreBetData | null;
  isLoading: boolean;
  isError: boolean;
  refresh: () => void;
} {
  const publicClient = usePublicClient({ chainId });
  const [refreshKey, setRefreshKey] = useState(0);
  const [bet, setBet] = useState<CoreBetData | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isError, setIsError] = useState(false);
  const refresh = useCallback(() => setRefreshKey((value) => value + 1), []);

  useEffect(() => {
    let cancelled = false;
    if (!publicClient || !contract || betId === null) {
      setBet(null);
      setIsLoading(false);
      setIsError(false);
      return;
    }
    setIsLoading(true);
    setIsError(false);
    void (async () => {
      try {
        const raw = await publicClient.readContract({
          address: contract,
          abi: OpenBetCoreABI,
          functionName: "getBet",
          args: [betId],
        });
        const normalized: CoreBetData = {
          maker: raw.maker,
          taker: raw.taker,
          token: raw.token,
          resolver: raw.resolver,
          makerStake: BigInt(raw.makerStake),
          takerStake: BigInt(raw.takerStake),
          acceptDeadline: BigInt(raw.acceptDeadline),
          lockedAt: BigInt(raw.lockedAt),
          expiry: BigInt(raw.expiry),
          resolveDeadline: BigInt(raw.resolveDeadline),
          status: Number(raw.status),
          finalOutcome: Number(raw.finalOutcome),
          termsHash: raw.termsHash,
          resolverData: raw.resolverData,
        };
        if (!cancelled) {
          setBet(normalized);
          setIsLoading(false);
        }
      } catch {
        if (!cancelled) {
          setBet(null);
          setIsLoading(false);
          setIsError(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [publicClient, contract, betId, refreshKey]);

  return { bet, isLoading, isError, refresh };
}

export function useCoreClaimed(
  chainId: number,
  contract: Address | null,
  betId: bigint | null,
  account: Address | null,
): { claimed: boolean; refresh: () => void } {
  const publicClient = usePublicClient({ chainId });
  const [refreshKey, setRefreshKey] = useState(0);
  const [claimed, setClaimed] = useState(false);
  const refresh = useCallback(() => setRefreshKey((value) => value + 1), []);

  useEffect(() => {
    let cancelled = false;
    if (!publicClient || !contract || betId === null || !account) {
      setClaimed(false);
      return;
    }
    void (async () => {
      try {
        const result = await publicClient.readContract({
          address: contract,
          abi: OpenBetCoreABI,
          functionName: "claimed",
          args: [betId, account],
        });
        if (!cancelled) setClaimed(Boolean(result));
      } catch {
        if (!cancelled) setClaimed(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [publicClient, contract, betId, account, refreshKey]);

  return { claimed, refresh };
}

export interface PoolData {
  creator: Address;
  token: Address;
  resolver: Address;
  gateSigner: Address;
  bettingCloseTime: bigint;
  expiry: bigint;
  resolveDeadline: bigint;
  numOutcomes: number;
  activeOutcomesCount: number;
  finalOutcome: number;
  status: number;
  maxStakePerUser: bigint;
  totalPool: bigint;
  termsHash: `0x${string}`;
  resolverData: `0x${string}`;
}

export interface PoolDataState {
  pool: PoolData | null;
  outcomePools: bigint[];
  userStakes: bigint[];
  userTotalStake: bigint;
  claimed: boolean;
  isLoading: boolean;
  isError: boolean;
  refresh: () => void;
}

export function usePoolData(
  chainId: number,
  contract: Address | null,
  poolId: bigint | null,
  user: Address | null,
): PoolDataState {
  const publicClient = usePublicClient({ chainId });
  const [refreshKey, setRefreshKey] = useState(0);
  const [state, setState] = useState<Omit<PoolDataState, "refresh">>({
    pool: null,
    outcomePools: [],
    userStakes: [],
    userTotalStake: 0n,
    claimed: false,
    isLoading: false,
    isError: false,
  });
  const refresh = useCallback(() => setRefreshKey((value) => value + 1), []);

  useEffect(() => {
    let cancelled = false;
    if (!publicClient || !contract || poolId === null) {
      setState({
        pool: null,
        outcomePools: [],
        userStakes: [],
        userTotalStake: 0n,
        claimed: false,
        isLoading: false,
        isError: false,
      });
      return;
    }

    setState((previous) => ({ ...previous, isLoading: true, isError: false }));
    void (async () => {
      try {
        const raw = await publicClient.readContract({
          address: contract,
          abi: OpenBetPoolABI,
          functionName: "getPool",
          args: [poolId],
        });
        const pool: PoolData = {
          creator: raw.creator,
          token: raw.token,
          resolver: raw.resolver,
          gateSigner: raw.gateSigner,
          bettingCloseTime: BigInt(raw.bettingCloseTime),
          expiry: BigInt(raw.expiry),
          resolveDeadline: BigInt(raw.resolveDeadline),
          numOutcomes: Number(raw.numOutcomes),
          activeOutcomesCount: Number(raw.activeOutcomesCount),
          finalOutcome: Number(raw.finalOutcome),
          status: Number(raw.status),
          maxStakePerUser: BigInt(raw.maxStakePerUser),
          totalPool: BigInt(raw.totalPool),
          termsHash: raw.termsHash,
          resolverData: raw.resolverData,
        };
        const outcomeIds = Array.from({ length: pool.numOutcomes }, (_, index) => index + 1);
        const outcomePools = await Promise.all(
          outcomeIds.map((outcomeId) =>
            publicClient.readContract({
              address: contract,
              abi: OpenBetPoolABI,
              functionName: "outcomePool",
              args: [poolId, outcomeId],
            }),
          ),
        );
        let userStakes: bigint[] = outcomeIds.map(() => 0n);
        let userTotalStake = 0n;
        let claimed = false;
        if (user) {
          const [stakes, total, claimedResult] = await Promise.all([
            Promise.all(
              outcomeIds.map((outcomeId) =>
                publicClient.readContract({
                  address: contract,
                  abi: OpenBetPoolABI,
                  functionName: "userOutcomeStake",
                  args: [poolId, outcomeId, user],
                }),
              ),
            ),
            publicClient.readContract({
              address: contract,
              abi: OpenBetPoolABI,
              functionName: "userTotalStake",
              args: [poolId, user],
            }),
            publicClient.readContract({
              address: contract,
              abi: OpenBetPoolABI,
              functionName: "claimed",
              args: [poolId, user],
            }),
          ]);
          userStakes = stakes.map((value) => BigInt(value));
          userTotalStake = BigInt(total);
          claimed = Boolean(claimedResult);
        }
        if (!cancelled) {
          setState({
            pool,
            outcomePools: outcomePools.map((value) => BigInt(value)),
            userStakes,
            userTotalStake,
            claimed,
            isLoading: false,
            isError: false,
          });
        }
      } catch {
        if (!cancelled) {
          setState({
            pool: null,
            outcomePools: [],
            userStakes: [],
            userTotalStake: 0n,
            claimed: false,
            isLoading: false,
            isError: true,
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [publicClient, contract, poolId, user, refreshKey]);

  return { ...state, refresh };
}

export interface OrderData {
  maker: Address;
  token: Address;
  resolver: Address;
  gateSigner: Address;
  totalMakerStake: bigint;
  totalTakerStake: bigint;
  filledTakerStake: bigint;
  matchedMakerStake: bigint;
  minFillAmount: bigint;
  maxFillPerUser: bigint;
  fillCloseTime: bigint;
  expiry: bigint;
  resolveDeadline: bigint;
  status: number;
  finalOutcome: number;
  unmatchedWithdrawn: boolean;
  fillerCount: number;
  termsHash: `0x${string}`;
  resolverData: `0x${string}`;
}

export interface OrderDataState {
  order: OrderData | null;
  userFill: bigint;
  userMatchedMaker: bigint;
  claimed: boolean;
  isLoading: boolean;
  isError: boolean;
  refresh: () => void;
}

const EMPTY_ORDER_DATA_STATE: Omit<OrderDataState, "refresh"> = {
  order: null,
  userFill: 0n,
  userMatchedMaker: 0n,
  claimed: false,
  isLoading: false,
  isError: false,
};

/**
 * Reads an OpenBetOrder instance plus the connected user's additive fill
 * position (`userFill`, `userMatchedMaker`, `claimed`). OpenBetOrder exposes
 * the same WETH()/USDC()/USDT() allowlist getters as Core and Pool, so
 * `useContractSupportedEvmTokens` works unchanged for order contracts.
 */
export function useOrderData(
  orderAddress: Address | null,
  orderId: bigint | null,
  userAddress?: Address | null,
  chainId?: number,
): OrderDataState {
  const publicClient = usePublicClient(chainId !== undefined ? { chainId } : undefined);
  const [refreshKey, setRefreshKey] = useState(0);
  const [state, setState] = useState<Omit<OrderDataState, "refresh">>(
    EMPTY_ORDER_DATA_STATE,
  );
  const refresh = useCallback(() => setRefreshKey((value) => value + 1), []);

  useEffect(() => {
    let cancelled = false;
    if (!publicClient || !orderAddress || orderId === null) {
      setState(EMPTY_ORDER_DATA_STATE);
      return;
    }
    setState((previous) => ({ ...previous, isLoading: true, isError: false }));
    void (async () => {
      try {
        const raw = await publicClient.readContract({
          address: orderAddress,
          abi: OpenBetOrderABI,
          functionName: "getOrder",
          args: [orderId],
        });
        const order: OrderData = {
          maker: raw.maker,
          token: raw.token,
          resolver: raw.resolver,
          gateSigner: raw.gateSigner,
          totalMakerStake: BigInt(raw.totalMakerStake),
          totalTakerStake: BigInt(raw.totalTakerStake),
          filledTakerStake: BigInt(raw.filledTakerStake),
          matchedMakerStake: BigInt(raw.matchedMakerStake),
          minFillAmount: BigInt(raw.minFillAmount),
          maxFillPerUser: BigInt(raw.maxFillPerUser),
          fillCloseTime: BigInt(raw.fillCloseTime),
          expiry: BigInt(raw.expiry),
          resolveDeadline: BigInt(raw.resolveDeadline),
          status: Number(raw.status),
          finalOutcome: Number(raw.finalOutcome),
          unmatchedWithdrawn: Boolean(raw.unmatchedWithdrawn),
          fillerCount: Number(raw.fillerCount),
          termsHash: raw.termsHash,
          resolverData: raw.resolverData,
        };
        let userFill = 0n;
        let userMatchedMaker = 0n;
        let claimed = false;
        if (userAddress) {
          const [fillRaw, matchedRaw, claimedRaw] = await Promise.all([
            publicClient.readContract({
              address: orderAddress,
              abi: OpenBetOrderABI,
              functionName: "userFill",
              args: [orderId, userAddress],
            }),
            publicClient.readContract({
              address: orderAddress,
              abi: OpenBetOrderABI,
              functionName: "userMatchedMaker",
              args: [orderId, userAddress],
            }),
            publicClient.readContract({
              address: orderAddress,
              abi: OpenBetOrderABI,
              functionName: "claimed",
              args: [orderId, userAddress],
            }),
          ]);
          userFill = BigInt(fillRaw);
          userMatchedMaker = BigInt(matchedRaw);
          claimed = Boolean(claimedRaw);
        }
        if (!cancelled) {
          setState({
            order,
            userFill,
            userMatchedMaker,
            claimed,
            isLoading: false,
            isError: false,
          });
        }
      } catch {
        if (!cancelled) {
          setState({ ...EMPTY_ORDER_DATA_STATE, isError: true });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [publicClient, orderAddress, orderId, userAddress, refreshKey]);

  return { ...state, refresh };
}
