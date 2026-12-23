import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { ed25519 } from "@noble/curves/ed25519";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  getAddress,
  hashTypedData,
  keccak256,
  parseTransaction,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";

// @ts-ignore -- plain ESM Node 22 companion server.
import { createCompanionServer } from "../../scripts/companion-server.mjs";
// @ts-ignore -- plain ESM Node 22 social share card service.
import { formatShareTokenAmount } from "../../scripts/companion/share-card.mjs";
// @ts-ignore -- plain ESM Node 22 keeper.
import {
  KeeperLockError,
  acquireKeeperLock,
  createKeeperMetricsRegistry,
  parseKeeperCliArgs,
  readKeeperLockMetadata,
  runKeeperCycle,
  startKeeperMetricsServer,
  withKeeperLock,
// @ts-ignore -- declaration file is intentionally absent for this plain ESM script.
} from "../../scripts/keeper.mjs";
import {
  createSseHub,
  expandSseMarketKeyAliases,
  matchesFilters,
  // @ts-ignore -- declaration file is intentionally absent for this plain ESM module.
} from "../../scripts/companion/sse-hub.mjs";
// @ts-ignore -- plain ESM Node 22 Solana WS manager.
import { SolanaWsManager, deriveSolanaWsUrl } from "../../scripts/companion/solana-indexer.mjs";
// @ts-ignore -- plain ESM lib.
import * as wire from "../../scripts/lib/solana-wire.mjs";
// @ts-ignore -- plain ESM lib.
import { encodeTermsPayload, utf8ToBytes } from "../../scripts/lib/cid.mjs";
// @ts-ignore -- plain ESM lib.
import {
  AGGREGATOR_V3_ABI,
  IERC1271_ABI,
  OPENBET_CORE_ABI,
  OPENBET_ORDER_ABI,
  OPENBET_POOL_ABI,
  OPTIMISTIC_BOND_RESOLVER_ABI,
// @ts-ignore -- declaration file is intentionally absent for this plain ESM module.
} from "../../scripts/lib/evm-abis.mjs";

/* -------------------------------------------------------------------------- */
/* Shared fixtures                                                            */
/* -------------------------------------------------------------------------- */

const CORE = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const POOL = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512";
const SOCIAL = "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0";
const CHAINLINK = "0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9";
const OPTIMISTIC = "0x0dc913e7e2a0e4a3c0e1e2c1e7e0f3a9d1b2c3d4";
const ORDER = "0x1234567890abcdef1234567890abcdef12345678";
const NATIVE_ROUTER = "0xabcdef1234567890abcdef1234567890abcdef12";
const TOKEN = "0xdc64a140aa3e981100a9beca4e685f962f0cf6c9";
const FEED = "0xa513e6e4b8f2a923d98304ec87f64353c4d5c853";
const ZERO = "0x0000000000000000000000000000000000000000";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const MAGIC_RETURN = `0x1626ba7e${"0".repeat(56)}`;

const tempDirs: string[] = [];
const activeCompanions: Array<{ stop: () => Promise<void> }> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbet-companion-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeCompanions.length > 0) {
    const companion = activeCompanions.pop();
    if (companion) await companion.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startCompanion(options: Record<string, any>) {
  const companion = createCompanionServer({ dbPath: ":memory:", rateLimit: false, ...options });
  activeCompanions.push(companion);
  const port = await companion.start();
  return { companion, baseUrl: `http://127.0.0.1:${port}` };
}

async function jsonRequest(url: string, init?: RequestInit) {
  const response = await fetch(url, init);
  let body: any = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body, headers: response.headers };
}

function evmDeploymentRegistry() {
  return {
    31337: {
      chainId: 31337,
      contracts: {
        core: CORE,
        pool: POOL,
        socialMultisigResolver: SOCIAL,
        chainlinkPriceResolver: CHAINLINK,
        optimisticBondResolver: OPTIMISTIC,
      },
    },
  };
}

function encodeOptimisticResolverData({
  arbiters,
  bondAmount = 500n,
  challengeWindow = 3600n,
  settlementBuffer = 3600n,
  arbiterThreshold = 1,
  allowEarlyPropose = true,
  forbidStakedArbiter = false,
} = {} as any): string {
  const list = arbiters ?? [OPTIMISTIC_ACCOUNT.address];
  return encodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          { name: "bondAmount", type: "uint256" },
          { name: "challengeWindow", type: "uint64" },
          { name: "settlementBuffer", type: "uint64" },
          { name: "arbiters", type: "address[]" },
          { name: "arbiterThreshold", type: "uint8" },
          { name: "allowEarlyPropose", type: "bool" },
          { name: "forbidStakedArbiter", type: "bool" },
        ],
      },
    ] as any,
    [
      {
        bondAmount,
        challengeWindow,
        settlementBuffer,
        arbiters: list,
        arbiterThreshold,
        allowEarlyPropose,
        forbidStakedArbiter,
      },
    ] as any,
  ) as string;
}

function encodeSocialResolverData({ witnesses, threshold = 1 } = {} as any): string {
  return encodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          { name: "witnesses", type: "address[]" },
          { name: "threshold", type: "uint8" },
          { name: "allowEarlyResolve", type: "bool" },
          { name: "forbidStakedWitness", type: "bool" },
        ],
      },
    ] as any,
    [
      {
        witnesses: witnesses ?? [OPTIMISTIC_ACCOUNT.address],
        threshold,
        allowEarlyResolve: true,
        forbidStakedWitness: false,
      },
    ] as any,
  ) as string;
}

function encodeChainlinkResolverData({
  priceFeed = FEED,
  targetPrice = 100_00000000n,
  mode = 2,
  maxStaleness = 120n,
  touchChallengeWindow = 3600n,
} = {} as any): string {
  return encodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          { name: "priceFeed", type: "address" },
          { name: "targetPrice", type: "int256" },
          { name: "mode", type: "uint8" },
          { name: "maxStaleness", type: "uint64" },
          { name: "touchChallengeWindow", type: "uint64" },
        ],
      },
    ] as any,
    [
      {
        priceFeed,
        targetPrice,
        mode,
        maxStaleness,
        touchChallengeWindow,
      },
    ] as any,
  ) as string;
}

const OPTIMISTIC_ACCOUNT = privateKeyToAccount(
  `0x${"11".repeat(32)}`,
);
const OTHER_ACCOUNT = privateKeyToAccount(`0x${"22".repeat(32)}`);
const THIRD_ACCOUNT = privateKeyToAccount(`0x${"33".repeat(32)}`);

function makeBet(overrides: Record<string, any> = {}) {
  return {
    maker: OPTIMISTIC_ACCOUNT.address,
    taker: OTHER_ACCOUNT.address,
    token: TOKEN,
    resolver: OPTIMISTIC,
    makerStake: 100n,
    takerStake: 200n,
    acceptDeadline: 1000n,
    lockedAt: 1100n,
    expiry: 2000n,
    resolveDeadline: 5000n,
    status: 2,
    finalOutcome: 0,
    termsHash: `0x${"aa".repeat(32)}`,
    resolverData: encodeOptimisticResolverData(),
    ...overrides,
  };
}

function makePool(overrides: Record<string, any> = {}) {
  return {
    creator: OPTIMISTIC_ACCOUNT.address,
    token: TOKEN,
    resolver: OPTIMISTIC,
    gateSigner: ZERO,
    bettingCloseTime: 1100n,
    expiry: 2000n,
    resolveDeadline: 5000n,
    numOutcomes: 2,
    activeOutcomesCount: 2,
    finalOutcome: 0,
    status: 1,
    maxStakePerUser: 0n,
    totalPool: 300n,
    termsHash: `0x${"bb".repeat(32)}`,
    resolverData: encodeOptimisticResolverData(),
    ...overrides,
  };
}

function makeProposal(overrides: Record<string, any> = {}) {
  return {
    marketKind: 1,
    status: 1,
    proposedOutcome: 1,
    finalOutcome: 0,
    refundBothBonds: false,
    proposerClaimed: false,
    challengerClaimed: false,
    token: TOKEN,
    proposer: OPTIMISTIC_ACCOUNT.address,
    challenger: ZERO,
    bondAmount: 500n,
    observationStart: 1100n,
    proposedAt: 1200n,
    challengeDeadline: 1500n,
    resolveDeadline: 5000n,
    ...overrides,
  };
}

function betTuple(bet: any) {
  return [
    bet.maker,
    bet.taker,
    bet.token,
    bet.resolver,
    bet.makerStake,
    bet.takerStake,
    bet.acceptDeadline,
    bet.lockedAt,
    bet.expiry,
    bet.resolveDeadline,
    bet.status,
    bet.finalOutcome,
    bet.termsHash,
    bet.resolverData,
  ];
}

function poolTuple(pool: any) {
  return [
    pool.creator,
    pool.token,
    pool.resolver,
    pool.gateSigner,
    pool.bettingCloseTime,
    pool.expiry,
    pool.resolveDeadline,
    pool.numOutcomes,
    pool.activeOutcomesCount,
    pool.finalOutcome,
    pool.status,
    pool.maxStakePerUser,
    pool.totalPool,
    pool.termsHash,
    pool.resolverData,
  ];
}

function makeOrder(overrides: Record<string, any> = {}) {
  return {
    maker: OPTIMISTIC_ACCOUNT.address,
    token: TOKEN,
    resolver: OPTIMISTIC,
    gateSigner: OPTIMISTIC_ACCOUNT.address,
    totalMakerStake: 300n,
    totalTakerStake: 700n,
    filledTakerStake: 200n,
    matchedMakerStake: 400n,
    minFillAmount: 50n,
    maxFillPerUser: 250n,
    fillCloseTime: 1100n,
    expiry: 2000n,
    resolveDeadline: 5000n,
    status: 1,
    finalOutcome: 0,
    unmatchedWithdrawn: false,
    fillerCount: 1,
    termsHash: `0x${"cc".repeat(32)}`,
    resolverData: encodeOptimisticResolverData(),
    ...overrides,
  };
}

function orderTuple(order: any) {
  return [
    order.maker,
    order.token,
    order.resolver,
    order.gateSigner,
    order.totalMakerStake,
    order.totalTakerStake,
    order.filledTakerStake,
    order.matchedMakerStake,
    order.minFillAmount,
    order.maxFillPerUser,
    order.fillCloseTime,
    order.expiry,
    order.resolveDeadline,
    order.status,
    order.finalOutcome,
    order.unmatchedWithdrawn,
    order.fillerCount,
    order.termsHash,
    order.resolverData,
  ];
}

function proposalTuple(proposal: any) {
  return [
    proposal.marketKind,
    proposal.status,
    proposal.proposedOutcome,
    proposal.finalOutcome,
    proposal.refundBothBonds,
    proposal.proposerClaimed,
    proposal.challengerClaimed,
    proposal.token,
    proposal.proposer,
    proposal.challenger,
    proposal.bondAmount,
    proposal.observationStart,
    proposal.proposedAt,
    proposal.challengeDeadline,
    proposal.resolveDeadline,
  ];
}

interface EvmMockOptions {
  nextBetId?: bigint;
  nextPoolId?: bigint;
  nextOrderId?: bigint;
  bets?: Record<string, any>;
  pools?: Record<string, any>;
  orders?: Record<string, any>;
  orderAddress?: string;
  orderFills?: Record<string, Record<string, { fillAmount?: bigint; matchedMaker?: bigint; claimed?: boolean }>>;
  proposals?: Record<string, any>;
  claimed?: Record<string, boolean>;
  poolBettors?: Record<string, Array<{ bettor: string; outcomes: number[] }>>;
  poolUserStakes?: Record<string, Record<string, { total: bigint; outcomes: Record<number, bigint>; claimed?: boolean }>>;
  rounds?: Record<string, [bigint, bigint, bigint, bigint, bigint]>;
  rpcErrorRoundIds?: string[];
  revertSimulation?: boolean;
  erc1271?: Record<string, { hasCode?: boolean; magic?: boolean; raw?: string }>;
  blockTimestamp?: bigint;
  failProgramRpc?: boolean;
  onCall?: (method: string, decoded: { functionName: string; args: any } | null, req: any) => any;
}

function createEvmMock(options: EvmMockOptions = {}) {
  const state = {
    nextBetId: options.nextBetId ?? 1n,
    nextPoolId: options.nextPoolId ?? 1n,
    nextOrderId: options.nextOrderId ?? 1n,
    bets: options.bets ?? {},
    pools: options.pools ?? {},
    orders: options.orders ?? {},
    orderAddress: options.orderAddress ? options.orderAddress.toLowerCase() : null,
    orderFills: options.orderFills ?? {},
    proposals: options.proposals ?? {},
    claimed: options.claimed ?? {},
    poolBettors: options.poolBettors ?? {},
    poolUserStakes: options.poolUserStakes ?? {},
    rounds: options.rounds ?? {},
    rpcErrorRoundIds: new Set(options.rpcErrorRoundIds ?? []),
    revertSimulation: options.revertSimulation ?? false,
    erc1271: Object.fromEntries(
      Object.entries(options.erc1271 ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    ),
    blockTimestamp: options.blockTimestamp ?? 200n,
    failProgramRpc: options.failProgramRpc ?? false,
    calls: [] as Array<{ method: string; to?: string; functionName?: string; args?: any }>,
  };

  function decodeAnyCall(data: string) {
    for (const abi of [
      OPENBET_CORE_ABI,
      OPENBET_POOL_ABI,
      OPENBET_ORDER_ABI,
      OPTIMISTIC_BOND_RESOLVER_ABI,
      AGGREGATOR_V3_ABI,
      IERC1271_ABI,
    ]) {
      try {
        const decoded = decodeFunctionData({ abi, data: data as any });
        return { abi, functionName: decoded.functionName as string, args: decoded.args as any };
      } catch {
        // Try next ABI.
      }
    }
    return null;
  }

  const betPlacedTopic = keccak256(
    utf8ToBytes("BetPlaced(uint256,address,uint8,uint256,uint256,uint256)"),
  );

  const fetchImpl = async (_url: string, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body ?? "{}"));
    const { method, params = [] } = request;
    const respond = (result: any) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const respondError = (code: number, message: string) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code, message } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    if (method === "eth_getBlockByNumber") {
      return respond({ timestamp: `0x${state.blockTimestamp.toString(16)}` });
    }
    if (method === "eth_chainId") {
      return respond({ result: "0x7a69" });
    }
    if (method === "eth_getCode") {
      const address = String(params[0]).toLowerCase();
      const entry = state.erc1271[address];
      return respond(entry?.hasCode === false ? "0x" : entry ? "0x60006000" : "0x");
    }
    if (method === "eth_getLogs") {
      const logs: any[] = [];
      for (const [poolId, entries] of Object.entries(state.poolBettors)) {
        for (const entry of entries) {
          for (const outcomeId of entry.outcomes) {
            logs.push({
              address: POOL,
              topics: [
                betPlacedTopic,
                `0x${BigInt(poolId).toString(16).padStart(64, "0")}`,
                `0x${"0".repeat(24)}${entry.bettor.toLowerCase().slice(2)}`,
                `0x${BigInt(outcomeId).toString(16).padStart(64, "0")}`,
              ],
              data: "0x",
            });
          }
        }
      }
      return respond(logs);
    }
    if (method === "eth_sendRawTransaction") {
      state.calls.push({ method, functionName: "eth_sendRawTransaction" });
      return respond(`0x${"ab".repeat(32)}`);
    }
    if (method === "eth_getTransactionCount") return respond("0x1");
    if (method === "eth_estimateGas") return respond("0x5208");
    if (method === "eth_gasPrice") return respond("0x3b9aca00");

    if (method === "eth_call") {
      const transaction = params[0] ?? {};
      const to = String(transaction.to ?? "").toLowerCase();
      const data = String(transaction.data ?? "0x");
      const decoded = decodeAnyCall(data);
      if (!decoded) return respondError(-32601, "unknown call data");
      state.calls.push({ method, to, functionName: decoded.functionName, args: decoded.args });

      if (options.onCall) {
        const override = options.onCall(method, decoded, request);
        if (override !== undefined) return respond(override);
      }

      if (to === CORE.toLowerCase()) {
        if (decoded.functionName === "nextBetId") {
          return respond(encodeFunctionResult({ abi: OPENBET_CORE_ABI, functionName: "nextBetId", result: state.nextBetId }));
        }
        if (decoded.functionName === "getBet") {
          const id = String((decoded.args as any[])[0]);
          const bet = state.bets[id];
          if (!bet) return respondError(-32000, "execution reverted");
          return respond(encodeFunctionResult({ abi: OPENBET_CORE_ABI, functionName: "getBet", result: betTuple(bet) as any }));
        }
        if (decoded.functionName === "claimed") {
          const [id, account] = decoded.args as any[];
          const key = `${CORE.toLowerCase()}:${String(id)}:${String(account).toLowerCase()}`;
          return respond(
            encodeFunctionResult({
              abi: OPENBET_CORE_ABI,
              functionName: "claimed",
              result: Boolean(state.claimed[key] ?? state.claimed[`${String(id)}:${String(account).toLowerCase()}`]),
            }),
          );
        }
        if (decoded.functionName === "resolve" || decoded.functionName === "triggerTimeoutVoid") {
          if (state.revertSimulation) return respondError(3, "execution reverted: simulation");
          return respond("0x");
        }
      }

      if (to === POOL.toLowerCase()) {
        if (decoded.functionName === "nextPoolId") {
          return respond(encodeFunctionResult({ abi: OPENBET_POOL_ABI, functionName: "nextPoolId", result: state.nextPoolId }));
        }
        if (decoded.functionName === "getPool") {
          const id = String((decoded.args as any[])[0]);
          const pool = state.pools[id];
          if (!pool) return respondError(-32000, "execution reverted");
          return respond(encodeFunctionResult({ abi: OPENBET_POOL_ABI, functionName: "getPool", result: poolTuple(pool) as any }));
        }
        if (decoded.functionName === "claimed") {
          const [id, account] = decoded.args as any[];
          const key = `${POOL.toLowerCase()}:${String(id)}:${String(account).toLowerCase()}`;
          return respond(
            encodeFunctionResult({
              abi: OPENBET_POOL_ABI,
              functionName: "claimed",
              result: Boolean(state.claimed[key] ?? state.claimed[`${String(id)}:${String(account).toLowerCase()}`]),
            }),
          );
        }
        if (decoded.functionName === "userTotalStake") {
          const [id, account] = decoded.args as any[];
          const entry = state.poolUserStakes[String(id)]?.[String(account).toLowerCase()];
          return respond(
            encodeFunctionResult({
              abi: OPENBET_POOL_ABI,
              functionName: "userTotalStake",
              result: entry?.total ?? 0n,
            }),
          );
        }
        if (decoded.functionName === "userOutcomeStake") {
          const [id, outcomeId, account] = decoded.args as any[];
          const entry = state.poolUserStakes[String(id)]?.[String(account).toLowerCase()];
          return respond(
            encodeFunctionResult({
              abi: OPENBET_POOL_ABI,
              functionName: "userOutcomeStake",
              result: entry?.outcomes[Number(outcomeId)] ?? 0n,
            }),
          );
        }
        if (
          decoded.functionName === "resolve" ||
          decoded.functionName === "triggerTimeoutVoid" ||
          decoded.functionName === "voidUnmatchedPool"
        ) {
          if (state.revertSimulation) return respondError(3, "execution reverted: simulation");
          return respond("0x");
        }
      }

      if (state.orderAddress && to === state.orderAddress) {
        if (decoded.functionName === "nextOrderId") {
          return respond(
            encodeFunctionResult({
              abi: OPENBET_ORDER_ABI,
              functionName: "nextOrderId",
              result: state.nextOrderId,
            }),
          );
        }
        if (decoded.functionName === "getOrder") {
          const id = String((decoded.args as any[])[0]);
          const order = state.orders[id];
          if (!order) return respondError(-32000, "execution reverted");
          return respond(
            encodeFunctionResult({
              abi: OPENBET_ORDER_ABI,
              functionName: "getOrder",
              result: orderTuple(order) as any,
            }),
          );
        }
        if (decoded.functionName === "userFill") {
          const [id, user] = decoded.args as any[];
          const entry = state.orderFills[String(id)]?.[String(user).toLowerCase()];
          return respond(
            encodeFunctionResult({
              abi: OPENBET_ORDER_ABI,
              functionName: "userFill",
              result: entry?.fillAmount ?? 0n,
            }),
          );
        }
        if (decoded.functionName === "userMatchedMaker") {
          const [id, user] = decoded.args as any[];
          const entry = state.orderFills[String(id)]?.[String(user).toLowerCase()];
          return respond(
            encodeFunctionResult({
              abi: OPENBET_ORDER_ABI,
              functionName: "userMatchedMaker",
              result: entry?.matchedMaker ?? 0n,
            }),
          );
        }
        if (decoded.functionName === "claimed") {
          const [id, account] = decoded.args as any[];
          const entry = state.orderFills[String(id)]?.[String(account).toLowerCase()];
          const key = `${state.orderAddress}:${String(id)}:${String(account).toLowerCase()}`;
          return respond(
            encodeFunctionResult({
              abi: OPENBET_ORDER_ABI,
              functionName: "claimed",
              result: Boolean(entry?.claimed ?? state.claimed[key] ?? state.claimed[`${String(id)}:${String(account).toLowerCase()}`]),
            }),
          );
        }
        if (decoded.functionName === "hasStake") {
          const [id, account] = decoded.args as any[];
          const entry = state.orderFills[String(id)]?.[String(account).toLowerCase()];
          return respond(
            encodeFunctionResult({
              abi: OPENBET_ORDER_ABI,
              functionName: "hasStake",
              result: Boolean(entry && (entry.fillAmount ?? 0n) > 0n),
            }),
          );
        }
        if (
          decoded.functionName === "voidUnmatchedOrder" ||
          decoded.functionName === "resolve" ||
          decoded.functionName === "triggerTimeoutVoid"
        ) {
          if (state.revertSimulation) return respondError(3, "execution reverted: simulation");
          return respond("0x");
        }
      }

      if (to === OPTIMISTIC.toLowerCase() || decoded.functionName === "getProposal") {
        if (decoded.functionName === "getProposal") {
          const [core, marketId] = decoded.args as any[];
          const key = `${String(core).toLowerCase()}:${String(marketId)}`;
          const proposal = state.proposals[key];
          if (!proposal) {
            return respond(
              encodeFunctionResult({
                abi: OPTIMISTIC_BOND_RESOLVER_ABI,
                functionName: "getProposal",
                result: proposalTuple(makeProposal({ status: 0, proposedOutcome: 0 })) as any,
              }),
            );
          }
          return respond(
            encodeFunctionResult({
              abi: OPTIMISTIC_BOND_RESOLVER_ABI,
              functionName: "getProposal",
              result: proposalTuple(proposal) as any,
            }),
          );
        }
      }

      if (decoded.functionName === "latestRoundData") {
        const ids = Object.keys(state.rounds)
          .map((key) => BigInt(key))
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        if (ids.length === 0) return respondError(-32000, "execution reverted");
        const latest = state.rounds[ids[ids.length - 1].toString()];
        return respond(
          encodeFunctionResult({
            abi: AGGREGATOR_V3_ABI,
            functionName: "latestRoundData",
            result: latest as any,
          }),
        );
      }
      if (decoded.functionName === "getRoundData") {
        const id = (decoded.args as any[])[0];
        if (state.rpcErrorRoundIds.has(String(id))) {
          return respondError(-32603, "internal error");
        }
        const round = state.rounds[String(id)];
        if (!round) return respondError(-32000, "execution reverted");
        return respond(
          encodeFunctionResult({
            abi: AGGREGATOR_V3_ABI,
            functionName: "getRoundData",
            result: round as any,
          }),
        );
      }
      if (decoded.functionName === "isValidSignature") {
        const entry = state.erc1271[to];
        if (!entry) return respond(`0x${"0".repeat(64)}`);
        if (entry.raw) return respond(entry.raw);
        return respond(entry.magic ? MAGIC_RETURN : `0x${"0".repeat(64)}`);
      }
    }

    return respondError(-32601, `unsupported mock method ${method}`);
  };

  return { fetchImpl, state };
}

/* -------------------------------------------------------------------------- */
/* Solana mock + account encoders                                             */
/* -------------------------------------------------------------------------- */

function makeSolanaKey(seedByte: number) {
  const seed = new Uint8Array(32).fill(seedByte);
  const pubkey = wire.bytesToPubkey(ed25519.getPublicKey(seed));
  return { seed, pubkey };
}

function u8(value: number) {
  return new Uint8Array([value]);
}

function boolByte(value: boolean) {
  return new Uint8Array([value ? 1 : 0]);
}

function encodeBetAccountForTest({
  maker,
  taker = SYSTEM_PROGRAM,
  mint,
  vault = SYSTEM_PROGRAM,
  status = "Locked",
  finalOutcome = "Void",
  betSeed = 1n,
  createdSlot = 100n,
  createdAt = 1000n,
  makerStake = 100n,
  takerStake = 200n,
  acceptDeadline = 1100n,
  lockedAt = 1200n,
  expiry = 2000n,
  resolveDeadline = 5000n,
  resolver,
  makerClaimed = false,
  takerClaimed = false,
}: any): Uint8Array {
  return wire.concatBytes([
    wire.BET_DISCRIMINATOR,
    u8(255),
    u8(254),
    u8(253),
    u8(wire.BET_STATUS_CODES[status]),
    u8(wire.BET_OUTCOME_CODES[finalOutcome]),
    boolByte(makerClaimed),
    boolByte(takerClaimed),
    wire.encodeU64LE(betSeed),
    wire.encodeU64LE(createdSlot),
    wire.encodeI64LE(createdAt),
    wire.pubkeyToBytes(maker),
    wire.pubkeyToBytes(taker),
    wire.pubkeyToBytes(mint),
    wire.pubkeyToBytes(vault),
    wire.encodeU64LE(makerStake),
    wire.encodeU64LE(takerStake),
    wire.encodeI64LE(acceptDeadline),
    wire.encodeI64LE(lockedAt),
    wire.encodeI64LE(expiry),
    wire.encodeI64LE(resolveDeadline),
    new Uint8Array(32).fill(0xaa),
    u8(255),
    wire.encodeI64LE(0n),
    u8(255),
    wire.encodeI64LE(0n),
    wire.encodeResolverSpec(resolver),
  ]);
}

function encodePoolAccountForTest({
  creator,
  mint,
  gateSigner = SYSTEM_PROGRAM,
  status = "Open",
  numOutcomes = 2,
  activeOutcomesCount = 2,
  finalOutcome = 0,
  poolSeed = 1n,
  createdSlot = 100n,
  createdAt = 1000n,
  bettingCloseTime = 1100n,
  expiry = 2000n,
  resolveDeadline = 5000n,
  maxStakePerUser = 0n,
  totalPool = 300n,
  outcomePools = [100n, 200n],
  resolver,
}: any): Uint8Array {
  const pools = Array.from({ length: 32 }, (_, index) => outcomePools[index] ?? 0n);
  return wire.concatBytes([
    wire.POOL_DISCRIMINATOR,
    u8(255),
    u8(254),
    u8(253),
    u8(wire.POOL_STATUS_CODES[status]),
    u8(numOutcomes),
    u8(activeOutcomesCount),
    u8(finalOutcome),
    wire.encodeU64LE(poolSeed),
    wire.encodeU64LE(createdSlot),
    wire.encodeI64LE(createdAt),
    wire.pubkeyToBytes(creator),
    wire.pubkeyToBytes(mint),
    wire.pubkeyToBytes(SYSTEM_PROGRAM),
    wire.pubkeyToBytes(gateSigner),
    wire.encodeI64LE(bettingCloseTime),
    wire.encodeI64LE(expiry),
    wire.encodeI64LE(resolveDeadline),
    wire.encodeU64LE(maxStakePerUser),
    wire.encodeU64LE(totalPool),
    ...pools.map((value) => wire.encodeU64LE(value)),
    new Uint8Array(32).fill(0xbb),
    wire.encodeResolverSpec(resolver),
  ]);
}

function encodePoolPositionForTest({
  pool,
  bettor,
  claimed = false,
  totalStake = 100n,
  outcomeStakes = [100n, 0n],
}: any): Uint8Array {
  const stakes = Array.from({ length: 32 }, (_, index) => outcomeStakes[index] ?? 0n);
  return wire.concatBytes([
    wire.POOL_POSITION_DISCRIMINATOR,
    u8(255),
    boolByte(claimed),
    wire.pubkeyToBytes(pool),
    wire.pubkeyToBytes(bettor),
    wire.encodeU64LE(totalStake),
    ...stakes.map((value) => wire.encodeU64LE(value)),
  ]);
}

function encodeOrderAccountForTest({
  maker,
  mint,
  vault = SYSTEM_PROGRAM,
  gateSigner = SYSTEM_PROGRAM,
  status = "Open",
  finalOutcome = "Void",
  makerClaimed = false,
  unmatchedWithdrawn = false,
  fillerCount = 1,
  orderSeed = 1n,
  createdSlot = 100n,
  createdAt = 1000n,
  totalMakerStake = 300n,
  totalTakerStake = 700n,
  filledTakerStake = 100n,
  matchedMakerStake = 42n,
  claimedFillerStake = 0n,
  minFillAmount = 50n,
  maxFillPerUser = 250n,
  fillCloseTime = 1100n,
  expiry = 2000n,
  resolveDeadline = 5000n,
  resolver,
}: any): Uint8Array {
  return wire.concatBytes([
    wire.ORDER_DISCRIMINATOR,
    u8(255),
    u8(254),
    u8(253),
    u8(wire.ORDER_STATUS_CODES[status]),
    u8(wire.ORDER_OUTCOME_CODES[finalOutcome]),
    boolByte(makerClaimed),
    boolByte(unmatchedWithdrawn),
    wire.encodeU32LE(fillerCount),
    wire.encodeU64LE(orderSeed),
    wire.encodeU64LE(createdSlot),
    wire.encodeI64LE(createdAt),
    wire.pubkeyToBytes(maker),
    wire.pubkeyToBytes(mint),
    wire.pubkeyToBytes(vault),
    wire.pubkeyToBytes(gateSigner),
    wire.encodeU64LE(totalMakerStake),
    wire.encodeU64LE(totalTakerStake),
    wire.encodeU64LE(filledTakerStake),
    wire.encodeU64LE(matchedMakerStake),
    wire.encodeU64LE(claimedFillerStake),
    wire.encodeU64LE(minFillAmount),
    wire.encodeU64LE(maxFillPerUser),
    wire.encodeI64LE(fillCloseTime),
    wire.encodeI64LE(expiry),
    wire.encodeI64LE(resolveDeadline),
    new Uint8Array(32).fill(0xcc),
    wire.encodeResolverSpec(resolver),
  ]);
}

function encodeOrderFillAccountForTest({
  order,
  filler,
  claimed = false,
  takerStake = 100n,
  matchedMakerStake = 42n,
}: any): Uint8Array {
  return wire.concatBytes([
    wire.ORDER_FILL_DISCRIMINATOR,
    u8(255),
    boolByte(claimed),
    wire.pubkeyToBytes(order),
    wire.pubkeyToBytes(filler),
    wire.encodeU64LE(takerStake),
    wire.encodeU64LE(matchedMakerStake),
  ]);
}

function encodeVoteTallyForTest({
  marketKind = "Pool",
  outcome = 1,
  payer,
  market,
  seenMask = 3,
}: any): Uint8Array {
  return wire.concatBytes([
    wire.VOTE_TALLY_DISCRIMINATOR,
    u8(255),
    u8(wire.MARKET_KIND_CODES[marketKind]),
    u8(outcome),
    wire.pubkeyToBytes(payer),
    wire.pubkeyToBytes(market),
    wire.encodeU32LE(seenMask),
  ]);
}

