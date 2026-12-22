import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";
import { describe, expect, it } from "vitest";

import { formatTemplate } from "../i18n";
import { en as enDictionary } from "../i18n/en";
import { formatPythPrice } from "../lib/links";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  BET_DISCRIMINATOR,
  BPF_UPGRADEABLE_LOADER_ID,
  buildAcceptBetInstruction,
  buildAppendWitnessesInstruction,
  buildApproveMutualResolveBetInstruction,
  buildCancelBetInstruction,
  buildClaimBetInstruction,
  buildClaimPoolInstruction,
  buildCloseClaimedPositionInstruction,
  buildCloseVoteTallyInstruction,
  buildCreateBetInstruction,
  buildCreatePoolInstruction,
  buildEd25519VerifyInstruction,
  buildFreezeWitnessSetInstruction,
  buildInitWitnessSetInstruction,
  buildMutualResolveBetInstruction,
  buildPlaceBetInstruction,
  buildRecordWitnessVotesInstruction,
  buildResolveBetInstruction,
  buildResolvePoolInstruction,
  buildTriggerTimeoutVoidBetInstruction,
  buildTriggerTimeoutVoidPoolInstruction,
  buildVoidUnmatchedPoolInstruction,
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  bytesToPubkey,
  chunkWitnessVotes,
  compileLegacyTransactionMessage,
  createProgramAddressSync,
  decodeBase58,
  decodeBetAccount,
  decodePoolAccount,
  decodePoolPositionAccount,
  decodePriceUpdateV2,
  decodeSolanaOpenBetError,
  decodeVoteTallyAccount,
  decodeWitnessSetAccount,
  deriveAssociatedTokenAddress,
  deriveBetAuthPda,
  deriveBetPda,
  deriveBetVaultPda,
  derivePoolAuthPda,
  derivePoolPda,
  derivePoolVaultPda,
  derivePositionPda,
  deriveProgramDataAddress,
  deriveTallyPda,
  deriveWitnessSetPda,
  ED25519_PROGRAM_ID,
  encodeBase58,
  encodeBetAccount,
  encodeI32LE,
  encodeI64LE,
  encodeOpenBetInstruction,
  encodePoolAccount,
  encodePoolPositionAccount,
  encodeShortVec,
  encodeU64LE,
  encodeVoteTallyAccount,
  encodeWitnessSetAccount,
  extractSolanaOpenBetErrorCode,
  findProgramAddressSync,
  formatSolanaMutualResolveMessage,
  formatSolanaPoolInviteMessage,
  formatSolanaWitnessVoteMessage,
  getOpenBetSolanaErrorName,
  hexToBytes,
  isValidExpiryCrossingAnchor,
  isTouchConditionMet,
  MAX_WITNESSES_PER_BATCH_TX,
  OPENBET_INSTRUCTION_CODES,
  OPENBET_SOLANA_ERROR_NAMES,
  PACKET_DATA_SIZE,
  parseSolanaMutualResolveMessage,
  parseSolanaMutualSignatureTicket,
  parseSolanaPoolInviteMessage,
  parseSolanaPoolInviteTicket,
  parseSolanaPubkey,
  parseSolanaWitnessVoteMessage,
  parseSolanaWitnessVoteTicket,
  PRICE_UPDATE_V2_DISCRIMINATOR,
  pubkeyToBytes,
  PYTH_RECEIVER_PROGRAM_ID,
  resolveExpiryOutcome,
  SPL_TOKEN_PROGRAM_ID,
  serializeLegacyTransactionPacket,
  serializeSolanaMutualSignatureTicket,
  serializeSolanaPoolInviteTicket,
  serializeSolanaWitnessVoteTicket,
  signSolanaOffchainMessage,
  SolanaBlockhashExpiredError,
  SolanaCodecError,
  SolanaPacketTooLargeError,
  SolanaRpcClient,
  SolanaRpcError,
  SolanaTransactionError,
  solanaAccount,
  SYS_PROGRAM_ID,
  SYSVAR_CLOCK_ID,
  SYSVAR_INSTRUCTIONS_ID,
  SYSVAR_RENT_ID,
  verifySolanaOffchainSignature,
  verifySolanaWitnessVoteTicket,
  witnessVoteTicketMessage,
  type OpenBetInstruction,
  type ResolverSpec,
  type SolanaWitnessVoteTicket,
} from "../solana/index";
import {
  classifyPythFeed,
  getSolanaRpcUrl,
  KNOWN_PYTH_PRICE_FEEDS,
  PYTH_SOLANA_RECEIVER_PROGRAM_ID,
  resolveSolanaDeployment,
  verifySolanaProgram,
} from "../config/solana";
import {
  createLegacyWalletTransactionAdapter,
  detectSolanaWallets,
  signAndSendSolanaTransaction,
  signLegacyTransactionPacket,
  signSolanaMessage,
  SolanaWalletError,
  type LegacyWalletTransactionAdapter,
} from "../solana/wallet";

const PROGRAM_ID = "Bet1111111111111111111111111111111111111111";
const MAKER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const TAKER = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WITNESS_2 = "GRdYT7N5ASgeXRXv46huhD7ssjuTxBMQnfRxbYGrrEmC";
const WITNESS_3 = "5xznRdPFR2UJgfbTB99XSqUT1bC2XKddwNZGWRh7ijnE";
const ETH_USD_FEED = "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";
const BTC_USD_FEED = "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
const SOL_USD_FEED = "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const BLOCKHASH = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn";
const TERMS_HASH = `0x${"ab".repeat(32)}`;

function secretKey(seed: number): Uint8Array {
  return new Uint8Array(32).fill(seed);
}

function keypair(seed: number): { secretKey: Uint8Array; pubkey: string } {
  const secret = secretKey(seed);
  return { secretKey: secret, pubkey: bytesToPubkey(ed25519.getPublicKey(secret)) };
}

describe("byte, hex & base64 primitives", () => {
  it("round-trips hex and base64 across lengths and padding tails", () => {
    for (let length = 0; length <= 70; length += 1) {
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i += 1) bytes[i] = (i * 37 + length * 11) & 0xff;
      const hex = bytesToHex(bytes);
      expect(hexToBytes(hex)).toEqual(bytes);
      expect(hexToBytes(hex.toUpperCase())).toEqual(bytes);
      expect(hexToBytes(`0x${hex}`)).toEqual(bytes);
      const base64 = bytesToBase64(bytes);
      expect(base64ToBytes(base64)).toEqual(bytes);
      expect(base64ToBytes(base64.replace(/=+$/, ""))).toEqual(bytes);
    }
    expect(bytesToBase64(new Uint8Array([0xfb, 0xff, 0xfe]))).toBe("+//+");
    expect(base64ToBytes("AA==")).toEqual(new Uint8Array([0]));
    expect(() => hexToBytes("abc")).toThrow(/even length/);
    expect(() => hexToBytes("zz")).toThrow(/Invalid hex/);
    expect(() => base64ToBytes("a")).toThrow(/base64/i);
    expect(() => base64ToBytes("!!!!")).toThrow(/Invalid base64/);
  });
});

