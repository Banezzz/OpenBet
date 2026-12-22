import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  BET_DISCRIMINATOR,
  CLOSED_MARKET_DISCRIMINATOR,
  CLOSED_MARKET_TOMBSTONE_LEN,
  ORDER_ACCOUNT_LEN,
  ORDER_DISCRIMINATOR,
  ORDER_FILL_ACCOUNT_LEN,
  ORDER_FILL_DISCRIMINATOR,
  OPTIMISTIC_STATE_DISCRIMINATOR,
  OPTIMISTIC_TALLY_DISCRIMINATOR,
  POOL_ACCOUNT_CLAIM_TAIL_OFFSET,
  POOL_ACCOUNT_LEN,
  POOL_ACCOUNT_V1_1_LEN,
  POOL_DISCRIMINATOR,
  POOL_POSITION_DISCRIMINATOR,
  PRICE_UPDATE_V2_DISCRIMINATOR,
  VOTE_TALLY_DISCRIMINATOR,
  WITNESS_SET_DISCRIMINATOR,
  bytesToHex,
  computeSolanaOrderFillerPayout,
  computeSolanaOrderMakerPayout,
  decodeBetAccount,
  decodeClosedMarketTombstone,
  decodeOptimisticStateAccount,
  decodeOptimisticTallyAccount,
  decodeOrderAccount,
  decodeOrderFillAccount,
  decodePoolAccount,
  decodePoolPositionAccount,
  decodeVoteTallyAccount,
  decodeWitnessSetAccount,
  deriveOptimisticAuthPda,
  deriveOptimisticStatePda,
  deriveOptimisticTallyPda,
  deriveOptimisticVaultPda,
  deriveOrderAuthPda,
  deriveOrderFillPda,
  deriveOrderPda,
  deriveOrderVaultPda,
  encodeBetAccount,
  encodeOpenBetInstruction,
  encodeOptimisticConfig,
  encodeOptimisticStateAccount,
  encodeOptimisticTallyAccount,
  encodeOrderAccount,
  encodeOrderFillAccount,
  encodePoolAccount,
  encodePoolPositionAccount,
  encodeU64LE,
  encodeVoteTallyAccount,
  encodeWitnessSetAccount,
  findProgramAddressSync,
  formatSolanaArbitrateVoteMessage,
  formatSolanaMutualResolveMessage,
  formatSolanaOrderInviteMessage,
  formatSolanaPoolInviteMessage,
  formatSolanaWitnessVoteMessage,
  hexToBytes,
  isTombstonedMarketData,
  parseSolanaArbitrateVoteMessage,
  parseSolanaOrderInviteMessage,
  parseSolanaWitnessVoteMessage,
  pubkeyToBytes,
  utf8ToBytes,
  type OpenBetInstruction,
  type OptimisticConfig,
  type ResolverSpec,
} from "../solana/index";

interface PdaVector {
  address: string;
  bump: number;
}

interface GoldenVectors {
  programId: string;
  discriminators: Record<string, string>;
  pdas: {
    inputs: {
      maker: string;
      creator: string;
      bettor: string;
      betSeed: string;
      poolSeed: string;
      setSeed: string;
      outcome: number;
      optimisticRulingOutcome: number;
      optimisticRefundBothBonds: boolean;
      orderSeed: string;
      filler: string;
    };
    witnessSet: PdaVector;
    bet: PdaVector;
    betAuth: PdaVector;
    betVault: PdaVector;
    pool: PdaVector;
    poolAuth: PdaVector;
    poolVault: PdaVector;
    position: PdaVector;
    tally: PdaVector;
    optimisticState: PdaVector;
    optimisticAuth: PdaVector;
    optimisticVault: PdaVector;
    optimisticTally: PdaVector;
    order: PdaVector;
    orderAuth: PdaVector;
    orderVault: PdaVector;
    orderFill: PdaVector;
  };
  optimisticConfig: Record<"inline" | "set", { borshHex: string; len: number }>;
  messages: Record<string, { inputs: Record<string, string | number | boolean>; utf8: string; hex: string }>;
  instructions: Record<string, unknown>;
  accounts: Record<string, { borshHex: string; len: number }>;
  tombstone: {
    discriminator: string;
    len: number;
    marketKinds: Record<"core" | "pool" | "order", number>;
  };
  _inputs: Record<string, string>;
}

const vectors = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../solana/golden-vectors.json", import.meta.url)), "utf8"),
) as GoldenVectors;