function encodeOptimisticStateForTest({
  marketKind = "Core",
  status = "Proposed",
  proposedOutcome = 1,
  finalOutcome = 0,
  refundBothBonds = false,
  proposerClaimed = false,
  challengerClaimed = false,
  market,
  proposer,
  challenger = SYSTEM_PROGRAM,
  bondAmount = 500n,
  proposedAt = 1200n,
  challengeDeadline = 1500n,
}: any): Uint8Array {
  const out = wire.concatBytes([
    wire.OPTIMISTIC_STATE_DISCRIMINATOR,
    u8(253),
    u8(254),
    u8(255),
    u8(wire.MARKET_KIND_CODES[marketKind]),
    u8(wire.OPTIMISTIC_STATUS_CODES[status]),
    u8(proposedOutcome),
    u8(finalOutcome),
    boolByte(refundBothBonds),
    boolByte(proposerClaimed),
    boolByte(challengerClaimed),
    u8(0),
    wire.pubkeyToBytes(market),
    wire.pubkeyToBytes(proposer),
    wire.pubkeyToBytes(challenger),
    wire.encodeU64LE(bondAmount),
    wire.encodeI64LE(proposedAt),
    wire.encodeI64LE(challengeDeadline),
  ]);
  return out;
}

function encodeOptimisticTallyForTest({
  marketKind = "Core",
  rulingOutcome = 1,
  refundBothBonds = false,
  payer,
  market,
  seenMask = 1,
}: any): Uint8Array {
  return wire.concatBytes([
    wire.OPTIMISTIC_TALLY_DISCRIMINATOR,
    u8(252),
    u8(wire.MARKET_KIND_CODES[marketKind]),
    u8(rulingOutcome),
    boolByte(refundBothBonds),
    wire.pubkeyToBytes(payer),
    wire.pubkeyToBytes(market),
    wire.encodeU32LE(seenMask),
  ]);
}

function encodePriceUpdateForTest({
  writeAuthority = SYSTEM_PROGRAM,
  feedIdHex,
  price,
  conf = 1n,
  expo = -8,
  publishTime,
  prevPublishTime,
  emaPrice = price,
  emaConf = conf,
  postedSlot = 1n,
  verificationTag = 1,
}: any): Uint8Array {
  const feedBytes = wire.hexToBytes(feedIdHex ?? `0x${"42".repeat(32)}`);
  return wire.concatBytes([
    wire.PRICE_UPDATE_V2_DISCRIMINATOR,
    wire.pubkeyToBytes(writeAuthority),
    u8(verificationTag),
    feedBytes,
    wire.encodeI64LE(price),
    wire.encodeU64LE(conf),
    wire.encodeI32LE(expo),
    wire.encodeI64LE(publishTime),
    wire.encodeI64LE(prevPublishTime),
    wire.encodeI64LE(emaPrice),
    wire.encodeU64LE(emaConf),
    wire.encodeU64LE(postedSlot),
  ]);
}

function solanaClockData(timestamp: bigint): Uint8Array {
  return wire.concatBytes([
    wire.encodeU64LE(1n),
    wire.encodeI64LE(0n),
    wire.encodeU64LE(1n),
    wire.encodeU64LE(1n),
    wire.encodeI64LE(timestamp),
  ]);
}

interface SolanaMockOptions {
  programId: string;
  accounts?: Array<{ pubkey: string; data: Uint8Array; lamports?: bigint; owner?: string }>;
  oracleAccounts?: Array<{ pubkey: string; data: Uint8Array; owner?: string }>;
  clockTimestamp?: bigint;
  failProgramAccounts?: boolean;
}

function createSolanaMock(options: SolanaMockOptions) {
  const state = {
    programId: options.programId,
    accounts: [...(options.accounts ?? [])],
    oracleAccounts: [...(options.oracleAccounts ?? [])],
    clockTimestamp: options.clockTimestamp ?? 200n,
    failProgramAccounts: options.failProgramAccounts ?? false,
    calls: [] as Array<{ method: string; params: any }>,
  };

  const toEntry = (item: { pubkey: string; data: Uint8Array; lamports?: bigint; owner?: string }) => ({
    pubkey: item.pubkey,
    account: {
      data: [Buffer.from(item.data).toString("base64"), "base64"],
      owner: item.owner ?? state.programId,
      lamports: Number(item.lamports ?? 1_000_000n),
      executable: false,
      rentEpoch: 0,
    },
  });

  const fetchImpl = async (_url: string, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body ?? "{}"));
    const { method, params = [] } = request;
    state.calls.push({ method, params });
    const respond = (result: any) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const respondError = (code: number, message: string) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code, message } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    if (method === "getProgramAccounts") {
      const programId = String(params[0]);
      if (state.failProgramAccounts) {
        throw new Error("mock solana rpc failure");
      }
      if (programId === wire.PYTH_RECEIVER_PROGRAM_ID) {
        return respond(state.oracleAccounts.map(toEntry));
      }
      return respond(state.accounts.map(toEntry));
    }
    if (method === "getAccountInfo") {
      const pubkey = String(params[0]);
      if (pubkey === wire.SYSVAR_CLOCK_ID) {
        return respond({
          value: toEntry({ pubkey, data: solanaClockData(state.clockTimestamp), owner: SYSTEM_PROGRAM }).account,
        });
      }
      const all = [...state.accounts, ...state.oracleAccounts];
      const found = all.find((entry) => entry.pubkey === pubkey);
      return respond({ value: found ? toEntry(found).account : null });
    }
    if (method === "getLatestBlockhash") {
      return respond({
        value: {
          blockhash: wire.bytesToPubkey(new Uint8Array(32).fill(9)),
          lastValidBlockHeight: 1000,
        },
      });
    }
    if (method === "sendTransaction") {
      return respond(wire.encodeBase58(new Uint8Array(64).fill(7)));
    }
    return respondError(-32601, `unsupported mock solana method ${method}`);
  };

  return { fetchImpl, state, toEntry };
}

function solanaAccountEntry(pubkey: string, data: Uint8Array, lamports = 1_000_000n) {
  return { pubkey, data, lamports };
}

/* -------------------------------------------------------------------------- */
/* Typed-data signing helpers                                                 */
/* -------------------------------------------------------------------------- */

async function signEvmMutual({
  account,
  chainId,
  core,
  betId,
  outcome,
  deadline,
}: {
  account: any;
  chainId: number;
  core: string;
  betId: bigint;
  outcome: number;
  deadline: bigint;
}) {
  const domain = {
    name: "OpenBetCore",
    version: "1",
    chainId,
    verifyingContract: getAddress(core),
  } as const;
  const types = {
    MutualResolve: [
      { name: "betId", type: "uint256" },
      { name: "outcome", type: "uint8" },
      { name: "deadline", type: "uint256" },
    ],
  } as const;
  const message = { betId, outcome, deadline } as const;
  const signature = await account.signTypedData({
    domain,
    types,
    primaryType: "MutualResolve",
    message,
  } as any);
  return signature as string;
}

async function signEvmPoolInvite({
  account,
  chainId,
  pool,
  poolId,
  bettor,
  deadline,
}: {
  account: any;
  chainId: number;
  pool: string;
  poolId: bigint;
  bettor: string;
  deadline: bigint;
}) {
  const domain = {
    name: "OpenBetPool",
    version: "1",
    chainId,
    verifyingContract: getAddress(pool),
  } as const;
  const types = {
    PoolInvite: [
      { name: "poolId", type: "uint256" },
      { name: "bettor", type: "address" },
      { name: "deadline", type: "uint256" },
    ],
  } as const;
  const message = { poolId, bettor: getAddress(bettor), deadline } as const;
  return (await account.signTypedData({
    domain,
    types,
    primaryType: "PoolInvite",
    message,
  } as any)) as string;
}

async function signEvmWitnessVote({
  account,
  chainId,
  resolver,
  core,
  marketId,
  outcome,
}: {
  account: any;
  chainId: number;
  resolver: string;
  core: string;
  marketId: bigint;
  outcome: number;
}) {
  const domain = {
    name: "OpenBetSocialMultisigResolver",
    version: "1",
    chainId,
    verifyingContract: getAddress(resolver),
  } as const;
  const types = {
    WitnessVote: [
      { name: "core", type: "address" },
      { name: "marketId", type: "uint256" },
      { name: "outcome", type: "uint8" },
    ],
  } as const;
  const message = { core: getAddress(core), marketId, outcome } as const;
  return (await account.signTypedData({
    domain,
    types,
    primaryType: "WitnessVote",
    message,
  } as any)) as string;
}

async function signEvmArbitrateDispute({
  account,
  chainId,
  resolver,
  core,
  marketId,
  rulingOutcome,
  refundBothBonds,
}: {
  account: any;
  chainId: number;
  resolver: string;
  core: string;
  marketId: bigint;
  rulingOutcome: number;
  refundBothBonds: boolean;
}) {
  const domain = {
    name: "OpenBetOptimisticBondResolver",
    version: "1",
    chainId,
    verifyingContract: getAddress(resolver),
  } as const;
  const types = {
    ArbitrateDispute: [
      { name: "core", type: "address" },
      { name: "marketId", type: "uint256" },
      { name: "rulingOutcome", type: "uint8" },
      { name: "refundBothBonds", type: "bool" },
    ],
  } as const;
  const message = {
    core: getAddress(core),
    marketId,
    rulingOutcome,
    refundBothBonds,
  } as const;
  return (await account.signTypedData({
    domain,
    types,
    primaryType: "ArbitrateDispute",
    message,
  } as any)) as string;
}

function solanaSignature(key: { seed: Uint8Array; pubkey: string }, message: string) {
  const bytes = ed25519.sign(utf8ToBytes(message), key.seed);
  return wire.encodeBase58(bytes);
}

async function signEvmOrderInvite({
  account,
  chainId,
  order,
  orderId,
  filler,
  deadline,
}: {
  account: any;
  chainId: number;
  order: string;
  orderId: bigint;
  filler: string;
  deadline: bigint;
}) {
  const domain = {
    name: "OpenBetOrder",
    version: "1",
    chainId,
    verifyingContract: getAddress(order),
  } as const;
  const types = {
    OrderInvite: [
      { name: "orderId", type: "uint256" },
      { name: "filler", type: "address" },
      { name: "deadline", type: "uint256" },
    ],
  } as const;
  return (await account.signTypedData({
    domain,
    types,
    primaryType: "OrderInvite",
    message: { orderId, filler: getAddress(filler), deadline },
  } as any)) as string;
}

function parsePngChunks(bytes: Uint8Array) {
  const chunks: Array<{ type: string; length: number; data: Uint8Array }> = [];
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
    const length = view.getUint32(0, false);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    chunks.push({ type, length, data });
    offset += 12 + length;
    if (type === "IEND") break;
  }
  return chunks;
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  url: string;
  sent: any[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((event: any) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.closed = true;
    if (this.onclose) this.onclose();
  }

  triggerOpen() {
    if (this.onopen) this.onopen();
  }

  triggerMessage(payload: any) {
    if (this.onmessage) this.onmessage({ data: JSON.stringify(payload) });
  }
}

