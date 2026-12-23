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
  CLOSED_MARKET_DISCRIMINATOR,
  CLOSED_MARKET_TOMBSTONE_LEN,
  COMPUTE_BUDGET_PROGRAM_ID,
  MARKET_KIND_CODES,
  OBCLOSED_DISCRIMINATOR,
  ORDER_ACCOUNT_FIXED_LEN,
  ORDER_ACCOUNT_LEN,
  ORDER_AUTH_SEED,
  ORDER_DISCRIMINATOR,
  ORDER_FILL_ACCOUNT_LEN,
  ORDER_FILL_DISCRIMINATOR,
  ORDER_FILL_SEED,
  ORDER_SEED,
  ORDER_STATUS_CODES,
  ORDER_VAULT_SEED,
  POOL_ACCOUNT_CLAIM_TAIL_OFFSET,
  POOL_ACCOUNT_LEN,
  POOL_ACCOUNT_V1_1_LEN,
  POOL_DISCRIMINATOR,
  POOL_POSITION_DISCRIMINATOR,
  TOMBSTONE_ACCOUNT_LEN,
  VOTE_TALLY_DISCRIMINATOR,
  buildCancelOrderInstruction,
  buildClaimOrderInstruction,
  buildCloseBetInstruction,
  buildCloseOrderFillInstruction,
  buildCloseOrderInstruction,
  buildClosePoolInstruction,
  buildCreateOrderInstruction,
  buildFillOrderInstruction,
  buildResolveOrderInstruction,
  buildSetComputeUnitLimitInstruction,
  buildSetComputeUnitPriceInstruction,
  buildTriggerTimeoutVoidOrderInstruction,
  buildVoidUnmatchedOrderInstruction,
  buildWithdrawUnmatchedOrderInstruction,
  computeSolanaOrderFillerPayout,
  computeSolanaOrderMakerPayout,
  decodeClosedMarketTombstone,
  decodeOrderAccount,
  decodeOrderFillAccount,
  deriveOrderAuthPda,
  deriveOrderFillPda,
  deriveOrderPda,
  deriveOrderVaultPda,
  encodeCancelOrderData,
  encodeClaimOrderData,
  encodeCloseBetData,
  encodeCloseOrderData,
  encodeCloseOrderFillData,
  encodeClosePoolData,
  encodeCreateOrderData,
  encodeFillOrderData,
  encodeOrderAccount,
  encodeOrderFillAccount,
  encodeResolveOrderData,
  encodeTriggerTimeoutVoidOrderData,
  encodeVoidUnmatchedOrderData,
  encodeWithdrawUnmatchedOrderData,
  fetchMarketTombstone,
  fetchOrderAccount,
  fetchOrderFillAccount,
  formatSolanaOrderInviteMessage,
  isTombstonedMarketData,
  listBetAccounts,
  listOrderAccounts,
  listOrderFillAccountsForFiller,
  listOrderFillAccountsForOrder,
  listPoolAccounts,
  listProgramMarkets,
  orderInviteTicketMessage,
  parseSolanaOrderInviteMessage,
  parseSolanaOrderInviteTicket,
  serializeSolanaOrderInviteTicket,
  signSolanaOrderInviteTicket,
  verifySolanaOrderInviteTicket,
  buildAcceptBetInstruction,
  buildAppendWitnessesInstruction,
  buildApproveMutualResolveBetInstruction,
  buildArbitrateOptimisticOutcomeInstruction,
  buildCancelBetInstruction,
  buildChallengeOptimisticOutcomeInstruction,
  buildClaimBetInstruction,
  buildClaimOptimisticBondInstruction,
  buildClaimPoolInstruction,
  buildCloseClaimedPositionInstruction,
  buildCloseOptimisticStateInstruction,
  buildCloseOptimisticTallyInstruction,
  buildCloseVoteTallyInstruction,
  buildCreateAssociatedTokenAccountIdempotentInstruction,
  buildCreateBetInstruction,
  buildCreatePoolInstruction,
  buildEd25519VerifyInstruction,
  buildFreezeWitnessSetInstruction,
  buildInitWitnessSetInstruction,
  buildMutualResolveBetInstruction,
  buildPlaceBetInstruction,
  buildProposeOptimisticOutcomeInstruction,
  buildRecordArbitrateVotesInstruction,
  buildRecordWitnessVotesInstruction,
  buildResolveBetInstruction,
  buildResolvePoolInstruction,
  buildSplCloseAccountInstruction,
  buildSplSyncNativeInstruction,
  buildSystemTransferInstruction,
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
  decodeOptimisticStateAccount,
  decodeOptimisticTallyAccount,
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
  deriveOptimisticAuthPda,
  deriveOptimisticStatePda,
  deriveOptimisticTallyPda,
  deriveOptimisticVaultPda,
  derivePoolAuthPda,
  derivePoolPda,
  derivePoolVaultPda,
  derivePositionPda,
  deriveProgramDataAddress,
  derivePythPushFeedShardPda,
  deriveTallyPda,
  deriveWitnessSetPda,
  DEFAULT_PYTH_HERMES_URL,
  discoverOnChainPythPriceUpdates,
  ED25519_PROGRAM_ID,
  encodeBase58,
  encodeBetAccount,
  encodeI32LE,
  encodeI64LE,
  encodeOpenBetInstruction,
  encodeOptimisticConfig,
  encodeOptimisticStateAccount,
  encodeOptimisticTallyAccount,
  encodePoolAccount,
  encodePoolPositionAccount,
  encodeShortVec,
  encodeU64LE,
  encodeVoteTallyAccount,
  encodeWitnessSetAccount,
  extractSolanaOpenBetErrorCode,
  fetchHermesLatestPriceUpdate,
  fetchHermesTimestampPriceUpdate,
  findProgramAddressSync,
  formatSolanaArbitrateVoteMessage,
  formatSolanaMutualResolveMessage,
  formatSolanaPoolInviteMessage,
  formatSolanaWitnessVoteMessage,
  getOpenBetSolanaErrorName,
  HermesError,
  hexToBytes,
  isNativeSolMint,
  isValidExpiryCrossingAnchor,
  isTouchConditionMet,
  arbitrateVoteTicketMessage,
  assembleTransactionWithOptionalEd25519,
  MAX_WITNESSES_PER_BATCH_TX,
  OPENBET_INSTRUCTION_CODES,
  OPENBET_SOLANA_ERROR_NAMES,
  OPTIMISTIC_STATE_ACCOUNT_LEN,
  OPTIMISTIC_STATE_DISCRIMINATOR,
  OPTIMISTIC_TALLY_ACCOUNT_LEN,
  OPTIMISTIC_TALLY_DISCRIMINATOR,
  PACKET_DATA_SIZE,
  parseSolanaArbitrateVoteMessage,
  parseSolanaArbitrateVoteTicket,
  parseSolanaMutualResolveMessage,
  parseSolanaMutualSignatureTicket,
  parseSolanaPoolInviteMessage,
  parseSolanaPoolInviteTicket,
  parseSolanaPubkey,
  parseSolanaWitnessVoteMessage,
  parseSolanaWitnessVoteTicket,
  planWsolClaimInstructions,
  planWsolFundingInstructions,
  PRICE_UPDATE_V2_DISCRIMINATOR,
  pubkeyToBytes,
  PYTH_PUSH_ORACLE_PROGRAM_ID,
  PYTH_RECEIVER_PROGRAM_ID,
  resolveExpiryOutcome,
  selectBestPythAccountForMarket,
  serializeLegacyTransactionPacket,
  serializeSolanaArbitrateVoteTicket,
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
  SPL_TOKEN_PROGRAM_ID,
  SYS_PROGRAM_ID,
  SYSTEM_ACCOUNT_RENT_EXEMPT_MINIMUM,
  SYSVAR_CLOCK_ID,
  SYSVAR_INSTRUCTIONS_ID,
  SYSVAR_RENT_ID,
  TOKEN_ACCOUNT_RENT_ESTIMATE,
  verifySolanaArbitrateVoteTicket,
  verifySolanaOffchainSignature,
  verifySolanaWitnessVoteTicket,
  witnessVoteTicketMessage,
  WSOL_DECIMALS,
  WSOL_MINT,
  type DiscoveredPythPriceUpdate,
  type OpenBetInstruction,
  type OptimisticConfig,
  type OptimisticStateAccountData,
  type OptimisticTallyAccountData,
  type PythDiscoveryRpcClient,
  type ResolverSpec,
  type SolanaArbitrateVoteTicket,
  type SolanaClosableChildAccount,
  type SolanaOrderInviteTicket,
  type SolanaProgramMarkets,
  type SolanaRpcAccountInfo,
  type SolanaUserPositionsAndDuties,
  type SolanaWitnessVoteTicket,
  type OrderAccountData,
  type OrderFillAccountData,
  utf8ToBytes,
} from "../solana/index";
import {
  classifyPythFeed,
  getSolanaRpcUrl,
  isLegacySolanaProgram,
  KNOWN_PYTH_PRICE_FEEDS,
  PYTH_SOLANA_RECEIVER_PROGRAM_ID,
  resolveSolanaDeployment,
  verifySolanaProgram,
} from "../config/solana";
import {
  buildSolanaMobileDeepLink,
  createLegacyWalletTransactionAdapter,
  createWalletStandardProviderAdapter,
  detectSolanaWallets,
  isWalletStandardWallet,
  signAndSendSolanaTransaction,
  signLegacyTransactionPacket,
  signSolanaMessage,
  SolanaWalletError,
  subscribeSolanaWallets,
  type LegacyWalletTransactionAdapter,
  type WalletStandardAccount,
  type WalletStandardWallet,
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

  it("derives all four optimistic PDAs from the documented seeds", () => {
    const market = deriveBetPda(PROGRAM_ID, MAKER, 7n);
    const state = findProgramAddressSync(
      [utf8ToBytes("optimistic"), pubkeyToBytes(market)],
      PROGRAM_ID,
    );
    const auth = findProgramAddressSync(
      [utf8ToBytes("optimistic_auth"), pubkeyToBytes(market)],
      PROGRAM_ID,
    );
    const vault = findProgramAddressSync(
      [utf8ToBytes("optimistic_vault"), pubkeyToBytes(market)],
      PROGRAM_ID,
    );
    const tally = findProgramAddressSync(
      [utf8ToBytes("opt_tally"), pubkeyToBytes(market), new Uint8Array([1, 0])],
      PROGRAM_ID,
    );
    expect(deriveOptimisticStatePda(PROGRAM_ID, market)).toBe(state.address);
    expect(deriveOptimisticAuthPda(PROGRAM_ID, market)).toBe(auth.address);
    expect(deriveOptimisticVaultPda(PROGRAM_ID, market)).toBe(vault.address);
    expect(deriveOptimisticTallyPda(PROGRAM_ID, market, 1, false)).toBe(tally.address);
    expect(deriveOptimisticTallyPda(PROGRAM_ID, market, 1, true)).not.toBe(tally.address);
    expect(deriveOptimisticTallyPda(PROGRAM_ID, market, 2, false)).not.toBe(tally.address);
    expect(() => deriveOptimisticTallyPda(PROGRAM_ID, market, 256, false)).toThrow(/u8/);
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

function sampleOptimisticConfig(overrides: Partial<OptimisticConfig> = {}): OptimisticConfig {
  return {
    bondAmount: 500n,
    challengeWindow: 3_600n,
    settlementBuffer: 3_600n,
    arbiters: { kind: "Inline", arbiters: [MAKER, WITNESS_2, WITNESS_3] },
    arbiterThreshold: 2,
    allowEarlyPropose: true,
    forbidStakedArbiter: true,
    ...overrides,
  };
}

function sampleResolverOptimistic(overrides: Partial<OptimisticConfig> = {}): ResolverSpec {
  return { kind: "OptimisticBond", config: sampleOptimisticConfig(overrides) };
}

describe("solana account codecs", () => {
  it("round-trips all five account layouts with every ResolverSpec variant", () => {
    const betPda = deriveBetPda(PROGRAM_ID, MAKER, 7n);
    for (const resolver of [
      sampleResolverInline(),
      sampleResolverSet(),
      sampleResolverPyth(),
      sampleResolverOptimistic(),
    ]) {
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
    expect(encodedPool).toHaveLength(1023);
    expect(decodePoolAccount(encodedPool)).toEqual({ ...pool, claimedEligibleStake: 0n });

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

  it("round-trips OptimisticStateAccount and OptimisticTallyAccount", () => {
    const market = deriveBetPda(PROGRAM_ID, MAKER, 7n);
    const state: OptimisticStateAccountData = {
      bump: 253,
      authBump: 254,
      vaultBump: 255,
      marketKind: "Core",
      status: "Challenged",
      proposedOutcome: 1,
      finalOutcome: 2,
      refundBothBonds: false,
      proposerClaimed: false,
      challengerClaimed: false,
      reserved: 0,
      market,
      proposer: MAKER,
      challenger: TAKER,
      bondAmount: 500n,
      proposedAt: 1_000_100n,
      challengeDeadline: 1_003_700n,
    };
    const encodedState = encodeOptimisticStateAccount(state);
    expect(encodedState).toHaveLength(OPTIMISTIC_STATE_ACCOUNT_LEN);
    expect(encodedState.length).toBe(139);
    expect(encodedState.subarray(0, 8)).toEqual(OPTIMISTIC_STATE_DISCRIMINATOR);
    expect(decodeOptimisticStateAccount(encodedState)).toEqual(state);
    expect(() => decodeOptimisticStateAccount(encodedState.subarray(0, 100))).toThrow(/Truncated/);
    const wrongStateDisc = new Uint8Array(encodedState);
    wrongStateDisc[0] = 0;
    expect(() => decodeOptimisticStateAccount(wrongStateDisc)).toThrow(/discriminator/i);

    const tally: OptimisticTallyAccountData = {
      bump: 252,
      marketKind: "Core",
      rulingOutcome: 1,
      refundBothBonds: true,
      payer: MAKER,
      market,
      seenMask: 0b101,
    };
    const encodedTally = encodeOptimisticTallyAccount(tally);
    expect(encodedTally).toHaveLength(OPTIMISTIC_TALLY_ACCOUNT_LEN);
    expect(encodedTally.length).toBe(80);
    expect(encodedTally.subarray(0, 8)).toEqual(OPTIMISTIC_TALLY_DISCRIMINATOR);
    expect(decodeOptimisticTallyAccount(encodedTally)).toEqual(tally);
    expect(() => decodeOptimisticTallyAccount(encodedTally.subarray(0, 40))).toThrow(
      /Truncated/,
    );
    const wrongTallyDisc = new Uint8Array(encodedTally);
    wrongTallyDisc[0] = 0;
    expect(() => decodeOptimisticTallyAccount(wrongTallyDisc)).toThrow(/discriminator/i);
  });

  it("validates OptimisticConfig invariants byte-precisely", () => {
    const inline = encodeOptimisticConfig(sampleOptimisticConfig());
    expect(inline).toHaveLength(128);
    expect(bytesToHex(inline.subarray(0, 8))).toBe("f401000000000000");
    expect(inline[24]).toBe(0);
    expect(inline[25]).toBe(3); // inline vector length u32 LE
    const set = encodeOptimisticConfig(
      sampleOptimisticConfig({
        challengeWindow: 7_200n,
        arbiters: {
          kind: "Set",
          witnessSet: deriveWitnessSetPda(PROGRAM_ID, MAKER, 1n),
          witnessCount: 3,
        },
        allowEarlyPropose: false,
        forbidStakedArbiter: false,
      }),
    );
    expect(set).toHaveLength(61);
    expect(set[24]).toBe(1);

    const maxU64 = (1n << 64n) - 1n;
    const maxI64 = (1n << 63n) - 1n;
    expect(() => encodeOptimisticConfig(sampleOptimisticConfig({ bondAmount: 0n }))).toThrow(
      /bondAmount/,
    );
    expect(() =>
      encodeOptimisticConfig(sampleOptimisticConfig({ bondAmount: maxU64 / 2n + 1n })),
    ).toThrow(/bondAmount/);
    expect(() =>
      encodeOptimisticConfig(
        sampleOptimisticConfig({ bondAmount: maxU64 / 2n, arbiterThreshold: 2 }),
      ),
    ).not.toThrow();
    expect(() =>
      encodeOptimisticConfig(sampleOptimisticConfig({ challengeWindow: 3_599n })),
    ).toThrow(/challengeWindow/);
    expect(() =>
      encodeOptimisticConfig(sampleOptimisticConfig({ settlementBuffer: 3_599n })),
    ).toThrow(/settlementBuffer/);
    expect(() =>
      encodeOptimisticConfig(sampleOptimisticConfig({ challengeWindow: maxI64 + 1n })),
    ).toThrow(/challengeWindow/);
    expect(() =>
      encodeOptimisticConfig(sampleOptimisticConfig({ settlementBuffer: maxI64 + 1n })),
    ).toThrow(/settlementBuffer/);
    expect(() =>
      encodeOptimisticConfig(
        sampleOptimisticConfig({ arbiters: { kind: "Inline", arbiters: [] } }),
      ),
    ).toThrow(/between 1 and 12/);
    expect(() =>
      encodeOptimisticConfig(
        sampleOptimisticConfig({
          arbiters: {
            kind: "Inline",
            arbiters: Array.from({ length: 13 }, (_, index) => deriveBetPda(PROGRAM_ID, MAKER, BigInt(index + 1))),
          },
        }),
      ),
    ).toThrow(/between 1 and 12/);
    expect(() =>
      encodeOptimisticConfig(
        sampleOptimisticConfig({ arbiters: { kind: "Inline", arbiters: [MAKER, MAKER] } }),
      ),
    ).toThrow(/duplicate/i);
    expect(() =>
      encodeOptimisticConfig(
        sampleOptimisticConfig({
          arbiters: { kind: "Set", witnessSet: MAKER, witnessCount: 0 },
          arbiterThreshold: 1,
        }),
      ),
    ).toThrow(/witnessCount/);
    expect(() =>
      encodeOptimisticConfig(
        sampleOptimisticConfig({
          arbiters: { kind: "Set", witnessSet: MAKER, witnessCount: 33 },
          arbiterThreshold: 1,
        }),
      ),
    ).toThrow(/witnessCount/);
    expect(() =>
      encodeOptimisticConfig(sampleOptimisticConfig({ arbiterThreshold: 0 })),
    ).toThrow(/arbiterThreshold/);
    expect(() =>
      encodeOptimisticConfig(sampleOptimisticConfig({ arbiterThreshold: 4 })),
    ).toThrow(/arbiterThreshold/);
    expect(() =>
      encodeOpenBetInstruction({
        name: "CreateBet",
        betSeed: 1n,
        designatedTaker: TAKER,
        makerStake: 1n,
        takerStake: 1n,
        acceptDeadline: 10n,
        expiry: 100n,
        resolveDeadline: 7_299n,
        termsHash: TERMS_HASH,
        resolver: sampleResolverOptimistic(),
      }),
    ).toThrow(/resolveDeadline/);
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
        prevPublishTime: 0n,
        publishTime: expiry,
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
  it("assigns tags 0..=38 in declaration order", () => {
    expect(Object.values(OPENBET_INSTRUCTION_CODES)).toEqual(
      Array.from({ length: 39 }, (_, index) => index),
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

  it("encodes optimistic instruction tags 20..=26 with exact Borsh payloads", () => {
    const cases: Array<[OpenBetInstruction, number[]]> = [
      [
        { name: "ProposeOptimisticOutcome", marketKind: "Core", outcome: 1 },
        [20, 1, 1],
      ],
      [
        { name: "ChallengeOptimisticOutcome", marketKind: "Pool" },
        [21, 2],
      ],
      [
        {
          name: "RecordArbitrateVotes",
          marketKind: "Core",
          rulingOutcome: 1,
          refundBothBonds: false,
          ed25519IxIndex: 0,
        },
        [22, 1, 1, 0, 1, 0],
      ],
      [
        {
          name: "ArbitrateOptimisticOutcome",
          marketKind: "Pool",
          rulingOutcome: 2,
          refundBothBonds: true,
        },
        [23, 2, 2, 1],
      ],
      [{ name: "ClaimOptimisticBond", marketKind: "Core" }, [24, 1]],
      [{ name: "CloseOptimisticState", marketKind: "Core" }, [25, 1]],
      [
        {
          name: "CloseOptimisticTally",
          marketKind: "Pool",
          rulingOutcome: 3,
          refundBothBonds: true,
        },
        [26, 2, 3, 1],
      ],
    ];
    for (const [instruction, expected] of cases) {
      expect(Array.from(encodeOpenBetInstruction(instruction)), instruction.name).toEqual(expected);
    }
    const noEd25519 = encodeOpenBetInstruction({
      name: "RecordArbitrateVotes",
      marketKind: "Core",
      rulingOutcome: 1,
      refundBothBonds: true,
      ed25519IxIndex: null,
    });
    expect(Array.from(noEd25519)).toEqual([22, 1, 1, 1, 0]);
    expect(() =>
      encodeOpenBetInstruction({
        name: "RecordArbitrateVotes",
        marketKind: "Core",
        rulingOutcome: 1,
        refundBothBonds: false,
        ed25519IxIndex: 256,
      }),
    ).toThrow(/u8/);
    expect(() =>
      encodeOpenBetInstruction({
        name: "ChallengeOptimisticOutcome",
        marketKind: "Unknown" as never,
      }),
    ).toThrow(/marketKind/);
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

    const optimisticWitnessSet = deriveWitnessSetPda(PROGRAM_ID, MAKER, 7n);
    const optimisticSetResolver = {
      kind: "OptimisticBond" as const,
      config: {
        bondAmount: 1_000_000n,
        challengeWindow: 3600n,
        settlementBuffer: 3600n,
        arbiters: {
          kind: "Set" as const,
          witnessSet: optimisticWitnessSet,
          witnessCount: 3,
        },
        arbiterThreshold: 2,
        allowEarlyPropose: false,
        forbidStakedArbiter: true,
      },
    };
    const optimisticCreateBet = buildCreateBetInstruction({
      programId: PROGRAM_ID,
      maker: MAKER,
      betPda,
      vaultAuthPda: deriveBetAuthPda(PROGRAM_ID, betPda),
      vaultPda,
      mint: MINT,
      makerTokenAccount: recipient,
      args: {
        betSeed: 7n,
        designatedTaker: SYS_PROGRAM_ID,
        makerStake: 100n,
        takerStake: 100n,
        acceptDeadline: 100n,
        expiry: 200n,
        resolveDeadline: 10_000n,
        termsHash: TERMS_HASH,
        resolver: optimisticSetResolver,
      },
    });
    expect(optimisticCreateBet.keys).toHaveLength(10);
    expect(optimisticCreateBet.keys[9].pubkey).toBe(optimisticWitnessSet);

    const optimisticCreatePool = buildCreatePoolInstruction({
      programId: PROGRAM_ID,
      creator: MAKER,
      poolPda,
      vaultAuthPda: derivePoolAuthPda(PROGRAM_ID, poolPda),
      vaultPda: derivePoolVaultPda(PROGRAM_ID, poolPda),
      mint: MINT,
      witnessSetAccount: optimisticWitnessSet,
      args: {
        poolSeed: 7n,
        gateSigner: SYS_PROGRAM_ID,
        bettingCloseTime: 100n,
        expiry: 200n,
        resolveDeadline: 10_000n,
        numOutcomes: 2,
        maxStakePerUser: 0n,
        termsHash: TERMS_HASH,
        resolver: optimisticSetResolver,
      },
    });
    expect(optimisticCreatePool.keys).toHaveLength(9);
    expect(optimisticCreatePool.keys[8].pubkey).toBe(optimisticWitnessSet);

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

  it("builds optimistic instruction account lists matching the Rust handlers", () => {
    const betPda = deriveBetPda(PROGRAM_ID, MAKER, 1n);
    const optimisticStatePda = deriveOptimisticStatePda(PROGRAM_ID, betPda);
    const optimisticAuthPda = deriveOptimisticAuthPda(PROGRAM_ID, betPda);
    const optimisticVaultPda = deriveOptimisticVaultPda(PROGRAM_ID, betPda);
    const optimisticTallyPda = deriveOptimisticTallyPda(PROGRAM_ID, betPda, 1, false);
    const proposerToken = deriveAssociatedTokenAddress(MAKER, MINT);
    const takerToken = deriveAssociatedTokenAddress(TAKER, MINT);
    const witnessSet = deriveWitnessSetPda(PROGRAM_ID, MAKER, 1n);

    const propose = buildProposeOptimisticOutcomeInstruction({
      programId: PROGRAM_ID,
      proposer: MAKER,
      marketPda: betPda,
      optimisticStatePda,
      optimisticAuthPda,
      optimisticVaultPda,
      mint: MINT,
      proposerTokenAccount: proposerToken,
      args: { marketKind: "Core", outcome: 1 },
    });
    expect(propose.keys.map((key) => [key.pubkey, key.isSigner, key.isWritable])).toEqual([
      [MAKER, true, true],
      [betPda, false, false],
      [optimisticStatePda, false, true],
      [optimisticAuthPda, false, false],
      [optimisticVaultPda, false, true],
      [MINT, false, false],
      [proposerToken, false, true],
      [SPL_TOKEN_PROGRAM_ID, false, false],
      [SYS_PROGRAM_ID, false, false],
      [SYSVAR_RENT_ID, false, false],
    ]);
    expect(Array.from(propose.data)).toEqual([20, 1, 1]);

    const challenge = buildChallengeOptimisticOutcomeInstruction({
      programId: PROGRAM_ID,
      challenger: TAKER,
      marketPda: betPda,
      optimisticStatePda,
      optimisticVaultPda,
      mint: MINT,
      challengerTokenAccount: takerToken,
      args: { marketKind: "Core" },
    });
    expect(challenge.keys.map((key) => [key.pubkey, key.isSigner, key.isWritable])).toEqual([
      [TAKER, true, true],
      [betPda, false, false],
      [optimisticStatePda, false, true],
      [optimisticVaultPda, false, true],
      [MINT, false, false],
      [takerToken, false, true],
      [SPL_TOKEN_PROGRAM_ID, false, false],
    ]);
    expect(Array.from(challenge.data)).toEqual([21, 1]);

    const positionProof = derivePositionPda(PROGRAM_ID, betPda, WITNESS_2);
    const record = buildRecordArbitrateVotesInstruction({
      programId: PROGRAM_ID,
      payer: TAKER,
      marketPda: betPda,
      optimisticStatePda,
      optimisticTallyPda,
      witnessSetAccount: witnessSet,
      directArbiterSigners: [WITNESS_2],
      positionProofAccounts: [positionProof],
      args: {
        marketKind: "Core",
        rulingOutcome: 1,
        refundBothBonds: false,
        ed25519IxIndex: 0,
      },
    });
    expect(record.keys.map((key) => [key.pubkey, key.isSigner, key.isWritable])).toEqual([
      [TAKER, true, true],
      [betPda, false, false],
      [optimisticStatePda, false, false],
      [optimisticTallyPda, false, true],
      [SYS_PROGRAM_ID, false, false],
      [witnessSet, false, false],
      [SYSVAR_INSTRUCTIONS_ID, false, false],
      [WITNESS_2, true, false],
      [positionProof, false, false],
    ]);
    expect(Array.from(record.data)).toEqual([22, 1, 1, 0, 1, 0]);

    const recordDirect = buildRecordArbitrateVotesInstruction({
      programId: PROGRAM_ID,
      payer: TAKER,
      marketPda: betPda,
      optimisticStatePda,
      optimisticTallyPda,
      directArbiterSigners: [WITNESS_2, WITNESS_3],
      args: {
        marketKind: "Core",
        rulingOutcome: 2,
        refundBothBonds: true,
        ed25519IxIndex: null,
      },
    });
    expect(recordDirect.keys.map((key) => key.pubkey)).toEqual([
      TAKER,
      betPda,
      optimisticStatePda,
      optimisticTallyPda,
      SYS_PROGRAM_ID,
      WITNESS_2,
      WITNESS_3,
    ]);
    expect(Array.from(recordDirect.data)).toEqual([22, 1, 2, 1, 0]);

    const arbitrate = buildArbitrateOptimisticOutcomeInstruction({
      programId: PROGRAM_ID,
      marketPda: betPda,
      optimisticStatePda,
      optimisticTallyPda,
      args: { marketKind: "Core", rulingOutcome: 1, refundBothBonds: false },
    });
    expect(arbitrate.keys.map((key) => [key.pubkey, key.isWritable])).toEqual([
      [betPda, false],
      [optimisticStatePda, true],
      [optimisticTallyPda, false],
    ]);
    expect(Array.from(arbitrate.data)).toEqual([23, 1, 1, 0]);

    const claim = buildClaimOptimisticBondInstruction({
      programId: PROGRAM_ID,
      claimant: MAKER,
      marketPda: betPda,
      optimisticStatePda,
      optimisticAuthPda,
      optimisticVaultPda,
      mint: MINT,
      recipientTokenAccount: proposerToken,
      args: { marketKind: "Core" },
    });
    expect(claim.keys.map((key) => [key.pubkey, key.isSigner, key.isWritable])).toEqual([
      [MAKER, true, false],
      [betPda, false, false],
      [optimisticStatePda, false, true],
      [optimisticAuthPda, false, false],
      [optimisticVaultPda, false, true],
      [MINT, false, false],
      [proposerToken, false, true],
      [SPL_TOKEN_PROGRAM_ID, false, false],
    ]);
    expect(Array.from(claim.data)).toEqual([24, 1]);
    expect(() =>
      buildClaimOptimisticBondInstruction({
        programId: PROGRAM_ID,
        claimant: MAKER,
        marketPda: betPda,
        optimisticStatePda,
        optimisticAuthPda,
        optimisticVaultPda,
        mint: MINT,
        recipientTokenAccount: optimisticVaultPda,
        args: { marketKind: "Core" },
      }),
    ).toThrow(/vaultPda/);

    const closeState = buildCloseOptimisticStateInstruction({
      programId: PROGRAM_ID,
      proposer: MAKER,
      marketPda: betPda,
      optimisticStatePda,
      optimisticAuthPda,
      optimisticVaultPda,
      mint: MINT,
      dustRecipientTokenAccount: proposerToken,
      destinationLamports: MAKER,
      args: { marketKind: "Core" },
    });
    expect(closeState.keys.map((key) => [key.pubkey, key.isSigner, key.isWritable])).toEqual([
      [MAKER, true, false],
      [betPda, false, false],
      [optimisticStatePda, false, true],
      [optimisticAuthPda, false, false],
      [optimisticVaultPda, false, true],
      [MINT, false, false],
      [proposerToken, false, true],
      [MAKER, false, true],
      [SPL_TOKEN_PROGRAM_ID, false, false],
    ]);
    expect(Array.from(closeState.data)).toEqual([25, 1]);
    expect(() =>
      buildCloseOptimisticStateInstruction({
        programId: PROGRAM_ID,
        proposer: MAKER,
        marketPda: betPda,
        optimisticStatePda,
        optimisticAuthPda,
        optimisticVaultPda,
        mint: MINT,
        dustRecipientTokenAccount: optimisticVaultPda,
        destinationLamports: MAKER,
        args: { marketKind: "Core" },
      }),
    ).toThrow(/dustRecipientTokenAccount/);
    expect(() =>
      buildCloseOptimisticStateInstruction({
        programId: PROGRAM_ID,
        proposer: MAKER,
        marketPda: betPda,
        optimisticStatePda,
        optimisticAuthPda,
        optimisticVaultPda,
        mint: MINT,
        dustRecipientTokenAccount: proposerToken,
        destinationLamports: optimisticStatePda,
        args: { marketKind: "Core" },
      }),
    ).toThrow(/destinationLamports/);

    const closeTally5 = buildCloseOptimisticTallyInstruction({
      programId: PROGRAM_ID,
      payer: MAKER,
      marketPda: betPda,
      optimisticStatePda,
      optimisticTallyPda,
      destinationLamports: MAKER,
      args: { marketKind: "Core", rulingOutcome: 1, refundBothBonds: false },
    });
    expect(closeTally5.keys.map((key) => [key.pubkey, key.isSigner, key.isWritable])).toEqual([
      [MAKER, true, false],
      [betPda, false, false],
      [optimisticStatePda, false, false],
      [optimisticTallyPda, false, true],
      [MAKER, false, true],
    ]);
    expect(Array.from(closeTally5.data)).toEqual([26, 1, 1, 0]);

    const closeTally4 = buildCloseOptimisticTallyInstruction({
      programId: PROGRAM_ID,
      payer: MAKER,
      marketPda: betPda,
      optimisticTallyPda,
      destinationLamports: MAKER,
      args: { marketKind: "Core", rulingOutcome: 1, refundBothBonds: false },
    });
    expect(closeTally4.keys.map((key) => key.pubkey)).toEqual([
      MAKER,
      betPda,
      optimisticTallyPda,
      MAKER,
    ]);
    expect(() =>
      buildCloseOptimisticTallyInstruction({
        programId: PROGRAM_ID,
        payer: MAKER,
        marketPda: betPda,
        optimisticStatePda: optimisticTallyPda,
        optimisticTallyPda,
        destinationLamports: MAKER,
        args: { marketKind: "Core", rulingOutcome: 1, refundBothBonds: false },
      }),
    ).toThrow(/ambiguous/i);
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

  it("formats, parses and verifies ArbitrateVote messages and tickets", () => {
    const market = "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw";
    const text = formatSolanaArbitrateVoteMessage({
      programId: PROGRAM_ID,
      marketKind: "Core",
      marketPda: market,
      createdSlot: 123n,
      rulingOutcome: 2,
      refundBothBonds: true,
    });
    expect(text).toBe(
      [
        "OpenBetSolanaArbitrateVote v1",
        `program: ${PROGRAM_ID}`,
        "kind: core",
        `market: ${market}`,
        "slot: 123",
        "ruling: 2",
        "refund_both_bonds: 1",
      ].join("\n"),
    );
    expect(text.endsWith("\n")).toBe(false);
    expect(text.split("\n")).toHaveLength(7);
    expect(
      formatSolanaArbitrateVoteMessage({
        programId: PROGRAM_ID,
        marketKind: 2,
        marketPda: market,
        createdSlot: 456n,
        rulingOutcome: 1,
        refundBothBonds: false,
      }),
    ).toContain("kind: pool\n");
    expect(
      formatSolanaArbitrateVoteMessage({
        programId: PROGRAM_ID,
        marketKind: "Pool",
        marketPda: market,
        createdSlot: 456n,
        rulingOutcome: 1,
        refundBothBonds: false,
      }),
    ).toContain("refund_both_bonds: 0");
    expect(() =>
      formatSolanaArbitrateVoteMessage({
        programId: PROGRAM_ID,
        marketKind: "bad" as never,
        marketPda: market,
        createdSlot: 1n,
        rulingOutcome: 1,
        refundBothBonds: false,
      }),
    ).toThrow(/marketKind/);
    expect(parseSolanaArbitrateVoteMessage(text)).toEqual({
      programId: PROGRAM_ID,
      marketKind: "core",
      marketPda: market,
      createdSlot: 123n,
      rulingOutcome: 2,
      refundBothBonds: true,
    });
    expect(() => parseSolanaArbitrateVoteMessage(`${text}\n`)).toThrow(/canonical/i);
    expect(() =>
      parseSolanaArbitrateVoteMessage(text.replace("refund_both_bonds: 1", "refund_both_bonds: 2")),
    ).toThrow(/refund_both_bonds/);

    const signer = keypair(31);
    const ticketBase: SolanaArbitrateVoteTicket = {
      ticketKind: "arbitrate-vote",
      kind: "core",
      programId: PROGRAM_ID,
      market,
      createdSlot: "123",
      rulingOutcome: 2,
      refundBothBonds: true,
      signer: signer.pubkey,
      signature: "",
    };
    const message = arbitrateVoteTicketMessage(ticketBase);
    expect(message).toBe(text);
    const signature = signSolanaOffchainMessage(signer.secretKey, message);
    const ticket: SolanaArbitrateVoteTicket = {
      ...ticketBase,
      signature: encodeBase58(signature),
    };
    const json = serializeSolanaArbitrateVoteTicket(ticket);
    const parsed = parseSolanaArbitrateVoteTicket(json);
    expect(parsed).toEqual(ticket);
    expect(verifySolanaArbitrateVoteTicket(parsed)).toBe(true);
    // Flipping refund_both_bonds invalidates the signature over the same slot/market.
    expect(verifySolanaArbitrateVoteTicket({ ...parsed, refundBothBonds: false })).toBe(false);
    expect(verifySolanaArbitrateVoteTicket({ ...parsed, rulingOutcome: 1 })).toBe(false);
    expect(parseSolanaArbitrateVoteTicket(JSON.stringify({ ...ticket, signature: bytesToHex(signature) }))).toEqual(
      ticket,
    );
    expect(() => parseSolanaArbitrateVoteTicket("{not json")).toThrow(/Failed to parse/);
    expect(() =>
      parseSolanaArbitrateVoteTicket(JSON.stringify({ ...ticket, ticketKind: "witness-vote" })),
    ).toThrow(/ticketKind/);
    expect(() =>
      parseSolanaArbitrateVoteTicket(JSON.stringify({ ...ticket, refundBothBonds: "true" })),
    ).toThrow(/refundBothBonds/);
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

describe("native wSOL wrap/unwrap builders and planners", () => {
  it("exposes canonical wSOL constants and SPL/System instruction encodings", () => {
    expect(WSOL_MINT).toBe("So11111111111111111111111111111111111111112");
    expect(WSOL_DECIMALS).toBe(9);
    expect(SYSTEM_ACCOUNT_RENT_EXEMPT_MINIMUM).toBe(890_880n);
    expect(TOKEN_ACCOUNT_RENT_ESTIMATE).toBe(2_039_280n);
    expect(isNativeSolMint(WSOL_MINT)).toBe(true);
    expect(isNativeSolMint(` ${WSOL_MINT} `)).toBe(true);
    expect(isNativeSolMint(MINT)).toBe(false);
    expect(isNativeSolMint(null)).toBe(false);
    expect(isNativeSolMint(undefined)).toBe(false);

    const ata = deriveAssociatedTokenAddress(MAKER, WSOL_MINT);
    const createAta = buildCreateAssociatedTokenAccountIdempotentInstruction({
      payer: MAKER,
      owner: MAKER,
      mint: WSOL_MINT,
    });
    expect(createAta.programId).toBe(ASSOCIATED_TOKEN_PROGRAM_ID);
    expect(Array.from(createAta.data)).toEqual([1]);
    expect(createAta.keys.map((key) => [key.pubkey, key.isSigner, key.isWritable])).toEqual([
      [MAKER, true, true],
      [ata, false, true],
      [MAKER, false, false],
      [WSOL_MINT, false, false],
      [SYS_PROGRAM_ID, false, false],
      [SPL_TOKEN_PROGRAM_ID, false, false],
    ]);

    const transfer = buildSystemTransferInstruction({
      from: MAKER,
      to: ata,
      lamports: 0x0102030405060708n,
    });
    expect(transfer.programId).toBe(SYS_PROGRAM_ID);
    expect(Array.from(transfer.data)).toEqual([
      2, 0, 0, 0,
      8, 7, 6, 5, 4, 3, 2, 1,
    ]);
    expect(transfer.keys.map((key) => [key.pubkey, key.isSigner, key.isWritable])).toEqual([
      [MAKER, true, true],
      [ata, false, true],
    ]);

    const syncNative = buildSplSyncNativeInstruction(ata);
    expect(syncNative.programId).toBe(SPL_TOKEN_PROGRAM_ID);
    expect(Array.from(syncNative.data)).toEqual([17]);
    expect(syncNative.keys).toEqual([{ pubkey: ata, isSigner: false, isWritable: true }]);

    const close = buildSplCloseAccountInstruction({
      account: ata,
      destination: MAKER,
      authority: MAKER,
    });
    expect(close.programId).toBe(SPL_TOKEN_PROGRAM_ID);
    expect(Array.from(close.data)).toEqual([9]);
    expect(close.keys.map((key) => [key.pubkey, key.isSigner, key.isWritable])).toEqual([
      [ata, false, true],
      [MAKER, false, true],
      [MAKER, true, false],
    ]);
  });

  it("plans wSOL funding with exact deficit and rent-reserve math", () => {
    const requiredAmount = 1_000_000n;
    const baseNeeded =
      requiredAmount + TOKEN_ACCOUNT_RENT_ESTIMATE + SYSTEM_ACCOUNT_RENT_EXEMPT_MINIMUM;

    const short = planWsolFundingInstructions({
      owner: MAKER,
      requiredAmount,
      existingAtaBalance: 0n,
      nativeLamportsBalance: baseNeeded - 1n,
    });
    expect(short.ok).toBe(false);
    if (short.ok) throw new Error("expected insufficient-sol");
    expect(short.reason).toBe("insufficient-sol");
    expect(short.neededLamports).toBe(baseNeeded);
    expect(short.ata).toBe(deriveAssociatedTokenAddress(MAKER, WSOL_MINT));
    expect(short.deficit).toBe(requiredAmount);

    const withReserve = planWsolFundingInstructions({
      owner: MAKER,
      requiredAmount,
      existingAtaBalance: 0n,
      nativeLamportsBalance: 0n,
      extraRentReserveLamports: 250_000n,
    });
    expect(withReserve.ok).toBe(false);
    if (!withReserve.ok) expect(withReserve.neededLamports).toBe(baseNeeded + 250_000n);

    const funded = planWsolFundingInstructions({
      owner: MAKER,
      requiredAmount,
      existingAtaBalance: 0n,
      nativeLamportsBalance: baseNeeded,
    });
    expect(funded.ok).toBe(true);
    if (!funded.ok) throw new Error("expected funded plan");
    const ata = deriveAssociatedTokenAddress(MAKER, WSOL_MINT);
    expect(funded.ata).toBe(ata);
    expect(funded.deficit).toBe(requiredAmount);
    expect(funded.instructions).toHaveLength(3);
    expect(funded.instructions[0].programId).toBe(ASSOCIATED_TOKEN_PROGRAM_ID);
    expect(Array.from(funded.instructions[0].data)).toEqual([1]);
    expect(funded.instructions[1].programId).toBe(SYS_PROGRAM_ID);
    expect(funded.instructions[1].data.subarray(4)).toEqual(encodeU64LE(requiredAmount));
    expect(funded.instructions[2].programId).toBe(SPL_TOKEN_PROGRAM_ID);
    expect(Array.from(funded.instructions[2].data)).toEqual([17]);

    const toppedUp = planWsolFundingInstructions({
      owner: MAKER,
      requiredAmount,
      existingAtaBalance: 600_000n,
      nativeLamportsBalance: 400_000n + SYSTEM_ACCOUNT_RENT_EXEMPT_MINIMUM,
    });
    expect(toppedUp.ok).toBe(true);
    if (toppedUp.ok) {
      expect(toppedUp.deficit).toBe(400_000n);
      expect(toppedUp.ataRentLamports).toBe(0n);
      expect(toppedUp.instructions).toHaveLength(3);
      expect(toppedUp.instructions[1].data.subarray(4)).toEqual(encodeU64LE(400_000n));
    }

    const alreadySufficient = planWsolFundingInstructions({
      owner: MAKER,
      requiredAmount,
      existingAtaBalance: requiredAmount,
      nativeLamportsBalance: SYSTEM_ACCOUNT_RENT_EXEMPT_MINIMUM,
    });
    expect(alreadySufficient.ok).toBe(true);
    if (alreadySufficient.ok) {
      expect(alreadySufficient.deficit).toBe(0n);
      expect(alreadySufficient.instructions).toHaveLength(1);
      expect(alreadySufficient.instructions[0].programId).toBe(ASSOCIATED_TOKEN_PROGRAM_ID);
    }

    const existingZeroBalanceAta = planWsolFundingInstructions({
      owner: MAKER,
      requiredAmount,
      existingAtaBalance: 0n,
      nativeLamportsBalance: baseNeeded,
      ataExists: true,
    });
    expect(existingZeroBalanceAta.ok).toBe(true);
    if (existingZeroBalanceAta.ok) expect(existingZeroBalanceAta.ataRentLamports).toBe(0n);

    expect(() =>
      planWsolFundingInstructions({
        owner: MAKER,
        requiredAmount: -1n,
        existingAtaBalance: 0n,
        nativeLamportsBalance: 0n,
      }),
    ).toThrow(/requiredAmount/);
  });

  it("plans idempotent ATA recreation and guarded native unwrap for claims", () => {
    const claimantAta = deriveAssociatedTokenAddress(MAKER, WSOL_MINT);
    const thirdPartyAta = deriveAssociatedTokenAddress(TAKER, WSOL_MINT);
    const close = buildSplCloseAccountInstruction({
      account: claimantAta,
      destination: MAKER,
      authority: MAKER,
    });

    const wrapOnly = planWsolClaimInstructions({
      claimant: MAKER,
      recipientTokenAccount: claimantAta,
      unwrapToNativeSol: false,
    });
    expect(wrapOnly.recipientIsClaimantWsolAta).toBe(true);
    expect(wrapOnly.prefixInstructions).toHaveLength(1);
    expect(wrapOnly.suffixInstructions).toHaveLength(0);
    expect(wrapOnly.instructions).toHaveLength(1);
    expect(wrapOnly.createAtaInstruction?.programId).toBe(ASSOCIATED_TOKEN_PROGRAM_ID);
    expect(Array.from(wrapOnly.createAtaInstruction?.data ?? [])).toEqual([1]);
    expect(wrapOnly.closeAccountInstruction).toBeNull();

    const claimIx = buildClaimBetInstruction({
      programId: PROGRAM_ID,
      claimant: MAKER,
      betPda: deriveBetPda(PROGRAM_ID, MAKER, 1n),
      vaultAuthPda: deriveBetAuthPda(PROGRAM_ID, deriveBetPda(PROGRAM_ID, MAKER, 1n)),
      vaultPda: deriveBetVaultPda(PROGRAM_ID, deriveBetPda(PROGRAM_ID, MAKER, 1n)),
      mint: WSOL_MINT,
      recipientTokenAccount: claimantAta,
    });
    const unwrap = planWsolClaimInstructions({
      claimant: MAKER,
      recipientTokenAccount: claimantAta,
      unwrapToNativeSol: true,
      mainInstructions: [claimIx],
    });
    expect(unwrap.instructions).toHaveLength(3);
    expect(unwrap.instructions[0].programId).toBe(ASSOCIATED_TOKEN_PROGRAM_ID);
    expect(unwrap.instructions[1]).toBe(claimIx);
    expect(unwrap.instructions[2]).toEqual(close);
    expect(unwrap.closeAccountInstruction).toEqual(close);
    expect(unwrap.closeAccountInstruction?.keys[0].pubkey).toBe(claimantAta);
    expect(unwrap.closeAccountInstruction?.keys[1].pubkey).toBe(MAKER);
    expect(unwrap.closeAccountInstruction?.keys[2]).toEqual({
      pubkey: MAKER,
      isSigner: true,
      isWritable: false,
    });

    const customRecipient = planWsolClaimInstructions({
      claimant: MAKER,
      recipientTokenAccount: thirdPartyAta,
      unwrapToNativeSol: false,
    });
    expect(customRecipient.recipientIsClaimantWsolAta).toBe(false);
    expect(customRecipient.instructions).toHaveLength(0);
    expect(customRecipient.createAtaInstruction).toBeNull();
    expect(customRecipient.closeAccountInstruction).toBeNull();

    expect(() =>
      planWsolClaimInstructions({
        claimant: MAKER,
        recipientTokenAccount: thirdPartyAta,
        unwrapToNativeSol: true,
      }),
    ).toThrow(/claimant's wSOL ATA/);
    expect(() =>
      planWsolClaimInstructions({
        claimant: MAKER,
        recipientTokenAccount: claimantAta,
        unwrapToNativeSol: true,
        existingAtaHasDelegate: true,
      }),
    ).toThrow(/delegate/);
  });

  it("assembles PoolInvite + wSOL transactions with Ed25519 at index 0 and <= 1232 bytes", () => {
    const poolPda = derivePoolPda(PROGRAM_ID, MAKER, 42n);
    const positionPda = derivePositionPda(PROGRAM_ID, poolPda, MAKER);
    const vaultPda = derivePoolVaultPda(PROGRAM_ID, poolPda);
    const vaultAuthPda = derivePoolAuthPda(PROGRAM_ID, poolPda);
    const bettorAta = deriveAssociatedTokenAddress(MAKER, WSOL_MINT);

    const funding = planWsolFundingInstructions({
      owner: MAKER,
      requiredAmount: 5_000_000n,
      existingAtaBalance: 0n,
      nativeLamportsBalance: 10_000_000_000n,
    });
    if (!funding.ok) throw new Error("expected funded wSOL plan");

    const signer = keypair(41);
    const inviteMessage = formatSolanaPoolInviteMessage({
      programId: PROGRAM_ID,
      poolPda,
      createdSlot: 42n,
      bettor: MAKER,
      deadline: 1_760_001_000n,
    });
    const ed25519Instruction = buildEd25519VerifyInstruction(
      [
        {
          pubkey: signer.pubkey,
          signature: signSolanaOffchainMessage(signer.secretKey, inviteMessage),
        },
      ],
      inviteMessage,
    );
    const placeBet = buildPlaceBetInstruction({
      programId: PROGRAM_ID,
      bettor: MAKER,
      poolPda,
      positionPda,
      vaultPda,
      mint: WSOL_MINT,
      bettorTokenAccount: bettorAta,
      args: {
        outcomeId: 1,
        amount: 5_000_000n,
        expectedUserTotalBefore: 0n,
        gateDeadline: 1_760_001_000n,
        ed25519IxIndex: 0,
      },
    });
    expect(placeBet.keys.at(-1)?.pubkey).toBe(SYSVAR_INSTRUCTIONS_ID);

    const assembled = assembleTransactionWithOptionalEd25519({
      ed25519Instruction,
      prefixInstructions: funding.instructions,
      mainInstructions: [placeBet],
      feePayer: MAKER,
      recentBlockhash: BLOCKHASH,
    });
    expect(assembled.ed25519IxIndex).toBe(0);
    expect(assembled.instructions[0]).toBe(ed25519Instruction);
    expect(assembled.instructions.slice(1, 4)).toEqual(funding.instructions);
    expect(assembled.instructions[4]).toBe(placeBet);
    expect(assembled.instructions).toHaveLength(5);
    expect(assembled.estimatedPacketBytes).toBeLessThanOrEqual(PACKET_DATA_SIZE);
    expect(assembled.estimatedPacketBytes).toBeLessThanOrEqual(1232);
    const compiled = compileLegacyTransactionMessage({
      feePayer: MAKER,
      recentBlockhash: BLOCKHASH,
      instructions: assembled.instructions,
    });
    expect(compiled.estimatedPacketBytes).toBe(assembled.estimatedPacketBytes);
    expect(compiled.requiredSignatures).toBe(assembled.requiredSignatures);

    // Omitting feePayer/recentBlockhash still derives a signer and enforces the packet bound.
    const inferred = assembleTransactionWithOptionalEd25519({
      ed25519Instruction,
      prefixInstructions: funding.instructions,
      mainInstructions: [placeBet],
    });
    expect(inferred.ed25519IxIndex).toBe(0);
    expect(inferred.estimatedPacketBytes).toBeLessThanOrEqual(1232);

    const withoutEd25519 = assembleTransactionWithOptionalEd25519({
      prefixInstructions: funding.instructions,
      mainInstructions: [placeBet],
      feePayer: MAKER,
      recentBlockhash: BLOCKHASH,
    });
    expect(withoutEd25519.ed25519IxIndex).toBeNull();
    expect(withoutEd25519.instructions[0]).toBe(funding.instructions[0]);
    expect(withoutEd25519.instructions.at(-1)).toBe(placeBet);

    const hugeMessage = "a".repeat(1_200);
    const hugeEd25519 = buildEd25519VerifyInstruction(
      [
        {
          pubkey: signer.pubkey,
          signature: signSolanaOffchainMessage(signer.secretKey, inviteMessage),
        },
      ],
      hugeMessage,
    );
    expect(() =>
      assembleTransactionWithOptionalEd25519({
        ed25519Instruction: hugeEd25519,
        prefixInstructions: funding.instructions,
        mainInstructions: [placeBet],
        feePayer: MAKER,
        recentBlockhash: BLOCKHASH,
      }),
    ).toThrow(SolanaPacketTooLargeError);

    expect(() =>
      assembleTransactionWithOptionalEd25519({
        ed25519Instruction: {
          programId: PROGRAM_ID,
          keys: [],
          data: new Uint8Array([1]),
        },
        mainInstructions: [placeBet],
      }),
    ).toThrow(/Ed25519SigVerify/);
  });
});

describe("Pyth Hermes v2 client and on-chain PriceUpdateV2 discovery", () => {
  const updateBuffer = buildPriceUpdateV2Buffer({});
  const basePayload = {
    parsed: [
      {
        id: ETH_USD_FEED.slice(2),
        price: {
          price: "305000000000",
          conf: "100000000",
          expo: -8,
          publish_time: 1760003700,
        },
        ema_price: {
          price: "304000000000",
          conf: "90000000",
          expo: -8,
          publish_time: 1760003699,
        },
        metadata: { slot: 123, prev_publish_time: 1760003500 },
      },
    ],
    binary: {
      encoding: "base64",
      data: [bytesToBase64(updateBuffer)],
    },
  };

  function mockHermesFetch(payload: unknown, status = 200): {
    fetchImpl: typeof fetch;
    urls: string[];
  } {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify(payload), { status });
    }) as unknown as typeof fetch;
    return { fetchImpl, urls };
  }

  function accountInfo(data: Uint8Array, owner: string): SolanaRpcAccountInfo {
    return {
      lamports: 1n,
      owner,
      executable: false,
      rentEpoch: 0n,
      space: data.length,
      data,
    };
  }

  function discoveredPrice(
    address: string,
    options: Parameters<typeof buildPriceUpdateV2Buffer>[0],
  ): DiscoveredPythPriceUpdate {
    const data = buildPriceUpdateV2Buffer(options);
    return {
      address,
      owner: PYTH_RECEIVER_PROGRAM_ID,
      data,
      decoded: decodePriceUpdateV2(data),
    };
  }

  it("parses Hermes latest/timestamp responses strictly into bigint values", async () => {
    expect(DEFAULT_PYTH_HERMES_URL).toBe("https://hermes.pyth.network");
    expect(PYTH_PUSH_ORACLE_PROGRAM_ID).toBe(
      "pythWSnswVUd12oZpeFP8e9CVaEqJg2fpJVtc2biRsT",
    );

    const latest = mockHermesFetch(basePayload);
    const update = await fetchHermesLatestPriceUpdate(ETH_USD_FEED, {
      fetchImpl: latest.fetchImpl,
    });
    expect(latest.urls).toEqual([
      `https://hermes.pyth.network/v2/updates/price/latest?ids[]=${ETH_USD_FEED}&encoding=base64&parsed=true`,
    ]);
    expect(update.id).toBe(ETH_USD_FEED.slice(2));
    expect(update.feedId).toBe(ETH_USD_FEED);
    expect(update.price.price).toBe(3_050_00000000n);
    expect(update.price.conf).toBe(1_00000000n);
    expect(update.price.expo).toBe(-8);
    expect(update.price.publish_time).toBe(1_760_003_700n);
    expect(update.price.publishTime).toBe(1_760_003_700n);
    expect(update.ema_price).toBe(update.emaPrice);
    expect(update.emaPrice.price).toBe(3_040_00000000n);
    expect(update.prev_publish_time).toBe(1_760_003_500n);
    expect(update.prevPublishTime).toBe(1_760_003_500n);
    expect(update.metadata.prev_publish_time).toBe(1_760_003_500n);
    expect(update.binary).toEqual(updateBuffer);
    expect(update.binaryData).toEqual(updateBuffer);

    // Optional metadata.prev_publish_time is allowed to be missing or null.
    const withoutMetadata = {
      ...basePayload,
      parsed: [
        {
          id: basePayload.parsed[0].id,
          price: basePayload.parsed[0].price,
          ema_price: basePayload.parsed[0].ema_price,
        },
      ],
    };
    const noMeta = mockHermesFetch(withoutMetadata);
    const parsedNoMeta = await fetchHermesLatestPriceUpdate(ETH_USD_FEED, {
      fetchImpl: noMeta.fetchImpl,
    });
    expect(parsedNoMeta.prevPublishTime).toBeNull();
    expect(parsedNoMeta.prev_publish_time).toBeNull();
    expect(parsedNoMeta.metadata.prev_publish_time).toBeNull();

    const nullMeta = mockHermesFetch({
      ...basePayload,
      parsed: [
        {
          ...basePayload.parsed[0],
          metadata: { prev_publish_time: null },
        },
      ],
    });
    expect(
      (await fetchHermesLatestPriceUpdate(ETH_USD_FEED, { fetchImpl: nullMeta.fetchImpl }))
        .prevPublishTime,
    ).toBeNull();

    const timestamp = mockHermesFetch(basePayload);
    await fetchHermesTimestampPriceUpdate(ETH_USD_FEED, 1_760_003_700, {
      fetchImpl: timestamp.fetchImpl,
      baseUrl: "https://hermes.example///",
    });
    expect(timestamp.urls).toEqual([
      `https://hermes.example/v2/updates/price/1760003700?ids[]=${ETH_USD_FEED}&encoding=base64&parsed=true`,
    ]);

    const httpError = mockHermesFetch({}, 429);
    await expect(
      fetchHermesLatestPriceUpdate(ETH_USD_FEED, { fetchImpl: httpError.fetchImpl }),
    ).rejects.toMatchObject({ name: "HermesError", status: 429 });

    const wrongFeed = mockHermesFetch({
      ...basePayload,
      parsed: [{ ...basePayload.parsed[0], id: "11".repeat(32) }],
    });
    await expect(
      fetchHermesLatestPriceUpdate(ETH_USD_FEED, { fetchImpl: wrongFeed.fetchImpl }),
    ).rejects.toThrow(/expected/);

    const missingBinary = mockHermesFetch({ parsed: basePayload.parsed });
    await expect(
      fetchHermesLatestPriceUpdate(ETH_USD_FEED, { fetchImpl: missingBinary.fetchImpl }),
    ).rejects.toThrow(/binary/i);

    await expect(
      fetchHermesLatestPriceUpdate("0x1234", {
        fetchImpl: mockHermesFetch(basePayload).fetchImpl,
      }),
    ).rejects.toThrow(/32 bytes/i);
    await expect(
      fetchHermesTimestampPriceUpdate(ETH_USD_FEED, -1, {
        fetchImpl: mockHermesFetch(basePayload).fetchImpl,
      }),
    ).rejects.toThrow(/non-negative/);
  });

  it("derives Pyth Push Oracle shard PDAs and discovers candidates via getMultipleAccounts", async () => {
    const feedBytes = hexToBytes(ETH_USD_FEED);
    const shard0 = findProgramAddressSync(
      [new Uint8Array([0, 0]), feedBytes],
      PYTH_PUSH_ORACLE_PROGRAM_ID,
    ).address;
    expect(derivePythPushFeedShardPda(0, feedBytes)).toBe(shard0);
    expect(derivePythPushFeedShardPda(1, feedBytes)).toBe(
      findProgramAddressSync([new Uint8Array([1, 0]), feedBytes], PYTH_PUSH_ORACLE_PROGRAM_ID)
        .address,
    );
    expect(new Set([0, 1, 2, 3, 4].map((shard) => derivePythPushFeedShardPda(shard, feedBytes))).size).toBe(5);
    expect(() => derivePythPushFeedShardPda(-1, feedBytes)).toThrow(/shard id/);
    expect(() => derivePythPushFeedShardPda(1, new Uint8Array(31))).toThrow(/32 bytes/);

    const shard2 = derivePythPushFeedShardPda(2, feedBytes);
    const multipleCalls: Array<readonly string[]> = [];
    let programCalls = 0;
    const client: PythDiscoveryRpcClient = {
      getMultipleAccountsInfo: async (pubkeys) => {
        multipleCalls.push([...pubkeys]);
        return pubkeys.map((pubkey) =>
          pubkey === shard2 ? accountInfo(updateBuffer, PYTH_RECEIVER_PROGRAM_ID) : null,
        );
      },
      request: async <T,>(_method: string, _params: unknown[]): Promise<T> => {
        programCalls += 1;
        return [] as unknown as T;
      },
    };
    const result = await discoverOnChainPythPriceUpdates(client, ETH_USD_FEED, {
      hints: [MAKER],
    });
    expect(multipleCalls).toHaveLength(1);
    expect(programCalls).toBe(1);
    expect(multipleCalls[0][0]).toBe(MAKER);
    expect(multipleCalls[0]).toHaveLength(6);
    expect(multipleCalls[0].slice(1)).toEqual(
      [0, 1, 2, 3, 4].map((shard) => derivePythPushFeedShardPda(shard, feedBytes)),
    );
    expect(result.rpcLimited).toBe(false);
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0].address).toBe(shard2);
    expect(result.accounts[0].owner).toBe(PYTH_RECEIVER_PROGRAM_ID);
    expect(result.accounts[0].decoded.price).toBe(3_050_00000000n);
    expect(result.accounts[0].decoded.feedId).toBe(ETH_USD_FEED);

    // Accounts owned by PYTH_PUSH_ORACLE_PROGRAM_ID (rather than PYTH_RECEIVER_PROGRAM_ID)
    // are rejected to match on-chain pyth.rs::is_trusted_oracle_owner.
    const pushOwned: PythDiscoveryRpcClient = {
      getMultipleAccountsInfo: async (pubkeys) =>
        pubkeys.map((pubkey) =>
          pubkey === shard2 ? accountInfo(updateBuffer, PYTH_PUSH_ORACLE_PROGRAM_ID) : null,
        ),
      request: async <T,>(): Promise<T> => [] as unknown as T,
    };
    const pushResult = await discoverOnChainPythPriceUpdates(pushOwned, ETH_USD_FEED, {
      shardIds: [2],
    });
    expect(pushResult.accounts).toHaveLength(0);

    // A stale shard account never masks a fresher PriceUpdateV2 account returned by getProgramAccounts.
    const staleShardBuf = buildPriceUpdateV2Buffer({
      publishTime: 10n,
      prevPublishTime: 5n,
    });
    const freshAccountBuf = buildPriceUpdateV2Buffer({
      publishTime: 99n,
      prevPublishTime: 95n,
    });
    const mergedClient: PythDiscoveryRpcClient = {
      getMultipleAccountsInfo: async (pubkeys) =>
        pubkeys.map((pubkey) =>
          pubkey === shard2 ? accountInfo(staleShardBuf, PYTH_RECEIVER_PROGRAM_ID) : null,
        ),
      request: async <T,>(): Promise<T> =>
        [
          {
            pubkey: TAKER,
            account: {
              data: [bytesToBase64(freshAccountBuf), "base64"],
              owner: PYTH_RECEIVER_PROGRAM_ID,
              lamports: 1,
              executable: false,
              rentEpoch: 0,
            },
          },
        ] as unknown as T,
    };
    const merged = await discoverOnChainPythPriceUpdates(mergedClient, ETH_USD_FEED, {
      shardIds: [2],
    });
    expect(merged.accounts.map((item) => item.address)).toEqual([shard2, TAKER]);
    expect(
      selectBestPythAccountForMarket(merged.accounts, {
        purpose: "creation",
        feedId: ETH_USD_FEED,
        now: 100n,
        maxStaleness: 5n,
      })?.address,
    ).toBe(TAKER);
  });

  it("falls back to filtered getProgramAccounts and degrades to rpcLimited on rate limits", async () => {
    const feedBytes = hexToBytes(ETH_USD_FEED);
    const wrongFeedData = buildPriceUpdateV2Buffer({ feedId: BTC_USD_FEED });
    const calls: Array<{ method: string; params: unknown[] }> = [];
    const client: PythDiscoveryRpcClient = {
      getMultipleAccountsInfo: async () => [null, null, null, null, null],
      request: async <T,>(method: string, params: unknown[]): Promise<T> => {
        calls.push({ method, params });
        return [
          {
            pubkey: TAKER,
            account: {
              data: [bytesToBase64(wrongFeedData), "base64"],
              owner: PYTH_RECEIVER_PROGRAM_ID,
              lamports: 1,
              executable: false,
              rentEpoch: 0,
            },
          },
          {
            pubkey: MAKER,
            account: {
              data: [bytesToBase64(updateBuffer), "base64"],
              owner: PYTH_RECEIVER_PROGRAM_ID,
              lamports: 1,
              executable: false,
              rentEpoch: 0,
            },
          },
        ] as unknown as T;
      },
    };
    const result = await discoverOnChainPythPriceUpdates(client, ETH_USD_FEED);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("getProgramAccounts");
    expect(calls[0].params[0]).toBe(PYTH_RECEIVER_PROGRAM_ID);
    const config = calls[0].params[1] as {
      encoding: string;
      filters: Array<{ memcmp: { offset: number; bytes: string } }>;
    };
    expect(config.encoding).toBe("base64");
    expect(config.filters).toEqual([
      { memcmp: { offset: 0, bytes: encodeBase58(PRICE_UPDATE_V2_DISCRIMINATOR) } },
      { memcmp: { offset: 40, bytes: encodeBase58(new Uint8Array([1])) } },
      { memcmp: { offset: 41, bytes: encodeBase58(feedBytes) } },
    ]);
    expect(result.rpcLimited).toBe(false);
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0].address).toBe(MAKER);
    expect(result.accounts[0].decoded.feedId).toBe(ETH_USD_FEED);

    const limitedClient: PythDiscoveryRpcClient = {
      getMultipleAccountsInfo: async () => [null, null, null, null, null],
      request: async <T,>(): Promise<T> => {
        throw new SolanaRpcError("rate limited (-32005)", -32005);
      },
    };
    await expect(discoverOnChainPythPriceUpdates(limitedClient, ETH_USD_FEED)).resolves.toEqual({
      accounts: [],
      rpcLimited: true,
    });
  });

  it("ranks creation, expiry crossing-anchor and touch proofs deterministically", () => {
    const expiry = 1_760_003_600n;
    const before = discoveredPrice(MAKER, {
      prevPublishTime: 1_760_003_000n,
      publishTime: 1_760_003_500n,
    });
    const crossing = discoveredPrice(TAKER, {
      prevPublishTime: 1_760_003_500n,
      publishTime: 1_760_003_600n,
    });
    const tooLate = discoveredPrice(WITNESS_2, {
      prevPublishTime: 1_760_003_590n,
      publishTime: 1_760_003_721n,
    });
    const expiryCriteria = {
      mode: "ExpiryGte" as const,
      expiry,
      maxStaleness: 120n,
      expectedExpo: -8,
      maxConf: 5_00000000n,
      targetPrice: 3_000_00000000n,
      feedId: ETH_USD_FEED,
    };
    expect(
      selectBestPythAccountForMarket([before, crossing, tooLate], expiryCriteria)?.address,
    ).toBe(TAKER);

    const observationStart = 1_760_003_000n;
    const touchValid = discoveredPrice(MAKER, {
      publishTime: 1_760_003_100n,
      prevPublishTime: 1_760_003_000n,
    });
    const tooLow = discoveredPrice(TAKER, {
      publishTime: 1_760_003_200n,
      prevPublishTime: 1_760_003_100n,
      price: 2_900_00000000n,
    });
    const outsideWindow = discoveredPrice(WITNESS_2, {
      publishTime: 1_760_003_700n,
      prevPublishTime: 1_760_003_600n,
    });
    const wideConf = discoveredPrice(WITNESS_3, {
      publishTime: 1_760_003_300n,
      prevPublishTime: 1_760_003_200n,
      conf: 9_00000000n,
    });
    const touchAccounts = [touchValid, tooLow, outsideWindow, wideConf];
    expect(
      selectBestPythAccountForMarket(touchAccounts, {
        mode: "TouchGte",
        targetPrice: 3_000_00000000n,
        maxConf: 5_00000000n,
        observationStart,
        expiry,
        expectedExpo: -8,
        feedId: ETH_USD_FEED,
      })?.address,
    ).toBe(MAKER);
    // TouchLte ranks the lowest valid price first.
    expect(
      selectBestPythAccountForMarket(touchAccounts, {
        mode: "TouchLte",
        targetPrice: 3_100_00000000n,
        maxConf: 5_00000000n,
        observationStart,
        expiry,
        expectedExpo: -8,
        feedId: ETH_USD_FEED,
      })?.address,
    ).toBe(TAKER);

    const stale = discoveredPrice(MAKER, {
      publishTime: 1_760_003_500n,
      prevPublishTime: 1_760_003_400n,
    });
    const fresh = discoveredPrice(TAKER, {
      publishTime: 1_760_003_650n,
      prevPublishTime: 1_760_003_540n,
    });
    const fresher = discoveredPrice(WITNESS_2, {
      publishTime: 1_760_003_690n,
      prevPublishTime: 1_760_003_580n,
    });
    const creationCriteria = {
      now: 1_760_003_700n,
      maxStaleness: 120n,
      expectedExpo: -8,
      maxConf: 5_00000000n,
      feedId: ETH_USD_FEED,
    };
    expect(
      selectBestPythAccountForMarket([stale, fresh, fresher], creationCriteria)?.address,
    ).toBe(WITNESS_2);
    expect(
      selectBestPythAccountForMarket([stale, fresh, fresher], {
        ...creationCriteria,
        purpose: "creation",
      })?.address,
    ).toBe(WITNESS_2);
    expect(
      selectBestPythAccountForMarket([stale, fresh], {
        ...creationCriteria,
        feedId: BTC_USD_FEED,
      }),
    ).toBeNull();
    expect(() =>
      selectBestPythAccountForMarket([crossing], { mode: "ExpiryGte", expiry }),
    ).toThrow(/maxStaleness/);
  });
});

describe("OpenBet custom error table", () => {
  it("maps codes 0..=53 to their exact variant names", () => {
    expect(OPENBET_SOLANA_ERROR_NAMES).toHaveLength(54);
    expect(getOpenBetSolanaErrorName(0)).toBe("ZeroAddress");
    expect(getOpenBetSolanaErrorName(14)).toBe("CasStakeMismatch");
    expect(getOpenBetSolanaErrorName(19)).toBe("UnsupportedTokenProgram");
    expect(getOpenBetSolanaErrorName(24)).toBe("InvalidPda");
    expect(getOpenBetSolanaErrorName(35)).toBe("InvalidPythAccount");
    expect(getOpenBetSolanaErrorName(38)).toBe("PythPublishTimeInvalid");
    expect(getOpenBetSolanaErrorName(39)).toBe("InvalidOptimisticConfig");
    expect(getOpenBetSolanaErrorName(40)).toBe("ProposalWindowClosed");
    expect(getOpenBetSolanaErrorName(41)).toBe("ProposalAlreadyExists");
    expect(getOpenBetSolanaErrorName(42)).toBe("ChallengeWindowActive");
    expect(getOpenBetSolanaErrorName(43)).toBe("SelfChallengeForbidden");
    expect(getOpenBetSolanaErrorName(44)).toBe("OptimisticNotFinalized");
    expect(getOpenBetSolanaErrorName(45)).toBe("OptimisticBondsUnclaimed");
    expect(getOpenBetSolanaErrorName(46)).toBe("UnsupportedMint");
    expect(getOpenBetSolanaErrorName(47)).toBe("MarketPayoutsUnclaimed");
    expect(getOpenBetSolanaErrorName(48)).toBe("InvalidFillLimits");
    expect(getOpenBetSolanaErrorName(49)).toBe("OrderCapacityExceeded");
    expect(getOpenBetSolanaErrorName(50)).toBe("BelowMinFill");
    expect(getOpenBetSolanaErrorName(51)).toBe("FillTooSmall");
    expect(getOpenBetSolanaErrorName(52)).toBe("OrderAlreadyFilled");
    expect(getOpenBetSolanaErrorName(53)).toBe("OrderUnmatched");
    expect(getOpenBetSolanaErrorName(54)).toBeNull();
    expect(getOpenBetSolanaErrorName(-1)).toBeNull();
    expect(
      decodeSolanaOpenBetError({ InstructionError: [0, { Custom: 39 }] }, enDictionary),
    ).toContain("OptimisticBond");
    for (const code of [46, 47, 48, 49, 50, 51, 52, 53]) {
      const message = decodeSolanaOpenBetError(
        { InstructionError: [0, { Custom: code }] },
        enDictionary,
      );
      expect(message.trim().length, `code ${code}`).toBeGreaterThan(0);
    }
    expect(
      decodeSolanaOpenBetError({ InstructionError: [0, { Custom: 53 }] }, enDictionary),
    ).toContain("no fills");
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
      legacyProgramIds: [],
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
      legacyProgramIds: [],
    });

    expect(resolveSolanaDeployment("localnet", {}, {}, registry)).toEqual({
      cluster: "localnet",
      programId: null,
      upgradeAuthority: null,
      source: "unconfigured",
      isCustomOverride: false,
      legacyProgramIds: [],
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

  it("supports immutable legacyProgramIds coexistence across registry, override and cluster-scoped env", () => {
    const active = envProgram;
    const legacyA = MAKER;
    const legacyB = TAKER;
    const registry = {
      devnet: {
        programId: active,
        legacyProgramIds: [legacyA, legacyA, "not-a-key", SYS_PROGRAM_ID, active, legacyB],
      },
      "mainnet-beta": { programId: active, legacyProgramIds: [legacyB] },
    };

    const resolved = resolveSolanaDeployment("devnet", {}, {}, registry);
    expect(resolved.legacyProgramIds).toEqual([legacyA, legacyB]);
    expect(verifySolanaProgram("devnet", active, resolved)).toBe("canonical");
    expect(verifySolanaProgram("devnet", legacyA, resolved)).toBe("canonical");
    expect(verifySolanaProgram("devnet", legacyB, resolved)).toBe("canonical");
    expect(verifySolanaProgram("devnet", WITNESS_2, resolved)).toBe("unverified-program");
    expect(isLegacySolanaProgram(legacyA, resolved)).toBe(true);
    expect(isLegacySolanaProgram(legacyB, resolved)).toBe(true);
    expect(isLegacySolanaProgram(active, resolved)).toBe(false);
    expect(isLegacySolanaProgram(WITNESS_2, resolved)).toBe(false);
    expect(isLegacySolanaProgram("not-a-key", resolved)).toBe(false);

    const override = resolveSolanaDeployment(
      "devnet",
      { devnet: { programId: WITNESS_3, legacyProgramIds: [legacyA, WITNESS_3] } },
      {},
      registry,
    );
    expect(override.source).toBe("runtime-override");
    expect(override.legacyProgramIds).toEqual([legacyA]);
    expect(verifySolanaProgram("devnet", WITNESS_3, override)).toBe("custom-override");
    expect(verifySolanaProgram("devnet", legacyA, override)).toBe("custom-override");
    expect(isLegacySolanaProgram(legacyA, override)).toBe(true);
    expect(isLegacySolanaProgram(WITNESS_3, override)).toBe(false);

    const env = {
      NEXT_PUBLIC_OPENBET_SOLANA_CLUSTER: "devnet",
      NEXT_PUBLIC_OPENBET_SOLANA_PROGRAM_ID: active,
      NEXT_PUBLIC_OPENBET_SOLANA_LEGACY_PROGRAM_IDS: ` ${legacyA}, ${legacyB}, ${legacyA}, invalid `,
    };
    const envResolved = resolveSolanaDeployment("devnet", {}, env, registry);
    expect(envResolved.source).toBe("env");
    expect(envResolved.legacyProgramIds).toEqual([legacyA, legacyB]);
    expect(verifySolanaProgram("devnet", legacyB, envResolved)).toBe("canonical");

    // Cluster-scoped legacy env must not leak into another cluster.
    const otherCluster = resolveSolanaDeployment("mainnet-beta", {}, env, registry);
    expect(otherCluster.source).toBe("registry");
    expect(otherCluster.legacyProgramIds).toEqual([legacyB]);

    // Env legacy ids also complement a registry-resolved active program.
    const envLegacyOnly = resolveSolanaDeployment(
      "devnet",
      {},
      {
        NEXT_PUBLIC_OPENBET_SOLANA_CLUSTER: "devnet",
        NEXT_PUBLIC_OPENBET_SOLANA_LEGACY_PROGRAM_IDS: `${WITNESS_2},${WITNESS_3}`,
      },
      registry,
    );
    expect(envLegacyOnly.source).toBe("registry");
    expect(envLegacyOnly.legacyProgramIds).toEqual([
      legacyA,
      legacyB,
      WITNESS_2,
      WITNESS_3,
    ]);
    expect(isLegacySolanaProgram(WITNESS_2, envLegacyOnly)).toBe(true);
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

    // Browser WebIDL Window.fetch regression guard: calling `window.fetch` with
    // `this === SolanaRpcClient` throws `TypeError: Illegal invocation` in Chromium.
    const webIdlFetch = function (this: unknown) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              context: { slot: 1 },
              value: { data: b64(clock), executable: false, lamports: 1, owner: SYS_PROGRAM_ID, rentEpoch: 0 },
            },
          }),
          { status: 200 },
        ),
      );
    } as unknown as typeof fetch;
    const browserClient = new SolanaRpcClient({ url: "http://127.0.0.1:8899", fetch: webIdlFetch });
    expect(await browserClient.getClockUnixTimestamp()).toBe(1_760_000_123n);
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

  it("fetches OptimisticState and OptimisticTally PDAs with owner/discriminator safety", async () => {
    const market = deriveBetPda(PROGRAM_ID, MAKER, 7n);
    const statePda = deriveOptimisticStatePda(PROGRAM_ID, market);
    const state: OptimisticStateAccountData = {
      bump: 253,
      authBump: 254,
      vaultBump: 255,
      marketKind: "Core",
      status: "Proposed",
      proposedOutcome: 1,
      finalOutcome: 0,
      refundBothBonds: false,
      proposerClaimed: false,
      challengerClaimed: false,
      reserved: 0,
      market,
      proposer: MAKER,
      challenger: SYS_PROGRAM_ID,
      bondAmount: 500n,
      proposedAt: 1_000_100n,
      challengeDeadline: 1_003_700n,
    };
    const stateData = encodeOptimisticStateAccount(state);
    const stateRpc = mockRpc({
      getAccountInfo: (params) => ({
        context: { slot: 1 },
        value:
          params[0] === statePda
            ? {
                data: b64(stateData),
                executable: false,
                lamports: 1,
                owner: PROGRAM_ID,
                rentEpoch: 0,
              }
            : null,
      }),
    });
    expect(await stateRpc.client.fetchOptimisticState(PROGRAM_ID, market)).toEqual(state);
    expect(stateRpc.calls[0].params[0]).toBe(statePda);

    const prefundedState = mockRpc({
      getAccountInfo: () => ({
        context: { slot: 1 },
        value: {
          data: b64(new Uint8Array(0)),
          executable: false,
          lamports: 890_880,
          owner: SYS_PROGRAM_ID,
          rentEpoch: 0,
        },
      }),
    });
    expect(await prefundedState.client.fetchOptimisticState(PROGRAM_ID, market)).toBeNull();

    const foreignState = mockRpc({
      getAccountInfo: () => ({
        context: { slot: 1 },
        value: {
          data: b64(stateData),
          executable: false,
          lamports: 1,
          owner: TAKER,
          rentEpoch: 0,
        },
      }),
    });
    await expect(foreignState.client.fetchOptimisticState(PROGRAM_ID, market)).rejects.toThrow(
      /owned by/,
    );

    const wrongDisc = new Uint8Array(stateData);
    wrongDisc[0] = 0;
    const badState = mockRpc({
      getAccountInfo: () => ({
        context: { slot: 1 },
        value: {
          data: b64(wrongDisc),
          executable: false,
          lamports: 1,
          owner: PROGRAM_ID,
          rentEpoch: 0,
        },
      }),
    });
    await expect(badState.client.fetchOptimisticState(PROGRAM_ID, market)).rejects.toThrow(
      /discriminator/,
    );

    const tallyPda = deriveOptimisticTallyPda(PROGRAM_ID, market, 1, true);
    const tally: OptimisticTallyAccountData = {
      bump: 252,
      marketKind: "Core",
      rulingOutcome: 1,
      refundBothBonds: true,
      payer: MAKER,
      market,
      seenMask: 0b101,
    };
    const tallyData = encodeOptimisticTallyAccount(tally);
    const tallyRpc = mockRpc({
      getAccountInfo: (params) => ({
        context: { slot: 1 },
        value:
          params[0] === tallyPda
            ? {
                data: b64(tallyData),
                executable: false,
                lamports: 1,
                owner: PROGRAM_ID,
                rentEpoch: 0,
              }
            : null,
      }),
    });
    expect(await tallyRpc.client.fetchOptimisticTally(PROGRAM_ID, market, 1, true)).toEqual(
      tally,
    );
    expect(tallyRpc.calls[0].params[0]).toBe(tallyPda);

    const prefundedTally = mockRpc({
      getAccountInfo: () => ({
        context: { slot: 1 },
        value: {
          data: b64(new Uint8Array(0)),
          executable: false,
          lamports: 1,
          owner: SYS_PROGRAM_ID,
          rentEpoch: 0,
        },
      }),
    });
    expect(
      await prefundedTally.client.fetchOptimisticTally(PROGRAM_ID, market, 1, true),
    ).toBeNull();
  });

  it("lists wallet positions and duties with bounded memcmp filters and graceful fallback", async () => {
    const poolPda = derivePoolPda(PROGRAM_ID, TAKER, 5n);
    const positionPda = derivePositionPda(PROGRAM_ID, poolPda, TAKER);
    const market = deriveBetPda(PROGRAM_ID, TAKER, 7n);
    const positionData = encodePoolPositionAccount({
      bump: 254,
      claimed: false,
      pool: poolPda,
      bettor: TAKER,
      totalStake: 1_000n,
      outcomeStakes: Array.from({ length: 32 }, (_, index) => (index === 0 ? 600n : index === 1 ? 400n : 0n)),
    });
    const voteTallyData = encodeVoteTallyAccount({
      bump: 255,
      marketKind: "Core",
      outcome: 1,
      payer: TAKER,
      market,
      seenMask: 0b1,
    });
    const optimisticTallyData = encodeOptimisticTallyAccount({
      bump: 252,
      marketKind: "Pool",
      rulingOutcome: 2,
      refundBothBonds: true,
      payer: TAKER,
      market: poolPda,
      seenMask: 0b11,
    });
    const optimisticStateData = encodeOptimisticStateAccount({
      bump: 253,
      authBump: 254,
      vaultBump: 255,
      marketKind: "Pool",
      status: "Proposed",
      proposedOutcome: 2,
      finalOutcome: 0,
      refundBothBonds: false,
      proposerClaimed: false,
      challengerClaimed: false,
      reserved: 0,
      market: poolPda,
      proposer: TAKER,
      challenger: SYS_PROGRAM_ID,
      bondAmount: 500n,
      proposedAt: 1_000_100n,
      challengeDeadline: 1_003_700n,
    });
    const statePda = deriveOptimisticStatePda(PROGRAM_ID, poolPda);
    const betData = encodeBetAccount({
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
      maker: TAKER,
      taker: SYS_PROGRAM_ID,
      mint: MINT,
      vault: deriveBetVaultPda(PROGRAM_ID, market),
      makerStake: 10n,
      takerStake: 20n,
      acceptDeadline: 1_760_000_100n,
      lockedAt: 0n,
      expiry: 1_760_003_600n,
      resolveDeadline: 1_760_007_200n,
      termsHash: TERMS_HASH,
      makerMutualOutcome: 255,
      makerMutualDeadline: 0n,
      takerMutualOutcome: 255,
      takerMutualDeadline: 0n,
      resolver: sampleResolverInline(),
    });
    const poolData = encodePoolAccount({
      bump: 255,
      authBump: 254,
      vaultBump: 253,
      status: "Open",
      numOutcomes: 3,
      activeOutcomesCount: 2,
      finalOutcome: 0,
      poolSeed: 5n,
      createdSlot: 123n,
      createdAt: 1_760_000_000n,
      creator: TAKER,
      mint: MINT,
      vault: derivePoolVaultPda(PROGRAM_ID, poolPda),
      gateSigner: SYS_PROGRAM_ID,
      bettingCloseTime: 1_760_003_000n,
      expiry: 1_760_003_600n,
      resolveDeadline: 1_760_007_200n,
      maxStakePerUser: 0n,
      totalPool: 1_000n,
      outcomePools: Array.from({ length: 32 }, (_, index) => (index < 2 ? 500n : 0n)),
      termsHash: TERMS_HASH,
      resolver: sampleResolverInline(),
    });

    const entry = (pubkey: string, data: Uint8Array) => ({
      pubkey,
      account: {
        data: b64(data),
        executable: false,
        lamports: 1,
        owner: PROGRAM_ID,
        rentEpoch: 0,
      },
    });
    const filterOffsets: number[] = [];
    const { client, calls } = mockRpc({
      getProgramAccounts: (params) => {
        const config = params[1] as {
          filters: Array<{ memcmp: { offset: number; bytes: string } }>;
        };
        const [discFilter, walletFilter] = config.filters;
        expect(walletFilter.memcmp.bytes).toBe(TAKER);
        const offset = walletFilter.memcmp.offset;
        filterOffsets.push(offset);
        if (offset === 42) return [entry(positionPda, positionData)];
        if (offset === 11) return [entry(deriveTallyPda(PROGRAM_ID, market, 1), voteTallyData)];
        if (offset === 12) {
          return [entry(deriveOptimisticTallyPda(PROGRAM_ID, poolPda, 2, true), optimisticTallyData)];
        }
        if (offset === 51) return [entry(statePda, optimisticStateData)];
        if (offset === 83) return [entry(statePda, optimisticStateData)];
        if (offset === 39) {
          if (discFilter.memcmp.bytes === encodeBase58(BET_DISCRIMINATOR)) {
            return [entry(market, betData)];
          }
          return [entry(poolPda, poolData)];
        }
        if (offset === 71) return [entry(market, betData)];
        return [];
      },
    });
    const result = await client.listUserPositionsAndDuties(PROGRAM_ID, TAKER);
    expect(filterOffsets).toEqual([42, 11, 12, 51, 83, 39, 71, 39, 42, 43]);
    expect(calls.every((call) => call.method === "getProgramAccounts")).toBe(true);
    expect(result.rpcLimited).toBe(false);
    expect(result.poolPositions).toHaveLength(1);
    expect(result.poolPositions[0].address).toBe(positionPda);
    expect(result.voteTallies).toHaveLength(1);
    expect(result.optimisticTallies).toHaveLength(1);
    expect(result.optimisticTallies[0].account.refundBothBonds).toBe(true);
    expect(result.optimisticStates).toHaveLength(1);
    expect(result.optimisticStates[0].address).toBe(statePda);
    expect(result.bets).toHaveLength(1);
    expect(result.bets[0].account.maker).toBe(TAKER);
    expect(result.pools).toHaveLength(1);
    expect(result.pools[0].address).toBe(poolPda);
    expect(result.orders).toEqual([]);
    expect(result.orderFills).toEqual([]);
    expect(result.immediatelyClosableAccounts).toEqual([]);

    const limited = mockRpc({
      getProgramAccounts: () => {
        throw new Error("rate limited: -32005");
      },
    });
    const limitedResult = await limited.client.listUserPositionsAndDuties(PROGRAM_ID, TAKER);
    expect(limitedResult.rpcLimited).toBe(true);
    expect(limitedResult.poolPositions).toHaveLength(0);
    expect(limitedResult.bets).toHaveLength(0);
    expect(limitedResult.orders).toHaveLength(0);
    expect(limitedResult.orderFills).toHaveLength(0);
    expect(limitedResult.immediatelyClosableAccounts).toHaveLength(0);
    expect(limited.calls).toHaveLength(1);
  });

  it("discovers tombstoned-parent child PDAs as immediately closable for rent reclamation", async () => {
    const tombBet = deriveBetPda(PROGRAM_ID, MAKER, 12n);
    const tombPool = derivePoolPda(PROGRAM_ID, MAKER, 8n);
    const tombOrder = deriveOrderPda(PROGRAM_ID, MAKER, 11n).address;
    const positionPda = derivePositionPda(PROGRAM_ID, tombPool, TAKER);
    const voteTallyPda = deriveTallyPda(PROGRAM_ID, tombBet, 1);
    const optimisticTallyPda = deriveOptimisticTallyPda(PROGRAM_ID, tombBet, 1, false);
    const fillPda = deriveOrderFillPda(PROGRAM_ID, tombOrder, TAKER).address;
    const tombstoneBytes = (kind: number): Uint8Array => {
      const bytes = new Uint8Array(CLOSED_MARKET_TOMBSTONE_LEN);
      bytes.set(CLOSED_MARKET_DISCRIMINATOR, 0);
      bytes[8] = kind;
      return bytes;
    };
    const tombstoneByParent = new Map<string, Uint8Array>([
      [tombBet, tombstoneBytes(MARKET_KIND_CODES.Core)],
      [tombPool, tombstoneBytes(MARKET_KIND_CODES.Pool)],
      [tombOrder, tombstoneBytes(MARKET_KIND_CODES.Order)],
    ]);
    const positionData = encodePoolPositionAccount({
      bump: 254,
      claimed: false,
      pool: tombPool,
      bettor: TAKER,
      totalStake: 100n,
      outcomeStakes: Array.from({ length: 32 }, (_, i) => (i === 0 ? 100n : 0n)),
    });
    const tallyData = encodeVoteTallyAccount({
      bump: 254,
      marketKind: "Core",
      outcome: 1,
      payer: TAKER,
      market: tombBet,
      seenMask: 1,
    });
    const optimisticTallyData = encodeOptimisticTallyAccount({
      bump: 252,
      marketKind: "Core",
      rulingOutcome: 1,
      refundBothBonds: false,
      payer: TAKER,
      market: tombBet,
      seenMask: 1,
    });
    const fillData = encodeOrderFillAccount({
      bump: 255,
      claimed: false,
      order: tombOrder,
      filler: TAKER,
      takerStake: 100n,
      matchedMakerStake: 40n,
    });
    const entry = (pubkey: string, data: Uint8Array) => ({
      pubkey,
      account: {
        data: b64(data),
        executable: false,
        lamports: 1,
        owner: PROGRAM_ID,
        rentEpoch: 0,
      },
    });
    const { client, calls } = mockRpc({
      getProgramAccounts: (params) => {
        const config = params[1] as {
          filters: Array<{ memcmp: { offset: number; bytes: string } }>;
        };
        const disc = config.filters[0].memcmp.bytes;
        const second = config.filters[1];
        if (second === undefined) return [];
        const offset = second.memcmp.offset;
        if (disc === encodeBase58(POOL_POSITION_DISCRIMINATOR) && offset === 42) {
          return [entry(positionPda, positionData)];
        }
        if (disc === encodeBase58(VOTE_TALLY_DISCRIMINATOR) && offset === 11) {
          return [entry(voteTallyPda, tallyData)];
        }
        if (disc === encodeBase58(OPTIMISTIC_TALLY_DISCRIMINATOR) && offset === 12) {
          return [entry(optimisticTallyPda, optimisticTallyData)];
        }
        if (disc === encodeBase58(ORDER_FILL_DISCRIMINATOR) && offset === 42) {
          return [entry(fillPda, fillData)];
        }
        return [];
      },
      getMultipleAccounts: (params) => {
        const addresses = params[0] as string[];
        return {
          context: { slot: 1 },
          value: addresses.map((address) => {
            const data = tombstoneByParent.get(address);
            if (data === undefined) return null;
            return {
              data: b64(data),
              executable: false,
              lamports: 1,
              owner: PROGRAM_ID,
              rentEpoch: 0,
            };
          }),
        };
      },
    });

    const result = await client.listUserPositionsAndDuties(PROGRAM_ID, TAKER);
    expect(result.rpcLimited).toBe(false);
    expect(result.pools).toEqual([]);
    expect(result.bets).toEqual([]);
    expect(result.orders).toEqual([]);

    expect(result.poolPositions).toHaveLength(1);
    expect(result.poolPositions[0]).toMatchObject({
      address: positionPda,
      parentTombstoned: true,
      immediatelyClosable: true,
      rentReclaimable: true,
      parentTombstone: { tombstoned: true, marketKind: 2, kindName: "pool" },
    });
    expect(result.voteTallies).toHaveLength(1);
    expect(result.voteTallies[0]).toMatchObject({
      address: voteTallyPda,
      parentTombstoned: true,
      immediatelyClosable: true,
      parentTombstone: { tombstoned: true, marketKind: 1, kindName: "core" },
    });
    expect(result.optimisticTallies).toHaveLength(1);
    expect(result.optimisticTallies[0]).toMatchObject({
      address: optimisticTallyPda,
      parentTombstoned: true,
      immediatelyClosable: true,
      parentTombstone: { tombstoned: true, marketKind: 1, kindName: "core" },
    });
    expect(result.orderFills).toHaveLength(1);
    expect(result.orderFills[0]).toMatchObject({
      address: fillPda,
      parentTombstoned: true,
      immediatelyClosable: true,
      parentTombstone: { tombstoned: true, marketKind: 3, kindName: "order" },
    });
    expect(result.immediatelyClosableAccounts).toHaveLength(4);
    expect(
      result.immediatelyClosableAccounts.map((item: SolanaClosableChildAccount) => item.kind).sort(),
    ).toEqual(["optimistic_tally", "order_fill", "pool_position", "vote_tally"]);
    expect(result.immediatelyClosableAccounts.map((item) => item.parent)).toEqual([
      tombPool,
      tombBet,
      tombBet,
      tombOrder,
    ]);
    expect(calls.some((call) => call.method === "getMultipleAccounts")).toBe(true);
  });

  it("fetches orders/fills, tolerates 9-byte tombstones and lists program markets", async () => {
    const orderPda = deriveOrderPda(PROGRAM_ID, MAKER, 21n).address;
    const fillPda = deriveOrderFillPda(PROGRAM_ID, orderPda, TAKER).address;
    const orderData = encodeOrderAccount({
      bump: 255,
      authBump: 254,
      vaultBump: 253,
      status: "Open",
      finalOutcome: "Void",
      makerClaimed: false,
      unmatchedWithdrawn: false,
      fillerCount: 1,
      orderSeed: 21n,
      createdSlot: 123n,
      createdAt: 1_760_000_000n,
      maker: MAKER,
      mint: MINT,
      vault: deriveOrderVaultPda(PROGRAM_ID, orderPda).address,
      gateSigner: SYS_PROGRAM_ID,
      totalMakerStake: 300n,
      totalTakerStake: 700n,
      filledTakerStake: 100n,
      matchedMakerStake: 42n,
      claimedFillerStake: 0n,
      minFillAmount: 50n,
      maxFillPerUser: 250n,
      fillCloseTime: 1_760_001_000n,
      expiry: 1_760_005_000n,
      resolveDeadline: 1_760_010_000n,
      termsHash: TERMS_HASH,
      resolver: sampleResolverInline(),
    });
    const fillData = encodeOrderFillAccount({
      bump: 255,
      claimed: false,
      order: orderPda,
      filler: TAKER,
      takerStake: 100n,
      matchedMakerStake: 42n,
    });
    const tombstoneBytes = (kind: number): Uint8Array => {
      const bytes = new Uint8Array(CLOSED_MARKET_TOMBSTONE_LEN);
      bytes.set(CLOSED_MARKET_DISCRIMINATOR, 0);
      bytes[8] = kind;
      return bytes;
    };
    const poolLegacy = encodePoolAccount({
      bump: 255,
      authBump: 254,
      vaultBump: 253,
      status: "Resolved",
      numOutcomes: 2,
      activeOutcomesCount: 2,
      finalOutcome: 1,
      poolSeed: 33n,
      createdSlot: 123n,
      createdAt: 1_760_000_000n,
      creator: TAKER,
      mint: MINT,
      vault: derivePoolVaultPda(PROGRAM_ID, derivePoolPda(PROGRAM_ID, TAKER, 33n)),
      gateSigner: SYS_PROGRAM_ID,
      bettingCloseTime: 1_760_001_000n,
      expiry: 1_760_002_000n,
      resolveDeadline: 1_760_003_000n,
      maxStakePerUser: 0n,
      totalPool: 500n,
      outcomePools: Array.from({ length: 32 }, (_, i) => (i === 0 ? 500n : 0n)),
      termsHash: TERMS_HASH,
      resolver: sampleResolverInline(),
    });
    const poolV12 = encodePoolAccount({
      bump: 255,
      authBump: 254,
      vaultBump: 253,
      status: "Resolved",
      numOutcomes: 2,
      activeOutcomesCount: 2,
      finalOutcome: 1,
      poolSeed: 34n,
      createdSlot: 123n,
      createdAt: 1_760_000_000n,
      creator: TAKER,
      mint: MINT,
      vault: derivePoolVaultPda(PROGRAM_ID, derivePoolPda(PROGRAM_ID, TAKER, 34n)),
      gateSigner: SYS_PROGRAM_ID,
      bettingCloseTime: 1_760_001_000n,
      expiry: 1_760_002_000n,
      resolveDeadline: 1_760_003_000n,
      maxStakePerUser: 0n,
      totalPool: 500n,
      outcomePools: Array.from({ length: 32 }, (_, i) => (i === 0 ? 500n : 0n)),
      termsHash: TERMS_HASH,
      resolver: sampleResolverInline(),
      claimedEligibleStake: 500n,
    });
    const legacyPoolPda = derivePoolPda(PROGRAM_ID, TAKER, 33n);
    const v12PoolPda = derivePoolPda(PROGRAM_ID, TAKER, 34n);
    const legacy1015 = poolLegacy.subarray(0, POOL_ACCOUNT_V1_1_LEN);
    const tombstonePda = deriveBetPda(PROGRAM_ID, MAKER, 44n);
    const entry = (pubkey: string, data: Uint8Array) => ({
      pubkey,
      account: {
        data: b64(data),
        executable: false,
        lamports: 1,
        owner: PROGRAM_ID,
        rentEpoch: 0,
      },
    });

    const { client, calls } = mockRpc({
      getAccountInfo: (params) => {
        const address = params[0] as string;
        const data =
          address === orderPda
            ? orderData
            : address === fillPda
              ? fillData
              : address === tombstonePda
                ? tombstoneBytes(MARKET_KIND_CODES.Order)
                : null;
        if (data === null) return { context: { slot: 1 }, value: null };
        return {
          context: { slot: 1 },
          value: {
            data: b64(data),
            executable: false,
            lamports: 1,
            owner: PROGRAM_ID,
            rentEpoch: 0,
          },
        };
      },
      getProgramAccounts: (params) => {
        const config = params[1] as {
          filters: Array<{ memcmp: { offset: number; bytes: string } }>;
        };
        const disc = config.filters[0].memcmp.bytes;
        if (disc === encodeBase58(CLOSED_MARKET_DISCRIMINATOR)) {
          return [entry(tombstonePda, tombstoneBytes(MARKET_KIND_CODES.Core))];
        }
        if (disc === encodeBase58(ORDER_DISCRIMINATOR)) {
          if (config.filters.length === 1) return [entry(orderPda, orderData)];
          return [entry(orderPda, orderData)];
        }
        if (disc === encodeBase58(ORDER_FILL_DISCRIMINATOR)) {
          return [entry(fillPda, fillData)];
        }
        if (disc === encodeBase58(POOL_DISCRIMINATOR)) {
          return [
            entry(legacyPoolPda, legacy1015),
            entry(v12PoolPda, poolV12),
            // A broken RPC that ignores the memcmp filter must not crash listing.
            entry(tombstonePda, tombstoneBytes(MARKET_KIND_CODES.Pool)),
          ];
        }
        if (disc === encodeBase58(BET_DISCRIMINATOR)) {
          return [entry(tombstonePda, tombstoneBytes(MARKET_KIND_CODES.Core))];
        }
        return [];
      },
    });

    const order = await client.fetchOrderAccount(orderPda, PROGRAM_ID);
    expect(order).toMatchObject({
      orderSeed: 21n,
      maker: MAKER,
      totalMakerStake: 300n,
      filledTakerStake: 100n,
      matchedMakerStake: 42n,
    });
    expect(await client.fetchOrderAccount(tombstonePda, PROGRAM_ID)).toBeNull();
    expect(await client.getOrderAccount(orderPda)).toMatchObject({ orderSeed: 21n });
    expect(await fetchOrderAccount(client, orderPda, PROGRAM_ID)).toMatchObject({
      orderSeed: 21n,
    });
    expect(await client.fetchOrderFillAccount(fillPda, PROGRAM_ID)).toEqual({
      bump: 255,
      claimed: false,
      order: orderPda,
      filler: TAKER,
      takerStake: 100n,
      matchedMakerStake: 42n,
    });
    expect(await fetchOrderFillAccount(client, fillPda, PROGRAM_ID)).toMatchObject({
      filler: TAKER,
    });
    expect(await client.fetchMarketTombstone(tombstonePda)).toEqual({
      tombstoned: true,
      marketKind: 3,
      kindName: "order",
    });
    expect(await client.fetchMarketTombstone(orderPda)).toBeNull();
    expect(await fetchMarketTombstone(client, tombstonePda)).toMatchObject({
      kindName: "order",
    });
    expect(await client.getBetAccount(tombstonePda)).toBeNull();
    expect(await client.fetchBetAccount(tombstonePda, PROGRAM_ID)).toBeNull();

    const fillsForFiller = await client.listOrderFillAccountsForFiller(PROGRAM_ID, TAKER);
    expect(fillsForFiller).toHaveLength(1);
    expect(fillsForFiller[0].address).toBe(fillPda);
    expect(await listOrderFillAccountsForFiller(client, PROGRAM_ID, TAKER)).toHaveLength(1);
    const fillsForOrder = await client.listOrderFillAccountsForOrder(PROGRAM_ID, orderPda);
    expect(fillsForOrder).toHaveLength(1);
    expect(await listOrderFillAccountsForOrder(client, PROGRAM_ID, orderPda)).toHaveLength(1);
    const fillerConfig = calls.find(
      (call) =>
        call.method === "getProgramAccounts" &&
        (call.params[1] as { filters: Array<{ memcmp: { bytes: string } }> }).filters[0]
          .memcmp.bytes === encodeBase58(ORDER_FILL_DISCRIMINATOR),
    )?.params[1] as {
      filters: Array<{ memcmp: { offset: number; bytes: string } }>;
      dataSlice: { length: number };
    };
    expect(fillerConfig.filters[1].memcmp).toEqual({
      offset: 42,
      bytes: encodeBase58(pubkeyToBytes(TAKER)),
    });
    expect(fillerConfig.dataSlice.length).toBe(ORDER_FILL_ACCOUNT_LEN);
    expect(
      calls
        .filter(
          (call) =>
            call.method === "getProgramAccounts" &&
            (call.params[1] as { filters: Array<{ memcmp: { bytes: string } }> }).filters[0]
              .memcmp.bytes === encodeBase58(ORDER_FILL_DISCRIMINATOR),
        )
        .some(
          (call) =>
            (
              call.params[1] as {
                filters: Array<{ memcmp: { offset: number; bytes: string } }>;
              }
            ).filters[1].memcmp.offset === 10,
        ),
    ).toBe(true);

    const orderAccounts = await client.listOrderAccounts(PROGRAM_ID);
    expect(orderAccounts).toHaveLength(1);
    expect(orderAccounts[0].account.orderSeed).toBe(21n);
    expect(await listOrderAccounts(client, PROGRAM_ID)).toHaveLength(1);
    expect(await client.listBetAccounts(PROGRAM_ID)).toEqual([]);
    const pools = await client.listPoolAccounts(PROGRAM_ID);
    expect(pools.map((entry) => entry.address)).toEqual([legacyPoolPda, v12PoolPda]);
    expect(pools[0].account.claimedEligibleStake).toBe(0n);
    expect(pools[1].account.claimedEligibleStake).toBe(500n);
    expect(await listPoolAccounts(client, PROGRAM_ID)).toHaveLength(2);
    expect(await listBetAccounts(client, PROGRAM_ID)).toEqual([]);

    const markets = await client.listProgramMarkets(PROGRAM_ID);
    expect(markets.bets).toEqual([]);
    expect(markets.pools.map((entry) => entry.address)).toEqual([legacyPoolPda, v12PoolPda]);
    expect(markets.orders.map((entry) => entry.address)).toEqual([orderPda]);
    expect(markets.tombstones).toEqual([
      { address: tombstonePda, marketKind: 1, kindName: "core" },
    ]);
    expect(await listProgramMarkets(client, PROGRAM_ID)).toMatchObject({
      tombstones: [{ address: tombstonePda, kindName: "core" }],
    });
  });

  it("reads recent prioritization fees with bigint conversion and bounded addresses", async () => {
    const { client, calls } = mockRpc({
      getRecentPrioritizationFees: () => [
        { slot: 123, prioritizationFee: 5000 },
        { slot: "124", prioritizationFee: "42" },
      ],
    });
    expect(await client.getRecentPrioritizationFees()).toEqual([
      { slot: 123n, prioritizationFee: 5000n },
      { slot: 124n, prioritizationFee: 42n },
    ]);
    expect(calls[0].method).toBe("getRecentPrioritizationFees");
    expect(calls[0].params).toEqual([]);
    const fees = await client.getRecentPrioritizationFees([TAKER]);
    expect(fees[0]).toEqual({ slot: 123n, prioritizationFee: 5000n });
    expect(calls[1].params).toEqual([[TAKER]]);
    await expect(client.getRecentPrioritizationFees(["bad"])).rejects.toThrow(
      /valid 32-byte Base58/,
    );
    await expect(
      client.getRecentPrioritizationFees(Array.from({ length: 129 }, () => TAKER)),
    ).rejects.toThrow(/128 addresses/);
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

describe("v1.2 tombstones, PoolAccount compatibility & Order codecs", () => {
  it("decodes 9-byte OBCLOSED tombstones and rejects malformed buffers", () => {
    expect(bytesToHex(CLOSED_MARKET_DISCRIMINATOR)).toBe("4f42434c4f534544");
    expect(OBCLOSED_DISCRIMINATOR).toBe(CLOSED_MARKET_DISCRIMINATOR);
    expect(CLOSED_MARKET_TOMBSTONE_LEN).toBe(9);
    expect(TOMBSTONE_ACCOUNT_LEN).toBe(9);

    for (const [kindName, marketKind] of [
      ["core", 1],
      ["pool", 2],
      ["order", 3],
    ] as const) {
      const bytes = new Uint8Array(CLOSED_MARKET_TOMBSTONE_LEN);
      bytes.set(CLOSED_MARKET_DISCRIMINATOR, 0);
      bytes[8] = marketKind;
      expect(decodeClosedMarketTombstone(bytes)).toEqual({ marketKind, kindName });
      expect(isTombstonedMarketData(bytes)).toBe(true);
      expect(isTombstonedMarketData(bytes, marketKind)).toBe(true);
      expect(isTombstonedMarketData(bytes, marketKind === 3 ? 1 : marketKind + 1)).toBe(false);
    }

    expect(decodeClosedMarketTombstone(new Uint8Array(8))).toBeNull();
    expect(decodeClosedMarketTombstone(new Uint8Array(10))).toBeNull();
    expect(decodeClosedMarketTombstone(new Uint8Array(9))).toBeNull();
    const unknownKind = new Uint8Array(9);
    unknownKind.set(CLOSED_MARKET_DISCRIMINATOR, 0);
    unknownKind[8] = 4;
    expect(decodeClosedMarketTombstone(unknownKind)).toBeNull();
    expect(isTombstonedMarketData(unknownKind)).toBe(false);
    expect(isTombstonedMarketData(CLOSED_MARKET_DISCRIMINATOR)).toBe(false);
  });

  it("supports legacy 1015-byte and v1.2 1023-byte PoolAccounts and writable ClaimPool pool", () => {
    const poolPda = derivePoolPda(PROGRAM_ID, MAKER, 42n);
    const base = {
      bump: 255,
      authBump: 254,
      vaultBump: 253,
      status: "Resolved" as const,
      numOutcomes: 2,
      activeOutcomesCount: 2,
      finalOutcome: 1,
      poolSeed: 42n,
      createdSlot: 123n,
      createdAt: 1_760_000_000n,
      creator: MAKER,
      mint: MINT,
      vault: derivePoolVaultPda(PROGRAM_ID, poolPda),
      gateSigner: SYS_PROGRAM_ID,
      bettingCloseTime: 1_760_001_000n,
      expiry: 1_760_002_000n,
      resolveDeadline: 1_760_003_000n,
      maxStakePerUser: 0n,
      totalPool: 500n,
      outcomePools: Array.from({ length: 32 }, (_, i) => (i === 0 ? 500n : 0n)),
      termsHash: TERMS_HASH,
      resolver: sampleResolverInline(),
    };
    expect(POOL_ACCOUNT_V1_1_LEN).toBe(1015);
    expect(POOL_ACCOUNT_LEN).toBe(1023);
    expect(POOL_ACCOUNT_CLAIM_TAIL_OFFSET).toBe(1015);

    const encoded = encodePoolAccount(base);
    expect(encoded).toHaveLength(POOL_ACCOUNT_LEN);
    const legacy1015 = encoded.slice(0, POOL_ACCOUNT_V1_1_LEN);
    expect(decodePoolAccount(legacy1015)).toMatchObject({
      ...base,
      claimedEligibleStake: 0n,
    });

    const tail = 0x1122334455667788n;
    const v12 = encodePoolAccount({ ...base, claimedEligibleStake: tail });
    expect(v12).toHaveLength(1023);
    expect(bytesToHex(v12.subarray(POOL_ACCOUNT_CLAIM_TAIL_OFFSET))).toBe("8877665544332211");
    expect(decodePoolAccount(v12)).toMatchObject({ ...base, claimedEligibleStake: tail });
    expect(decodePoolAccount(v12.subarray(0, POOL_ACCOUNT_V1_1_LEN)).claimedEligibleStake).toBe(
      0n,
    );

    const recipient = deriveAssociatedTokenAddress(TAKER, MINT);
    const claim = buildClaimPoolInstruction({
      programId: PROGRAM_ID,
      bettor: TAKER,
      poolPda,
      positionPda: derivePositionPda(PROGRAM_ID, poolPda, TAKER),
      vaultAuthPda: derivePoolAuthPda(PROGRAM_ID, poolPda),
      vaultPda: base.vault,
      mint: MINT,
      recipientTokenAccount: recipient,
    });
    expect(claim.keys[1]).toEqual({ pubkey: poolPda, isSigner: false, isWritable: true });
    expect(claim.data).toEqual(new Uint8Array([17]));
  });

  it("round-trips OrderAccount/OrderFillAccount and computes zero-dust payouts", () => {
    const orderPda = deriveOrderPda(PROGRAM_ID, MAKER, 5n).address;
    const fillPda = deriveOrderFillPda(PROGRAM_ID, orderPda, TAKER).address;
    expect(ORDER_SEED).toBe("order");
    expect(ORDER_AUTH_SEED).toBe("order_auth");
    expect(ORDER_VAULT_SEED).toBe("order_vault");
    expect(ORDER_FILL_SEED).toBe("order_fill");
    expect(ORDER_STATUS_CODES).toEqual({ Open: 1, Cancelled: 3, Resolved: 4 });
    expect(ORDER_ACCOUNT_FIXED_LEN).toBe(283);
    expect(ORDER_ACCOUNT_LEN).toBe(803);
    expect(ORDER_FILL_ACCOUNT_LEN).toBe(90);
    expect(MARKET_KIND_CODES).toEqual({ Core: 1, Pool: 2, Order: 3 });

    const order: OrderAccountData = {
      bump: 255,
      authBump: 254,
      vaultBump: 253,
      status: "Open",
      finalOutcome: "Void",
      makerClaimed: false,
      unmatchedWithdrawn: false,
      fillerCount: 1,
      orderSeed: 5n,
      createdSlot: 123n,
      createdAt: 1_760_000_000n,
      maker: MAKER,
      mint: MINT,
      vault: deriveOrderVaultPda(PROGRAM_ID, orderPda).address,
      gateSigner: SYS_PROGRAM_ID,
      totalMakerStake: 1_000n,
      totalTakerStake: 2_000n,
      filledTakerStake: 600n,
      matchedMakerStake: 400n,
      claimedFillerStake: 100n,
      minFillAmount: 50n,
      maxFillPerUser: 500n,
      fillCloseTime: 1_760_001_000n,
      expiry: 1_760_002_000n,
      resolveDeadline: 1_760_003_000n,
      termsHash: TERMS_HASH,
      resolver: sampleResolverInline(),
    };
    const encodedOrder = encodeOrderAccount(order);
    expect(encodedOrder).toHaveLength(ORDER_ACCOUNT_LEN);
    expect(encodedOrder.subarray(0, 8)).toEqual(ORDER_DISCRIMINATOR);
    expect(encodedOrder[11]).toBe(1);
    expect(decodeOrderAccount(encodedOrder)).toEqual(order);
    expect(
      decodeOrderAccount(
        encodeOrderAccount({ ...order, status: "Cancelled", finalOutcome: "MakerWins" }),
      ).status,
    ).toBe("Cancelled");
    expect(() =>
      encodeOrderAccount({ ...order, status: "Locked" as never }),
    ).toThrow(/Unknown OrderStatus/);

    const fill: OrderFillAccountData = {
      bump: 254,
      claimed: false,
      order: orderPda,
      filler: TAKER,
      takerStake: 250n,
      matchedMakerStake: 100n,
    };
    const encodedFill = encodeOrderFillAccount(fill);
    expect(encodedFill).toHaveLength(ORDER_FILL_ACCOUNT_LEN);
    expect(encodedFill.subarray(0, 8)).toEqual(ORDER_FILL_DISCRIMINATOR);
    expect(decodeOrderFillAccount(encodedFill)).toEqual(fill);
    expect(() => decodeOrderFillAccount(encodedFill.subarray(0, 40))).toThrow(/Truncated/);
    expect(() => decodeOrderFillAccount(encodedOrder)).toThrow(/discriminator/);

    expect(computeSolanaOrderMakerPayout({ ...order, finalOutcome: "Void" })).toBe(1_000n);
    expect(computeSolanaOrderMakerPayout({ ...order, finalOutcome: "MakerWins" })).toBe(1_600n);
    expect(computeSolanaOrderMakerPayout({ ...order, finalOutcome: "TakerWins" })).toBe(600n);
    expect(
      computeSolanaOrderMakerPayout({
        ...order,
        finalOutcome: "Void",
        unmatchedWithdrawn: true,
      }),
    ).toBe(400n);
    expect(
      computeSolanaOrderMakerPayout({
        ...order,
        finalOutcome: "MakerWins",
        unmatchedWithdrawn: true,
      }),
    ).toBe(1_000n);
    expect(
      computeSolanaOrderMakerPayout({
        ...order,
        finalOutcome: "TakerWins",
        unmatchedWithdrawn: true,
      }),
    ).toBe(0n);
    expect(computeSolanaOrderFillerPayout({ ...order, finalOutcome: "Void" }, fill)).toBe(250n);
    expect(computeSolanaOrderFillerPayout({ ...order, finalOutcome: "MakerWins" }, fill)).toBe(0n);
    expect(computeSolanaOrderFillerPayout({ ...order, finalOutcome: "TakerWins" }, fill)).toBe(
      350n,
    );
    expect(() =>
      computeSolanaOrderMakerPayout({ ...order, matchedMakerStake: 1_001n }),
    ).toThrow(/matchedMakerStake/);
    expect(fillPda).toBe(deriveOrderFillPda(PROGRAM_ID, orderPda, TAKER).address);
  });

  it("encodes Tags 27..=38 payloads and builders with exact account metas", () => {
    const orderPda = deriveOrderPda(PROGRAM_ID, MAKER, 9n).address;
    const orderAuth = deriveOrderAuthPda(PROGRAM_ID, orderPda).address;
    const orderVault = deriveOrderVaultPda(PROGRAM_ID, orderPda).address;
    const orderFillPda = deriveOrderFillPda(PROGRAM_ID, orderPda, TAKER).address;
    const poolPda = derivePoolPda(PROGRAM_ID, MAKER, 9n);
    const poolAuth = derivePoolAuthPda(PROGRAM_ID, poolPda);
    const poolVault = derivePoolVaultPda(PROGRAM_ID, poolPda);
    const recipient = deriveAssociatedTokenAddress(TAKER, MINT);
    const destination = MAKER;
    const statePda = deriveOptimisticStatePda(PROGRAM_ID, orderPda);
    const tallyPda = deriveTallyPda(PROGRAM_ID, orderPda, 1);
    const witnessSetPda = deriveWitnessSetPda(PROGRAM_ID, MAKER, 1n);

    expect(encodeCloseBetData()).toEqual(new Uint8Array([27]));
    expect(encodeClosePoolData()).toEqual(new Uint8Array([28]));
    const createOrderPayload = {
      orderSeed: 9n,
      gateSigner: SYS_PROGRAM_ID,
      totalMakerStake: 300n,
      totalTakerStake: 700n,
      minFillAmount: 50n,
      maxFillPerUser: 250n,
      fillCloseTime: 100n,
      expiry: 200n,
      resolveDeadline: 300n,
      termsHash: TERMS_HASH,
      resolver: sampleResolverInline(),
    };
    const createOrderData = encodeCreateOrderData(createOrderPayload);
    expect(createOrderData[0]).toBe(29);
    expect(createOrderData).toEqual(
      encodeOpenBetInstruction({ name: "CreateOrder", ...createOrderPayload }),
    );
    const fillOrderData = encodeFillOrderData({
      amount: 100n,
      expectedUserFillBefore: 0n,
      gateDeadline: 1800000000n,
      ed25519IxIndex: null,
    });
    expect(Array.from(fillOrderData)).toEqual(
      Array.from(
        encodeOpenBetInstruction({
          name: "FillOrder",
          amount: 100n,
          expectedUserFillBefore: 0n,
          gateDeadline: 1800000000n,
          ed25519IxIndex: null,
        }),
      ),
    );
    expect(Array.from(encodeCancelOrderData())).toEqual([31]);
    expect(Array.from(encodeVoidUnmatchedOrderData())).toEqual([32]);
    expect(Array.from(encodeWithdrawUnmatchedOrderData())).toEqual([33]);
    expect(Array.from(encodeResolveOrderData(2))).toEqual([34, 2]);
    expect(Array.from(encodeResolveOrderData({ outcomeOrFlag: 1 }))).toEqual([34, 1]);
    expect(Array.from(encodeTriggerTimeoutVoidOrderData())).toEqual([35]);
    expect(Array.from(encodeClaimOrderData())).toEqual([36]);
    expect(Array.from(encodeCloseOrderData())).toEqual([37]);
    expect(Array.from(encodeCloseOrderFillData())).toEqual([38]);
    expect(() => encodeResolveOrderData(256)).toThrow(/outcomeOrFlag/);

    const closeBet = buildCloseBetInstruction({
      programId: PROGRAM_ID,
      maker: MAKER,
      bet: orderPda,
      vaultAuth: orderAuth,
      vault: orderVault,
      mint: MINT,
      dustRecipient: recipient,
      destination,
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
      optimisticState: statePda,
    });
    expect(closeBet.keys.map((key) => [key.pubkey, key.isSigner, key.isWritable])).toEqual([
      [MAKER, true, false],
      [orderPda, false, true],
      [orderAuth, false, false],
      [orderVault, false, true],
      [MINT, false, false],
      [recipient, false, true],
      [destination, false, true],
      [SPL_TOKEN_PROGRAM_ID, false, false],
      [statePda, false, false],
    ]);
    expect(closeBet.data).toEqual(new Uint8Array([27]));
    expect(() =>
      buildCloseBetInstruction({
        programId: PROGRAM_ID,
        maker: MAKER,
        bet: orderPda,
        vaultAuth: orderAuth,
        vault: orderVault,
        mint: MINT,
        dustRecipient: orderVault,
        destination,
      }),
    ).toThrow(/dustRecipientTokenAccount/);
    expect(() =>
      buildCloseBetInstruction({
        programId: PROGRAM_ID,
        maker: MAKER,
        bet: orderPda,
        vaultAuth: orderAuth,
        vault: orderVault,
        mint: MINT,
        dustRecipient: recipient,
        destination: orderPda,
      }),
    ).toThrow(/destinationLamports/);

    const closePool = buildClosePoolInstruction({
      programId: PROGRAM_ID,
      creator: MAKER,
      pool: poolPda,
      vaultAuth: poolAuth,
      vault: poolVault,
      mint: MINT,
      dustRecipient: recipient,
      destination,
    });
    expect(closePool.keys.slice(0, 2)).toEqual([
      { pubkey: MAKER, isSigner: true, isWritable: false },
      { pubkey: poolPda, isSigner: false, isWritable: true },
    ]);
    expect(closePool.data).toEqual(new Uint8Array([28]));

    const createOrder = buildCreateOrderInstruction({
      programId: PROGRAM_ID,
      maker: MAKER,
      orderPda,
      vaultAuthPda: orderAuth,
      vaultPda: orderVault,
      mint: MINT,
      makerTokenAccount: recipient,
      witnessSet: witnessSetPda,
      args: { ...createOrderPayload, resolver: sampleResolverSet() },
    });
    expect(createOrder.keys.map((key) => [key.pubkey, key.isSigner, key.isWritable])).toEqual([
      [MAKER, true, true],
      [orderPda, false, true],
      [orderAuth, false, false],
      [orderVault, false, true],
      [MINT, false, false],
      [recipient, false, true],
      [SPL_TOKEN_PROGRAM_ID, false, false],
      [SYS_PROGRAM_ID, false, false],
      [SYSVAR_RENT_ID, false, false],
      [witnessSetPda, false, false],
    ]);
    expect(createOrder.data).toEqual(
      encodeCreateOrderData({ ...createOrderPayload, resolver: sampleResolverSet() }),
    );
    expect(() =>
      buildCreateOrderInstruction({
        programId: PROGRAM_ID,
        maker: MAKER,
        orderPda,
        vaultAuthPda: orderAuth,
        vaultPda: orderVault,
        mint: MINT,
        makerTokenAccount: recipient,
        args: { ...createOrderPayload, resolver: sampleResolverPyth() },
      }),
    ).toThrow(/pythPriceAccount/);
    const createOrderPyth = buildCreateOrderInstruction({
      programId: PROGRAM_ID,
      maker: MAKER,
      orderPda,
      vaultAuthPda: orderAuth,
      vaultPda: orderVault,
      mint: MINT,
      makerTokenAccount: recipient,
      pythPriceUpdate: WITNESS_3,
      args: { ...createOrderPayload, resolver: sampleResolverPyth() },
    });
    expect(createOrderPyth.keys[9]).toEqual({
      pubkey: WITNESS_3,
      isSigner: false,
      isWritable: false,
    });

    const fillOrder = buildFillOrderInstruction({
      programId: PROGRAM_ID,
      filler: TAKER,
      orderPda,
      orderFillPda,
      vaultPda: orderVault,
      mint: MINT,
      fillerTokenAccount: recipient,
      args: {
        amount: 100n,
        expectedUserFillBefore: 0n,
        gateDeadline: 1800000000n,
        ed25519IxIndex: 2,
      },
    });
    expect(fillOrder.keys.map((key) => [key.pubkey, key.isSigner, key.isWritable])).toEqual([
      [TAKER, true, true],
      [orderPda, false, true],
      [orderFillPda, false, true],
      [orderVault, false, true],
      [MINT, false, false],
      [recipient, false, true],
      [SPL_TOKEN_PROGRAM_ID, false, false],
      [SYS_PROGRAM_ID, false, false],
      [SYSVAR_INSTRUCTIONS_ID, false, false],
    ]);
    expect(fillOrder.data).toEqual(
      encodeFillOrderData({
        amount: 100n,
        expectedUserFillBefore: 0n,
        gateDeadline: 1800000000n,
        ed25519IxIndex: 2,
      }),
    );
    const fillOrderDirect = buildFillOrderInstruction({
      programId: PROGRAM_ID,
      filler: TAKER,
      order: orderPda,
      orderFill: orderFillPda,
      vault: orderVault,
      mint: MINT,
      fillerTokenAccount: recipient,
      gateSigner: WITNESS_2,
      amount: 100n,
      expectedUserFillBefore: null,
      gateDeadline: 0n,
      ed25519IxIndex: null,
    });
    expect(fillOrderDirect.keys[8]).toEqual({
      pubkey: WITNESS_2,
      isSigner: true,
      isWritable: false,
    });

    const cancelOrder = buildCancelOrderInstruction({
      programId: PROGRAM_ID,
      maker: MAKER,
      orderPda,
      vaultAuthPda: orderAuth,
      vaultPda: orderVault,
      mint: MINT,
      recipientTokenAccount: recipient,
    });
    expect(cancelOrder.keys[1]).toEqual({ pubkey: orderPda, isSigner: false, isWritable: true });
    expect(cancelOrder.data).toEqual(new Uint8Array([31]));
    const withdrawOrder = buildWithdrawUnmatchedOrderInstruction({
      programId: PROGRAM_ID,
      maker: MAKER,
      order: orderPda,
      vaultAuth: orderAuth,
      vault: orderVault,
      mint: MINT,
      recipientTokenAccount: recipient,
    });
    expect(withdrawOrder.keys.map((key) => key.pubkey)).toEqual([
      MAKER,
      orderPda,
      orderAuth,
      orderVault,
      MINT,
      recipient,
      SPL_TOKEN_PROGRAM_ID,
    ]);
    expect(withdrawOrder.data).toEqual(new Uint8Array([33]));

    expect(
      buildVoidUnmatchedOrderInstruction({ programId: PROGRAM_ID, order: orderPda }).keys,
    ).toEqual([{ pubkey: orderPda, isSigner: false, isWritable: true }]);
    expect(
      buildTriggerTimeoutVoidOrderInstruction({ programId: PROGRAM_ID, orderPda }).data,
    ).toEqual(new Uint8Array([35]));
    const resolveOrder = buildResolveOrderInstruction({
      programId: PROGRAM_ID,
      order: orderPda,
      proof: tallyPda,
      args: { outcomeOrFlag: 2 },
    });
    expect(resolveOrder.keys).toEqual([
      { pubkey: orderPda, isSigner: false, isWritable: true },
      { pubkey: tallyPda, isSigner: false, isWritable: false },
    ]);
    expect(resolveOrder.data).toEqual(new Uint8Array([34, 2]));

    const claimMaker = buildClaimOrderInstruction({
      programId: PROGRAM_ID,
      claimant: MAKER,
      order: orderPda,
      vaultAuth: orderAuth,
      vault: orderVault,
      mint: MINT,
      recipientTokenAccount: recipient,
    });
    expect(claimMaker.keys).toHaveLength(7);
    const claimFiller = buildClaimOrderInstruction({
      programId: PROGRAM_ID,
      claimant: TAKER,
      orderPda,
      vaultAuthPda: orderAuth,
      vaultPda: orderVault,
      mint: MINT,
      recipientTokenAccount: recipient,
      orderFill: orderFillPda,
    });
    expect(claimFiller.keys[7]).toEqual({
      pubkey: orderFillPda,
      isSigner: false,
      isWritable: true,
    });
    expect(claimFiller.data).toEqual(new Uint8Array([36]));
    expect(() =>
      buildClaimOrderInstruction({
        programId: PROGRAM_ID,
        claimant: MAKER,
        orderPda,
        vaultAuthPda: orderAuth,
        vaultPda: orderVault,
        mint: MINT,
        recipientTokenAccount: orderVault,
      }),
    ).toThrow(/recipientTokenAccount must not equal vaultPda/);

    const closeOrder = buildCloseOrderInstruction({
      programId: PROGRAM_ID,
      maker: MAKER,
      order: orderPda,
      vaultAuth: orderAuth,
      vault: orderVault,
      mint: MINT,
      dustRecipient: recipient,
      destination,
      optimisticState: statePda,
    });
    expect(closeOrder.keys[8]).toEqual({
      pubkey: statePda,
      isSigner: false,
      isWritable: false,
    });
    expect(closeOrder.data).toEqual(new Uint8Array([37]));
    const closeFill = buildCloseOrderFillInstruction({
      programId: PROGRAM_ID,
      filler: TAKER,
      order: orderPda,
      orderFill: orderFillPda,
      destination,
    });
    expect(closeFill.keys.map((key) => [key.pubkey, key.isSigner, key.isWritable])).toEqual([
      [TAKER, true, false],
      [orderPda, false, false],
      [orderFillPda, false, true],
      [destination, false, true],
    ]);
    expect(closeFill.data).toEqual(new Uint8Array([38]));
  });

  it("supports Order market_kind, order fill proofs and CloseOptimisticState caller routing", () => {
    const orderPda = deriveOrderPda(PROGRAM_ID, MAKER, 15n).address;
    const orderFillPda = deriveOrderFillPda(PROGRAM_ID, orderPda, TAKER).address;
    const statePda = deriveOptimisticStatePda(PROGRAM_ID, orderPda);
    const authPda = deriveOptimisticAuthPda(PROGRAM_ID, orderPda);
    const vaultPda = deriveOptimisticVaultPda(PROGRAM_ID, orderPda);
    const tallyPda = deriveOptimisticTallyPda(PROGRAM_ID, orderPda, 1, false);
    const recipient = deriveAssociatedTokenAddress(TAKER, MINT);

    expect(
      Array.from(
        encodeOpenBetInstruction({
          name: "RecordWitnessVotes",
          marketKind: "Order",
          outcome: 1,
          ed25519IxIndex: null,
        }),
      ),
    ).toEqual([6, 3, 1, 0]);
    expect(
      Array.from(
        encodeOpenBetInstruction({
          name: "ProposeOptimisticOutcome",
          marketKind: "Order",
          outcome: 2,
        }),
      ),
    ).toEqual([20, 3, 2]);
    expect(
      Array.from(
        encodeOpenBetInstruction({ name: "ChallengeOptimisticOutcome", marketKind: "Order" }),
      ),
    ).toEqual([21, 3]);
    expect(
      Array.from(
        encodeOpenBetInstruction({
          name: "RecordArbitrateVotes",
          marketKind: "Order",
          rulingOutcome: 1,
          refundBothBonds: false,
          ed25519IxIndex: null,
        }),
      ),
    ).toEqual([22, 3, 1, 0, 0]);
    expect(
      Array.from(
        encodeOpenBetInstruction({
          name: "ArbitrateOptimisticOutcome",
          marketKind: "Order",
          rulingOutcome: 1,
          refundBothBonds: false,
        }),
      ),
    ).toEqual([23, 3, 1, 0]);
    expect(
      Array.from(encodeOpenBetInstruction({ name: "ClaimOptimisticBond", marketKind: "Order" })),
    ).toEqual([24, 3]);
    expect(
      Array.from(encodeOpenBetInstruction({ name: "CloseOptimisticState", marketKind: "Order" })),
    ).toEqual([25, 3]);
    expect(
      Array.from(
        encodeOpenBetInstruction({
          name: "CloseOptimisticTally",
          marketKind: "Order",
          rulingOutcome: 1,
          refundBothBonds: false,
        }),
      ),
    ).toEqual([26, 3, 1, 0]);

    const recordWitness = buildRecordWitnessVotesInstruction({
      programId: PROGRAM_ID,
      payer: TAKER,
      marketPda: orderPda,
      tallyPda: deriveTallyPda(PROGRAM_ID, orderPda, 1),
      directWitnessSigners: [WITNESS_2],
      orderFillProofAccounts: [orderFillPda],
      args: { marketKind: "Order", outcome: 1, ed25519IxIndex: null },
    });
    expect(recordWitness.keys.slice(-2)).toEqual([
      { pubkey: WITNESS_2, isSigner: true, isWritable: false },
      { pubkey: orderFillPda, isSigner: false, isWritable: false },
    ]);
    expect(Array.from(recordWitness.data)).toEqual([6, 3, 1, 0]);

    const recordArbitrate = buildRecordArbitrateVotesInstruction({
      programId: PROGRAM_ID,
      payer: TAKER,
      marketPda: orderPda,
      optimisticStatePda: statePda,
      optimisticTallyPda: tallyPda,
      directArbiterSigners: [WITNESS_3],
      orderFillProofs: [orderFillPda],
      args: {
        marketKind: "Order",
        rulingOutcome: 1,
        refundBothBonds: false,
        ed25519IxIndex: null,
      },
    });
    expect(recordArbitrate.keys.slice(-2)).toEqual([
      { pubkey: WITNESS_3, isSigner: true, isWritable: false },
      { pubkey: orderFillPda, isSigner: false, isWritable: false },
    ]);
    expect(Array.from(recordArbitrate.data)).toEqual([22, 3, 1, 0, 0]);

    const closeState = buildCloseOptimisticStateInstruction({
      programId: PROGRAM_ID,
      caller: TAKER,
      proposer: MAKER,
      marketPda: orderPda,
      optimisticStatePda: statePda,
      optimisticAuthPda: authPda,
      optimisticVaultPda: vaultPda,
      mint: MINT,
      dustRecipientTokenAccount: recipient,
      destination: MAKER,
      args: { marketKind: "Order" },
    });
    expect(closeState.keys[0]).toEqual({ pubkey: TAKER, isSigner: true, isWritable: false });
    expect(closeState.keys[7]).toEqual({ pubkey: MAKER, isSigner: false, isWritable: true });
    expect(Array.from(closeState.data)).toEqual([25, 3]);
    expect(() =>
      buildCloseOptimisticStateInstruction({
        programId: PROGRAM_ID,
        caller: TAKER,
        proposer: MAKER,
        marketPda: orderPda,
        optimisticStatePda: statePda,
        optimisticAuthPda: authPda,
        optimisticVaultPda: vaultPda,
        mint: MINT,
        dustRecipientTokenAccount: recipient,
        destination: TAKER,
        args: { marketKind: "Order" },
      }),
    ).toThrow(/destination must equal state.proposer/);
    const proposerCall = buildCloseOptimisticStateInstruction({
      programId: PROGRAM_ID,
      caller: MAKER,
      proposer: MAKER,
      marketPda: orderPda,
      optimisticStatePda: statePda,
      optimisticAuthPda: authPda,
      optimisticVaultPda: vaultPda,
      mint: MINT,
      dustRecipientTokenAccount: recipient,
      destination: TAKER,
      args: { marketKind: "Order" },
    });
    expect(proposerCall.keys[7]).toEqual({ pubkey: TAKER, isSigner: false, isWritable: true });
  });

  it("signs, serializes, parses and verifies OrderInvite tickets", () => {
    const orderPda = deriveOrderPda(PROGRAM_ID, MAKER, 17n).address;
    const signer = keypair(121);
    const draft = {
      ticketKind: "order-invite" as const,
      programId: PROGRAM_ID,
      order: orderPda,
      createdSlot: "42",
      filler: TAKER,
      deadline: "1760001000",
    };
    const ticket: SolanaOrderInviteTicket = signSolanaOrderInviteTicket(signer.secretKey, draft);
    expect(ticket.ticketKind).toBe("order-invite");
    expect(ticket.signer).toBe(signer.pubkey);
    expect(ticket.createdSlot).toBe("42");
    expect(ticket.deadline).toBe("1760001000");
    expect(orderInviteTicketMessage(ticket)).toBe(
      formatSolanaOrderInviteMessage({
        programId: PROGRAM_ID,
        order: orderPda,
        createdSlot: 42n,
        filler: TAKER,
        deadline: 1_760_001_000n,
      }),
    );
    expect(verifySolanaOrderInviteTicket(ticket)).toBe(true);
    const json = serializeSolanaOrderInviteTicket(ticket);
    expect(parseSolanaOrderInviteTicket(json)).toEqual(ticket);
    expect(verifySolanaOrderInviteTicket({ ...ticket, deadline: "1760001001" })).toBe(false);
    expect(verifySolanaOrderInviteTicket({ ...ticket, filler: MAKER })).toBe(false);
    expect(() => parseSolanaOrderInviteTicket("{not json")).toThrow(/Failed to parse/);
    expect(() =>
      parseSolanaOrderInviteTicket(JSON.stringify({ ...ticket, ticketKind: "pool-invite" })),
    ).toThrow(/ticketKind/);
    expect(() =>
      parseSolanaOrderInviteTicket(JSON.stringify({ ...ticket, signature: "0x12" })),
    ).toThrow(/64-byte Ed25519 signature/);
    expect(() =>
      signSolanaOrderInviteTicket(signer.secretKey, { ...draft, signer: MAKER }),
    ).toThrow(/does not match/);
    expect(() => formatSolanaOrderInviteMessage({ ...draft, order: "bad" } as never)).toThrow();
  });
});

describe("ComputeBudget instruction builders", () => {
  it("encodes SetComputeUnitLimit and SetComputeUnitPrice", () => {
    expect(COMPUTE_BUDGET_PROGRAM_ID).toBe("ComputeBudget111111111111111111111111111111");
    const limit = buildSetComputeUnitLimitInstruction(200_000);
    expect(limit).toEqual({
      programId: COMPUTE_BUDGET_PROGRAM_ID,
      keys: [],
      data: new Uint8Array([2, 0x40, 0x0d, 0x03, 0x00]),
    });
    const price = buildSetComputeUnitPriceInstruction(1_000_000n);
    expect(price.programId).toBe(COMPUTE_BUDGET_PROGRAM_ID);
    expect(price.keys).toEqual([]);
    expect(price.data).toEqual(new Uint8Array([3, ...encodeU64LE(1_000_000n)]));
    expect(() => buildSetComputeUnitLimitInstruction(-1)).toThrow(/u32/);
    expect(() => buildSetComputeUnitLimitInstruction(2 ** 32)).toThrow(/u32/);
    expect(() => buildSetComputeUnitLimitInstruction(1.5)).toThrow(/u32/);
    expect(() => buildSetComputeUnitPriceInstruction(-1n)).toThrow(/u64/);
    expect(() => buildSetComputeUnitPriceInstruction(1n << 64n)).toThrow(/u64/);
  });
});

describe("Wallet Standard v1.0 discovery and mobile deep links", () => {
  function standardWalletFixture(options: {
    name?: string;
    withSend?: boolean;
    withSignTx?: boolean;
    withSignMessage?: boolean;
    address?: string;
    omitAddress?: boolean;
  } = {}) {
    const signer = keypair(130);
    const account: WalletStandardAccount = {
      ...(options.omitAddress === true ? {} : { address: options.address ?? signer.pubkey }),
      publicKey: pubkeyToBytes(signer.pubkey),
      chains: ["solana:devnet"],
      features: [],
    };
    const calls = {
      connect: [] as unknown[],
      disconnect: 0,
      signMessage: [] as unknown[],
      signTransaction: [] as unknown[],
      signAndSend: [] as unknown[],
    };
    const features: Record<string, unknown> = {
      "standard:connect": {
        connect: async (input?: { silent?: boolean }) => {
          calls.connect.push(input);
          return { accounts: [account] };
        },
      },
      "standard:disconnect": {
        disconnect: async () => {
          calls.disconnect += 1;
        },
      },
    };
    if (options.withSignMessage !== false) {
      features["solana:signMessage"] = {
        signMessage: async (input: { account: WalletStandardAccount; message: Uint8Array }) => {
          calls.signMessage.push(input);
          return [
            {
              signedMessage: input.message,
              signature: signSolanaOffchainMessage(
                signer.secretKey,
                new TextDecoder().decode(input.message),
              ),
            },
          ];
        },
      };
    }
    if (options.withSignTx !== false) {
      features["solana:signTransaction"] = {
        signTransaction: async (input: {
          account: WalletStandardAccount;
          transaction: Uint8Array;
        }) => {
          calls.signTransaction.push(input);
          return [{ signedTransaction: input.transaction.slice() }];
        },
      };
    }
    if (options.withSend !== false) {
      features["solana:signAndSendTransaction"] = {
        signAndSendTransaction: async (input: {
          account: WalletStandardAccount;
          transaction: Uint8Array;
          chain: string;
        }) => {
          calls.signAndSend.push(input);
          return [{ signature: new Uint8Array(64).fill(5) }];
        },
      };
    }
    const wallet: WalletStandardWallet = {
      version: "1.0.0",
      name: options.name ?? "Standard Test Wallet",
      icon: "data:image/svg+xml;base64,PHN2Zy8+",
      chains: ["solana:devnet"],
      accounts: [],
      features,
    };
    return { wallet, signer, calls, account };
  }

  it("discovers wallets through wallet-standard:app-ready, register-wallet and navigator.wallets", () => {
    const { wallet } = standardWalletFixture({ name: "App Ready Wallet" });
    const win = new EventTarget() as unknown as Window;
    win.addEventListener("wallet-standard:app-ready", (event: Event) => {
      const api = (event as CustomEvent).detail as {
        register: (...wallets: WalletStandardWallet[]) => void;
      };
      api.register(wallet);
    });
    const detected = detectSolanaWallets(win);
    expect(detected).toHaveLength(1);
    expect(detected[0]).toMatchObject({
      id: "standard:app-ready-wallet",
      name: "App Ready Wallet",
      isWalletStandard: true,
      icon: wallet.icon,
    });
    expect(isWalletStandardWallet(wallet)).toBe(true);
    expect(isWalletStandardWallet({ name: "Bad", features: {} })).toBe(false);

    const late = standardWalletFixture({ name: "Late Wallet" });
    const lateWin = new EventTarget() as unknown as Window;
    const updates: string[][] = [];
    const unsubscribe = subscribeSolanaWallets(
      (wallets) => updates.push(wallets.map((entry) => entry.name)),
      lateWin,
    );
    expect(updates).toEqual([[]]);
    lateWin.dispatchEvent(
      new CustomEvent("wallet-standard:register-wallet", {
        detail: (api: { register: (...wallets: WalletStandardWallet[]) => void }) =>
          api.register(late.wallet),
      }),
    );
    expect(updates[updates.length - 1]).toEqual(["Late Wallet"]);
    unsubscribe();

    const navWin = Object.assign(new EventTarget(), {
      navigator: { wallets: [wallet] },
    }) as unknown as Window;
    expect(detectSolanaWallets(navWin).map((entry) => entry.name)).toEqual(["App Ready Wallet"]);

    const navGetterWin = Object.assign(new EventTarget(), {
      navigator: { wallets: { get: () => [late.wallet] } },
    }) as unknown as Window;
    expect(detectSolanaWallets(navGetterWin).map((entry) => entry.name)).toEqual(["Late Wallet"]);
  });

  it("assigns distinct deterministic IDs to multiple Wallet Standard wallets", () => {
    const { wallet: glow } = standardWalletFixture({ name: "Glow" });
    const { wallet: brave } = standardWalletFixture({ name: "Brave Wallet" });
    const win = Object.assign(new EventTarget(), {
      navigator: { wallets: [glow, brave] },
    }) as unknown as Window;
    const detected = detectSolanaWallets(win);
    expect(detected.map((entry) => entry.id)).toEqual([
      "standard:glow",
      "standard:brave-wallet",
    ]);
    expect(detected.find((entry) => entry.id === detected[1].id)?.name).toBe(
      "Brave Wallet",
    );

    const { wallet: glowSpace } = standardWalletFixture({ name: "Glow Wallet" });
    const { wallet: glowDash } = standardWalletFixture({ name: "Glow-Wallet" });
    const collisionWin = Object.assign(new EventTarget(), {
      navigator: { wallets: [glowSpace, glowDash] },
    }) as unknown as Window;
    expect(detectSolanaWallets(collisionWin).map((entry) => entry.id)).toEqual([
      "standard:glow-wallet",
      "standard:glow-wallet-2",
    ]);
  });

  it("deduplicates legacy and Wallet Standard registrations by wallet name", () => {
    const legacyConnect = async () => ({});
    const legacyDisconnect = async () => {};
    const legacyPhantom = {
      connect: legacyConnect,
      disconnect: legacyDisconnect,
      isPhantom: true,
    };
    const { wallet: standardPhantom } = standardWalletFixture({ name: "Phantom" });
    const win = Object.assign(new EventTarget(), {
      phantom: { solana: legacyPhantom },
    }) as unknown as Window;
    win.addEventListener("wallet-standard:app-ready", (event: Event) => {
      const api = (event as CustomEvent).detail as {
        register: (...wallets: WalletStandardWallet[]) => void;
      };
      api.register(standardPhantom);
    });
    const deduped = detectSolanaWallets(win);
    expect(deduped).toHaveLength(1);
    expect(deduped[0].id).toBe("phantom");
    expect(deduped[0].name).toBe("Phantom");
    expect(deduped[0].provider).toBe(legacyPhantom);
    expect(deduped[0].isWalletStandard).toBeUndefined();

    const standardOnlyWin = new EventTarget() as unknown as Window;
    standardOnlyWin.addEventListener("wallet-standard:app-ready", (event: Event) => {
      const api = (event as CustomEvent).detail as {
        register: (...wallets: WalletStandardWallet[]) => void;
      };
      api.register(standardPhantom);
    });
    const standardOnly = detectSolanaWallets(standardOnlyWin);
    expect(standardOnly).toHaveLength(1);
    expect(standardOnly[0]).toMatchObject({ id: "phantom", isWalletStandard: true });
  });

  it("adapts connect, disconnect, signMessage, signTransaction and signAndSendTransaction", async () => {
    const { wallet, signer, calls } = standardWalletFixture();
    const adapter = createWalletStandardProviderAdapter(wallet);
    expect(adapter.isWalletStandard).toBe(true);
    expect(adapter.publicKey).toBeNull();
    expect(adapter.isConnected).toBe(false);

    const connected = await adapter.connect({ onlyIfTrusted: true });
    expect(connected).toEqual({ publicKey: signer.pubkey });
    expect(calls.connect).toEqual([{ silent: true }]);
    expect(adapter.publicKey).toBe(signer.pubkey);
    expect(adapter.isConnected).toBe(true);

    const message = "OpenBetSolanaOrderInvite";
    const signed = await signSolanaMessage(adapter, message);
    expect(signed.publicKey).toBe(signer.pubkey);
    expect(signed.signature).toHaveLength(64);
    expect(verifySolanaOffchainSignature(signer.pubkey, message, signed.signatureBase58)).toBe(
      true,
    );
    expect(calls.signMessage).toHaveLength(1);
    expect((calls.signMessage[0] as { message: Uint8Array }).message).toEqual(
      utf8ToBytes(message),
    );

    const packet = serializeLegacyTransactionPacket(new Uint8Array([1, 2, 3]), [
      new Uint8Array(64),
    ]);
    const signedTx = (await adapter.signTransaction!(packet)) as { serialize(): Uint8Array };
    expect(signedTx.serialize()).toEqual(packet);
    expect(calls.signTransaction).toHaveLength(1);
    expect(
      (calls.signTransaction[0] as { account: WalletStandardAccount }).account.address,
    ).toBe(signer.pubkey);

    const signature = await signAndSendSolanaTransaction(adapter, packet);
    expect(signature).toBe(encodeBase58(new Uint8Array(64).fill(5)));
    expect(calls.signAndSend).toHaveLength(1);
    expect((calls.signAndSend[0] as { chain: string }).chain).toBe("solana:devnet");
    expect((calls.signAndSend[0] as { transaction: Uint8Array }).transaction).toEqual(packet);

    await adapter.disconnect();
    expect(calls.disconnect).toBe(1);
    expect(adapter.publicKey).toBeNull();
    expect(adapter.isConnected).toBe(false);
  });

  it("supports publicKey bytes fallback, signTransaction-only send fallback and feature gating", async () => {
    const { signer } = standardWalletFixture();
    const bytesAdapter = createWalletStandardProviderAdapter({
      name: "Bytes Wallet",
      accounts: [
        {
          publicKey: pubkeyToBytes(signer.pubkey),
          chains: ["solana:mainnet"],
          features: [],
        },
      ],
      features: {
        "standard:connect": {
          connect: async () => ({
            accounts: [
              {
                publicKey: pubkeyToBytes(signer.pubkey),
                chains: ["solana:mainnet"],
                features: [],
              },
            ],
          }),
        },
        "solana:signMessage": { signMessage: async () => [] },
      },
    });
    expect(bytesAdapter.publicKey).toBe(signer.pubkey);
    expect(bytesAdapter.signTransaction).toBeUndefined();
    expect(bytesAdapter.signAndSendTransaction).toBeUndefined();

    const signedPacket = serializeLegacyTransactionPacket(new Uint8Array([7, 8, 9]), [
      new Uint8Array(64).fill(9),
    ]);
    const fallbackAdapter = createWalletStandardProviderAdapter({
      name: "Sign Only Wallet",
      accounts: [
        {
          address: signer.pubkey,
          publicKey: pubkeyToBytes(signer.pubkey),
          chains: ["solana:devnet"],
          features: [],
        },
      ],
      features: {
        "standard:connect": {
          connect: async () => ({
            accounts: [
              {
                address: signer.pubkey,
                publicKey: pubkeyToBytes(signer.pubkey),
                chains: ["solana:devnet"],
                features: [],
              },
            ],
          }),
        },
        "solana:signTransaction": {
          signTransaction: async () => [{ signedTransaction: signedPacket }],
        },
      },
    });
    expect(fallbackAdapter.signTransaction).toBeTypeOf("function");
    expect(fallbackAdapter.signAndSendTransaction).toBeUndefined();
    const unsignedFallbackPacket = serializeLegacyTransactionPacket(new Uint8Array([1, 2, 3]), [
      new Uint8Array(64),
    ]);
    await expect(
      signAndSendSolanaTransaction(fallbackAdapter, unsignedFallbackPacket),
    ).rejects.toThrow(/signAndSendTransaction/);
    let broadcasted = false;
    const expectedSignedFallbackPacket = serializeLegacyTransactionPacket(
      new Uint8Array([7, 8, 9]),
      [new Uint8Array(64).fill(9)],
    );
    const fallbackSignature = await signAndSendSolanaTransaction(
      fallbackAdapter,
      unsignedFallbackPacket,
      {
        sendRawTransaction: async (rawTx) => {
          broadcasted = true;
          expect(rawTx).toEqual(expectedSignedFallbackPacket);
          return encodeBase58(new Uint8Array(64).fill(9));
        },
      },
    );
    expect(broadcasted).toBe(true);
    expect(fallbackSignature).toBe(encodeBase58(new Uint8Array(64).fill(9)));

    // Multi-chain Wallet Standard account selects requested cluster instead of first chain.
    let forwardedChain: string | null = null;
    const multiChainAccount = {
      address: signer.pubkey,
      publicKey: pubkeyToBytes(signer.pubkey),
      chains: ["solana:mainnet", "solana:devnet"],
      features: ["solana:signAndSendTransaction"],
    };
    const multiChainAdapter = createWalletStandardProviderAdapter({
      name: "MultiChain Standard Wallet",
      chains: ["solana:mainnet", "solana:devnet"],
      accounts: [multiChainAccount],
      features: {
        "standard:connect": {
          connect: async () => ({ accounts: [multiChainAccount] }),
        },
        "solana:signAndSendTransaction": {
          signAndSendTransaction: async ({ chain }: { chain: string }) => {
            forwardedChain = chain;
            return [{ signature: new Uint8Array(64).fill(7) }];
          },
        },
      },
    });
    await signAndSendSolanaTransaction(multiChainAdapter, unsignedFallbackPacket, {
      cluster: "devnet",
    });
    expect(forwardedChain).toBe("solana:devnet");

    expect(() =>
      createWalletStandardProviderAdapter({ name: "No Connect", features: {} }),
    ).toThrow(SolanaWalletError);
  });

  it("builds mobile browse deep links with strict http/https validation", () => {
    const dapp = "https://app.example/market/1?x=1";
    expect(buildSolanaMobileDeepLink("phantom", dapp)).toBe(
      `https://phantom.app/ul/browse/${encodeURIComponent(dapp)}`,
    );
    expect(buildSolanaMobileDeepLink("solflare", dapp, "https://app.example")).toBe(
      `https://solflare.com/ul/v1/browse/${encodeURIComponent(dapp)}?ref=${encodeURIComponent("https://app.example")}`,
    );
    expect(buildSolanaMobileDeepLink("phantom", "https://app.example")).toBe(
      `https://phantom.app/ul/browse/${encodeURIComponent("https://app.example")}`,
    );
    expect(buildSolanaMobileDeepLink("phantom", "http://localhost:3000/a")).toContain(
      encodeURIComponent("http://localhost:3000/a"),
    );

    for (const invalid of [
      "",
      "not-a-url",
      "javascript:alert(1)",
      "data:text/html,hi",
      "ftp://app.example",
      "file:///tmp/x",
      "https://user:pass@app.example",
    ]) {
      expect(() => buildSolanaMobileDeepLink("phantom", invalid)).toThrow(SolanaWalletError);
    }
    expect(() =>
      buildSolanaMobileDeepLink("phantom", "https://app.example", "javascript:alert(1)"),
    ).toThrow(/http/);
    expect(() =>
      buildSolanaMobileDeepLink("backpack" as never, "https://app.example"),
    ).toThrow(/Unsupported/);
  });
});