describe("Rust ↔ TypeScript golden vector parity", () => {
  it("matches program id and all 11 discriminators", () => {
    expect(vectors.programId).toBe("Bet1111111111111111111111111111111111111111");
    expect(bytesToHex(WITNESS_SET_DISCRIMINATOR)).toBe(vectors.discriminators.WitnessSetAccount);
    expect(bytesToHex(BET_DISCRIMINATOR)).toBe(vectors.discriminators.BetAccount);
    expect(bytesToHex(POOL_DISCRIMINATOR)).toBe(vectors.discriminators.PoolAccount);
    expect(bytesToHex(POOL_POSITION_DISCRIMINATOR)).toBe(vectors.discriminators.PoolPositionAccount);
    expect(bytesToHex(VOTE_TALLY_DISCRIMINATOR)).toBe(vectors.discriminators.VoteTallyAccount);
    expect(bytesToHex(OPTIMISTIC_STATE_DISCRIMINATOR)).toBe(
      vectors.discriminators.OptimisticStateAccount,
    );
    expect(bytesToHex(OPTIMISTIC_TALLY_DISCRIMINATOR)).toBe(
      vectors.discriminators.OptimisticTallyAccount,
    );
    expect(bytesToHex(ORDER_DISCRIMINATOR)).toBe(vectors.discriminators.OrderAccount);
    expect(bytesToHex(ORDER_FILL_DISCRIMINATOR)).toBe(vectors.discriminators.OrderFillAccount);
    expect(bytesToHex(CLOSED_MARKET_DISCRIMINATOR)).toBe(
      vectors.discriminators.ClosedMarketTombstone,
    );
    expect(bytesToHex(PRICE_UPDATE_V2_DISCRIMINATOR)).toBe(vectors.discriminators.PriceUpdateV2);
  });

  it("matches all 17 PDA derivations byte-for-byte (address and bump)", () => {
    const programId = vectors.programId;
    const {
      maker,
      creator,
      bettor,
      betSeed,
      poolSeed,
      setSeed,
      outcome,
      optimisticRulingOutcome,
      optimisticRefundBothBonds,
      orderSeed,
      filler,
    } = vectors.pdas.inputs;
    const betPda = vectors.pdas.bet.address;
    const poolPda = vectors.pdas.pool.address;
    const orderPda = vectors.pdas.order.address;

    const derived = {
      witnessSet: findProgramAddressSync(
        [
          utf8ToBytes("witness_set"),
          pubkeyToBytes(creator),
          encodeU64LE(BigInt(setSeed)),
        ],
        programId,
      ),
      bet: findProgramAddressSync(
        [utf8ToBytes("bet"), pubkeyToBytes(maker), encodeU64LE(BigInt(betSeed))],
        programId,
      ),
      betAuth: findProgramAddressSync(
        [utf8ToBytes("bet_auth"), pubkeyToBytes(betPda)],
        programId,
      ),
      betVault: findProgramAddressSync(
        [utf8ToBytes("bet_vault"), pubkeyToBytes(betPda)],
        programId,
      ),
      pool: findProgramAddressSync(
        [utf8ToBytes("pool"), pubkeyToBytes(creator), encodeU64LE(BigInt(poolSeed))],
        programId,
      ),
      poolAuth: findProgramAddressSync(
        [utf8ToBytes("pool_auth"), pubkeyToBytes(poolPda)],
        programId,
      ),
      poolVault: findProgramAddressSync(
        [utf8ToBytes("pool_vault"), pubkeyToBytes(poolPda)],
        programId,
      ),
      position: findProgramAddressSync(
        [utf8ToBytes("position"), pubkeyToBytes(poolPda), pubkeyToBytes(bettor)],
        programId,
      ),
      tally: findProgramAddressSync(
        [utf8ToBytes("tally"), pubkeyToBytes(betPda), new Uint8Array([outcome])],
        programId,
      ),
      optimisticState: findProgramAddressSync(
        [utf8ToBytes("optimistic"), pubkeyToBytes(betPda)],
        programId,
      ),
      optimisticAuth: findProgramAddressSync(
        [utf8ToBytes("optimistic_auth"), pubkeyToBytes(betPda)],
        programId,
      ),
      optimisticVault: findProgramAddressSync(
        [utf8ToBytes("optimistic_vault"), pubkeyToBytes(betPda)],
        programId,
      ),
      optimisticTally: findProgramAddressSync(
        [
          utf8ToBytes("opt_tally"),
          pubkeyToBytes(betPda),
          new Uint8Array([optimisticRulingOutcome, optimisticRefundBothBonds ? 1 : 0]),
        ],
        programId,
      ),
      order: findProgramAddressSync(
        [utf8ToBytes("order"), pubkeyToBytes(maker), encodeU64LE(BigInt(orderSeed))],
        programId,
      ),
      orderAuth: findProgramAddressSync(
        [utf8ToBytes("order_auth"), pubkeyToBytes(orderPda)],
        programId,
      ),
      orderVault: findProgramAddressSync(
        [utf8ToBytes("order_vault"), pubkeyToBytes(orderPda)],
        programId,
      ),
      orderFill: findProgramAddressSync(
        [utf8ToBytes("order_fill"), pubkeyToBytes(orderPda), pubkeyToBytes(filler)],
        programId,
      ),
    };

    expect(deriveOptimisticStatePda(programId, betPda)).toBe(vectors.pdas.optimisticState.address);
    expect(deriveOptimisticAuthPda(programId, betPda)).toBe(vectors.pdas.optimisticAuth.address);
    expect(deriveOptimisticVaultPda(programId, betPda)).toBe(vectors.pdas.optimisticVault.address);
    expect(
      deriveOptimisticTallyPda(
        programId,
        betPda,
        optimisticRulingOutcome,
        optimisticRefundBothBonds,
      ),
    ).toBe(vectors.pdas.optimisticTally.address);
    expect(deriveOrderPda(programId, maker, BigInt(orderSeed))).toEqual(vectors.pdas.order);
    expect(deriveOrderAuthPda(programId, orderPda)).toEqual(vectors.pdas.orderAuth);
    expect(deriveOrderVaultPda(programId, orderPda)).toEqual(vectors.pdas.orderVault);
    expect(deriveOrderFillPda(programId, orderPda, filler)).toEqual(vectors.pdas.orderFill);

    for (const [name, value] of Object.entries(derived)) {
      const expected = vectors.pdas[name as keyof typeof derived];
      expect(value.address, `${name}.address`).toBe(expected.address);
      expect(value.bump, `${name}.bump`).toBe(expected.bump);
    }
  });

  it("matches all 9 canonical UTF-8 messages (text, hex bytes and parser round-trip)", () => {
    const programId = vectors.programId;

    const mutual = vectors.messages.mutualResolve;
    const mutualText = formatSolanaMutualResolveMessage({
      programId,
      betPda: String(mutual.inputs.bet),
      createdSlot: BigInt(String(mutual.inputs.createdSlot)),
      outcome: Number(mutual.inputs.outcome),
      deadline: BigInt(String(mutual.inputs.deadline)),
    });
    expect(mutualText).toBe(mutual.utf8);
    expect(bytesToHex(utf8ToBytes(mutualText))).toBe(mutual.hex);

    const invite = vectors.messages.poolInvite;
    const inviteText = formatSolanaPoolInviteMessage({
      programId,
      poolPda: String(invite.inputs.pool),
      createdSlot: BigInt(String(invite.inputs.createdSlot)),
      bettor: String(invite.inputs.bettor),
      deadline: BigInt(String(invite.inputs.deadline)),
    });
    expect(inviteText).toBe(invite.utf8);
    expect(bytesToHex(utf8ToBytes(inviteText))).toBe(invite.hex);

    const voteCore = vectors.messages.witnessVoteCore;
    const voteCoreText = formatSolanaWitnessVoteMessage({
      programId,
      kind: "core",
      marketPda: String(voteCore.inputs.market),
      createdSlot: BigInt(String(voteCore.inputs.createdSlot)),
      outcome: Number(voteCore.inputs.outcome),
    });
    expect(voteCoreText).toBe(voteCore.utf8);
    expect(bytesToHex(utf8ToBytes(voteCoreText))).toBe(voteCore.hex);

    const votePool = vectors.messages.witnessVotePool;
    const votePoolText = formatSolanaWitnessVoteMessage({
      programId,
      kind: "pool",
      marketPda: String(votePool.inputs.market),
      createdSlot: BigInt(String(votePool.inputs.createdSlot)),
      outcome: Number(votePool.inputs.outcome),
    });
    expect(votePoolText).toBe(votePool.utf8);
    expect(bytesToHex(utf8ToBytes(votePoolText))).toBe(votePool.hex);
    expect(parseSolanaWitnessVoteMessage(voteCoreText)).toEqual({
      programId,
      kind: "core",
      marketPda: String(voteCore.inputs.market),
      createdSlot: BigInt(String(voteCore.inputs.createdSlot)),
      outcome: Number(voteCore.inputs.outcome),
    });
    expect(parseSolanaWitnessVoteMessage(votePoolText)).toEqual({
      programId,
      kind: "pool",
      marketPda: String(votePool.inputs.market),
      createdSlot: BigInt(String(votePool.inputs.createdSlot)),
      outcome: Number(votePool.inputs.outcome),
    });

    const voteOrder = vectors.messages.witnessVoteOrder;
    const voteOrderText = formatSolanaWitnessVoteMessage({
      programId,
      kind: "order",
      marketPda: String(voteOrder.inputs.market),
      createdSlot: BigInt(String(voteOrder.inputs.createdSlot)),
      outcome: Number(voteOrder.inputs.outcome),
    });
    expect(voteOrderText).toBe(voteOrder.utf8);
    expect(bytesToHex(utf8ToBytes(voteOrderText))).toBe(voteOrder.hex);
    expect(parseSolanaWitnessVoteMessage(voteOrderText)).toEqual({
      programId,
      kind: "order",
      marketPda: String(voteOrder.inputs.market),
      createdSlot: BigInt(String(voteOrder.inputs.createdSlot)),
      outcome: Number(voteOrder.inputs.outcome),
    });

    const orderInvite = vectors.messages.orderInvite;
    const orderInviteText = formatSolanaOrderInviteMessage({
      programId: String(orderInvite.inputs.programId),
      order: String(orderInvite.inputs.order),
      createdSlot: BigInt(String(orderInvite.inputs.createdSlot)),
      filler: String(orderInvite.inputs.filler),
      deadline: BigInt(String(orderInvite.inputs.deadline)),
    });
    expect(orderInviteText).toBe(orderInvite.utf8);
    expect(bytesToHex(utf8ToBytes(orderInviteText))).toBe(orderInvite.hex);
    expect(parseSolanaOrderInviteMessage(orderInviteText)).toEqual({
      programId: String(orderInvite.inputs.programId),
      order: String(orderInvite.inputs.order),
      createdSlot: BigInt(String(orderInvite.inputs.createdSlot)),
      filler: String(orderInvite.inputs.filler),
      deadline: BigInt(String(orderInvite.inputs.deadline)),
    });

    for (const [name, expected] of [
      ["arbitrateVoteCore", vectors.messages.arbitrateVoteCore],
      ["arbitrateVotePool", vectors.messages.arbitrateVotePool],
      ["arbitrateVoteOrder", vectors.messages.arbitrateVoteOrder],
    ] as const) {
      const text = formatSolanaArbitrateVoteMessage({
        programId: String(expected.inputs.programId),
        marketKind: Number(expected.inputs.marketKind) as 1 | 2 | 3,
        marketPda: String(expected.inputs.market),
        createdSlot: BigInt(String(expected.inputs.createdSlot)),
        rulingOutcome: Number(expected.inputs.rulingOutcome),
        refundBothBonds: expected.inputs.refundBothBonds === true,
      });
      expect(text, name).toBe(expected.utf8);
      expect(bytesToHex(utf8ToBytes(text)), `${name} hex`).toBe(expected.hex);
      expect(parseSolanaArbitrateVoteMessage(text)).toEqual({
        programId: String(expected.inputs.programId),
        marketKind:
          expected.inputs.marketKind === 1
            ? "core"
            : expected.inputs.marketKind === 2
              ? "pool"
              : "order",
        marketPda: String(expected.inputs.market),
        createdSlot: BigInt(String(expected.inputs.createdSlot)),
        rulingOutcome: Number(expected.inputs.rulingOutcome),
        refundBothBonds: expected.inputs.refundBothBonds === true,
      });
    }
  });

  it("matches all 39 Borsh instruction payloads and 3 CreateBet resolvers byte-for-byte", () => {
    const {
      maker,
      creator,
      bettor,
      taker,
      mint,
      witnessA,
      witnessB,
      witnessC,
      gateSigner,
      recipient,
      destination,
      otherWitnessSet,
      termsHash,
      feedId,
    } = vectors._inputs;
    void maker;
    void creator;
    void bettor;
    void mint;
    void recipient;
    void destination;
    void otherWitnessSet;

    const inlineResolver: ResolverSpec = {
      kind: "SocialMultisigInline",
      config: {
        witnesses: [witnessA, witnessB, witnessC],
        threshold: 2,
        allowEarlyResolve: false,
        forbidStakedWitness: true,
      },
    };
    const pythResolver: ResolverSpec = {
      kind: "PythPrice",
      config: {
        feedId: `0x${feedId}`,
        targetPrice: 100_00000000n,
        expectedExpo: -8,
        maxConf: 50n,
        mode: "ExpiryGte",
        maxStaleness: 120n,
        touchChallengeWindow: 0n,
      },
    };
    const created = 1_000_000n;
    const createdSlot = 123_456n;
    const acceptDeadline = created + 1_000n;
    const bettingCloseTime = created + 1_000n;
    const expiry = created + 5_000n;
    const resolveDeadline = created + 10_000n;
    const sigDeadline = 1_800_000_000n;
    const hash = `0x${termsHash}`;

    const optimisticInlineConfig: OptimisticConfig = {
      bondAmount: 500n,
      challengeWindow: 3_600n,
      settlementBuffer: 3_600n,
      arbiters: { kind: "Inline", arbiters: [witnessA, witnessB, witnessC] },
      arbiterThreshold: 2,
      allowEarlyPropose: true,
      forbidStakedArbiter: true,
    };
    expect(bytesToHex(encodeOptimisticConfig(optimisticInlineConfig))).toBe(
      vectors.optimisticConfig.inline.borshHex,
    );
    expect(encodeOptimisticConfig(optimisticInlineConfig).length).toBe(
      vectors.optimisticConfig.inline.len,
    );

    const optimisticSetConfig: OptimisticConfig = {
      bondAmount: 500n,
      challengeWindow: 7_200n,
      settlementBuffer: 3_600n,
      arbiters: {
        kind: "Set",
        witnessSet: vectors.pdas.witnessSet.address,
        witnessCount: 3,
      },
      arbiterThreshold: 2,
      allowEarlyPropose: false,
      forbidStakedArbiter: false,
    };
    expect(bytesToHex(encodeOptimisticConfig(optimisticSetConfig))).toBe(
      vectors.optimisticConfig.set.borshHex,
    );
    expect(encodeOptimisticConfig(optimisticSetConfig).length).toBe(
      vectors.optimisticConfig.set.len,
    );

    const instructions: Record<string, OpenBetInstruction> = {
      InitWitnessSet: {
        name: "InitWitnessSet",
        setSeed: 3n,
        initialWitnesses: [witnessA, witnessB],
      },
      AppendWitnesses: { name: "AppendWitnesses", witnesses: [witnessC] },
      FreezeWitnessSet: { name: "FreezeWitnessSet" },
      CancelBet: { name: "CancelBet" },
      AcceptBet: { name: "AcceptBet" },
      RecordWitnessVotes: {
        name: "RecordWitnessVotes",
        marketKind: "Core",
        outcome: 1,
        ed25519IxIndex: 0,
      },
      ResolveBet: { name: "ResolveBet", outcomeOrFlag: 1 },
      ApproveMutualResolveBet: {
        name: "ApproveMutualResolveBet",
        outcome: 2,
        deadline: sigDeadline,
      },
      MutualResolveBet: {
        name: "MutualResolveBet",
        outcome: 2,
        deadline: sigDeadline,
        ed25519IxIndex: 0,
      },
      TriggerTimeoutVoidBet: { name: "TriggerTimeoutVoidBet" },
      ClaimBet: { name: "ClaimBet" },
      CreatePool: {
        name: "CreatePool",
        poolSeed: 7n,
        gateSigner,
        bettingCloseTime,
        expiry,
        resolveDeadline,
        numOutcomes: 3,
        maxStakePerUser: 0n,
        termsHash: hash,
        resolver: inlineResolver,
      },
      PlaceBet: {
        name: "PlaceBet",
        outcomeId: 1,
        amount: 100n,
        expectedUserTotalBefore: 0n,
        gateDeadline: sigDeadline,
        ed25519IxIndex: null,
      },
      VoidUnmatchedPool: { name: "VoidUnmatchedPool" },
      ResolvePool: { name: "ResolvePool", outcomeOrFlag: 1 },
      TriggerTimeoutVoidPool: { name: "TriggerTimeoutVoidPool" },
      ClaimPool: { name: "ClaimPool" },
      CloseClaimedPosition: { name: "CloseClaimedPosition" },
      CloseVoteTally: { name: "CloseVoteTally" },
      ProposeOptimisticOutcome: {
        name: "ProposeOptimisticOutcome",
        marketKind: "Core",
        outcome: 1,
      },
      ChallengeOptimisticOutcome: {
        name: "ChallengeOptimisticOutcome",
        marketKind: "Core",
      },
      RecordArbitrateVotes: {
        name: "RecordArbitrateVotes",
        marketKind: "Core",
        rulingOutcome: 1,
        refundBothBonds: false,
        ed25519IxIndex: 0,
      },
      ArbitrateOptimisticOutcome: {
        name: "ArbitrateOptimisticOutcome",
        marketKind: "Core",
        rulingOutcome: 1,
        refundBothBonds: false,
      },
      ClaimOptimisticBond: { name: "ClaimOptimisticBond", marketKind: "Core" },
      CloseOptimisticState: { name: "CloseOptimisticState", marketKind: "Core" },
      CloseOptimisticTally: {
        name: "CloseOptimisticTally",
        marketKind: "Core",
        rulingOutcome: 1,
        refundBothBonds: false,
      },
      CloseBet: { name: "CloseBet" },
      ClosePool: { name: "ClosePool" },
      CreateOrder: {
        name: "CreateOrder",
        orderSeed: 9n,
        gateSigner,
        totalMakerStake: 300n,
        totalTakerStake: 700n,
        minFillAmount: 50n,
        maxFillPerUser: 250n,
        fillCloseTime: acceptDeadline,
        expiry,
        resolveDeadline,
        termsHash: hash,
        resolver: inlineResolver,
      },
      FillOrder: {
        name: "FillOrder",
        amount: 100n,
        expectedUserFillBefore: 0n,
        gateDeadline: sigDeadline,
        ed25519IxIndex: null,
      },
      CancelOrder: { name: "CancelOrder" },
      VoidUnmatchedOrder: { name: "VoidUnmatchedOrder" },
      WithdrawUnmatchedOrder: { name: "WithdrawUnmatchedOrder" },
      ResolveOrder: { name: "ResolveOrder", outcomeOrFlag: 1 },
      TriggerTimeoutVoidOrder: { name: "TriggerTimeoutVoidOrder" },
      ClaimOrder: { name: "ClaimOrder" },
      CloseOrder: { name: "CloseOrder" },
      CloseOrderFill: { name: "CloseOrderFill" },
    };

    const createBetInline: OpenBetInstruction = {
      name: "CreateBet",
      betSeed: 1n,
      designatedTaker: taker,
      makerStake: 300n,
      takerStake: 700n,
      acceptDeadline,
      expiry,
      resolveDeadline,
      termsHash: hash,
      resolver: inlineResolver,
    };
    const createBetPyth: OpenBetInstruction = {
      name: "CreateBet",
      betSeed: 1n,
      designatedTaker: "11111111111111111111111111111111",
      makerStake: 300n,
      takerStake: 700n,
      acceptDeadline,
      expiry,
      resolveDeadline,
      termsHash: hash,
      resolver: pythResolver,
    };
    const createBetOptimistic: OpenBetInstruction = {
      name: "CreateBet",
      betSeed: 1n,
      designatedTaker: taker,
      makerStake: 300n,
      takerStake: 700n,
      acceptDeadline,
      expiry: created + 2_000n,
      resolveDeadline,
      termsHash: hash,
      resolver: { kind: "OptimisticBond", config: optimisticInlineConfig },
    };

    for (const [name, instruction] of Object.entries(instructions)) {
      const expected = vectors.instructions[name] as { tag: number; borshHex: string };
      const encoded = encodeOpenBetInstruction(instruction);
      expect(encoded[0], `${name} tag`).toBe(expected.tag);
      expect(bytesToHex(encoded), `${name} borshHex`).toBe(expected.borshHex);
    }

    const createBet = vectors.instructions.CreateBet as Record<
      string,
      { tag: number; borshHex: string }
    >;
    for (const [variant, instruction] of [
      ["SocialMultisigInline", createBetInline],
      ["PythPrice", createBetPyth],
      ["OptimisticBond", createBetOptimistic],
    ] as const) {
      const expected = createBet[variant];
      const encoded = encodeOpenBetInstruction(instruction);
      expect(encoded[0], `CreateBet ${variant} tag`).toBe(expected.tag);
      expect(bytesToHex(encoded), `CreateBet ${variant} borshHex`).toBe(expected.borshHex);
    }

    // Every golden instruction key must be covered by the parity loop above.
    const covered = new Set([...Object.keys(instructions), "CreateBet"]);
    expect(covered).toEqual(new Set(Object.keys(vectors.instructions)));
  });

  it("decodes and re-encodes all 9 Borsh account layouts byte-for-byte", () => {
    const { maker, creator, bettor, taker, mint, witnessA, witnessB, witnessC, gateSigner, termsHash, feedId } =
      vectors._inputs;
    const hash = `0x${termsHash}`;
    const inlineResolver: ResolverSpec = {
      kind: "SocialMultisigInline",
      config: {
        witnesses: [witnessA, witnessB, witnessC],
        threshold: 2,
        allowEarlyResolve: false,
        forbidStakedWitness: true,
      },
    };

    // BetAccount
    const betHex = vectors.accounts.BetAccount.borshHex;
    const betBytes = hexToBytes(betHex);
    expect(betBytes.length).toBe(vectors.accounts.BetAccount.len);
    const bet = decodeBetAccount(betBytes);
    expect(bet).toMatchObject({
      bump: vectors.pdas.bet.bump,
      authBump: vectors.pdas.betAuth.bump,
      vaultBump: vectors.pdas.betVault.bump,
      status: "Locked",
      finalOutcome: "TakerWins",
      makerClaimed: false,
      takerClaimed: false,
      betSeed: 1n,
      createdSlot: 123_456n,
      createdAt: 1_000_000n,
      maker,
      taker,
      mint,
      vault: vectors.pdas.betVault.address,
      makerStake: 300n,
      takerStake: 700n,
      acceptDeadline: 1_001_000n,
      lockedAt: 1_000_010n,
      expiry: 1_005_000n,
      resolveDeadline: 1_010_000n,
      termsHash: hash,
      makerMutualOutcome: 255,
      makerMutualDeadline: 0n,
      takerMutualOutcome: 255,
      takerMutualDeadline: 0n,
    });
    expect(bet.resolver).toEqual({
      kind: "SocialMultisigInline",
      config: {
        witnesses: [witnessA, witnessB, witnessC],
        threshold: 2,
        allowEarlyResolve: false,
        forbidStakedWitness: true,
      },
    });
    expect(bytesToHex(encodeBetAccount(bet))).toBe(betHex);

    // PoolAccount
    const poolHex = vectors.accounts.PoolAccount.borshHex;
    const poolBytes = hexToBytes(poolHex);
    expect(poolBytes.length).toBe(vectors.accounts.PoolAccount.len);
    const pool = decodePoolAccount(poolBytes);
    expect(pool).toMatchObject({
      bump: vectors.pdas.pool.bump,
      authBump: vectors.pdas.poolAuth.bump,
      vaultBump: vectors.pdas.poolVault.bump,
      status: "Open",
      numOutcomes: 3,
      activeOutcomesCount: 2,
      finalOutcome: 0,
      poolSeed: 7n,
      createdSlot: 123_456n,
      createdAt: 1_000_000n,
      creator,
      mint,
      vault: vectors.pdas.poolVault.address,
      gateSigner,
      bettingCloseTime: 1_001_000n,
      expiry: 1_005_000n,
      resolveDeadline: 1_010_000n,
      maxStakePerUser: 1_000n,
      totalPool: 1_000n,
      termsHash: hash,
    });
    expect(pool.outcomePools).toHaveLength(32);
    expect(pool.outcomePools[0]).toBe(300n);
    expect(pool.outcomePools[1]).toBe(700n);
    expect(pool.outcomePools.slice(2).every((value) => value === 0n)).toBe(true);
    expect(pool.resolver).toEqual({
      kind: "PythPrice",
      config: {
        feedId: `0x${feedId}`,
        targetPrice: 100_00000000n,
        expectedExpo: -8,
        maxConf: 50n,
        mode: "ExpiryGte",
        maxStaleness: 120n,
        touchChallengeWindow: 0n,
      },
    });
    expect(pool.claimedEligibleStake).toBe(0n);
    expect(POOL_ACCOUNT_V1_1_LEN).toBe(1015);
    expect(POOL_ACCOUNT_LEN).toBe(1023);
    const encodedPool = encodePoolAccount(pool);
    expect(encodedPool.length).toBe(POOL_ACCOUNT_LEN);
    expect(bytesToHex(encodedPool.subarray(0, poolBytes.length))).toBe(poolHex);
    expect(
      encodedPool.subarray(poolBytes.length, POOL_ACCOUNT_CLAIM_TAIL_OFFSET).every((b) => b === 0),
    ).toBe(true);
    expect(bytesToHex(encodedPool.subarray(POOL_ACCOUNT_CLAIM_TAIL_OFFSET))).toBe("00".repeat(8));
    const claimedPool = { ...pool, claimedEligibleStake: 0x0102030405060708n };
    const encodedClaimedPool = encodePoolAccount(claimedPool);
    expect(bytesToHex(encodedClaimedPool.subarray(POOL_ACCOUNT_CLAIM_TAIL_OFFSET))).toBe(
      "0807060504030201",
    );
    expect(decodePoolAccount(encodedClaimedPool).claimedEligibleStake).toBe(0x0102030405060708n);

    // PoolPositionAccount
    const positionHex = vectors.accounts.PoolPositionAccount.borshHex;
    const positionBytes = hexToBytes(positionHex);
    expect(positionBytes.length).toBe(vectors.accounts.PoolPositionAccount.len);
    const position = decodePoolPositionAccount(positionBytes);
    expect(position).toMatchObject({
      bump: vectors.pdas.position.bump,
      claimed: false,
      pool: vectors.pdas.pool.address,
      bettor,
      totalStake: 500n,
    });
    expect(position.outcomeStakes).toHaveLength(32);
    expect(position.outcomeStakes[0]).toBe(300n);
    expect(position.outcomeStakes[1]).toBe(200n);
    expect(position.outcomeStakes.slice(2).every((value) => value === 0n)).toBe(true);
    expect(bytesToHex(encodePoolPositionAccount(position))).toBe(positionHex);

    // VoteTallyAccount
    const tallyHex = vectors.accounts.VoteTallyAccount.borshHex;
    const tallyBytes = hexToBytes(tallyHex);
    expect(tallyBytes.length).toBe(vectors.accounts.VoteTallyAccount.len);
    const tally = decodeVoteTallyAccount(tallyBytes);
    expect(tally).toEqual({
      bump: vectors.pdas.tally.bump,
      marketKind: "Core",
      outcome: 1,
      payer: creator,
      market: vectors.pdas.bet.address,
      seenMask: 0b101,
    });
    expect(bytesToHex(encodeVoteTallyAccount(tally))).toBe(tallyHex);

    // WitnessSetAccount
    const witnessSetHex = vectors.accounts.WitnessSetAccount.borshHex;
    const witnessSetBytes = hexToBytes(witnessSetHex);
    expect(witnessSetBytes.length).toBe(vectors.accounts.WitnessSetAccount.len);
    const witnessSet = decodeWitnessSetAccount(witnessSetBytes);
    expect(witnessSet).toEqual({
      bump: vectors.pdas.witnessSet.bump,
      frozen: true,
      setSeed: 3n,
      creator,
      witnesses: [witnessA, witnessB, witnessC],
    });
    expect(bytesToHex(encodeWitnessSetAccount(witnessSet))).toBe(witnessSetHex);

    // OptimisticStateAccount
    const optimisticStateHex = vectors.accounts.OptimisticStateAccount.borshHex;
    const optimisticStateBytes = hexToBytes(optimisticStateHex);
    expect(optimisticStateBytes.length).toBe(vectors.accounts.OptimisticStateAccount.len);
    expect(optimisticStateBytes.length).toBe(139);
    const optimisticState = decodeOptimisticStateAccount(optimisticStateBytes);
    expect(optimisticState).toEqual({
      bump: vectors.pdas.optimisticState.bump,
      authBump: vectors.pdas.optimisticAuth.bump,
      vaultBump: vectors.pdas.optimisticVault.bump,
      marketKind: "Core",
      status: "Challenged",
      proposedOutcome: 1,
      finalOutcome: 2,
      refundBothBonds: false,
      proposerClaimed: false,
      challengerClaimed: false,
      reserved: 0,
      market: vectors.pdas.bet.address,
      proposer: maker,
      challenger: taker,
      bondAmount: 500n,
      proposedAt: 1_000_100n,
      challengeDeadline: 1_003_700n,
    });
    expect(bytesToHex(encodeOptimisticStateAccount(optimisticState))).toBe(optimisticStateHex);

    // OptimisticTallyAccount
    const optimisticTallyHex = vectors.accounts.OptimisticTallyAccount.borshHex;
    const optimisticTallyBytes = hexToBytes(optimisticTallyHex);
    expect(optimisticTallyBytes.length).toBe(vectors.accounts.OptimisticTallyAccount.len);
    expect(optimisticTallyBytes.length).toBe(80);
    const optimisticTally = decodeOptimisticTallyAccount(optimisticTallyBytes);
    expect(optimisticTally).toEqual({
      bump: vectors.pdas.optimisticTally.bump,
      marketKind: "Core",
      rulingOutcome: 1,
      refundBothBonds: false,
      payer: creator,
      market: vectors.pdas.bet.address,
      seenMask: 0b101,
    });
    expect(bytesToHex(encodeOptimisticTallyAccount(optimisticTally))).toBe(optimisticTallyHex);

    // OrderAccount
    const orderHex = vectors.accounts.OrderAccount.borshHex;
    const orderBytes = hexToBytes(orderHex);
    expect(orderBytes.length).toBe(vectors.accounts.OrderAccount.len);
    expect(orderBytes.length).toBe(387);
    const order = decodeOrderAccount(orderBytes);
    expect(order).toMatchObject({
      bump: vectors.pdas.order.bump,
      authBump: vectors.pdas.orderAuth.bump,
      vaultBump: vectors.pdas.orderVault.bump,
      status: "Open",
      finalOutcome: "Void",
      makerClaimed: false,
      unmatchedWithdrawn: false,
      fillerCount: 2,
      orderSeed: 9n,
      createdSlot: 123_456n,
      createdAt: 1_000_000n,
      maker,
      mint,
      vault: vectors.pdas.orderVault.address,
      gateSigner,
      totalMakerStake: 300n,
      totalTakerStake: 700n,
      filledTakerStake: 400n,
      matchedMakerStake: 171n,
      claimedFillerStake: 100n,
      minFillAmount: 50n,
      maxFillPerUser: 250n,
      fillCloseTime: 1_001_000n,
      expiry: 1_005_000n,
      resolveDeadline: 1_010_000n,
      termsHash: hash,
    });
    expect(order.resolver).toEqual(inlineResolver);
    const encodedOrder = encodeOrderAccount(order);
    expect(encodedOrder.length).toBe(ORDER_ACCOUNT_LEN);
    expect(bytesToHex(encodedOrder.subarray(0, orderBytes.length))).toBe(orderHex);
    expect(decodeOrderAccount(encodedOrder)).toEqual(order);

    // OrderFillAccount
    const fillHex = vectors.accounts.OrderFillAccount.borshHex;
    const fillBytes = hexToBytes(fillHex);
    expect(fillBytes.length).toBe(vectors.accounts.OrderFillAccount.len);
    expect(fillBytes.length).toBe(ORDER_FILL_ACCOUNT_LEN);
    expect(fillBytes.length).toBe(90);
    const fill = decodeOrderFillAccount(fillBytes);
    expect(fill).toEqual({
      bump: vectors.pdas.orderFill.bump,
      claimed: false,
      order: vectors.pdas.order.address,
      filler: vectors.pdas.inputs.filler,
      takerStake: 100n,
      matchedMakerStake: 42n,
    });
    expect(bytesToHex(encodeOrderFillAccount(fill))).toBe(fillHex);

    // Golden-order payout helpers
    expect(computeSolanaOrderMakerPayout(order)).toBe(300n);
    expect(computeSolanaOrderFillerPayout(order, fill)).toBe(100n);
  });

  it("matches the tombstone vector and decodes all three closed-market kinds", () => {
    expect(bytesToHex(CLOSED_MARKET_DISCRIMINATOR)).toBe(vectors.tombstone.discriminator);
    expect(CLOSED_MARKET_TOMBSTONE_LEN).toBe(vectors.tombstone.len);
    expect(CLOSED_MARKET_TOMBSTONE_LEN).toBe(9);
    expect(vectors.tombstone.marketKinds).toEqual({ core: 1, pool: 2, order: 3 });
    for (const [kindName, marketKind] of Object.entries(vectors.tombstone.marketKinds) as Array<
      ["core" | "pool" | "order", number]
    >) {
      const tombstone = new Uint8Array(CLOSED_MARKET_TOMBSTONE_LEN);
      tombstone.set(CLOSED_MARKET_DISCRIMINATOR, 0);
      tombstone[8] = marketKind;
      expect(decodeClosedMarketTombstone(tombstone)).toEqual({ marketKind, kindName });
      expect(isTombstonedMarketData(tombstone)).toBe(true);
      expect(isTombstonedMarketData(tombstone, marketKind)).toBe(true);
      expect(isTombstonedMarketData(tombstone, marketKind === 1 ? 2 : 1)).toBe(false);
    }
    expect(decodeClosedMarketTombstone(new Uint8Array(CLOSED_MARKET_TOMBSTONE_LEN))).toBeNull();
    expect(isTombstonedMarketData(CLOSED_MARKET_DISCRIMINATOR)).toBe(false);
  });
});