async function openSse(url: string, headers?: Record<string, string>) {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal, headers });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const readUntil = async (needle: string, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!buffer.includes(needle)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for SSE ${needle}; buffer=${buffer}`);
      const read = await Promise.race([
        reader.read(),
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error(`SSE timeout for ${needle}`)), remaining),
        ),
      ]);
      if (read.done) break;
      buffer += decoder.decode(read.value, { stream: true });
    }
    return buffer;
  };
  return {
    response,
    get buffer() {
      return buffer;
    },
    readUntil,
    close() {
      try {
        controller.abort();
      } catch {
        // Ignore.
      }
      try {
        reader.cancel().catch(() => {});
      } catch {
        // Ignore.
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Companion: terms + health + rate limiting                                  */
/* -------------------------------------------------------------------------- */

describe("companion server", () => {
  it("round-trips canonical terms, computes deterministic CIDv1, rejects tampering/oversize, and redacts RPC headers", async () => {
    const { baseUrl } = await startCompanion({
      evmRpc: {
        31337: "https://rpcuser:rpcpass@mainnet.example.com/v2/secret-api-token?apikey=supersecretkey",
      },
      solanaRpc: {
        localnet: "https://soluser:solpass@sol.example.com/secret-solana-key",
      },
      evmDeployment: evmDeploymentRegistry(),
    });

    const envelope = {
      v: 1 as const,
      title: "Caf\u00e9 \u200b resolution",
      description: "Resolves YES if BTC \u2265 100k",
      outcomes: ["YES", "NO"],
    };
    const encoded = encodeTermsPayload(envelope);
    expect(encoded.termsHash).toBe(keccak256(encoded.canonicalBytes));
    expect(encoded.cidV1).toMatch(/^bafkrei[a-z2-7]{50,}$/);
    expect(encoded.cidV1).toBe(encodeTermsPayload(envelope).cidV1);
    expect(encoded.canonicalJson).not.toContain("\u200b");

    const putRaw = await jsonRequest(`${baseUrl}/v1/terms/${encoded.termsHash}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: encoded.canonicalJson,
    });
    expect(putRaw.status).toBe(200);
    expect(putRaw.body).toEqual({
      ok: true,
      termsHash: encoded.termsHash,
      payload: encoded.payload,
      cidV1: encoded.cidV1,
    });

    const putWrapped = await jsonRequest(`${baseUrl}/v1/terms/${encoded.termsHash}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: encoded.payload }),
    });
    expect(putWrapped.status).toBe(200);
    expect(putWrapped.body.cidV1).toBe(encoded.cidV1);

    const fetched = await jsonRequest(`${baseUrl}/v1/terms/${encoded.termsHash}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body).toMatchObject({
      ok: true,
      termsHash: encoded.termsHash,
      payload: encoded.payload,
      cidV1: encoded.cidV1,
    });

    const tampered = encodeTermsPayload({ ...envelope, title: "Tampered" });
    const mismatch = await jsonRequest(`${baseUrl}/v1/terms/${encoded.termsHash}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: tampered.canonicalJson,
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error).toBe("terms_hash_mismatch");

    const missing = await jsonRequest(`${baseUrl}/v1/terms/0x${"12".repeat(32)}`);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe("not_found");

    const oversizedBody = JSON.stringify({ v: 1, title: "x".repeat(33_000) });
    const oversized = await fetch(`${baseUrl}/v1/terms/${encoded.termsHash}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: oversizedBody,
    });
    expect(oversized.status).toBe(413);

    const health = await jsonRequest(`${baseUrl}/v1/health`);
    expect(health.status).toBe(200);
    expect(health.body.ok).toBe(true);
    const serializedHealth = JSON.stringify(health.body);
    for (const secret of ["rpcuser", "rpcpass", "secret-api-token", "supersecretkey", "soluser", "solpass", "secret-solana-key"]) {
      expect(serializedHealth).not.toContain(secret);
    }
    expect(health.body.evmRpc["31337"]).toContain("mainnet.example.com");
    expect(decodeURIComponent(health.body.evmRpc["31337"])).toContain("redacted");
  });

  it("supports CORS preflight and token-bucket per-IP write rate limiting", async () => {
    const encoded = encodeTermsPayload({ v: 1, title: "Rate limit" });
    const { baseUrl } = await startCompanion({
      rateLimit: { writesPerMinute: 2 },
    });

    const preflight = await fetch(`${baseUrl}/v1/tickets`, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:3000", "Access-Control-Request-Method": "POST" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");

    const first = await jsonRequest(`${baseUrl}/v1/terms/${encoded.termsHash}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: encoded.canonicalJson,
    });
    const second = await jsonRequest(`${baseUrl}/v1/terms/${encoded.termsHash}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: encoded.canonicalJson,
    });
    const third = await jsonRequest(`${baseUrl}/v1/terms/${encoded.termsHash}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: encoded.canonicalJson,
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);
    expect(third.body.error).toBe("rate_limited");
  });

  /* ---------------------------------------------------------------------- */
  /* Tickets                                                                */
  /* ---------------------------------------------------------------------- */

  it("verifies EVM EOA tickets for all 4 kinds and enforces low-s, refund binding, and deadline renewal", async () => {
    const { baseUrl } = await startCompanion({ nowSec: 1_800_000_000 });
    const chainId = 31337;
    const signer = OPTIMISTIC_ACCOUNT;
    const bettor = OTHER_ACCOUNT.address;
    const deadline = 1_900_000_000n;

    const mutualSig = await signEvmMutual({
      account: signer,
      chainId,
      core: CORE,
      betId: 7n,
      outcome: 1,
      deadline,
    });
    const mutualBody = {
      ticketKind: "evm-mutual-resolve",
      chainId,
      core: CORE,
      betId: "7",
      outcome: 1,
      deadline: deadline.toString(),
      signer: signer.address,
      signature: mutualSig,
    };
    const mutual = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(mutualBody),
    });
    expect(mutual.status).toBe(200);
    expect(mutual.body.ok).toBe(true);
    expect(mutual.body.ticket.signer).toBe(signer.address.toLowerCase());
    expect(mutual.body.ticket.signatureScheme).toBe("eoa");
    expect(mutual.body.ticket.intentKey).toBe("1::");

    const inviteSig = await signEvmPoolInvite({
      account: OPTIMISTIC_ACCOUNT,
      chainId,
      pool: POOL,
      poolId: 9n,
      bettor,
      deadline,
    });
    const inviteBody = {
      ticketKind: "evm-pool-invite",
      chainId,
      pool: POOL,
      poolId: "9",
      bettor,
      deadline: deadline.toString(),
      signer: OPTIMISTIC_ACCOUNT.address,
      signature: inviteSig,
    };
    const invite = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(inviteBody),
    });
    expect(invite.status).toBe(200);
    expect(invite.body.ticket.bettor).toBe(bettor.toLowerCase());
    expect(invite.body.ticket.intentKey).toBe(`::${bettor.toLowerCase()}`);

    const witnessSig = await signEvmWitnessVote({
      account: THIRD_ACCOUNT,
      chainId,
      resolver: SOCIAL,
      core: CORE,
      marketId: 7n,
      outcome: 2,
    });
    const witnessBody = {
      ticketKind: "evm-witness-vote",
      chainId,
      resolver: SOCIAL,
      core: CORE,
      marketId: "7",
      outcome: 2,
      signer: THIRD_ACCOUNT.address,
      signature: witnessSig,
    };
    const witness = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(witnessBody),
    });
    expect(witness.status).toBe(200);
    expect(witness.body.ticket.intentKey).toBe("2::");

    const optimisticSig = await signEvmArbitrateDispute({
      account: OPTIMISTIC_ACCOUNT,
      chainId,
      resolver: OPTIMISTIC,
      core: CORE,
      marketId: 7n,
      rulingOutcome: 2,
      refundBothBonds: true,
    });
    const optimisticBody = {
      ticketKind: "evm-optimistic-arbitrate",
      chainId,
      resolver: OPTIMISTIC,
      core: CORE,
      marketId: "7",
      rulingOutcome: 2,
      refundBothBonds: true,
      signer: OPTIMISTIC_ACCOUNT.address,
      signature: optimisticSig,
    };
    const optimistic = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(optimisticBody),
    });
    expect(optimistic.status).toBe(200);
    expect(optimistic.body.ticket.intentKey).toBe("2:1:");

    // Flipping refundBothBonds without re-signing must fail.
    const refundMismatch = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...optimisticBody,
        refundBothBonds: false,
        marketId: "8",
      }),
    });
    expect(refundMismatch.status).toBe(400);
    expect(["invalid_signature", "erc1271_rpc_required"]).toContain(refundMismatch.body.error);

    // High-s malleable signature must be rejected (matches OpenZeppelin ECDSA).
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const r = `0x${mutualSig.slice(2, 66)}`;
    const s = BigInt(`0x${mutualSig.slice(66, 130)}`);
    const v = Number.parseInt(mutualSig.slice(130, 132), 16);
    const highS = ((n - s) & ((1n << 256n) - 1n)).toString(16).padStart(64, "0");
    const flippedV = v === 27 ? "1c" : "1b";
    const malleableSig = `0x${mutualSig.slice(2, 66)}${highS}${flippedV}`;
    const malleable = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...mutualBody,
        marketKey: "stale-high-s",
        signature: malleableSig,
      }),
    });
    expect(malleable.status).toBe(400);

    // Newer deadline replaces; older is rejected as stale.
    const renewedSig = await signEvmMutual({
      account: signer,
      chainId,
      core: CORE,
      betId: 7n,
      outcome: 1,
      deadline: deadline + 100n,
    });
    const renewed = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...mutualBody, deadline: String(deadline + 100n), signature: renewedSig }),
    });
    expect(renewed.status).toBe(200);
    expect(renewed.body.updated).toBe(true);

    const staleSig = await signEvmMutual({
      account: signer,
      chainId,
      core: CORE,
      betId: 7n,
      outcome: 1,
      deadline: deadline + 50n,
    });
    const stale = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...mutualBody, deadline: String(deadline + 50n), signature: staleSig }),
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe("stale_ticket");

    const listed = await jsonRequest(
      `${baseUrl}/v1/tickets?marketKey=${encodeURIComponent(mutual.body.ticket.marketKey)}`,
    );
    expect(listed.status).toBe(200);
    expect(listed.body.tickets).toHaveLength(1);
    expect(listed.body.tickets[0].deadline).toBe(String(deadline + 100n));
  });

  it("verifies ERC-1271 tickets via mocked RPC, rejects bogus magic values before insert, and enforces EVM membership", async () => {
    const contractSigner = "0x9999999999999999999999999999999999999999";
    const bet = makeBet({ maker: contractSigner, taker: OPTIMISTIC_ACCOUNT.address });
    const mock = createEvmMock({
      nextBetId: 2n,
      nextPoolId: 1n,
      bets: { "1": bet },
      erc1271: {
        [contractSigner]: { hasCode: true, magic: true },
      },
    });
    const { companion, baseUrl } = await startCompanion({
      fetch: mock.fetchImpl,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: evmDeploymentRegistry(),
      nowSec: 2000,
    });
    await companion.syncEvmOnce(31337);

    const chainId = 31337;
    const deadline = 1_900_000_000n;
    const digest = hashTypedData({
      domain: { name: "OpenBetCore", version: "1", chainId, verifyingContract: getAddress(CORE) },
      types: {
        MutualResolve: [
          { name: "betId", type: "uint256" },
          { name: "outcome", type: "uint8" },
          { name: "deadline", type: "uint256" },
        ],
      },
      primaryType: "MutualResolve",
      message: { betId: 1n, outcome: 1, deadline },
    } as any);
    expect(typeof digest).toBe("string");

    const smartTicket = {
      ticketKind: "evm-mutual-resolve",
      chainId,
      core: CORE,
      betId: "1",
      outcome: 1,
      deadline: deadline.toString(),
      signer: contractSigner,
      signature: "0x1234",
    };
    const accepted = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(smartTicket),
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.ticket.signatureScheme).toBe("erc1271");
    expect(mock.state.calls.some((call) => call.functionName === "isValidSignature")).toBe(true);

    // Bogus ERC-1271 return must be rejected before inserting a row (no slot squatting).
    mock.state.erc1271[contractSigner.toLowerCase()] = { hasCode: true, magic: false };
    const bogus = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...smartTicket, outcome: 0 }),
    });
    expect(bogus.status).toBe(400);
    expect(bogus.body.error).toBe("invalid_signature");
    const afterBogus = await jsonRequest(
      `${baseUrl}/v1/tickets?signer=${contractSigner.toLowerCase()}`,
    );
    expect(afterBogus.body.tickets).toHaveLength(1);
    expect(afterBogus.body.tickets[0].outcome).toBe(1);

    // Unauthorized valid EOA signature on an indexed bet is rejected with 403.
    mock.state.erc1271[contractSigner.toLowerCase()] = { hasCode: true, magic: true };
    const outsider = privateKeyToAccount(`0x${"44".repeat(32)}`);
    const outsiderSig = await signEvmMutual({
      account: outsider,
      chainId,
      core: CORE,
      betId: 1n,
      outcome: 2,
      deadline,
    });
    const unauthorized = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "evm-mutual-resolve",
        chainId,
        core: CORE,
        betId: "1",
        outcome: 2,
        deadline: deadline.toString(),
        signer: outsider.address,
        signature: outsiderSig,
      }),
    });
    expect(unauthorized.status).toBe(403);
    expect(unauthorized.body.error).toBe("unauthorized_signer");
  });

  it("enforces indexed EVM membership for gateSigner, witnesses, and optimistic arbiters", async () => {
    const witness = privateKeyToAccount(`0x${"44".repeat(32)}`);
    const outsider = privateKeyToAccount(`0x${"55".repeat(32)}`);
    const gateSigner = OTHER_ACCOUNT.address;
    const socialResolverData = encodeSocialResolverData({
      witnesses: [witness.address],
      threshold: 1,
    });
    const optimisticResolverData = encodeOptimisticResolverData({
      arbiters: [OPTIMISTIC_ACCOUNT.address],
    });
    const witnessBet = makeBet({
      maker: OPTIMISTIC_ACCOUNT.address,
      taker: OTHER_ACCOUNT.address,
      resolver: SOCIAL,
      resolverData: socialResolverData,
    });
    const optimisticBet = makeBet({
      maker: OPTIMISTIC_ACCOUNT.address,
      taker: OTHER_ACCOUNT.address,
      resolver: OPTIMISTIC,
      resolverData: optimisticResolverData,
    });
    const gatedPool = makePool({
      creator: OPTIMISTIC_ACCOUNT.address,
      gateSigner,
      resolver: SOCIAL,
      resolverData: socialResolverData,
    });
    const mock = createEvmMock({
      nextBetId: 3n,
      nextPoolId: 2n,
      bets: { "1": witnessBet, "2": optimisticBet },
      pools: { "1": gatedPool },
    });
    const { companion, baseUrl } = await startCompanion({
      fetch: mock.fetchImpl,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: evmDeploymentRegistry(),
      nowSec: 2000,
    });
    await companion.syncEvmOnce(31337);

    const chainId = 31337;
    const deadline = 1_900_000_000n;

    const witnessSig = await signEvmWitnessVote({
      account: witness,
      chainId,
      resolver: SOCIAL,
      core: CORE,
      marketId: 1n,
      outcome: 1,
    });
    const witnessAccepted = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "evm-witness-vote",
        chainId,
        resolver: SOCIAL,
        core: CORE,
        marketId: "1",
        outcome: 1,
        signer: witness.address,
        signature: witnessSig,
      }),
    });
    expect(witnessAccepted.status).toBe(200);

    const outsiderWitnessSig = await signEvmWitnessVote({
      account: outsider,
      chainId,
      resolver: SOCIAL,
      core: CORE,
      marketId: 1n,
      outcome: 2,
    });
    const witnessRejected = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "evm-witness-vote",
        chainId,
        resolver: SOCIAL,
        core: CORE,
        marketId: "1",
        outcome: 2,
        signer: outsider.address,
        signature: outsiderWitnessSig,
      }),
    });
    expect(witnessRejected.status).toBe(403);

    const arbitrateSig = await signEvmArbitrateDispute({
      account: OPTIMISTIC_ACCOUNT,
      chainId,
      resolver: OPTIMISTIC,
      core: CORE,
      marketId: 2n,
      rulingOutcome: 1,
      refundBothBonds: false,
    });
    const arbitrateAccepted = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "evm-optimistic-arbitrate",
        chainId,
        resolver: OPTIMISTIC,
        core: CORE,
        marketId: "2",
        rulingOutcome: 1,
        refundBothBonds: false,
        signer: OPTIMISTIC_ACCOUNT.address,
        signature: arbitrateSig,
      }),
    });
    expect(arbitrateAccepted.status).toBe(200);

    const outsiderArbitrateSig = await signEvmArbitrateDispute({
      account: outsider,
      chainId,
      resolver: OPTIMISTIC,
      core: CORE,
      marketId: 2n,
      rulingOutcome: 2,
      refundBothBonds: false,
    });
    const arbitrateRejected = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "evm-optimistic-arbitrate",
        chainId,
        resolver: OPTIMISTIC,
        core: CORE,
        marketId: "2",
        rulingOutcome: 2,
        refundBothBonds: false,
        signer: outsider.address,
        signature: outsiderArbitrateSig,
      }),
    });
    expect(arbitrateRejected.status).toBe(403);

    const inviteSig = await signEvmPoolInvite({
      account: OTHER_ACCOUNT,
      chainId,
      pool: POOL,
      poolId: 1n,
      bettor: THIRD_ACCOUNT.address,
      deadline,
    });
    const inviteAccepted = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "evm-pool-invite",
        chainId,
        pool: POOL,
        poolId: "1",
        bettor: THIRD_ACCOUNT.address,
        deadline: deadline.toString(),
        signer: gateSigner,
        signature: inviteSig,
      }),
    });
    expect(inviteAccepted.status).toBe(200);

    const nonGateSig = await signEvmPoolInvite({
      account: OPTIMISTIC_ACCOUNT,
      chainId,
      pool: POOL,
      poolId: 1n,
      bettor: THIRD_ACCOUNT.address,
      deadline,
    });
    const inviteRejected = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "evm-pool-invite",
        chainId,
        pool: POOL,
        poolId: "1",
        bettor: THIRD_ACCOUNT.address,
        deadline: deadline.toString(),
        signer: OPTIMISTIC_ACCOUNT.address,
        signature: nonGateSig,
      }),
    });
    expect(inviteRejected.status).toBe(403);
  });

  it("verifies Solana tickets for all 4 kinds with Base58 case preservation and indexed membership", async () => {
    const programKey = makeSolanaKey(90);
    const maker = makeSolanaKey(1);
    const taker = makeSolanaKey(2);
    const gateSigner = makeSolanaKey(3);
    const witness = makeSolanaKey(4);
    const arbiter = makeSolanaKey(5);
    const outsider = makeSolanaKey(6);
    const mint = makeSolanaKey(7);

    const programId = programKey.pubkey;
    const betAddress = wire.deriveBetPda(programId, maker.pubkey, 1n);
    const optimisticBetAddress = wire.deriveBetPda(programId, maker.pubkey, 2n);
    const poolAddress = wire.derivePoolPda(programId, maker.pubkey, 3n);

    const socialResolver = {
      kind: "SocialMultisigInline",
      config: {
        witnesses: [witness.pubkey],
        threshold: 1,
        allowEarlyResolve: true,
        forbidStakedWitness: false,
      },
    };
    const optimisticResolver = {
      kind: "OptimisticBond",
      config: {
        bondAmount: 500n,
        challengeWindow: 3600n,
        settlementBuffer: 3600n,
        arbiters: { kind: "Inline", witnesses: [arbiter.pubkey] },
        arbiterThreshold: 1,
        allowEarlyPropose: true,
        forbidStakedArbiter: false,
      },
    };

    const betData = encodeBetAccountForTest({
      maker: maker.pubkey,
      taker: taker.pubkey,
      mint: mint.pubkey,
      status: "Locked",
      resolver: socialResolver,
      createdSlot: 100n,
    });
    const optimisticBetData = encodeBetAccountForTest({
      maker: maker.pubkey,
      taker: taker.pubkey,
      mint: mint.pubkey,
      status: "Locked",
      betSeed: 2n,
      resolver: optimisticResolver,
      createdSlot: 101n,
    });
    const poolData = encodePoolAccountForTest({
      creator: maker.pubkey,
      mint: mint.pubkey,
      gateSigner: gateSigner.pubkey,
      createdSlot: 102n,
      resolver: socialResolver,
    });

    const solanaMock = createSolanaMock({
      programId,
      accounts: [
        solanaAccountEntry(betAddress, betData),
        solanaAccountEntry(optimisticBetAddress, optimisticBetData),
        solanaAccountEntry(poolAddress, poolData),
      ],
    });
    const { companion, baseUrl } = await startCompanion({
      fetch: solanaMock.fetchImpl,
      solanaRpc: { localnet: "http://mock-solana.local" },
      solanaProgram: { localnet: programId },
      nowSec: 1_800_000_000,
    });
    await companion.syncSolanaOnce("localnet", programId);

    const deadline = 1_900_000_000n;
    const mutualMessage = wire.formatSolanaMutualResolveMessage({
      programId,
      betPda: betAddress,
      createdSlot: 100n,
      outcome: 1,
      deadline,
    });
    const mutualTicket = {
      ticketKind: "solana-mutual-resolve",
      programId,
      betPda: betAddress,
      createdSlot: "100",
      outcome: 1,
      deadline: deadline.toString(),
      signer: maker.pubkey,
      signature: solanaSignature(maker, mutualMessage),
    };
    const mutual = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(mutualTicket),
    });
    expect(mutual.status).toBe(200);
    expect(mutual.body.ticket.signer).toBe(maker.pubkey);
    expect(mutual.body.ticket.signer).not.toBe(maker.pubkey.toLowerCase());
    expect(mutual.body.ticket.intentKey).toBe("1::");

    // Unauthorized non-member signer rejected (signature itself is valid).
    const outsiderSig = solanaSignature(outsider, mutualMessage);
    const unauthorizedMutual = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...mutualTicket,
        outcome: 2,
        signer: outsider.pubkey,
        signature: solanaSignature(
          outsider,
          wire.formatSolanaMutualResolveMessage({
            programId,
            betPda: betAddress,
            createdSlot: 100n,
            outcome: 2,
            deadline,
          }),
        ),
      }),
    });
    expect(unauthorizedMutual.status).toBe(403);
    expect(unauthorizedMutual.body.error).toBe("unauthorized_signer");
    void outsiderSig;

    // Expired invite deadline rejected.
    const inviteMessage = wire.formatSolanaPoolInviteMessage({
      programId,
      poolPda: poolAddress,
      createdSlot: 102n,
      bettor: taker.pubkey,
      deadline,
    });
    const inviteTicket = {
      ticketKind: "solana-pool-invite",
      programId,
      poolPda: poolAddress,
      createdSlot: "102",
      bettor: taker.pubkey,
      deadline: deadline.toString(),
      signer: gateSigner.pubkey,
      signature: solanaSignature(gateSigner, inviteMessage),
    };
    const invite = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(inviteTicket),
    });
    expect(invite.status).toBe(200);
    expect(invite.body.ticket.bettor).toBe(taker.pubkey);
    expect(invite.body.ticket.intentKey).toBe(`::${taker.pubkey}`);

    const expiredInvite = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...inviteTicket,
        deadline: "1700000000",
        signature: solanaSignature(
          gateSigner,
          wire.formatSolanaPoolInviteMessage({
            programId,
            poolPda: poolAddress,
            createdSlot: 102n,
            bettor: taker.pubkey,
            deadline: 1_700_000_000n,
          }),
        ),
      }),
    });
    expect(expiredInvite.status).toBe(400);
    expect(expiredInvite.body.error).toBe("signature_expired");

    const outsiderInvite = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...inviteTicket,
        signer: outsider.pubkey,
        signature: solanaSignature(outsider, inviteMessage),
      }),
    });
    expect(outsiderInvite.status).toBe(403);

    const witnessMessage = wire.formatSolanaWitnessVoteMessage({
      programId,
      kind: "core",
      marketPda: betAddress,
      createdSlot: 100n,
      outcome: 1,
    });
    const witnessTicket = {
      ticketKind: "solana-witness-vote",
      programId,
      kind: "core",
      marketPda: betAddress,
      createdSlot: "100",
      outcome: 1,
      signer: witness.pubkey,
      signature: wire.bytesToHex(ed25519.sign(utf8ToBytes(witnessMessage), witness.seed)),
    };
    const witnessVote = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(witnessTicket),
    });
    expect(witnessVote.status).toBe(200);
    expect(witnessVote.body.ticket.signer).toBe(witness.pubkey);

    const outsiderWitness = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...witnessTicket,
        outcome: 2,
        signer: outsider.pubkey,
        signature: solanaSignature(
          outsider,
          wire.formatSolanaWitnessVoteMessage({
            programId,
            kind: "core",
            marketPda: betAddress,
            createdSlot: 100n,
            outcome: 2,
          }),
        ),
      }),
    });
    expect(outsiderWitness.status).toBe(403);

    const arbitrateMessage = wire.formatSolanaArbitrateVoteMessage({
      programId,
      kind: "core",
      marketPda: optimisticBetAddress,
      createdSlot: 101n,
      rulingOutcome: 1,
      refundBothBonds: false,
    });
    const arbitrateTicket = {
      ticketKind: "solana-optimistic-arbitrate",
      programId,
      kind: "core",
      marketPda: optimisticBetAddress,
      createdSlot: "101",
      rulingOutcome: 1,
      refundBothBonds: false,
      signer: arbiter.pubkey,
      signature: solanaSignature(arbiter, arbitrateMessage),
    };
    const arbitrate = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(arbitrateTicket),
    });
    expect(arbitrate.status).toBe(200);
    expect(arbitrate.body.ticket.signer).toBe(arbiter.pubkey);
    expect(arbitrate.body.ticket.intentKey).toBe("1:0:");

    const refundMismatch = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...arbitrateTicket, refundBothBonds: true }),
    });
    expect(refundMismatch.status).toBe(400);
    expect(refundMismatch.body.error).toBe("invalid_signature");

    const arbitrateMessageTrue = wire.formatSolanaArbitrateVoteMessage({
      programId,
      kind: "core",
      marketPda: optimisticBetAddress,
      createdSlot: 101n,
      rulingOutcome: 2,
      refundBothBonds: true,
    });
    const outsiderArbitrate = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...arbitrateTicket,
        rulingOutcome: 2,
        refundBothBonds: true,
        signer: outsider.pubkey,
        signature: solanaSignature(outsider, arbitrateMessageTrue),
      }),
    });
    expect(outsiderArbitrate.status).toBe(403);

    const listed = await jsonRequest(
      `${baseUrl}/v1/tickets?marketKey=${encodeURIComponent(`solana:${programId}:${optimisticBetAddress}`)}`,
    );
    expect(listed.body.tickets).toHaveLength(1);
    expect(listed.body.tickets[0].signer).toBe(arbiter.pubkey);
  });

  it("enforces per-market ticket caps without blocking existing signer slot renewals and body size caps", async () => {
    const { baseUrl } = await startCompanion({
      nowSec: 1_800_000_000,
      maxTicketsPerMarket: 2,
    });
    const chainId = 31337;
    const signer = OPTIMISTIC_ACCOUNT;
    const deadline = 1_900_000_000n;
    const callData = await getAddress(CORE);

    async function postMutual(outcome: number, dl: bigint, signatureOverride?: string) {
      const signature =
        signatureOverride ??
        (await signEvmMutual({
          account: signer,
          chainId,
          core: CORE,
          betId: 42n,
          outcome,
          deadline: dl,
        }));
      return jsonRequest(`${baseUrl}/v1/tickets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ticketKind: "evm-mutual-resolve",
          marketKey: `cap-market-${callData.slice(0, 6)}`,
          chainId,
          core: CORE,
          betId: "42",
          outcome,
          deadline: dl.toString(),
          signer: signer.address,
          signature,
        }),
      });
    }

    expect((await postMutual(0, deadline)).status).toBe(200);
    expect((await postMutual(1, deadline)).status).toBe(200);
    const third = await postMutual(2, deadline);
    expect(third.status).toBe(429);
    expect(third.body.error).toBe("market_ticket_cap_reached");

    // Updating an existing signer slot is allowed even at the cap.
    const renewed = await postMutual(1, deadline + 100n);
    expect(renewed.status).toBe(200);
    expect(renewed.body.updated).toBe(true);

    const oversized = await fetch(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "x".repeat(17_000),
    });
    expect(oversized.status).toBe(413);
  });

  /* ---------------------------------------------------------------------- */
  /* Indexers                                                               */
  /* ---------------------------------------------------------------------- */

  it("keeps EVM indexer syncs idempotent, overwrites authoritative stakes, and prunes reorg orphans", async () => {
    const betOne = makeBet({ maker: OPTIMISTIC_ACCOUNT.address, taker: OTHER_ACCOUNT.address });
    const betTwo = makeBet({ maker: THIRD_ACCOUNT.address, taker: OTHER_ACCOUNT.address });
    const poolOne = makePool({ totalPool: 50n });
    const mock = createEvmMock({
      nextBetId: 3n,
      nextPoolId: 2n,
      bets: { "1": betOne, "2": betTwo },
      pools: { "1": poolOne },
      proposals: {
        [`${CORE.toLowerCase()}:1`]: makeProposal({
          status: 1,
          proposedOutcome: 1,
          challengeDeadline: 1200n,
        }),
        [`${CORE.toLowerCase()}:2`]: makeProposal({
          status: 3,
          proposedOutcome: 0,
          finalOutcome: 2,
          challengeDeadline: 1200n,
        }),
      },
      poolBettors: { "1": [{ bettor: OPTIMISTIC_ACCOUNT.address, outcomes: [1] }] },
      poolUserStakes: {
        "1": {
          [OPTIMISTIC_ACCOUNT.address.toLowerCase()]: {
            total: 50n,
            outcomes: { 1: 50n, 2: 0n },
          },
        },
      },
    });
    const { companion, baseUrl } = await startCompanion({
      fetch: mock.fetchImpl,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: evmDeploymentRegistry(),
      nowSec: 1300,
    });

    await companion.syncEvmOnce(31337);
    await companion.syncEvmOnce(31337);

    let portfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=evm&account=${OPTIMISTIC_ACCOUNT.address}`,
    );
    expect(portfolio.status).toBe(200);
    const corePosition = portfolio.body.activePositions.find((item: any) => item.kind === "core");
    expect(corePosition.totalStake).toBe("100");
    const poolPosition = portfolio.body.activePositions.find((item: any) => item.kind === "pool");
    expect(poolPosition.totalStake).toBe("50");
    expect(poolPosition.outcomeStakes).toEqual(["50", "0"]);
    let markets = await jsonRequest(`${baseUrl}/v1/markets?family=evm`);
    expect(markets.body.markets).toHaveLength(3);
    expect(
      markets.body.pendingActions.some(
        (action: any) =>
          action.kind === "core" &&
          action.marketId === "1" &&
          action.reason === "challenge_window_elapsed" &&
          action.outcome === 1,
      ),
    ).toBe(true);
    expect(
      markets.body.pendingActions.some(
        (action: any) =>
          action.kind === "core" &&
          action.marketId === "2" &&
          action.reason === "arbitrated" &&
          action.outcome === 2,
      ),
    ).toBe(true);

    // Reorg: bet 2 disappears and the pool bettor's authoritative stake drops.
    mock.state.nextBetId = 2n;
    delete mock.state.bets["2"];
    mock.state.poolUserStakes["1"][OPTIMISTIC_ACCOUNT.address.toLowerCase()] = {
      total: 25n,
      outcomes: { 1: 25n, 2: 0n },
    };
    await companion.syncEvmOnce(31337);

    portfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=evm&account=${OPTIMISTIC_ACCOUNT.address}`,
    );
    expect(portfolio.body.activePositions.find((item: any) => item.kind === "core").totalStake).toBe(
      "100",
    );
    expect(portfolio.body.activePositions.find((item: any) => item.kind === "pool").totalStake).toBe(
      "25",
    );
    markets = await jsonRequest(`${baseUrl}/v1/markets?family=evm`);
    expect(markets.body.markets.filter((item: any) => item.kind === "core")).toHaveLength(1);
    expect(markets.body.markets.some((item: any) => item.marketId === "2")).toBe(false);
    expect(
      markets.body.pendingActions.some((action: any) => action.marketId === "2"),
    ).toBe(false);
  });

  it("reports actionable optimistic pendingActions and drops closed Solana accounts from reclaimableRent", async () => {
    const programKey = makeSolanaKey(70);
    const maker = makeSolanaKey(11);
    const taker = makeSolanaKey(12);
    const witness = makeSolanaKey(13);
    const mint = makeSolanaKey(14);
    const programId = programKey.pubkey;

    const optimisticResolver = {
      kind: "OptimisticBond",
      config: {
        bondAmount: 500n,
        challengeWindow: 3600n,
        settlementBuffer: 3600n,
        arbiters: { kind: "Inline", witnesses: [witness.pubkey] },
        arbiterThreshold: 1,
        allowEarlyPropose: true,
        forbidStakedArbiter: false,
      },
    };
    const socialResolver = {
      kind: "SocialMultisigInline",
      config: {
        witnesses: [witness.pubkey],
        threshold: 1,
        allowEarlyResolve: true,
        forbidStakedWitness: false,
      },
    };

    const resolvedBetAddress = wire.deriveBetPda(programId, maker.pubkey, 1n);
    const optimisticBetAddress = wire.deriveBetPda(programId, maker.pubkey, 2n);
    const poolAddress = wire.derivePoolPda(programId, maker.pubkey, 3n);
    const rentBetAddress = wire.deriveBetPda(programId, maker.pubkey, 4n);
    const positionAddress = wire.derivePositionPda(programId, poolAddress, maker.pubkey);
    const tallyAddress = wire.deriveTallyPda(programId, poolAddress, 1);
    const optimisticStateAddress = wire.deriveOptimisticStatePda(programId, optimisticBetAddress);
    const rentOptimisticStateAddress = wire.deriveOptimisticStatePda(programId, rentBetAddress);
    const optimisticTallyAddress = wire.deriveOptimisticTallyPda(
      programId,
      rentBetAddress,
      1,
      false,
    );

    const accounts = [
      solanaAccountEntry(
        resolvedBetAddress,
        encodeBetAccountForTest({
          maker: maker.pubkey,
          taker: taker.pubkey,
          mint: mint.pubkey,
          status: "Resolved",
          finalOutcome: "MakerWins",
          betSeed: 1n,
          resolver: socialResolver,
        }),
        // Optimistic proposal on an unresolved locked bet is actionable.
      ),
      solanaAccountEntry(
        optimisticBetAddress,
        encodeBetAccountForTest({
          maker: maker.pubkey,
          taker: taker.pubkey,
          mint: mint.pubkey,
          status: "Locked",
          betSeed: 2n,
          createdSlot: 101n,
          lockedAt: 1200n,
          expiry: 2000n,
          resolveDeadline: 9000n,
          resolver: optimisticResolver,
        }),
      ),
      solanaAccountEntry(
        poolAddress,
        encodePoolAccountForTest({
          creator: maker.pubkey,
          mint: mint.pubkey,
          status: "Resolved",
          finalOutcome: 1,
          poolSeed: 3n,
          resolver: socialResolver,
        }),
      ),
      solanaAccountEntry(
        positionAddress,
        encodePoolPositionForTest({
          pool: poolAddress,
          bettor: maker.pubkey,
          claimed: true,
          totalStake: 100n,
          outcomeStakes: [100n, 0n],
        }),
      ),
      solanaAccountEntry(
        tallyAddress,
        encodeVoteTallyForTest({
          marketKind: "Pool",
          outcome: 1,
          payer: maker.pubkey,
          market: poolAddress,
        }),
      ),
      solanaAccountEntry(
        optimisticStateAddress,
        encodeOptimisticStateForTest({
          marketKind: "Core",
          status: "Proposed",
          proposedOutcome: 1,
          market: optimisticBetAddress,
          proposer: maker.pubkey,
          challengeDeadline: 1500n,
        }),
      ),
      solanaAccountEntry(
        rentBetAddress,
        encodeBetAccountForTest({
          maker: maker.pubkey,
          taker: taker.pubkey,
          mint: mint.pubkey,
          status: "Resolved",
          finalOutcome: "MakerWins",
          betSeed: 4n,
          createdSlot: 104n,
          resolver: optimisticResolver,
        }),
      ),
      solanaAccountEntry(
        rentOptimisticStateAddress,
        encodeOptimisticStateForTest({
          marketKind: "Core",
          status: "Proposed",
          proposedOutcome: 1,
          market: rentBetAddress,
          proposer: maker.pubkey,
          challenger: SYSTEM_PROGRAM,
          challengerClaimed: true,
          proposerClaimed: true,
          challengeDeadline: 1500n,
        }),
      ),
      solanaAccountEntry(
        optimisticTallyAddress,
        encodeOptimisticTallyForTest({
          marketKind: "Core",
          rulingOutcome: 1,
          refundBothBonds: false,
          payer: maker.pubkey,
          market: rentBetAddress,
        }),
      ),
    ];

    const solanaMock = createSolanaMock({
      programId,
      accounts,
      clockTimestamp: 2000n,
    });
    const { companion, baseUrl } = await startCompanion({
      fetch: solanaMock.fetchImpl,
      solanaRpc: { localnet: "http://mock-solana.local" },
      solanaProgram: { localnet: programId },
      nowSec: 2000,
    });
    await companion.syncSolanaOnce("localnet", programId);

    let portfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=solana&account=${maker.pubkey}`,
    );
    expect(portfolio.status).toBe(200);
    expect(
      portfolio.body.pendingActions.some(
        (action: any) =>
          action.marketId === optimisticBetAddress &&
          action.action === "ResolveBet" &&
          action.outcome === 1,
      ),
    ).toBe(true);
    const rentTypes = portfolio.body.reclaimableRent.map((item: any) => item.accountType).sort();
    expect(rentTypes).toEqual([
      "optimistic_state",
      "optimistic_tally",
      "pool_position",
      "vote_tally",
    ]);

    // Simulate closure of pool_position + vote_tally + optimistic_tally + optimistic_state.
    solanaMock.state.accounts = solanaMock.state.accounts.filter(
      (entry) =>
        entry.pubkey !== positionAddress &&
        entry.pubkey !== tallyAddress &&
        entry.pubkey !== optimisticTallyAddress &&
        entry.pubkey !== rentOptimisticStateAddress,
    );
    await companion.syncSolanaOnce("localnet", programId);
    portfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=solana&account=${maker.pubkey}`,
    );
    expect(portfolio.body.reclaimableRent).toHaveLength(0);

    // A failed RPC scan aborts without deleting existing rows.
    solanaMock.state.failProgramAccounts = true;
    await expect(companion.syncSolanaOnce("localnet", programId)).rejects.toThrow();
    const markets = await jsonRequest(`${baseUrl}/v1/markets?family=solana`);
    expect(markets.body.markets.length).toBeGreaterThan(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Keeper tests                                                               */
/* -------------------------------------------------------------------------- */

function keeperEvmConfig(chainOverrides: Record<string, any> = {}) {
  return {
    chainId: 31337,
    rpcUrl: "http://mock-evm.local/rpc",
    contracts: {
      core: CORE,
      pool: POOL,
      socialMultisigResolver: SOCIAL,
      chainlinkPriceResolver: CHAINLINK,
      optimisticBondResolver: OPTIMISTIC,
    },
    ...chainOverrides,
  };
}

describe("keeper", () => {
  it("settles both unchallenged PROPOSED and ARBITRATED optimistic markets on EVM and Solana", async () => {
    const proposedBet = makeBet({
      maker: OPTIMISTIC_ACCOUNT.address,
      resolveDeadline: 5000n,
      resolver: OPTIMISTIC,
      resolverData: encodeOptimisticResolverData(),
    });
    const arbitratedBet = makeBet({
      maker: THIRD_ACCOUNT.address,
      resolveDeadline: 5000n,
      resolver: OPTIMISTIC,
      resolverData: encodeOptimisticResolverData(),
    });
    const expiredBet = makeBet({ resolveDeadline: 150n });
    const unmatchedPool = makePool({
      activeOutcomesCount: 1,
      bettingCloseTime: 150n,
      resolveDeadline: 5000n,
      resolver: OPTIMISTIC,
    });
    const evmMock = createEvmMock({
      nextBetId: 4n,
      nextPoolId: 2n,
      bets: { "1": proposedBet, "2": arbitratedBet, "3": expiredBet },
      pools: { "1": unmatchedPool },
      proposals: {
        [`${CORE.toLowerCase()}:1`]: makeProposal({
          status: 1,
          proposedOutcome: 1,
          challengeDeadline: 1500n,
        }),
        [`${CORE.toLowerCase()}:2`]: makeProposal({
          status: 3,
          proposedOutcome: 0,
          finalOutcome: 2,
          challengeDeadline: 1500n,
        }),
      },
    });

    const evmResult = await runKeeperCycle({
      dryRun: true,
      lockFile: false,
      nowSec: 2000,
      fetchImpl: evmMock.fetchImpl,
      evm: [keeperEvmConfig()],
    });
    expect(evmResult.dryRun).toBe(true);
    const proposedDecision = evmResult.decisions.find(
      (decision: any) => decision.kind === "core" && decision.marketId === "1",
    );
    expect(proposedDecision.status).toBe("ready");
    expect(proposedDecision.action).toBe("resolve");
    expect(proposedDecision.outcome).toBe(1);
    const arbitratedDecision = evmResult.decisions.find(
      (decision: any) => decision.kind === "core" && decision.marketId === "2",
    );
    expect(arbitratedDecision.status).toBe("ready");
    expect(arbitratedDecision.outcome).toBe(2);
    const timeoutDecision = evmResult.decisions.find(
      (decision: any) => decision.kind === "core" && decision.marketId === "3",
    );
    expect(timeoutDecision.status).toBe("ready");
    expect(timeoutDecision.action).toBe("triggerTimeoutVoid");
    const unmatchedDecision = evmResult.decisions.find(
      (decision: any) => decision.kind === "pool" && decision.marketId === "1",
    );
    expect(unmatchedDecision.action).toBe("voidUnmatchedPool");
    expect(unmatchedDecision.status).toBe("ready");

    // Simulation via eth_call must occur before any broadcast; dry-run never broadcasts.
    expect(
      evmMock.state.calls.filter((call) => call.functionName === "resolve").length,
    ).toBeGreaterThanOrEqual(2);
    expect(evmMock.state.calls.some((call) => call.functionName === "eth_sendRawTransaction")).toBe(
      false,
    );

    // Solana optimistic markets: Proposed past challenge + Arbitrated + timeout/unmatched.
    const programKey = makeSolanaKey(60);
    const maker = makeSolanaKey(21);
    const taker = makeSolanaKey(22);
    const mint = makeSolanaKey(23);
    const programId = programKey.pubkey;
    const optimisticResolver = {
      kind: "OptimisticBond",
      config: {
        bondAmount: 500n,
        challengeWindow: 3600n,
        settlementBuffer: 3600n,
        arbiters: { kind: "Inline", witnesses: [maker.pubkey] },
        arbiterThreshold: 1,
        allowEarlyPropose: true,
        forbidStakedArbiter: false,
      },
    };
    const betProposedAddress = wire.deriveBetPda(programId, maker.pubkey, 1n);
    const betArbitratedAddress = wire.deriveBetPda(programId, maker.pubkey, 2n);
    const poolArbitratedAddress = wire.derivePoolPda(programId, maker.pubkey, 3n);

    const betProposedData = encodeBetAccountForTest({
      maker: maker.pubkey,
      taker: taker.pubkey,
      mint: mint.pubkey,
      status: "Locked",
      betSeed: 1n,
      createdSlot: 100n,
      lockedAt: 1200n,
      expiry: 2000n,
      resolveDeadline: 9000n,
      resolver: optimisticResolver,
    });
    const betArbitratedData = encodeBetAccountForTest({
      maker: maker.pubkey,
      taker: taker.pubkey,
      mint: mint.pubkey,
      status: "Locked",
      betSeed: 2n,
      createdSlot: 101n,
      lockedAt: 1200n,
      expiry: 2000n,
      resolveDeadline: 9000n,
      resolver: optimisticResolver,
    });
    const poolData = encodePoolAccountForTest({
      creator: maker.pubkey,
      mint: mint.pubkey,
      status: "Open",
      poolSeed: 3n,
      createdSlot: 102n,
      bettingCloseTime: 1100n,
      expiry: 2000n,
      resolveDeadline: 9000n,
      resolver: optimisticResolver,
    });

    const stateProposed = encodeOptimisticStateForTest({
      marketKind: "Core",
      status: "Proposed",
      proposedOutcome: 1,
      market: betProposedAddress,
      proposer: maker.pubkey,
      challengeDeadline: 1500n,
    });
    const stateArbitrated = encodeOptimisticStateForTest({
      marketKind: "Core",
      status: "Arbitrated",
      proposedOutcome: 0,
      finalOutcome: 2,
      market: betArbitratedAddress,
      proposer: maker.pubkey,
      challenger: taker.pubkey,
      challengeDeadline: 1500n,
    });
    const poolStateArbitrated = encodeOptimisticStateForTest({
      marketKind: "Pool",
      status: "Arbitrated",
      proposedOutcome: 1,
      finalOutcome: 0,
      market: poolArbitratedAddress,
      proposer: maker.pubkey,
      challenger: taker.pubkey,
      challengeDeadline: 1500n,
    });

    const solanaMock = createSolanaMock({
      programId,
      accounts: [
        solanaAccountEntry(betProposedAddress, betProposedData),
        solanaAccountEntry(betArbitratedAddress, betArbitratedData),
        solanaAccountEntry(poolArbitratedAddress, poolData),
        solanaAccountEntry(
          wire.deriveOptimisticStatePda(programId, betProposedAddress),
          stateProposed,
        ),
        solanaAccountEntry(
          wire.deriveOptimisticStatePda(programId, betArbitratedAddress),
          stateArbitrated,
        ),
        solanaAccountEntry(
          wire.deriveOptimisticStatePda(programId, poolArbitratedAddress),
          poolStateArbitrated,
        ),
      ],
      clockTimestamp: 2000n,
    });

    const solanaResult = await runKeeperCycle({
      dryRun: true,
      lockFile: false,
      nowSec: 2000,
      fetchImpl: solanaMock.fetchImpl,
      solana: [
        {
          cluster: "localnet",
          rpcUrl: "http://mock-solana.local",
          programId,
        },
      ],
    });
    const solProposed = solanaResult.decisions.find(
      (decision: any) => decision.marketId === betProposedAddress,
    );
    expect(solProposed.status).toBe("ready");
    expect(solProposed.action).toBe("ResolveBet");
    expect(solProposed.outcomeOrFlag).toBe(1);
    expect(solProposed.proofAccount).toBe(
      wire.deriveOptimisticStatePda(programId, betProposedAddress),
    );
    const solArbitrated = solanaResult.decisions.find(
      (decision: any) => decision.marketId === betArbitratedAddress,
    );
    expect(solArbitrated.status).toBe("ready");
    expect(solArbitrated.outcomeOrFlag).toBe(2);
    const solPool = solanaResult.decisions.find(
      (decision: any) => decision.marketId === poolArbitratedAddress,
    );
    expect(solPool.status).toBe("ready");
    expect(solPool.action).toBe("ResolvePool");
    expect(solPool.outcomeOrFlag).toBe(0);
    expect(solProposed.instructionDataHex.startsWith("07")).toBe(true);
    expect(solPool.instructionDataHex.startsWith("0f")).toBe(true);
  });

  it("settles touch proofs immediately, refuses truncated/rpc-error no-touch scans, and sends no-touch only after a full scan", async () => {
    const touchResolver = {
      kind: "Chainlink",
      data: encodeChainlinkResolverData({
        priceFeed: FEED,
        targetPrice: 100n,
        mode: 2, // TOUCH_GTE
        maxStaleness: 60n,
        touchChallengeWindow: 3600n,
      }),
    };
    const bet = makeBet({
      resolver: CHAINLINK,
      resolverData: touchResolver.data,
      lockedAt: 10n,
      expiry: 100n,
      resolveDeadline: 9_000n,
    });

    function makeRounds(overrides: Record<string, [bigint, bigint, bigint, bigint, bigint]> = {}) {
      const base: Record<string, [bigint, bigint, bigint, bigint, bigint]> = {
        "1": [1n, 50n, 5n, 5n, 1n],
        "2": [2n, 80n, 90n, 90n, 2n],
        "3": [3n, 90n, 110n, 110n, 3n],
      };
      return { ...base, ...overrides };
    }

    async function runScenario({
      rounds = makeRounds(),
      extra = {},
      maxRoundScan = 64,
      rpcErrorRoundIds = [],
      nowSec = 5000,
    }: any = {}) {
      const mock = createEvmMock({
        nextBetId: 2n,
        nextPoolId: 1n,
        bets: { "1": bet },
        rounds,
        rpcErrorRoundIds,
        ...extra,
      });
      const result = await runKeeperCycle({
        dryRun: true,
        lockFile: false,
        nowSec,
        maxRoundScan,
        fetchImpl: mock.fetchImpl,
        evm: [keeperEvmConfig()],
      });
      return { result, mock };
    }

    // Full scan proves no touch after challenge window -> no-touch proof ready.
    const noTouch = await runScenario();
    const noTouchDecision = noTouch.result.decisions[0];
    expect(noTouchDecision.status).toBe("ready");
    expect(noTouchDecision.action).toBe("resolve");
    expect(noTouchDecision.proof.isTouchClaim).toBe(false);
    expect(noTouchDecision.proof.roundId).toBe("0");
    expect(noTouch.mock.state.calls.some((call) => call.functionName === "resolve")).toBe(true);

    // Immediate touch proof when a round in [observationStart, expiry] crosses target.
    const touchRounds = makeRounds({
      "2": [2n, 120n, 90n, 90n, 2n],
    });
    const touch = await runScenario({ rounds: touchRounds });
    const touchDecision = touch.result.decisions[0];
    expect(touchDecision.status).toBe("ready");
    expect(touchDecision.proof.isTouchClaim).toBe(true);
    expect(touchDecision.proof.roundId).toBe("2");

    // Truncated round scan must NEVER emit a no-touch proof.
    const truncated = await runScenario({ maxRoundScan: 2 });
    const truncatedDecision = truncated.result.decisions[0];
    expect(truncatedDecision.status).toBe("touch_scan_truncated");
    expect(truncatedDecision.action).toBe("resolve");
    expect(truncatedDecision.proof).toBeUndefined();
    expect(truncated.mock.state.calls.some((call) => call.functionName === "resolve")).toBe(false);

    // RPC error during scan must NEVER emit a no-touch proof.
    const rpcError = await runScenario({ rpcErrorRoundIds: ["2"] });
    const rpcErrorDecision = rpcError.result.decisions[0];
    expect(rpcErrorDecision.status).toBe("rpc_error");
    expect(rpcErrorDecision.action).toBe("resolve");
    expect(rpcError.mock.state.calls.some((call) => call.functionName === "resolve")).toBe(false);

    // Before expiry + touch challenge window, a complete no-touch scan is not ready yet.
    const early = await runScenario({ nowSec: 2000 });
    expect(early.result.decisions[0].status).toBe("not_ready");
    expect(early.result.decisions[0].reason).toBe("touch_challenge_window_active");
  });

  it("settles Solana Pyth touch proofs immediately and refuses incomplete historical no-touch coverage", async () => {
    const programKey = makeSolanaKey(55);
    const maker = makeSolanaKey(31);
    const taker = makeSolanaKey(32);
    const mint = makeSolanaKey(33);
    const programId = programKey.pubkey;
    const feedIdHex = `0x${"42".repeat(32)}`;
    const pythResolver = {
      kind: "PythPrice",
      config: {
        feedId: feedIdHex,
        targetPrice: 100n,
        expectedExpo: -8,
        maxConf: 50n,
        mode: "TouchGte",
        maxStaleness: 120n,
        touchChallengeWindow: 3600n,
      },
    };
    const betAddress = wire.deriveBetPda(programId, maker.pubkey, 1n);
    const betData = encodeBetAccountForTest({
      maker: maker.pubkey,
      taker: taker.pubkey,
      mint: mint.pubkey,
      status: "Locked",
      lockedAt: 10n,
      expiry: 100n,
      resolveDeadline: 9000n,
      resolver: pythResolver,
    });
    const baseAccounts = [solanaAccountEntry(betAddress, betData)];

    async function runPyth(oracleAccounts: Array<{ pubkey: string; data: Uint8Array; owner?: string }>) {
      const mock = createSolanaMock({
        programId,
        accounts: baseAccounts,
        oracleAccounts,
        clockTimestamp: 5000n,
      });
      return runKeeperCycle({
        dryRun: true,
        lockFile: false,
        nowSec: 5000,
        fetchImpl: mock.fetchImpl,
        solana: [{ cluster: "localnet", rpcUrl: "http://mock-solana.local", programId }],
      });
    }

    const touchOracleAddress = wire.bytesToPubkey(new Uint8Array(32).fill(77));
    const touchResult = await runPyth([
      {
        pubkey: touchOracleAddress,
        owner: wire.PYTH_RECEIVER_PROGRAM_ID,
        data: encodePriceUpdateForTest({
          feedIdHex,
          price: 150n,
          publishTime: 90n,
          prevPublishTime: 80n,
        }),
      },
    ]);
    const touchDecision = touchResult.decisions[0];
    expect(touchDecision.status).toBe("ready");
    expect(touchDecision.action).toBe("ResolveBet");
    expect(touchDecision.outcomeOrFlag).toBe(1);
    expect(touchDecision.proofAccount).toBe(touchOracleAddress);

    // No-touch without full historical coverage: must refuse (truncated).
    const incompleteOracleAddress = wire.bytesToPubkey(new Uint8Array(32).fill(78));
    const incompleteResult = await runPyth([
      {
        pubkey: incompleteOracleAddress,
        owner: wire.PYTH_RECEIVER_PROGRAM_ID,
        data: encodePriceUpdateForTest({
          feedIdHex,
          price: 50n,
          publishTime: 50n,
          prevPublishTime: 10n,
        }),
      },
    ]);
    expect(incompleteResult.decisions[0].status).toBe("touch_scan_truncated");
    expect(incompleteResult.decisions[0].reason).toBe("price_history_coverage_incomplete");

    // Full coverage from observationStart through expiry with no touch -> no-touch ready.
    const completeOracleAddress = wire.bytesToPubkey(new Uint8Array(32).fill(79));
    const completeResult = await runPyth([
      {
        pubkey: completeOracleAddress,
        owner: wire.PYTH_RECEIVER_PROGRAM_ID,
        data: encodePriceUpdateForTest({
          feedIdHex,
          price: 50n,
          publishTime: 100n,
          prevPublishTime: 10n,
        }),
      },
    ]);
    expect(completeResult.decisions[0].status).toBe("ready");
    expect(completeResult.decisions[0].outcomeOrFlag).toBe(0);
  });

  it("settles EVM Chainlink expiry anchors and refuses simulation reverts without broadcasting", async () => {
    const expiryResolverData = encodeChainlinkResolverData({
      priceFeed: FEED,
      targetPrice: 100n,
      mode: 0, // EXPIRY_GTE
      maxStaleness: 60n,
      touchChallengeWindow: 0n,
    });
    const bet = makeBet({
      resolver: CHAINLINK,
      resolverData: expiryResolverData,
      expired: undefined,
      expiry: 100n,
      resolveDeadline: 9000n,
      status: 2,
    });
    const rounds: Record<string, [bigint, bigint, bigint, bigint, bigint]> = {
      "1": [1n, 80n, 70n, 70n, 1n],
      "2": [2n, 90n, 90n, 90n, 2n],
      "3": [3n, 120n, 110n, 110n, 3n],
    };
    const mock = createEvmMock({
      nextBetId: 2n,
      nextPoolId: 1n,
      bets: { "1": bet },
      rounds,
    });
    const result = await runKeeperCycle({
      dryRun: true,
      lockFile: false,
      nowSec: 200,
      fetchImpl: mock.fetchImpl,
      evm: [keeperEvmConfig()],
    });
    const decision = result.decisions[0];
    expect(decision.status).toBe("ready");
    expect(decision.action).toBe("resolve");
    expect(decision.proof.isTouchClaim).toBe(false);
    expect(decision.proof.roundId).toBe("2");
    expect(decision.proof.nextRoundId).toBe("3");

    const revertMock = createEvmMock({
      nextBetId: 2n,
      nextPoolId: 1n,
      bets: { "1": bet },
      rounds,
      revertSimulation: true,
    });
    const reverted = await runKeeperCycle({
      dryRun: false,
      lockFile: false,
      nowSec: 200,
      privateKey: `0x${"59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"}`,
      fetchImpl: revertMock.fetchImpl,
      evm: [keeperEvmConfig()],
    });
    expect(reverted.decisions[0].status).toBe("not_ready");
    expect(reverted.decisions[0].reason).toBe("simulation_reverted");
    expect(
      revertMock.state.calls.some((call) => call.functionName === "eth_sendRawTransaction"),
    ).toBe(false);
  });

  it("enforces a single-instance lockfile with token compare-and-delete", async () => {
    const dir = makeTempDir();
    const lockPath = path.join(dir, "keeper.lock");

    const held = acquireKeeperLock(lockPath);
    await expect(
      runKeeperCycle({ dryRun: true, lockFile: lockPath }),
    ).rejects.toThrow(/lock/i);
    await expect(
      runKeeperCycle({ dryRun: true, lockFile: lockPath }),
    ).rejects.toBeInstanceOf(KeeperLockError);

    // Simulate lock replacement by a successor (new inode + token); release must not delete it.
    const successor = {
      pid: process.pid,
      token: "successor-token",
      createdAt: Date.now(),
    };
    const replacementTmp = `${lockPath}.successor.tmp`;
    fs.writeFileSync(replacementTmp, `${JSON.stringify(successor)}\n`, "utf8");
    fs.renameSync(replacementTmp, lockPath);
    held.release();
    expect(readKeeperLockMetadata(lockPath)).toEqual(successor);
    expect(fs.existsSync(lockPath)).toBe(true);

    fs.rmSync(lockPath, { force: true });

    // Normal withKeeperLock release cleans up its own lock.
    const result = await withKeeperLock(lockPath, {}, async () => "done");
    expect(result).toBe("done");
    expect(fs.existsSync(lockPath)).toBe(false);

    const cycle = await runKeeperCycle({ dryRun: true, lockFile: lockPath });
    expect(cycle.ok).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("interoperates end-to-end with frontend terms-store and ticket-relay client helpers", async () => {
    const {
      buildEvmTicketMarketKey,
      buildSolanaTicketMarketKey,
      fetchTicketsFromRelay,
      publishTicketToRelay,
    } = await import("../lib/ticket-relay");
    const { publishTermsToCompanion, resolveTermsForMarket } = await import("../lib/terms-store");
    const { encodeTermsPayload } = await import("../lib/links");
    const {
      parseOptimisticArbitrateTicket,
      serializeOptimisticArbitrateTicket,
      verifyOptimisticArbitrateSignature,
    } = await import("../lib/eip712");
    const {
      parseSolanaArbitrateVoteTicket,
      serializeSolanaArbitrateVoteTicket,
      signSolanaOffchainMessage,
      verifySolanaArbitrateVoteTicket,
    } = await import("../solana/codecs");

    const { baseUrl } = await startCompanion({ nowSec: 1_800_000_000 });

    // 1. Terms round-trip via frontend publishTermsToCompanion -> resolveTermsForMarket.
    const encodedTerms = encodeTermsPayload({
      v: 1,
      title: "Live Companion Round-Trip",
      description: "Verifies browser client <-> Companion wire compatibility",
      outcomes: ["YES", "NO"],
    });
    const termsPublished = await publishTermsToCompanion({
      companionUrl: baseUrl,
      payload: encodedTerms.payload,
      termsHash: encodedTerms.termsHash,
    });
    expect(termsPublished).toBe(true);

    const resolvedTerms = await resolveTermsForMarket({
      onchainTermsHash: encodedTerms.termsHash,
      companionUrl: baseUrl,
    });
    expect(resolvedTerms.status).toBe("verified");
    expect(resolvedTerms.source).toBe("companion");
    expect(resolvedTerms.envelope?.title).toBe("Live Companion Round-Trip");

    // 2. EVM OptimisticArbitrateTicket round-trip via publishTicketToRelay -> fetchTicketsFromRelay.
    const chainId = 31337;
    const evmSig = await signEvmArbitrateDispute({
      account: OPTIMISTIC_ACCOUNT,
      chainId,
      resolver: OPTIMISTIC,
      core: CORE,
      marketId: 11n,
      rulingOutcome: 1,
      refundBothBonds: true,
    });
    const rawEvmTicket = serializeOptimisticArbitrateTicket({
      chainId,
      resolver: OPTIMISTIC,
      core: CORE,
      marketId: "11",
      rulingOutcome: 1,
      refundBothBonds: true,
      signer: OPTIMISTIC_ACCOUNT.address,
      signature: evmSig as `0x${string}`,
    });
    const evmMarketKey = buildEvmTicketMarketKey(chainId, CORE, 11n);
    expect(
      await publishTicketToRelay({
        companionUrl: baseUrl,
        ticketKind: "evm-optimistic-arbitrate",
        marketKey: evmMarketKey,
        rawTicket: rawEvmTicket,
      }),
    ).toBe(true);

    // Cross-market stuffing with mismatched canonical marketKey must fail 400.
    expect(
      await publishTicketToRelay({
        companionUrl: baseUrl,
        ticketKind: "evm-optimistic-arbitrate",
        marketKey: buildEvmTicketMarketKey(chainId, CORE, 999n),
        rawTicket: rawEvmTicket,
      }),
    ).toBe(false);

    const mockPublicClient = {
      getBytecode: async () => undefined,
    } as unknown as import("viem").PublicClient;
    const fetchedEvm = await fetchTicketsFromRelay({
      companionUrl: baseUrl,
      ticketKind: "evm-optimistic-arbitrate",
      marketKey: evmMarketKey,
      verifyTicket: async (raw) => {
        const parsed = parseOptimisticArbitrateTicket(raw);
        return verifyOptimisticArbitrateSignature({ publicClient: mockPublicClient, ticket: parsed });
      },
    });
    expect(fetchedEvm).toEqual([rawEvmTicket]);

    // 3. Solana ArbitrateVoteTicket round-trip via publishTicketToRelay -> fetchTicketsFromRelay.
    const programId = makeSolanaKey(91).pubkey;
    const marketPda = makeSolanaKey(92).pubkey;
    const arbiter = makeSolanaKey(93);
    const solMsg = wire.formatSolanaArbitrateVoteMessage({
      programId,
      kind: "pool",
      marketPda,
      createdSlot: 777n,
      rulingOutcome: 2,
      refundBothBonds: false,
    });
    const solSigHex = wire.bytesToHex(signSolanaOffchainMessage(arbiter.seed, solMsg));
    const rawSolTicket = serializeSolanaArbitrateVoteTicket({
      ticketKind: "arbitrate-vote",
      kind: "pool",
      programId,
      market: marketPda,
      createdSlot: "777",
      rulingOutcome: 2,
      refundBothBonds: false,
      signer: arbiter.pubkey,
      signature: solSigHex,
    });
    const solMarketKey = buildSolanaTicketMarketKey("localnet", programId, marketPda);
    expect(
      await publishTicketToRelay({
        companionUrl: baseUrl,
        ticketKind: "solana-optimistic-arbitrate",
        marketKey: solMarketKey,
        rawTicket: rawSolTicket,
      }),
    ).toBe(true);

    // Mismatched outer ticketKind vs inner ticketKind ("arbitrate-vote") must fail 400.
    expect(
      await publishTicketToRelay({
        companionUrl: baseUrl,
        ticketKind: "solana-witness-vote",
        marketKey: solMarketKey,
        rawTicket: rawSolTicket,
      }),
    ).toBe(false);

    const fetchedSol = await fetchTicketsFromRelay({
      companionUrl: baseUrl,
      ticketKind: "solana-optimistic-arbitrate",
      marketKey: solMarketKey,
      verifyTicket: (raw) => verifySolanaArbitrateVoteTicket(parseSolanaArbitrateVoteTicket(raw)),
    });
    expect(fetchedSol).toEqual([rawSolTicket]);
  });

  it("rejects prevPublishTime == 0 Pyth updates for no-touch coverage and honors live local PID locks", async () => {
    const programKey = makeSolanaKey(58);
    const maker = makeSolanaKey(34);
    const taker = makeSolanaKey(35);
    const mint = makeSolanaKey(36);
    const programId = programKey.pubkey;
    const feedIdHex = `0x${"79".repeat(32)}`;
    const pythResolver = {
      kind: "PythPrice",
      config: {
        feedId: feedIdHex,
        targetPrice: 500n,
        expectedExpo: -8,
        maxConf: 50n,
        mode: "TouchGte",
        maxStaleness: 120n,
        touchChallengeWindow: 3600n,
      },
    };
    const betAddress = wire.deriveBetPda(programId, maker.pubkey, 1n);
    const betData = encodeBetAccountForTest({
      maker: maker.pubkey,
      taker: taker.pubkey,
      mint: mint.pubkey,
      status: "Locked",
      lockedAt: 10n,
      expiry: 100n,
      resolveDeadline: 9000n,
      resolver: pythResolver,
    });
    const oracleAddress = wire.bytesToPubkey(new Uint8Array(32).fill(88));
    const mock = createSolanaMock({
      programId,
      accounts: [solanaAccountEntry(betAddress, betData)],
      oracleAccounts: [
        {
          pubkey: oracleAddress,
          owner: wire.PYTH_RECEIVER_PROGRAM_ID,
          data: encodePriceUpdateForTest({
            feedIdHex,
            price: 150n, // below targetPrice=500 -> would tempt no-touch if prevPublishTime=0 were accepted
            publishTime: 120n,
            prevPublishTime: 0n,
          }),
        },
      ],
      clockTimestamp: 5000n,
    });
    const cycle = await runKeeperCycle({
      dryRun: true,
      lockFile: false,
      nowSec: 5000,
      fetchImpl: mock.fetchImpl,
      solana: [{ cluster: "localnet", rpcUrl: "http://mock-solana.local", programId }],
    });
    expect(cycle.decisions[0].status).toBe("touch_scan_truncated");
    expect(cycle.decisions[0].outcomeOrFlag).toBeUndefined();

    // A lock held by the current live local PID must not be stolen even if older than staleMs.
    const dir = makeTempDir();
    const lockPath = path.join(dir, "live-owner.lock");
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: process.pid, token: "live-token", createdAt: Date.now() - 900_000 })}\n`,
      "utf8",
    );
    const oldTime = new Date(Date.now() - 900_000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    expect(() => acquireKeeperLock(lockPath, { staleMs: 1_000 })).toThrow(KeeperLockError);
    fs.rmSync(lockPath, { force: true });
  });

  it("preserves EVM snapshots on getLogs/claimed errors, computes core & optimistic payouts, filters markets, and rejects expired/staked tickets", async () => {
    const challengerOnly = privateKeyToAccount(`0x${"55".repeat(32)}`);
    const designatedTaker = privateKeyToAccount(`0x${"66".repeat(32)}`);
    const stakedArbiter = OPTIMISTIC_ACCOUNT;

    const resolvedCoreBet = makeBet({
      maker: OPTIMISTIC_ACCOUNT.address,
      taker: OTHER_ACCOUNT.address,
      makerStake: 100n,
      takerStake: 150n,
      status: 4, // RESOLVED
      finalOutcome: 1, // MAKER_WINS -> 250
      resolver: OPTIMISTIC,
      resolverData: encodeOptimisticResolverData({
        arbiters: [stakedArbiter.address, THIRD_ACCOUNT.address],
        arbiterThreshold: 1,
        forbidStakedArbiter: true,
      }),
    });
    const openDesignatedBet = makeBet({
      maker: THIRD_ACCOUNT.address,
      taker: designatedTaker.address,
      makerStake: 40n,
      takerStake: 60n,
      acceptDeadline: 2000n,
      status: 1, // OPEN
    });
    const poolOne = makePool({ status: 2, finalOutcome: 0, totalPool: 80n });

    let failLogs = false;
    let failClaimed = false;
    let currentBlockHex = "0x100";
    const logRanges: Array<{ fromBlock: string; toBlock: string }> = [];

    const baseMock = createEvmMock({
      nextBetId: 3n,
      nextPoolId: 2n,
      bets: { "1": resolvedCoreBet, "2": openDesignatedBet },
      pools: { "1": poolOne },
      proposals: {
        [`${CORE.toLowerCase()}:1`]: makeProposal({
          status: 3, // ARBITRATED -> challenger wins 2x bond (2000)
          proposedOutcome: 2,
          finalOutcome: 1,
          refundBothBonds: false,
          proposer: OTHER_ACCOUNT.address,
          challenger: challengerOnly.address,
          bondAmount: 1000n,
        }),
      },
      poolBettors: { "1": [{ bettor: OPTIMISTIC_ACCOUNT.address, outcomes: [1] }] },
      poolUserStakes: {
        "1": {
          [OPTIMISTIC_ACCOUNT.address.toLowerCase()]: {
            total: 80n,
            outcomes: { 1: 80n, 2: 0n },
          },
        },
      },
    });

    const wrappedFetch = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "eth_blockNumber") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: currentBlockHex }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (req.method === "eth_getLogs") {
        if (failLogs) {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32005, message: "range limit" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        logRanges.push({
          fromBlock: String(req.params?.[0]?.fromBlock ?? ""),
          toBlock: String(req.params?.[0]?.toBlock ?? ""),
        });
      }
      if (req.method === "eth_call" && failClaimed) {
        const data = String(req.params?.[0]?.data ?? "");
        // claimed(uint256,address) selector on Core/Pool
        if (data.startsWith("0x2e64cec1") || data.startsWith("0xc884ef83") || data.length === 138) {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "rpc down" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return baseMock.fetchImpl(url, init);
    };

    const { companion, baseUrl } = await startCompanion({
      fetch: wrappedFetch,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: evmDeploymentRegistry(),
      evmLogChunkSize: 100,
      nowSec: 1500,
    });

    await companion.syncEvmOnce(31337);
    expect(logRanges.length).toBe(3); // 0..99, 100..199, 200..256

    // Incremental cursor with 64-block reorg lookback on next sync.
    logRanges.length = 0;
    currentBlockHex = "0x110";
    await companion.syncEvmOnce(31337);
    expect(logRanges).toHaveLength(1);
    expect(BigInt(logRanges[0].fromBlock)).toBe(0x100n - 64n);

    const health = await jsonRequest(`${baseUrl}/v1/health`);
    expect(health.body.counts.evmMarkets).toBe(3);
    expect(Object.keys(health.body.syncCursors).length).toBe(1);

    // 1. Resolved Core bet claimable payout uses normalized camelCase fields (250).
    const makerPortfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=evm&account=${OPTIMISTIC_ACCOUNT.address}`,
    );
    expect(
      makerPortfolio.body.claimablePayouts.find((p: any) => p.kind === "core" && p.marketId === "1")?.amount,
    ).toBe("250");

    // 2. Zero-stake challenger receives OptimisticBond 2x bond entitlement (2000).
    const challengerPortfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=evm&account=${challengerOnly.address}`,
    );
    expect(
      challengerPortfolio.body.claimablePayouts.find(
        (p: any) => p.action === "claimBond" && p.marketId === "1",
      )?.amount,
    ).toBe("2000");

    // 3. Unaccepted OPEN designated taker is NOT in activePositions; gets acceptBet pendingAction.
    const takerPortfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=evm&account=${designatedTaker.address}`,
    );
    expect(takerPortfolio.body.activePositions).toHaveLength(0);
    expect(
      takerPortfolio.body.pendingActions.some(
        (a: any) => a.action === "acceptBet" && a.marketId === "2" && a.amount === "60",
      ),
    ).toBe(true);

    // 4. GET /v1/markets supports status, participant, and witness filters.
    const openMarkets = await jsonRequest(`${baseUrl}/v1/markets?family=evm&status=open`);
    expect(openMarkets.body.markets.map((m: any) => `${m.kind}:${m.marketId}`)).toEqual(["core:2"]);
    const witnessMarkets = await jsonRequest(
      `${baseUrl}/v1/markets?family=evm&witness=${THIRD_ACCOUNT.address}`,
    );
    expect(witnessMarkets.body.markets.some((m: any) => m.kind === "core" && m.marketId === "1")).toBe(
      true,
    );
    const participantMarkets = await jsonRequest(
      `${baseUrl}/v1/markets?family=evm&participant=${challengerOnly.address}`,
    );
    expect(participantMarkets.body.markets.map((m: any) => `${m.kind}:${m.marketId}`)).toEqual([
      "core:1",
    ]);

    // 5. eth_getLogs error aborts syncEvmOnce without wiping existing pool positions.
    failLogs = true;
    await expect(companion.syncEvmOnce(31337)).rejects.toThrow();
    failLogs = false;
    const afterFailedLogs = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=evm&account=${OPTIMISTIC_ACCOUNT.address}`,
    );
    expect(
      afterFailedLogs.body.claimablePayouts.find((p: any) => p.kind === "pool" && p.marketId === "1")
        ?.amount,
    ).toBe("80");

    // 6. claimed() RPC error aborts syncEvmOnce rather than flipping claimed=1 -> 0.
    baseMock.state.claimed[`${POOL.toLowerCase()}:1:${OPTIMISTIC_ACCOUNT.address.toLowerCase()}`] = true;
    await companion.syncEvmOnce(31337);
    const afterClaimedTrue = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=evm&account=${OPTIMISTIC_ACCOUNT.address}`,
    );
    expect(
      afterClaimedTrue.body.claimablePayouts.some((p: any) => p.kind === "pool" && p.marketId === "1"),
    ).toBe(false);
    failClaimed = true;
    await expect(companion.syncEvmOnce(31337)).rejects.toThrow();
    failClaimed = false;
    const afterClaimedError = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=evm&account=${OPTIMISTIC_ACCOUNT.address}`,
    );
    expect(
      afterClaimedError.body.claimablePayouts.some((p: any) => p.kind === "pool" && p.marketId === "1"),
    ).toBe(false);

    // 7. Expired EVM mutual-resolve ticket is rejected with 400 signature_expired.
    const expiredDeadline = 1499n; // < nowSec=1500
    const expiredSig = await signEvmMutual({
      account: OPTIMISTIC_ACCOUNT,
      chainId: 31337,
      core: CORE,
      betId: 1n,
      outcome: 1,
      deadline: expiredDeadline,
    });
    const expiredRes = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "evm-mutual-resolve",
        chainId: 31337,
        core: CORE,
        betId: "1",
        outcome: 1,
        deadline: expiredDeadline.toString(),
        signer: OPTIMISTIC_ACCOUNT.address,
        signature: expiredSig,
      }),
    });
    expect(expiredRes.status).toBe(400);
    expect(expiredRes.body.error).toBe("signature_expired");

    // 8. Staked arbiter ticket is rejected with 403 staked_member_forbidden when forbidStakedArbiter=true.
    const stakedArbSig = await signEvmArbitrateDispute({
      account: stakedArbiter,
      chainId: 31337,
      resolver: OPTIMISTIC,
      core: CORE,
      marketId: 1n,
      rulingOutcome: 1,
      refundBothBonds: false,
    });
    const stakedArbRes = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "evm-optimistic-arbitrate",
        chainId: 31337,
        resolver: OPTIMISTIC,
        core: CORE,
        marketId: "1",
        rulingOutcome: 1,
        refundBothBonds: false,
        signer: stakedArbiter.address,
        signature: stakedArbSig,
      }),
    });
    expect(stakedArbRes.status).toBe(403);
    expect(stakedArbRes.body.error).toBe("staked_member_forbidden");
  });

  it("covers Round 2 regressions: live-RPC Solana staked witness PDA, cluster mismatch, fail-closed getProposal, secondary optimistic resolver, startBlock, deadline-gated actions, active bond positions, and Hermes expiry anchor", async () => {
    // 1. Live-RPC unindexed Solana Pool staked-witness check (derivePositionPda) & cluster mismatch rejection.
    const solProgram = makeSolanaKey(201).pubkey;
    const solMint = makeSolanaKey(202).pubkey;
    const solCreator = makeSolanaKey(203);
    const stakedWitness = makeSolanaKey(204);
    const cleanWitness = makeSolanaKey(205);
    const poolPda = wire.derivePoolPda(solProgram, solCreator.pubkey, 77n);
    const stakedPosPda = wire.derivePositionPda(solProgram, poolPda, stakedWitness.pubkey);

    const solPoolBytes = encodePoolAccountForTest({
      creator: solCreator.pubkey,
      mint: solMint,
      poolSeed: 77n,
      createdSlot: 333n,
      resolver: {
        kind: "SocialMultisigInline",
        config: {
          threshold: 1,
          allowEarlyResolve: true,
          forbidStakedWitness: true,
          witnesses: [stakedWitness.pubkey, cleanWitness.pubkey],
        },
      },
    });
    const stakedPosBytes = encodePoolPositionForTest({
      pool: poolPda,
      bettor: stakedWitness.pubkey,
      totalStake: 500n,
      outcomeStakes: [500n, 0n],
    });
    const solMock = createSolanaMock({
      programId: solProgram,
      accounts: [
        solanaAccountEntry(poolPda, solPoolBytes),
        solanaAccountEntry(stakedPosPda, stakedPosBytes),
      ],
    });
    const { companion: solComp, baseUrl: solBaseUrl } = await startCompanion({
      fetch: solMock.fetchImpl,
      solanaRpc: { devnet: "http://mock-solana.local/rpc" },
      solanaProgram: { devnet: solProgram },
      nowSec: 1500,
    });
    expect(solComp).toBeDefined();

    // Unindexed live-RPC check rejects staked witness via derivePositionPda (403, not 500 ReferenceError).
    const stakedVoteMsg = wire.formatSolanaWitnessVoteMessage({
      programId: solProgram,
      kind: "pool",
      marketPda: poolPda,
      createdSlot: 333n,
      outcome: 1,
    });
    const stakedVoteSig = solanaSignature(stakedWitness, stakedVoteMsg);
    const stakedVoteRes = await jsonRequest(`${solBaseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "solana-witness-vote",
        programId: solProgram,
        kind: "pool",
        marketPda: poolPda,
        createdSlot: "333",
        outcome: 1,
        signer: stakedWitness.pubkey,
        signature: stakedVoteSig,
      }),
    });
    expect(stakedVoteRes.status).toBe(403);
    expect(stakedVoteRes.body.error).toBe("staked_member_forbidden");

    // Passing a mismatched/unconfigured cluster ("localnet") cannot bypass RPC membership checks.
    const bypassAttempt = await jsonRequest(`${solBaseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "solana-witness-vote",
        cluster: "localnet",
        programId: solProgram,
        kind: "pool",
        marketPda: poolPda,
        createdSlot: "333",
        outcome: 1,
        signer: stakedWitness.pubkey,
        signature: stakedVoteSig,
      }),
    });
    expect(bypassAttempt.status).toBe(400);
    expect(bypassAttempt.body.error).toBe("cluster_mismatch");

    // Clean unstaked witness passes live-RPC check.
    const cleanVoteMsg = wire.formatSolanaWitnessVoteMessage({
      programId: solProgram,
      kind: "pool",
      marketPda: poolPda,
      createdSlot: 333n,
      outcome: 1,
    });
    const cleanVoteSig = solanaSignature(cleanWitness, cleanVoteMsg);
    const cleanVoteRes = await jsonRequest(`${solBaseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "solana-witness-vote",
        cluster: "devnet",
        programId: solProgram,
        kind: "pool",
        marketPda: poolPda,
        createdSlot: "333",
        outcome: 1,
        signer: cleanWitness.pubkey,
        signature: cleanVoteSig,
      }),
    });
    expect(cleanVoteRes.status).toBe(200);

    // 2. Solana optimistic active bond positions + participant filter + expired ResolveBet suppression.
    const solBetPda = makeSolanaKey(206).pubkey;
    const solProposer = makeSolanaKey(207).pubkey;
    const solChallenger = makeSolanaKey(208).pubkey;
    const solOptStatePda = wire.deriveOptimisticStatePda(solProgram, solBetPda);
    solMock.state.accounts.push(
      solanaAccountEntry(
        solBetPda,
        encodeBetAccountForTest({
          maker: solCreator.pubkey,
          taker: cleanWitness.pubkey,
          mint: solMint,
          status: "Locked",
          expiry: 1400n,
          resolveDeadline: 2000n,
          resolver: {
            kind: "OptimisticBond",
            config: {
              bondAmount: 777n,
              challengeWindow: 300n,
              settlementBuffer: 300n,
              allowEarlyPropose: true,
              forbidStakedArbiter: false,
              arbiterThreshold: 1,
              arbiters: { kind: "Inline", witnesses: [cleanWitness.pubkey] },
            },
          },
        }),
      ),
      solanaAccountEntry(
        solOptStatePda,
        encodeOptimisticStateForTest({
          marketKind: "Core",
          status: "Challenged",
          market: solBetPda,
          proposer: solProposer,
          challenger: solChallenger,
          bondAmount: 777n,
          proposedAt: 1300n,
          challengeDeadline: 1600n,
        }),
      ),
    );
    await solComp.syncSolanaOnce("devnet");
    const solProposerPort = await jsonRequest(
      `${solBaseUrl}/v1/portfolio?family=solana&account=${solProposer}`,
    );
    expect(
      solProposerPort.body.activePositions.some(
        (p: any) => p.role === "proposer" && p.bondAmount === "777",
      ),
    ).toBe(true);
    const solParticipantMarkets = await jsonRequest(
      `${solBaseUrl}/v1/markets?family=solana&participant=${solChallenger}`,
    );
    expect(solParticipantMarkets.body.markets.some((m: any) => m.address === solBetPda)).toBe(true);

    // 3. EVM secondary OptimisticBondResolver, startBlock, fail-closed getProposal RPC error,
    //    active bond positions, and expired resolve suppression.
    const secondaryOptimistic = "0x8888888888888888888888888888888888888888";
    const proposerOnly = privateKeyToAccount(`0x${"71".repeat(32)}`);
    const challengerTwo = privateKeyToAccount(`0x${"72".repeat(32)}`);
    let failGetProposal = false;
    const logFromBlocks: string[] = [];

    const activeChallengedBet = makeBet({
      maker: OPTIMISTIC_ACCOUNT.address,
      taker: OTHER_ACCOUNT.address,
      status: 2, // LOCKED
      resolver: secondaryOptimistic,
      resolveDeadline: 3000n,
      resolverData: encodeOptimisticResolverData({ arbiters: [THIRD_ACCOUNT.address], bondAmount: 900n }),
    });
    const expiredFinalizedBet = makeBet({
      maker: OPTIMISTIC_ACCOUNT.address,
      taker: OTHER_ACCOUNT.address,
      status: 2, // LOCKED but past resolveDeadline=1400 (< nowSec=1500)
      resolver: OPTIMISTIC,
      resolveDeadline: 1400n,
      resolverData: encodeOptimisticResolverData({ arbiters: [THIRD_ACCOUNT.address], bondAmount: 400n }),
    });

    const evmBaseMock = createEvmMock({
      nextBetId: 3n,
      nextPoolId: 2n,
      bets: { "1": activeChallengedBet, "2": expiredFinalizedBet },
      pools: { "1": makePool() },
      proposals: {
        [`${CORE.toLowerCase()}:1`]: makeProposal({
          status: 2, // CHALLENGED
          proposer: proposerOnly.address,
          challenger: challengerTwo.address,
          bondAmount: 900n,
          challengeDeadline: 1800n,
          resolveDeadline: 3000n,
        }),
        [`${CORE.toLowerCase()}:2`]: makeProposal({
          status: 3, // ARBITRATED, but market is past resolveDeadline=1400
          proposer: proposerOnly.address,
          challenger: challengerTwo.address,
          proposedOutcome: 1,
          finalOutcome: 1,
          bondAmount: 400n,
          challengeDeadline: 1200n,
          resolveDeadline: 1400n,
        }),
      },
    });
    const getProposalTargets: string[] = [];
    const wrappedEvmFetch = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "eth_blockNumber") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: "0x200" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (req.method === "eth_getLogs") {
        logFromBlocks.push(String(req.params?.[0]?.fromBlock ?? ""));
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (req.method === "eth_call") {
        const to = String(req.params?.[0]?.to ?? "").toLowerCase();
        const data = String(req.params?.[0]?.data ?? "");
        // getProposal(address,uint256) selector: 0xc8fc56e8 or decode check
        try {
          const dec = decodeFunctionData({ abi: OPTIMISTIC_BOND_RESOLVER_ABI, data: data as any });
          if (dec.functionName === "getProposal") {
            getProposalTargets.push(to);
            if (failGetProposal) {
              return new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  error: { code: -32005, message: "rate limit exceeded" },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
          }
        } catch {
          // Not a getProposal call.
        }
      }
      return evmBaseMock.fetchImpl(url, init);
    };

    const { companion: evmComp, baseUrl: evmBaseUrl } = await startCompanion({
      fetch: wrappedEvmFetch,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: {
        31337: {
          ...evmDeploymentRegistry()[31337],
          startBlock: 450,
        },
      },
      evmLogChunkSize: 100,
      nowSec: 1500,
    });
    await evmComp.syncEvmOnce(31337);

    // startBlock=450 (0x1c2) honored on initial sync rather than scanning from 0x0.
    expect(BigInt(logFromBlocks[0])).toBe(450n);
    // Secondary custom OptimisticBondResolver queried at its own address, not manifest default.
    expect(getProposalTargets).toContain(secondaryOptimistic.toLowerCase());

    // Active CHALLENGED bond shows in activePositions for non-bettor proposer.
    const proposerPort = await jsonRequest(
      `${evmBaseUrl}/v1/portfolio?family=evm&account=${proposerOnly.address}`,
    );
    expect(
      proposerPort.body.activePositions.some(
        (p: any) => p.marketId === "1" && p.role === "proposer" && p.bondAmount === "900",
      ),
    ).toBe(true);

    // Expired market #2 (resolveDeadline=1400 < nowSec=1500) lists triggerTimeoutVoid, NOT optimistic resolve.
    const market2Actions = proposerPort.body.pendingActions.filter((a: any) => a.marketId === "2");
    expect(market2Actions.some((a: any) => a.action === "resolve")).toBe(false);
    expect(market2Actions.some((a: any) => a.action === "triggerTimeoutVoid")).toBe(true);

    // Transient RPC failure on getProposal aborts syncEvmOnce before wiping proposal_json.
    failGetProposal = true;
    await expect(evmComp.syncEvmOnce(31337)).rejects.toThrow(/rate limit/i);
    failGetProposal = false;
    const afterFailedProposal = await jsonRequest(
      `${evmBaseUrl}/v1/portfolio?family=evm&account=${proposerOnly.address}`,
    );
    expect(
      afterFailedProposal.body.activePositions.some(
        (p: any) => p.marketId === "1" && p.role === "proposer" && p.bondAmount === "900",
      ),
    ).toBe(true);

    // 4. Keeper Hermes expiry-anchor check rejects stale/non-crossing updates and accepts crossing anchors.
    const feedIdHex = `0x${"42".repeat(32)}`;
    const pythBetPda = makeSolanaKey(210).pubkey;
    const pythSolMock = createSolanaMock({
      programId: solProgram,
      clockTimestamp: 2050n,
      accounts: [
        solanaAccountEntry(
          pythBetPda,
          encodeBetAccountForTest({
            maker: solCreator.pubkey,
            taker: cleanWitness.pubkey,
            mint: solMint,
            status: "Locked",
            expiry: 2000n,
            resolveDeadline: 5000n,
            resolver: {
              kind: "PythPrice",
              config: {
                feedId: feedIdHex,
                targetPrice: 100_000_00000n,
                maxConf: 500_00000n,
                expectedExpo: -8,
                maxStaleness: 60n,
                touchChallengeWindow: 0n,
                mode: "ExpiryGte",
              },
            },
          }),
        ),
      ],
      oracleAccounts: [],
    });

    let hermesPublishTime = 2500; // stale (> 2000 + 60)
    let hermesPrevPublishTime = 1995;
    const keeperFetch = async (url: string, init?: RequestInit) => {
      if (url.startsWith("http://hermes.mock")) {
        expect(url).toContain("/v2/updates/price/2000?");
        return new Response(
          JSON.stringify({
            binary: { encoding: "base64", data: ["AAAA"] },
            parsed: [
              {
                id: "42".repeat(32),
                price: {
                  price: "10500000000",
                  conf: "100000",
                  expo: -8,
                  publish_time: hermesPublishTime,
                },
                metadata: { prev_publish_time: hermesPrevPublishTime },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return pythSolMock.fetchImpl(url, init);
    };

    const staleReport = await runKeeperCycle({
      dryRun: true,
      fetchImpl: keeperFetch,
      solana: [
        {
          cluster: "devnet",
          rpcUrl: "http://mock-solana.local/rpc",
          programId: solProgram,
          hermesUrl: "http://hermes.mock",
        },
      ],
    });
    expect(staleReport.solana[0].decisions[0].reason).toBe("no_onchain_price_update");

    hermesPublishTime = 2010; // inside [2000, 2060] with prev=1995 < 2000
    const validReport = await runKeeperCycle({
      dryRun: true,
      fetchImpl: keeperFetch,
      solana: [
        {
          cluster: "devnet",
          rpcUrl: "http://mock-solana.local/rpc",
          programId: solProgram,
          hermesUrl: "http://hermes.mock",
        },
      ],
    });
    expect(validReport.solana[0].decisions[0].reason).toBe("hermes_update_available_needs_post");

    // 5. Hostile fallback-only custom resolver returning empty '0x' on getProposal cannot DoS chain indexing,
    //    and inferStartBlockFromBroadcast skips unrelated broadcasts that lack the manifest pool address.
    const hostileResolver = "0x7777777777777777777777777777777777777777";
    const tmpRepo = makeTempDir();
    const deployPath = path.join(tmpRepo, "deployments", "31337.json");
    fs.mkdirSync(path.dirname(deployPath), { recursive: true });
    fs.writeFileSync(
      deployPath,
      JSON.stringify({
        chainId: 31337,
        contracts: evmDeploymentRegistry()[31337].contracts,
      }),
      "utf8",
    );
    const strayBroadcastDir = path.join(tmpRepo, "broadcast", "DeployOpenBet.s.sol", "31337");
    const matchingBroadcastDir = path.join(tmpRepo, "broadcast", "DeployLocalDev.s.sol", "31337");
    fs.mkdirSync(strayBroadcastDir, { recursive: true });
    fs.mkdirSync(matchingBroadcastDir, { recursive: true });
    fs.writeFileSync(
      path.join(strayBroadcastDir, "run-latest.json"),
      JSON.stringify({
        receipts: [{ contractAddress: "0x1111111111111111111111111111111111111111", blockNumber: "0x1f4" }],
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(matchingBroadcastDir, "run-latest.json"),
      JSON.stringify({
        receipts: [{ contractAddress: POOL, blockNumber: "0x0a" }],
      }),
      "utf8",
    );

    const inferredFromBlocks: string[] = [];
    const hostileMock = createEvmMock({
      nextBetId: 3n,
      nextPoolId: 2n,
      bets: {
        "1": makeBet({
          maker: proposerOnly.address,
          taker: challengerTwo.address,
          status: 2,
          resolver: hostileResolver,
          resolverData: encodeOptimisticResolverData({ arbiters: [THIRD_ACCOUNT.address] }),
        }),
        "2": makeBet({
          maker: OPTIMISTIC_ACCOUNT.address,
          taker: OTHER_ACCOUNT.address,
          status: 2,
          resolver: OPTIMISTIC,
          resolverData: encodeOptimisticResolverData({ arbiters: [THIRD_ACCOUNT.address] }),
        }),
      },
      pools: { "1": makePool() },
    });
    const hostileFetch = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "eth_blockNumber") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: "0x200" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (req.method === "eth_getLogs") {
        inferredFromBlocks.push(String(req.params?.[0]?.fromBlock ?? ""));
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (
        req.method === "eth_call" &&
        String(req.params?.[0]?.to ?? "").toLowerCase() === hostileResolver.toLowerCase()
      ) {
        // Hostile fallback-only contract returns 0-length bytes ("0x") on getProposal.
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: "0x" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return hostileMock.fetchImpl(url, init);
    };

    const { companion: resilientComp, baseUrl: resilientUrl } = await startCompanion({
      repoRoot: tmpRepo,
      fetch: hostileFetch,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: deployPath,
      evmLogChunkSize: 1000,
      nowSec: 1500,
    });
    await resilientComp.syncEvmOnce(31337);
    expect(BigInt(inferredFromBlocks[0])).toBe(10n);
    const resilientMarkets = await jsonRequest(`${resilientUrl}/v1/markets?family=evm`);
    expect(resilientMarkets.body.markets.length).toBe(3);
  });
});

/* -------------------------------------------------------------------------- */
/* Wave 2 v1.2 feature tests                                                  */
/* -------------------------------------------------------------------------- */

function orderEvmDeployment() {
  return {
    31337: {
      chainId: 31337,
      contracts: {
        core: CORE,
        pool: POOL,
        socialMultisigResolver: SOCIAL,
        chainlinkPriceResolver: CHAINLINK,
        optimisticBondResolver: OPTIMISTIC,
        order: ORDER,
        nativeRouter: NATIVE_ROUTER,
      },
    },
  };
}

describe("v1.2 companion and keeper features", () => {
  it("fails over across EVM and Solana RPC pools on primary transport/5xx failures for companion and keeper", async () => {
    const evmMock = createEvmMock({
      nextBetId: 2n,
      nextPoolId: 1n,
      bets: { "1": makeBet() },
    });
    const seenUrls: string[] = [];
    const companionFetch = async (url: string, init?: RequestInit) => {
      seenUrls.push(url);
      if (url.startsWith("http://primary-evm.local")) {
        return new Response("upstream unavailable", { status: 503 });
      }
      if (url.startsWith("http://fallback-evm.local")) {
        return evmMock.fetchImpl(url, init);
      }
      throw new Error(`unexpected url ${url}`);
    };
    const { companion, baseUrl } = await startCompanion({
      fetch: companionFetch,
      evmRpc: { 31337: "http://primary-evm.local/rpc?token=supersecretvalue" },
      evmRpcFallbacks: { 31337: ["http://fallback-evm.local/rpc"] },
      evmDeployment: evmDeploymentRegistry(),
      nowSec: 1300,
    });
    await companion.syncEvmOnce(31337);
    expect(seenUrls).toContain("http://primary-evm.local/rpc?token=supersecretvalue");
    expect(seenUrls).toContain("http://fallback-evm.local/rpc");
    const health = await jsonRequest(`${baseUrl}/v1/health`);
    expect(health.body.rpcHealth.evm["31337"].failoversTotal).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(health.body.rpcHealth)).not.toContain("supersecretvalue");
    const markets = await jsonRequest(`${baseUrl}/v1/markets?family=evm`);
    expect(markets.body.markets.length).toBe(1);

    const solProgram = makeSolanaKey(101).pubkey;
    const solMaker = makeSolanaKey(102);
    const solMint = makeSolanaKey(103);
    const solBet = wire.deriveBetPda(solProgram, solMaker.pubkey, 1n);
    const solMock = createSolanaMock({
      programId: solProgram,
      accounts: [
        solanaAccountEntry(
          solBet,
          encodeBetAccountForTest({
            maker: solMaker.pubkey,
            mint: solMint.pubkey,
            status: "Open",
            createdSlot: 100n,
            resolver: {
              kind: "SocialMultisigInline",
              config: {
                witnesses: [solMaker.pubkey],
                threshold: 1,
                allowEarlyResolve: true,
                forbidStakedWitness: false,
              },
            },
          }),
        ),
      ],
    });
    const seenSolUrls: string[] = [];
    const solFetch = async (url: string, init?: RequestInit) => {
      seenSolUrls.push(url);
      if (url.startsWith("http://primary-sol.local")) {
        throw new Error("socket hang up");
      }
      if (url.startsWith("http://fallback-sol.local")) {
        return solMock.fetchImpl(url, init);
      }
      throw new Error(`unexpected sol url ${url}`);
    };
    const { companion: solCompanion, baseUrl: solBaseUrl } = await startCompanion({
      fetch: solFetch,
      solanaRpc: { localnet: "http://primary-sol.local/rpc" },
      solanaRpcFallbacks: { localnet: ["http://fallback-sol.local/rpc"] },
      solanaProgram: { localnet: solProgram },
      nowSec: 1300,
    });
    await solCompanion.syncSolanaOnce("localnet", solProgram);
    expect(seenSolUrls).toContain("http://primary-sol.local/rpc");
    expect(seenSolUrls).toContain("http://fallback-sol.local/rpc");
    const solHealth = await jsonRequest(`${solBaseUrl}/v1/health`);
    expect(solHealth.body.rpcHealth.solana.localnet.failoversTotal).toBeGreaterThanOrEqual(1);
    const solMarkets = await jsonRequest(`${solBaseUrl}/v1/markets?family=solana`);
    expect(solMarkets.body.markets.length).toBe(1);

    // Keeper EVM transport failover.
    const keeperEvmMock = createEvmMock({
      nextBetId: 2n,
      nextPoolId: 1n,
      bets: { "1": makeBet({ resolveDeadline: 5000n }) },
      proposals: {
        [`${CORE.toLowerCase()}:1`]: makeProposal({
          status: 1,
          proposedOutcome: 1,
          challengeDeadline: 1500n,
        }),
      },
    });
    const keeperFetch = async (url: string, init?: RequestInit) => {
      if (url.startsWith("http://keeper-primary-evm.local")) {
        throw new Error("fetch failed");
      }
      if (url.startsWith("http://keeper-primary-sol.local")) {
        return new Response("bad gateway", { status: 502 });
      }
      if (url.startsWith("http://keeper-fallback-evm.local")) {
        return keeperEvmMock.fetchImpl(url, init);
      }
      if (url.startsWith("http://keeper-fallback-sol.local")) {
        return solMock.fetchImpl(url, init);
      }
      throw new Error(`unexpected keeper url ${url}`);
    };
    const registry = createKeeperMetricsRegistry();
    const evmRun = await runKeeperCycle({
      dryRun: true,
      lockFile: false,
      nowSec: 2000,
      fetchImpl: keeperFetch,
      metricsRegistry: registry,
      evm: [
        {
          ...keeperEvmConfig(),
          rpcUrl: "http://keeper-primary-evm.local/rpc",
          rpcFallbacks: ["http://keeper-fallback-evm.local/rpc"],
        },
      ],
    });
    expect(evmRun.decisions[0].status).toBe("ready");
    expect(evmRun.decisions[0].action).toBe("resolve");
    expect(evmRun.evm[0].rpcHealth.failoversTotal).toBeGreaterThanOrEqual(1);

    const solRun = await runKeeperCycle({
      dryRun: true,
      lockFile: false,
      nowSec: 1300,
      fetchImpl: keeperFetch,
      metricsRegistry: registry,
      solana: [
        {
          cluster: "localnet",
          programId: solProgram,
          rpcUrl: "http://keeper-primary-sol.local/rpc",
          rpcFallbacks: ["http://keeper-fallback-sol.local/rpc"],
        },
      ],
    });
    expect(solRun.solana[0].rpcHealth.failoversTotal).toBeGreaterThanOrEqual(1);
    expect(solRun.metrics.rpcFailoversTotal).toBeGreaterThanOrEqual(2);
  });

  it("rolls back EVM block-hash reorgs while ignoring lagging fallback RPCs and unsupported block tags", async () => {
    const hexHash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
    const mock = createEvmMock({
      nextBetId: 3n,
      nextPoolId: 1n,
      bets: { "1": makeBet(), "2": makeBet({ maker: THIRD_ACCOUNT.address }) },
    });
    let latestBlock = 101n;
    let rejectPinnedCalls = false;
    const blocks = new Map<bigint, { hash: string; parentHash: string }>([
      [100n, { hash: hexHash(0x100), parentHash: hexHash(0x0ff) }],
      [101n, { hash: hexHash(0x101), parentHash: hexHash(0x100) }],
    ]);
    const jsonResponse = (req: any, result: any) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const reorgFetch = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "eth_blockNumber") {
        return jsonResponse(req, `0x${latestBlock.toString(16)}`);
      }
      if (req.method === "eth_getBlockByNumber") {
        const tag = String(req.params?.[0] ?? "latest");
        const num = tag === "latest" ? latestBlock : BigInt(tag);
        const block = blocks.get(num);
        return jsonResponse(
          req,
          block
            ? {
                number: `0x${num.toString(16)}`,
                hash: block.hash,
                parentHash: block.parentHash,
                timestamp: "0x1",
              }
            : null,
        );
      }
      if (req.method === "eth_call" && rejectPinnedCalls && req.params?.[1] !== "latest") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32602, message: "invalid params: unsupported block tag" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return mock.fetchImpl(url, init);
    };
    const { companion, baseUrl } = await startCompanion({
      fetch: reorgFetch,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: evmDeploymentRegistry(),
      nowSec: 1300,
    });
    await companion.syncEvmOnce(31337);
    let markets = await jsonRequest(`${baseUrl}/v1/markets?family=evm`);
    expect(markets.body.markets).toHaveLength(2);
    const storedBefore = companion.evmIndexer
      .getBlockHashes(31337)
      .map((row: any) => Number(row.block_number));
    expect(storedBefore).toContain(100);
    expect(storedBefore).toContain(101);

    // Lagging fallback: safeTip drops to 100 with a matching hash — no rollback.
    latestBlock = 100n;
    mock.state.nextBetId = 2n;
    delete mock.state.bets["2"];
    const lagResult = await companion.syncEvmOnce(31337);
    expect(lagResult.lagging).toBe(true);
    markets = await jsonRequest(`${baseUrl}/v1/markets?family=evm`);
    expect(markets.body.markets).toHaveLength(2);
    const cursorAfterLag = companion.db
      .prepare("SELECT cursor_value FROM sync_cursors")
      .get() as any;
    expect(cursorAfterLag.cursor_value).toBe("101");

    // Confirmed reorg at block 101: hash changes and bet 2 disappears.
    latestBlock = 101n;
    blocks.set(101n, { hash: hexHash(0x201), parentHash: hexHash(0x100) });
    const reorgResult = await companion.syncEvmOnce(31337);
    expect(reorgResult.reorg).toBe(true);
    expect(reorgResult.reorgAncestor).toBe("100");
    markets = await jsonRequest(`${baseUrl}/v1/markets?family=evm`);
    expect(markets.body.markets).toHaveLength(1);

    // Pinned eth_call fails on a lightweight RPC: clean fallback to "latest".
    mock.state.nextBetId = 3n;
    mock.state.bets["2"] = makeBet({ maker: THIRD_ACCOUNT.address });
    latestBlock = 101n;
    rejectPinnedCalls = true;
    await companion.syncEvmOnce(31337);
    markets = await jsonRequest(`${baseUrl}/v1/markets?family=evm`);
    expect(markets.body.markets).toHaveLength(2);
  });

  it("indexes EVM OpenBetOrder markets/positions and relays evm-order-invite tickets", async () => {
    const filler = OTHER_ACCOUNT.address;
    const orderOne = makeOrder({
      maker: OPTIMISTIC_ACCOUNT.address,
      gateSigner: OPTIMISTIC_ACCOUNT.address,
      resolver: OPTIMISTIC,
      status: 1,
      finalOutcome: 0,
      filledTakerStake: 200n,
      matchedMakerStake: 400n,
    });
    const orderTwo = makeOrder({
      maker: OPTIMISTIC_ACCOUNT.address,
      gateSigner: OPTIMISTIC_ACCOUNT.address,
      resolver: OPTIMISTIC,
      status: 3,
      finalOutcome: 2,
      filledTakerStake: 200n,
      matchedMakerStake: 400n,
    });
    const mock = createEvmMock({
      nextBetId: 1n,
      nextPoolId: 1n,
      nextOrderId: 3n,
      orderAddress: ORDER,
      orders: { "1": orderOne, "2": orderTwo },
      orderFills: {
        "1": { [filler.toLowerCase()]: { fillAmount: 100n, matchedMaker: 200n } },
        "2": { [filler.toLowerCase()]: { fillAmount: 100n, matchedMaker: 200n } },
      },
    });
    const orderFilledTopic = keccak256(
      utf8ToBytes("OrderFilled(uint256,address,uint256,uint256,uint256,uint256)"),
    );
    const orderFetch = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "eth_getLogs" && String(req.params?.[0]?.address).toLowerCase() === ORDER.toLowerCase()) {
        const logs = ["1", "2"].map((id) => ({
          address: ORDER,
          topics: [
            orderFilledTopic,
            `0x${BigInt(id).toString(16).padStart(64, "0")}`,
            `0x${"0".repeat(24)}${filler.slice(2).toLowerCase()}`,
          ],
          data: "0x",
        }));
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: logs }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return mock.fetchImpl(url, init);
    };
    const { companion, baseUrl } = await startCompanion({
      fetch: orderFetch,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: orderEvmDeployment(),
      nowSec: 1500,
    });
    await companion.syncEvmOnce(31337);

    const markets = await jsonRequest(`${baseUrl}/v1/markets?family=evm`);
    expect(markets.status).toBe(200);
    const orderMarkets = markets.body.markets.filter((m: any) => m.kind === "order");
    expect(orderMarkets.map((m: any) => `${m.marketId}:${m.statusName}`).sort()).toEqual([
      "1:OPEN",
      "2:RESOLVED",
    ]);
    const portfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=evm&account=${filler}`,
    );
    expect(portfolio.body.activePositions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "order",
          marketId: "1",
          fillAmount: "100",
          matchedMaker: "200",
        }),
      ]),
    );
    expect(portfolio.body.claimablePayouts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "order", marketId: "2", amount: "300" }),
      ]),
    );
    const inbox = await jsonRequest(`${baseUrl}/v1/resolver-inbox?family=evm`);
    expect(inbox.status).toBe(200);
    expect(inbox.body.markets.some((m: any) => m.kind === "order" && m.marketId === "1")).toBe(true);

    const deadline = 1800000000n;
    const validSig = await signEvmOrderInvite({
      account: OPTIMISTIC_ACCOUNT,
      chainId: 31337,
      order: ORDER,
      orderId: 1n,
      filler,
      deadline,
    });
    const validResponse = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "evm-order-invite",
        chainId: 31337,
        order: ORDER,
        orderId: "1",
        filler,
        deadline: deadline.toString(),
        signer: OPTIMISTIC_ACCOUNT.address,
        signature: validSig,
      }),
    });
    expect(validResponse.status, JSON.stringify(validResponse.body)).toBe(200);
    expect(validResponse.body.ticket.order).toBe(ORDER);
    expect(validResponse.body.ticket.orderId).toBe("1");
    expect(validResponse.body.ticket.filler).toBe(filler.toLowerCase());
    expect(validResponse.body.ticket.marketKey).toBe(`evm:31337:${ORDER}:1`);

    // Wrong signer (valid signature but not the order gateSigner) -> 403.
    const outsiderSig = await signEvmOrderInvite({
      account: OTHER_ACCOUNT,
      chainId: 31337,
      order: ORDER,
      orderId: 1n,
      filler,
      deadline,
    });
    const wrongSigner = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "evm-order-invite",
        chainId: 31337,
        order: ORDER,
        orderId: "1",
        filler,
        deadline: deadline.toString(),
        signer: OTHER_ACCOUNT.address,
        signature: outsiderSig,
      }),
    });
    expect(wrongSigner.status).toBe(403);
    expect(wrongSigner.body.error).toBe("unauthorized_signer");

    // Tampered filler -> signature mismatch -> 400.
    const tampered = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "evm-order-invite",
        chainId: 31337,
        order: ORDER,
        orderId: "1",
        filler: OPTIMISTIC_ACCOUNT.address,
        deadline: deadline.toString(),
        signer: OPTIMISTIC_ACCOUNT.address,
        signature: validSig,
      }),
    });
    expect(tampered.status).toBe(400);
    expect(tampered.body.error).toBe("invalid_signature");

    // Closed order -> 400 order_not_open.
    const closedSig = await signEvmOrderInvite({
      account: OPTIMISTIC_ACCOUNT,
      chainId: 31337,
      order: ORDER,
      orderId: 2n,
      filler,
      deadline,
    });
    const closedRes = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "evm-order-invite",
        chainId: 31337,
        order: ORDER,
        orderId: "2",
        filler,
        deadline: deadline.toString(),
        signer: OPTIMISTIC_ACCOUNT.address,
        signature: closedSig,
      }),
    });
    expect(closedRes.status).toBe(400);
    expect(closedRes.body.error).toBe("order_not_open");
  });

  it("indexes Solana OrderAccount/OrderFillAccount and relays solana-order-invite tickets", async () => {
    const programKey = makeSolanaKey(71);
    const maker = makeSolanaKey(72);
    const filler = makeSolanaKey(73);
    const gateSigner = makeSolanaKey(74);
    const outsider = makeSolanaKey(75);
    const mint = makeSolanaKey(76);
    const programId = programKey.pubkey;
    const orderPda = wire.deriveOrderPda(programId, maker.pubkey, 9n);
    const fillPda = wire.deriveOrderFillPda(programId, orderPda, filler.pubkey);
    const socialResolver = {
      kind: "SocialMultisigInline",
      config: {
        witnesses: [maker.pubkey],
        threshold: 1,
        allowEarlyResolve: true,
        forbidStakedWitness: false,
      },
    };
    const orderBytes = encodeOrderAccountForTest({
      maker: maker.pubkey,
      mint: mint.pubkey,
      gateSigner: gateSigner.pubkey,
      status: "Open",
      finalOutcome: "Void",
      fillerCount: 1,
      orderSeed: 9n,
      createdSlot: 200n,
      filledTakerStake: 100n,
      matchedMakerStake: 42n,
      resolver: socialResolver,
    });
    const fillBytes = encodeOrderFillAccountForTest({
      order: orderPda,
      filler: filler.pubkey,
      claimed: false,
      takerStake: 100n,
      matchedMakerStake: 42n,
    });
    const solanaMock = createSolanaMock({
      programId,
      accounts: [
        solanaAccountEntry(orderPda, orderBytes),
        solanaAccountEntry(fillPda, fillBytes),
      ],
    });
    const { companion, baseUrl } = await startCompanion({
      fetch: solanaMock.fetchImpl,
      solanaRpc: { localnet: "http://mock-solana.local" },
      solanaProgram: { localnet: programId },
      nowSec: 1_500_000_000,
    });
    await companion.syncSolanaOnce("localnet", programId);

    const markets = await jsonRequest(`${baseUrl}/v1/markets?family=solana`);
    expect(
      markets.body.markets.some((m: any) => m.kind === "order" && m.address === orderPda),
    ).toBe(true);
    const portfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=solana&account=${filler.pubkey}`,
    );
    expect(portfolio.body.activePositions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "order",
          address: fillPda,
          marketId: orderPda,
          fillAmount: "100",
          matchedMaker: "42",
        }),
      ]),
    );

    const deadline = 1_800_000_000n;
    const message = wire.formatSolanaOrderInviteMessage({
      programId,
      order: orderPda,
      createdSlot: 200n,
      filler: filler.pubkey,
      deadline,
    });
    const validResponse = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "solana-order-invite",
        cluster: "localnet",
        programId,
        order: orderPda,
        createdSlot: "200",
        filler: filler.pubkey,
        deadline: deadline.toString(),
        signer: gateSigner.pubkey,
        signature: solanaSignature(gateSigner, message),
      }),
    });
    expect(validResponse.status, JSON.stringify(validResponse.body)).toBe(200);
    expect(validResponse.body.ticket.order).toBe(orderPda);
    expect(validResponse.body.ticket.filler).toBe(filler.pubkey);
    expect(validResponse.body.ticket.marketKey).toBe(`solana:localnet:${programId}:${orderPda}`);

    const wrongSigner = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "solana-order-invite",
        cluster: "localnet",
        programId,
        order: orderPda,
        createdSlot: "200",
        filler: filler.pubkey,
        deadline: deadline.toString(),
        signer: outsider.pubkey,
        signature: solanaSignature(outsider, message),
      }),
    });
    expect(wrongSigner.status).toBe(403);
    expect(wrongSigner.body.error).toBe("unauthorized_signer");

    const tampered = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "solana-order-invite",
        cluster: "localnet",
        programId,
        order: orderPda,
        createdSlot: "200",
        filler: maker.pubkey,
        deadline: deadline.toString(),
        signer: gateSigner.pubkey,
        signature: solanaSignature(gateSigner, message),
      }),
    });
    expect(tampered.status).toBe(400);
    expect(tampered.body.error).toBe("invalid_signature");
  });

  it("handles Solana WebSocket program notifications, OBCLOSED tombstones, stale-slot guards, and log-triggered pruning", async () => {
    FakeWebSocket.instances.length = 0;
    const programKey = makeSolanaKey(81);
    const maker = makeSolanaKey(82);
    const filler = makeSolanaKey(83);
    const gateSigner = makeSolanaKey(84);
    const mint = makeSolanaKey(85);
    const programId = programKey.pubkey;
    const orderPda = wire.deriveOrderPda(programId, maker.pubkey, 5n);
    const fillPda = wire.deriveOrderFillPda(programId, orderPda, filler.pubkey);
    const resolver = {
      kind: "SocialMultisigInline",
      config: {
        witnesses: [maker.pubkey],
        threshold: 1,
        allowEarlyResolve: true,
        forbidStakedWitness: false,
      },
    };
    const orderBytes = encodeOrderAccountForTest({
      maker: maker.pubkey,
      mint: mint.pubkey,
      gateSigner: gateSigner.pubkey,
      status: "Open",
      finalOutcome: "Void",
      fillerCount: 1,
      orderSeed: 5n,
      createdSlot: 250n,
      filledTakerStake: 100n,
      matchedMakerStake: 42n,
      resolver,
    });
    const fillBytes = encodeOrderFillAccountForTest({
      order: orderPda,
      filler: filler.pubkey,
      claimed: false,
      takerStake: 100n,
      matchedMakerStake: 42n,
    });
    const solanaMock = createSolanaMock({ programId, accounts: [] });
    const { companion, baseUrl } = await startCompanion({
      fetch: solanaMock.fetchImpl,
      solanaRpc: { localnet: "http://mock-solana.local" },
      solanaProgram: { localnet: programId },
      solanaWsUrl: "ws://mock-solana.local/ws",
      WebSocketImpl: FakeWebSocket,
      nowSec: 1_500_000_000,
    });
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    expect(ws).toBeTruthy();
    expect(ws.url).toBe("ws://mock-solana.local/ws");
    ws.triggerOpen();
    const methods = ws.sent.map((payload) => payload.method);
    expect(methods).toContain("programSubscribe");
    expect(methods).toContain("logsSubscribe");
    const programSub = ws.sent.find((payload) => payload.method === "programSubscribe");
    expect(programSub.params[0]).toBe(programId);
    expect(programSub.params[1]).toMatchObject({ encoding: "base64" });
    const logsSub = ws.sent.find((payload) => payload.method === "logsSubscribe");
    expect(logsSub.params[0].mentions).toEqual([programId]);

    const accountValue = (data: Uint8Array) => ({
      data: [Buffer.from(data).toString("base64"), "base64"],
      owner: programId,
      lamports: 1_000_000,
      executable: false,
      rentEpoch: 0,
    });
    const notification = (pubkey: string, data: Uint8Array, slot: number) => ({
      jsonrpc: "2.0",
      method: "programNotification",
      params: {
        result: {
          context: { slot },
          value: { pubkey, account: accountValue(data) },
        },
      },
    });

    ws.triggerMessage(notification(orderPda, orderBytes, 200));
    let orderRow = companion.db
      .prepare("SELECT * FROM solana_orders WHERE address = ?")
      .get(orderPda) as any;
    expect(orderRow.status).toBe("Open");
    expect(orderRow.filled_taker_stake).toBe("100");
    expect(Number(orderRow.updated_slot)).toBe(200);

    ws.triggerMessage(notification(fillPda, fillBytes, 200));
    expect(
      companion.db.prepare("SELECT * FROM solana_order_fills WHERE address = ?").get(fillPda),
    ).toBeTruthy();

    // Stale slot regression must be rejected.
    const staleOrderBytes = encodeOrderAccountForTest({
      maker: maker.pubkey,
      mint: mint.pubkey,
      gateSigner: gateSigner.pubkey,
      status: "Cancelled",
      finalOutcome: "Void",
      fillerCount: 1,
      orderSeed: 5n,
      createdSlot: 250n,
      filledTakerStake: 999n,
      matchedMakerStake: 42n,
      resolver,
    });
    ws.triggerMessage(notification(orderPda, staleOrderBytes, 150));
    orderRow = companion.db
      .prepare("SELECT * FROM solana_orders WHERE address = ?")
      .get(orderPda) as any;
    expect(orderRow.status).toBe("Open");
    expect(orderRow.filled_taker_stake).toBe("100");
    expect(Number(orderRow.updated_slot)).toBe(200);

    // 9-byte OBCLOSED tombstone marks the market closed without deleting child rows.
    const tombstone = wire.concatBytes([wire.CLOSED_MARKET_DISCRIMINATOR, u8(3)]);
    ws.triggerMessage(notification(orderPda, tombstone, 250));
    orderRow = companion.db
      .prepare("SELECT * FROM solana_orders WHERE address = ?")
      .get(orderPda) as any;
    expect(Number(orderRow.is_tombstoned)).toBe(1);
    expect(Number(orderRow.rent_reclaimed)).toBe(1);
    expect(
      companion.db.prepare("SELECT * FROM solana_order_fills WHERE address = ?").get(fillPda),
    ).toBeTruthy();
    const portfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=solana&account=${filler.pubkey}`,
    );
    expect(portfolio.body.reclaimableRent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          accountType: "order_fill",
          action: "CloseOrderFill",
          marketId: orderPda,
          address: fillPda,
        }),
      ]),
    );

    // logsNotification mentioning a close instruction prunes closed child accounts.
    ws.triggerMessage({
      jsonrpc: "2.0",
      method: "logsNotification",
      params: {
        result: {
          context: { slot: 300 },
          value: {
            signature: "sig",
            err: null,
            logs: ["Program log: Instruction: CloseOrderFill"],
          },
        },
      },
    });
    let pruned = false;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const row = companion.db
        .prepare("SELECT COUNT(*) AS n FROM solana_order_fills WHERE address = ?")
        .get(fillPda) as any;
      if (Number(row.n) === 0) {
        pruned = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(pruned).toBe(true);

    await companion.stop();
    expect(ws.closed).toBe(true);
  });

  it("streams SSE terms.published, ticket.published, and market.updated events and enforces per-IP caps", async () => {
    const evmMock = createEvmMock({ nextBetId: 1n, nextPoolId: 1n });
    const { companion, baseUrl } = await startCompanion({
      fetch: evmMock.fetchImpl,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: evmDeploymentRegistry(),
      nowSec: 1500,
      pollMs: 0,
    });
    const sse = await openSse(`${baseUrl}/v1/events`);
    expect(sse.response.status).toBe(200);
    expect(sse.response.headers.get("content-type")).toContain("text/event-stream");
    expect(sse.response.headers.get("cache-control")).toContain("no-cache");
    expect(sse.response.headers.get("x-accel-buffering")).toBe("no");
    expect(sse.response.headers.get("connection")).toBe("keep-alive");
    await sse.readUntil("event: connected");
    const parseEvents = () =>
      sse.buffer
        .split("\n\n")
        .map((frame) => {
          const event = frame.match(/^event: (.*)$/m)?.[1];
          const dataLine = frame.match(/^data: (.*)$/m)?.[1];
          return { event, data: dataLine ? JSON.parse(dataLine) : null };
        })
        .filter((entry) => entry.event);

    const encoded = encodeTermsPayload({
      v: 1,
      title: "SSE Terms",
      description: "realtime terms",
      outcomes: ["YES", "NO"],
    });
    const termsPut = await jsonRequest(`${baseUrl}/v1/terms/${encoded.termsHash}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: encoded.payload }),
    });
    expect(termsPut.status).toBe(200);
    await sse.readUntil("event: terms.published");
    const termsEvent = parseEvents().find((entry) => entry.event === "terms.published");
    expect(termsEvent?.data.termsHash).toBe(encoded.termsHash);
    expect(typeof termsEvent?.data.cid).toBe("string");
    expect(Array.isArray(termsEvent?.data.marketKeys)).toBe(true);

    const ticketProgram = makeSolanaKey(111).pubkey;
    const ticketBet = makeSolanaKey(112).pubkey;
    const ticketSigner = makeSolanaKey(113);
    const deadline = 5000n;
    const ticketMessage = wire.formatSolanaMutualResolveMessage({
      programId: ticketProgram,
      betPda: ticketBet,
      createdSlot: 10n,
      outcome: 1,
      deadline,
    });
    const ticketResponse = await jsonRequest(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketKind: "solana-mutual-resolve",
        programId: ticketProgram,
        betPda: ticketBet,
        createdSlot: "10",
        outcome: 1,
        deadline: deadline.toString(),
        signer: ticketSigner.pubkey,
        signature: solanaSignature(ticketSigner, ticketMessage),
      }),
    });
    expect(ticketResponse.status, JSON.stringify(ticketResponse.body)).toBe(200);
    await sse.readUntil("event: ticket.published");
    const ticketEvent = parseEvents().find((entry) => entry.event === "ticket.published");
    expect(ticketEvent?.data.ticketKind).toBe("solana-mutual-resolve");
    expect(ticketEvent?.data.marketKey).toBe(`solana:${ticketProgram}:${ticketBet}`);
    expect(ticketEvent?.data.signer).toBe(ticketSigner.pubkey);

    await companion.syncEvmOnce(31337);
    await sse.readUntil("event: market.updated");
    const marketEvent = parseEvents().find((entry) => entry.event === "market.updated");
    expect(marketEvent?.data.family).toBe("evm");
    expect(marketEvent?.data.chainId).toBe(31337);
    sse.close();

    const { companion: capped, baseUrl: cappedUrl } = await startCompanion({
      maxSseConnectionsPerIp: 1,
    });
    expect(capped).toBeDefined();
    const first = await openSse(`${cappedUrl}/v1/events`);
    await first.readUntil("event: connected");
    const second = await fetch(`${cappedUrl}/v1/events`);
    expect(second.status).toBe(429);
    const secondBody = await second.json();
    expect(secondBody.error).toBe("too_many_sse_connections");
    first.close();
  });

  it("renders PNG/SVG/share social cards strictly from SQLite with sanitized URLs and rate limits", async () => {
    const rpcCalls: string[] = [];
    const baseMock = createEvmMock({
      nextBetId: 2n,
      nextPoolId: 1n,
      bets: {},
    });
    const countFetch = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      rpcCalls.push(`${req.method}:${url}`);
      return baseMock.fetchImpl(url, init);
    };
    const { companion, baseUrl } = await startCompanion({
      fetch: countFetch,
      evmRpc: { 31337: "http://mock-evm.local/rpc?key=cardsecretvalue" },
      evmDeployment: evmDeploymentRegistry(),
      publicUrl: "https://companion.example",
      webUrl: "https://openbet.example/app",
      nowSec: 1500,
      pollMs: 0,
    });
    const encoded = encodeTermsPayload({
      v: 1,
      title: "测试 <script>alert(1)</script> Market",
      description: "Desc & <b>bold</b>",
      outcomes: ["YES", "NO"],
    });
    const termsPut = await jsonRequest(`${baseUrl}/v1/terms/${encoded.termsHash}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: encoded.payload }),
    });
    expect(termsPut.status).toBe(200);
    baseMock.state.bets["1"] = makeBet({
      status: 2,
      termsHash: encoded.termsHash,
      expiry: 2000n,
      resolveDeadline: 5000n,
    });
    await companion.syncEvmOnce(31337);
    const query = `family=evm&chain=31337&kind=core&contract=${CORE}&id=1&inviteSig=secretSig&inviteBettor=${OPTIMISTIC_ACCOUNT.address}&inviteDeadline=999&redirect=https://evil.example`;

    const pngResponse = await fetch(`${baseUrl}/v1/og.png?${query}`, {
      headers: { Host: "evil.example" },
    });
    expect(pngResponse.status).toBe(200);
    expect(pngResponse.headers.get("content-type")).toBe("image/png");
    const pngBytes = new Uint8Array(await pngResponse.arrayBuffer());
    expect(Array.from(pngBytes.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const chunks = parsePngChunks(pngBytes);
    const ihdr = chunks.find((chunk) => chunk.type === "IHDR");
    expect(ihdr).toBeTruthy();
    const ihdrView = new DataView(ihdr!.data.buffer, ihdr!.data.byteOffset, ihdr!.data.byteLength);
    expect(ihdrView.getUint32(0, false)).toBe(1200);
    expect(ihdrView.getUint32(4, false)).toBe(630);
    const idat = chunks.find((chunk) => chunk.type === "IDAT");
    expect(idat && idat.length).toBeGreaterThan(0);
    expect(chunks.some((chunk) => chunk.type === "IEND")).toBe(true);

    const svgResponse = await fetch(`${baseUrl}/v1/og.svg?${query}`, {
      headers: { Host: "evil.example" },
    });
    expect(svgResponse.status).toBe(200);
    expect(svgResponse.headers.get("content-type")).toContain("image/svg+xml");
    expect(svgResponse.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'",
    );
    expect(svgResponse.headers.get("x-content-type-options")).toBe("nosniff");
    const svgText = await svgResponse.text();
    expect(svgText).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(svgText).not.toContain("<script>");
    expect(svgText).toContain("测试");

    const shareResponse = await fetch(`${baseUrl}/v1/share?${query}`, {
      headers: { Host: "evil.example" },
    });
    expect(shareResponse.status).toBe(200);
    expect(shareResponse.headers.get("content-type")).toContain("text/html");
    const shareHtml = await shareResponse.text();
    expect(shareHtml).toContain('property="og:image"');
    expect(shareHtml).toContain("https://companion.example/v1/og.png?");
    expect(shareHtml).toContain("https://openbet.example/app/?");
    expect(shareHtml).toContain('name="twitter:card" content="summary_large_image"');
    expect(shareHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(shareHtml).not.toContain("evil.example");
    expect(shareHtml).not.toContain("inviteSig");
    expect(shareHtml).not.toContain("secretSig");
    expect(shareHtml).not.toContain("redirect=");
    expect(shareHtml).not.toContain("cardsecretvalue");

    // Unknown markets still render from SQLite without any upstream RPC calls.
    const callsBefore = rpcCalls.length;
    const unknownQuery = "family=evm&chain=31337&kind=order&contract=0x2222222222222222222222222222222222222222&id=999";
    const unknownShare = await fetch(`${baseUrl}/v1/share?${unknownQuery}`, {
      headers: { Host: "attacker.example" },
    });
    expect(unknownShare.status).toBe(200);
    const unknownShareHtml = await unknownShare.text();
    expect(unknownShareHtml).not.toContain("attacker.example");
    expect(unknownShareHtml).not.toContain("evil.example");
    const unknownPng = await fetch(`${baseUrl}/v1/og.png?${unknownQuery}`);
    expect(unknownPng.status).toBe(200);
    expect(Array.from(new Uint8Array(await unknownPng.arrayBuffer()).slice(0, 8))).toEqual([
      137, 80, 78, 71, 13, 10, 26, 10,
    ]);
    expect(rpcCalls.length).toBe(callsBefore);

    const { companion: limited, baseUrl: limitedUrl } = await startCompanion({
      maxShareRequestsPerMinute: 2,
    });
    expect(limited).toBeDefined();
    const first = await fetch(`${limitedUrl}/v1/og.svg?${unknownQuery}`);
    const second = await fetch(`${limitedUrl}/v1/og.svg?${unknownQuery}`);
    const third = await fetch(`${limitedUrl}/v1/og.svg?${unknownQuery}`);
    expect([first.status, second.status, third.status]).toEqual([200, 200, 429]);
    const thirdBody = await third.json();
    expect(thirdBody.error).toBe("rate_limited");
  });

  it("enforces keeper EIP-1559 gas ceilings, urgent priority multipliers, and serves /health and /metrics", async () => {
    const urgentBet = makeBet({
      maker: OPTIMISTIC_ACCOUNT.address,
      status: 2,
      resolveDeadline: 3000n,
      resolver: OPTIMISTIC,
      resolverData: encodeOptimisticResolverData({ arbiters: [THIRD_ACCOUNT.address] }),
    });
    const normalBet = makeBet({
      maker: OTHER_ACCOUNT.address,
      status: 2,
      resolveDeadline: 8000n,
      resolver: OPTIMISTIC,
      resolverData: encodeOptimisticResolverData({ arbiters: [THIRD_ACCOUNT.address] }),
    });
    const mock = createEvmMock({
      nextBetId: 3n,
      nextPoolId: 1n,
      bets: { "1": urgentBet, "2": normalBet },
      proposals: {
        [`${CORE.toLowerCase()}:1`]: makeProposal({
          status: 1,
          proposedOutcome: 1,
          challengeDeadline: 1500n,
          resolveDeadline: 3000n,
        }),
        [`${CORE.toLowerCase()}:2`]: makeProposal({
          status: 1,
          proposedOutcome: 2,
          challengeDeadline: 1500n,
          resolveDeadline: 8000n,
        }),
      },
    });
    const rawTransactions: string[] = [];
    const jsonResponse = (req: any, result: any) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const gasFetch = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "eth_gasPrice") {
        return jsonResponse(req, `0x${(60n * 10n ** 9n).toString(16)}`);
      }
      if (req.method === "eth_sendRawTransaction") {
        rawTransactions.push(String(req.params?.[0]));
        return jsonResponse(req, `0x${"ab".repeat(32)}`);
      }
      return mock.fetchImpl(url, init);
    };
    const registry = createKeeperMetricsRegistry();
    const result = await runKeeperCycle({
      dryRun: false,
      lockFile: false,
      nowSec: 2000,
      fetchImpl: gasFetch,
      metricsRegistry: registry,
      privateKey: `0x${"59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"}`,
      maxFeeGwei: 50,
      urgentMaxFeeGwei: 150,
      urgentWindowSeconds: 1800,
      urgentPriorityMultiplier: 2,
      evm: [keeperEvmConfig()],
    });
    const urgentDecision = result.decisions.find(
      (decision: any) => decision.kind === "core" && decision.marketId === "1",
    );
    const normalDecision = result.decisions.find(
      (decision: any) => decision.kind === "core" && decision.marketId === "2",
    );
    expect(urgentDecision.status).toBe("ready");
    expect(urgentDecision.executed).toBe(true);
    expect(urgentDecision.urgent).toBe(true);
    expect(urgentDecision.maxPriorityFeePerGas).toBe(String(2n * 10n ** 9n));
    expect(urgentDecision.maxFeePerGas).toBe(String(62n * 10n ** 9n));
    expect(normalDecision.status).toBe("skipped_gas_ceiling");
    expect(normalDecision.reason).toBe("gas_ceiling_exceeded");
    expect(normalDecision.executed).toBe(false);
    expect(normalDecision.urgent).toBe(false);
    expect(rawTransactions).toHaveLength(1);
    const parsedTx = parseTransaction(rawTransactions[0] as `0x${string}`);
    expect(String(parsedTx.type)).toMatch(/eip1559|0x2/);
    expect(BigInt(parsedTx.maxFeePerGas as any)).toBe(62n * 10n ** 9n);
    expect(BigInt(parsedTx.maxPriorityFeePerGas as any)).toBe(2n * 10n ** 9n);

    expect(registry.cyclesTotal).toBe(1);
    expect(registry.actionsExecutedTotal).toBe(1);
    expect(registry.actionsSkippedGasTotal).toBe(1);
    expect(registry.rpcFailoversTotal).toBe(0);
    expect(typeof registry.lastCycleAt).toBe("number");

    const metricsServer = await startKeeperMetricsServer({ port: 0, registry });
    try {
      const health = await jsonRequest(`${metricsServer.url}/health`);
      expect(health.status).toBe(200);
      expect(health.body).toMatchObject({
        ok: true,
        cyclesTotal: 1,
        actionsExecutedTotal: 1,
        actionsSkippedGasTotal: 1,
        rpcFailoversTotal: 0,
        errorsTotal: 0,
      });
      expect(typeof health.body.lastCycleAt).toBe("number");
      const metricsResponse = await fetch(`${metricsServer.url}/metrics`);
      expect(metricsResponse.status).toBe(200);
      expect(metricsResponse.headers.get("content-type")).toContain("text/plain; version=0.0.4");
      const metricsText = await metricsResponse.text();
      expect(metricsText).toContain("openbet_keeper_cycles_total 1");
      expect(metricsText).toContain("openbet_keeper_actions_executed_total 1");
      expect(metricsText).toContain("openbet_keeper_actions_skipped_gas_total 1");
      expect(metricsText).toContain("openbet_keeper_rpc_failovers_total 0");
      expect(metricsText).toContain("openbet_keeper_errors_total 0");
      expect(metricsText).toMatch(/openbet_keeper_last_cycle_timestamp_seconds \d+/);
    } finally {
      await metricsServer.close();
    }
  });

  it("settles EVM OpenBetOrder and Solana OrderAccount via keeper with dynamic ComputeBudget fees", async () => {
    // EVM OpenBetOrder settlement.
    const evmMock = createEvmMock({
      nextBetId: 1n,
      nextPoolId: 1n,
      nextOrderId: 4n,
      orderAddress: ORDER,
      orders: {
        "1": makeOrder({
          status: 1,
          filledTakerStake: 0n,
          fillCloseTime: 1100n,
          resolveDeadline: 9000n,
          finalOutcome: 0,
        }),
        "2": makeOrder({
          status: 1,
          filledTakerStake: 200n,
          fillCloseTime: 1100n,
          resolveDeadline: 2500n,
          finalOutcome: 0,
        }),
        "3": makeOrder({
          status: 1,
          filledTakerStake: 200n,
          fillCloseTime: 1100n,
          resolveDeadline: 1500n,
          finalOutcome: 0,
        }),
      },
      proposals: {
        [`${ORDER.toLowerCase()}:2`]: makeProposal({
          status: 1,
          proposedOutcome: 1,
          challengeDeadline: 1500n,
          resolveDeadline: 2500n,
        }),
      },
    });
    const evmResult = await runKeeperCycle({
      dryRun: true,
      lockFile: false,
      nowSec: 2000,
      fetchImpl: evmMock.fetchImpl,
      evm: [
        {
          ...keeperEvmConfig(),
          contracts: { ...keeperEvmConfig().contracts, order: ORDER },
        },
      ],
    });
    const evmOrders = evmResult.decisions.filter((decision: any) => decision.kind === "order");
    const voidDecision = evmOrders.find((decision: any) => decision.marketId === "1");
    const resolveDecision = evmOrders.find((decision: any) => decision.marketId === "2");
    const timeoutDecision = evmOrders.find((decision: any) => decision.marketId === "3");
    expect(voidDecision.action).toBe("voidUnmatchedOrder");
    expect(voidDecision.status).toBe("ready");
    expect(voidDecision.reason).toBe("unmatched_order");
    expect(resolveDecision.action).toBe("resolve");
    expect(resolveDecision.status).toBe("ready");
    expect(resolveDecision.outcome).toBe(1);
    expect(resolveDecision.reason).toBe("challenge_window_elapsed");
    expect(timeoutDecision.action).toBe("triggerTimeoutVoid");
    expect(timeoutDecision.status).toBe("ready");
    expect(timeoutDecision.reason).toBe("resolve_deadline_passed");
    expect(
      evmMock.state.calls.some(
        (call) => call.functionName === "voidUnmatchedOrder" || call.functionName === "triggerTimeoutVoid",
      ),
    ).toBe(true);

    // Solana OrderAccount settlement + ComputeBudget priority fees.
    const programKey = makeSolanaKey(91);
    const maker = makeSolanaKey(92);
    const mint = makeSolanaKey(93);
    const programId = programKey.pubkey;
    const socialResolver = {
      kind: "SocialMultisigInline",
      config: {
        witnesses: [maker.pubkey],
        threshold: 1,
        allowEarlyResolve: true,
        forbidStakedWitness: false,
      },
    };
    const optimisticResolver = {
      kind: "OptimisticBond",
      config: {
        bondAmount: 500n,
        challengeWindow: 3600n,
        settlementBuffer: 3600n,
        arbiters: { kind: "Inline", witnesses: [maker.pubkey] },
        arbiterThreshold: 1,
        allowEarlyPropose: true,
        forbidStakedArbiter: false,
      },
    };
    const order1Pda = wire.deriveOrderPda(programId, maker.pubkey, 1n);
    const order2Pda = wire.deriveOrderPda(programId, maker.pubkey, 2n);
    const order3Pda = wire.deriveOrderPda(programId, maker.pubkey, 3n);
    const optimisticStatePda = wire.deriveOptimisticStatePda(programId, order2Pda);
    const tombstoneAddress = makeSolanaKey(94).pubkey;
    const solanaMock = createSolanaMock({
      programId,
      clockTimestamp: 2000n,
      accounts: [
        solanaAccountEntry(
          order1Pda,
          encodeOrderAccountForTest({
            maker: maker.pubkey,
            mint: mint.pubkey,
            status: "Open",
            orderSeed: 1n,
            createdSlot: 101n,
            filledTakerStake: 0n,
            fillCloseTime: 1100n,
            expiry: 2000n,
            resolveDeadline: 9000n,
            resolver: socialResolver,
          }),
        ),
        solanaAccountEntry(
          order2Pda,
          encodeOrderAccountForTest({
            maker: maker.pubkey,
            mint: mint.pubkey,
            status: "Open",
            orderSeed: 2n,
            createdSlot: 102n,
            filledTakerStake: 100n,
            fillCloseTime: 1100n,
            expiry: 2000n,
            resolveDeadline: 2500n,
            resolver: optimisticResolver,
          }),
        ),
        solanaAccountEntry(
          order3Pda,
          encodeOrderAccountForTest({
            maker: maker.pubkey,
            mint: mint.pubkey,
            status: "Open",
            orderSeed: 3n,
            createdSlot: 103n,
            filledTakerStake: 100n,
            fillCloseTime: 1100n,
            expiry: 2000n,
            resolveDeadline: 1500n,
            resolver: socialResolver,
          }),
        ),
        solanaAccountEntry(
          optimisticStatePda,
          encodeOptimisticStateForTest({
            marketKind: "Order",
            status: "Proposed",
            proposedOutcome: 2,
            market: order2Pda,
            proposer: maker.pubkey,
            challengeDeadline: 1500n,
          }),
        ),
        solanaAccountEntry(
          tombstoneAddress,
          wire.concatBytes([wire.CLOSED_MARKET_DISCRIMINATOR, u8(3)]),
        ),
      ],
    });
    const sentPackets: string[] = [];
    const jsonResponse = (req: any, result: any) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const solFetch = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "getRecentPrioritizationFees") {
        return jsonResponse(req, [
          { slot: 1, prioritizationFee: 1000 },
          { slot: 2, prioritizationFee: 3000 },
          { slot: 3, prioritizationFee: 0 },
          { slot: 4, prioritizationFee: 5000 },
        ]);
      }
      if (req.method === "sendTransaction") {
        sentPackets.push(String(req.params?.[0]));
        return jsonResponse(req, wire.encodeBase58(new Uint8Array(64).fill(7)));
      }
      return solanaMock.fetchImpl(url, init);
    };
    const solanaSecretKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const solResult = await runKeeperCycle({
      dryRun: false,
      lockFile: false,
      nowSec: 2000,
      solanaSecretKey,
      fetchImpl: solFetch,
      solana: [
        {
          cluster: "localnet",
          rpcUrl: "http://mock-solana.local",
          programId,
          defaultMicroLamports: 500,
          minPriorityMicroLamports: 100,
          maxPriorityMicroLamports: 100_000,
          computeUnitLimit: 400_000,
          urgentPriorityMultiplier: 2,
          urgentWindowSeconds: 1800,
        },
      ],
    });
    const orderDecisions = solResult.decisions.filter(
      (decision: any) => decision.kind === "order",
    );
    const voidOrder = orderDecisions.find((decision: any) => decision.marketId === order1Pda);
    const resolveOrder = orderDecisions.find((decision: any) => decision.marketId === order2Pda);
    const timeoutOrder = orderDecisions.find((decision: any) => decision.marketId === order3Pda);
    expect(voidOrder.action).toBe("VoidUnmatchedOrder");
    expect(voidOrder.status).toBe("ready");
    expect(voidOrder.executed).toBe(true);
    expect(voidOrder.instructionDataHex).toBe("20");
    expect(voidOrder.priorityFeeMicroLamports).toBe("2000");
    expect(voidOrder.computeBudget.prependedInstructions).toBe(2);
    expect(resolveOrder.action).toBe("ResolveOrder");
    expect(resolveOrder.status).toBe("ready");
    expect(resolveOrder.outcomeOrFlag).toBe(2);
    expect(resolveOrder.executed).toBe(true);
    expect(resolveOrder.instructionDataHex).toBe("2202");
    expect(resolveOrder.priorityFeeMicroLamports).toBe("4000");
    expect(resolveOrder.urgent).toBe(true);
    expect(timeoutOrder.action).toBe("TriggerTimeoutVoidOrder");
    expect(timeoutOrder.status).toBe("ready");
    expect(timeoutOrder.instructionDataHex).toBe("23");
    expect(sentPackets).toHaveLength(3);

    const readShortVec = (bytes: Uint8Array, start: number): [number, number] => {
      let value = 0;
      let shift = 0;
      let pos = start;
      for (;;) {
        const byte = bytes[pos];
        pos += 1;
        value |= (byte & 0x7f) << shift;
        if ((byte & 0x80) === 0) break;
        shift += 7;
      }
      return [value, pos];
    };
    const decodeComputeBudget = (packetBase64: string) => {
      const bytes = Uint8Array.from(Buffer.from(packetBase64, "base64"));
      let [sigCount, offset] = readShortVec(bytes, 0);
      offset += sigCount * 64;
      const message = bytes.subarray(offset);
      let cursor = 3;
      let keyCount;
      [keyCount, cursor] = readShortVec(message, cursor);
      const keys: Uint8Array[] = [];
      for (let i = 0; i < keyCount; i += 1) {
        keys.push(message.subarray(cursor, cursor + 32));
        cursor += 32;
      }
      cursor += 32; // recent blockhash
      let ixCount;
      [ixCount, cursor] = readShortVec(message, cursor);
      const cbIndex = keys.findIndex(
        (key) => wire.bytesToPubkey(key) === wire.COMPUTE_BUDGET_PROGRAM_ID,
      );
      const limits: number[] = [];
      const prices: bigint[] = [];
      for (let i = 0; i < ixCount; i += 1) {
        const programIndex = message[cursor];
        cursor += 1;
        let accountCount;
        [accountCount, cursor] = readShortVec(message, cursor);
        cursor += accountCount;
        let dataLen;
        [dataLen, cursor] = readShortVec(message, cursor);
        const data = message.subarray(cursor, cursor + dataLen);
        cursor += dataLen;
        if (programIndex !== cbIndex) continue;
        if (data[0] === 2) limits.push(wire.readU32LE(data, 1));
        if (data[0] === 3) prices.push(wire.readU64LE(data, 1));
      }
      return { limits, prices };
    };
    const decodedPackets = sentPackets.map(decodeComputeBudget);
    expect(decodedPackets.every((packet) => packet.limits.includes(400_000))).toBe(true);
    const allPrices = decodedPackets.flatMap((packet) => packet.prices.map(String));
    expect(allPrices).toContain("2000");
    expect(allPrices).toContain("4000");
  });
});