describe("solana base58 codec", () => {
  it("round-trips arbitrary byte strings including leading zeros", () => {
    const cases: Uint8Array[] = [
      new Uint8Array([]),
      new Uint8Array([0]),
      new Uint8Array([0, 0, 0, 1]),
      new Uint8Array([0, 0, 255, 254, 1, 7]),
      pubkeyToBytes(MAKER),
      new Uint8Array(64).fill(0xab),
      new Uint8Array(32).fill(0xff),
    ];
    for (const bytes of cases) {
      const encoded = encodeBase58(bytes);
      expect(bytesToHex(decodeBase58(encoded)), bytesToHex(bytes)).toBe(bytesToHex(bytes));
    }
    expect(encodeBase58(new Uint8Array([0]))).toBe("1");
    expect(encodeBase58(new Uint8Array([0, 0]))).toBe("11");
    expect(encodeBase58(new Uint8Array([0]))).toBe("1");
  });

  it("matches known Solana program and sysvar encodings", () => {
    expect(encodeBase58(new Uint8Array(32))).toBe(SYS_PROGRAM_ID);
    expect(SYS_PROGRAM_ID).toBe("11111111111111111111111111111111");
    expect(SPL_TOKEN_PROGRAM_ID).toBe("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    expect(ASSOCIATED_TOKEN_PROGRAM_ID).toBe("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
    expect(SYSVAR_RENT_ID).toBe("SysvarRent111111111111111111111111111111111");
    expect(SYSVAR_CLOCK_ID).toBe("SysvarC1ock11111111111111111111111111111111");
    expect(SYSVAR_INSTRUCTIONS_ID).toBe("Sysvar1nstructions1111111111111111111111111");
    expect(ED25519_PROGRAM_ID).toBe("Ed25519SigVerify111111111111111111111111111");
    expect(BPF_UPGRADEABLE_LOADER_ID).toBe("BPFLoaderUpgradeab1e11111111111111111111111");
    expect(PYTH_SOLANA_RECEIVER_PROGRAM_ID).toBe(PYTH_RECEIVER_PROGRAM_ID);
    expect(PYTH_RECEIVER_PROGRAM_ID).toBe("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
    for (const value of [
      SYS_PROGRAM_ID,
      SPL_TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
      SYSVAR_RENT_ID,
      SYSVAR_CLOCK_ID,
      SYSVAR_INSTRUCTIONS_ID,
      ED25519_PROGRAM_ID,
      BPF_UPGRADEABLE_LOADER_ID,
      PYTH_RECEIVER_PROGRAM_ID,
    ]) {
      expect(pubkeyToBytes(value).length).toBe(32);
    }
  });

  it("rejects malformed public keys and the default System Program id", () => {
    expect(parseSolanaPubkey(MAKER)).toBe(MAKER);
    expect(parseSolanaPubkey("0OIl")).toBeNull();
    expect(parseSolanaPubkey("")).toBeNull();
    expect(parseSolanaPubkey(encodeBase58(new Uint8Array(31)))).toBeNull();
    expect(parseSolanaPubkey(encodeBase58(new Uint8Array(33)))).toBeNull();
    expect(parseSolanaPubkey(SYS_PROGRAM_ID)).toBeNull();
    expect(parseSolanaPubkey(SYS_PROGRAM_ID, { allowDefault: true })).toBe(SYS_PROGRAM_ID);
    expect(parseSolanaPubkey(` ${MAKER} `)).toBe(MAKER);
  });
});

describe("solana PDA derivation", () => {
  it("matches the official solana-pubkey create_program_address vectors", () => {
    const programId = BPF_UPGRADEABLE_LOADER_ID;
    const seedPubey = "SeedPubey1111111111111111111111111111111111";
    const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

    expect(createProgramAddressSync([utf8(""), new Uint8Array([1])], programId)).toBe(
      "BwqrghZA2htAcqq8dzP1WDAhTXYTYWj7CHxF5j7TDBAe",
    );
    expect(createProgramAddressSync([utf8("☉"), new Uint8Array([0])], programId)).toBe(
      "13yWmRpaTR4r5nAktwLqMpRNr28tnVUZw26rTvPSSB19",
    );
    expect(createProgramAddressSync([utf8("Talking"), utf8("Squirrels")], programId)).toBe(
      "2fnQrngrQT4SeLcdToJAD96phoEjNL2man2kfRLCASVk",
    );
    expect(
      createProgramAddressSync([pubkeyToBytes(seedPubey), new Uint8Array([1])], programId),
    ).toBe("976ymqVnfE32QFe6NfGDctSvVa36LWnvYxhU6G2232YL");
  });

  it("returns null when the derived hash lands on the Ed25519 curve", () => {
    expect(createProgramAddressSync([new TextEncoder().encode("x")], PROGRAM_ID)).toBeNull();
    expect(createProgramAddressSync([new Uint8Array([0])], PROGRAM_ID)).toBeNull();
  });

  it("skips on-curve bumps and matches offline reference derivations", () => {
    const bet = findProgramAddressSync(
      [
        new TextEncoder().encode("bet"),
        pubkeyToBytes(MAKER),
        encodeU64LE(7n),
      ],
      PROGRAM_ID,
    );
    expect(bet).toEqual({ address: "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw", bump: 251 });
    // Bumps 255..252 all land on the curve; the runtime rejects them.
    for (const bump of [255, 254, 253, 252]) {
      expect(
        createProgramAddressSync(
          [new TextEncoder().encode("bet"), pubkeyToBytes(MAKER), encodeU64LE(7n), new Uint8Array([bump])],
          PROGRAM_ID,
        ),
        `bump ${bump}`,
      ).toBeNull();
    }
    expect(
      createProgramAddressSync(
        [new TextEncoder().encode("bet"), pubkeyToBytes(MAKER), encodeU64LE(7n), new Uint8Array([251])],
        PROGRAM_ID,
      ),
    ).toBe(bet.address);

    expect(deriveWitnessSetPda(PROGRAM_ID, MAKER, 7n)).toBe(
      "3QNjnB4VEzGqTWJZrfyzKvDuMsG4A2PWicpJcoKCaDTC",
    );
    expect(deriveBetPda(PROGRAM_ID, MAKER, 7)).toBe(bet.address);
    expect(deriveBetAuthPda(PROGRAM_ID, bet.address)).toBe(
      "AkX2UtW1HxUn5r6oUGxm5My8gSnmdkXpfuCBNDSGPmzZ",
    );
    expect(deriveBetVaultPda(PROGRAM_ID, bet.address)).toBe(
      "FCFxJgvQWykaXFSWS7bp4NZLQUcanrqe3oLMTGo79aNJ",
    );

    const pool = derivePoolPda(PROGRAM_ID, MAKER, 42n);
    expect(pool).toBe("H6ZhbAvc22DjNM981nLyHke2dQdnsLkAG3HBFAt6Cb9g");
    expect(derivePoolAuthPda(PROGRAM_ID, pool)).toBe(
      "8ej5vCysCNRBDhmnpcQGqt8ZSjCVQrd1PyNK1GDqWSA9",
    );
    expect(derivePoolVaultPda(PROGRAM_ID, pool)).toBe(
      "6tHFqTuxmjFvXXqwcasfxizVb4wVZzsh6wZnegaLHhah",
    );
    expect(derivePositionPda(PROGRAM_ID, pool, TAKER)).toBe(
      "FuA6csk6VXpHxYoLsAzUAcV6A4XvdegepoMWsgp4reU7",
    );
    expect(deriveTallyPda(PROGRAM_ID, bet.address, 1)).toBe(
      "DtnEHHfU9WUufHWUDFtbCAq4YbC9LaeEe3Uy5BdjDn6B",
    );
    expect(deriveTallyPda(PROGRAM_ID, bet.address, 0)).toBe(
      "GFTZncf4JnZoSHjady7qbGXdNjP2AeysRPBTg9A2zpL",
    );
    expect(deriveTallyPda(PROGRAM_ID, pool, 3)).toBe(
      "GSDEUkRKQAD1KTB2Gk1aTdHyt6kJZJJ7EYWEU6337Uc1",
    );
  });

  it("derives Classic SPL Associated Token Accounts and ProgramData addresses", () => {
    expect(deriveAssociatedTokenAddress(MAKER, MINT)).toBe(
      "FGETo8T8wMcN2wCjav8VK6eh3dLk63evNDPxzLSJra8B",
    );
    expect(deriveAssociatedTokenAddress(MAKER, "So11111111111111111111111111111111111111112")).toBe(
      "8LjUgMjzZuHj8VdyxzkmLLQVmW4C3gd56md1nLd76TNW",
    );
    expect(deriveAssociatedTokenAddress(TAKER, MINT)).toBe(
      "F8biqkCRK2tHR6EncrcXDGgVTkGRrtojqyW39w41Qspn",
    );
    expect(deriveProgramDataAddress(PYTH_RECEIVER_PROGRAM_ID)).toBe(
      "96QrNCjmh32H9quY9DX4NEH81nECVsbkATBDZeoVbvLV",
    );
    expect(deriveProgramDataAddress(SPL_TOKEN_PROGRAM_ID)).toBe(
      "3gvYRKWyXRR9xKWe1ZjPhLY5ZJRN7KDB4rFZFGoJfFk2",
    );
    expect(deriveProgramDataAddress(PROGRAM_ID)).toBe(
      "99j5rxu6rM22uWfvra546WPuep7QeaQAvNeZRQ4MWsQb",
    );
  });

  it("rejects oversized seeds and incompatible program ids", () => {
    expect(() =>
      createProgramAddressSync([new Uint8Array(33)], PROGRAM_ID),
    ).toThrow(/32 bytes/);
    expect(() => createProgramAddressSync([new Uint8Array(1)], "not-a-pubkey")).toThrow();
    expect(() =>
      findProgramAddressSync(new Array(16).fill(new Uint8Array(1)), PROGRAM_ID),
    ).toThrow(/at most 15/);
  });
});

function sampleResolverInline(): ResolverSpec {
  return {
    kind: "SocialMultisigInline",
    config: {
      witnesses: [MAKER, WITNESS_2, WITNESS_3],
      threshold: 2,
      allowEarlyResolve: false,
      forbidStakedWitness: true,
    },
  };
}

function sampleResolverSet(): ResolverSpec {
  return {
    kind: "SocialMultisigSet",
    config: {
      witnessSet: deriveWitnessSetPda(PROGRAM_ID, MAKER, 1n),
      witnessCount: 4,
      threshold: 3,
      allowEarlyResolve: true,
      forbidStakedWitness: false,
    },
  };
}

function sampleResolverPyth(): ResolverSpec {
  return {
    kind: "PythPrice",
    config: {
      feedId: ETH_USD_FEED,
      targetPrice: 3000_00000000n,
      expectedExpo: -8,
      maxConf: 5_00000000n,
      mode: "ExpiryGte",
      maxStaleness: 120n,
      touchChallengeWindow: 0n,
    },
  };
}

describe("solana account codecs", () => {
  it("round-trips all five account layouts with every ResolverSpec variant", () => {
    const betPda = deriveBetPda(PROGRAM_ID, MAKER, 7n);
    for (const resolver of [sampleResolverInline(), sampleResolverSet(), sampleResolverPyth()]) {
      const bet = {
        bump: 251,
        authBump: 254,
        vaultBump: 253,
        status: "Locked" as const,
        finalOutcome: "MakerWins" as const,
        makerClaimed: false,
        takerClaimed: true,
        betSeed: 7n,
        createdSlot: 123456789n,
        createdAt: 1_760_000_000n,
        maker: MAKER,
        taker: TAKER,
        mint: MINT,
        vault: deriveBetVaultPda(PROGRAM_ID, betPda),
        makerStake: 10_000_000n,
        takerStake: 25_000_000n,
        acceptDeadline: 1_760_000_100n,
        lockedAt: 1_760_000_050n,
        expiry: 1_760_003_600n,
        resolveDeadline: 1_760_007_200n,
        termsHash: TERMS_HASH,
        makerMutualOutcome: 255,
        makerMutualDeadline: 0n,
        takerMutualOutcome: 1,
        takerMutualDeadline: 1_760_008_000n,
        resolver,
      };
      const encoded = encodeBetAccount(bet);
      expect(encoded.subarray(0, 8)).toEqual(BET_DISCRIMINATOR);
      expect(decodeBetAccount(encoded)).toEqual(bet);
    }

    const pool = {
      bump: 255,
      authBump: 252,
      vaultBump: 255,
      status: "Open" as const,
      numOutcomes: 3,
      activeOutcomesCount: 2,
      finalOutcome: 0,
      poolSeed: 42n,
      createdSlot: 222n,
      createdAt: 1_760_000_000n,
      creator: MAKER,
      mint: MINT,
      vault: derivePoolVaultPda(PROGRAM_ID, derivePoolPda(PROGRAM_ID, MAKER, 42n)),
      gateSigner: SYS_PROGRAM_ID,
      bettingCloseTime: 1_760_003_000n,
      expiry: 1_760_003_600n,
      resolveDeadline: 1_760_007_200n,
      maxStakePerUser: 500_000_000n,
      totalPool: 60_000_000n,
      outcomePools: Array.from({ length: 32 }, (_, index) => BigInt(index) * 1_000_000n),
      termsHash: TERMS_HASH,
      resolver: sampleResolverSet(),
    };
    const encodedPool = encodePoolAccount(pool);
    expect(decodePoolAccount(encodedPool)).toEqual(pool);

    const position = {
      bump: 255,
      claimed: true,
      pool: derivePoolPda(PROGRAM_ID, MAKER, 42n),
      bettor: TAKER,
      totalStake: 30_000_000n,
      outcomeStakes: Array.from({ length: 32 }, (_, index) => BigInt(index) * 3n),
    };
    expect(decodePoolPositionAccount(encodePoolPositionAccount(position))).toEqual(position);

    const witnessSet = {
      bump: 255,
      frozen: true,
      setSeed: 9n,
      creator: MAKER,
      witnesses: [WITNESS_2, WITNESS_3, TAKER],
    };
    expect(decodeWitnessSetAccount(encodeWitnessSetAccount(witnessSet))).toEqual(witnessSet);

    const tally = {
      bump: 254,
      marketKind: "Pool" as const,
      outcome: 3,
      payer: TAKER,
      market: position.pool,
      seenMask: 0b1011,
    };
    expect(decodeVoteTallyAccount(encodeVoteTallyAccount(tally))).toEqual(tally);
  });

  it("rejects discriminator mismatches and truncated account data", () => {
    const encoded = encodePoolPositionAccount({
      bump: 1,
      claimed: false,
      pool: derivePoolPda(PROGRAM_ID, MAKER, 1n),
      bettor: TAKER,
      totalStake: 1n,
      outcomeStakes: new Array(32).fill(0n),
    });
    expect(() => decodeBetAccount(encoded)).toThrow(/discriminator/i);
    expect(() => decodePoolPositionAccount(encoded.subarray(0, 60))).toThrow(/Truncated/);
    expect(() => decodePoolAccount(new Uint8Array([1, 2, 3]))).toThrow(/too short/i);
  });
});

function buildPriceUpdateV2Buffer(options: {
  verificationTag?: number;
  feedId?: string;
  price?: bigint;
  conf?: bigint;
  expo?: number;
  publishTime?: bigint;
  prevPublishTime?: bigint;
  emaPrice?: bigint;
  emaConf?: bigint;
  postedSlot?: bigint;
}): Uint8Array {
  const data = new Uint8Array(133);
  data.set(PRICE_UPDATE_V2_DISCRIMINATOR, 0);
  data.set(pubkeyToBytes(MAKER), 8);
  data[40] = options.verificationTag ?? 1;
  data.set(hexToBytes(options.feedId ?? ETH_USD_FEED), 41);
  data.set(encodeI64LE(options.price ?? 3_050_00000000n), 73);
  data.set(encodeU64LE(options.conf ?? 1_00000000n), 81);
  data.set(encodeI32LE(options.expo ?? -8), 89);
  data.set(encodeI64LE(options.publishTime ?? 1_760_003_700n), 93);
  data.set(encodeI64LE(options.prevPublishTime ?? 1_760_003_500n), 101);
  data.set(encodeI64LE(options.emaPrice ?? 3_040_00000000n), 109);
  data.set(encodeU64LE(options.emaConf ?? 90000000n), 117);
  data.set(encodeU64LE(options.postedSlot ?? 999n), 125);
  return data;
}

describe("Pyth PriceUpdateV2 decoding", () => {
  it("uses the Anchor discriminator sha256('account:PriceUpdateV2')[..8]", () => {
    expect(PRICE_UPDATE_V2_DISCRIMINATOR).toEqual(
      sha256(new TextEncoder().encode("account:PriceUpdateV2")).subarray(0, 8),
    );
  });

  it("decodes a Full verification-level update", () => {
    const decoded = decodePriceUpdateV2(buildPriceUpdateV2Buffer({}));
    expect(decoded).toEqual({
      writeAuthority: MAKER,
      verificationLevel: "Full",
      feedId: ETH_USD_FEED,
      price: 3_050_00000000n,
      conf: 1_00000000n,
      expo: -8,
      publishTime: 1_760_003_700n,
      prevPublishTime: 1_760_003_500n,
      emaPrice: 3_040_00000000n,
      emaConf: 90000000n,
      postedSlot: 999n,
    });
  });

  it("rejects Partial verification updates and malformed accounts", () => {
    expect(() =>
      decodePriceUpdateV2(buildPriceUpdateV2Buffer({ verificationTag: 0 })),
    ).toThrow(/Partial/i);
    expect(() => decodePriceUpdateV2(buildPriceUpdateV2Buffer({ verificationTag: 2 }))).toThrow(
      /verification level/i,
    );
    expect(() => decodePriceUpdateV2(buildPriceUpdateV2Buffer({}).subarray(0, 132))).toThrow(
      /too short/i,
    );
    const wrongDisc = buildPriceUpdateV2Buffer({});
    wrongDisc[0] = 0;
    expect(() => decodePriceUpdateV2(wrongDisc)).toThrow(/discriminator/i);
  });

  it("enforces expiry crossing-anchor and touch semantics", () => {
    const expiry = 1_760_003_600n;
    expect(
      isValidExpiryCrossingAnchor({
        prevPublishTime: expiry - 1n,
        publishTime: expiry,
        expiry,
        maxStaleness: 120n,
      }),
    ).toBe(true);
    expect(
      isValidExpiryCrossingAnchor({
        prevPublishTime: expiry,
        publishTime: expiry + 10n,
        expiry,
        maxStaleness: 120n,
      }),
    ).toBe(false);
    expect(
      isValidExpiryCrossingAnchor({
        prevPublishTime: expiry - 5n,
        publishTime: expiry + 121n,
        expiry,
        maxStaleness: 120n,
      }),
    ).toBe(false);

    expect(resolveExpiryOutcome("ExpiryGte", 3000n, 3000n)).toBe(1);
    expect(resolveExpiryOutcome("ExpiryGte", 2999n, 3000n)).toBe(2);
    expect(resolveExpiryOutcome("ExpiryLte", 3000n, 3000n)).toBe(1);
    expect(resolveExpiryOutcome("ExpiryLte", 3001n, 3000n)).toBe(2);
    expect(isTouchConditionMet("TouchGte", 99n, 100n)).toBe(false);
    expect(isTouchConditionMet("TouchGte", 100n, 100n)).toBe(true);
    expect(isTouchConditionMet("TouchLte", 100n, 100n)).toBe(true);
  });

  it("rejects expiry crossing-anchor configurations whose i64 addition overflows", () => {
    const expiry = 1_760_003_600n;
    const maxInt64 = (1n << 63n) - 1n;
    expect(
      isValidExpiryCrossingAnchor({
        prevPublishTime: expiry - 1n,
        publishTime: expiry,
        expiry,
        maxStaleness: maxInt64 - expiry + 1n,
      }),
    ).toBe(false);
    expect(
      isValidExpiryCrossingAnchor({
        prevPublishTime: expiry - 1n,
        publishTime: expiry,
        expiry,
        maxStaleness: maxInt64 - expiry,
      }),
    ).toBe(true);
    expect(
      isValidExpiryCrossingAnchor({
        prevPublishTime: expiry - 1n,
        publishTime: expiry,
        expiry,
        maxStaleness: -1n,
      }),
    ).toBe(false);
    expect(
      isValidExpiryCrossingAnchor({
        prevPublishTime: expiry - 1n,
        publishTime: expiry,
        expiry,
        maxStaleness: maxInt64 + 1n,
      }),
    ).toBe(false);
  });
});

describe("OpenBetInstruction encodings", () => {
  it("assigns tags 0..=19 in declaration order", () => {
    expect(Object.values(OPENBET_INSTRUCTION_CODES)).toEqual(
      Array.from({ length: 20 }, (_, index) => index),
    );
  });

  it("encodes every instruction variant with its Borsh tag byte", () => {
    const instructions: OpenBetInstruction[] = [
      { name: "InitWitnessSet", setSeed: 1n, initialWitnesses: [MAKER, WITNESS_2] },
      { name: "AppendWitnesses", witnesses: [WITNESS_3] },
      { name: "FreezeWitnessSet" },
      {
        name: "CreateBet",
        betSeed: 7n,
        designatedTaker: TAKER,
        makerStake: 10n,
        takerStake: 20n,
        acceptDeadline: 100n,
        expiry: 200n,
        resolveDeadline: 300n,
        termsHash: TERMS_HASH,
        resolver: sampleResolverInline(),
      },
      { name: "CancelBet" },
      { name: "AcceptBet" },
      { name: "RecordWitnessVotes", marketKind: "Core", outcome: 1, ed25519IxIndex: 0 },
      { name: "ResolveBet", outcomeOrFlag: 1 },
      { name: "ApproveMutualResolveBet", outcome: 2, deadline: 500n },
      { name: "MutualResolveBet", outcome: 0, deadline: 600n, ed25519IxIndex: 0 },
      { name: "TriggerTimeoutVoidBet" },
      { name: "ClaimBet" },
      {
        name: "CreatePool",
        poolSeed: 42n,
        gateSigner: SYS_PROGRAM_ID,
        bettingCloseTime: 100n,
        expiry: 200n,
        resolveDeadline: 300n,
        numOutcomes: 3,
        maxStakePerUser: 0n,
        termsHash: TERMS_HASH,
        resolver: sampleResolverPyth(),
      },
      {
        name: "PlaceBet",
        outcomeId: 2,
        amount: 1_000_000n,
        expectedUserTotalBefore: 5_000_000n,
        gateDeadline: 0n,
        ed25519IxIndex: null,
      },
      { name: "VoidUnmatchedPool" },
      { name: "ResolvePool", outcomeOrFlag: 3 },
      { name: "TriggerTimeoutVoidPool" },
      { name: "ClaimPool" },
      { name: "CloseClaimedPosition" },
      { name: "CloseVoteTally" },
    ];

    for (const instruction of instructions) {
      const encoded = encodeOpenBetInstruction(instruction);
      expect(encoded[0], instruction.name).toBe(
        OPENBET_INSTRUCTION_CODES[instruction.name as keyof typeof OPENBET_INSTRUCTION_CODES],
      );
      expect(encoded.length).toBeGreaterThanOrEqual(1);
    }
  });

  it("encodes exact PlaceBet, RecordWitnessVotes and ResolverSpec payloads", () => {
    const placeBet = encodeOpenBetInstruction({
      name: "PlaceBet",
      outcomeId: 2,
      amount: 0x0102030405060708n,
      expectedUserTotalBefore: 0x0a0b0c0d0e0f1011n,
      gateDeadline: -1n,
      ed25519IxIndex: 3,
    });
    expect(Array.from(placeBet)).toEqual([
      13,
      2,
      8, 7, 6, 5, 4, 3, 2, 1,
      1,
      0x11, 0x10, 0x0f, 0x0e, 0x0d, 0x0c, 0x0b, 0x0a,
      0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      1, 3,
    ]);

    const noCas = encodeOpenBetInstruction({
      name: "PlaceBet",
      outcomeId: 1,
      amount: 1n,
      expectedUserTotalBefore: null,
      gateDeadline: 0n,
      ed25519IxIndex: null,
    });
    expect(Array.from(noCas)).toEqual([
      13,
      1,
      1, 0, 0, 0, 0, 0, 0, 0,
      0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0,
    ]);

    expect(
      Array.from(
        encodeOpenBetInstruction({
          name: "RecordWitnessVotes",
          marketKind: "Pool",
          outcome: 3,
          ed25519IxIndex: null,
        }),
      ),
    ).toEqual([6, 2, 3, 0]);
    expect(
      Array.from(
        encodeOpenBetInstruction({
          name: "RecordWitnessVotes",
          marketKind: "Core",
          outcome: 1,
          ed25519IxIndex: 2,
        }),
      ),
    ).toEqual([6, 1, 1, 1, 2]);

    const inline = encodeOpenBetInstruction({
      name: "CreateBet",
      betSeed: 7n,
      designatedTaker: SYS_PROGRAM_ID,
      makerStake: 1n,
      takerStake: 2n,
      acceptDeadline: 10n,
      expiry: 20n,
      resolveDeadline: 30n,
      termsHash: TERMS_HASH,
      resolver: sampleResolverInline(),
    });
    // tag + bet_seed(8) + taker(32) + 2*8 stakes + 3*8 deadlines + terms(32) + variant(1)
    const resolverOffset = 1 + 8 + 32 + 16 + 24 + 32;
    expect(inline[resolverOffset]).toBe(0);
    // SocialMultisigInline: vec len u32 LE = 3, then 3 pubkeys, threshold, 2 bools
    expect(Array.from(inline.subarray(resolverOffset + 1, resolverOffset + 5))).toEqual([3, 0, 0, 0]);
    const inlineConfigTail = resolverOffset + 5 + 3 * 32;
    expect(Array.from(inline.subarray(inlineConfigTail, inlineConfigTail + 3))).toEqual([2, 0, 1]);

    const pyth = encodeOpenBetInstruction({
      name: "CreatePool",
      poolSeed: 1n,
      gateSigner: SYS_PROGRAM_ID,
      bettingCloseTime: 1n,
      expiry: 2n,
      resolveDeadline: 3n,
      numOutcomes: 2,
      maxStakePerUser: 0n,
      termsHash: TERMS_HASH,
      resolver: sampleResolverPyth(),
    });
    const pythResolverOffset = 1 + 8 + 32 + 24 + 1 + 8 + 32;
    expect(pyth[pythResolverOffset]).toBe(2);
    expect(bytesToHex(pyth.subarray(pythResolverOffset + 1, pythResolverOffset + 33))).toBe(
      ETH_USD_FEED.slice(2),
    );
    // target_price i64, expo i32, max_conf u64, mode u8, max_staleness u64, touch_window u64
    expect(pyth.length).toBe(pythResolverOffset + 1 + 32 + 8 + 4 + 8 + 1 + 8 + 8);
  });

  it("validates witness lists and resolver thresholds", () => {
    expect(() =>
      encodeOpenBetInstruction({
        name: "InitWitnessSet",
        setSeed: 1n,
        initialWitnesses: [MAKER, MAKER],
      }),
    ).toThrow(/duplicate/i);
    expect(() =>
      encodeOpenBetInstruction({
        name: "AppendWitnesses",
        witnesses: [SYS_PROGRAM_ID],
      }),
    ).toThrow(/non-default/i);
    expect(() =>
      encodeOpenBetInstruction({
        name: "ResolveBet",
        outcomeOrFlag: 300,
      }),
    ).toThrow(/outcomeOrFlag/);
  });

  it("rejects Pyth maxStaleness and touchChallengeWindow beyond i64::MAX", () => {
    const base = sampleResolverPyth();
    if (base.kind !== "PythPrice") throw new Error("expected PythPrice resolver");
    const encodeWith = (overrides: Partial<typeof base.config>) =>
      encodeOpenBetInstruction({
        name: "CreatePool",
        poolSeed: 1n,
        gateSigner: SYS_PROGRAM_ID,
        bettingCloseTime: 1n,
        expiry: 2n,
        resolveDeadline: 3n,
        numOutcomes: 2,
        maxStakePerUser: 0n,
        termsHash: TERMS_HASH,
        resolver: { kind: "PythPrice", config: { ...base.config, ...overrides } },
      });
    const maxI64 = (1n << 63n) - 1n;

    expect(() => encodeWith({ maxStaleness: maxI64 + 1n })).toThrow(SolanaCodecError);
    expect(() => encodeWith({ maxStaleness: maxI64 + 1n })).toThrow(/maxStaleness/);
    expect(() => encodeWith({ touchChallengeWindow: maxI64 + 1n })).toThrow(SolanaCodecError);
    expect(() => encodeWith({ touchChallengeWindow: maxI64 + 1n })).toThrow(/touchChallengeWindow/);
    expect(() => encodeWith({ maxStaleness: maxI64, touchChallengeWindow: maxI64 })).not.toThrow();
  });
});

describe("instruction account-meta builders", () => {
  it("builds CreateBet with the optional Pyth preflight account at index [9]", () => {
    const betPda = deriveBetPda(PROGRAM_ID, MAKER, 7n);
    const instruction = buildCreateBetInstruction({
      programId: PROGRAM_ID,
      maker: MAKER,
      betPda,
      vaultAuthPda: deriveBetAuthPda(PROGRAM_ID, betPda),
      vaultPda: deriveBetVaultPda(PROGRAM_ID, betPda),
      mint: MINT,
      makerTokenAccount: deriveAssociatedTokenAddress(MAKER, MINT),
      pythPriceAccount: deriveTallyPda(PROGRAM_ID, betPda, 1),
      args: {
        betSeed: 7n,
        designatedTaker: SYS_PROGRAM_ID,
        makerStake: 10n,
        takerStake: 20n,
        acceptDeadline: 100n,
        expiry: 200n,
        resolveDeadline: 300n,
        termsHash: TERMS_HASH,
        resolver: sampleResolverPyth(),
      },
    });
    expect(instruction.keys).toHaveLength(10);
    expect(instruction.keys.map((key) => [key.isSigner, key.isWritable])).toEqual([
      [true, true],
      [false, true],
      [false, false],
      [false, true],
      [false, false],
      [false, true],
      [false, false],
      [false, false],
      [false, false],
      [false, false],
    ]);
    expect(instruction.keys[5].pubkey).toBe(deriveAssociatedTokenAddress(MAKER, MINT));
    expect(instruction.keys[6].pubkey).toBe(SPL_TOKEN_PROGRAM_ID);
    expect(instruction.keys[7].pubkey).toBe(SYS_PROGRAM_ID);
    expect(instruction.keys[8].pubkey).toBe(SYSVAR_RENT_ID);
    expect(instruction.keys[9].pubkey).toBe(deriveTallyPda(PROGRAM_ID, betPda, 1));

    expect(() =>
      buildCreateBetInstruction({
        programId: PROGRAM_ID,
        maker: MAKER,
        betPda,
        vaultAuthPda: deriveBetAuthPda(PROGRAM_ID, betPda),
        vaultPda: deriveBetVaultPda(PROGRAM_ID, betPda),
        mint: MINT,
        makerTokenAccount: deriveAssociatedTokenAddress(MAKER, MINT),
        args: {
          betSeed: 7n,
          designatedTaker: SYS_PROGRAM_ID,
          makerStake: 10n,
          takerStake: 20n,
          acceptDeadline: 100n,
          expiry: 200n,
          resolveDeadline: 300n,
          termsHash: TERMS_HASH,
          resolver: sampleResolverPyth(),
        },
      }),
    ).toThrow(/pythPriceAccount/);
  });

  it("requires the witness-set account for SocialMultisigSet and orders RecordWitnessVotes accounts", () => {
    const betPda = deriveBetPda(PROGRAM_ID, MAKER, 1n);
    const witnessSet = deriveWitnessSetPda(PROGRAM_ID, MAKER, 1n);
    expect(() =>
      buildCreateBetInstruction({
        programId: PROGRAM_ID,
        maker: MAKER,
        betPda,
        vaultAuthPda: deriveBetAuthPda(PROGRAM_ID, betPda),
        vaultPda: deriveBetVaultPda(PROGRAM_ID, betPda),
        mint: MINT,
        makerTokenAccount: deriveAssociatedTokenAddress(MAKER, MINT),
        args: {
          betSeed: 1n,
          designatedTaker: SYS_PROGRAM_ID,
          makerStake: 10n,
          takerStake: 20n,
          acceptDeadline: 100n,
          expiry: 200n,
          resolveDeadline: 300n,
          termsHash: TERMS_HASH,
          resolver: sampleResolverSet(),
        },
      }),
    ).toThrow(/witnessSetAccount/);

    const record = buildRecordWitnessVotesInstruction({
      programId: PROGRAM_ID,
      payer: TAKER,
      marketPda: betPda,
      tallyPda: deriveTallyPda(PROGRAM_ID, betPda, 1),
      witnessSetAccount: witnessSet,
      directWitnessSigners: [WITNESS_3],
      positionProofAccounts: [derivePositionPda(PROGRAM_ID, betPda, WITNESS_3)],
      args: { marketKind: "Pool", outcome: 1, ed25519IxIndex: 0 },
    });
    expect(record.keys.map((key) => key.pubkey)).toEqual([
      TAKER,
      betPda,
      deriveTallyPda(PROGRAM_ID, betPda, 1),
      SYS_PROGRAM_ID,
      witnessSet,
      SYSVAR_INSTRUCTIONS_ID,
      WITNESS_3,
      derivePositionPda(PROGRAM_ID, betPda, WITNESS_3),
    ]);
    expect(record.keys[0]).toEqual({ pubkey: TAKER, isSigner: true, isWritable: true });
    expect(record.keys[6]).toEqual({ pubkey: WITNESS_3, isSigner: true, isWritable: false });
    expect(record.keys[7]).toEqual({
      pubkey: derivePositionPda(PROGRAM_ID, betPda, WITNESS_3),
      isSigner: false,
      isWritable: false,
    });
  });

  it("builds all remaining instruction account lists", () => {
    const betPda = deriveBetPda(PROGRAM_ID, MAKER, 1n);
    const poolPda = derivePoolPda(PROGRAM_ID, MAKER, 1n);
    const vaultPda = deriveBetVaultPda(PROGRAM_ID, betPda);
    const recipient = deriveAssociatedTokenAddress(TAKER, MINT);

    expect(
      buildInitWitnessSetInstruction({
        programId: PROGRAM_ID,
        creator: MAKER,
        witnessSetPda: deriveWitnessSetPda(PROGRAM_ID, MAKER, 1n),
        args: { setSeed: 1n, initialWitnesses: [MAKER] },
      }).keys.map((key) => [key.pubkey, key.isSigner, key.isWritable]),
    ).toEqual([
      [MAKER, true, true],
      [deriveWitnessSetPda(PROGRAM_ID, MAKER, 1n), false, true],
      [SYS_PROGRAM_ID, false, false],
    ]);

    expect(
      buildAppendWitnessesInstruction({
        programId: PROGRAM_ID,
        creator: MAKER,
        witnessSetPda: deriveWitnessSetPda(PROGRAM_ID, MAKER, 1n),
        args: { witnesses: [WITNESS_2] },
      }).keys,
    ).toHaveLength(2);
    expect(
      buildFreezeWitnessSetInstruction({
        programId: PROGRAM_ID,
        creator: MAKER,
        witnessSetPda: deriveWitnessSetPda(PROGRAM_ID, MAKER, 1n),
      }).keys,
    ).toHaveLength(2);

    const cancel = buildCancelBetInstruction({
      programId: PROGRAM_ID,
      maker: MAKER,
      betPda,
      vaultAuthPda: deriveBetAuthPda(PROGRAM_ID, betPda),
      vaultPda,
      mint: MINT,
      recipientTokenAccount: deriveAssociatedTokenAddress(MAKER, MINT),
    });
    expect(cancel.keys.map((key) => key.pubkey)).toEqual([
      MAKER,
      betPda,
      deriveBetAuthPda(PROGRAM_ID, betPda),
      vaultPda,
      MINT,
      deriveAssociatedTokenAddress(MAKER, MINT),
      SPL_TOKEN_PROGRAM_ID,
    ]);
    expect(() =>
      buildCancelBetInstruction({
        programId: PROGRAM_ID,
        maker: MAKER,
        betPda,
        vaultAuthPda: deriveBetAuthPda(PROGRAM_ID, betPda),
        vaultPda,
        mint: MINT,
        recipientTokenAccount: vaultPda,
      }),
    ).toThrow(/vaultPda/);

    expect(
      buildAcceptBetInstruction({
        programId: PROGRAM_ID,
        taker: TAKER,
        betPda,
        vaultPda,
        mint: MINT,
        takerTokenAccount: recipient,
      }).keys.map((key) => [key.pubkey, key.isSigner, key.isWritable]),
    ).toEqual([
      [TAKER, true, true],
      [betPda, false, true],
      [vaultPda, false, true],
      [MINT, false, false],
      [recipient, false, true],
      [SPL_TOKEN_PROGRAM_ID, false, false],
    ]);

    expect(
      buildResolveBetInstruction({
        programId: PROGRAM_ID,
        betPda,
        proofAccount: deriveTallyPda(PROGRAM_ID, betPda, 1),
        args: { outcomeOrFlag: 1 },
      }).keys.map((key) => [key.pubkey, key.isWritable]),
    ).toEqual([
      [betPda, true],
      [deriveTallyPda(PROGRAM_ID, betPda, 1), false],
    ]);

    expect(
      buildApproveMutualResolveBetInstruction({
        programId: PROGRAM_ID,
        participant: TAKER,
        betPda,
        args: { outcome: 0, deadline: 100n },
      }).keys.map((key) => [key.pubkey, key.isSigner, key.isWritable]),
    ).toEqual([
      [TAKER, true, false],
      [betPda, false, true],
    ]);

    expect(
      buildMutualResolveBetInstruction({
        programId: PROGRAM_ID,
        betPda,
        args: { outcome: 1, deadline: 100n, ed25519IxIndex: 0 },
      }).keys.map((key) => key.pubkey),
    ).toEqual([betPda, SYSVAR_INSTRUCTIONS_ID]);

    expect(
      buildTriggerTimeoutVoidBetInstruction({ programId: PROGRAM_ID, betPda }).keys,
    ).toEqual([{ pubkey: betPda, isSigner: false, isWritable: true }]);

    expect(
      buildClaimBetInstruction({
        programId: PROGRAM_ID,
        claimant: TAKER,
        betPda,
        vaultAuthPda: deriveBetAuthPda(PROGRAM_ID, betPda),
        vaultPda,
        mint: MINT,
        recipientTokenAccount: recipient,
      }).keys.map((key) => key.pubkey),
    ).toEqual([
      TAKER,
      betPda,
      deriveBetAuthPda(PROGRAM_ID, betPda),
      vaultPda,
      MINT,
      recipient,
      SPL_TOKEN_PROGRAM_ID,
    ]);

    const createPool = buildCreatePoolInstruction({
      programId: PROGRAM_ID,
      creator: MAKER,
      poolPda,
      vaultAuthPda: derivePoolAuthPda(PROGRAM_ID, poolPda),
      vaultPda: derivePoolVaultPda(PROGRAM_ID, poolPda),
      mint: MINT,
      witnessSetAccount: deriveWitnessSetPda(PROGRAM_ID, MAKER, 1n),
      args: {
        poolSeed: 1n,
        gateSigner: SYS_PROGRAM_ID,
        bettingCloseTime: 100n,
        expiry: 200n,
        resolveDeadline: 300n,
        numOutcomes: 2,
        maxStakePerUser: 0n,
        termsHash: TERMS_HASH,
        resolver: sampleResolverSet(),
      },
    });
    expect(createPool.keys.map((key) => key.pubkey)).toEqual([
      MAKER,
      poolPda,
      derivePoolAuthPda(PROGRAM_ID, poolPda),
      derivePoolVaultPda(PROGRAM_ID, poolPda),
      MINT,
      SPL_TOKEN_PROGRAM_ID,
      SYS_PROGRAM_ID,
      SYSVAR_RENT_ID,
      deriveWitnessSetPda(PROGRAM_ID, MAKER, 1n),
    ]);

    const placeBet = buildPlaceBetInstruction({
      programId: PROGRAM_ID,
      bettor: TAKER,
      poolPda,
      positionPda: derivePositionPda(PROGRAM_ID, poolPda, TAKER),
      vaultPda: derivePoolVaultPda(PROGRAM_ID, poolPda),
      mint: MINT,
      bettorTokenAccount: recipient,
      instructionsSysvar: SYSVAR_INSTRUCTIONS_ID,
      args: {
        outcomeId: 1,
        amount: 5n,
        expectedUserTotalBefore: 0n,
        gateDeadline: 100n,
        ed25519IxIndex: 0,
      },
    });
    expect(placeBet.keys).toHaveLength(9);
    expect(placeBet.keys[8]).toEqual({
      pubkey: SYSVAR_INSTRUCTIONS_ID,
      isSigner: false,
      isWritable: false,
    });

    const placeBetDirectGate = buildPlaceBetInstruction({
      programId: PROGRAM_ID,
      bettor: TAKER,
      poolPda,
      positionPda: derivePositionPda(PROGRAM_ID, poolPda, TAKER),
      vaultPda: derivePoolVaultPda(PROGRAM_ID, poolPda),
      mint: MINT,
      bettorTokenAccount: recipient,
      gateSignerAccount: MAKER,
      args: {
        outcomeId: 1,
        amount: 5n,
        expectedUserTotalBefore: null,
        gateDeadline: 0n,
        ed25519IxIndex: null,
      },
    });
    expect(placeBetDirectGate.keys[8]).toEqual({ pubkey: MAKER, isSigner: true, isWritable: false });

    expect(
      buildVoidUnmatchedPoolInstruction({ programId: PROGRAM_ID, poolPda }).keys,
    ).toEqual([{ pubkey: poolPda, isSigner: false, isWritable: true }]);
    expect(
      buildResolvePoolInstruction({
        programId: PROGRAM_ID,
        poolPda,
        proofAccount: deriveTallyPda(PROGRAM_ID, poolPda, 2),
        args: { outcomeOrFlag: 2 },
      }).keys.map((key) => key.pubkey),
    ).toEqual([poolPda, deriveTallyPda(PROGRAM_ID, poolPda, 2)]);
    expect(
      buildTriggerTimeoutVoidPoolInstruction({ programId: PROGRAM_ID, poolPda }).keys,
    ).toEqual([{ pubkey: poolPda, isSigner: false, isWritable: true }]);

    expect(
      buildClaimPoolInstruction({
        programId: PROGRAM_ID,
        bettor: TAKER,
        poolPda,
        positionPda: derivePositionPda(PROGRAM_ID, poolPda, TAKER),
        vaultAuthPda: derivePoolAuthPda(PROGRAM_ID, poolPda),
        vaultPda: derivePoolVaultPda(PROGRAM_ID, poolPda),
        mint: MINT,
        recipientTokenAccount: recipient,
      }).keys.map((key) => key.pubkey),
    ).toEqual([
      TAKER,
      poolPda,
      derivePositionPda(PROGRAM_ID, poolPda, TAKER),
      derivePoolAuthPda(PROGRAM_ID, poolPda),
      derivePoolVaultPda(PROGRAM_ID, poolPda),
      MINT,
      recipient,
      SPL_TOKEN_PROGRAM_ID,
    ]);

    expect(
      buildCloseClaimedPositionInstruction({
        programId: PROGRAM_ID,
        bettor: TAKER,
        poolPda,
        positionPda: derivePositionPda(PROGRAM_ID, poolPda, TAKER),
        destinationLamports: TAKER,
      }).keys.map((key) => [key.pubkey, key.isWritable]),
    ).toEqual([
      [TAKER, false],
      [poolPda, false],
      [derivePositionPda(PROGRAM_ID, poolPda, TAKER), true],
      [TAKER, true],
    ]);

    expect(
      buildCloseVoteTallyInstruction({
        programId: PROGRAM_ID,
        payer: TAKER,
        marketPda: betPda,
        tallyPda: deriveTallyPda(PROGRAM_ID, betPda, 1),
        destinationLamports: TAKER,
      }).keys.map((key) => key.pubkey),
    ).toEqual([TAKER, betPda, deriveTallyPda(PROGRAM_ID, betPda, 1), TAKER]);
  });
});

describe("canonical UTF-8 off-chain messages, tickets & signatures", () => {
  it("formats the exact SPEC §3 envelopes with no trailing newline", () => {
    const mutual = formatSolanaMutualResolveMessage({
      programId: PROGRAM_ID,
      betPda: "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw",
      createdSlot: 123n,
      outcome: 1,
      deadline: 1_760_009_000n,
    });
    expect(mutual).toBe(
      [
        "OpenBet Solana v1 - MutualResolve",
        `program: ${PROGRAM_ID}`,
        "bet: 93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw",
        "slot: 123",
        "outcome: 1",
        "deadline: 1760009000",
      ].join("\n"),
    );
    expect(mutual.endsWith("\n")).toBe(false);
    expect(parseSolanaMutualResolveMessage(mutual)).toEqual({
      programId: PROGRAM_ID,
      betPda: "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw",
      createdSlot: 123n,
      outcome: 1,
      deadline: 1_760_009_000n,
    });

    const invite = formatSolanaPoolInviteMessage({
      programId: PROGRAM_ID,
      poolPda: "H6ZhbAvc22DjNM981nLyHke2dQdnsLkAG3HBFAt6Cb9g",
      createdSlot: 42n,
      bettor: TAKER,
      deadline: 1_760_001_000n,
    });
    expect(invite).toBe(
      [
        "OpenBet Solana v1 - PoolInvite",
        `program: ${PROGRAM_ID}`,
        "pool: H6ZhbAvc22DjNM981nLyHke2dQdnsLkAG3HBFAt6Cb9g",
        "slot: 42",
        `bettor: ${TAKER}`,
        "deadline: 1760001000",
      ].join("\n"),
    );
    expect(parseSolanaPoolInviteMessage(invite)).toEqual({
      programId: PROGRAM_ID,
      poolPda: "H6ZhbAvc22DjNM981nLyHke2dQdnsLkAG3HBFAt6Cb9g",
      createdSlot: 42n,
      bettor: TAKER,
      deadline: 1_760_001_000n,
    });

    const voteCore = formatSolanaWitnessVoteMessage({
      programId: PROGRAM_ID,
      kind: "core",
      marketPda: "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw",
      createdSlot: 123n,
      outcome: 2,
    });
    expect(voteCore).toBe(
      [
        "OpenBet Solana v1 - WitnessVote",
        `program: ${PROGRAM_ID}`,
        "kind: core",
        "market: 93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw",
        "slot: 123",
        "outcome: 2",
      ].join("\n"),
    );
    expect(parseSolanaWitnessVoteMessage(voteCore)).toEqual({
      programId: PROGRAM_ID,
      kind: "core",
      marketPda: "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw",
      createdSlot: 123n,
      outcome: 2,
    });
    expect(
      formatSolanaWitnessVoteMessage({
        programId: PROGRAM_ID,
        kind: "pool",
        marketPda: "H6ZhbAvc22DjNM981nLyHke2dQdnsLkAG3HBFAt6Cb9g",
        createdSlot: 42n,
        outcome: 3,
      }),
    ).toContain("kind: pool\n");

    expect(() => parseSolanaWitnessVoteMessage("not a message")).toThrow(/canonical/i);
    expect(() => parseSolanaWitnessVoteMessage(`${voteCore}\n`)).toThrow(/canonical/i);
    // Non-printable control characters never appear in canonical envelopes.
    expect(() =>
      buildEd25519VerifyInstruction(
        [{ pubkey: MAKER, signature: new Uint8Array(64) }],
        `${voteCore}\u0000`,
      ),
    ).toThrow(/printable ASCII/);
  });

  it("signs and verifies off-chain Ed25519 signatures in hex and Base58", () => {
    const signer = keypair(11);
    const message = formatSolanaWitnessVoteMessage({
      programId: PROGRAM_ID,
      kind: "pool",
      marketPda: "H6ZhbAvc22DjNM981nLyHke2dQdnsLkAG3HBFAt6Cb9g",
      createdSlot: 42n,
      outcome: 2,
    });
    const signature = signSolanaOffchainMessage(signer.secretKey, message);
    expect(signature.length).toBe(64);
    expect(ed25519.verify(signature, new TextEncoder().encode(message), pubkeyToBytes(signer.pubkey))).toBe(
      true,
    );
    expect(verifySolanaOffchainSignature(signer.pubkey, message, bytesToHex(signature))).toBe(true);
    expect(verifySolanaOffchainSignature(signer.pubkey, message, `0x${bytesToHex(signature)}`)).toBe(true);
    expect(verifySolanaOffchainSignature(signer.pubkey, message, encodeBase58(signature))).toBe(true);
    expect(verifySolanaOffchainSignature(keypair(12).pubkey, message, bytesToHex(signature))).toBe(false);
    expect(verifySolanaOffchainSignature(signer.pubkey, `${message}\n`, bytesToHex(signature))).toBe(false);
    expect(verifySolanaOffchainSignature(signer.pubkey, message, "0x1234")).toBe(false);
    expect(verifySolanaOffchainSignature("not-a-key", message, bytesToHex(signature))).toBe(false);
  });

  it("serializes, parses and verifies witness-vote, mutual-signature and pool-invite tickets", () => {
    const signer = keypair(21);
    const voteMessage = witnessVoteTicketMessage({
      ticketKind: "witness-vote",
      kind: "core",
      programId: PROGRAM_ID,
      market: "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw",
      createdSlot: "123",
      outcome: 1,
      signer: signer.pubkey,
      signature: "",
    });
    const voteSignature = signSolanaOffchainMessage(signer.secretKey, voteMessage);
    const voteTicket: SolanaWitnessVoteTicket = {
      ticketKind: "witness-vote",
      kind: "core",
      programId: PROGRAM_ID,
      market: "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw",
      createdSlot: "123",
      outcome: 1,
      signer: signer.pubkey,
      signature: encodeBase58(voteSignature),
    };
    const voteJson = serializeSolanaWitnessVoteTicket(voteTicket);
    const parsedVote = parseSolanaWitnessVoteTicket(voteJson);
    expect(parsedVote).toEqual(voteTicket);
    expect(verifySolanaWitnessVoteTicket(parsedVote)).toBe(true);
    expect(verifySolanaWitnessVoteTicket({ ...parsedVote, outcome: 2 })).toBe(false);
    // Hex signatures are accepted on input and normalized to canonical Base58.
    const hexParsed = parseSolanaWitnessVoteTicket(
      JSON.stringify({ ...voteTicket, signature: bytesToHex(voteSignature) }),
    );
    expect(hexParsed.signature).toBe(voteTicket.signature);
    expect(verifySolanaWitnessVoteTicket(hexParsed)).toBe(true);

    const betPda = "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw";
    const mutualMessage = formatSolanaMutualResolveMessage({
      programId: PROGRAM_ID,
      betPda,
      createdSlot: 123n,
      outcome: 0,
      deadline: 1_760_009_000n,
    });
    const mutualTicket = {
      ticketKind: "mutual-resolve" as const,
      programId: PROGRAM_ID,
      bet: betPda,
      createdSlot: "123",
      outcome: 0,
      deadline: "1760009000",
      signer: signer.pubkey,
      signature: encodeBase58(signSolanaOffchainMessage(signer.secretKey, mutualMessage)),
    };
    const mutualJson = serializeSolanaMutualSignatureTicket(mutualTicket);
    expect(parseSolanaMutualSignatureTicket(mutualJson)).toEqual(mutualTicket);

    const poolPda = "H6ZhbAvc22DjNM981nLyHke2dQdnsLkAG3HBFAt6Cb9g";
    const inviteMessage = formatSolanaPoolInviteMessage({
      programId: PROGRAM_ID,
      poolPda,
      createdSlot: 42n,
      bettor: TAKER,
      deadline: 1_760_001_000n,
    });
    const inviteTicket = {
      ticketKind: "pool-invite" as const,
      programId: PROGRAM_ID,
      pool: poolPda,
      createdSlot: "42",
      bettor: TAKER,
      deadline: "1760001000",
      signer: signer.pubkey,
      signature: encodeBase58(signSolanaOffchainMessage(signer.secretKey, inviteMessage)),
    };
    const inviteJson = serializeSolanaPoolInviteTicket(inviteTicket);
    expect(parseSolanaPoolInviteTicket(inviteJson)).toEqual(inviteTicket);

    expect(() => parseSolanaWitnessVoteTicket("{not json")).toThrow(/Failed to parse/);
    expect(() => parseSolanaWitnessVoteTicket("[]")).toThrow(/JSON object/);
    expect(() => parseSolanaPoolInviteTicket(mutualJson)).toThrow(/ticketKind/);
    expect(() =>
      parseSolanaMutualSignatureTicket(JSON.stringify({ ...mutualTicket, signature: "0x12" })),
    ).toThrow(/64-byte Ed25519 signature/);
  });
});

describe("ed25519 verify instruction and legacy transaction compilation", () => {
  const sharedMessage = formatSolanaWitnessVoteMessage({
    programId: PROGRAM_ID,
    kind: "pool",
    marketPda: "H6ZhbAvc22DjNM981nLyHke2dQdnsLkAG3HBFAt6Cb9g",
    createdSlot: 42n,
    outcome: 3,
  });

  function voteEntry(seed: number): { pubkey: string; signature: Uint8Array } {
    const signer = keypair(seed);
    return {
      pubkey: signer.pubkey,
      signature: signSolanaOffchainMessage(signer.secretKey, sharedMessage),
    };
  }

  it("lays out the self-contained Ed25519SigVerify instruction with 0xFFFF indices", () => {
    const entries = [voteEntry(31), voteEntry(32), voteEntry(33)];
    const instruction = buildEd25519VerifyInstruction(entries, sharedMessage);
    expect(instruction.programId).toBe(ED25519_PROGRAM_ID);
    expect(instruction.keys).toEqual([]);

    const data = instruction.data;
    const messageBytes = new TextEncoder().encode(sharedMessage);
    const headerLength = 2 + 14 * entries.length;
    expect(data[0]).toBe(entries.length);
    expect(data[1]).toBe(0);
    const expectedMessageOffset = headerLength + entries.length * (64 + 32);
    expect(data.length).toBe(expectedMessageOffset + messageBytes.length);
    expect(bytesToHex(data.subarray(expectedMessageOffset))).toBe(bytesToHex(messageBytes));

    entries.forEach((entry, index) => {
      const base = 2 + 14 * index;
      const readU16 = (offset: number): number => data[offset] | (data[offset + 1] << 8);
      const sigOffset = readU16(base);
      const pkOffset = readU16(base + 4);
      const msgOffset = readU16(base + 8);
      expect(readU16(base + 2)).toBe(0xffff);
      expect(readU16(base + 6)).toBe(0xffff);
      expect(readU16(base + 12)).toBe(0xffff);
      expect(sigOffset).toBe(headerLength + 64 * index);
      expect(pkOffset).toBe(headerLength + entries.length * 64 + 32 * index);
      expect(msgOffset).toBe(expectedMessageOffset);
      expect(readU16(base + 10)).toBe(messageBytes.length);
      expect(sigOffset).toBeGreaterThanOrEqual(headerLength);
      expect(bytesToHex(data.subarray(sigOffset, sigOffset + 64))).toBe(bytesToHex(entry.signature));
      expect(bytesToHex(data.subarray(pkOffset, pkOffset + 32))).toBe(
        bytesToHex(pubkeyToBytes(entry.pubkey)),
      );
      expect(
        ed25519.verify(
          data.subarray(sigOffset, sigOffset + 64),
          data.subarray(msgOffset, msgOffset + messageBytes.length),
          data.subarray(pkOffset, pkOffset + 32),
        ),
      ).toBe(true);
    });
  });

  it("rejects empty, oversized, or non-printable Ed25519 payloads", () => {
    expect(() => buildEd25519VerifyInstruction([], sharedMessage)).toThrow(/at least one/);
    expect(() =>
      buildEd25519VerifyInstruction([{ pubkey: MAKER, signature: new Uint8Array(63) }], sharedMessage),
    ).toThrow(/64 bytes/);
    expect(() => buildEd25519VerifyInstruction([voteEntry(31)], "bad\u0000message")).toThrow(
      /printable ASCII/,
    );
    const tooManyEntries = Array.from({ length: 256 }, () => ({
      pubkey: MAKER,
      signature: new Uint8Array(64),
    }));
    expect(() => buildEd25519VerifyInstruction(tooManyEntries, sharedMessage)).toThrow(
      SolanaCodecError,
    );
    expect(() => buildEd25519VerifyInstruction(tooManyEntries, sharedMessage)).toThrow(
      /at most 255/,
    );
  });

  it("chunks witness votes into 4-vote batches that fit a 1232-byte packet", () => {
    expect(MAX_WITNESSES_PER_BATCH_TX).toBe(4);
    const entries = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((seed) => voteEntry(40 + seed));
    const batches = chunkWitnessVotes(entries, { messageUtf8: sharedMessage });
    expect(batches.map((batch) => batch.length)).toEqual([4, 4, 1]);
    for (const batch of batches) {
      expect(batch.length).toBeLessThanOrEqual(MAX_WITNESSES_PER_BATCH_TX);
      const ix = buildEd25519VerifyInstruction(batch, sharedMessage);
      expect(ix.data.length).toBeLessThan(PACKET_DATA_SIZE);
    }
  });

  it("compiles a 4-vote RecordWitnessVotes batch transaction under 1232 bytes", () => {
    const entries = [1, 2, 3, 4].map((seed) => voteEntry(60 + seed));
    const ed25519Ix = buildEd25519VerifyInstruction(entries, sharedMessage);
    const tallyPda = deriveTallyPda(PROGRAM_ID, "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw", 3);
    const recordIx = buildRecordWitnessVotesInstruction({
      programId: PROGRAM_ID,
      payer: TAKER,
      marketPda: "H6ZhbAvc22DjNM981nLyHke2dQdnsLkAG3HBFAt6Cb9g",
      tallyPda,
      args: { marketKind: "Pool", outcome: 3, ed25519IxIndex: 0 },
    });

    const compiled = compileLegacyTransactionMessage({
      feePayer: TAKER,
      recentBlockhash: BLOCKHASH,
      instructions: [ed25519Ix, recordIx],
    });
    expect(compiled.estimatedPacketBytes).toBeLessThanOrEqual(PACKET_DATA_SIZE);
    expect(compiled.estimatedPacketBytes).toBe(
      compiled.messageBytes.length + 1 + 64 * compiled.requiredSignatures,
    );
    expect(compiled.requiredSignatures).toBe(1);
    expect(compiled.signersOrder).toEqual([TAKER]);

    const packet = serializeLegacyTransactionPacket(compiled.messageBytes, [new Uint8Array(64).fill(9)]);
    expect(packet.length).toBe(compiled.estimatedPacketBytes);
    expect(packet[0]).toBe(1);
  });

  it("orders and deduplicates account metas per the Solana runtime rules", () => {
    const betPda = deriveBetPda(PROGRAM_ID, MAKER, 7n);
    const tallyPda = deriveTallyPda(PROGRAM_ID, betPda, 1);
    const witness = keypair(77);
    const voteIx = buildRecordWitnessVotesInstruction({
      programId: PROGRAM_ID,
      payer: TAKER,
      marketPda: betPda,
      tallyPda,
      directWitnessSigners: [witness.pubkey],
      args: { marketKind: "Core", outcome: 1, ed25519IxIndex: 0 },
    });
    const resolveIx = buildResolveBetInstruction({
      programId: PROGRAM_ID,
      betPda,
      proofAccount: tallyPda,
      args: { outcomeOrFlag: 1 },
    });
    const ed25519Ix = buildEd25519VerifyInstruction(
      [{ pubkey: witness.pubkey, signature: new Uint8Array(64).fill(1) }],
      "OpenBet Solana v1 - WitnessVote\nprogram: x",
    );

    const compiled = compileLegacyTransactionMessage({
      feePayer: TAKER,
      recentBlockhash: BLOCKHASH,
      instructions: [ed25519Ix, voteIx, resolveIx],
    });

    // writable signers (fee payer first), readonly signers, writable non-signers, readonly non-signers
    expect(compiled.signersOrder).toEqual([TAKER, witness.pubkey]);
    expect(compiled.accountKeys).toEqual([
      TAKER,
      witness.pubkey,
      betPda,
      tallyPda,
      ED25519_PROGRAM_ID,
      PROGRAM_ID,
      SYS_PROGRAM_ID,
      SYSVAR_INSTRUCTIONS_ID,
    ]);
    expect(new Set(compiled.accountKeys).size).toBe(compiled.accountKeys.length);

    const message = compiled.messageBytes;
    expect(message[0]).toBe(2); // required signatures
    expect(message[1]).toBe(1); // readonly signed accounts (witness)
    expect(message[2]).toBe(4); // readonly unsigned accounts
    const keyCount = message[3];
    expect(keyCount).toBe(compiled.accountKeys.length);
    expect(bytesToHex(message.subarray(4 + keyCount * 32, 4 + keyCount * 32 + 32))).toBe(
      bytesToHex(pubkeyToBytes(BLOCKHASH)),
    );

    // Decode instruction account index lists to confirm positional order + program index.
    let offset = 4 + keyCount * 32 + 32;
    const instructionCount = message[offset];
    offset += 1;
    expect(instructionCount).toBe(3);
    const decodeShortVec = (): number => {
      let value = 0;
      let shift = 0;
      for (;;) {
        const byte = message[offset];
        offset += 1;
        value |= (byte & 0x7f) << shift;
        if ((byte & 0x80) === 0) return value;
        shift += 7;
      }
    };
    const programIndices: number[] = [];
    const accountIndexLists: number[][] = [];
    for (let i = 0; i < instructionCount; i += 1) {
      programIndices.push(message[offset]);
      offset += 1;
      const accountCount = decodeShortVec();
      const indices: number[] = [];
      for (let j = 0; j < accountCount; j += 1) {
        indices.push(message[offset]);
        offset += 1;
      }
      accountIndexLists.push(indices);
      const dataLength = decodeShortVec();
      offset += dataLength;
    }
    expect(offset).toBe(message.length);
    expect(programIndices[0]).toBe(compiled.accountKeys.indexOf(ED25519_PROGRAM_ID));
    expect(programIndices[1]).toBe(compiled.accountKeys.indexOf(PROGRAM_ID));
    expect(programIndices[2]).toBe(compiled.accountKeys.indexOf(PROGRAM_ID));
    expect(accountIndexLists[0]).toEqual([]);
    expect(accountIndexLists[1].map((index) => compiled.accountKeys[index])).toEqual(
      voteIx.keys.map((key) => key.pubkey),
    );
    // ResolveBet reuses the writable tally and dedupes bet_pda.
    expect(accountIndexLists[2].map((index) => compiled.accountKeys[index])).toEqual([
      betPda,
      tallyPda,
    ]);
  });

  it("preserves duplicate account positions when the payer is also a direct witness signer", () => {
    const betPda = deriveBetPda(PROGRAM_ID, MAKER, 11n);
    const tallyPda = deriveTallyPda(PROGRAM_ID, betPda, 1);
    const voteIx = buildRecordWitnessVotesInstruction({
      programId: PROGRAM_ID,
      payer: TAKER,
      marketPda: betPda,
      tallyPda,
      directWitnessSigners: [TAKER],
      args: { marketKind: "Core", outcome: 1, ed25519IxIndex: null },
    });
    const compiled = compileLegacyTransactionMessage({
      feePayer: TAKER,
      recentBlockhash: BLOCKHASH,
      instructions: [voteIx],
    });

    expect(compiled.accountKeys.filter((key) => key === TAKER)).toHaveLength(1);
    expect(compiled.accountKeys[0]).toBe(TAKER);
    expect(compiled.signersOrder).toEqual([TAKER]);
    expect(compiled.requiredSignatures).toBe(1);

    const message = compiled.messageBytes;
    let offset = 4 + compiled.accountKeys.length * 32 + 32;
    expect(message[offset]).toBe(1);
    offset += 1;
    expect(message[offset]).toBe(compiled.accountKeys.indexOf(PROGRAM_ID));
    offset += 1;
    const accountCount = message[offset];
    offset += 1;
    const accountIndices = Array.from(message.subarray(offset, offset + accountCount));
    expect(accountCount).toBe(voteIx.keys.length);
    expect(accountIndices[0]).toBe(0);
    expect(accountIndices[4]).toBe(0);
    expect(accountIndices).toEqual(
      voteIx.keys.map((key) => compiled.accountKeys.indexOf(key.pubkey)),
    );
  });

  it("rejects transactions larger than 1232 bytes", () => {
    expect(() =>
      compileLegacyTransactionMessage({
        feePayer: TAKER,
        recentBlockhash: BLOCKHASH,
        instructions: [
          {
            programId: PROGRAM_ID,
            keys: [solanaAccount(TAKER, { isSigner: true })],
            data: new Uint8Array(1200).fill(7),
          },
        ],
      }),
    ).toThrow(SolanaPacketTooLargeError);
    expect(encodeShortVec(0)).toEqual(new Uint8Array([0]));
    expect(Array.from(encodeShortVec(128))).toEqual([0x80, 0x01]);
    expect(Array.from(encodeShortVec(16384))).toEqual([0x80, 0x80, 0x01]);
  });
});

describe("OpenBet custom error table", () => {
  it("maps codes 0..=38 to their exact variant names", () => {
    expect(OPENBET_SOLANA_ERROR_NAMES).toHaveLength(39);
    expect(getOpenBetSolanaErrorName(0)).toBe("ZeroAddress");
    expect(getOpenBetSolanaErrorName(14)).toBe("CasStakeMismatch");
    expect(getOpenBetSolanaErrorName(19)).toBe("UnsupportedTokenProgram");
    expect(getOpenBetSolanaErrorName(24)).toBe("InvalidPda");
    expect(getOpenBetSolanaErrorName(35)).toBe("InvalidPythAccount");
    expect(getOpenBetSolanaErrorName(38)).toBe("PythPublishTimeInvalid");
    expect(getOpenBetSolanaErrorName(39)).toBeNull();
    expect(getOpenBetSolanaErrorName(-1)).toBeNull();
  });

  it("does not mislabel foreign CPI custom errors as OpenBet errors", () => {
    const splLog =
      "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x1";
    expect(extractSolanaOpenBetErrorCode(splLog)).toBeNull();
    expect(decodeSolanaOpenBetError(splLog, enDictionary)).toBe(
      formatTemplate(enDictionary.errors.UnknownErrorWithDetail, { message: splLog }),
    );
    expect(decodeSolanaOpenBetError(splLog, enDictionary)).not.toBe(
      enDictionary.errors.solana.ZeroAmount,
    );
    expect(
      decodeSolanaOpenBetError(
        { logs: ["Program log: Error: insufficient funds", splLog] },
        enDictionary,
        PROGRAM_ID,
      ),
    ).toContain("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    expect(
      extractSolanaOpenBetErrorCode(
        { data: { logs: [splLog] }, err: { InstructionError: [0, { Custom: 1 }] } },
        PROGRAM_ID,
      ),
    ).toBeNull();

    const openbetLog = `Program ${PROGRAM_ID} failed: custom program error: 0x1`;
    expect(extractSolanaOpenBetErrorCode(openbetLog)).toBe(1);
    expect(extractSolanaOpenBetErrorCode(openbetLog, PROGRAM_ID)).toBe(1);
    expect(decodeSolanaOpenBetError(openbetLog, enDictionary, PROGRAM_ID)).toBe(
      enDictionary.errors.solana.ZeroAmount,
    );
    expect(
      extractSolanaOpenBetErrorCode(
        `Program ${TAKER} failed: custom program error: 0x1`,
        PROGRAM_ID,
      ),
    ).toBeNull();
  });
});

describe("Solana config resolvers & security classifiers", () => {
  const registryProgram = "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw";
  const overrideProgram = "H6ZhbAvc22DjNM981nLyHke2dQdnsLkAG3HBFAt6Cb9g";
  const envProgram = "FCFxJgvQWykaXFSWS7bp4NZLQUcanrqe3oLMTGo79aNJ";

  it("resolves program ids with runtime-override > env > registry > unconfigured precedence", () => {
    const registry = {
      devnet: { programId: registryProgram, upgradeAuthority: null },
      "mainnet-beta": { programId: registryProgram, upgradeAuthority: null },
    };

    expect(resolveSolanaDeployment("devnet", {}, {}, registry)).toEqual({
      cluster: "devnet",
      programId: registryProgram,
      upgradeAuthority: null,
      source: "registry",
      isCustomOverride: false,
    });

    const env = {
      NEXT_PUBLIC_OPENBET_SOLANA_CLUSTER: "devnet",
      NEXT_PUBLIC_OPENBET_SOLANA_PROGRAM_ID: envProgram,
    };
    expect(resolveSolanaDeployment("devnet", {}, env, registry)).toMatchObject({
      programId: envProgram,
      source: "env",
      isCustomOverride: false,
    });
    // Cluster-scoped env must not leak into another cluster.
    expect(resolveSolanaDeployment("mainnet-beta", {}, env, registry)).toMatchObject({
      programId: registryProgram,
      source: "registry",
    });

    expect(
      resolveSolanaDeployment(
        "devnet",
        { devnet: { programId: overrideProgram, upgradeAuthority: TAKER } },
        env,
        registry,
      ),
    ).toEqual({
      cluster: "devnet",
      programId: overrideProgram,
      upgradeAuthority: TAKER,
      source: "runtime-override",
      isCustomOverride: true,
    });

    expect(resolveSolanaDeployment("localnet", {}, {}, registry)).toEqual({
      cluster: "localnet",
      programId: null,
      upgradeAuthority: null,
      source: "unconfigured",
      isCustomOverride: false,
    });
  });

  it("classifies program verification as canonical, custom-override, or unverified-program", () => {
    const canonicalDeployment = resolveSolanaDeployment("devnet", {}, {}, {
      devnet: { programId: registryProgram },
    });
    const overrideDeployment = resolveSolanaDeployment(
      "devnet",
      { devnet: { programId: overrideProgram } },
      {},
      {},
    );

    expect(verifySolanaProgram("devnet", registryProgram, canonicalDeployment)).toBe("canonical");
    expect(verifySolanaProgram("mainnet-beta", registryProgram, canonicalDeployment)).toBe(
      "unverified-program",
    );
    expect(verifySolanaProgram("devnet", overrideProgram, canonicalDeployment)).toBe(
      "unverified-program",
    );
    expect(verifySolanaProgram("devnet", overrideProgram, overrideDeployment)).toBe(
      "custom-override",
    );
    expect(verifySolanaProgram("devnet", registryProgram.toLowerCase(), canonicalDeployment)).toBe(
      "unverified-program",
    );
    expect(verifySolanaProgram("devnet", "not-a-pubkey", canonicalDeployment)).toBe(
      "unverified-program",
    );
    expect(verifySolanaProgram("devnet", null, canonicalDeployment)).toBe("unverified-program");
    expect(
      verifySolanaProgram("devnet", registryProgram, resolveSolanaDeployment("devnet")),
    ).toBe("unverified-program");
  });

  it("classifies curated Pyth feed ids and rejects unknown or malformed ones", () => {
    expect(Object.keys(KNOWN_PYTH_PRICE_FEEDS).sort()).toEqual(
      [BTC_USD_FEED, ETH_USD_FEED, SOL_USD_FEED].sort(),
    );
    expect(classifyPythFeed(ETH_USD_FEED)).toEqual({ verified: true, pair: "ETH / USD" });
    expect(classifyPythFeed(ETH_USD_FEED.toUpperCase().replace("0X", "0x"))).toEqual({
      verified: true,
      pair: "ETH / USD",
    });
    expect(classifyPythFeed(ETH_USD_FEED.slice(2))).toEqual({
      verified: true,
      pair: "ETH / USD",
    });
    expect(classifyPythFeed(BTC_USD_FEED)).toEqual({ verified: true, pair: "BTC / USD" });
    expect(classifyPythFeed(SOL_USD_FEED)).toEqual({ verified: true, pair: "SOL / USD" });
    expect(classifyPythFeed(`0x${"11".repeat(32)}`)).toEqual({ verified: false, pair: null });
    expect(classifyPythFeed("0x1234")).toEqual({ verified: false, pair: null });
    expect(classifyPythFeed(null)).toEqual({ verified: false, pair: null });
  });

  it("resolves per-cluster RPC URLs with env overrides", () => {
    expect(getSolanaRpcUrl("mainnet-beta", {})).toBe("https://api.mainnet-beta.solana.com");
    expect(getSolanaRpcUrl("devnet", {})).toBe("https://api.devnet.solana.com");
    expect(getSolanaRpcUrl("localnet", {})).toBe("http://127.0.0.1:8899");
    expect(
      getSolanaRpcUrl("devnet", { NEXT_PUBLIC_SOLANA_RPC_URL_DEVNET: " https://rpc.example.dev " }),
    ).toBe("https://rpc.example.dev");
    expect(getSolanaRpcUrl("localnet", { NEXT_PUBLIC_SOLANA_RPC_URL_DEVNET: "https://x" })).toBe(
      "http://127.0.0.1:8899",
    );
  });
});

describe("SolanaRpcClient", () => {
  interface RpcCall {
    method: string;
    params: unknown[];
  }

  function mockRpc(handlers: Record<string, (params: unknown[]) => unknown>): {
    client: SolanaRpcClient;
    calls: RpcCall[];
  } {
    const calls: RpcCall[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        id: number;
        method: string;
        params: unknown[];
      };
      calls.push({ method: body.method, params: body.params });
      const handler = handlers[body.method];
      if (!handler) {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "no handler" } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: handler(body.params) }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    return { client: new SolanaRpcClient({ url: "http://127.0.0.1:8899", fetch: fetchImpl }), calls };
  }

  function b64(data: Uint8Array): [string, string] {
    return [bytesToBase64(data), "base64"];
  }

  it("reads the Clock sysvar unix_timestamp from byte offset 32", async () => {
    const clock = new Uint8Array(40);
    clock.set(encodeU64LE(1234n), 0); // slot
    clock.set(encodeI64LE(1_700_000_000n), 8); // epoch_start_timestamp
    clock.set(encodeU64LE(99n), 16); // epoch
    clock.set(encodeU64LE(7n), 24); // leader_schedule_epoch
    clock.set(encodeI64LE(1_760_000_123n), 32); // unix_timestamp
    const { client, calls } = mockRpc({
      getAccountInfo: () => ({
        context: { slot: 1 },
        value: { data: b64(clock), executable: false, lamports: 1, owner: SYS_PROGRAM_ID, rentEpoch: 0 },
      }),
    });
    expect(await client.getClockUnixTimestamp()).toBe(1_760_000_123n);
    expect(calls[0].params[0]).toBe(SYSVAR_CLOCK_ID);
    expect((calls[0].params[1] as { encoding: string }).encoding).toBe("base64");
  });

  function upgradeableProgramAccounts(options: { authority: string | null }): Record<string, Uint8Array> {
    const programDataAddress = deriveProgramDataAddress(PROGRAM_ID);
    const programAccount = new Uint8Array(36);
    programAccount.set([2, 0, 0, 0], 0);
    programAccount.set(pubkeyToBytes(programDataAddress), 4);

    const programData = new Uint8Array(45);
    programData.set([3, 0, 0, 0], 0);
    programData.set(encodeU64LE(555n), 4);
    if (options.authority === null) {
      programData[12] = 0;
    } else {
      programData[12] = 1;
      programData.set(pubkeyToBytes(options.authority), 13);
    }
    return { [PROGRAM_ID]: programAccount, [programDataAddress]: programData };
  }

  it("reports immutable mainnet programs and flags live upgrade authorities", async () => {
    const immutable = upgradeableProgramAccounts({ authority: null });
    const rpcImmutable = mockRpc({
      getAccountInfo: (params) => {
        const pubkey = params[0] as string;
        const data = immutable[pubkey];
        return {
          context: { slot: 1 },
          value: data
            ? {
                data: b64(data),
                executable: pubkey === PROGRAM_ID,
                lamports: 1,
                owner: pubkey === PROGRAM_ID ? BPF_UPGRADEABLE_LOADER_ID : BPF_UPGRADEABLE_LOADER_ID,
                rentEpoch: 0,
              }
            : null,
        };
      },
    });
    expect(await rpcImmutable.client.inspectProgramImmutability(PROGRAM_ID)).toEqual({
      programId: PROGRAM_ID,
      exists: true,
      executable: true,
      owner: BPF_UPGRADEABLE_LOADER_ID,
      programDataAddress: deriveProgramDataAddress(PROGRAM_ID),
      upgradeAuthority: null,
      isImmutable: true,
    });

    const upgradeable = upgradeableProgramAccounts({ authority: MAKER });
    const rpcUpgradeable = mockRpc({
      getAccountInfo: (params) => {
        const pubkey = params[0] as string;
        const data = upgradeable[pubkey];
        return {
          context: { slot: 1 },
          value: data
            ? {
                data: b64(data),
                executable: pubkey === PROGRAM_ID,
                lamports: 1,
                owner: BPF_UPGRADEABLE_LOADER_ID,
                rentEpoch: 0,
              }
            : null,
        };
      },
    });
    const report = await rpcUpgradeable.client.inspectProgramImmutability(PROGRAM_ID);
    expect(report.upgradeAuthority).toBe(MAKER);
    expect(report.isImmutable).toBe(false);

    const rpcMissing = mockRpc({ getAccountInfo: () => ({ context: { slot: 1 }, value: null }) });
    expect(await rpcMissing.client.inspectProgramImmutability(PROGRAM_ID)).toMatchObject({
      exists: false,
      executable: false,
      isImmutable: false,
    });
  });

  it("rejects truncated ProgramData authorities and non-executable or foreign ProgramData accounts", async () => {
    const programDataAddress = deriveProgramDataAddress(PROGRAM_ID);
    const programAccount = new Uint8Array(36);
    programAccount.set([2, 0, 0, 0], 0);
    programAccount.set(pubkeyToBytes(programDataAddress), 4);

    const clientFor = (options: {
      programExecutable?: boolean;
      programDataOwner?: string;
      programData: Uint8Array;
    }) =>
      mockRpc({
        getAccountInfo: (params) => {
          const pubkey = params[0] as string;
          if (pubkey === PROGRAM_ID) {
            return {
              context: { slot: 1 },
              value: {
                data: b64(programAccount),
                executable: options.programExecutable ?? true,
                lamports: 1,
                owner: BPF_UPGRADEABLE_LOADER_ID,
                rentEpoch: 0,
              },
            };
          }
          if (pubkey === programDataAddress) {
            return {
              context: { slot: 1 },
              value: {
                data: b64(options.programData),
                executable: false,
                lamports: 1,
                owner: options.programDataOwner ?? BPF_UPGRADEABLE_LOADER_ID,
                rentEpoch: 0,
              },
            };
          }
          return { context: { slot: 1 }, value: null };
        },
      }).client;

    for (const length of [20, 44]) {
      const truncated = new Uint8Array(length);
      truncated.set([3, 0, 0, 0], 0);
      truncated[12] = 1;
      const client = clientFor({ programData: truncated });
      const call = client.inspectProgramImmutability(PROGRAM_ID);
      await expect(call).rejects.toBeInstanceOf(SolanaRpcError);
      await expect(
        clientFor({ programData: truncated }).inspectProgramImmutability(PROGRAM_ID),
      ).rejects.toThrow(/upgrade authority pubkey is truncated/);
    }

    const noAuthority = new Uint8Array(45);
    noAuthority.set([3, 0, 0, 0], 0);
    noAuthority[12] = 0;

    const wrongOwner = await clientFor({
      programDataOwner: TAKER,
      programData: noAuthority,
    }).inspectProgramImmutability(PROGRAM_ID);
    expect(wrongOwner).toMatchObject({
      exists: true,
      executable: true,
      owner: BPF_UPGRADEABLE_LOADER_ID,
      upgradeAuthority: null,
      isImmutable: false,
    });

    const notExecutable = await clientFor({
      programExecutable: false,
      programData: noAuthority,
    }).inspectProgramImmutability(PROGRAM_ID);
    expect(notExecutable).toMatchObject({
      exists: true,
      executable: false,
      upgradeAuthority: null,
      isImmutable: false,
    });
  });

  it("handles LoaderV4 deployed/finalized states and fails closed for unknown loader owners", async () => {
    const LOADER_V4_ID = "LoaderV411111111111111111111111111111111111";
    const BPF_LOADER_2_ID = "BPFLoader2111111111111111111111111111111111";
    const loaderV4Data = (status: number): Uint8Array => {
      const data = new Uint8Array(44);
      data.set(encodeU64LE(555n), 0);
      data.set(pubkeyToBytes(MAKER), 8);
      data[40] = status; // 0 = Retracted, 1 = Deployed, 2 = Finalized
      return data;
    };
    const clientFor = (owner: string, data: Uint8Array, executable = true) =>
      mockRpc({
        getAccountInfo: () => ({
          context: { slot: 1 },
          value: {
            data: b64(data),
            executable,
            lamports: 1,
            owner,
            rentEpoch: 0,
          },
        }),
      }).client;

    const deployed = await clientFor(LOADER_V4_ID, loaderV4Data(1)).inspectProgramImmutability(
      PROGRAM_ID,
    );
    expect(deployed).toEqual({
      programId: PROGRAM_ID,
      exists: true,
      executable: true,
      owner: LOADER_V4_ID,
      programDataAddress: null,
      upgradeAuthority: MAKER,
      isImmutable: false,
    });

    const finalized = await clientFor(LOADER_V4_ID, loaderV4Data(2)).inspectProgramImmutability(
      PROGRAM_ID,
    );
    expect(finalized).toEqual({
      programId: PROGRAM_ID,
      exists: true,
      executable: true,
      owner: LOADER_V4_ID,
      programDataAddress: null,
      upgradeAuthority: null,
      isImmutable: true,
    });

    const truncated = await clientFor(
      LOADER_V4_ID,
      loaderV4Data(2).subarray(0, 43),
    ).inspectProgramImmutability(PROGRAM_ID);
    expect(truncated).toMatchObject({
      upgradeAuthority: null,
      isImmutable: false,
    });

    const legacy = await clientFor(BPF_LOADER_2_ID, new Uint8Array(0)).inspectProgramImmutability(
      PROGRAM_ID,
    );
    expect(legacy).toMatchObject({ upgradeAuthority: null, isImmutable: true });

    const unknown = await clientFor(TAKER, new Uint8Array(44)).inspectProgramImmutability(
      PROGRAM_ID,
    );
    expect(unknown).toEqual({
      programId: PROGRAM_ID,
      exists: true,
      executable: true,
      owner: TAKER,
      programDataAddress: null,
      upgradeAuthority: null,
      isImmutable: false,
    });
  });

  it("reads Classic SPL mint decimals and aggregated owner balances", async () => {
    const mintData = new Uint8Array(82);
    mintData.set([0, 0, 0, 0], 0); // mint authority = None
    mintData.set(encodeU64LE(1_000_000_000n), 36);
    mintData[44] = 6;
    mintData[45] = 1;
    mintData.set([0, 0, 0, 0], 46);

    const tokenAccountData = new Uint8Array(165);
    tokenAccountData.set(pubkeyToBytes(MINT), 0);
    tokenAccountData.set(pubkeyToBytes(TAKER), 32);
    tokenAccountData.set(encodeU64LE(250_000n), 64);
    tokenAccountData[108] = 1; // initialized
    const frozenTokenAccountData = tokenAccountData.slice();
    frozenTokenAccountData.set(encodeU64LE(999_999n), 64);
    frozenTokenAccountData[108] = 2; // frozen

    const { client, calls } = mockRpc({
      getAccountInfo: (params) => {
        if (params[0] !== MINT) return { context: { slot: 1 }, value: null };
        return {
          context: { slot: 1 },
          value: { data: b64(mintData), executable: false, lamports: 1, owner: SPL_TOKEN_PROGRAM_ID, rentEpoch: 0 },
        };
      },
      getTokenAccountsByOwner: () => ({
        context: { slot: 1 },
        value: [
          {
            pubkey: deriveAssociatedTokenAddress(TAKER, MINT),
            account: {
              data: b64(tokenAccountData),
              executable: false,
              lamports: 1,
              owner: SPL_TOKEN_PROGRAM_ID,
              rentEpoch: 0,
            },
          },
          {
            // Frozen Classic SPL accounts must never count toward spendable balances.
            pubkey: WITNESS_2,
            account: {
              data: b64(frozenTokenAccountData),
              executable: false,
              lamports: 1,
              owner: SPL_TOKEN_PROGRAM_ID,
              rentEpoch: 0,
            },
          },
          {
            // Token-2022 account must be ignored by the Classic SPL boundary.
            pubkey: deriveAssociatedTokenAddress(MAKER, MINT),
            account: {
              data: b64(tokenAccountData),
              executable: false,
              lamports: 1,
              owner: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
              rentEpoch: 0,
            },
          },
        ],
      }),
    });

    const balance = await client.getSplMintAndBalance(MINT, TAKER);
    expect(balance).toEqual({
      mint: MINT,
      decimals: 6,
      accounts: [
        {
          tokenAccount: deriveAssociatedTokenAddress(TAKER, MINT),
          owner: TAKER,
          mint: MINT,
          amount: 250_000n,
        },
      ],
      totalAmount: 250_000n,
    });
    expect(calls[1].params).toEqual([
      TAKER,
      { mint: MINT },
      { encoding: "base64", commitment: "confirmed" },
    ]);
  });

  it("lists markets with a discriminator memcmp filter and 168-byte dataSlice", async () => {
    const betPda = deriveBetPda(PROGRAM_ID, MAKER, 7n);
    const fullBet = encodeBetAccount({
      bump: 251,
      authBump: 254,
      vaultBump: 253,
      status: "Open",
      finalOutcome: "Void",
      makerClaimed: false,
      takerClaimed: false,
      betSeed: 7n,
      createdSlot: 123n,
      createdAt: 1_760_000_000n,
      maker: MAKER,
      taker: SYS_PROGRAM_ID,
      mint: MINT,
      vault: deriveBetVaultPda(PROGRAM_ID, betPda),
      makerStake: 10n,
      takerStake: 20n,
      acceptDeadline: 100n,
      lockedAt: 0n,
      expiry: 200n,
      resolveDeadline: 300n,
      termsHash: TERMS_HASH,
      makerMutualOutcome: 255,
      makerMutualDeadline: 0n,
      takerMutualOutcome: 255,
      takerMutualDeadline: 0n,
      resolver: sampleResolverInline(),
    });
    const slice = fullBet.subarray(0, 168);
    const { client, calls } = mockRpc({
      getProgramAccounts: () => ({
        value: [
          {
            pubkey: betPda,
            account: {
              data: b64(slice),
              executable: false,
              lamports: 1,
              owner: PROGRAM_ID,
              space: fullBet.length,
            },
          },
        ],
      }),
    });

    const markets = await client.listRecentMarkets(PROGRAM_ID, "core");
    expect(markets).toEqual([
      {
        kind: "core",
        address: betPda,
        bump: 251,
        authBump: 254,
        vaultBump: 253,
        status: "Open",
        finalOutcome: "Void",
        makerClaimed: false,
        takerClaimed: false,
        betSeed: 7n,
        createdSlot: 123n,
        createdAt: 1_760_000_000n,
        maker: MAKER,
        taker: SYS_PROGRAM_ID,
        mint: MINT,
        vault: deriveBetVaultPda(PROGRAM_ID, betPda),
      },
    ]);

    const config = calls[0].params[1] as {
      encoding: string;
      filters: Array<{ memcmp: { offset: number; bytes: string } }>;
      dataSlice: { offset: number; length: number };
    };
    expect(config.encoding).toBe("base64");
    expect(config.filters).toEqual([{ memcmp: { offset: 0, bytes: encodeBase58(BET_DISCRIMINATOR) } }]);
    expect(config.dataSlice).toEqual({ offset: 0, length: 168 });
    expect(config).not.toHaveProperty("withContext");

    // Standard Solana JSON-RPC returns getProgramAccounts as a top-level array.
    const arrayRpc = mockRpc({
      getProgramAccounts: () => [
        {
          pubkey: betPda,
          account: {
            data: b64(slice),
            executable: false,
            lamports: 1,
            owner: PROGRAM_ID,
            space: fullBet.length,
          },
        },
      ],
    });
    await expect(arrayRpc.client.listRecentMarkets(PROGRAM_ID, "core")).resolves.toEqual(markets);
  });

  it("returns PoolAccount list summaries and defaults missing pool positions to zero stake", async () => {
    const poolPda = derivePoolPda(PROGRAM_ID, MAKER, 42n);
    const fullPool = encodePoolAccount({
      bump: 255,
      authBump: 252,
      vaultBump: 255,
      status: "Resolved",
      numOutcomes: 2,
      activeOutcomesCount: 2,
      finalOutcome: 1,
      poolSeed: 42n,
      createdSlot: 9n,
      createdAt: 1_760_000_000n,
      creator: MAKER,
      mint: MINT,
      vault: derivePoolVaultPda(PROGRAM_ID, poolPda),
      gateSigner: SYS_PROGRAM_ID,
      bettingCloseTime: 100n,
      expiry: 200n,
      resolveDeadline: 300n,
      maxStakePerUser: 0n,
      totalPool: 30n,
      outcomePools: new Array(32).fill(0n),
      termsHash: TERMS_HASH,
      resolver: sampleResolverInline(),
    });
    const { client } = mockRpc({
      getProgramAccounts: () => ({
        value: [
          {
            pubkey: poolPda,
            account: { data: b64(fullPool.subarray(0, 168)), executable: false, lamports: 1, owner: PROGRAM_ID },
          },
        ],
      }),
      getAccountInfo: () => ({ context: { slot: 1 }, value: null }),
    });
    const pools = await client.listRecentMarkets(PROGRAM_ID, "pool");
    expect(pools).toHaveLength(1);
    expect(pools[0]).toMatchObject({
      kind: "pool",
      address: poolPda,
      status: "Resolved",
      numOutcomes: 2,
      activeOutcomesCount: 2,
      finalOutcome: 1,
      poolSeed: 42n,
      creator: MAKER,
      gateSigner: SYS_PROGRAM_ID,
    });
    expect(await client.getPoolPositionTotalStake(PROGRAM_ID, poolPda, TAKER)).toBe(0n);
  });

  it("verifies owner and canonical PDA when getBetAccount enforces expectedProgramId", async () => {
    const betPda = deriveBetPda(PROGRAM_ID, MAKER, 7n);
    const betForSeed = (betSeed: bigint) =>
      encodeBetAccount({
        bump: 251,
        authBump: 254,
        vaultBump: 253,
        status: "Open",
        finalOutcome: "Void",
        makerClaimed: false,
        takerClaimed: false,
        betSeed,
        createdSlot: 123n,
        createdAt: 1_760_000_000n,
        maker: MAKER,
        taker: SYS_PROGRAM_ID,
        mint: MINT,
        vault: deriveBetVaultPda(PROGRAM_ID, betPda),
        makerStake: 10n,
        takerStake: 20n,
        acceptDeadline: 100n,
        lockedAt: 0n,
        expiry: 200n,
        resolveDeadline: 300n,
        termsHash: TERMS_HASH,
        makerMutualOutcome: 255,
        makerMutualDeadline: 0n,
        takerMutualOutcome: 255,
        takerMutualDeadline: 0n,
        resolver: sampleResolverInline(),
      });

    const clientFor = (owner: string, data: Uint8Array) =>
      mockRpc({
        getAccountInfo: () => ({
          context: { slot: 1 },
          value: {
            data: b64(data),
            executable: false,
            lamports: 1,
            owner,
            rentEpoch: 0,
          },
        }),
      }).client;

    const foreignOwner = clientFor(TAKER, betForSeed(7n));
    await expect(foreignOwner.getBetAccount(betPda, PROGRAM_ID)).rejects.toThrow(SolanaRpcError);
    await expect(foreignOwner.getBetAccount(betPda, PROGRAM_ID)).rejects.toThrow(
      `Account ${betPda} is owned by ${TAKER}, expected OpenBet program ${PROGRAM_ID}`,
    );

    const mismatchedSeed = clientFor(PROGRAM_ID, betForSeed(8n));
    await expect(mismatchedSeed.getBetAccount(betPda, PROGRAM_ID)).rejects.toThrow(
      /canonical PDA/i,
    );

    const legitimate = clientFor(PROGRAM_ID, betForSeed(7n));
    await expect(legitimate.getBetAccount(betPda, PROGRAM_ID)).resolves.toMatchObject({
      maker: MAKER,
      betSeed: 7n,
    });
    // Backward-compatible single-argument read remains decode-only.
    await expect(foreignOwner.getBetAccount(betPda)).resolves.toMatchObject({ betSeed: 7n });
  });

  it("treats pre-funded 0-byte System-owned PDAs as uninitialized but rejects non-empty or foreign accounts", async () => {
    const betPda = deriveBetPda(PROGRAM_ID, MAKER, 7n);
    const poolPda = derivePoolPda(PROGRAM_ID, MAKER, 42n);
    const witnessSetPda = deriveWitnessSetPda(PROGRAM_ID, MAKER, 5n);
    const preFunded = {
      context: { slot: 1 },
      value: {
        data: ["", "base64"],
        executable: false,
        lamports: 890880,
        owner: SYS_PROGRAM_ID,
        rentEpoch: 0,
        space: 0,
      },
    };
    const preFundedClient = mockRpc({ getAccountInfo: () => preFunded }).client;

    expect(await preFundedClient.getBetAccount(betPda, PROGRAM_ID)).toBeNull();
    expect(await preFundedClient.getBetAccount(betPda)).toBeNull();
    expect(await preFundedClient.getPoolAccount(poolPda, PROGRAM_ID)).toBeNull();
    expect(await preFundedClient.getPoolPositionAccount(PROGRAM_ID, poolPda, TAKER)).toBeNull();
    expect(await preFundedClient.getPoolPositionTotalStake(PROGRAM_ID, poolPda, TAKER)).toBe(0n);
    expect(await preFundedClient.getWitnessSetAccount(witnessSetPda, PROGRAM_ID)).toBeNull();
    expect(await preFundedClient.getVoteTallyAccount(PROGRAM_ID, betPda, 1)).toBeNull();

    const nonEmptySystem = mockRpc({
      getAccountInfo: () => ({
        context: { slot: 1 },
        value: {
          data: b64(new Uint8Array([1])),
          executable: false,
          lamports: 890880,
          owner: SYS_PROGRAM_ID,
          rentEpoch: 0,
          space: 1,
        },
      }),
    }).client;
    await expect(nonEmptySystem.getBetAccount(betPda, PROGRAM_ID)).rejects.toThrow(SolanaRpcError);
    await expect(nonEmptySystem.getPoolAccount(poolPda, PROGRAM_ID)).rejects.toThrow(SolanaRpcError);
    await expect(
      nonEmptySystem.getPoolPositionAccount(PROGRAM_ID, poolPda, TAKER),
    ).rejects.toThrow(SolanaRpcError);
    await expect(
      nonEmptySystem.getPoolPositionTotalStake(PROGRAM_ID, poolPda, TAKER),
    ).rejects.toThrow(SolanaRpcError);
    await expect(nonEmptySystem.getWitnessSetAccount(witnessSetPda, PROGRAM_ID)).rejects.toThrow(
      SolanaRpcError,
    );
    await expect(nonEmptySystem.getVoteTallyAccount(PROGRAM_ID, betPda, 1)).rejects.toThrow(
      SolanaRpcError,
    );

    const foreignProgram = mockRpc({
      getAccountInfo: () => ({
        context: { slot: 1 },
        value: {
          data: b64(new Uint8Array(64)),
          executable: false,
          lamports: 890880,
          owner: TAKER,
          rentEpoch: 0,
          space: 64,
        },
      }),
    }).client;
    await expect(foreignProgram.getBetAccount(betPda, PROGRAM_ID)).rejects.toThrow(SolanaRpcError);
    await expect(foreignProgram.getPoolAccount(poolPda, PROGRAM_ID)).rejects.toThrow(SolanaRpcError);
    await expect(
      foreignProgram.getPoolPositionAccount(PROGRAM_ID, poolPda, TAKER),
    ).rejects.toThrow(SolanaRpcError);
    await expect(foreignProgram.getWitnessSetAccount(witnessSetPda, PROGRAM_ID)).rejects.toThrow(
      SolanaRpcError,
    );
    await expect(foreignProgram.getVoteTallyAccount(PROGRAM_ID, betPda, 1)).rejects.toThrow(
      SolanaRpcError,
    );
  });

  it("confirms transactions and surfaces blockhash expiry without re-signing", async () => {
    const blockhash = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn";
    const { client } = mockRpc({
      sendTransaction: () => "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW",
      getSignatureStatuses: () => ({
        context: { slot: 10 },
        value: [{ slot: 10, confirmations: null, err: null, confirmationStatus: "confirmed" }],
      }),
      getBlockHeight: () => 100,
    });
    const confirmed = await client.sendAndConfirmWithBlockhashExpiry({
      transaction: new Uint8Array([1, 2, 3]),
      lastValidBlockHeight: 150,
      pollIntervalMs: 1,
    });
    expect(confirmed).toEqual({
      signature: "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW",
      confirmationStatus: "confirmed",
      slot: 10,
    });

    const expired = mockRpc({
      sendTransaction: () => "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn",
      getSignatureStatuses: () => ({ context: { slot: 10 }, value: [null] }),
      getBlockHeight: () => 151,
    });
    await expect(
      expired.client.sendAndConfirmWithBlockhashExpiry({
        transaction: bytesToBase64(new Uint8Array([9])),
        lastValidBlockHeight: 150,
        pollIntervalMs: 1,
      }),
    ).rejects.toThrow(SolanaBlockhashExpiredError);
    await expect(
      expired.client.sendAndConfirmWithBlockhashExpiry({
        transaction: bytesToBase64(new Uint8Array([9])),
        lastValidBlockHeight: 150,
        pollIntervalMs: 1,
      }),
    ).rejects.toThrow(/PoolPositionAccount.total_stake/);
    expect(expired.calls.filter((call) => call.method === "sendTransaction")).toHaveLength(2);

    const failed = mockRpc({
      sendTransaction: () => blockhash,
      getSignatureStatuses: () => ({
        context: { slot: 10 },
        value: [{ slot: 10, confirmations: 1, err: { InstructionError: [0, { Custom: 14 }] }, confirmationStatus: "confirmed" }],
      }),
      getBlockHeight: () => 100,
    });
    await expect(
      failed.client.sendAndConfirmWithBlockhashExpiry({
        transaction: new Uint8Array([1]),
        lastValidBlockHeight: 200,
        pollIntervalMs: 1,
      }),
    ).rejects.toThrow(SolanaTransactionError);

    // A transaction already confirmed (but not yet finalized) must not be
    // reported as blockhash-expired while it climbs to `finalized`.
    let statusCalls = 0;
    const finalizing = mockRpc({
      sendTransaction: () => blockhash,
      getSignatureStatuses: () => {
        statusCalls += 1;
        return {
          context: { slot: 12 },
          value: [
            {
              slot: 12,
              confirmations: 3,
              err: null,
              confirmationStatus: statusCalls === 1 ? "confirmed" : "finalized",
            },
          ],
        };
      },
      getBlockHeight: () => 999,
    });
    const finalized = await finalizing.client.sendAndConfirmWithBlockhashExpiry({
      transaction: new Uint8Array([1]),
      lastValidBlockHeight: 150,
      commitment: "finalized",
      pollIntervalMs: 1,
    });
    expect(finalized.confirmationStatus).toBe("finalized");
    expect(statusCalls).toBe(2);
  });

  it("surfaces JSON-RPC errors with their code and message", async () => {
    const { client } = mockRpc({});
    await expect(client.getGenesisHash()).rejects.toThrow(/-32601/);
    await expect(client.getAccountInfo("not-a-pubkey")).rejects.toThrow(/valid 32-byte Base58/);
  });
});

describe("injected Solana wallet helpers", () => {
  it("detects Phantom, Solflare, Backpack and generic injected providers", () => {
    const connect = async () => ({});
    const disconnect = async () => {};
    const phantom = { connect, disconnect, isPhantom: true };
    const solflare = { connect, disconnect, isSolflare: true };
    const backpack = { connect, disconnect, isBackpack: true };
    expect(detectSolanaWallets({ phantom: { solana: phantom }, solflare })).toEqual([
      { id: "phantom", name: "Phantom", provider: phantom },
      { id: "solflare", name: "Solflare", provider: solflare },
    ]);
    expect(detectSolanaWallets({ backpack: { solana: backpack } })[0].id).toBe("backpack");
    expect(detectSolanaWallets({ solana: phantom })[0].id).toBe("injected");
    expect(detectSolanaWallets({})).toEqual([]);
  });

  it("connects and signs messages through an injected provider", async () => {
    const signer = keypair(91);
    const provider = {
      publicKey: null as { toBase58(): string } | null,
      async connect() {
        this.publicKey = { toBase58: () => signer.pubkey };
        return { publicKey: this.publicKey };
      },
      async disconnect() {},
      async signMessage(message: Uint8Array) {
        return { signature: signSolanaOffchainMessage(signer.secretKey, new TextDecoder().decode(message)) };
      },
    };
    const { connectSolanaWallet, disconnectSolanaWallet } = await import("../solana/wallet");
    await expect(connectSolanaWallet(provider)).resolves.toBe(signer.pubkey);
    const signed = await signSolanaMessage(provider, "OpenBet Solana v1 - WitnessVote");
    expect(signed.publicKey).toBe(signer.pubkey);
    expect(signed.signature).toHaveLength(64);
    expect(
      verifySolanaOffchainSignature(signer.pubkey, "OpenBet Solana v1 - WitnessVote", signed.signatureBase58),
    ).toBe(true);
    await expect(disconnectSolanaWallet(provider)).resolves.toBeUndefined();
  });

  it("wraps unsigned packets in a VersionedTransaction-compatible legacy adapter", () => {
    const message = new Uint8Array([0, 1, 0, 2, 9, 9, 9]);
    const packet = serializeLegacyTransactionPacket(message, [
      new Uint8Array(64),
      new Uint8Array(64),
    ]);
    const adapter = createLegacyWalletTransactionAdapter(packet, 2);
    expect(adapter.version).toBe("legacy");
    expect(adapter.signatures).toHaveLength(2);
    expect(adapter.signatures.every((signature) => signature.length === 64)).toBe(true);
    expect(Array.from(adapter.serialize())).toEqual(Array.from(packet));
    const copy = adapter.serialize();
    copy[0] = 9;
    expect(Array.from(adapter.serialize())).toEqual(Array.from(packet));
    expect(Array.from(packet)).toEqual(
      Array.from(
        serializeLegacyTransactionPacket(message, [new Uint8Array(64), new Uint8Array(64)]),
      ),
    );

    expect(() => createLegacyWalletTransactionAdapter(new Uint8Array(0))).toThrow(SolanaWalletError);
    expect(
      () => createLegacyWalletTransactionAdapter(new Uint8Array(PACKET_DATA_SIZE + 1)),
    ).toThrow(SolanaWalletError);
    expect(() => createLegacyWalletTransactionAdapter(packet, 1)).toThrow(
      /declares 2 signatures/,
    );
    expect(() =>
      createLegacyWalletTransactionAdapter(
        serializeLegacyTransactionPacket(new Uint8Array(0), [new Uint8Array(64)]),
      ),
    ).toThrow(/serialized message/);
  });

  it("serializes wallet-signed packets when signTransaction mutates signatures in place", async () => {
    const message = new Uint8Array([0, 1, 0, 3, 7, 8, 9]);
    const unsigned = serializeLegacyTransactionPacket(message, [new Uint8Array(64)]);
    const walletSignature = new Uint8Array(64).fill(0x5a);
    const seen: { adapter: LegacyWalletTransactionAdapter | null } = { adapter: null };
    const signed = await signLegacyTransactionPacket(
      {
        async connect() {
          return {};
        },
        async disconnect() {},
        async signTransaction(transaction: unknown) {
          const adapter = transaction as LegacyWalletTransactionAdapter;
          seen.adapter = adapter;
          adapter.signatures[0].set(walletSignature);
          return adapter;
        },
      },
      unsigned,
      1,
    );
    expect(signed).toEqual(serializeLegacyTransactionPacket(message, [walletSignature]));
    expect(seen.adapter?.signatures).toHaveLength(1);
    expect(Array.from(seen.adapter?.signatures[0] ?? [])).toEqual(Array.from(walletSignature));
    // The original unsigned packet is not mutated.
    expect(Array.from(unsigned)).toEqual(
      Array.from(serializeLegacyTransactionPacket(message, [new Uint8Array(64)])),
    );
  });

  it("extracts signed transaction packets from each wallet response shape", async () => {
    const message = new Uint8Array([1, 2, 3, 4]);
    const unsigned = serializeLegacyTransactionPacket(message, [new Uint8Array(64)]);
    const signed = new Uint8Array([9, 9, 9, 9]);
    const seen: { current: LegacyWalletTransactionAdapter | null } = { current: null };
    const providerFor = (response: unknown) => ({
      async connect() {
        return {};
      },
      async disconnect() {},
      async signTransaction(transaction: unknown) {
        seen.current = transaction as LegacyWalletTransactionAdapter;
        return response;
      },
    });

    await expect(signLegacyTransactionPacket(providerFor(signed), unsigned)).resolves.toBe(signed);
    expect(seen.current?.version).toBe("legacy");
    expect(seen.current?.signatures).toHaveLength(1);
    expect(Array.from(seen.current?.serialize() ?? [])).toEqual(Array.from(unsigned));

    await expect(
      signLegacyTransactionPacket(providerFor({ serialize: () => signed }), unsigned),
    ).resolves.toBe(signed);
    await expect(
      signLegacyTransactionPacket(providerFor({ rawTransaction: signed }), unsigned),
    ).resolves.toBe(signed);
    await expect(
      signLegacyTransactionPacket(providerFor({ mystery: true }), unsigned),
    ).rejects.toThrow(/unsupported signed transaction payload/);
    await expect(
      signLegacyTransactionPacket(providerFor(new Uint8Array(0)), unsigned),
    ).rejects.toThrow(/invalid size/);
  });

  it("wraps raw Uint8Array packets for signAndSendTransaction providers", async () => {
    const message = new Uint8Array([5, 6, 7, 8]);
    const packet = serializeLegacyTransactionPacket(message, [new Uint8Array(64)]);
    const seen: { current: LegacyWalletTransactionAdapter | null } = { current: null };
    const signatureBytes = new Uint8Array(64).fill(3);
    const signature = await signAndSendSolanaTransaction(
      {
        async connect() {
          return {};
        },
        async disconnect() {},
        async signAndSendTransaction(transaction: unknown) {
          seen.current = transaction as LegacyWalletTransactionAdapter;
          return { signature: signatureBytes };
        },
      },
      packet,
    );
    expect(seen.current?.version).toBe("legacy");
    expect(seen.current?.signatures).toHaveLength(1);
    expect(Array.from(seen.current?.serialize() ?? [])).toEqual(Array.from(packet));
    expect(signature).toBe(encodeBase58(signatureBytes));
  });

  it("validates { signature } payloads consistently with top-level string returns", async () => {
    const providerFor = (raw: string | Uint8Array) => ({
      async connect() {
        return {};
      },
      async disconnect() {},
      async signAndSendTransaction(_transaction: unknown, _options?: unknown) {
        return { signature: raw };
      },
    });
    const validSignature = encodeBase58(new Uint8Array(64).fill(6));

    await expect(
      signAndSendSolanaTransaction(providerFor("bad!"), {}),
    ).rejects.toBeInstanceOf(SolanaWalletError);
    await expect(
      signAndSendSolanaTransaction(providerFor("bad!"), {}),
    ).rejects.toThrow(/malformed Base58 signature/);
    await expect(
      signAndSendSolanaTransaction(providerFor(new Uint8Array(1)), {}),
    ).rejects.toThrow(/64 bytes/);
    await expect(
      signAndSendSolanaTransaction(providerFor(validSignature), {}),
    ).resolves.toBe(validSignature);
    await expect(
      signAndSendSolanaTransaction(providerFor(new Uint8Array(64).fill(6)), {}),
    ).resolves.toBe(validSignature);
  });
});

describe("Pyth price formatting bounds", () => {
  it("formats extreme exponents in O(1) without BigInt blowup", () => {
    expect(formatPythPrice(1000n, 2147483647)).toBe("1000e+2147483647");
    expect(formatPythPrice(1000n, -2147483648)).toBe("1000e-2147483648");
    expect(formatPythPrice(1000n, 50_000_000)).toBe("1000e+50000000");
    expect(formatPythPrice(0n, 2147483647)).toBe("0");
    expect(formatPythPrice(-1000n, 2147483647)).toBe("-1000e+2147483647");
    expect(formatPythPrice(1000n, 2)).toBe("100000");
  });
});
