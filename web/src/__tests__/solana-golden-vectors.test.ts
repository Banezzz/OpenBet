import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  BET_DISCRIMINATOR,
  OPTIMISTIC_STATE_DISCRIMINATOR,
  OPTIMISTIC_TALLY_DISCRIMINATOR,
  POOL_DISCRIMINATOR,
  POOL_POSITION_DISCRIMINATOR,
  PRICE_UPDATE_V2_DISCRIMINATOR,
  VOTE_TALLY_DISCRIMINATOR,
  WITNESS_SET_DISCRIMINATOR,
  bytesToHex,
  decodeBetAccount,
  decodeOptimisticStateAccount,
  decodeOptimisticTallyAccount,
  decodePoolAccount,
  decodePoolPositionAccount,
  decodeVoteTallyAccount,
  decodeWitnessSetAccount,
  deriveOptimisticAuthPda,
  deriveOptimisticStatePda,
  deriveOptimisticTallyPda,
  deriveOptimisticVaultPda,
  encodeBetAccount,
  encodeOpenBetInstruction,
  encodeOptimisticConfig,
  encodeOptimisticStateAccount,
  encodeOptimisticTallyAccount,
  encodePoolAccount,
  encodePoolPositionAccount,
  encodeU64LE,
  encodeVoteTallyAccount,
  encodeWitnessSetAccount,
  findProgramAddressSync,
  formatSolanaArbitrateVoteMessage,
  formatSolanaMutualResolveMessage,
  formatSolanaPoolInviteMessage,
  formatSolanaWitnessVoteMessage,
  hexToBytes,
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
  };
  optimisticConfig: Record<"inline" | "set", { borshHex: string; len: number }>;
  messages: Record<
    | "mutualResolve"
    | "poolInvite"
    | "witnessVoteCore"
    | "witnessVotePool"
    | "arbitrateVoteCore"
    | "arbitrateVotePool",
    {
      inputs: Record<string, string | number | boolean>;
      utf8: string;
      hex: string;
    }
  >;
  instructions: Record<string, unknown>;
  accounts: Record<string, { borshHex: string; len: number }>;
  _inputs: Record<string, string>;
}

const vectors = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../solana/golden-vectors.json", import.meta.url)), "utf8"),
) as GoldenVectors;

describe("Rust ↔ TypeScript golden vector parity", () => {
  it("matches program id and all 8 discriminators", () => {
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
    expect(bytesToHex(PRICE_UPDATE_V2_DISCRIMINATOR)).toBe(vectors.discriminators.PriceUpdateV2);
  });

  it("matches all 13 PDA derivations byte-for-byte (address and bump)", () => {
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
    } = vectors.pdas.inputs;
    const betPda = vectors.pdas.bet.address;
    const poolPda = vectors.pdas.pool.address;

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

    for (const [name, value] of Object.entries(derived)) {
      const expected = vectors.pdas[name as keyof typeof derived];
      expect(value.address, `${name}.address`).toBe(expected.address);
      expect(value.bump, `${name}.bump`).toBe(expected.bump);
    }
  });

  it("matches all 6 canonical UTF-8 messages (text and hex bytes)", () => {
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

    for (const [name, expected] of [
      ["arbitrateVoteCore", vectors.messages.arbitrateVoteCore],
      ["arbitrateVotePool", vectors.messages.arbitrateVotePool],
    ] as const) {
      const text = formatSolanaArbitrateVoteMessage({
        programId: String(expected.inputs.programId),
        marketKind: Number(expected.inputs.marketKind) as 1 | 2,
        marketPda: String(expected.inputs.market),
        createdSlot: BigInt(String(expected.inputs.createdSlot)),
        rulingOutcome: Number(expected.inputs.rulingOutcome),
        refundBothBonds: expected.inputs.refundBothBonds === true,
      });
      expect(text, name).toBe(expected.utf8);
      expect(bytesToHex(utf8ToBytes(text)), `${name} hex`).toBe(expected.hex);
    }
  });

  it("matches all 27 Borsh instruction payloads and 3 CreateBet resolvers byte-for-byte", () => {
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
  });

  it("decodes and re-encodes all 7 Borsh account layouts byte-for-byte", () => {
    const { maker, creator, bettor, taker, mint, witnessA, witnessB, witnessC, gateSigner, termsHash, feedId } =
      vectors._inputs;
    const hash = `0x${termsHash}`;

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
    expect(bytesToHex(encodePoolAccount(pool))).toBe(poolHex);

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
  });
});