function rpcJsonResponse(req: any, result: any) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function rpcJsonError(req: any, code: number, message: string) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code, message } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("round 1 companion indexer/SSE/portfolio and keeper fixes", () => {
  it("matches SSE marketKey + termsHash filters across aliases and wallet filters", async () => {
    const chainId = 31337;
    const evmContract = "0xaBcDeF0000000000000000000000000000000001";
    const evmContractLower = evmContract.toLowerCase();
    const evmFour = `evm:${chainId}:${evmContractLower}:7`;
    const evmFive = `evm:${chainId}:order:${evmContractLower}:7`;
    const solProgram = makeSolanaKey(111).pubkey;
    const solMarket = makeSolanaKey(112).pubkey;
    const solThree = `solana:${solProgram}:${solMarket}`;
    const solFour = `solana:localnet:${solProgram}:${solMarket}`;
    const termsHash = `0x${"ab".repeat(32)}`;
    const evmWallet = OPTIMISTIC_ACCOUNT.address;
    const solWallet = makeSolanaKey(113).pubkey;

    expect(expandSseMarketKeyAliases(`evm:${chainId}:ORDER:${evmContract}:7`)).toEqual([
      evmFive,
      evmFour,
    ]);
    expect(expandSseMarketKeyAliases(evmFour)).toEqual([
      evmFour,
      `evm:${chainId}:core:${evmContractLower}:7`,
      `evm:${chainId}:pool:${evmContractLower}:7`,
      `evm:${chainId}:order:${evmContractLower}:7`,
    ]);
    expect(expandSseMarketKeyAliases(solFour)).toEqual([solFour, solThree]);
    expect(expandSseMarketKeyAliases(solThree, { cluster: "Localnet" })).toEqual([
      solThree,
      solFour,
    ]);

    const marketUpdatedFilter = { marketKey: evmFour, termsHash };
    expect(
      matchesFilters(marketUpdatedFilter, {
        family: "evm",
        chainId,
        marketKeys: [evmFive],
      }),
    ).toBe(true);
    expect(
      matchesFilters(marketUpdatedFilter, {
        marketKeys: [],
        termsHash,
      }),
    ).toBe(true);
    expect(
      matchesFilters(marketUpdatedFilter, {
        family: "evm",
        chainId,
        marketKeys: [`evm:${chainId}:core:0x${"9".repeat(40)}:1`],
      }),
    ).toBe(false);
    expect(
      matchesFilters(
        { marketKey: solFour, termsHash, cluster: "localnet" },
        { family: "solana", cluster: "localnet", marketKeys: [solThree] },
      ),
    ).toBe(true);
    expect(
      matchesFilters(
        { marketKey: evmFive, termsHash, wallet: evmWallet.toLowerCase() },
        {
          family: "evm",
          chainId,
          marketKeys: [evmFive],
          signer: `0x${evmWallet.slice(2).toUpperCase()}`,
        },
      ),
    ).toBe(true);
    expect(
      matchesFilters(
        { marketKey: solThree, termsHash, wallet: solWallet },
        { family: "solana", cluster: "localnet", marketKeys: [solThree], proposer: solWallet },
      ),
    ).toBe(true);
    expect(
      matchesFilters(
        { marketKey: solThree, termsHash, wallet: solWallet },
        {
          family: "solana",
          cluster: "localnet",
          marketKeys: [solThree],
          proposer: solWallet.toLowerCase(),
        },
      ),
    ).toBe(false);

    const hub = createSseHub({ maxConnectionsPerIp: 12, heartbeatMs: 60_000 });
    const server = http.createServer((req, res) => {
      const searchParams = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
      if (!hub.handleRequest(req, res, { ip: "test", searchParams })) {
        res.writeHead(429);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    const query = (params: Record<string, string>) =>
      new URLSearchParams(params).toString();
    const evmFourSse = await openSse(
      `${base}/v1/events?${query({ marketKey: evmFour, termsHash })}`,
    );
    const evmFiveSse = await openSse(
      `${base}/v1/events?${query({ marketKey: evmFive, termsHash, family: "evm", chainId: String(chainId) })}`,
    );
    const walletSse = await openSse(
      `${base}/v1/events?${query({ marketKey: evmFive, termsHash, wallet: evmWallet })}`,
    );
    const solThreeSse = await openSse(
      `${base}/v1/events?${query({ marketKey: solThree, termsHash, family: "solana", cluster: "localnet" })}`,
    );
    const solFourSse = await openSse(
      `${base}/v1/events?${query({ marketKey: solFour, termsHash })}`,
    );
    try {
      await Promise.all([
        evmFourSse.readUntil("event: connected"),
        evmFiveSse.readUntil("event: connected"),
        walletSse.readUntil("event: connected"),
        solThreeSse.readUntil("event: connected"),
        solFourSse.readUntil("event: connected"),
      ]);
      expect(
        hub.parseFilters(new URLSearchParams({ marketKey: evmFour, wallet: evmWallet })).wallet,
      ).toBe(evmWallet);

      expect(
        hub.broadcast("market.updated", {
          family: "evm",
          chainId,
          markets: 1,
          marketKeys: [evmFive],
        }),
      ).toBe(2);
      await Promise.all([
        evmFourSse.readUntil("event: market.updated"),
        evmFiveSse.readUntil("event: market.updated"),
      ]);

      expect(
        hub.broadcast("proposal.updated", {
          family: "evm",
          chainId,
          kind: "order",
          contract: evmContractLower,
          marketId: "7",
          marketKey: evmFive,
          proposal: { status: 1, proposer: evmWallet },
        }),
      ).toBe(3);
      await Promise.all([
        evmFourSse.readUntil("event: proposal.updated"),
        evmFiveSse.readUntil("event: proposal.updated"),
        walletSse.readUntil("event: proposal.updated"),
      ]);

      expect(
        hub.broadcast("ticket.published", {
          ticketKind: "evm-order-invite",
          marketKey: evmFour,
          signer: `0x${evmWallet.slice(2).toUpperCase()}`,
        }),
      ).toBe(3);
      await Promise.all([
        evmFourSse.readUntil("event: ticket.published"),
        evmFiveSse.readUntil("event: ticket.published"),
        walletSse.readUntil("event: ticket.published"),
      ]);

      expect(
        hub.broadcast("terms.published", {
          termsHash: termsHash.toUpperCase(),
          cid: "bafy-test",
          marketKeys: [],
        }),
      ).toBe(4);
      await Promise.all([
        evmFourSse.readUntil("event: terms.published"),
        evmFiveSse.readUntil("event: terms.published"),
        solThreeSse.readUntil("event: terms.published"),
        solFourSse.readUntil("event: terms.published"),
      ]);

      expect(
        hub.broadcast("ticket.published", {
          ticketKind: "solana-mutual-resolve",
          marketKey: solThree,
          signer: solWallet,
        }),
      ).toBe(2);
      await Promise.all([
        solThreeSse.readUntil("event: ticket.published"),
        solFourSse.readUntil("event: ticket.published"),
      ]);

      expect(
        hub.broadcast("market.updated", {
          family: "solana",
          cluster: "localnet",
          programId: solProgram,
          marketKeys: [solFour, solThree],
        }),
      ).toBe(2);
      await Promise.all([
        solThreeSse.readUntil("event: market.updated"),
        solFourSse.readUntil("event: market.updated"),
      ]);

      expect(
        hub.broadcast("proposal.updated", {
          family: "solana",
          cluster: "localnet",
          programId: solProgram,
          marketKey: solFour,
          marketKeys: [solFour, solThree],
          proposal: { status: 1, proposer: solWallet },
        }),
      ).toBe(2);
      await Promise.all([
        solThreeSse.readUntil("event: proposal.updated"),
        solFourSse.readUntil("event: proposal.updated"),
      ]);

      expect(
        hub.broadcast("market.updated", {
          family: "evm",
          chainId,
          marketKeys: [`evm:${chainId}:core:0x${"9".repeat(40)}:1`],
        }),
      ).toBe(0);
      expect(
        hub.broadcast("terms.published", {
          termsHash: `0x${"f".repeat(64)}`,
          marketKeys: [],
        }),
      ).toBe(0);
    } finally {
      for (const sse of [evmFourSse, evmFiveSse, walletSse, solThreeSse, solFourSse]) {
        sse.close();
      }
      hub.closeAll();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("preserves concurrent Solana WS mutations across snapshot syncs and dispatches WS listeners once", async () => {
    class DualWebSocket {
      static instances: DualWebSocket[] = [];
      url: string;
      readyState = 0;
      sent: any[] = [];
      listeners = new Map<string, Array<(event?: any) => void>>();
      onopen: (() => void) | null = null;
      onmessage: ((event: any) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: ((event: any) => void) | null = null;
      constructor(url: string) {
        this.url = url;
        DualWebSocket.instances.push(this);
      }
      addEventListener(type: string, fn: (event?: any) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send(data: string) {
        this.sent.push(JSON.parse(data));
      }
      close() {
        this.readyState = 3;
        this.fire("close");
      }
      fire(type: string, event?: any) {
        for (const fn of this.listeners.get(type) ?? []) fn(event);
        if (type === "open" && this.onopen) this.onopen();
        if (type === "message" && this.onmessage) this.onmessage(event);
        if (type === "close" && this.onclose) this.onclose();
        if (type === "error" && this.onerror) this.onerror(event);
      }
      triggerOpen() {
        this.readyState = 1;
        this.fire("open");
      }
      triggerMessage(payload: any) {
        this.fire("message", { data: JSON.stringify(payload) });
      }
    }
    const wsProgram = makeSolanaKey(120).pubkey;
    const wsNotifications: any[] = [];
    const manager = new SolanaWsManager({
      cluster: "localnet",
      programId: wsProgram,
      wsUrl: "ws://mock-solana.local/ws",
      WebSocketImpl: DualWebSocket,
      onProgramNotification: (payload: any) => wsNotifications.push(payload),
    });
    manager.start();
    const socket = DualWebSocket.instances[0];
    expect(socket).toBeTruthy();
    socket.triggerOpen();
    expect(socket.sent.map((entry) => entry.method).sort()).toEqual([
      "logsSubscribe",
      "programSubscribe",
    ]);
    socket.triggerMessage({
      jsonrpc: "2.0",
      method: "programNotification",
      params: {
        result: {
          context: { slot: 77 },
          value: {
            pubkey: makeSolanaKey(121).pubkey,
            account: { owner: wsProgram, data: ["", "base64"], lamports: 1_000_000 },
          },
        },
      },
    });
    expect(wsNotifications).toHaveLength(1);
    expect(wsNotifications[0].slot).toBe(77);
    expect(socket.onmessage).toBeNull();
    manager.stop();

    const programKey = makeSolanaKey(122);
    const maker = makeSolanaKey(123);
    const mint = makeSolanaKey(124);
    const programId = programKey.pubkey;
    const orderPda = wire.deriveOrderPda(programId, maker.pubkey, 41n);
    const order2Pda = wire.deriveOrderPda(programId, maker.pubkey, 42n);
    const resolver = {
      kind: "SocialMultisigInline",
      config: {
        witnesses: [maker.pubkey],
        threshold: 1,
        allowEarlyResolve: true,
        forbidStakedWitness: false,
      },
    };
    const staleOrder = encodeOrderAccountForTest({
      maker: maker.pubkey,
      mint: mint.pubkey,
      status: "Open",
      finalOutcome: "Void",
      orderSeed: 41n,
      createdSlot: 50n,
      filledTakerStake: 5n,
      matchedMakerStake: 0n,
      resolver,
    });
    const wsOrder = encodeOrderAccountForTest({
      maker: maker.pubkey,
      mint: mint.pubkey,
      status: "Open",
      finalOutcome: "Void",
      orderSeed: 41n,
      createdSlot: 50n,
      filledTakerStake: 100n,
      matchedMakerStake: 42n,
      resolver,
    });
    const staleOrder2 = encodeOrderAccountForTest({
      maker: maker.pubkey,
      mint: mint.pubkey,
      status: "Open",
      finalOutcome: "Void",
      orderSeed: 42n,
      createdSlot: 50n,
      filledTakerStake: 7n,
      matchedMakerStake: 0n,
      resolver,
    });
    const toEntry = (pubkey: string, bytes: Uint8Array) => ({
      pubkey,
      account: {
        data: [Buffer.from(bytes).toString("base64"), "base64"],
        owner: programId,
        lamports: 1_000_000,
        executable: false,
        rentEpoch: 0,
      },
    });
    let releaseProgramAccounts: (entries: any[]) => void = () => {};
    let signalProgramAccounts: (() => void) | null = null;
    const programAccountsStarted = new Promise<void>((resolve) => {
      signalProgramAccounts = resolve;
    });
    const programAccountsPayload = new Promise<any[]>((resolve) => {
      releaseProgramAccounts = resolve;
    });
    const callOrder: string[] = [];
    const solFetch = async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "getSlot") {
        callOrder.push("getSlot");
        return rpcJsonResponse(req, 100);
      }
      if (req.method === "getProgramAccounts") {
        callOrder.push("getProgramAccounts");
        signalProgramAccounts?.();
        const entries = await programAccountsPayload;
        return rpcJsonResponse(req, entries);
      }
      return rpcJsonError(req, -32601, `unsupported mock method ${req.method}`);
    };
    const { companion } = await startCompanion({
      fetch: solFetch,
      solanaRpc: { localnet: "http://mock-solana.local" },
      solanaProgram: { localnet: programId },
      nowSec: 1_500_000_000,
      pollMs: 0,
    });
    const syncPromise = companion.syncSolanaOnce("localnet", programId);
    await programAccountsStarted;
    expect(callOrder).toEqual(["getSlot", "getProgramAccounts"]);
    const applied = companion.solanaIndexer.applyProgramNotification({
      cluster: "localnet",
      programId,
      pubkey: orderPda,
      account: {
        owner: programId,
        data: [Buffer.from(wsOrder).toString("base64"), "base64"],
        lamports: 1_000_000,
      },
      slot: 101,
    });
    expect(applied.changed).toBe(true);
    releaseProgramAccounts?.([toEntry(orderPda, staleOrder), toEntry(order2Pda, staleOrder2)]);
    await syncPromise;
    const wsRow = companion.db
      .prepare("SELECT * FROM solana_orders WHERE address = ?")
      .get(orderPda) as any;
    expect(wsRow.filled_taker_stake).toBe("100");
    expect(wsRow.matched_maker_stake).toBe("42");
    expect(Number(wsRow.updated_slot)).toBe(101);
    const snapshotRow = companion.db
      .prepare("SELECT * FROM solana_orders WHERE address = ?")
      .get(order2Pda) as any;
    expect(snapshotRow.filled_taker_stake).toBe("7");
    expect(Number(snapshotRow.updated_slot)).toBe(100);
  });

  it("defaults EVM confirmations by chain, refuses latest fallback on pinned failures, and retains RESOLVED order proposals", async () => {
    for (const chainId of [8453, 1]) {
      const mock = createEvmMock({ nextBetId: 1n, nextPoolId: 1n });
      const blockTags: string[] = [];
      const evmFetch = async (url: string, init?: RequestInit) => {
        const req = JSON.parse(String(init?.body ?? "{}"));
        if (req.method === "eth_blockNumber") return rpcJsonResponse(req, "0x5");
        if (req.method === "eth_getBlockByNumber") return rpcJsonResponse(req, null);
        if (req.method === "eth_call") {
          const tag = String(req.params?.[1]);
          blockTags.push(tag);
          if (tag !== "0x3") return rpcJsonError(req, -32602, "unexpected block tag");
        }
        return mock.fetchImpl(url, init);
      };
      const { companion } = await startCompanion({
        fetch: evmFetch,
        evmRpc: { [chainId]: "http://mock-evm.local/rpc" },
        evmDeployment: { [chainId]: { chainId, contracts: { core: CORE } } },
        nowSec: 1500,
        pollMs: 0,
      });
      const result = await companion.syncEvmOnce(chainId);
      expect(result.lagging).toBe(false);
      expect(result.safeTip).toBe("3");
      expect(blockTags.length).toBeGreaterThan(0);
      expect(blockTags.every((tag) => tag === "0x3")).toBe(true);
      await companion.stop();
    }

    const zeroMock = createEvmMock({ nextBetId: 1n, nextPoolId: 1n });
    const zeroTags: string[] = [];
    const zeroFetch = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "eth_blockNumber") return rpcJsonResponse(req, "0x0");
      if (req.method === "eth_getBlockByNumber") return rpcJsonResponse(req, null);
      if (req.method === "eth_call") zeroTags.push(String(req.params?.[1]));
      return zeroMock.fetchImpl(url, init);
    };
    const { companion: localCompanion } = await startCompanion({
      fetch: zeroFetch,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: evmDeploymentRegistry(),
      nowSec: 1500,
      pollMs: 0,
    });
    const zeroResult = await localCompanion.syncEvmOnce(31337);
    expect(zeroResult.lagging).toBe(false);
    expect(zeroResult.safeTip).toBe("0");
    expect(zeroTags).toContain("latest");
    await localCompanion.stop();

    const failMock = createEvmMock({ nextBetId: 1n, nextPoolId: 1n });
    const failTags: string[] = [];
    const failFetch = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "eth_blockNumber") return rpcJsonResponse(req, "0x5");
      if (req.method === "eth_getBlockByNumber") return rpcJsonResponse(req, null);
      if (req.method === "eth_call") {
        failTags.push(String(req.params?.[1]));
        return rpcJsonError(req, -32602, "invalid params: unsupported block tag");
      }
      return failMock.fetchImpl(url, init);
    };
    const { companion: failCompanion } = await startCompanion({
      fetch: failFetch,
      evmRpc: { 8453: "http://mock-evm.local/rpc" },
      evmDeployment: { 8453: { chainId: 8453, contracts: { core: CORE } } },
      nowSec: 1500,
      pollMs: 0,
    });
    await expect(failCompanion.syncEvmOnce(8453)).rejects.toThrow();
    expect(failTags).toContain("0x3");
    expect(failTags).not.toContain("latest");
    await failCompanion.stop();

    const resolvedOrder = makeOrder({
      maker: OPTIMISTIC_ACCOUNT.address,
      resolver: OPTIMISTIC,
      resolverData: encodeOptimisticResolverData({ arbiters: [THIRD_ACCOUNT.address] }),
      status: 3,
      finalOutcome: 1,
      totalMakerStake: 300n,
      matchedMakerStake: 100n,
      filledTakerStake: 200n,
      fillCloseTime: 1100n,
      resolveDeadline: 5000n,
    });
    const orderMock = createEvmMock({
      nextBetId: 1n,
      nextPoolId: 1n,
      nextOrderId: 2n,
      orderAddress: ORDER,
      orders: { "1": resolvedOrder },
      proposals: {
        [`${ORDER.toLowerCase()}:1`]: makeProposal({
          marketKind: 3,
          status: 3,
          proposedOutcome: 1,
          finalOutcome: 1,
          challengeDeadline: 1500n,
          resolveDeadline: 5000n,
          proposer: OPTIMISTIC_ACCOUNT.address,
          challenger: OTHER_ACCOUNT.address,
        }),
      },
    });
    const { companion: orderCompanion, baseUrl: orderBaseUrl } = await startCompanion({
      fetch: orderMock.fetchImpl,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: orderEvmDeployment(),
      nowSec: 1500,
      pollMs: 0,
    });
    await orderCompanion.syncEvmOnce(31337);
    const marketsRes = await jsonRequest(`${orderBaseUrl}/v1/markets?family=evm`);
    expect(marketsRes.status).toBe(200);
    const resolvedMarket = marketsRes.body.markets.find(
      (market: any) => market.kind === "order" && market.marketId === "1",
    );
    expect(resolvedMarket?.proposal?.status).toBe(3);
    expect(resolvedMarket?.proposal?.finalOutcome).toBe(1);
    const inboxRes = await jsonRequest(
      `${orderBaseUrl}/v1/resolver-inbox?family=evm&account=${OPTIMISTIC_ACCOUNT.address}`,
    );
    expect(
      inboxRes.body.markets.find(
        (market: any) => market.kind === "order" && market.marketId === "1",
      )?.proposal?.status,
    ).toBe(3);
    const portfolioRes = await jsonRequest(
      `${orderBaseUrl}/v1/portfolio?family=evm&account=${OPTIMISTIC_ACCOUNT.address}`,
    );
    expect(portfolioRes.body.claimablePayouts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "order",
          marketId: "1",
          account: OPTIMISTIC_ACCOUNT.address.toLowerCase(),
          amount: "500",
        }),
      ]),
    );
  });

  it("returns EVM and Solana Order maker positions and resolved payouts", async () => {
    const evmMaker = OPTIMISTIC_ACCOUNT.address;
    const openMakerOrder = makeOrder({
      maker: evmMaker,
      status: 1,
      finalOutcome: 0,
      totalMakerStake: 300n,
      matchedMakerStake: 100n,
      filledTakerStake: 200n,
    });
    const resolvedMakerOrder = makeOrder({
      maker: evmMaker,
      status: 3,
      finalOutcome: 1,
      totalMakerStake: 300n,
      matchedMakerStake: 100n,
      filledTakerStake: 200n,
    });
    const makerMock = createEvmMock({
      nextBetId: 1n,
      nextPoolId: 1n,
      nextOrderId: 3n,
      orderAddress: ORDER,
      orders: { "1": openMakerOrder, "2": resolvedMakerOrder },
    });
    const { companion: makerCompanion, baseUrl: makerBaseUrl } = await startCompanion({
      fetch: makerMock.fetchImpl,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: orderEvmDeployment(),
      nowSec: 1500,
      pollMs: 0,
    });
    await makerCompanion.syncEvmOnce(31337);
    const evmMakerPortfolio = await jsonRequest(
      `${makerBaseUrl}/v1/portfolio?family=evm&account=${evmMaker}`,
    );
    expect(evmMakerPortfolio.body.activePositions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "order",
          role: "maker",
          marketId: "1",
          account: evmMaker.toLowerCase(),
          totalStake: "300",
          matchedMaker: "100",
          filledTakerStake: "200",
          claimed: false,
        }),
      ]),
    );
    expect(evmMakerPortfolio.body.claimablePayouts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "order",
          marketId: "2",
          account: evmMaker.toLowerCase(),
          amount: "500",
        }),
      ]),
    );
    const evmOtherPortfolio = await jsonRequest(
      `${makerBaseUrl}/v1/portfolio?family=evm&account=${OTHER_ACCOUNT.address}`,
    );
    expect(
      evmOtherPortfolio.body.activePositions.some(
        (position: any) => position.kind === "order" && position.role === "maker",
      ),
    ).toBe(false);
    expect(
      evmOtherPortfolio.body.claimablePayouts.some((payout: any) => payout.kind === "order"),
    ).toBe(false);
    makerMock.state.claimed[`${ORDER.toLowerCase()}:2:${evmMaker.toLowerCase()}`] = true;
    await makerCompanion.syncEvmOnce(31337);
    const evmClaimedPortfolio = await jsonRequest(
      `${makerBaseUrl}/v1/portfolio?family=evm&account=${evmMaker}`,
    );
    expect(
      evmClaimedPortfolio.body.claimablePayouts.some(
        (payout: any) => payout.kind === "order" && payout.marketId === "2",
      ),
    ).toBe(false);

    const programKey = makeSolanaKey(131);
    const maker = makeSolanaKey(132);
    const mint = makeSolanaKey(133);
    const programId = programKey.pubkey;
    const socialResolver = {
      kind: "SocialMultisigInline",
      config: {
        witnesses: [maker.pubkey],
        threshold: 1,
        allowEarlyResolve: true,
        forbidStakedWitness: false,
      },
    };
    const solOpenPda = wire.deriveOrderPda(programId, maker.pubkey, 1n);
    const solResolvedPda = wire.deriveOrderPda(programId, maker.pubkey, 2n);
    const solOpenBytes = encodeOrderAccountForTest({
      maker: maker.pubkey,
      mint: mint.pubkey,
      status: "Open",
      finalOutcome: "Void",
      orderSeed: 1n,
      createdSlot: 10n,
      totalMakerStake: 300n,
      totalTakerStake: 700n,
      filledTakerStake: 200n,
      matchedMakerStake: 100n,
      resolver: socialResolver,
    });
    const solResolvedBytes = encodeOrderAccountForTest({
      maker: maker.pubkey,
      mint: mint.pubkey,
      status: "Resolved",
      finalOutcome: "MakerWins",
      makerClaimed: false,
      orderSeed: 2n,
      createdSlot: 10n,
      totalMakerStake: 300n,
      totalTakerStake: 700n,
      filledTakerStake: 200n,
      matchedMakerStake: 100n,
      resolver: socialResolver,
    });
    const solMock = createSolanaMock({
      programId,
      accounts: [
        solanaAccountEntry(solOpenPda, solOpenBytes),
        solanaAccountEntry(solResolvedPda, solResolvedBytes),
      ],
      clockTimestamp: 2000n,
    });
    const { companion: solCompanion, baseUrl: solBaseUrl } = await startCompanion({
      fetch: solMock.fetchImpl,
      solanaRpc: { localnet: "http://mock-solana.local" },
      solanaProgram: { localnet: programId },
      nowSec: 2000,
      pollMs: 0,
    });
    await solCompanion.syncSolanaOnce("localnet", programId);
    const solMakerPortfolio = await jsonRequest(
      `${solBaseUrl}/v1/portfolio?family=solana&account=${maker.pubkey}`,
    );
    expect(solMakerPortfolio.body.activePositions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "order",
          role: "maker",
          address: solOpenPda,
          marketId: solOpenPda,
          account: maker.pubkey,
          totalStake: "300",
          matchedMaker: "100",
          filledTakerStake: "200",
          claimed: false,
          lamports: "1000000",
        }),
      ]),
    );
    expect(solMakerPortfolio.body.claimablePayouts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "order",
          marketId: solResolvedPda,
          account: maker.pubkey,
          amount: "500",
        }),
      ]),
    );
    const outsider = wire.bytesToPubkey(new Uint8Array(32).fill(140));
    const solOutsiderPortfolio = await jsonRequest(
      `${solBaseUrl}/v1/portfolio?family=solana&account=${outsider}`,
    );
    expect(
      solOutsiderPortfolio.body.activePositions.some(
        (position: any) => position.kind === "order" && position.role === "maker",
      ),
    ).toBe(false);
    expect(
      solOutsiderPortfolio.body.claimablePayouts.some((payout: any) => payout.kind === "order"),
    ).toBe(false);
  });

  it("guards Solana ClosePool/CloseOrder on optimistic state closure and exposes rent metadata", async () => {
    const programKey = makeSolanaKey(150);
    const maker = makeSolanaKey(151);
    const mint = makeSolanaKey(152);
    const programId = programKey.pubkey;
    const socialResolver = {
      kind: "SocialMultisigInline",
      config: {
        witnesses: [maker.pubkey],
        threshold: 1,
        allowEarlyResolve: true,
        forbidStakedWitness: false,
      },
    };
    const optimisticResolver = {
      kind: "OptimisticBond",
      config: {
        bondAmount: 500n,
        challengeWindow: 3600n,
        settlementBuffer: 3600n,
        arbiters: { kind: "Inline", witnesses: [maker.pubkey] },
        arbiterThreshold: 1,
        allowEarlyPropose: true,
        forbidStakedArbiter: false,
      },
    };
    const poolSocial = wire.derivePoolPda(programId, maker.pubkey, 1n);
    const poolOptNoState = wire.derivePoolPda(programId, maker.pubkey, 2n);
    const poolOptWithState = wire.derivePoolPda(programId, maker.pubkey, 3n);
    const orderSocial = wire.deriveOrderPda(programId, maker.pubkey, 11n);
    const orderOptNoState = wire.deriveOrderPda(programId, maker.pubkey, 12n);
    const orderOptWithState = wire.deriveOrderPda(programId, maker.pubkey, 13n);
    const betAddress = wire.deriveBetPda(programId, maker.pubkey, 21n);
    const poolOptState = wire.deriveOptimisticStatePda(programId, poolOptWithState);
    const orderOptState = wire.deriveOptimisticStatePda(programId, orderOptWithState);
    const betState = wire.deriveOptimisticStatePda(programId, betAddress);
    const tallyPda = wire.deriveOptimisticTallyPda(programId, betAddress, 1, true);
    const settledOrder = {
      maker: maker.pubkey,
      mint: mint.pubkey,
      status: "Resolved",
      finalOutcome: "MakerWins",
      makerClaimed: true,
      unmatchedWithdrawn: true,
      totalMakerStake: 300n,
      totalTakerStake: 300n,
      filledTakerStake: 0n,
      matchedMakerStake: 300n,
      claimedFillerStake: 0n,
    };
    const accounts = [
      solanaAccountEntry(
        poolSocial,
        encodePoolAccountForTest({
          creator: maker.pubkey,
          mint: mint.pubkey,
          status: "Resolved",
          finalOutcome: 0,
          poolSeed: 1n,
          totalPool: 0n,
          outcomePools: [0n, 0n],
          resolveDeadline: 5000n,
          resolver: socialResolver,
        }),
      ),
      solanaAccountEntry(
        poolOptNoState,
        encodePoolAccountForTest({
          creator: maker.pubkey,
          mint: mint.pubkey,
          status: "Resolved",
          finalOutcome: 0,
          poolSeed: 2n,
          totalPool: 0n,
          outcomePools: [0n, 0n],
          resolveDeadline: 5000n,
          resolver: optimisticResolver,
        }),
      ),
      solanaAccountEntry(
        poolOptWithState,
        encodePoolAccountForTest({
          creator: maker.pubkey,
          mint: mint.pubkey,
          status: "Resolved",
          finalOutcome: 0,
          poolSeed: 3n,
          totalPool: 0n,
          outcomePools: [0n, 0n],
          resolveDeadline: 5000n,
          resolver: optimisticResolver,
        }),
      ),
      solanaAccountEntry(
        poolOptState,
        encodeOptimisticStateForTest({
          marketKind: "Pool",
          status: "Proposed",
          proposedOutcome: 1,
          market: poolOptWithState,
          proposer: maker.pubkey,
          challengeDeadline: 1500n,
        }),
      ),
      solanaAccountEntry(
        orderSocial,
        encodeOrderAccountForTest({ ...settledOrder, orderSeed: 11n, resolver: socialResolver }),
      ),
      solanaAccountEntry(
        orderOptNoState,
        encodeOrderAccountForTest({ ...settledOrder, orderSeed: 12n, resolver: optimisticResolver }),
      ),
      solanaAccountEntry(
        orderOptWithState,
        encodeOrderAccountForTest({ ...settledOrder, orderSeed: 13n, resolver: optimisticResolver }),
      ),
      solanaAccountEntry(
        orderOptState,
        encodeOptimisticStateForTest({
          marketKind: "Order",
          status: "Proposed",
          proposedOutcome: 1,
          market: orderOptWithState,
          proposer: maker.pubkey,
          challengeDeadline: 1500n,
        }),
      ),
      solanaAccountEntry(
        betAddress,
        encodeBetAccountForTest({
          maker: maker.pubkey,
          mint: mint.pubkey,
          status: "Resolved",
          finalOutcome: "MakerWins",
          betSeed: 21n,
          createdSlot: 10n,
          resolveDeadline: 5000n,
          makerClaimed: true,
          takerClaimed: true,
          resolver: optimisticResolver,
        }),
      ),
      solanaAccountEntry(
        betState,
        encodeOptimisticStateForTest({
          marketKind: "Core",
          status: "Proposed",
          proposedOutcome: 1,
          market: betAddress,
          proposer: maker.pubkey,
          proposerClaimed: true,
          challengerClaimed: true,
          challengeDeadline: 1500n,
        }),
      ),
      solanaAccountEntry(
        tallyPda,
        encodeOptimisticTallyForTest({
          marketKind: "Core",
          rulingOutcome: 1,
          refundBothBonds: true,
          payer: maker.pubkey,
          market: betAddress,
        }),
      ),
    ];
    const solMock = createSolanaMock({
      programId,
      accounts,
      clockTimestamp: 10000n,
    });
    const { companion, baseUrl } = await startCompanion({
      fetch: solMock.fetchImpl,
      solanaRpc: { localnet: "http://mock-solana.local" },
      solanaProgram: { localnet: programId },
      nowSec: 10000,
      pollMs: 0,
    });
    await companion.syncSolanaOnce("localnet", programId);
    const portfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=solana&account=${maker.pubkey}`,
    );
    const rent = portfolio.body.reclaimableRent as any[];
    const closePools = rent.filter((item) => item.action === "ClosePool");
    expect(closePools.map((item) => item.address).sort()).toEqual(
      [poolSocial, poolOptNoState].sort(),
    );
    expect(closePools.every((item) => item.mint === mint.pubkey)).toBe(true);
    expect(closePools.find((item) => item.address === poolSocial)?.optimisticRequired).toBe(false);
    expect(closePools.find((item) => item.address === poolOptNoState)?.optimisticRequired).toBe(
      true,
    );
    const closeOrders = rent.filter((item) => item.action === "CloseOrder");
    expect(closeOrders.map((item) => item.address).sort()).toEqual(
      [orderSocial, orderOptNoState].sort(),
    );
    expect(closeOrders.every((item) => item.mint === mint.pubkey)).toBe(true);
    expect(closeOrders.find((item) => item.address === orderSocial)?.optimisticRequired).toBe(
      false,
    );
    expect(
      closeOrders.find((item) => item.address === orderOptNoState)?.optimisticRequired,
    ).toBe(true);
    const closeBet = rent.find(
      (item) => item.action === "CloseBet" && item.address === betAddress,
    );
    expect(closeBet).toBeUndefined();
    const optimisticStateRent = rent.find(
      (item) => item.action === "CloseOptimisticState" && item.address === betState,
    );
    expect(optimisticStateRent).toMatchObject({
      mint: mint.pubkey,
      optimisticStateProposer: maker.pubkey,
    });
    const optimisticTallyRent = rent.find(
      (item) => item.action === "CloseOptimisticTally" && item.address === tallyPda,
    );
    expect(optimisticTallyRent).toMatchObject({
      rulingOutcome: 1,
      refundBothBonds: true,
    });
  });

  it("filters Solana Order pending actions to participants and emits witness/arbiter duties", async () => {
    const programKey = makeSolanaKey(160);
    const maker = makeSolanaKey(161);
    const filler = makeSolanaKey(162);
    const witness = makeSolanaKey(163);
    const arbiter = makeSolanaKey(164);
    const outsider = makeSolanaKey(165);
    const mint = makeSolanaKey(166);
    const programId = programKey.pubkey;
    const socialResolver = {
      kind: "SocialMultisigInline",
      config: {
        witnesses: [witness.pubkey],
        threshold: 1,
        allowEarlyResolve: true,
        forbidStakedWitness: false,
      },
    };
    const optimisticResolver = {
      kind: "OptimisticBond",
      config: {
        bondAmount: 500n,
        challengeWindow: 3600n,
        settlementBuffer: 3600n,
        arbiters: { kind: "Inline", witnesses: [arbiter.pubkey] },
        arbiterThreshold: 1,
        allowEarlyPropose: true,
        forbidStakedArbiter: false,
      },
    };
    const socialOrder = wire.deriveOrderPda(programId, maker.pubkey, 31n);
    const unmatchedOrder = wire.deriveOrderPda(programId, maker.pubkey, 32n);
    const timeoutOrder = wire.deriveOrderPda(programId, maker.pubkey, 33n);
    const challengedOrder = wire.deriveOrderPda(programId, maker.pubkey, 34n);
    const resolveOrder = wire.deriveOrderPda(programId, maker.pubkey, 35n);
    const socialFill = wire.deriveOrderFillPda(programId, socialOrder, filler.pubkey);
    const resolveFill = wire.deriveOrderFillPda(programId, resolveOrder, filler.pubkey);
    const challengeState = wire.deriveOptimisticStatePda(programId, challengedOrder);
    const resolveState = wire.deriveOptimisticStatePda(programId, resolveOrder);
    const accounts = [
      solanaAccountEntry(
        socialOrder,
        encodeOrderAccountForTest({
          maker: maker.pubkey,
          mint: mint.pubkey,
          status: "Open",
          finalOutcome: "Void",
          orderSeed: 31n,
          createdSlot: 10n,
          filledTakerStake: 100n,
          matchedMakerStake: 42n,
          fillCloseTime: 1100n,
          expiry: 2000n,
          resolveDeadline: 5000n,
          resolver: socialResolver,
        }),
      ),
      solanaAccountEntry(
        socialFill,
        encodeOrderFillAccountForTest({
          order: socialOrder,
          filler: filler.pubkey,
          takerStake: 100n,
          matchedMakerStake: 42n,
        }),
      ),
      solanaAccountEntry(
        unmatchedOrder,
        encodeOrderAccountForTest({
          maker: maker.pubkey,
          mint: mint.pubkey,
          status: "Open",
          finalOutcome: "Void",
          orderSeed: 32n,
          createdSlot: 10n,
          filledTakerStake: 0n,
          matchedMakerStake: 0n,
          fillCloseTime: 1100n,
          expiry: 2000n,
          resolveDeadline: 5000n,
          resolver: socialResolver,
        }),
      ),
      solanaAccountEntry(
        timeoutOrder,
        encodeOrderAccountForTest({
          maker: maker.pubkey,
          mint: mint.pubkey,
          status: "Open",
          finalOutcome: "Void",
          orderSeed: 33n,
          createdSlot: 10n,
          filledTakerStake: 100n,
          matchedMakerStake: 42n,
          fillCloseTime: 1100n,
          expiry: 2000n,
          resolveDeadline: 1500n,
          resolver: socialResolver,
        }),
      ),
      solanaAccountEntry(
        challengedOrder,
        encodeOrderAccountForTest({
          maker: maker.pubkey,
          mint: mint.pubkey,
          status: "Open",
          finalOutcome: "Void",
          orderSeed: 34n,
          createdSlot: 10n,
          filledTakerStake: 100n,
          matchedMakerStake: 42n,
          fillCloseTime: 1100n,
          expiry: 2000n,
          resolveDeadline: 5000n,
          resolver: optimisticResolver,
        }),
      ),
      solanaAccountEntry(
        challengeState,
        encodeOptimisticStateForTest({
          marketKind: "Order",
          status: "Challenged",
          proposedOutcome: 1,
          market: challengedOrder,
          proposer: maker.pubkey,
          challengeDeadline: 1900n,
        }),
      ),
      solanaAccountEntry(
        resolveOrder,
        encodeOrderAccountForTest({
          maker: maker.pubkey,
          mint: mint.pubkey,
          status: "Open",
          finalOutcome: "Void",
          orderSeed: 35n,
          createdSlot: 10n,
          filledTakerStake: 100n,
          matchedMakerStake: 42n,
          fillCloseTime: 1100n,
          expiry: 2000n,
          resolveDeadline: 5000n,
          resolver: optimisticResolver,
        }),
      ),
      solanaAccountEntry(
        resolveFill,
        encodeOrderFillAccountForTest({
          order: resolveOrder,
          filler: filler.pubkey,
          takerStake: 100n,
          matchedMakerStake: 42n,
        }),
      ),
      solanaAccountEntry(
        resolveState,
        encodeOptimisticStateForTest({
          marketKind: "Order",
          status: "Proposed",
          proposedOutcome: 2,
          market: resolveOrder,
          proposer: maker.pubkey,
          challengeDeadline: 1500n,
        }),
      ),
    ];
    const solMock = createSolanaMock({ programId, accounts, clockTimestamp: 2000n });
    const { companion, baseUrl } = await startCompanion({
      fetch: solMock.fetchImpl,
      solanaRpc: { localnet: "http://mock-solana.local" },
      solanaProgram: { localnet: programId },
      nowSec: 2000,
      pollMs: 0,
    });
    await companion.syncSolanaOnce("localnet", programId);

    const witnessPortfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=solana&account=${witness.pubkey}`,
    );
    expect(witnessPortfolio.body.pendingActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          marketId: socialOrder,
          action: "RecordWitnessVotes",
          reason: "witness_duty",
          account: witness.pubkey,
        }),
      ]),
    );

    const arbiterPortfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=solana&account=${arbiter.pubkey}`,
    );
    expect(arbiterPortfolio.body.pendingActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          marketId: challengedOrder,
          action: "RecordArbitrateVotes",
          reason: "arbiter_duty",
          account: arbiter.pubkey,
        }),
      ]),
    );

    const makerPortfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=solana&account=${maker.pubkey}`,
    );
    expect(makerPortfolio.body.pendingActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          marketId: unmatchedOrder,
          action: "VoidUnmatchedOrder",
          reason: "unmatched_order",
        }),
        expect.objectContaining({
          marketId: timeoutOrder,
          action: "TriggerTimeoutVoidOrder",
          reason: "resolve_deadline_passed",
        }),
      ]),
    );

    const fillerPortfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=solana&account=${filler.pubkey}`,
    );
    expect(fillerPortfolio.body.pendingActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          marketId: resolveOrder,
          action: "ResolveOrder",
          reason: "challenge_window_elapsed",
        }),
      ]),
    );
    expect(
      fillerPortfolio.body.pendingActions.some(
        (action: any) =>
          action.marketId === unmatchedOrder || action.marketId === timeoutOrder,
      ),
    ).toBe(false);

    const outsiderPortfolio = await jsonRequest(
      `${baseUrl}/v1/portfolio?family=solana&account=${outsider.pubkey}`,
    );
    const orderMarketIds = [
      socialOrder,
      unmatchedOrder,
      timeoutOrder,
      challengedOrder,
      resolveOrder,
    ];
    expect(
      outsiderPortfolio.body.pendingActions.filter((action: any) =>
        orderMarketIds.includes(action.marketId),
      ),
    ).toEqual([]);
  });

  it("hardens keeper metrics, preserves zero Solana fee samples, supports new CLI/env flags, and reports order fallback contracts", async () => {
    const registry = createKeeperMetricsRegistry();
    registry.cyclesTotal = 1;
    registry.ticksTotal = 1;
    registry.actionsExecutedTotal = 1;
    registry.actionsSkippedGasTotal = 1;
    registry.gasSkippedTotal = 1;
    registry.actionsTotal = { evm: { resolve: { ready: 1 } } };
    registry.balances = { "evm:31337": "1.5" };
    registry.lastTickDurationMs = 12;
    registry.lowBalance = false;
    registry.rpcHealth = { evm: { "31337": { failoversTotal: 0 } }, solana: {} };
    registry.pendingMarkets = { evm: 2, solana: 1 };
    const metricsServer = await startKeeperMetricsServer({ port: 0, registry });
    try {
      const malformedHostResponse = await new Promise<{ status: number; body: any }>(
        (resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port: metricsServer.port,
              path: "/health",
              method: "GET",
              headers: { Host: "a b" },
            },
            (res) => {
              let raw = "";
              res.setEncoding("utf8");
              res.on("data", (chunk) => {
                raw += chunk;
              });
              res.on("end", () => {
                let body: any = null;
                try {
                  body = JSON.parse(raw);
                } catch {
                  body = raw;
                }
                resolve({ status: res.statusCode ?? 0, body });
              });
            },
          );
          req.on("error", reject);
          req.end();
        },
      );
      expect([200, 400]).toContain(malformedHostResponse.status);
      if (malformedHostResponse.status === 400) {
        expect(malformedHostResponse.body).toEqual({ ok: false, error: "bad_request" });
      }
      const health = await jsonRequest(`${metricsServer.url}/health`);
      expect(health.status).toBe(200);
      expect(health.body).toMatchObject({
        ok: true,
        cyclesTotal: 1,
        actionsExecutedTotal: 1,
        actionsSkippedGasTotal: 1,
        rpcFailoversTotal: 0,
        errorsTotal: 0,
        lastTickDurationMs: 12,
        balances: { "evm:31337": "1.5" },
        lowBalance: false,
      });
      expect(health.body.rpcHealth).toBeTruthy();
      const metricsResponse = await fetch(`${metricsServer.url}/metrics`);
      const metricsText = await metricsResponse.text();
      expect(metricsText).toContain("openbet_keeper_cycles_total 1");
      expect(metricsText).toContain("openbet_keeper_ticks_total 1");
      expect(metricsText).toContain("openbet_keeper_gas_skipped_total 1");
      expect(metricsText).toContain(
        'openbet_keeper_actions_total{stack="evm",action="resolve",result="ready"} 1',
      );
      expect(metricsText).toContain(
        'openbet_keeper_balance_native{stack="evm",network="31337"} 1.5',
      );
      expect(metricsText).toContain('openbet_keeper_pending_markets{stack="evm"} 2');
      expect(metricsText).toContain('openbet_keeper_pending_markets{stack="solana"} 1');
    } finally {
      await metricsServer.close();
    }

    const medianProgramKey = makeSolanaKey(170);
    const medianMaker = makeSolanaKey(171);
    const medianMint = makeSolanaKey(172);
    const medianProgramId = medianProgramKey.pubkey;
    const medianOrder = wire.deriveOrderPda(medianProgramId, medianMaker.pubkey, 5n);
    const medianResolver = {
      kind: "SocialMultisigInline",
      config: {
        witnesses: [medianMaker.pubkey],
        threshold: 1,
        allowEarlyResolve: true,
        forbidStakedWitness: false,
      },
    };
    const solanaMock = createSolanaMock({
      programId: medianProgramId,
      accounts: [
        solanaAccountEntry(
          medianOrder,
          encodeOrderAccountForTest({
            maker: medianMaker.pubkey,
            mint: medianMint.pubkey,
            status: "Open",
            finalOutcome: "Void",
            orderSeed: 5n,
            createdSlot: 10n,
            filledTakerStake: 0n,
            matchedMakerStake: 0n,
            fillCloseTime: 1100n,
            expiry: 2000n,
            resolveDeadline: 5000n,
            resolver: medianResolver,
          }),
        ),
      ],
      clockTimestamp: 2000n,
    });
    const solFetch = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "getRecentPrioritizationFees") {
        return rpcJsonResponse(req, [
          { slot: 1, prioritizationFee: 0 },
          { slot: 2, prioritizationFee: 0 },
          { slot: 3, prioritizationFee: 900 },
        ]);
      }
      return solanaMock.fetchImpl(url, init);
    };
    const medianCycle = await runKeeperCycle({
      dryRun: true,
      lockFile: false,
      nowSec: 2000,
      fetchImpl: solFetch,
      solana: [
        {
          cluster: "localnet",
          rpcUrl: "http://mock-solana.local",
          programId: medianProgramId,
        },
      ],
    });
    const medianDecision = medianCycle.decisions.find((d: any) => d.marketId === medianOrder);
    expect(medianDecision.action).toBe("VoidUnmatchedOrder");
    expect(medianDecision.status).toBe("ready");
    expect(medianDecision.priorityFeeMicroLamports).toBe("0");
    expect(medianDecision.computeBudget.prependedInstructions).toBe(0);

    const envKeys = [
      "KEEPER_MAX_FEE_GWEI",
      "KEEPER_MAX_PRIORITY_FEE_GWEI",
      "KEEPER_SOLANA_MAX_PRIORITY_MICRO_LAMPORTS",
      "KEEPER_MAX_PRIORITY_MICRO_LAMPORTS",
      "KEEPER_METRICS_PORT",
    ];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    try {
      process.env.KEEPER_MAX_FEE_GWEI = "77";
      process.env.KEEPER_MAX_PRIORITY_FEE_GWEI = "3.5";
      process.env.KEEPER_SOLANA_MAX_PRIORITY_MICRO_LAMPORTS = "2222";
      delete process.env.KEEPER_MAX_PRIORITY_MICRO_LAMPORTS;
      process.env.KEEPER_METRICS_PORT = "9911";
      const fromEnv = parseKeeperCliArgs([]);
      expect(fromEnv.maxFeeGwei).toBe(77);
      expect(fromEnv.maxPriorityFeeGwei).toBe(3.5);
      expect(fromEnv.maxPriorityMicroLamports).toBe(2222);
      expect(fromEnv.metricsPort).toBe(9911);
      const fromCli = parseKeeperCliArgs([
        "--max-priority-fee-gwei",
        "1.5",
        "--solana-max-priority-micro-lamports",
        "4444",
        "--max-fee-gwei",
        "12",
        "--metrics-port",
        "9922",
      ]);
      expect(fromCli.maxPriorityFeeGwei).toBe(1.5);
      expect(fromCli.maxPriorityMicroLamports).toBe(4444);
      expect(fromCli.maxFeeGwei).toBe(12);
      expect(fromCli.metricsPort).toBe(9922);
    } finally {
      for (const key of envKeys) {
        const value = previousEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    const capBet = makeBet({
      maker: OPTIMISTIC_ACCOUNT.address,
      status: 2,
      resolveDeadline: 3000n,
      resolver: OPTIMISTIC,
      resolverData: encodeOptimisticResolverData({ arbiters: [THIRD_ACCOUNT.address] }),
    });
    const capMock = createEvmMock({
      nextBetId: 2n,
      nextPoolId: 1n,
      bets: { "1": capBet },
      proposals: {
        [`${CORE.toLowerCase()}:1`]: makeProposal({
          status: 1,
          proposedOutcome: 1,
          challengeDeadline: 1500n,
          resolveDeadline: 3000n,
        }),
      },
    });
    const capFetch = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "eth_gasPrice") {
        return rpcJsonResponse(req, `0x${(60n * 10n ** 9n).toString(16)}`);
      }
      if (req.method === "eth_sendRawTransaction") {
        return rpcJsonResponse(req, `0x${"cd".repeat(32)}`);
      }
      return capMock.fetchImpl(url, init);
    };
    const capResult = await runKeeperCycle({
      dryRun: false,
      lockFile: false,
      nowSec: 2000,
      fetchImpl: capFetch,
      privateKey: `0x${"59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"}`,
      maxFeeGwei: 50,
      maxPriorityFeeGwei: 1.5,
      urgentMaxFeeGwei: 150,
      urgentWindowSeconds: 1800,
      urgentPriorityMultiplier: 2,
      evm: [keeperEvmConfig()],
    });
    const capDecision = capResult.decisions.find((decision: any) => decision.kind === "core");
    expect(capDecision.status).toBe("ready");
    expect(capDecision.executed).toBe(true);
    expect(capDecision.urgent).toBe(true);
    expect(capDecision.maxPriorityFeePerGas).toBe(String(1_500_000_000n));
    expect(capDecision.maxFeePerGas).toBe(String(61_500_000_000n));

    const socialOrder = makeOrder({
      maker: OPTIMISTIC_ACCOUNT.address,
      status: 1,
      finalOutcome: 0,
      filledTakerStake: 200n,
      fillCloseTime: 1100n,
      resolveDeadline: 5000n,
      resolver: SOCIAL,
      resolverData: encodeSocialResolverData(),
    });
    const orderMock = createEvmMock({
      nextBetId: 1n,
      nextPoolId: 1n,
      nextOrderId: 2n,
      orderAddress: ORDER,
      orders: { "1": socialOrder },
    });
    const unsupportedCycle = await runKeeperCycle({
      dryRun: true,
      lockFile: false,
      nowSec: 2000,
      fetchImpl: orderMock.fetchImpl,
      evm: [
        {
          ...keeperEvmConfig(),
          contracts: { ...keeperEvmConfig().contracts, order: ORDER },
        },
      ],
    });
    const unsupportedDecision = unsupportedCycle.decisions.find(
      (decision: any) => decision.kind === "order",
    );
    expect(unsupportedDecision.reason).toBe("unsupported_resolver");
    expect(unsupportedDecision.contract).toBe(ORDER);
  });
});

describe("companion EVM indexer and share card regressions", () => {
  it("keeps the order log cursor unadvanced on getLogs timeout and recovers fillers on the next tick", async () => {
    const filler = OTHER_ACCOUNT.address;
    const orderFilledTopic = keccak256(
      utf8ToBytes("OrderFilled(uint256,address,uint256,uint256,uint256,uint256)"),
    );
    const mock = createEvmMock({
      nextBetId: 1n,
      nextPoolId: 1n,
      nextOrderId: 2n,
      orderAddress: ORDER,
      orders: {
        "1": makeOrder({
          maker: OPTIMISTIC_ACCOUNT.address,
          status: 1,
          filledTakerStake: 100n,
          matchedMakerStake: 200n,
          fillerCount: 1,
        }),
      },
      orderFills: {
        "1": { [filler.toLowerCase()]: { fillAmount: 100n, matchedMaker: 200n } },
      },
    });
    let blockNumber = 100n;
    let failOrderLogs = true;
    const orderLogRanges: Array<{ fromBlock: string; toBlock: string }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "eth_blockNumber") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: req.id, result: `0x${blockNumber.toString(16)}` }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        req.method === "eth_getLogs" &&
        String(req.params?.[0]?.address ?? "").toLowerCase() === ORDER.toLowerCase()
      ) {
        const filter = req.params?.[0] ?? {};
        orderLogRanges.push({
          fromBlock: String(filter.fromBlock ?? ""),
          toBlock: String(filter.toBlock ?? ""),
        });
        if (failOrderLogs) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              error: { code: -32005, message: "timeout" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const logs =
          String(filter.topics?.[0] ?? "").toLowerCase() === orderFilledTopic.toLowerCase()
            ? [
                {
                  address: ORDER,
                  topics: [
                    orderFilledTopic,
                    `0x${(1n).toString(16).padStart(64, "0")}`,
                    `0x${"0".repeat(24)}${filler.toLowerCase().slice(2)}`,
                  ],
                  data: "0x",
                },
              ]
            : [];
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: logs }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return mock.fetchImpl(url, init);
    };
    const { companion } = await startCompanion({
      fetch: fetchImpl,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: orderEvmDeployment(),
      nowSec: 1500,
      pollMs: 0,
    });
    const orderCursorKey = `evm_order_logs:31337:${ORDER.toLowerCase()}`;

    await expect(companion.syncEvmOnce(31337)).rejects.toThrow();
    expect(orderLogRanges.length).toBeGreaterThan(0);
    expect(
      companion.db
        .prepare("SELECT cursor_value FROM sync_cursors WHERE cursor_key = ?")
        .get(orderCursorKey),
    ).toBeUndefined();

    blockNumber = 101n;
    failOrderLogs = false;
    orderLogRanges.length = 0;
    const recovered = await companion.syncEvmOnce(31337);
    expect(recovered.lagging).toBe(false);
    expect(recovered.safeTip).toBe("101");
    expect(BigInt(orderLogRanges[0].fromBlock)).toBe(0n);
    const cursorRow = companion.db
      .prepare("SELECT cursor_value FROM sync_cursors WHERE cursor_key = ?")
      .get(orderCursorKey) as any;
    expect(cursorRow?.cursor_value).toBe("101");
    const rows = companion.db
      .prepare(
        "SELECT user_address, fill_amount, matched_maker FROM evm_order_positions WHERE chain_id = ?",
      )
      .all(31337) as any[];
    expect(rows).toEqual([
      expect.objectContaining({
        user_address: filler.toLowerCase(),
        fill_amount: "100",
        matched_maker: "200",
      }),
    ]);
  });

  it("fails closed when confirmations > 0 and the latest block is unavailable", async () => {
    let ethCallCount = 0;
    const failingFetch = async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "eth_call") ethCallCount += 1;
      if (req.method === "eth_blockNumber") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32601, message: "method not found" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (req.method === "eth_getBlockByNumber") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32601, message: "method not found" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const { companion } = await startCompanion({
      fetch: failingFetch,
      evmRpc: { 1: "http://mock-evm.local/rpc" },
      evmDeployment: { 1: { chainId: 1, contracts: { core: CORE } } },
      nowSec: 1500,
      pollMs: 0,
    });
    const result = await companion.syncEvmOnce(1);
    expect(result).toEqual(
      expect.objectContaining({
        chainId: 1,
        nextBetId: "0",
        nextPoolId: "0",
        nextOrderId: "0",
        markets: 0,
        positions: 0,
        orderPositions: 0,
        lagging: true,
        reorg: false,
        safeTip: null,
      }),
    );
    expect(ethCallCount).toBe(0);
    expect(
      (companion.db.prepare("SELECT COUNT(*) AS n FROM sync_cursors").get() as any).n,
    ).toBe(0);
  });

  it("excludes maker 0-fill rows and includes wallets on market.updated", async () => {
    const maker = OPTIMISTIC_ACCOUNT.address;
    const filler = OTHER_ACCOUNT.address;
    const orderFilledTopic = keccak256(
      utf8ToBytes("OrderFilled(uint256,address,uint256,uint256,uint256,uint256)"),
    );
    const orderClaimedTopic = keccak256(
      utf8ToBytes("OrderClaimed(uint256,address,address,uint256)"),
    );
    const mock = createEvmMock({
      nextBetId: 1n,
      nextPoolId: 1n,
      nextOrderId: 2n,
      orderAddress: ORDER,
      orders: {
        "1": makeOrder({
          maker,
          status: 1,
          filledTakerStake: 100n,
          matchedMakerStake: 200n,
          fillerCount: 1,
        }),
      },
      orderFills: {
        "1": {
          [maker.toLowerCase()]: { fillAmount: 0n, matchedMaker: 0n, claimed: true },
          [filler.toLowerCase()]: { fillAmount: 100n, matchedMaker: 200n },
        },
      },
    });
    const orderFetch = async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (
        req.method === "eth_getLogs" &&
        String(req.params?.[0]?.address ?? "").toLowerCase() === ORDER.toLowerCase()
      ) {
        const filter = req.params?.[0] ?? {};
        const topic = String(filter.topics?.[0] ?? "").toLowerCase();
        const logs =
          topic === orderFilledTopic.toLowerCase()
            ? [
                {
                  address: ORDER,
                  topics: [
                    orderFilledTopic,
                    `0x${(1n).toString(16).padStart(64, "0")}`,
                    `0x${"0".repeat(24)}${filler.toLowerCase().slice(2)}`,
                  ],
                  data: "0x",
                },
              ]
            : topic === orderClaimedTopic.toLowerCase()
              ? [
                  {
                    address: ORDER,
                    topics: [
                      orderClaimedTopic,
                      `0x${(1n).toString(16).padStart(64, "0")}`,
                      `0x${"0".repeat(24)}${maker.toLowerCase().slice(2)}`,
                    ],
                    data: "0x",
                  },
                ]
              : [];
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: logs }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return mock.fetchImpl(url, init);
    };
    const { companion, baseUrl } = await startCompanion({
      fetch: orderFetch,
      evmRpc: { 31337: "http://mock-evm.local/rpc" },
      evmDeployment: orderEvmDeployment(),
      nowSec: 1500,
      pollMs: 0,
    });
    const sse = await openSse(`${baseUrl}/v1/events?wallet=${filler}`);
    try {
      await sse.readUntil("event: connected");
      await companion.syncEvmOnce(31337);
      await sse.readUntil("event: market.updated");
    } finally {
      sse.close();
    }
    const marketEvent = sse.buffer
      .split("\n\n")
      .map((frame) => {
        const event = frame.match(/^event: (.*)$/m)?.[1];
        const dataLine = frame.match(/^data: (.*)$/m)?.[1];
        return { event, data: dataLine ? JSON.parse(dataLine) : null };
      })
      .find((entry) => entry.event === "market.updated");
    expect(marketEvent?.data.wallets).toEqual(
      expect.arrayContaining([maker.toLowerCase(), filler.toLowerCase()]),
    );
    expect(marketEvent?.data.wallets).not.toContain(ZERO);
    const rows = companion.db
      .prepare(
        "SELECT user_address, fill_amount, matched_maker FROM evm_order_positions WHERE chain_id = ?",
      )
      .all(31337) as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        user_address: filler.toLowerCase(),
        fill_amount: "100",
        matched_maker: "200",
      }),
    );
  });

  it("formats share card token amounts for canonical EVM tokens and Solana mints", () => {
    expect(
      formatShareTokenAmount("500000000000000000", {
        family: "evm",
        chainId: 1,
        tokenAddress: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
      }),
    ).toBe("0.5 ETH");
    expect(
      formatShareTokenAmount("10000000", {
        family: "evm",
        chainId: 8453,
        tokenAddress: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      }),
    ).toBe("10 USDC");
    expect(
      formatShareTokenAmount("1250000000", {
        family: "solana",
        cluster: "mainnet-beta",
        tokenAddress: "So11111111111111111111111111111111111111112",
      }),
    ).toBe("1.25 SOL");
    expect(
      formatShareTokenAmount("123456789", {
        family: "evm",
        chainId: 31337,
        tokenAddress: "0x0000000000000000000000000000000000000001",
      }),
    ).toBe("123456789");
  });

  it("persists cold-start Solana OBCLOSED tombstones, supersedes stale-slot WS with snapshot tombstones, derives WS URLs, and isolates SSE clusters", async () => {
    expect(deriveSolanaWsUrl("https://api.devnet.solana.com")).toBe("wss://api.devnet.solana.com");
    expect(deriveSolanaWsUrl("http://127.0.0.1:8899")).toBe("ws://127.0.0.1:8900");

    const solProgram = makeSolanaKey(141).pubkey;
    const solMarket = makeSolanaKey(142).pubkey;
    const solMarket2 = makeSolanaKey(143).pubkey;
    expect(
      matchesFilters(
        { marketKey: `solana:mainnet-beta:${solProgram}:${solMarket}` },
        {
          family: "solana",
          cluster: "devnet",
          marketKey: `solana:devnet:${solProgram}:${solMarket}`,
        },
      ),
    ).toBe(false);
    expect(
      matchesFilters(
        { marketKey: `solana:devnet:${solProgram}:${solMarket}` },
        {
          family: "solana",
          cluster: "devnet",
          marketKey: `solana:devnet:${solProgram}:${solMarket}`,
        },
      ),
    ).toBe(true);

    const tombstoneBytes = wire.concatBytes([
      wire.CLOSED_MARKET_DISCRIMINATOR,
      new Uint8Array([3]),
    ]);
    const liveOrderBytes = encodeOrderAccountForTest({
      maker: makeSolanaKey(144).pubkey,
      mint: "So11111111111111111111111111111111111111112",
      status: "Open",
      finalOutcome: "Void",
      createdSlot: 10n,
      totalMakerStake: 200n,
      totalTakerStake: 200n,
      filledTakerStake: 100n,
      matchedMakerStake: 100n,
      resolver: {
        kind: "SocialMultisigInline",
        config: {
          witnesses: [makeSolanaKey(145).pubkey],
          threshold: 1,
          allowEarlyResolve: true,
          forbidStakedWitness: false,
        },
      },
    });

    let releaseSnapshot: (entries: any[]) => void = () => {};
    let signalStarted: (() => void) | null = null;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const pendingEntries = new Promise<any[]>((resolve) => {
      releaseSnapshot = resolve;
    });
    const solFetch = async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "getSlot") return rpcJsonResponse(req, 100);
      if (req.method === "getProgramAccounts") {
        signalStarted?.();
        return rpcJsonResponse(req, await pendingEntries);
      }
      return rpcJsonError(req, -32601, "unsupported");
    };
    const { companion } = await startCompanion({
      fetch: solFetch,
      solanaRpc: { localnet: "http://mock-solana.local" },
      solanaProgram: { localnet: solProgram },
      nowSec: 1_900_000_000,
      pollMs: 0,
    });
    const syncPromise = companion.syncSolanaOnce("localnet", solProgram);
    await started;
    // Deliver a stale-slot (99 < 100) live Open order during snapshot flight for solMarket2.
    companion.solanaIndexer.applyProgramNotification({
      cluster: "localnet",
      programId: solProgram,
      pubkey: solMarket2,
      account: {
        owner: solProgram,
        data: [Buffer.from(liveOrderBytes).toString("base64"), "base64"],
        lamports: 2_000_000,
      },
      slot: 99,
    });
    // Snapshot returns cold-start tombstone for solMarket AND newer tombstone for solMarket2.
    const toEntry = (pubkey: string, raw: Uint8Array) => ({
      pubkey,
      account: {
        data: [Buffer.from(raw).toString("base64"), "base64"],
        owner: solProgram,
        lamports: 953_520,
        executable: false,
        rentEpoch: 0,
      },
    });
    releaseSnapshot([toEntry(solMarket, tombstoneBytes), toEntry(solMarket2, tombstoneBytes)]);
    const res = await syncPromise;
    expect(res.tombstones).toBe(2);
    const coldRow = companion.db
      .prepare("SELECT is_tombstoned, status FROM solana_orders WHERE address = ?")
      .get(solMarket) as any;
    const supersededRow = companion.db
      .prepare("SELECT is_tombstoned, status FROM solana_orders WHERE address = ?")
      .get(solMarket2) as any;
    expect(coldRow).toEqual({ is_tombstoned: 1, status: "Resolved" });
    expect(supersededRow).toEqual({ is_tombstoned: 1, status: "Resolved" });

    // TombstoneAntiResurrection: same-slot or later-slot out-of-order live WS must NOT resurrect tombstoned rows.
    const resurrectionAttempt = companion.solanaIndexer.applyProgramNotification({
      cluster: "localnet",
      programId: solProgram,
      pubkey: solMarket,
      account: {
        owner: solProgram,
        data: [Buffer.from(liveOrderBytes).toString("base64"), "base64"],
        lamports: 2_000_000,
      },
      slot: 105,
    });
    expect(resurrectionAttempt.changed).toBe(false);
    const stillTombstoned = companion.db
      .prepare("SELECT is_tombstoned, status FROM solana_orders WHERE address = ?")
      .get(solMarket) as any;
    expect(stillTombstoned).toEqual({ is_tombstoned: 1, status: "Resolved" });
  });
});
