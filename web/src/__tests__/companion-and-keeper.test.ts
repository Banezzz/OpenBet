import fs from "node:fs";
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
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";

// @ts-ignore -- plain ESM Node 22 companion server.
import { createCompanionServer } from "../../scripts/companion-server.mjs";
// @ts-ignore -- plain ESM Node 22 keeper.
import {
  KeeperLockError,
  acquireKeeperLock,
  readKeeperLockMetadata,
  runKeeperCycle,
  withKeeperLock,
// @ts-ignore -- declaration file is intentionally absent for this plain ESM script.
} from "../../scripts/keeper.mjs";
// @ts-ignore -- plain ESM lib.
import * as wire from "../../scripts/lib/solana-wire.mjs";
// @ts-ignore -- plain ESM lib.
import { encodeTermsPayload, utf8ToBytes } from "../../scripts/lib/cid.mjs";
// @ts-ignore -- plain ESM lib.
import {
  AGGREGATOR_V3_ABI,
  IERC1271_ABI,
  OPENBET_CORE_ABI,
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
  bets?: Record<string, any>;
  pools?: Record<string, any>;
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
    bets: options.bets ?? {},
    pools: options.pools ?? {},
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
