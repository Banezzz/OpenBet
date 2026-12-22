/**
 * Exact Borsh codecs for `solana/SPEC.md` §§2–6:
 *   - discriminator constants + account decoders/encoders (including v1.2
 *     order accounts, 1023-byte pools, and 9-byte `OBCLOSED` tombstones)
 *   - Pyth `PriceUpdateV2` Full-verification decoder + expiry/touch semantics
 *   - all 39 `OpenBetInstruction` encoders (tags 0..=38) + account-meta builders
 *   - canonical printable-UTF-8 off-chain signature envelopes + JSON tickets
 *   - tradeable Ed25519 signature sign/verify + custom error name table
 */

import { ed25519 } from "@noble/curves/ed25519";

import {
  bytesToPubkey,
  decodeBase58,
  encodeBase58,
  parseSolanaPubkey,
  pubkeyToBytes,
  SPL_TOKEN_PROGRAM_ID,
  SYS_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  SYSVAR_RENT_ID,
} from "./base58";
import {
  bytesToHex,
  concatBytes,
  encodeI32LE,
  encodeI64LE,
  encodeU16LE,
  encodeU32LE,
  encodeU64LE,
  hexToBytes,
  isPrintableAscii,
  readI32LE,
  readI64LE,
  readU32LE,
  readU64LE,
  utf8ToBytes,
} from "./bytes";
import { SolanaCodecError, solanaAccount, type SolanaInstruction } from "./tx";

/* -------------------------------------------------------------------------- */
/* Discriminators, enums & error table                                        */
/* -------------------------------------------------------------------------- */

const DISCRIMINATOR = (ascii: string): Uint8Array => utf8ToBytes(ascii);

export const WITNESS_SET_DISCRIMINATOR = DISCRIMINATOR("OBWSETv1");
export const BET_DISCRIMINATOR = DISCRIMINATOR("OBBET1v1");
export const POOL_DISCRIMINATOR = DISCRIMINATOR("OBPOOLv1");
export const POOL_POSITION_DISCRIMINATOR = DISCRIMINATOR("OBPOS1v1");
export const VOTE_TALLY_DISCRIMINATOR = DISCRIMINATOR("OBTALYv1");
export const OPTIMISTIC_STATE_DISCRIMINATOR = DISCRIMINATOR("OBOPTIv1");
export const OPTIMISTIC_TALLY_DISCRIMINATOR = DISCRIMINATOR("OBOTALv1");
export const ORDER_DISCRIMINATOR = DISCRIMINATOR("OBORDRv1");
export const ORDER_FILL_DISCRIMINATOR = DISCRIMINATOR("OBFILLv1");
export const CLOSED_MARKET_DISCRIMINATOR = DISCRIMINATOR("OBCLOSED");
export const OBCLOSED_DISCRIMINATOR = CLOSED_MARKET_DISCRIMINATOR;
export const PRICE_UPDATE_V2_DISCRIMINATOR = new Uint8Array([34, 241, 35, 99, 157, 126, 244, 205]);

export const PRICE_UPDATE_V2_MIN_LENGTH = 133;
export const PYTH_RECEIVER_PROGRAM_ID = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";

export const RESOLVER_SPEC_MAX_LEN = 520;
export const BET_ACCOUNT_FIXED_LEN = 265;
export const POOL_ACCOUNT_FIXED_LEN = 495;
export const BET_ACCOUNT_LEN = BET_ACCOUNT_FIXED_LEN + RESOLVER_SPEC_MAX_LEN;
/** Serialized v1.1 `PoolAccount` length before the v1.2 claim tail. */
export const POOL_ACCOUNT_V1_1_LEN = POOL_ACCOUNT_FIXED_LEN + RESOLVER_SPEC_MAX_LEN;
/** Offset of the trailing `claimed_eligible_stake: u64` in a v1.2 `PoolAccount`. */
export const POOL_ACCOUNT_CLAIM_TAIL_OFFSET = POOL_ACCOUNT_V1_1_LEN;
/** Maximum serialized v1.2 `PoolAccount` length. */
export const POOL_ACCOUNT_LEN = POOL_ACCOUNT_V1_1_LEN + 8;
export const POOL_POSITION_ACCOUNT_LEN = 338;
export const VOTE_TALLY_ACCOUNT_LEN = 79;
export const OPTIMISTIC_STATE_ACCOUNT_LEN = 139;
export const OPTIMISTIC_TALLY_ACCOUNT_LEN = 80;
export const ORDER_ACCOUNT_FIXED_LEN = 283;
export const ORDER_ACCOUNT_LEN = ORDER_ACCOUNT_FIXED_LEN + RESOLVER_SPEC_MAX_LEN;
export const ORDER_FILL_ACCOUNT_LEN = 90;
export const CLOSED_MARKET_TOMBSTONE_LEN = 9;
export const TOMBSTONE_ACCOUNT_LEN = CLOSED_MARKET_TOMBSTONE_LEN;

export const BET_STATUS_CODES = { Open: 1, Locked: 2, Cancelled: 3, Resolved: 4 } as const;
export type BetStatus = keyof typeof BET_STATUS_CODES;

export const POOL_STATUS_CODES = { Open: 1, Resolved: 2 } as const;
export type PoolStatus = keyof typeof POOL_STATUS_CODES;

export const OPTIMISTIC_STATUS_CODES = { Proposed: 1, Challenged: 2, Arbitrated: 3 } as const;
export type OptimisticStatus = keyof typeof OPTIMISTIC_STATUS_CODES;

export const BET_OUTCOME_CODES = { Void: 0, MakerWins: 1, TakerWins: 2 } as const;
export type BetOutcome = keyof typeof BET_OUTCOME_CODES;

export const ORDER_STATUS_CODES = { Open: 1, Cancelled: 3, Resolved: 4 } as const;
export type OrderStatus = keyof typeof ORDER_STATUS_CODES;

export const MARKET_KIND_CODES = { Core: 1, Pool: 2, Order: 3 } as const;
export type MarketKind = keyof typeof MARKET_KIND_CODES;

export const PRICE_MODE_CODES = {
  ExpiryGte: 0,
  ExpiryLte: 1,
  TouchGte: 2,
  TouchLte: 3,
} as const;
export type PriceMode = keyof typeof PRICE_MODE_CODES;

export const MUTUAL_OUTCOME_NONE = 255;
export const MAX_OUTCOMES = 32;
export const MAX_INLINE_WITNESSES = 16;
export const MAX_INLINE_ARBITERS = 12;
export const MAX_WITNESS_SET_SIZE = 32;
export const MIN_OPTIMISTIC_CHALLENGE_WINDOW = 3_600n;
export const MIN_OPTIMISTIC_SETTLEMENT_BUFFER = 3_600n;
const MAX_U64 = (1n << 64n) - 1n;

/** `OpenBetSolanaError::ProgramError::Custom(code)` names, indexed by code 0..=46. */
export const OPENBET_SOLANA_ERROR_NAMES = [
  "ZeroAddress",
  "ZeroAmount",
  "AmountOverflow",
  "InvalidDeadlines",
  "InvalidNumOutcomes",
  "InvalidOutcome",
  "InvalidStatus",
  "UnauthorizedCaller",
  "SelfBetForbidden",
  "AcceptDeadlinePassed",
  "BettingClosed",
  "BettingNotClosed",
  "PoolNotUnmatched",
  "MaxStakeExceeded",
  "CasStakeMismatch",
  "ResolveDeadlinePassed",
  "ResolveDeadlineNotReached",
  "SignatureExpired",
  "InvalidSignature",
  "UnsupportedTokenProgram",
  "InvalidTokenAccount",
  "UnsupportedTokenTransfer",
  "AlreadyClaimed",
  "NothingToClaim",
  "InvalidPda",
  "InvalidWitnessList",
  "WitnessSetAlreadyFrozen",
  "InvalidThreshold",
  "EarlyResolveNotAllowed",
  "InsufficientSignatures",
  "NotAWitness",
  "DuplicateSigner",
  "StakedWitnessForbidden",
  "UnsupportedOutcomeCount",
  "InvalidPythConfig",
  "InvalidPythAccount",
  "ExpiryNotReached",
  "TouchChallengeWindowActive",
  "PythPublishTimeInvalid",
  "InvalidOptimisticConfig",
  "ProposalWindowClosed",
  "ProposalAlreadyExists",
  "ChallengeWindowActive",
  "SelfChallengeForbidden",
  "OptimisticNotFinalized",
  "OptimisticBondsUnclaimed",
  "UnsupportedMint",
  "MarketPayoutsUnclaimed",
  "InvalidFillLimits",
  "OrderCapacityExceeded",
  "BelowMinFill",
  "FillTooSmall",
  "OrderAlreadyFilled",
  "OrderUnmatched",
] as const;

export type OpenBetSolanaErrorName = (typeof OPENBET_SOLANA_ERROR_NAMES)[number];

export function getOpenBetSolanaErrorName(code: number): OpenBetSolanaErrorName | null {
  if (!Number.isInteger(code) || code < 0 || code >= OPENBET_SOLANA_ERROR_NAMES.length) return null;
  return OPENBET_SOLANA_ERROR_NAMES[code];
}

/** `OpenBetInstruction` variant tags, in declaration order. */
export const OPENBET_INSTRUCTION_CODES = {
  InitWitnessSet: 0,
  AppendWitnesses: 1,
  FreezeWitnessSet: 2,
  CreateBet: 3,
  CancelBet: 4,
  AcceptBet: 5,
  RecordWitnessVotes: 6,
  ResolveBet: 7,
  ApproveMutualResolveBet: 8,
  MutualResolveBet: 9,
  TriggerTimeoutVoidBet: 10,
  ClaimBet: 11,
  CreatePool: 12,
  PlaceBet: 13,
  VoidUnmatchedPool: 14,
  ResolvePool: 15,
  TriggerTimeoutVoidPool: 16,
  ClaimPool: 17,
  CloseClaimedPosition: 18,
  CloseVoteTally: 19,
  ProposeOptimisticOutcome: 20,
  ChallengeOptimisticOutcome: 21,
  RecordArbitrateVotes: 22,
  ArbitrateOptimisticOutcome: 23,
  ClaimOptimisticBond: 24,
  CloseOptimisticState: 25,
  CloseOptimisticTally: 26,
  CloseBet: 27,
  ClosePool: 28,
  CreateOrder: 29,
  FillOrder: 30,
  CancelOrder: 31,
  VoidUnmatchedOrder: 32,
  WithdrawUnmatchedOrder: 33,
  ResolveOrder: 34,
  TriggerTimeoutVoidOrder: 35,
  ClaimOrder: 36,
  CloseOrder: 37,
  CloseOrderFill: 38,
} as const;
export type OpenBetInstructionName = keyof typeof OPENBET_INSTRUCTION_CODES;

/* -------------------------------------------------------------------------- */
/* Validation helpers                                                         */
/* -------------------------------------------------------------------------- */

function requirePubkey(value: string | null | undefined, label: string): string {
  const parsed = parseSolanaPubkey(value, { allowDefault: true });
  if (parsed === null) {
    throw new SolanaCodecError(`${label} is not a valid 32-byte Base58 public key: ${String(value)}`);
  }
  return parsed;
}

function requireNonDefaultPubkey(value: string | null | undefined, label: string): string {
  const parsed = parseSolanaPubkey(value);
  if (parsed === null) {
    throw new SolanaCodecError(
      `${label} must be a non-default 32-byte Base58 public key: ${String(value)}`,
    );
  }
  return parsed;
}

function requireU8(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw new SolanaCodecError(`${label} must be a u8, got: ${String(value)}`);
  }
  return value;
}

function requireU64(value: bigint, label: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > (1n << 64n) - 1n) {
    throw new SolanaCodecError(`${label} must be a u64 bigint, got: ${String(value)}`);
  }
  return value;
}

const MAX_INT64 = (1n << 63n) - 1n;

function requireI64(value: bigint, label: string): bigint {
  if (typeof value !== "bigint" || value < -(1n << 63n) || value > MAX_INT64) {
    throw new SolanaCodecError(`${label} must be an i64 bigint, got: ${String(value)}`);
  }
  return value;
}

function requireU64FittingI64(value: bigint, label: string): bigint {
  const u64 = requireU64(value, label);
  if (u64 > MAX_INT64) {
    throw new SolanaCodecError(
      `${label} must fit in an i64 (<= ${MAX_INT64}), got: ${String(value)}`,
    );
  }
  return u64;
}

function requireI32(value: number, label: string): number {
  if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
    throw new SolanaCodecError(`${label} must be an i32, got: ${String(value)}`);
  }
  return value;
}

function requireU32(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new SolanaCodecError(`${label} must be a u32, got: ${String(value)}`);
  }
  return value;
}

function requireHash32Bytes(value: string, label: string): Uint8Array {
  let bytes: Uint8Array;
  try {
    bytes = hexToBytes(value);
  } catch (error) {
    throw new SolanaCodecError(`${label} must be a 32-byte hex string: ${(error as Error).message}`);
  }
  if (bytes.length !== 32) {
    throw new SolanaCodecError(`${label} must be exactly 32 bytes, got ${bytes.length}`);
  }
  return bytes;
}

function hexPrefixed(bytes: Uint8Array): string {
  return `0x${bytesToHex(bytes)}`;
}

function requireOutcome(value: number, label: string, max: number): number {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new SolanaCodecError(`${label} must be an integer in 0..=${max}, got: ${String(value)}`);
  }
  return value;
}

function requireUniqueWitnesses(
  witnesses: readonly string[],
  label: string,
  min: number,
  max: number,
): string[] {
  if (!Array.isArray(witnesses)) {
    throw new SolanaCodecError(`${label} must be an array`);
  }
  if (witnesses.length < min || witnesses.length > max) {
    throw new SolanaCodecError(`${label} must contain between ${min} and ${max} witnesses, got ${witnesses.length}`);
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const witness of witnesses) {
    const pubkey = requireNonDefaultPubkey(witness, `${label} entry`);
    if (seen.has(pubkey)) {
      throw new SolanaCodecError(`${label} contains a duplicate witness: ${pubkey}`);
    }
    seen.add(pubkey);
    normalized.push(pubkey);
  }
  return normalized;
}

interface ValidatedOptimisticConfig {
  readonly bondAmount: bigint;
  readonly challengeWindow: bigint;
  readonly settlementBuffer: bigint;
  readonly inlineArbiters: readonly string[] | null;
  readonly witnessSet: string | null;
  readonly witnessCount: number;
  readonly arbiterThreshold: number;
}

function validateOptimisticConfig(
  config: OptimisticConfig,
  label = "OptimisticBond.config",
): ValidatedOptimisticConfig {
  if (typeof config !== "object" || config === null) {
    throw new SolanaCodecError(`${label} must be an object`);
  }
  const bondAmount = requireU64(config.bondAmount, `${label}.bondAmount`);
  if (bondAmount <= 0n || bondAmount > MAX_U64 / 2n) {
    throw new SolanaCodecError(
      `${label}.bondAmount must be in 1..=${MAX_U64 / 2n}, got ${bondAmount}`,
    );
  }
  const challengeWindow = requireU64FittingI64(config.challengeWindow, `${label}.challengeWindow`);
  if (challengeWindow < MIN_OPTIMISTIC_CHALLENGE_WINDOW) {
    throw new SolanaCodecError(
      `${label}.challengeWindow must be >= ${MIN_OPTIMISTIC_CHALLENGE_WINDOW} seconds, got ${challengeWindow}`,
    );
  }
  const settlementBuffer = requireU64FittingI64(
    config.settlementBuffer,
    `${label}.settlementBuffer`,
  );
  if (settlementBuffer < MIN_OPTIMISTIC_SETTLEMENT_BUFFER) {
    throw new SolanaCodecError(
      `${label}.settlementBuffer must be >= ${MIN_OPTIMISTIC_SETTLEMENT_BUFFER} seconds, got ${settlementBuffer}`,
    );
  }

  const spec = config.arbiters;
  if (typeof spec !== "object" || spec === null) {
    throw new SolanaCodecError(`${label}.arbiters must be an OptimisticArbiterSpec`);
  }
  let inlineArbiters: string[] | null = null;
  let witnessSet: string | null = null;
  let witnessCount = 0;
  let arbiterCount: number;
  if (spec.kind === "Inline") {
    inlineArbiters = requireUniqueWitnesses(
      spec.arbiters,
      `${label}.arbiters`,
      1,
      MAX_INLINE_ARBITERS,
    );
    arbiterCount = inlineArbiters.length;
  } else if (spec.kind === "Set") {
    witnessSet = requireNonDefaultPubkey(spec.witnessSet, `${label}.arbiters.witnessSet`);
    witnessCount = requireU8(spec.witnessCount, `${label}.arbiters.witnessCount`);
    if (witnessCount < 1 || witnessCount > MAX_WITNESS_SET_SIZE) {
      throw new SolanaCodecError(
        `${label}.arbiters.witnessCount must be in 1..=${MAX_WITNESS_SET_SIZE}, got ${witnessCount}`,
      );
    }
    arbiterCount = witnessCount;
  } else {
    throw new SolanaCodecError(
      `Unknown OptimisticArbiterSpec variant: ${JSON.stringify(spec)}`,
    );
  }

  const arbiterThreshold = requireU8(config.arbiterThreshold, `${label}.arbiterThreshold`);
  if (arbiterThreshold < 1 || arbiterThreshold > arbiterCount) {
    throw new SolanaCodecError(
      `${label}.arbiterThreshold must be in 1..=${arbiterCount}, got ${arbiterThreshold}`,
    );
  }
  return {
    bondAmount,
    challengeWindow,
    settlementBuffer,
    inlineArbiters,
    witnessSet,
    witnessCount,
    arbiterThreshold,
  };
}

function validateOptimisticDeadlineFit(
  config: OptimisticConfig,
  expiry: bigint,
  resolveDeadline: bigint,
  label: string,
): void {
  const validated = validateOptimisticConfig(config, `${label}.resolver.config`);
  if (
    expiry + validated.challengeWindow + validated.settlementBuffer >
    resolveDeadline
  ) {
    throw new SolanaCodecError(
      `${label}: expiry + challengeWindow + settlementBuffer exceeds resolveDeadline`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* ResolverSpec                                                               */
/* -------------------------------------------------------------------------- */

export interface MultisigInlineConfig {
  readonly witnesses: readonly string[];
  readonly threshold: number;
  readonly allowEarlyResolve: boolean;
  readonly forbidStakedWitness: boolean;
}

export interface MultisigSetConfig {
  readonly witnessSet: string;
  readonly witnessCount: number;
  readonly threshold: number;
  readonly allowEarlyResolve: boolean;
  readonly forbidStakedWitness: boolean;
}

export interface PythConfig {
  /** 32-byte Pyth feed id as `0x`-prefixed lowercase hex. */
  readonly feedId: string;
  readonly targetPrice: bigint;
  readonly expectedExpo: number;
  readonly maxConf: bigint;
  readonly mode: PriceMode;
  readonly maxStaleness: bigint;
  readonly touchChallengeWindow: bigint;
}

export type OptimisticArbiterSpec =
  | { readonly kind: "Inline"; readonly arbiters: readonly string[] }
  | { readonly kind: "Set"; readonly witnessSet: string; readonly witnessCount: number };

export interface OptimisticConfig {
  readonly bondAmount: bigint;
  readonly challengeWindow: bigint;
  readonly settlementBuffer: bigint;
  readonly arbiters: OptimisticArbiterSpec;
  readonly arbiterThreshold: number;
  readonly allowEarlyPropose: boolean;
  readonly forbidStakedArbiter: boolean;
}

export type ResolverSpec =
  | { readonly kind: "SocialMultisigInline"; readonly config: MultisigInlineConfig }
  | { readonly kind: "SocialMultisigSet"; readonly config: MultisigSetConfig }
  | { readonly kind: "PythPrice"; readonly config: PythConfig }
  | { readonly kind: "OptimisticBond"; readonly config: OptimisticConfig };

/* -------------------------------------------------------------------------- */
/* Borsh reader / writer                                                      */
/* -------------------------------------------------------------------------- */

class BorshWriter {
  private readonly chunks: Uint8Array[] = [];

  u8(value: number): this {
    this.chunks.push(new Uint8Array([requireU8(value, "u8 value")]));
    return this;
  }

  bool(value: boolean): this {
    this.chunks.push(new Uint8Array([value ? 1 : 0]));
    return this;
  }

  u16(value: number): this {
    this.chunks.push(encodeU16LE(value));
    return this;
  }

  u32(value: number): this {
    this.chunks.push(encodeU32LE(value));
    return this;
  }

  u64(value: bigint, label = "u64 value"): this {
    this.chunks.push(encodeU64LE(requireU64(value, label)));
    return this;
  }

  i32(value: number, label = "i32 value"): this {
    this.chunks.push(encodeI32LE(requireI32(value, label)));
    return this;
  }

  i64(value: bigint, label = "i64 value"): this {
    this.chunks.push(encodeI64LE(requireI64(value, label)));
    return this;
  }

  raw(bytes: Uint8Array): this {
    this.chunks.push(bytes);
    return this;
  }

  pubkey(value: string, label: string): this {
    this.chunks.push(pubkeyToBytes(requirePubkey(value, label)));
    return this;
  }

  pubkeyVec(values: readonly string[], label: string): this {
    this.chunks.push(encodeU32LE(values.length));
    for (const value of values) {
      this.pubkey(value, `${label} entry`);
    }
    return this;
  }

  optionU8(value: number | null | undefined, label: string): this {
    if (value === null || value === undefined) {
      return this.u8(0);
    }
    return this.u8(1).u8(requireU8(value, label));
  }

  optionU64(value: bigint | null | undefined, label: string): this {
    if (value === null || value === undefined) {
      return this.u8(0);
    }
    return this.u8(1).u64(value, label);
  }

  optimisticConfig(config: OptimisticConfig, label = "OptimisticBond.config"): this {
    const validated = validateOptimisticConfig(config, label);
    this.u64(validated.bondAmount, `${label}.bondAmount`);
    this.u64(validated.challengeWindow, `${label}.challengeWindow`);
    this.u64(validated.settlementBuffer, `${label}.settlementBuffer`);
    if (validated.inlineArbiters !== null) {
      this.u8(0).pubkeyVec(validated.inlineArbiters, `${label}.arbiters`);
    } else {
      this.u8(1);
      this.pubkey(validated.witnessSet as string, `${label}.arbiters.witnessSet`);
      this.u8(validated.witnessCount);
    }
    this.u8(validated.arbiterThreshold);
    this.bool(config.allowEarlyPropose).bool(config.forbidStakedArbiter);
    return this;
  }

  resolver(spec: ResolverSpec): this {
    switch (spec.kind) {
      case "SocialMultisigInline": {
        const config = spec.config;
        const witnesses = requireUniqueWitnesses(
          config.witnesses,
          "SocialMultisigInline.witnesses",
          1,
          MAX_INLINE_WITNESSES,
        );
        this.u8(0).pubkeyVec(witnesses, "SocialMultisigInline.witnesses");
        this.u8(requireU8(config.threshold, "SocialMultisigInline.threshold"));
        if (config.threshold < 1 || config.threshold > witnesses.length) {
          throw new SolanaCodecError(
            `SocialMultisigInline.threshold must be in 1..=${witnesses.length}, got ${config.threshold}`,
          );
        }
        this.bool(config.allowEarlyResolve).bool(config.forbidStakedWitness);
        return this;
      }
      case "SocialMultisigSet": {
        const config = spec.config;
        this.u8(1).pubkey(config.witnessSet, "SocialMultisigSet.witnessSet");
        this.u8(requireU8(config.witnessCount, "SocialMultisigSet.witnessCount"));
        this.u8(requireU8(config.threshold, "SocialMultisigSet.threshold"));
        if (config.witnessCount < 1 || config.witnessCount > MAX_WITNESS_SET_SIZE) {
          throw new SolanaCodecError(
            `SocialMultisigSet.witnessCount must be in 1..=${MAX_WITNESS_SET_SIZE}, got ${config.witnessCount}`,
          );
        }
        if (config.threshold < 1 || config.threshold > config.witnessCount) {
          throw new SolanaCodecError(
            `SocialMultisigSet.threshold must be in 1..=${config.witnessCount}, got ${config.threshold}`,
          );
        }
        this.bool(config.allowEarlyResolve).bool(config.forbidStakedWitness);
        return this;
      }
      case "PythPrice": {
        const config = spec.config;
        const feedId = requireHash32Bytes(config.feedId, "PythPrice.feedId");
        const mode = PRICE_MODE_CODES[config.mode];
        if (mode === undefined) {
          throw new SolanaCodecError(`Unknown PriceMode: ${String(config.mode)}`);
        }
        const maxStaleness = requireU64FittingI64(config.maxStaleness, "PythPrice.maxStaleness");
        const touchChallengeWindow = requireU64FittingI64(
          config.touchChallengeWindow,
          "PythPrice.touchChallengeWindow",
        );
        this.u8(2).raw(feedId);
        this.i64(config.targetPrice, "PythPrice.targetPrice");
        this.i32(config.expectedExpo, "PythPrice.expectedExpo");
        this.u64(config.maxConf, "PythPrice.maxConf");
        this.u8(mode);
        this.u64(maxStaleness, "PythPrice.maxStaleness");
        this.u64(touchChallengeWindow, "PythPrice.touchChallengeWindow");
        return this;
      }
      case "OptimisticBond": {
        this.u8(3).optimisticConfig(spec.config, "OptimisticBond.config");
        return this;
      }
      default: {
        const exhaustive: never = spec;
        throw new SolanaCodecError(`Unknown ResolverSpec: ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  toBytes(): Uint8Array {
    return concatBytes(this.chunks);
  }
}

class BorshReader {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  get position(): number {
    return this.offset;
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  private take(length: number, label: string): Uint8Array {
    if (length < 0 || this.offset + length > this.bytes.length) {
      throw new SolanaCodecError(
        `Truncated Borsh data while reading ${label} at offset ${this.offset} (need ${length} bytes, have ${this.remaining})`,
      );
    }
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  u8(label: string): number {
    return this.take(1, label)[0];
  }

  bool(label: string): boolean {
    const value = this.u8(label);
    if (value !== 0 && value !== 1) {
      throw new SolanaCodecError(`Invalid Borsh bool for ${label}: ${value}`);
    }
    return value === 1;
  }

  u16(label: string): number {
    const slice = this.take(2, label);
    return slice[0] | (slice[1] << 8);
  }

  u32(label: string): number {
    return readU32LE(this.take(4, label), 0);
  }

  u64(label: string): bigint {
    return readU64LE(this.take(8, label), 0);
  }

  i32(label: string): number {
    return readI32LE(this.take(4, label), 0);
  }

  i64(label: string): bigint {
    return readI64LE(this.take(8, label), 0);
  }

  raw(length: number, label: string): Uint8Array {
    return this.take(length, label);
  }

  hash32(label: string): string {
    return hexPrefixed(this.take(32, label));
  }

  pubkey(label: string): string {
    return bytesToPubkey(this.take(32, label));
  }

  pubkeyVec(label: string, max: number): string[] {
    const count = this.u32(`${label}.len`);
    if (count > max) {
      throw new SolanaCodecError(`${label} length ${count} exceeds maximum ${max}`);
    }
    const values: string[] = [];
    for (let i = 0; i < count; i += 1) {
      values.push(this.pubkey(`${label}[${i}]`));
    }
    return values;
  }

  optionU8(label: string): number | null {
    const tag = this.u8(`${label}.tag`);
    if (tag === 0) return null;
    if (tag !== 1) throw new SolanaCodecError(`Invalid Option tag for ${label}: ${tag}`);
    return this.u8(`${label}.value`);
  }

  optionU64(label: string): bigint | null {
    const tag = this.u8(`${label}.tag`);
    if (tag === 0) return null;
    if (tag !== 1) throw new SolanaCodecError(`Invalid Option tag for ${label}: ${tag}`);
    return this.u64(`${label}.value`);
  }

  resolver(): ResolverSpec {
    const variant = this.u8("ResolverSpec.variant");
    if (variant === 0) {
      const witnesses = this.pubkeyVec("SocialMultisigInline.witnesses", MAX_INLINE_WITNESSES);
      const threshold = this.u8("SocialMultisigInline.threshold");
      const allowEarlyResolve = this.bool("SocialMultisigInline.allow_early_resolve");
      const forbidStakedWitness = this.bool("SocialMultisigInline.forbid_staked_witness");
      return {
        kind: "SocialMultisigInline",
        config: { witnesses, threshold, allowEarlyResolve, forbidStakedWitness },
      };
    }
    if (variant === 1) {
      const witnessSet = this.pubkey("SocialMultisigSet.witness_set");
      const witnessCount = this.u8("SocialMultisigSet.witness_count");
      const threshold = this.u8("SocialMultisigSet.threshold");
      const allowEarlyResolve = this.bool("SocialMultisigSet.allow_early_resolve");
      const forbidStakedWitness = this.bool("SocialMultisigSet.forbid_staked_witness");
      return {
        kind: "SocialMultisigSet",
        config: { witnessSet, witnessCount, threshold, allowEarlyResolve, forbidStakedWitness },
      };
    }
    if (variant === 2) {
      const feedId = this.hash32("PythPrice.feed_id");
      const targetPrice = this.i64("PythPrice.target_price");
      const expectedExpo = this.i32("PythPrice.expected_expo");
      const maxConf = this.u64("PythPrice.max_conf");
      const modeCode = this.u8("PythPrice.mode");
      const mode = (Object.keys(PRICE_MODE_CODES) as PriceMode[]).find(
        (key) => PRICE_MODE_CODES[key] === modeCode,
      );
      if (mode === undefined) {
        throw new SolanaCodecError(`Unknown PriceMode code: ${modeCode}`);
      }
      const maxStaleness = this.u64("PythPrice.max_staleness");
      const touchChallengeWindow = this.u64("PythPrice.touch_challenge_window");
      return {
        kind: "PythPrice",
        config: {
          feedId,
          targetPrice,
          expectedExpo,
          maxConf,
          mode,
          maxStaleness,
          touchChallengeWindow,
        },
      };
    }
    if (variant === 3) {
      const bondAmount = this.u64("OptimisticBond.bond_amount");
      const challengeWindow = this.u64("OptimisticBond.challenge_window");
      const settlementBuffer = this.u64("OptimisticBond.settlement_buffer");
      const arbiterVariant = this.u8("OptimisticArbiterSpec.variant");
      let arbiters: OptimisticArbiterSpec;
      if (arbiterVariant === 0) {
        arbiters = {
          kind: "Inline",
          arbiters: this.pubkeyVec("OptimisticArbiterSpec.Inline", MAX_INLINE_ARBITERS),
        };
      } else if (arbiterVariant === 1) {
        const witnessSet = this.pubkey("OptimisticArbiterSpec.Set.witness_set");
        const witnessCount = this.u8("OptimisticArbiterSpec.Set.witness_count");
        arbiters = { kind: "Set", witnessSet, witnessCount };
      } else {
        throw new SolanaCodecError(`Unknown OptimisticArbiterSpec variant: ${arbiterVariant}`);
      }
      const arbiterThreshold = this.u8("OptimisticBond.arbiter_threshold");
      const allowEarlyPropose = this.bool("OptimisticBond.allow_early_propose");
      const forbidStakedArbiter = this.bool("OptimisticBond.forbid_staked_arbiter");
      return {
        kind: "OptimisticBond",
        config: {
          bondAmount,
          challengeWindow,
          settlementBuffer,
          arbiters,
          arbiterThreshold,
          allowEarlyPropose,
          forbidStakedArbiter,
        },
      };
    }
    throw new SolanaCodecError(`Unknown ResolverSpec variant: ${variant}`);
  }
}

function expectDiscriminator(bytes: Uint8Array, expected: Uint8Array, label: string): void {
  if (bytes.length < 8) {
    throw new SolanaCodecError(`${label} data is too short (${bytes.length} bytes)`);
  }
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== expected[i]) {
      throw new SolanaCodecError(
        `${label} discriminator mismatch: got 0x${bytesToHex(bytes.subarray(0, 8))}, expected 0x${bytesToHex(expected)}`,
      );
    }
  }
}

export interface ClosedMarketTombstone {
  readonly marketKind: number;
  readonly kindName: "core" | "pool" | "order";
}

/**
 * Decodes a 9-byte `*b"OBCLOSED"` tombstone written to closed main-market
 * PDAs (`CloseBet` kind 1, `ClosePool` kind 2, `CloseOrder` kind 3).
 */
export function decodeClosedMarketTombstone(data: Uint8Array): ClosedMarketTombstone | null {
  if (!(data instanceof Uint8Array) || data.length !== CLOSED_MARKET_TOMBSTONE_LEN) return null;
  for (let i = 0; i < CLOSED_MARKET_DISCRIMINATOR.length; i += 1) {
    if (data[i] !== CLOSED_MARKET_DISCRIMINATOR[i]) return null;
  }
  const marketKind = data[8];
  if (marketKind === MARKET_KIND_CODES.Core) return { marketKind, kindName: "core" };
  if (marketKind === MARKET_KIND_CODES.Pool) return { marketKind, kindName: "pool" };
  if (marketKind === MARKET_KIND_CODES.Order) return { marketKind, kindName: "order" };
  return null;
}

/** Returns `true` iff `data` is a 9-byte `OBCLOSED` tombstone (optionally of `expectedMarketKind`). */
export function isTombstonedMarketData(data: Uint8Array, expectedMarketKind?: number): boolean {
  const tombstone = decodeClosedMarketTombstone(data);
  if (tombstone === null) return false;
  return expectedMarketKind === undefined || tombstone.marketKind === expectedMarketKind;
}

/* -------------------------------------------------------------------------- */
/* Account codecs (SPEC §2)                                                   */
/* -------------------------------------------------------------------------- */

export interface BetAccountData {
  readonly bump: number;
  readonly authBump: number;
  readonly vaultBump: number;
  readonly status: BetStatus;
  readonly finalOutcome: BetOutcome;
  readonly makerClaimed: boolean;
  readonly takerClaimed: boolean;
  readonly betSeed: bigint;
  readonly createdSlot: bigint;
  readonly createdAt: bigint;
  readonly maker: string;
  readonly taker: string;
  readonly mint: string;
  readonly vault: string;
  readonly makerStake: bigint;
  readonly takerStake: bigint;
  readonly acceptDeadline: bigint;
  readonly lockedAt: bigint;
  readonly expiry: bigint;
  readonly resolveDeadline: bigint;
  readonly termsHash: string;
  readonly makerMutualOutcome: number;
  readonly makerMutualDeadline: bigint;
  readonly takerMutualOutcome: number;
  readonly takerMutualDeadline: bigint;
  readonly resolver: ResolverSpec;
}

export function encodeBetAccount(account: BetAccountData): Uint8Array {
  const statusCode = BET_STATUS_CODES[account.status];
  const outcomeCode = BET_OUTCOME_CODES[account.finalOutcome];
  if (statusCode === undefined) throw new SolanaCodecError(`Unknown BetStatus: ${String(account.status)}`);
  if (outcomeCode === undefined) {
    throw new SolanaCodecError(`Unknown BetOutcome: ${String(account.finalOutcome)}`);
  }
  return new BorshWriter()
    .raw(BET_DISCRIMINATOR)
    .u8(account.bump)
    .u8(account.authBump)
    .u8(account.vaultBump)
    .u8(statusCode)
    .u8(outcomeCode)
    .bool(account.makerClaimed)
    .bool(account.takerClaimed)
    .u64(account.betSeed, "betSeed")
    .u64(account.createdSlot, "createdSlot")
    .i64(account.createdAt, "createdAt")
    .pubkey(account.maker, "maker")
    .pubkey(account.taker, "taker")
    .pubkey(account.mint, "mint")
    .pubkey(account.vault, "vault")
    .u64(account.makerStake, "makerStake")
    .u64(account.takerStake, "takerStake")
    .i64(account.acceptDeadline, "acceptDeadline")
    .i64(account.lockedAt, "lockedAt")
    .i64(account.expiry, "expiry")
    .i64(account.resolveDeadline, "resolveDeadline")
    .raw(requireHash32Bytes(account.termsHash, "termsHash"))
    .u8(requireU8(account.makerMutualOutcome, "makerMutualOutcome"))
    .i64(account.makerMutualDeadline, "makerMutualDeadline")
    .u8(requireU8(account.takerMutualOutcome, "takerMutualOutcome"))
    .i64(account.takerMutualDeadline, "takerMutualDeadline")
    .resolver(account.resolver)
    .toBytes();
}

export function decodeBetAccount(data: Uint8Array): BetAccountData {
  expectDiscriminator(data, BET_DISCRIMINATOR, "BetAccount");
  const reader = new BorshReader(data);
  reader.raw(8, "BetAccount.discriminator");
  const bump = reader.u8("BetAccount.bump");
  const authBump = reader.u8("BetAccount.auth_bump");
  const vaultBump = reader.u8("BetAccount.vault_bump");
  const statusCode = reader.u8("BetAccount.status");
  const outcomeCode = reader.u8("BetAccount.final_outcome");
  const makerClaimed = reader.bool("BetAccount.maker_claimed");
  const takerClaimed = reader.bool("BetAccount.taker_claimed");
  const betSeed = reader.u64("BetAccount.bet_seed");
  const createdSlot = reader.u64("BetAccount.created_slot");
  const createdAt = reader.i64("BetAccount.created_at");
  const maker = reader.pubkey("BetAccount.maker");
  const taker = reader.pubkey("BetAccount.taker");
  const mint = reader.pubkey("BetAccount.mint");
  const vault = reader.pubkey("BetAccount.vault");
  const makerStake = reader.u64("BetAccount.maker_stake");
  const takerStake = reader.u64("BetAccount.taker_stake");
  const acceptDeadline = reader.i64("BetAccount.accept_deadline");
  const lockedAt = reader.i64("BetAccount.locked_at");
  const expiry = reader.i64("BetAccount.expiry");
  const resolveDeadline = reader.i64("BetAccount.resolve_deadline");
  const termsHash = reader.hash32("BetAccount.terms_hash");
  const makerMutualOutcome = reader.u8("BetAccount.maker_mutual_outcome");
  const makerMutualDeadline = reader.i64("BetAccount.maker_mutual_deadline");
  const takerMutualOutcome = reader.u8("BetAccount.taker_mutual_outcome");
  const takerMutualDeadline = reader.i64("BetAccount.taker_mutual_deadline");
  const resolver = reader.resolver();

  const status = (Object.keys(BET_STATUS_CODES) as BetStatus[]).find(
    (key) => BET_STATUS_CODES[key] === statusCode,
  );
  if (status === undefined) throw new SolanaCodecError(`Unknown BetStatus code: ${statusCode}`);
  const finalOutcome = (Object.keys(BET_OUTCOME_CODES) as BetOutcome[]).find(
    (key) => BET_OUTCOME_CODES[key] === outcomeCode,
  );
  if (finalOutcome === undefined) {
    throw new SolanaCodecError(`Unknown BetOutcome code: ${outcomeCode}`);
  }

  return {
    bump,
    authBump,
    vaultBump,
    status,
    finalOutcome,
    makerClaimed,
    takerClaimed,
    betSeed,
    createdSlot,
    createdAt,
    maker,
    taker,
    mint,
    vault,
    makerStake,
    takerStake,
    acceptDeadline,
    lockedAt,
    expiry,
    resolveDeadline,
    termsHash,
    makerMutualOutcome,
    makerMutualDeadline,
    takerMutualOutcome,
    takerMutualDeadline,
    resolver,
  };
}

export interface PoolAccountData {
  readonly bump: number;
  readonly authBump: number;
  readonly vaultBump: number;
  readonly status: PoolStatus;
  readonly numOutcomes: number;
  readonly activeOutcomesCount: number;
  readonly finalOutcome: number;
  readonly poolSeed: bigint;
  readonly createdSlot: bigint;
  readonly createdAt: bigint;
  readonly creator: string;
  readonly mint: string;
  readonly vault: string;
  readonly gateSigner: string;
  readonly bettingCloseTime: bigint;
  readonly expiry: bigint;
  readonly resolveDeadline: bigint;
  readonly maxStakePerUser: bigint;
  readonly totalPool: bigint;
  /** Fixed 32-entry array; index `outcome_id - 1` holds that outcome's stake. */
  readonly outcomePools: readonly bigint[];
  readonly termsHash: string;
  readonly resolver: ResolverSpec;
  /** v1.2 trailing `claimed_eligible_stake` at `[1015..1023]` (`0n` for legacy pools). */
  readonly claimedEligibleStake?: bigint;
}

export function encodePoolAccount(account: PoolAccountData): Uint8Array {
  const statusCode = POOL_STATUS_CODES[account.status];
  if (statusCode === undefined) throw new SolanaCodecError(`Unknown PoolStatus: ${String(account.status)}`);
  if (account.outcomePools.length !== MAX_OUTCOMES) {
    throw new SolanaCodecError(
      `PoolAccount.outcomePools must contain exactly ${MAX_OUTCOMES} entries, got ${account.outcomePools.length}`,
    );
  }
  const writer = new BorshWriter()
    .raw(POOL_DISCRIMINATOR)
    .u8(account.bump)
    .u8(account.authBump)
    .u8(account.vaultBump)
    .u8(statusCode)
    .u8(requireU8(account.numOutcomes, "numOutcomes"))
    .u8(requireU8(account.activeOutcomesCount, "activeOutcomesCount"))
    .u8(requireU8(account.finalOutcome, "finalOutcome"))
    .u64(account.poolSeed, "poolSeed")
    .u64(account.createdSlot, "createdSlot")
    .i64(account.createdAt, "createdAt")
    .pubkey(account.creator, "creator")
    .pubkey(account.mint, "mint")
    .pubkey(account.vault, "vault")
    .pubkey(account.gateSigner, "gateSigner")
    .i64(account.bettingCloseTime, "bettingCloseTime")
    .i64(account.expiry, "expiry")
    .i64(account.resolveDeadline, "resolveDeadline")
    .u64(account.maxStakePerUser, "maxStakePerUser")
    .u64(account.totalPool, "totalPool");
  account.outcomePools.forEach((amount, index) => writer.u64(amount, `outcomePools[${index}]`));
  const payload = writer
    .raw(requireHash32Bytes(account.termsHash, "termsHash"))
    .resolver(account.resolver)
    .toBytes();
  if (payload.length > POOL_ACCOUNT_V1_1_LEN) {
    throw new SolanaCodecError(
      `PoolAccount payload is ${payload.length} bytes, exceeding POOL_ACCOUNT_V1_1_LEN (${POOL_ACCOUNT_V1_1_LEN})`,
    );
  }
  const out = new Uint8Array(POOL_ACCOUNT_LEN);
  out.set(payload, 0);
  out.set(
    encodeU64LE(requireU64(account.claimedEligibleStake ?? 0n, "PoolAccount.claimedEligibleStake")),
    POOL_ACCOUNT_CLAIM_TAIL_OFFSET,
  );
  return out;
}

export function decodePoolAccount(data: Uint8Array): PoolAccountData {
  expectDiscriminator(data, POOL_DISCRIMINATOR, "PoolAccount");
  const reader = new BorshReader(data);
  reader.raw(8, "PoolAccount.discriminator");
  const bump = reader.u8("PoolAccount.bump");
  const authBump = reader.u8("PoolAccount.auth_bump");
  const vaultBump = reader.u8("PoolAccount.vault_bump");
  const statusCode = reader.u8("PoolAccount.status");
  const numOutcomes = reader.u8("PoolAccount.num_outcomes");
  const activeOutcomesCount = reader.u8("PoolAccount.active_outcomes_count");
  const finalOutcome = reader.u8("PoolAccount.final_outcome");
  const poolSeed = reader.u64("PoolAccount.pool_seed");
  const createdSlot = reader.u64("PoolAccount.created_slot");
  const createdAt = reader.i64("PoolAccount.created_at");
  const creator = reader.pubkey("PoolAccount.creator");
  const mint = reader.pubkey("PoolAccount.mint");
  const vault = reader.pubkey("PoolAccount.vault");
  const gateSigner = reader.pubkey("PoolAccount.gate_signer");
  const bettingCloseTime = reader.i64("PoolAccount.betting_close_time");
  const expiry = reader.i64("PoolAccount.expiry");
  const resolveDeadline = reader.i64("PoolAccount.resolve_deadline");
  const maxStakePerUser = reader.u64("PoolAccount.max_stake_per_user");
  const totalPool = reader.u64("PoolAccount.total_pool");
  const outcomePools: bigint[] = [];
  for (let i = 0; i < MAX_OUTCOMES; i += 1) {
    outcomePools.push(reader.u64(`PoolAccount.outcome_pools[${i}]`));
  }
  const termsHash = reader.hash32("PoolAccount.terms_hash");
  const resolver = reader.resolver();
  const claimedEligibleStake =
    data.length >= POOL_ACCOUNT_LEN ? readU64LE(data, POOL_ACCOUNT_CLAIM_TAIL_OFFSET) : 0n;

  const status = (Object.keys(POOL_STATUS_CODES) as PoolStatus[]).find(
    (key) => POOL_STATUS_CODES[key] === statusCode,
  );
  if (status === undefined) throw new SolanaCodecError(`Unknown PoolStatus code: ${statusCode}`);

  return {
    bump,
    authBump,
    vaultBump,
    status,
    numOutcomes,
    activeOutcomesCount,
    finalOutcome,
    poolSeed,
    createdSlot,
    createdAt,
    creator,
    mint,
    vault,
    gateSigner,
    bettingCloseTime,
    expiry,
    resolveDeadline,
    maxStakePerUser,
    totalPool,
    outcomePools,
    termsHash,
    resolver,
    claimedEligibleStake,
  };
}

export interface PoolPositionAccountData {
  readonly bump: number;
  readonly claimed: boolean;
  readonly pool: string;
  readonly bettor: string;
  readonly totalStake: bigint;
  /** Fixed 32-entry array; index `outcome_id - 1` holds that outcome's stake. */
  readonly outcomeStakes: readonly bigint[];
}

export function encodePoolPositionAccount(account: PoolPositionAccountData): Uint8Array {
  if (account.outcomeStakes.length !== MAX_OUTCOMES) {
    throw new SolanaCodecError(
      `PoolPositionAccount.outcomeStakes must contain exactly ${MAX_OUTCOMES} entries, got ${account.outcomeStakes.length}`,
    );
  }
  const writer = new BorshWriter()
    .raw(POOL_POSITION_DISCRIMINATOR)
    .u8(account.bump)
    .bool(account.claimed)
    .pubkey(account.pool, "pool")
    .pubkey(account.bettor, "bettor")
    .u64(account.totalStake, "totalStake");
  account.outcomeStakes.forEach((amount, index) => writer.u64(amount, `outcomeStakes[${index}]`));
  return writer.toBytes();
}

export function decodePoolPositionAccount(data: Uint8Array): PoolPositionAccountData {
  expectDiscriminator(data, POOL_POSITION_DISCRIMINATOR, "PoolPositionAccount");
  const reader = new BorshReader(data);
  reader.raw(8, "PoolPositionAccount.discriminator");
  const bump = reader.u8("PoolPositionAccount.bump");
  const claimed = reader.bool("PoolPositionAccount.claimed");
  const pool = reader.pubkey("PoolPositionAccount.pool");
  const bettor = reader.pubkey("PoolPositionAccount.bettor");
  const totalStake = reader.u64("PoolPositionAccount.total_stake");
  const outcomeStakes: bigint[] = [];
  for (let i = 0; i < MAX_OUTCOMES; i += 1) {
    outcomeStakes.push(reader.u64(`PoolPositionAccount.outcome_stakes[${i}]`));
  }
  return { bump, claimed, pool, bettor, totalStake, outcomeStakes };
}

export interface WitnessSetAccountData {
  readonly bump: number;
  readonly frozen: boolean;
  readonly setSeed: bigint;
  readonly creator: string;
  readonly witnesses: readonly string[];
}

export function encodeWitnessSetAccount(account: WitnessSetAccountData): Uint8Array {
  const witnesses = requireUniqueWitnesses(
    account.witnesses,
    "WitnessSetAccount.witnesses",
    1,
    MAX_WITNESS_SET_SIZE,
  );
  return new BorshWriter()
    .raw(WITNESS_SET_DISCRIMINATOR)
    .u8(account.bump)
    .bool(account.frozen)
    .u64(account.setSeed, "setSeed")
    .pubkey(account.creator, "creator")
    .pubkeyVec(witnesses, "WitnessSetAccount.witnesses")
    .toBytes();
}

export function decodeWitnessSetAccount(data: Uint8Array): WitnessSetAccountData {
  expectDiscriminator(data, WITNESS_SET_DISCRIMINATOR, "WitnessSetAccount");
  const reader = new BorshReader(data);
  reader.raw(8, "WitnessSetAccount.discriminator");
  const bump = reader.u8("WitnessSetAccount.bump");
  const frozen = reader.bool("WitnessSetAccount.frozen");
  const setSeed = reader.u64("WitnessSetAccount.set_seed");
  const creator = reader.pubkey("WitnessSetAccount.creator");
  const witnesses = reader.pubkeyVec("WitnessSetAccount.witnesses", MAX_WITNESS_SET_SIZE);
  return { bump, frozen, setSeed, creator, witnesses };
}

export interface VoteTallyAccountData {
  readonly bump: number;
  readonly marketKind: MarketKind;
  readonly outcome: number;
  readonly payer: string;
  readonly market: string;
  readonly seenMask: number;
}

export function encodeVoteTallyAccount(account: VoteTallyAccountData): Uint8Array {
  const kindCode = MARKET_KIND_CODES[account.marketKind];
  if (kindCode === undefined) {
    throw new SolanaCodecError(`Unknown MarketKind: ${String(account.marketKind)}`);
  }
  return new BorshWriter()
    .raw(VOTE_TALLY_DISCRIMINATOR)
    .u8(account.bump)
    .u8(kindCode)
    .u8(requireOutcome(account.outcome, "VoteTallyAccount.outcome", 255))
    .pubkey(account.payer, "payer")
    .pubkey(account.market, "market")
    .u32(requireU32(account.seenMask, "seenMask"))
    .toBytes();
}

export function decodeVoteTallyAccount(data: Uint8Array): VoteTallyAccountData {
  expectDiscriminator(data, VOTE_TALLY_DISCRIMINATOR, "VoteTallyAccount");
  const reader = new BorshReader(data);
  reader.raw(8, "VoteTallyAccount.discriminator");
  const bump = reader.u8("VoteTallyAccount.bump");
  const kindCode = reader.u8("VoteTallyAccount.market_kind");
  const outcome = reader.u8("VoteTallyAccount.outcome");
  const payer = reader.pubkey("VoteTallyAccount.payer");
  const market = reader.pubkey("VoteTallyAccount.market");
  const seenMask = reader.u32("VoteTallyAccount.seen_mask");
  const marketKind = (Object.keys(MARKET_KIND_CODES) as MarketKind[]).find(
    (key) => MARKET_KIND_CODES[key] === kindCode,
  );
  if (marketKind === undefined) {
    throw new SolanaCodecError(`Unknown MarketKind code: ${kindCode}`);
  }
  return { bump, marketKind, outcome, payer, market, seenMask };
}

export function encodeOptimisticConfig(config: OptimisticConfig): Uint8Array {
  return new BorshWriter().optimisticConfig(config, "OptimisticConfig").toBytes();
}

export interface OptimisticStateAccountData {
  readonly bump: number;
  readonly authBump: number;
  readonly vaultBump: number;
  readonly marketKind: MarketKind;
  readonly status: OptimisticStatus;
  readonly proposedOutcome: number;
  readonly finalOutcome: number;
  readonly refundBothBonds: boolean;
  readonly proposerClaimed: boolean;
  readonly challengerClaimed: boolean;
  readonly reserved: number;
  readonly market: string;
  readonly proposer: string;
  readonly challenger: string;
  readonly bondAmount: bigint;
  readonly proposedAt: bigint;
  readonly challengeDeadline: bigint;
}

export function encodeOptimisticStateAccount(account: OptimisticStateAccountData): Uint8Array {
  const kindCode = MARKET_KIND_CODES[account.marketKind];
  if (kindCode === undefined) {
    throw new SolanaCodecError(`Unknown MarketKind: ${String(account.marketKind)}`);
  }
  const statusCode = OPTIMISTIC_STATUS_CODES[account.status];
  if (statusCode === undefined) {
    throw new SolanaCodecError(`Unknown OptimisticStatus: ${String(account.status)}`);
  }
  return new BorshWriter()
    .raw(OPTIMISTIC_STATE_DISCRIMINATOR)
    .u8(account.bump)
    .u8(account.authBump)
    .u8(account.vaultBump)
    .u8(kindCode)
    .u8(statusCode)
    .u8(requireOutcome(account.proposedOutcome, "OptimisticStateAccount.proposedOutcome", 255))
    .u8(requireOutcome(account.finalOutcome, "OptimisticStateAccount.finalOutcome", 255))
    .bool(account.refundBothBonds)
    .bool(account.proposerClaimed)
    .bool(account.challengerClaimed)
    .u8(requireU8(account.reserved, "OptimisticStateAccount.reserved"))
    .pubkey(account.market, "OptimisticStateAccount.market")
    .pubkey(account.proposer, "OptimisticStateAccount.proposer")
    .pubkey(account.challenger, "OptimisticStateAccount.challenger")
    .u64(account.bondAmount, "OptimisticStateAccount.bondAmount")
    .i64(account.proposedAt, "OptimisticStateAccount.proposedAt")
    .i64(account.challengeDeadline, "OptimisticStateAccount.challengeDeadline")
    .toBytes();
}

export function decodeOptimisticStateAccount(data: Uint8Array): OptimisticStateAccountData {
  expectDiscriminator(data, OPTIMISTIC_STATE_DISCRIMINATOR, "OptimisticStateAccount");
  const reader = new BorshReader(data);
  reader.raw(8, "OptimisticStateAccount.discriminator");
  const bump = reader.u8("OptimisticStateAccount.bump");
  const authBump = reader.u8("OptimisticStateAccount.auth_bump");
  const vaultBump = reader.u8("OptimisticStateAccount.vault_bump");
  const kindCode = reader.u8("OptimisticStateAccount.market_kind");
  const statusCode = reader.u8("OptimisticStateAccount.status");
  const proposedOutcome = reader.u8("OptimisticStateAccount.proposed_outcome");
  const finalOutcome = reader.u8("OptimisticStateAccount.final_outcome");
  const refundBothBonds = reader.bool("OptimisticStateAccount.refund_both_bonds");
  const proposerClaimed = reader.bool("OptimisticStateAccount.proposer_claimed");
  const challengerClaimed = reader.bool("OptimisticStateAccount.challenger_claimed");
  const reserved = reader.u8("OptimisticStateAccount.reserved");
  const market = reader.pubkey("OptimisticStateAccount.market");
  const proposer = reader.pubkey("OptimisticStateAccount.proposer");
  const challenger = reader.pubkey("OptimisticStateAccount.challenger");
  const bondAmount = reader.u64("OptimisticStateAccount.bond_amount");
  const proposedAt = reader.i64("OptimisticStateAccount.proposed_at");
  const challengeDeadline = reader.i64("OptimisticStateAccount.challenge_deadline");

  const marketKind = (Object.keys(MARKET_KIND_CODES) as MarketKind[]).find(
    (key) => MARKET_KIND_CODES[key] === kindCode,
  );
  if (marketKind === undefined) {
    throw new SolanaCodecError(`Unknown MarketKind code: ${kindCode}`);
  }
  const status = (Object.keys(OPTIMISTIC_STATUS_CODES) as OptimisticStatus[]).find(
    (key) => OPTIMISTIC_STATUS_CODES[key] === statusCode,
  );
  if (status === undefined) {
    throw new SolanaCodecError(`Unknown OptimisticStatus code: ${statusCode}`);
  }
  return {
    bump,
    authBump,
    vaultBump,
    marketKind,
    status,
    proposedOutcome,
    finalOutcome,
    refundBothBonds,
    proposerClaimed,
    challengerClaimed,
    reserved,
    market,
    proposer,
    challenger,
    bondAmount,
    proposedAt,
    challengeDeadline,
  };
}

export interface OptimisticTallyAccountData {
  readonly bump: number;
  readonly marketKind: MarketKind;
  readonly rulingOutcome: number;
  readonly refundBothBonds: boolean;
  readonly payer: string;
  readonly market: string;
  readonly seenMask: number;
}

export function encodeOptimisticTallyAccount(account: OptimisticTallyAccountData): Uint8Array {
  const kindCode = MARKET_KIND_CODES[account.marketKind];
  if (kindCode === undefined) {
    throw new SolanaCodecError(`Unknown MarketKind: ${String(account.marketKind)}`);
  }
  return new BorshWriter()
    .raw(OPTIMISTIC_TALLY_DISCRIMINATOR)
    .u8(account.bump)
    .u8(kindCode)
    .u8(requireOutcome(account.rulingOutcome, "OptimisticTallyAccount.rulingOutcome", 255))
    .bool(account.refundBothBonds)
    .pubkey(account.payer, "OptimisticTallyAccount.payer")
    .pubkey(account.market, "OptimisticTallyAccount.market")
    .u32(requireU32(account.seenMask, "OptimisticTallyAccount.seenMask"))
    .toBytes();
}

export function decodeOptimisticTallyAccount(data: Uint8Array): OptimisticTallyAccountData {
  expectDiscriminator(data, OPTIMISTIC_TALLY_DISCRIMINATOR, "OptimisticTallyAccount");
  const reader = new BorshReader(data);
  reader.raw(8, "OptimisticTallyAccount.discriminator");
  const bump = reader.u8("OptimisticTallyAccount.bump");
  const kindCode = reader.u8("OptimisticTallyAccount.market_kind");
  const rulingOutcome = reader.u8("OptimisticTallyAccount.ruling_outcome");
  const refundBothBonds = reader.bool("OptimisticTallyAccount.refund_both_bonds");
  const payer = reader.pubkey("OptimisticTallyAccount.payer");
  const market = reader.pubkey("OptimisticTallyAccount.market");
  const seenMask = reader.u32("OptimisticTallyAccount.seen_mask");
  const marketKind = (Object.keys(MARKET_KIND_CODES) as MarketKind[]).find(
    (key) => MARKET_KIND_CODES[key] === kindCode,
  );
  if (marketKind === undefined) {
    throw new SolanaCodecError(`Unknown MarketKind code: ${kindCode}`);
  }
  return { bump, marketKind, rulingOutcome, refundBothBonds, payer, market, seenMask };
}

/* -------------------------------------------------------------------------- */
/* v1.2 OrderAccount & OrderFillAccount                                       */
/* -------------------------------------------------------------------------- */

export interface OrderAccountData {
  readonly bump: number;
  readonly authBump: number;
  readonly vaultBump: number;
  readonly status: OrderStatus;
  readonly finalOutcome: BetOutcome;
  readonly makerClaimed: boolean;
  readonly unmatchedWithdrawn: boolean;
  readonly fillerCount: number;
  readonly orderSeed: bigint;
  readonly createdSlot: bigint;
  readonly createdAt: bigint;
  readonly maker: string;
  readonly mint: string;
  readonly vault: string;
  readonly gateSigner: string;
  readonly totalMakerStake: bigint;
  readonly totalTakerStake: bigint;
  readonly filledTakerStake: bigint;
  readonly matchedMakerStake: bigint;
  readonly claimedFillerStake: bigint;
  readonly minFillAmount: bigint;
  readonly maxFillPerUser: bigint;
  readonly fillCloseTime: bigint;
  readonly expiry: bigint;
  readonly resolveDeadline: bigint;
  readonly termsHash: string;
  readonly resolver: ResolverSpec;
}

export function encodeOrderAccount(account: OrderAccountData): Uint8Array {
  const statusCode = ORDER_STATUS_CODES[account.status];
  if (statusCode === undefined) {
    throw new SolanaCodecError(`Unknown OrderStatus: ${String(account.status)}`);
  }
  const outcomeCode = BET_OUTCOME_CODES[account.finalOutcome];
  if (outcomeCode === undefined) {
    throw new SolanaCodecError(`Unknown OrderAccount finalOutcome: ${String(account.finalOutcome)}`);
  }
  const payload = new BorshWriter()
    .raw(ORDER_DISCRIMINATOR)
    .u8(account.bump)
    .u8(account.authBump)
    .u8(account.vaultBump)
    .u8(statusCode)
    .u8(outcomeCode)
    .bool(account.makerClaimed)
    .bool(account.unmatchedWithdrawn)
    .u32(requireU32(account.fillerCount, "OrderAccount.fillerCount"))
    .u64(account.orderSeed, "OrderAccount.orderSeed")
    .u64(account.createdSlot, "OrderAccount.createdSlot")
    .i64(account.createdAt, "OrderAccount.createdAt")
    .pubkey(account.maker, "OrderAccount.maker")
    .pubkey(account.mint, "OrderAccount.mint")
    .pubkey(account.vault, "OrderAccount.vault")
    .pubkey(account.gateSigner, "OrderAccount.gateSigner")
    .u64(account.totalMakerStake, "OrderAccount.totalMakerStake")
    .u64(account.totalTakerStake, "OrderAccount.totalTakerStake")
    .u64(account.filledTakerStake, "OrderAccount.filledTakerStake")
    .u64(account.matchedMakerStake, "OrderAccount.matchedMakerStake")
    .u64(account.claimedFillerStake, "OrderAccount.claimedFillerStake")
    .u64(account.minFillAmount, "OrderAccount.minFillAmount")
    .u64(account.maxFillPerUser, "OrderAccount.maxFillPerUser")
    .i64(account.fillCloseTime, "OrderAccount.fillCloseTime")
    .i64(account.expiry, "OrderAccount.expiry")
    .i64(account.resolveDeadline, "OrderAccount.resolveDeadline")
    .raw(requireHash32Bytes(account.termsHash, "OrderAccount.termsHash"))
    .resolver(account.resolver)
    .toBytes();
  if (payload.length > ORDER_ACCOUNT_LEN) {
    throw new SolanaCodecError(
      `OrderAccount payload is ${payload.length} bytes, exceeding ORDER_ACCOUNT_LEN (${ORDER_ACCOUNT_LEN})`,
    );
  }
  const out = new Uint8Array(ORDER_ACCOUNT_LEN);
  out.set(payload, 0);
  return out;
}

export function decodeOrderAccount(data: Uint8Array): OrderAccountData {
  expectDiscriminator(data, ORDER_DISCRIMINATOR, "OrderAccount");
  const reader = new BorshReader(data);
  reader.raw(8, "OrderAccount.discriminator");
  const bump = reader.u8("OrderAccount.bump");
  const authBump = reader.u8("OrderAccount.auth_bump");
  const vaultBump = reader.u8("OrderAccount.vault_bump");
  const statusCode = reader.u8("OrderAccount.status");
  const outcomeCode = reader.u8("OrderAccount.final_outcome");
  const makerClaimed = reader.bool("OrderAccount.maker_claimed");
  const unmatchedWithdrawn = reader.bool("OrderAccount.unmatched_withdrawn");
  const fillerCount = reader.u32("OrderAccount.filler_count");
  const orderSeed = reader.u64("OrderAccount.order_seed");
  const createdSlot = reader.u64("OrderAccount.created_slot");
  const createdAt = reader.i64("OrderAccount.created_at");
  const maker = reader.pubkey("OrderAccount.maker");
  const mint = reader.pubkey("OrderAccount.mint");
  const vault = reader.pubkey("OrderAccount.vault");
  const gateSigner = reader.pubkey("OrderAccount.gate_signer");
  const totalMakerStake = reader.u64("OrderAccount.total_maker_stake");
  const totalTakerStake = reader.u64("OrderAccount.total_taker_stake");
  const filledTakerStake = reader.u64("OrderAccount.filled_taker_stake");
  const matchedMakerStake = reader.u64("OrderAccount.matched_maker_stake");
  const claimedFillerStake = reader.u64("OrderAccount.claimed_filler_stake");
  const minFillAmount = reader.u64("OrderAccount.min_fill_amount");
  const maxFillPerUser = reader.u64("OrderAccount.max_fill_per_user");
  const fillCloseTime = reader.i64("OrderAccount.fill_close_time");
  const expiry = reader.i64("OrderAccount.expiry");
  const resolveDeadline = reader.i64("OrderAccount.resolve_deadline");
  const termsHash = reader.hash32("OrderAccount.terms_hash");
  const resolver = reader.resolver();

  const status = (Object.keys(ORDER_STATUS_CODES) as OrderStatus[]).find(
    (key) => ORDER_STATUS_CODES[key] === statusCode,
  );
  if (status === undefined) throw new SolanaCodecError(`Unknown OrderStatus code: ${statusCode}`);
  const finalOutcome = (Object.keys(BET_OUTCOME_CODES) as BetOutcome[]).find(
    (key) => BET_OUTCOME_CODES[key] === outcomeCode,
  );
  if (finalOutcome === undefined) {
    throw new SolanaCodecError(`Unknown OrderAccount finalOutcome code: ${outcomeCode}`);
  }
  return {
    bump,
    authBump,
    vaultBump,
    status,
    finalOutcome,
    makerClaimed,
    unmatchedWithdrawn,
    fillerCount,
    orderSeed,
    createdSlot,
    createdAt,
    maker,
    mint,
    vault,
    gateSigner,
    totalMakerStake,
    totalTakerStake,
    filledTakerStake,
    matchedMakerStake,
    claimedFillerStake,
    minFillAmount,
    maxFillPerUser,
    fillCloseTime,
    expiry,
    resolveDeadline,
    termsHash,
    resolver,
  };
}

export interface OrderFillAccountData {
  readonly bump: number;
  readonly claimed: boolean;
  readonly order: string;
  readonly filler: string;
  readonly takerStake: bigint;
  readonly matchedMakerStake: bigint;
}

export function encodeOrderFillAccount(account: OrderFillAccountData): Uint8Array {
  const payload = new BorshWriter()
    .raw(ORDER_FILL_DISCRIMINATOR)
    .u8(account.bump)
    .bool(account.claimed)
    .pubkey(account.order, "OrderFillAccount.order")
    .pubkey(account.filler, "OrderFillAccount.filler")
    .u64(account.takerStake, "OrderFillAccount.takerStake")
    .u64(account.matchedMakerStake, "OrderFillAccount.matchedMakerStake")
    .toBytes();
  if (payload.length !== ORDER_FILL_ACCOUNT_LEN) {
    throw new SolanaCodecError(
      `OrderFillAccount payload must be ${ORDER_FILL_ACCOUNT_LEN} bytes, got ${payload.length}`,
    );
  }
  return payload;
}

export function decodeOrderFillAccount(data: Uint8Array): OrderFillAccountData {
  expectDiscriminator(data, ORDER_FILL_DISCRIMINATOR, "OrderFillAccount");
  const reader = new BorshReader(data);
  reader.raw(8, "OrderFillAccount.discriminator");
  const bump = reader.u8("OrderFillAccount.bump");
  const claimed = reader.bool("OrderFillAccount.claimed");
  const order = reader.pubkey("OrderFillAccount.order");
  const filler = reader.pubkey("OrderFillAccount.filler");
  const takerStake = reader.u64("OrderFillAccount.taker_stake");
  const matchedMakerStake = reader.u64("OrderFillAccount.matched_maker_stake");
  return { bump, claimed, order, filler, takerStake, matchedMakerStake };
}

/**
 * Computes the maker's remaining payout on a resolved order (zero when no stake
 * is owed), matching `processor::compute_order_maker_payout` and the zero-dust
 * closure preconditions.
 */
export function computeSolanaOrderMakerPayout(order: OrderAccountData): bigint {
  if (order.matchedMakerStake > order.totalMakerStake) {
    throw new SolanaCodecError(
      `OrderAccount.matchedMakerStake (${order.matchedMakerStake}) exceeds totalMakerStake (${order.totalMakerStake})`,
    );
  }
  const unmatchedRemaining = order.unmatchedWithdrawn
    ? 0n
    : order.totalMakerStake - order.matchedMakerStake;
  switch (order.finalOutcome) {
    case "Void":
      return unmatchedRemaining + order.matchedMakerStake;
    case "MakerWins":
      return unmatchedRemaining + order.matchedMakerStake + order.filledTakerStake;
    case "TakerWins":
      return unmatchedRemaining;
    default:
      throw new SolanaCodecError(
        `Unknown OrderAccount finalOutcome: ${String(order.finalOutcome)}`,
      );
  }
}

/** Computes one filler's payout on a resolved order (`taker_stake` on VOID, `0` on MakerWins). */
export function computeSolanaOrderFillerPayout(
  order: OrderAccountData,
  fill: OrderFillAccountData,
): bigint {
  switch (order.finalOutcome) {
    case "Void":
      return fill.takerStake;
    case "MakerWins":
      return 0n;
    case "TakerWins":
      return fill.takerStake + fill.matchedMakerStake;
    default:
      throw new SolanaCodecError(
        `Unknown OrderAccount finalOutcome: ${String(order.finalOutcome)}`,
      );
  }
}

/* -------------------------------------------------------------------------- */
/* Pyth PriceUpdateV2 (SPEC §4)                                               */
/* -------------------------------------------------------------------------- */

export interface PriceUpdateV2Data {
  readonly writeAuthority: string;
  readonly verificationLevel: "Full";
  readonly feedId: string;
  readonly price: bigint;
  readonly conf: bigint;
  readonly expo: number;
  readonly publishTime: bigint;
  readonly prevPublishTime: bigint;
  readonly emaPrice: bigint;
  readonly emaConf: bigint;
  readonly postedSlot: bigint;
}

export function priceUpdateVerificationTag(data: Uint8Array): "Full" | "Partial" | null {
  if (data.length < 41) return null;
  for (let i = 0; i < 8; i += 1) {
    if (data[i] !== PRICE_UPDATE_V2_DISCRIMINATOR[i]) return null;
  }
  if (data[40] === 1) return "Full";
  if (data[40] === 0) return "Partial";
  return null;
}

/**
 * Decodes a Pyth `PriceUpdateV2` account. Rejects `Partial` verification
 * (`data[40] == 0`) exactly like the on-chain program (`solana/SPEC.md` §4).
 */
export function decodePriceUpdateV2(data: Uint8Array): PriceUpdateV2Data {
  if (!(data instanceof Uint8Array)) {
    throw new SolanaCodecError("decodePriceUpdateV2 expects a Uint8Array");
  }
  if (data.length < PRICE_UPDATE_V2_MIN_LENGTH) {
    throw new SolanaCodecError(
      `PriceUpdateV2 account is too short: ${data.length} bytes (minimum ${PRICE_UPDATE_V2_MIN_LENGTH})`,
    );
  }
  for (let i = 0; i < 8; i += 1) {
    if (data[i] !== PRICE_UPDATE_V2_DISCRIMINATOR[i]) {
      throw new SolanaCodecError("PriceUpdateV2 discriminator mismatch");
    }
  }
  const verificationTag = data[40];
  if (verificationTag !== 1) {
    throw new SolanaCodecError(
      verificationTag === 0
        ? "PriceUpdateV2 verification level is Partial; only Full (tag 1) updates are accepted"
        : `PriceUpdateV2 verification level tag is invalid: ${verificationTag}`,
    );
  }
  return {
    writeAuthority: bytesToPubkey(data.subarray(8, 40)),
    verificationLevel: "Full",
    feedId: hexPrefixed(data.subarray(41, 73)),
    price: readI64LE(data, 73),
    conf: readU64LE(data, 81),
    expo: readI32LE(data, 89),
    publishTime: readI64LE(data, 93),
    prevPublishTime: readI64LE(data, 101),
    emaPrice: readI64LE(data, 109),
    emaConf: readU64LE(data, 117),
    postedSlot: readU64LE(data, 125),
  };
}

/**
 * Unique crossing anchor for `ExpiryGte` / `ExpiryLte`:
 * `prev_publish_time < expiry && expiry <= publish_time && publish_time <= expiry + max_staleness`.
 */
export function isValidExpiryCrossingAnchor(params: {
  prevPublishTime: bigint;
  publishTime: bigint;
  expiry: bigint;
  maxStaleness: bigint;
}): boolean {
  if (
    params.prevPublishTime <= 0n ||
    params.maxStaleness < 0n ||
    params.maxStaleness > MAX_INT64 ||
    params.expiry + params.maxStaleness > MAX_INT64
  ) {
    return false;
  }
  return (
    params.prevPublishTime < params.expiry &&
    params.expiry <= params.publishTime &&
    params.publishTime <= params.expiry + params.maxStaleness
  );
}

/** `TouchGte` / `TouchLte` touch condition (SPEC §4). */
export function isTouchConditionMet(
  mode: "TouchGte" | "TouchLte",
  price: bigint,
  targetPrice: bigint,
): boolean {
  return mode === "TouchGte" ? price >= targetPrice : price <= targetPrice;
}

/** `ExpiryGte` / `ExpiryLte` outcome mapping: `1` = YES/outcome 1, `2` = outcome 2. */
export function resolveExpiryOutcome(
  mode: "ExpiryGte" | "ExpiryLte",
  price: bigint,
  targetPrice: bigint,
): 1 | 2 {
  if (mode === "ExpiryGte") return price >= targetPrice ? 1 : 2;
  return price <= targetPrice ? 1 : 2;
}

/* -------------------------------------------------------------------------- */
/* Instruction payloads (SPEC §5)                                             */
/* -------------------------------------------------------------------------- */

export type OpenBetInstruction =
  | { readonly name: "InitWitnessSet"; readonly setSeed: bigint; readonly initialWitnesses: readonly string[] }
  | { readonly name: "AppendWitnesses"; readonly witnesses: readonly string[] }
  | { readonly name: "FreezeWitnessSet" }
  | {
      readonly name: "CreateBet";
      readonly betSeed: bigint;
      readonly designatedTaker: string;
      readonly makerStake: bigint;
      readonly takerStake: bigint;
      readonly acceptDeadline: bigint;
      readonly expiry: bigint;
      readonly resolveDeadline: bigint;
      readonly termsHash: string;
      readonly resolver: ResolverSpec;
    }
  | { readonly name: "CancelBet" }
  | { readonly name: "AcceptBet" }
  | {
      readonly name: "RecordWitnessVotes";
      readonly marketKind: MarketKind;
      readonly outcome: number;
      readonly ed25519IxIndex: number | null;
    }
  | { readonly name: "ResolveBet"; readonly outcomeOrFlag: number }
  | {
      readonly name: "ApproveMutualResolveBet";
      readonly outcome: number;
      readonly deadline: bigint;
    }
  | {
      readonly name: "MutualResolveBet";
      readonly outcome: number;
      readonly deadline: bigint;
      readonly ed25519IxIndex: number;
    }
  | { readonly name: "TriggerTimeoutVoidBet" }
  | { readonly name: "ClaimBet" }
  | {
      readonly name: "CreatePool";
      readonly poolSeed: bigint;
      readonly gateSigner: string;
      readonly bettingCloseTime: bigint;
      readonly expiry: bigint;
      readonly resolveDeadline: bigint;
      readonly numOutcomes: number;
      readonly maxStakePerUser: bigint;
      readonly termsHash: string;
      readonly resolver: ResolverSpec;
    }
  | {
      readonly name: "PlaceBet";
      readonly outcomeId: number;
      readonly amount: bigint;
      readonly expectedUserTotalBefore: bigint | null;
      readonly gateDeadline: bigint;
      readonly ed25519IxIndex: number | null;
    }
  | { readonly name: "VoidUnmatchedPool" }
  | { readonly name: "ResolvePool"; readonly outcomeOrFlag: number }
  | { readonly name: "TriggerTimeoutVoidPool" }
  | { readonly name: "ClaimPool" }
  | { readonly name: "CloseClaimedPosition" }
  | { readonly name: "CloseVoteTally" }
  | {
      readonly name: "ProposeOptimisticOutcome";
      readonly marketKind: MarketKind;
      readonly outcome: number;
    }
  | { readonly name: "ChallengeOptimisticOutcome"; readonly marketKind: MarketKind }
  | {
      readonly name: "RecordArbitrateVotes";
      readonly marketKind: MarketKind;
      readonly rulingOutcome: number;
      readonly refundBothBonds: boolean;
      readonly ed25519IxIndex: number | null;
    }
  | {
      readonly name: "ArbitrateOptimisticOutcome";
      readonly marketKind: MarketKind;
      readonly rulingOutcome: number;
      readonly refundBothBonds: boolean;
    }
  | { readonly name: "ClaimOptimisticBond"; readonly marketKind: MarketKind }
  | { readonly name: "CloseOptimisticState"; readonly marketKind: MarketKind }
  | {
      readonly name: "CloseOptimisticTally";
      readonly marketKind: MarketKind;
      readonly rulingOutcome: number;
      readonly refundBothBonds: boolean;
    }
  | { readonly name: "CloseBet" }
  | { readonly name: "ClosePool" }
  | {
      readonly name: "CreateOrder";
      readonly orderSeed: bigint;
      readonly gateSigner: string;
      readonly totalMakerStake: bigint;
      readonly totalTakerStake: bigint;
      readonly minFillAmount: bigint;
      readonly maxFillPerUser: bigint;
      readonly fillCloseTime: bigint;
      readonly expiry: bigint;
      readonly resolveDeadline: bigint;
      readonly termsHash: string;
      readonly resolver: ResolverSpec;
    }
  | {
      readonly name: "FillOrder";
      readonly amount: bigint;
      readonly expectedUserFillBefore: bigint | null;
      readonly gateDeadline: bigint;
      readonly ed25519IxIndex: number | null;
    }
  | { readonly name: "CancelOrder" }
  | { readonly name: "VoidUnmatchedOrder" }
  | { readonly name: "WithdrawUnmatchedOrder" }
  | { readonly name: "ResolveOrder"; readonly outcomeOrFlag: number }
  | { readonly name: "TriggerTimeoutVoidOrder" }
  | { readonly name: "ClaimOrder" }
  | { readonly name: "CloseOrder" }
  | { readonly name: "CloseOrderFill" };

/** Borsh-serializes any `OpenBetInstruction` variant (tag byte + payload). */
export function encodeOpenBetInstruction(instruction: OpenBetInstruction): Uint8Array {
  const writer = new BorshWriter();
  switch (instruction.name) {
    case "InitWitnessSet": {
      const witnesses = requireUniqueWitnesses(
        instruction.initialWitnesses,
        "InitWitnessSet.initialWitnesses",
        0,
        MAX_INLINE_WITNESSES,
      );
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.InitWitnessSet)
        .u64(instruction.setSeed, "setSeed")
        .pubkeyVec(witnesses, "InitWitnessSet.initialWitnesses")
        .toBytes();
    }
    case "AppendWitnesses": {
      const witnesses = requireUniqueWitnesses(
        instruction.witnesses,
        "AppendWitnesses.witnesses",
        1,
        MAX_WITNESS_SET_SIZE,
      );
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.AppendWitnesses)
        .pubkeyVec(witnesses, "AppendWitnesses.witnesses")
        .toBytes();
    }
    case "FreezeWitnessSet":
      return writer.u8(OPENBET_INSTRUCTION_CODES.FreezeWitnessSet).toBytes();
    case "CreateBet": {
      if (instruction.resolver.kind === "OptimisticBond") {
        validateOptimisticDeadlineFit(
          instruction.resolver.config,
          requireI64(instruction.expiry, "expiry"),
          requireI64(instruction.resolveDeadline, "resolveDeadline"),
          "CreateBet",
        );
      }
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.CreateBet)
        .u64(instruction.betSeed, "betSeed")
        .pubkey(instruction.designatedTaker, "designatedTaker")
        .u64(instruction.makerStake, "makerStake")
        .u64(instruction.takerStake, "takerStake")
        .i64(instruction.acceptDeadline, "acceptDeadline")
        .i64(instruction.expiry, "expiry")
        .i64(instruction.resolveDeadline, "resolveDeadline")
        .raw(requireHash32Bytes(instruction.termsHash, "termsHash"))
        .resolver(instruction.resolver)
        .toBytes();
    }
    case "CancelBet":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CancelBet).toBytes();
    case "AcceptBet":
      return writer.u8(OPENBET_INSTRUCTION_CODES.AcceptBet).toBytes();
    case "RecordWitnessVotes": {
      const kindCode = MARKET_KIND_CODES[instruction.marketKind];
      if (kindCode === undefined) {
        throw new SolanaCodecError(`Unknown marketKind: ${String(instruction.marketKind)}`);
      }
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.RecordWitnessVotes)
        .u8(kindCode)
        .u8(requireOutcome(instruction.outcome, "RecordWitnessVotes.outcome", 255))
        .optionU8(instruction.ed25519IxIndex, "RecordWitnessVotes.ed25519IxIndex")
        .toBytes();
    }
    case "ResolveBet":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ResolveBet)
        .u8(requireOutcome(instruction.outcomeOrFlag, "ResolveBet.outcomeOrFlag", 255))
        .toBytes();
    case "ApproveMutualResolveBet":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ApproveMutualResolveBet)
        .u8(requireOutcome(instruction.outcome, "ApproveMutualResolveBet.outcome", 2))
        .i64(instruction.deadline, "ApproveMutualResolveBet.deadline")
        .toBytes();
    case "MutualResolveBet":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.MutualResolveBet)
        .u8(requireOutcome(instruction.outcome, "MutualResolveBet.outcome", 2))
        .i64(instruction.deadline, "MutualResolveBet.deadline")
        .u8(requireU8(instruction.ed25519IxIndex, "MutualResolveBet.ed25519IxIndex"))
        .toBytes();
    case "TriggerTimeoutVoidBet":
      return writer.u8(OPENBET_INSTRUCTION_CODES.TriggerTimeoutVoidBet).toBytes();
    case "ClaimBet":
      return writer.u8(OPENBET_INSTRUCTION_CODES.ClaimBet).toBytes();
    case "CreatePool": {
      if (instruction.resolver.kind === "OptimisticBond") {
        validateOptimisticDeadlineFit(
          instruction.resolver.config,
          requireI64(instruction.expiry, "expiry"),
          requireI64(instruction.resolveDeadline, "resolveDeadline"),
          "CreatePool",
        );
      }
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.CreatePool)
        .u64(instruction.poolSeed, "poolSeed")
        .pubkey(instruction.gateSigner, "gateSigner")
        .i64(instruction.bettingCloseTime, "bettingCloseTime")
        .i64(instruction.expiry, "expiry")
        .i64(instruction.resolveDeadline, "resolveDeadline")
        .u8(requireU8(instruction.numOutcomes, "CreatePool.numOutcomes"))
        .u64(instruction.maxStakePerUser, "maxStakePerUser")
        .raw(requireHash32Bytes(instruction.termsHash, "termsHash"))
        .resolver(instruction.resolver)
        .toBytes();
    }
    case "PlaceBet": {
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.PlaceBet)
        .u8(requireU8(instruction.outcomeId, "PlaceBet.outcomeId"))
        .u64(instruction.amount, "PlaceBet.amount")
        .optionU64(instruction.expectedUserTotalBefore, "PlaceBet.expectedUserTotalBefore")
        .i64(instruction.gateDeadline, "PlaceBet.gateDeadline")
        .optionU8(instruction.ed25519IxIndex, "PlaceBet.ed25519IxIndex")
        .toBytes();
    }
    case "VoidUnmatchedPool":
      return writer.u8(OPENBET_INSTRUCTION_CODES.VoidUnmatchedPool).toBytes();
    case "ResolvePool":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ResolvePool)
        .u8(requireOutcome(instruction.outcomeOrFlag, "ResolvePool.outcomeOrFlag", 255))
        .toBytes();
    case "TriggerTimeoutVoidPool":
      return writer.u8(OPENBET_INSTRUCTION_CODES.TriggerTimeoutVoidPool).toBytes();
    case "ClaimPool":
      return writer.u8(OPENBET_INSTRUCTION_CODES.ClaimPool).toBytes();
    case "CloseClaimedPosition":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CloseClaimedPosition).toBytes();
    case "CloseVoteTally":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CloseVoteTally).toBytes();
    case "ProposeOptimisticOutcome": {
      const kindCode = marketKindCode(instruction.marketKind);
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ProposeOptimisticOutcome)
        .u8(kindCode)
        .u8(requireOutcome(instruction.outcome, "ProposeOptimisticOutcome.outcome", 255))
        .toBytes();
    }
    case "ChallengeOptimisticOutcome":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ChallengeOptimisticOutcome)
        .u8(marketKindCode(instruction.marketKind))
        .toBytes();
    case "RecordArbitrateVotes": {
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.RecordArbitrateVotes)
        .u8(marketKindCode(instruction.marketKind))
        .u8(requireOutcome(instruction.rulingOutcome, "RecordArbitrateVotes.rulingOutcome", 255))
        .bool(instruction.refundBothBonds)
        .optionU8(instruction.ed25519IxIndex, "RecordArbitrateVotes.ed25519IxIndex")
        .toBytes();
    }
    case "ArbitrateOptimisticOutcome": {
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ArbitrateOptimisticOutcome)
        .u8(marketKindCode(instruction.marketKind))
        .u8(
          requireOutcome(
            instruction.rulingOutcome,
            "ArbitrateOptimisticOutcome.rulingOutcome",
            255,
          ),
        )
        .bool(instruction.refundBothBonds)
        .toBytes();
    }
    case "ClaimOptimisticBond":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ClaimOptimisticBond)
        .u8(marketKindCode(instruction.marketKind))
        .toBytes();
    case "CloseOptimisticState":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.CloseOptimisticState)
        .u8(marketKindCode(instruction.marketKind))
        .toBytes();
    case "CloseOptimisticTally": {
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.CloseOptimisticTally)
        .u8(marketKindCode(instruction.marketKind))
        .u8(requireOutcome(instruction.rulingOutcome, "CloseOptimisticTally.rulingOutcome", 255))
        .bool(instruction.refundBothBonds)
        .toBytes();
    }
    case "CloseBet":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CloseBet).toBytes();
    case "ClosePool":
      return writer.u8(OPENBET_INSTRUCTION_CODES.ClosePool).toBytes();
    case "CreateOrder": {
      if (instruction.resolver.kind === "OptimisticBond") {
        validateOptimisticDeadlineFit(
          instruction.resolver.config,
          requireI64(instruction.expiry, "expiry"),
          requireI64(instruction.resolveDeadline, "resolveDeadline"),
          "CreateOrder",
        );
      }
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.CreateOrder)
        .u64(instruction.orderSeed, "CreateOrder.orderSeed")
        .pubkey(instruction.gateSigner, "CreateOrder.gateSigner")
        .u64(instruction.totalMakerStake, "CreateOrder.totalMakerStake")
        .u64(instruction.totalTakerStake, "CreateOrder.totalTakerStake")
        .u64(instruction.minFillAmount, "CreateOrder.minFillAmount")
        .u64(instruction.maxFillPerUser, "CreateOrder.maxFillPerUser")
        .i64(instruction.fillCloseTime, "CreateOrder.fillCloseTime")
        .i64(instruction.expiry, "CreateOrder.expiry")
        .i64(instruction.resolveDeadline, "CreateOrder.resolveDeadline")
        .raw(requireHash32Bytes(instruction.termsHash, "CreateOrder.termsHash"))
        .resolver(instruction.resolver)
        .toBytes();
    }
    case "FillOrder": {
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.FillOrder)
        .u64(instruction.amount, "FillOrder.amount")
        .optionU64(instruction.expectedUserFillBefore, "FillOrder.expectedUserFillBefore")
        .i64(instruction.gateDeadline, "FillOrder.gateDeadline")
        .optionU8(instruction.ed25519IxIndex, "FillOrder.ed25519IxIndex")
        .toBytes();
    }
    case "CancelOrder":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CancelOrder).toBytes();
    case "VoidUnmatchedOrder":
      return writer.u8(OPENBET_INSTRUCTION_CODES.VoidUnmatchedOrder).toBytes();
    case "WithdrawUnmatchedOrder":
      return writer.u8(OPENBET_INSTRUCTION_CODES.WithdrawUnmatchedOrder).toBytes();
    case "ResolveOrder":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ResolveOrder)
        .u8(requireOutcome(instruction.outcomeOrFlag, "ResolveOrder.outcomeOrFlag", 255))
        .toBytes();
    case "TriggerTimeoutVoidOrder":
      return writer.u8(OPENBET_INSTRUCTION_CODES.TriggerTimeoutVoidOrder).toBytes();
    case "ClaimOrder":
      return writer.u8(OPENBET_INSTRUCTION_CODES.ClaimOrder).toBytes();
    case "CloseOrder":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CloseOrder).toBytes();
    case "CloseOrderFill":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CloseOrderFill).toBytes();
    default: {
      const exhaustive: never = instruction;
      throw new SolanaCodecError(`Unknown OpenBetInstruction: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function marketKindCode(marketKind: MarketKind): number {
  const kindCode = MARKET_KIND_CODES[marketKind];
  if (kindCode === undefined) {
    throw new SolanaCodecError(`Unknown marketKind: ${String(marketKind)}`);
  }
  return kindCode;
}

/* -------------------------------------------------------------------------- */
/* Named v1.2 instruction-data encoders (tags 27..=38)                        */
/* -------------------------------------------------------------------------- */

export function encodeCloseBetData(): Uint8Array {
  return encodeOpenBetInstruction({ name: "CloseBet" });
}

export function encodeClosePoolData(): Uint8Array {
  return encodeOpenBetInstruction({ name: "ClosePool" });
}

export interface CreateOrderDataInput {
  readonly orderSeed: bigint;
  readonly gateSigner: string;
  readonly totalMakerStake: bigint;
  readonly totalTakerStake: bigint;
  readonly minFillAmount: bigint;
  readonly maxFillPerUser: bigint;
  readonly fillCloseTime: bigint;
  readonly expiry: bigint;
  readonly resolveDeadline: bigint;
  readonly termsHash: string;
  readonly resolver: ResolverSpec;
}

export function encodeCreateOrderData(input: CreateOrderDataInput): Uint8Array {
  return encodeOpenBetInstruction({ name: "CreateOrder", ...input });
}

export interface FillOrderDataInput {
  readonly amount: bigint;
  readonly expectedUserFillBefore?: bigint | null;
  readonly gateDeadline?: bigint;
  readonly ed25519IxIndex?: number | null;
}

export function encodeFillOrderData(input: FillOrderDataInput): Uint8Array {
  return encodeOpenBetInstruction({
    name: "FillOrder",
    amount: input.amount,
    expectedUserFillBefore: input.expectedUserFillBefore ?? null,
    gateDeadline: input.gateDeadline ?? 0n,
    ed25519IxIndex: input.ed25519IxIndex ?? null,
  });
}

export function encodeCancelOrderData(): Uint8Array {
  return encodeOpenBetInstruction({ name: "CancelOrder" });
}

export function encodeVoidUnmatchedOrderData(): Uint8Array {
  return encodeOpenBetInstruction({ name: "VoidUnmatchedOrder" });
}

export function encodeWithdrawUnmatchedOrderData(): Uint8Array {
  return encodeOpenBetInstruction({ name: "WithdrawUnmatchedOrder" });
}

export function encodeResolveOrderData(
  outcomeOrFlag: number | { readonly outcomeOrFlag: number },
): Uint8Array {
  const value = typeof outcomeOrFlag === "number" ? outcomeOrFlag : outcomeOrFlag.outcomeOrFlag;
  return encodeOpenBetInstruction({ name: "ResolveOrder", outcomeOrFlag: value });
}

export function encodeTriggerTimeoutVoidOrderData(): Uint8Array {
  return encodeOpenBetInstruction({ name: "TriggerTimeoutVoidOrder" });
}

export function encodeClaimOrderData(): Uint8Array {
  return encodeOpenBetInstruction({ name: "ClaimOrder" });
}

export function encodeCloseOrderData(): Uint8Array {
  return encodeOpenBetInstruction({ name: "CloseOrder" });
}

export function encodeCloseOrderFillData(): Uint8Array {
  return encodeOpenBetInstruction({ name: "CloseOrderFill" });
}

/* -------------------------------------------------------------------------- */
/* Account-meta instruction builders (SPEC §5)                                */
/* -------------------------------------------------------------------------- */

/** Optional creation proof account: `witness_set_account` OR `pyth_price_account`. */
function resolverProofAccount(
  resolver: ResolverSpec,
  witnessSetAccount: string | undefined,
  pythPriceAccount: string | undefined,
): string | undefined {
  if (resolver.kind === "SocialMultisigSet") {
    if (witnessSetAccount === undefined) {
      throw new SolanaCodecError(
        "SocialMultisigSet markets require the optional witnessSetAccount at account index [9]",
      );
    }
    return witnessSetAccount;
  }
  if (
    resolver.kind === "OptimisticBond" &&
    resolver.config.arbiters.kind === "Set"
  ) {
    const configSet = requirePubkey(
      resolver.config.arbiters.witnessSet,
      "OptimisticBond.arbiters.witnessSet",
    );
    if (witnessSetAccount !== undefined) {
      const explicitSet = requirePubkey(witnessSetAccount, "witnessSetAccount");
      if (explicitSet !== configSet) {
        throw new SolanaCodecError(
          "witnessSetAccount must match OptimisticBond.config.arbiters.witnessSet",
        );
      }
      return explicitSet;
    }
    return configSet;
  }
  if (resolver.kind === "PythPrice") {
    if (pythPriceAccount === undefined) {
      throw new SolanaCodecError(
        "PythPrice creation preflight requires the optional pythPriceAccount at account index [9]",
      );
    }
    return pythPriceAccount;
  }
  return undefined;
}

function requireRecipientNotVault(recipient: string, vault: string): void {
  if (requirePubkey(recipient, "recipientTokenAccount") === requirePubkey(vault, "vaultPda")) {
    throw new SolanaCodecError("recipientTokenAccount must not equal vaultPda (self-vault payout)");
  }
}

export function buildInitWitnessSetInstruction(params: {
  programId: string;
  creator: string;
  witnessSetPda: string;
  systemProgram?: string;
  args: { setSeed: bigint; initialWitnesses: readonly string[] };
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.creator, { isSigner: true, isWritable: true }),
      solanaAccount(params.witnessSetPda, { isWritable: true }),
      solanaAccount(params.systemProgram ?? SYS_PROGRAM_ID),
    ],
    data: encodeOpenBetInstruction({
      name: "InitWitnessSet",
      setSeed: params.args.setSeed,
      initialWitnesses: params.args.initialWitnesses,
    }),
  };
}

export function buildAppendWitnessesInstruction(params: {
  programId: string;
  creator: string;
  witnessSetPda: string;
  args: { witnesses: readonly string[] };
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.creator, { isSigner: true }),
      solanaAccount(params.witnessSetPda, { isWritable: true }),
    ],
    data: encodeOpenBetInstruction({ name: "AppendWitnesses", witnesses: params.args.witnesses }),
  };
}

export function buildFreezeWitnessSetInstruction(params: {
  programId: string;
  creator: string;
  witnessSetPda: string;
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.creator, { isSigner: true }),
      solanaAccount(params.witnessSetPda, { isWritable: true }),
    ],
    data: encodeOpenBetInstruction({ name: "FreezeWitnessSet" }),
  };
}

export function buildCreateBetInstruction(params: {
  programId: string;
  maker: string;
  betPda: string;
  vaultAuthPda: string;
  vaultPda: string;
  mint: string;
  makerTokenAccount: string;
  witnessSetAccount?: string;
  pythPriceAccount?: string;
  tokenProgram?: string;
  systemProgram?: string;
  rentSysvar?: string;
  args: {
    betSeed: bigint;
    designatedTaker: string;
    makerStake: bigint;
    takerStake: bigint;
    acceptDeadline: bigint;
    expiry: bigint;
    resolveDeadline: bigint;
    termsHash: string;
    resolver: ResolverSpec;
  };
}): SolanaInstruction {
  const keys = [
    solanaAccount(params.maker, { isSigner: true, isWritable: true }),
    solanaAccount(params.betPda, { isWritable: true }),
    solanaAccount(params.vaultAuthPda),
    solanaAccount(params.vaultPda, { isWritable: true }),
    solanaAccount(params.mint),
    solanaAccount(params.makerTokenAccount, { isWritable: true }),
    solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    solanaAccount(params.systemProgram ?? SYS_PROGRAM_ID),
    solanaAccount(params.rentSysvar ?? SYSVAR_RENT_ID),
  ];
  const proof = resolverProofAccount(
    params.args.resolver,
    params.witnessSetAccount,
    params.pythPriceAccount,
  );
  if (proof !== undefined) keys.push(solanaAccount(proof));
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeOpenBetInstruction({ name: "CreateBet", ...params.args }),
  };
}

export function buildCancelBetInstruction(params: {
  programId: string;
  maker: string;
  betPda: string;
  vaultAuthPda: string;
  vaultPda: string;
  mint: string;
  recipientTokenAccount: string;
  tokenProgram?: string;
}): SolanaInstruction {
  requireRecipientNotVault(params.recipientTokenAccount, params.vaultPda);
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.maker, { isSigner: true }),
      solanaAccount(params.betPda, { isWritable: true }),
      solanaAccount(params.vaultAuthPda),
      solanaAccount(params.vaultPda, { isWritable: true }),
      solanaAccount(params.mint),
      solanaAccount(params.recipientTokenAccount, { isWritable: true }),
      solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    ],
    data: encodeOpenBetInstruction({ name: "CancelBet" }),
  };
}

export function buildAcceptBetInstruction(params: {
  programId: string;
  taker: string;
  betPda: string;
  vaultPda: string;
  mint: string;
  takerTokenAccount: string;
  tokenProgram?: string;
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.taker, { isSigner: true, isWritable: true }),
      solanaAccount(params.betPda, { isWritable: true }),
      solanaAccount(params.vaultPda, { isWritable: true }),
      solanaAccount(params.mint),
      solanaAccount(params.takerTokenAccount, { isWritable: true }),
      solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    ],
    data: encodeOpenBetInstruction({ name: "AcceptBet" }),
  };
}

export function buildRecordWitnessVotesInstruction(params: {
  programId: string;
  payer: string;
  marketPda: string;
  tallyPda: string;
  systemProgram?: string;
  witnessSetAccount?: string;
  instructionsSysvar?: string;
  directWitnessSigners?: readonly string[];
  positionProofAccounts?: readonly string[];
  orderFillProofAccounts?: readonly string[];
  orderFillProofs?: readonly string[];
  args: { marketKind: MarketKind; outcome: number; ed25519IxIndex: number | null };
}): SolanaInstruction {
  const keys = [
    solanaAccount(params.payer, { isSigner: true, isWritable: true }),
    solanaAccount(params.marketPda),
    solanaAccount(params.tallyPda, { isWritable: true }),
    solanaAccount(params.systemProgram ?? SYS_PROGRAM_ID),
  ];
  if (params.witnessSetAccount !== undefined) {
    keys.push(solanaAccount(params.witnessSetAccount));
  }
  const hasEd25519Index = params.args.ed25519IxIndex !== null;
  if (hasEd25519Index) {
    keys.push(solanaAccount(params.instructionsSysvar ?? SYSVAR_INSTRUCTIONS_ID));
  }
  for (const signer of params.directWitnessSigners ?? []) {
    keys.push(solanaAccount(signer, { isSigner: true }));
  }
  for (const proof of params.positionProofAccounts ?? []) {
    keys.push(solanaAccount(proof));
  }
  for (const proof of params.orderFillProofAccounts ?? params.orderFillProofs ?? []) {
    keys.push(solanaAccount(proof));
  }
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeOpenBetInstruction({
      name: "RecordWitnessVotes",
      marketKind: params.args.marketKind,
      outcome: params.args.outcome,
      ed25519IxIndex: params.args.ed25519IxIndex,
    }),
  };
}

export function buildResolveBetInstruction(params: {
  programId: string;
  betPda: string;
  proofAccount: string;
  args: { outcomeOrFlag: number };
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.betPda, { isWritable: true }),
      solanaAccount(params.proofAccount),
    ],
    data: encodeOpenBetInstruction({
      name: "ResolveBet",
      outcomeOrFlag: params.args.outcomeOrFlag,
    }),
  };
}

export function buildApproveMutualResolveBetInstruction(params: {
  programId: string;
  participant: string;
  betPda: string;
  args: { outcome: number; deadline: bigint };
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.participant, { isSigner: true }),
      solanaAccount(params.betPda, { isWritable: true }),
    ],
    data: encodeOpenBetInstruction({
      name: "ApproveMutualResolveBet",
      outcome: params.args.outcome,
      deadline: params.args.deadline,
    }),
  };
}

export function buildMutualResolveBetInstruction(params: {
  programId: string;
  betPda: string;
  instructionsSysvar?: string;
  args: { outcome: number; deadline: bigint; ed25519IxIndex: number };
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.betPda, { isWritable: true }),
      solanaAccount(params.instructionsSysvar ?? SYSVAR_INSTRUCTIONS_ID),
    ],
    data: encodeOpenBetInstruction({
      name: "MutualResolveBet",
      outcome: params.args.outcome,
      deadline: params.args.deadline,
      ed25519IxIndex: params.args.ed25519IxIndex,
    }),
  };
}

export function buildTriggerTimeoutVoidBetInstruction(params: {
  programId: string;
  betPda: string;
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [solanaAccount(params.betPda, { isWritable: true })],
    data: encodeOpenBetInstruction({ name: "TriggerTimeoutVoidBet" }),
  };
}

export function buildClaimBetInstruction(params: {
  programId: string;
  claimant: string;
  betPda: string;
  vaultAuthPda: string;
  vaultPda: string;
  mint: string;
  recipientTokenAccount: string;
  tokenProgram?: string;
}): SolanaInstruction {
  requireRecipientNotVault(params.recipientTokenAccount, params.vaultPda);
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.claimant, { isSigner: true }),
      solanaAccount(params.betPda, { isWritable: true }),
      solanaAccount(params.vaultAuthPda),
      solanaAccount(params.vaultPda, { isWritable: true }),
      solanaAccount(params.mint),
      solanaAccount(params.recipientTokenAccount, { isWritable: true }),
      solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    ],
    data: encodeOpenBetInstruction({ name: "ClaimBet" }),
  };
}

export function buildCreatePoolInstruction(params: {
  programId: string;
  creator: string;
  poolPda: string;
  vaultAuthPda: string;
  vaultPda: string;
  mint: string;
  witnessSetAccount?: string;
  pythPriceAccount?: string;
  tokenProgram?: string;
  systemProgram?: string;
  rentSysvar?: string;
  args: {
    poolSeed: bigint;
    gateSigner: string;
    bettingCloseTime: bigint;
    expiry: bigint;
    resolveDeadline: bigint;
    numOutcomes: number;
    maxStakePerUser: bigint;
    termsHash: string;
    resolver: ResolverSpec;
  };
}): SolanaInstruction {
  const keys = [
    solanaAccount(params.creator, { isSigner: true, isWritable: true }),
    solanaAccount(params.poolPda, { isWritable: true }),
    solanaAccount(params.vaultAuthPda),
    solanaAccount(params.vaultPda, { isWritable: true }),
    solanaAccount(params.mint),
    solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    solanaAccount(params.systemProgram ?? SYS_PROGRAM_ID),
    solanaAccount(params.rentSysvar ?? SYSVAR_RENT_ID),
  ];
  const proof = resolverProofAccount(
    params.args.resolver,
    params.witnessSetAccount,
    params.pythPriceAccount,
  );
  if (proof !== undefined) keys.push(solanaAccount(proof));
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeOpenBetInstruction({ name: "CreatePool", ...params.args }),
  };
}

export function buildPlaceBetInstruction(params: {
  programId: string;
  bettor: string;
  poolPda: string;
  positionPda: string;
  vaultPda: string;
  mint: string;
  bettorTokenAccount: string;
  gateSignerAccount?: string;
  instructionsSysvar?: string;
  tokenProgram?: string;
  systemProgram?: string;
  args: {
    outcomeId: number;
    amount: bigint;
    expectedUserTotalBefore: bigint | null;
    gateDeadline: bigint;
    ed25519IxIndex: number | null;
  };
}): SolanaInstruction {
  const keys = [
    solanaAccount(params.bettor, { isSigner: true, isWritable: true }),
    solanaAccount(params.poolPda, { isWritable: true }),
    solanaAccount(params.positionPda, { isWritable: true }),
    solanaAccount(params.vaultPda, { isWritable: true }),
    solanaAccount(params.mint),
    solanaAccount(params.bettorTokenAccount, { isWritable: true }),
    solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    solanaAccount(params.systemProgram ?? SYS_PROGRAM_ID),
  ];
  if (params.gateSignerAccount !== undefined) {
    keys.push(solanaAccount(params.gateSignerAccount, { isSigner: true }));
  } else if (params.args.ed25519IxIndex !== null || params.instructionsSysvar !== undefined) {
    keys.push(solanaAccount(params.instructionsSysvar ?? SYSVAR_INSTRUCTIONS_ID));
  }
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeOpenBetInstruction({
      name: "PlaceBet",
      outcomeId: params.args.outcomeId,
      amount: params.args.amount,
      expectedUserTotalBefore: params.args.expectedUserTotalBefore,
      gateDeadline: params.args.gateDeadline,
      ed25519IxIndex: params.args.ed25519IxIndex,
    }),
  };
}

export function buildVoidUnmatchedPoolInstruction(params: {
  programId: string;
  poolPda: string;
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [solanaAccount(params.poolPda, { isWritable: true })],
    data: encodeOpenBetInstruction({ name: "VoidUnmatchedPool" }),
  };
}

export function buildResolvePoolInstruction(params: {
  programId: string;
  poolPda: string;
  proofAccount: string;
  args: { outcomeOrFlag: number };
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.poolPda, { isWritable: true }),
      solanaAccount(params.proofAccount),
    ],
    data: encodeOpenBetInstruction({ name: "ResolvePool", outcomeOrFlag: params.args.outcomeOrFlag }),
  };
}

export function buildTriggerTimeoutVoidPoolInstruction(params: {
  programId: string;
  poolPda: string;
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [solanaAccount(params.poolPda, { isWritable: true })],
    data: encodeOpenBetInstruction({ name: "TriggerTimeoutVoidPool" }),
  };
}

export function buildClaimPoolInstruction(params: {
  programId: string;
  bettor: string;
  poolPda: string;
  positionPda: string;
  vaultAuthPda: string;
  vaultPda: string;
  mint: string;
  recipientTokenAccount: string;
  tokenProgram?: string;
}): SolanaInstruction {
  requireRecipientNotVault(params.recipientTokenAccount, params.vaultPda);
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.bettor, { isSigner: true }),
      solanaAccount(params.poolPda, { isWritable: true }),
      solanaAccount(params.positionPda, { isWritable: true }),
      solanaAccount(params.vaultAuthPda),
      solanaAccount(params.vaultPda, { isWritable: true }),
      solanaAccount(params.mint),
      solanaAccount(params.recipientTokenAccount, { isWritable: true }),
      solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    ],
    data: encodeOpenBetInstruction({ name: "ClaimPool" }),
  };
}

export function buildCloseClaimedPositionInstruction(params: {
  programId: string;
  bettor: string;
  poolPda: string;
  positionPda: string;
  destinationLamports: string;
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.bettor, { isSigner: true }),
      solanaAccount(params.poolPda),
      solanaAccount(params.positionPda, { isWritable: true }),
      solanaAccount(params.destinationLamports, { isWritable: true }),
    ],
    data: encodeOpenBetInstruction({ name: "CloseClaimedPosition" }),
  };
}

export function buildCloseVoteTallyInstruction(params: {
  programId: string;
  payer: string;
  marketPda: string;
  tallyPda: string;
  destinationLamports: string;
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.payer, { isSigner: true }),
      solanaAccount(params.marketPda),
      solanaAccount(params.tallyPda, { isWritable: true }),
      solanaAccount(params.destinationLamports, { isWritable: true }),
    ],
    data: encodeOpenBetInstruction({ name: "CloseVoteTally" }),
  };
}

export function buildProposeOptimisticOutcomeInstruction(params: {
  programId: string;
  proposer: string;
  marketPda: string;
  optimisticStatePda: string;
  optimisticAuthPda: string;
  optimisticVaultPda: string;
  mint: string;
  proposerTokenAccount: string;
  tokenProgram?: string;
  systemProgram?: string;
  rentSysvar?: string;
  args: { marketKind: MarketKind; outcome: number };
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.proposer, { isSigner: true, isWritable: true }),
      solanaAccount(params.marketPda),
      solanaAccount(params.optimisticStatePda, { isWritable: true }),
      solanaAccount(params.optimisticAuthPda),
      solanaAccount(params.optimisticVaultPda, { isWritable: true }),
      solanaAccount(params.mint),
      solanaAccount(params.proposerTokenAccount, { isWritable: true }),
      solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
      solanaAccount(params.systemProgram ?? SYS_PROGRAM_ID),
      solanaAccount(params.rentSysvar ?? SYSVAR_RENT_ID),
    ],
    data: encodeOpenBetInstruction({
      name: "ProposeOptimisticOutcome",
      marketKind: params.args.marketKind,
      outcome: params.args.outcome,
    }),
  };
}

export function buildChallengeOptimisticOutcomeInstruction(params: {
  programId: string;
  challenger: string;
  marketPda: string;
  optimisticStatePda: string;
  optimisticVaultPda: string;
  mint: string;
  challengerTokenAccount: string;
  tokenProgram?: string;
  args: { marketKind: MarketKind };
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.challenger, { isSigner: true, isWritable: true }),
      solanaAccount(params.marketPda),
      solanaAccount(params.optimisticStatePda, { isWritable: true }),
      solanaAccount(params.optimisticVaultPda, { isWritable: true }),
      solanaAccount(params.mint),
      solanaAccount(params.challengerTokenAccount, { isWritable: true }),
      solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    ],
    data: encodeOpenBetInstruction({
      name: "ChallengeOptimisticOutcome",
      marketKind: params.args.marketKind,
    }),
  };
}

export function buildRecordArbitrateVotesInstruction(params: {
  programId: string;
  payer: string;
  marketPda: string;
  optimisticStatePda: string;
  optimisticTallyPda: string;
  systemProgram?: string;
  witnessSetAccount?: string;
  instructionsSysvar?: string;
  directArbiterSigners?: readonly string[];
  positionProofAccounts?: readonly string[];
  orderFillProofAccounts?: readonly string[];
  orderFillProofs?: readonly string[];
  args: {
    marketKind: MarketKind;
    rulingOutcome: number;
    refundBothBonds: boolean;
    ed25519IxIndex: number | null;
  };
}): SolanaInstruction {
  const keys = [
    solanaAccount(params.payer, { isSigner: true, isWritable: true }),
    solanaAccount(params.marketPda),
    solanaAccount(params.optimisticStatePda),
    solanaAccount(params.optimisticTallyPda, { isWritable: true }),
    solanaAccount(params.systemProgram ?? SYS_PROGRAM_ID),
  ];
  if (params.witnessSetAccount !== undefined) {
    keys.push(solanaAccount(params.witnessSetAccount));
  }
  if (params.args.ed25519IxIndex !== null || params.instructionsSysvar !== undefined) {
    keys.push(solanaAccount(params.instructionsSysvar ?? SYSVAR_INSTRUCTIONS_ID));
  }
  for (const signer of params.directArbiterSigners ?? []) {
    keys.push(solanaAccount(signer, { isSigner: true }));
  }
  for (const proof of params.positionProofAccounts ?? []) {
    keys.push(solanaAccount(proof));
  }
  for (const proof of params.orderFillProofAccounts ?? params.orderFillProofs ?? []) {
    keys.push(solanaAccount(proof));
  }
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeOpenBetInstruction({
      name: "RecordArbitrateVotes",
      marketKind: params.args.marketKind,
      rulingOutcome: params.args.rulingOutcome,
      refundBothBonds: params.args.refundBothBonds,
      ed25519IxIndex: params.args.ed25519IxIndex,
    }),
  };
}

export function buildArbitrateOptimisticOutcomeInstruction(params: {
  programId: string;
  marketPda: string;
  optimisticStatePda: string;
  optimisticTallyPda: string;
  args: { marketKind: MarketKind; rulingOutcome: number; refundBothBonds: boolean };
}): SolanaInstruction {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.marketPda),
      solanaAccount(params.optimisticStatePda, { isWritable: true }),
      solanaAccount(params.optimisticTallyPda),
    ],
    data: encodeOpenBetInstruction({
      name: "ArbitrateOptimisticOutcome",
      marketKind: params.args.marketKind,
      rulingOutcome: params.args.rulingOutcome,
      refundBothBonds: params.args.refundBothBonds,
    }),
  };
}

export function buildClaimOptimisticBondInstruction(params: {
  programId: string;
  claimant: string;
  marketPda: string;
  optimisticStatePda: string;
  optimisticAuthPda: string;
  optimisticVaultPda: string;
  mint: string;
  recipientTokenAccount: string;
  tokenProgram?: string;
  args: { marketKind: MarketKind };
}): SolanaInstruction {
  requireRecipientNotVault(params.recipientTokenAccount, params.optimisticVaultPda);
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(params.claimant, { isSigner: true }),
      solanaAccount(params.marketPda),
      solanaAccount(params.optimisticStatePda, { isWritable: true }),
      solanaAccount(params.optimisticAuthPda),
      solanaAccount(params.optimisticVaultPda, { isWritable: true }),
      solanaAccount(params.mint),
      solanaAccount(params.recipientTokenAccount, { isWritable: true }),
      solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    ],
    data: encodeOpenBetInstruction({
      name: "ClaimOptimisticBond",
      marketKind: params.args.marketKind,
    }),
  };
}

export function buildCloseOptimisticStateInstruction(params: {
  programId: string;
  proposer?: string;
  caller?: string;
  marketPda: string;
  optimisticStatePda: string;
  optimisticAuthPda: string;
  optimisticVaultPda: string;
  mint: string;
  dustRecipientTokenAccount: string;
  destinationLamports?: string;
  destination?: string;
  tokenProgram?: string;
  args: { marketKind: MarketKind };
}): SolanaInstruction {
  const vault = requirePubkey(params.optimisticVaultPda, "optimisticVaultPda");
  const state = requirePubkey(params.optimisticStatePda, "optimisticStatePda");
  const callerRaw = params.caller ?? params.proposer;
  if (callerRaw === undefined) {
    throw new SolanaCodecError("CloseOptimisticState requires caller (or proposer)");
  }
  const caller = requirePubkey(callerRaw, "caller");
  const destinationRaw = params.destination ?? params.destinationLamports;
  if (destinationRaw === undefined) {
    throw new SolanaCodecError("CloseOptimisticState requires destination (or destinationLamports)");
  }
  if (requirePubkey(params.dustRecipientTokenAccount, "dustRecipientTokenAccount") === vault) {
    throw new SolanaCodecError(
      "dustRecipientTokenAccount must not equal optimisticVaultPda (self-vault dust payout)",
    );
  }
  const destination = requirePubkey(destinationRaw, "destinationLamports");
  if (destination === vault || destination === state) {
    throw new SolanaCodecError(
      "destinationLamports (destination) must not equal optimisticVaultPda or optimisticStatePda",
    );
  }
  if (
    params.proposer !== undefined &&
    caller !== requirePubkey(params.proposer, "proposer") &&
    destination !== requirePubkey(params.proposer, "proposer")
  ) {
    throw new SolanaCodecError(
      "When caller != state.proposer, destination must equal state.proposer",
    );
  }
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(caller, { isSigner: true }),
      solanaAccount(params.marketPda),
      solanaAccount(params.optimisticStatePda, { isWritable: true }),
      solanaAccount(params.optimisticAuthPda),
      solanaAccount(params.optimisticVaultPda, { isWritable: true }),
      solanaAccount(params.mint),
      solanaAccount(params.dustRecipientTokenAccount, { isWritable: true }),
      solanaAccount(destination, { isWritable: true }),
      solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    ],
    data: encodeOpenBetInstruction({
      name: "CloseOptimisticState",
      marketKind: params.args.marketKind,
    }),
  };
}

export function buildCloseOptimisticTallyInstruction(params: {
  programId: string;
  payer: string;
  marketPda: string;
  optimisticTallyPda: string;
  optimisticStatePda?: string;
  destinationLamports: string;
  args: { marketKind: MarketKind; rulingOutcome: number; refundBothBonds: boolean };
}): SolanaInstruction {
  const tally = requirePubkey(params.optimisticTallyPda, "optimisticTallyPda");
  const hasState = params.optimisticStatePda !== undefined;
  if (hasState && requirePubkey(params.optimisticStatePda, "optimisticStatePda") === tally) {
    throw new SolanaCodecError(
      "optimisticStatePda must not equal optimisticTallyPda (ambiguous CloseOptimisticTally account layout)",
    );
  }
  const keys = [
    solanaAccount(params.payer, { isSigner: true }),
    solanaAccount(params.marketPda),
  ];
  if (hasState) {
    keys.push(solanaAccount(params.optimisticStatePda as string));
  }
  keys.push(
    solanaAccount(params.optimisticTallyPda, { isWritable: true }),
    solanaAccount(params.destinationLamports, { isWritable: true }),
  );
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeOpenBetInstruction({
      name: "CloseOptimisticTally",
      marketKind: params.args.marketKind,
      rulingOutcome: params.args.rulingOutcome,
      refundBothBonds: params.args.refundBothBonds,
    }),
  };
}

function requireParam<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) {
    throw new SolanaCodecError(`${label} is required`);
  }
  return value;
}

function optionalOptimisticStateAccount(
  explicit: string | null | undefined,
  alias: string | null | undefined,
): string | undefined {
  const value = explicit ?? alias;
  if (value === undefined || value === null || value === "") return undefined;
  return value;
}

function validateCloseMarketAccounts(
  vaultPda: string,
  marketPda: string,
  dustRecipient: string,
  destination: string,
): void {
  const vault = requirePubkey(vaultPda, "vaultPda");
  const market = requirePubkey(marketPda, "marketPda");
  if (requirePubkey(dustRecipient, "dustRecipientTokenAccount") === vault) {
    throw new SolanaCodecError(
      "dustRecipientTokenAccount must not equal vaultPda (self-vault dust payout)",
    );
  }
  const destinationKey = requirePubkey(destination, "destinationLamports");
  if (destinationKey === vault || destinationKey === market) {
    throw new SolanaCodecError(
      "destinationLamports (destination) must not equal vaultPda or the market PDA",
    );
  }
}

export function buildCloseBetInstruction(params: {
  programId: string;
  maker: string;
  betPda?: string;
  bet?: string;
  vaultAuthPda?: string;
  vaultAuth?: string;
  vaultPda?: string;
  vault?: string;
  mint: string;
  dustRecipientTokenAccount?: string;
  dustRecipient?: string;
  destinationLamports?: string;
  destination?: string;
  tokenProgram?: string;
  optimisticStatePda?: string | null;
  optimisticState?: string | null;
}): SolanaInstruction {
  const betPda = requirePubkey(requireParam(params.betPda ?? params.bet, "betPda"), "betPda");
  const vaultAuthPda = requirePubkey(
    requireParam(params.vaultAuthPda ?? params.vaultAuth, "vaultAuthPda"),
    "vaultAuthPda",
  );
  const vaultPda = requirePubkey(requireParam(params.vaultPda ?? params.vault, "vaultPda"), "vaultPda");
  const dust = requirePubkey(
    requireParam(
      params.dustRecipientTokenAccount ?? params.dustRecipient,
      "dustRecipientTokenAccount",
    ),
    "dustRecipientTokenAccount",
  );
  const destination = requirePubkey(
    requireParam(params.destinationLamports ?? params.destination, "destinationLamports"),
    "destinationLamports",
  );
  validateCloseMarketAccounts(vaultPda, betPda, dust, destination);
  const keys = [
    solanaAccount(requirePubkey(params.maker, "maker"), { isSigner: true }),
    solanaAccount(betPda, { isWritable: true }),
    solanaAccount(vaultAuthPda),
    solanaAccount(vaultPda, { isWritable: true }),
    solanaAccount(requirePubkey(params.mint, "mint")),
    solanaAccount(dust, { isWritable: true }),
    solanaAccount(destination, { isWritable: true }),
    solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
  ];
  const optimisticState = optionalOptimisticStateAccount(
    params.optimisticStatePda,
    params.optimisticState,
  );
  if (optimisticState !== undefined) keys.push(solanaAccount(optimisticState));
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeCloseBetData(),
  };
}

export function buildClosePoolInstruction(params: {
  programId: string;
  creator: string;
  poolPda?: string;
  pool?: string;
  vaultAuthPda?: string;
  vaultAuth?: string;
  vaultPda?: string;
  vault?: string;
  mint: string;
  dustRecipientTokenAccount?: string;
  dustRecipient?: string;
  destinationLamports?: string;
  destination?: string;
  tokenProgram?: string;
  optimisticStatePda?: string | null;
  optimisticState?: string | null;
}): SolanaInstruction {
  const poolPda = requirePubkey(requireParam(params.poolPda ?? params.pool, "poolPda"), "poolPda");
  const vaultAuthPda = requirePubkey(
    requireParam(params.vaultAuthPda ?? params.vaultAuth, "vaultAuthPda"),
    "vaultAuthPda",
  );
  const vaultPda = requirePubkey(requireParam(params.vaultPda ?? params.vault, "vaultPda"), "vaultPda");
  const dust = requirePubkey(
    requireParam(
      params.dustRecipientTokenAccount ?? params.dustRecipient,
      "dustRecipientTokenAccount",
    ),
    "dustRecipientTokenAccount",
  );
  const destination = requirePubkey(
    requireParam(params.destinationLamports ?? params.destination, "destinationLamports"),
    "destinationLamports",
  );
  validateCloseMarketAccounts(vaultPda, poolPda, dust, destination);
  const keys = [
    solanaAccount(requirePubkey(params.creator, "creator"), { isSigner: true }),
    solanaAccount(poolPda, { isWritable: true }),
    solanaAccount(vaultAuthPda),
    solanaAccount(vaultPda, { isWritable: true }),
    solanaAccount(requirePubkey(params.mint, "mint")),
    solanaAccount(dust, { isWritable: true }),
    solanaAccount(destination, { isWritable: true }),
    solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
  ];
  const optimisticState = optionalOptimisticStateAccount(
    params.optimisticStatePda,
    params.optimisticState,
  );
  if (optimisticState !== undefined) keys.push(solanaAccount(optimisticState));
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeClosePoolData(),
  };
}

export interface BuildCreateOrderInstructionParams extends Partial<CreateOrderDataInput> {
  programId: string;
  maker: string;
  orderPda?: string;
  order?: string;
  vaultAuthPda?: string;
  vaultAuth?: string;
  vaultPda?: string;
  vault?: string;
  mint: string;
  makerTokenAccount: string;
  tokenProgram?: string;
  systemProgram?: string;
  rentSysvar?: string;
  witnessSetAccount?: string;
  witnessSet?: string;
  pythPriceAccount?: string;
  pythPriceUpdate?: string;
  args?: CreateOrderDataInput;
}

function createOrderPayloadFromParams(
  params: BuildCreateOrderInstructionParams,
): CreateOrderDataInput {
  if (params.args !== undefined) return params.args;
  return {
    orderSeed: requireParam(params.orderSeed, "orderSeed"),
    gateSigner: requireParam(params.gateSigner, "gateSigner"),
    totalMakerStake: requireParam(params.totalMakerStake, "totalMakerStake"),
    totalTakerStake: requireParam(params.totalTakerStake, "totalTakerStake"),
    minFillAmount: requireParam(params.minFillAmount, "minFillAmount"),
    maxFillPerUser: requireParam(params.maxFillPerUser, "maxFillPerUser"),
    fillCloseTime: requireParam(params.fillCloseTime, "fillCloseTime"),
    expiry: requireParam(params.expiry, "expiry"),
    resolveDeadline: requireParam(params.resolveDeadline, "resolveDeadline"),
    termsHash: requireParam(params.termsHash, "termsHash"),
    resolver: requireParam(params.resolver, "resolver"),
  };
}

export function buildCreateOrderInstruction(
  params: BuildCreateOrderInstructionParams,
): SolanaInstruction {
  const payload = createOrderPayloadFromParams(params);
  const orderPda = requirePubkey(requireParam(params.orderPda ?? params.order, "orderPda"), "orderPda");
  const vaultAuthPda = requirePubkey(
    requireParam(params.vaultAuthPda ?? params.vaultAuth, "vaultAuthPda"),
    "vaultAuthPda",
  );
  const vaultPda = requirePubkey(requireParam(params.vaultPda ?? params.vault, "vaultPda"), "vaultPda");
  const keys = [
    solanaAccount(requirePubkey(params.maker, "maker"), { isSigner: true, isWritable: true }),
    solanaAccount(orderPda, { isWritable: true }),
    solanaAccount(vaultAuthPda),
    solanaAccount(vaultPda, { isWritable: true }),
    solanaAccount(requirePubkey(params.mint, "mint")),
    solanaAccount(requirePubkey(params.makerTokenAccount, "makerTokenAccount"), { isWritable: true }),
    solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    solanaAccount(params.systemProgram ?? SYS_PROGRAM_ID),
    solanaAccount(params.rentSysvar ?? SYSVAR_RENT_ID),
  ];
  const proof = resolverProofAccount(
    payload.resolver,
    params.witnessSetAccount ?? params.witnessSet,
    params.pythPriceAccount ?? params.pythPriceUpdate,
  );
  if (proof !== undefined) keys.push(solanaAccount(proof));
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeCreateOrderData(payload),
  };
}

export interface BuildFillOrderInstructionParams extends Partial<FillOrderDataInput> {
  programId: string;
  filler: string;
  orderPda?: string;
  order?: string;
  orderFillPda?: string;
  orderFill?: string;
  vaultPda?: string;
  vault?: string;
  mint: string;
  fillerTokenAccount: string;
  tokenProgram?: string;
  systemProgram?: string;
  instructionsSysvar?: string;
  gateSigner?: string;
  gateSignerAccount?: string;
  args?: FillOrderDataInput;
}

function fillOrderPayloadFromParams(params: BuildFillOrderInstructionParams): FillOrderDataInput {
  if (params.args !== undefined) return params.args;
  return {
    amount: requireParam(params.amount, "amount"),
    expectedUserFillBefore: params.expectedUserFillBefore ?? null,
    gateDeadline: params.gateDeadline ?? 0n,
    ed25519IxIndex: params.ed25519IxIndex ?? null,
  };
}

export function buildFillOrderInstruction(
  params: BuildFillOrderInstructionParams,
): SolanaInstruction {
  const payload = fillOrderPayloadFromParams(params);
  const orderPda = requirePubkey(requireParam(params.orderPda ?? params.order, "orderPda"), "orderPda");
  const orderFillPda = requirePubkey(
    requireParam(params.orderFillPda ?? params.orderFill, "orderFillPda"),
    "orderFillPda",
  );
  const vaultPda = requirePubkey(requireParam(params.vaultPda ?? params.vault, "vaultPda"), "vaultPda");
  const keys = [
    solanaAccount(requirePubkey(params.filler, "filler"), { isSigner: true, isWritable: true }),
    solanaAccount(orderPda, { isWritable: true }),
    solanaAccount(orderFillPda, { isWritable: true }),
    solanaAccount(vaultPda, { isWritable: true }),
    solanaAccount(requirePubkey(params.mint, "mint")),
    solanaAccount(requirePubkey(params.fillerTokenAccount, "fillerTokenAccount"), {
      isWritable: true,
    }),
    solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    solanaAccount(params.systemProgram ?? SYS_PROGRAM_ID),
  ];
  const gateSigner = params.gateSignerAccount ?? params.gateSigner;
  if (gateSigner !== undefined) {
    keys.push(solanaAccount(gateSigner, { isSigner: true }));
  } else if ((payload.ed25519IxIndex ?? null) !== null || params.instructionsSysvar !== undefined) {
    keys.push(solanaAccount(params.instructionsSysvar ?? SYSVAR_INSTRUCTIONS_ID));
  }
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeFillOrderData(payload),
  };
}

export function buildCancelOrderInstruction(params: {
  programId: string;
  maker: string;
  orderPda?: string;
  order?: string;
  vaultAuthPda?: string;
  vaultAuth?: string;
  vaultPda?: string;
  vault?: string;
  mint: string;
  recipientTokenAccount: string;
  tokenProgram?: string;
}): SolanaInstruction {
  const orderPda = requirePubkey(requireParam(params.orderPda ?? params.order, "orderPda"), "orderPda");
  const vaultAuthPda = requirePubkey(
    requireParam(params.vaultAuthPda ?? params.vaultAuth, "vaultAuthPda"),
    "vaultAuthPda",
  );
  const vaultPda = requirePubkey(requireParam(params.vaultPda ?? params.vault, "vaultPda"), "vaultPda");
  requireRecipientNotVault(params.recipientTokenAccount, vaultPda);
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(requirePubkey(params.maker, "maker"), { isSigner: true }),
      solanaAccount(orderPda, { isWritable: true }),
      solanaAccount(vaultAuthPda),
      solanaAccount(vaultPda, { isWritable: true }),
      solanaAccount(requirePubkey(params.mint, "mint")),
      solanaAccount(requirePubkey(params.recipientTokenAccount, "recipientTokenAccount"), {
        isWritable: true,
      }),
      solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    ],
    data: encodeCancelOrderData(),
  };
}

export function buildVoidUnmatchedOrderInstruction(params: {
  programId: string;
  orderPda?: string;
  order?: string;
}): SolanaInstruction {
  const orderPda = requirePubkey(requireParam(params.orderPda ?? params.order, "orderPda"), "orderPda");
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [solanaAccount(orderPda, { isWritable: true })],
    data: encodeVoidUnmatchedOrderData(),
  };
}

export function buildWithdrawUnmatchedOrderInstruction(params: {
  programId: string;
  maker: string;
  orderPda?: string;
  order?: string;
  vaultAuthPda?: string;
  vaultAuth?: string;
  vaultPda?: string;
  vault?: string;
  mint: string;
  recipientTokenAccount: string;
  tokenProgram?: string;
}): SolanaInstruction {
  const orderPda = requirePubkey(requireParam(params.orderPda ?? params.order, "orderPda"), "orderPda");
  const vaultAuthPda = requirePubkey(
    requireParam(params.vaultAuthPda ?? params.vaultAuth, "vaultAuthPda"),
    "vaultAuthPda",
  );
  const vaultPda = requirePubkey(requireParam(params.vaultPda ?? params.vault, "vaultPda"), "vaultPda");
  requireRecipientNotVault(params.recipientTokenAccount, vaultPda);
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(requirePubkey(params.maker, "maker"), { isSigner: true }),
      solanaAccount(orderPda, { isWritable: true }),
      solanaAccount(vaultAuthPda),
      solanaAccount(vaultPda, { isWritable: true }),
      solanaAccount(requirePubkey(params.mint, "mint")),
      solanaAccount(requirePubkey(params.recipientTokenAccount, "recipientTokenAccount"), {
        isWritable: true,
      }),
      solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    ],
    data: encodeWithdrawUnmatchedOrderData(),
  };
}

export function buildResolveOrderInstruction(params: {
  programId: string;
  orderPda?: string;
  order?: string;
  proofAccount?: string;
  proof?: string;
  args?: { readonly outcomeOrFlag: number };
  outcomeOrFlag?: number;
}): SolanaInstruction {
  const orderPda = requirePubkey(requireParam(params.orderPda ?? params.order, "orderPda"), "orderPda");
  const proof = requirePubkey(
    requireParam(params.proofAccount ?? params.proof, "proofAccount"),
    "proofAccount",
  );
  const outcomeOrFlag = requireParam(
    params.args?.outcomeOrFlag ?? params.outcomeOrFlag,
    "ResolveOrder.outcomeOrFlag",
  );
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [solanaAccount(orderPda, { isWritable: true }), solanaAccount(proof)],
    data: encodeResolveOrderData(outcomeOrFlag),
  };
}

export function buildTriggerTimeoutVoidOrderInstruction(params: {
  programId: string;
  orderPda?: string;
  order?: string;
}): SolanaInstruction {
  const orderPda = requirePubkey(requireParam(params.orderPda ?? params.order, "orderPda"), "orderPda");
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [solanaAccount(orderPda, { isWritable: true })],
    data: encodeTriggerTimeoutVoidOrderData(),
  };
}

export function buildClaimOrderInstruction(params: {
  programId: string;
  claimant: string;
  orderPda?: string;
  order?: string;
  vaultAuthPda?: string;
  vaultAuth?: string;
  vaultPda?: string;
  vault?: string;
  mint: string;
  recipientTokenAccount: string;
  tokenProgram?: string;
  orderFillPda?: string;
  orderFill?: string;
}): SolanaInstruction {
  const orderPda = requirePubkey(requireParam(params.orderPda ?? params.order, "orderPda"), "orderPda");
  const vaultAuthPda = requirePubkey(
    requireParam(params.vaultAuthPda ?? params.vaultAuth, "vaultAuthPda"),
    "vaultAuthPda",
  );
  const vaultPda = requirePubkey(requireParam(params.vaultPda ?? params.vault, "vaultPda"), "vaultPda");
  requireRecipientNotVault(params.recipientTokenAccount, vaultPda);
  const keys = [
    solanaAccount(requirePubkey(params.claimant, "claimant"), { isSigner: true }),
    solanaAccount(orderPda, { isWritable: true }),
    solanaAccount(vaultAuthPda),
    solanaAccount(vaultPda, { isWritable: true }),
    solanaAccount(requirePubkey(params.mint, "mint")),
    solanaAccount(requirePubkey(params.recipientTokenAccount, "recipientTokenAccount"), {
      isWritable: true,
    }),
    solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
  ];
  const orderFill = params.orderFillPda ?? params.orderFill;
  if (orderFill !== undefined) {
    keys.push(solanaAccount(orderFill, { isWritable: true }));
  }
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeClaimOrderData(),
  };
}

export function buildCloseOrderInstruction(params: {
  programId: string;
  maker: string;
  orderPda?: string;
  order?: string;
  vaultAuthPda?: string;
  vaultAuth?: string;
  vaultPda?: string;
  vault?: string;
  mint: string;
  dustRecipientTokenAccount?: string;
  dustRecipient?: string;
  destinationLamports?: string;
  destination?: string;
  tokenProgram?: string;
  optimisticStatePda?: string | null;
  optimisticState?: string | null;
}): SolanaInstruction {
  const orderPda = requirePubkey(requireParam(params.orderPda ?? params.order, "orderPda"), "orderPda");
  const vaultAuthPda = requirePubkey(
    requireParam(params.vaultAuthPda ?? params.vaultAuth, "vaultAuthPda"),
    "vaultAuthPda",
  );
  const vaultPda = requirePubkey(requireParam(params.vaultPda ?? params.vault, "vaultPda"), "vaultPda");
  const dust = requirePubkey(
    requireParam(
      params.dustRecipientTokenAccount ?? params.dustRecipient,
      "dustRecipientTokenAccount",
    ),
    "dustRecipientTokenAccount",
  );
  const destination = requirePubkey(
    requireParam(params.destinationLamports ?? params.destination, "destinationLamports"),
    "destinationLamports",
  );
  validateCloseMarketAccounts(vaultPda, orderPda, dust, destination);
  const keys = [
    solanaAccount(requirePubkey(params.maker, "maker"), { isSigner: true }),
    solanaAccount(orderPda, { isWritable: true }),
    solanaAccount(vaultAuthPda),
    solanaAccount(vaultPda, { isWritable: true }),
    solanaAccount(requirePubkey(params.mint, "mint")),
    solanaAccount(dust, { isWritable: true }),
    solanaAccount(destination, { isWritable: true }),
    solanaAccount(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
  ];
  const optimisticState = optionalOptimisticStateAccount(
    params.optimisticStatePda,
    params.optimisticState,
  );
  if (optimisticState !== undefined) keys.push(solanaAccount(optimisticState));
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeCloseOrderData(),
  };
}

export function buildCloseOrderFillInstruction(params: {
  programId: string;
  filler: string;
  orderPda?: string;
  order?: string;
  orderFillPda?: string;
  orderFill?: string;
  destinationLamports?: string;
  destination?: string;
}): SolanaInstruction {
  const orderPda = requirePubkey(requireParam(params.orderPda ?? params.order, "orderPda"), "orderPda");
  const orderFillPda = requirePubkey(
    requireParam(params.orderFillPda ?? params.orderFill, "orderFillPda"),
    "orderFillPda",
  );
  const destination = requirePubkey(
    requireParam(params.destinationLamports ?? params.destination, "destinationLamports"),
    "destinationLamports",
  );
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      solanaAccount(requirePubkey(params.filler, "filler"), { isSigner: true }),
      solanaAccount(orderPda),
      solanaAccount(orderFillPda, { isWritable: true }),
      solanaAccount(destination, { isWritable: true }),
    ],
    data: encodeCloseOrderFillData(),
  };
}

/* -------------------------------------------------------------------------- */
/* Canonical printable UTF-8 messages (SPEC §3)                               */
/* -------------------------------------------------------------------------- */

function assertPrintableEnvelope(message: string, label: string): string {
  if (!isPrintableAscii(message) || message.includes("\u0000") || message.endsWith("\n")) {
    throw new SolanaCodecError(`${label} must be printable ASCII UTF-8 without a trailing newline`);
  }
  return message;
}

function parseDecimal(value: string, label: string, signed: boolean): bigint {
  const pattern = signed ? /^-?\d+$/ : /^\d+$/;
  if (!pattern.test(value)) {
    throw new SolanaCodecError(`${label} is not a valid ${signed ? "signed" : "unsigned"} decimal integer: ${value}`);
  }
  return BigInt(value);
}

function parseOutcomeField(value: string, label: string, max: number): number {
  if (!/^\d+$/.test(value)) {
    throw new SolanaCodecError(`${label} must be a non-negative decimal integer, got: ${value}`);
  }
  return requireOutcome(Number(value), label, max);
}

export interface SolanaMutualResolveMessage {
  readonly programId: string;
  readonly betPda: string;
  readonly createdSlot: bigint;
  readonly outcome: number;
  readonly deadline: bigint;
}

export function formatSolanaMutualResolveMessage(message: SolanaMutualResolveMessage): string {
  const programId = requireNonDefaultPubkey(message.programId, "MutualResolve.program");
  const betPda = requireNonDefaultPubkey(message.betPda, "MutualResolve.bet");
  const outcome = requireOutcome(message.outcome, "MutualResolve.outcome", 2);
  const createdSlot = requireU64(message.createdSlot, "MutualResolve.slot");
  const deadline = requireI64(message.deadline, "MutualResolve.deadline");
  return assertPrintableEnvelope(
    [
      "OpenBet Solana v1 - MutualResolve",
      `program: ${programId}`,
      `bet: ${betPda}`,
      `slot: ${createdSlot.toString()}`,
      `outcome: ${outcome}`,
      `deadline: ${deadline.toString()}`,
    ].join("\n"),
    "MutualResolve message",
  );
}

export function parseSolanaMutualResolveMessage(message: string): SolanaMutualResolveMessage {
  const lines = message.split("\n");
  if (lines.length !== 6 || lines[0] !== "OpenBet Solana v1 - MutualResolve") {
    throw new SolanaCodecError("Not a canonical MutualResolve message");
  }
  const field = (index: number, prefix: string): string => {
    if (!lines[index].startsWith(prefix)) {
      throw new SolanaCodecError(`MutualResolve message line ${index + 1} must start with "${prefix}"`);
    }
    return lines[index].slice(prefix.length);
  };
  return {
    programId: requireNonDefaultPubkey(field(1, "program: "), "MutualResolve.program"),
    betPda: requireNonDefaultPubkey(field(2, "bet: "), "MutualResolve.bet"),
    createdSlot: requireU64(parseDecimal(field(3, "slot: "), "MutualResolve.slot", false), "MutualResolve.slot"),
    outcome: parseOutcomeField(field(4, "outcome: "), "MutualResolve.outcome", 2),
    deadline: requireI64(parseDecimal(field(5, "deadline: "), "MutualResolve.deadline", true), "MutualResolve.deadline"),
  };
}

export interface SolanaPoolInviteMessage {
  readonly programId: string;
  readonly poolPda: string;
  readonly createdSlot: bigint;
  readonly bettor: string;
  readonly deadline: bigint;
}

export function formatSolanaPoolInviteMessage(message: SolanaPoolInviteMessage): string {
  const programId = requireNonDefaultPubkey(message.programId, "PoolInvite.program");
  const poolPda = requireNonDefaultPubkey(message.poolPda, "PoolInvite.pool");
  const bettor = requireNonDefaultPubkey(message.bettor, "PoolInvite.bettor");
  const createdSlot = requireU64(message.createdSlot, "PoolInvite.slot");
  const deadline = requireI64(message.deadline, "PoolInvite.deadline");
  return assertPrintableEnvelope(
    [
      "OpenBet Solana v1 - PoolInvite",
      `program: ${programId}`,
      `pool: ${poolPda}`,
      `slot: ${createdSlot.toString()}`,
      `bettor: ${bettor}`,
      `deadline: ${deadline.toString()}`,
    ].join("\n"),
    "PoolInvite message",
  );
}

export function parseSolanaPoolInviteMessage(message: string): SolanaPoolInviteMessage {
  const lines = message.split("\n");
  if (lines.length !== 6 || lines[0] !== "OpenBet Solana v1 - PoolInvite") {
    throw new SolanaCodecError("Not a canonical PoolInvite message");
  }
  const field = (index: number, prefix: string): string => {
    if (!lines[index].startsWith(prefix)) {
      throw new SolanaCodecError(`PoolInvite message line ${index + 1} must start with "${prefix}"`);
    }
    return lines[index].slice(prefix.length);
  };
  return {
    programId: requireNonDefaultPubkey(field(1, "program: "), "PoolInvite.program"),
    poolPda: requireNonDefaultPubkey(field(2, "pool: "), "PoolInvite.pool"),
    createdSlot: requireU64(parseDecimal(field(3, "slot: "), "PoolInvite.slot", false), "PoolInvite.slot"),
    bettor: requireNonDefaultPubkey(field(4, "bettor: "), "PoolInvite.bettor"),
    deadline: requireI64(parseDecimal(field(5, "deadline: "), "PoolInvite.deadline", true), "PoolInvite.deadline"),
  };
}

export interface SolanaOrderInviteMessage {
  readonly programId: string;
  readonly order: string;
  readonly createdSlot: bigint;
  readonly filler: string;
  readonly deadline: bigint;
}

/** Formats the exact 6-line v1.2 `OrderInvite` envelope for gated orders. */
export function formatSolanaOrderInviteMessage(message: SolanaOrderInviteMessage): string {
  const programId = requireNonDefaultPubkey(message.programId, "OrderInvite.program");
  const order = requireNonDefaultPubkey(message.order, "OrderInvite.order");
  const createdSlot = requireU64(message.createdSlot, "OrderInvite.created_slot");
  const filler = requireNonDefaultPubkey(message.filler, "OrderInvite.filler");
  const deadline = requireI64(message.deadline, "OrderInvite.deadline");
  return assertPrintableEnvelope(
    [
      "OpenBetSolanaOrderInvite",
      `program: ${programId}`,
      `order: ${order}`,
      `created_slot: ${createdSlot.toString()}`,
      `filler: ${filler}`,
      `deadline: ${deadline.toString()}`,
    ].join("\n"),
    "OrderInvite message",
  );
}

export function parseSolanaOrderInviteMessage(message: string): SolanaOrderInviteMessage {
  const lines = message.split("\n");
  if (lines.length !== 6 || lines[0] !== "OpenBetSolanaOrderInvite") {
    throw new SolanaCodecError("Not a canonical OrderInvite message");
  }
  const field = (index: number, prefix: string): string => {
    if (!lines[index].startsWith(prefix)) {
      throw new SolanaCodecError(`OrderInvite message line ${index + 1} must start with "${prefix}"`);
    }
    return lines[index].slice(prefix.length);
  };
  return {
    programId: requireNonDefaultPubkey(field(1, "program: "), "OrderInvite.program"),
    order: requireNonDefaultPubkey(field(2, "order: "), "OrderInvite.order"),
    createdSlot: requireU64(
      parseDecimal(field(3, "created_slot: "), "OrderInvite.created_slot", false),
      "OrderInvite.created_slot",
    ),
    filler: requireNonDefaultPubkey(field(4, "filler: "), "OrderInvite.filler"),
    deadline: requireI64(
      parseDecimal(field(5, "deadline: "), "OrderInvite.deadline", true),
      "OrderInvite.deadline",
    ),
  };
}

export interface SolanaWitnessVoteMessage {
  readonly programId: string;
  readonly kind: "core" | "pool" | "order";
  readonly marketPda: string;
  readonly createdSlot: bigint;
  readonly outcome: number;
}

export function formatSolanaWitnessVoteMessage(message: SolanaWitnessVoteMessage): string {
  if (message.kind !== "core" && message.kind !== "pool" && message.kind !== "order") {
    throw new SolanaCodecError(
      `WitnessVote.kind must be "core", "pool" or "order", got: ${String(message.kind)}`,
    );
  }
  const programId = requireNonDefaultPubkey(message.programId, "WitnessVote.program");
  const marketPda = requireNonDefaultPubkey(message.marketPda, "WitnessVote.market");
  const createdSlot = requireU64(message.createdSlot, "WitnessVote.slot");
  const outcome = requireOutcome(message.outcome, "WitnessVote.outcome", 255);
  return assertPrintableEnvelope(
    [
      "OpenBet Solana v1 - WitnessVote",
      `program: ${programId}`,
      `kind: ${message.kind}`,
      `market: ${marketPda}`,
      `slot: ${createdSlot.toString()}`,
      `outcome: ${outcome}`,
    ].join("\n"),
    "WitnessVote message",
  );
}

export function parseSolanaWitnessVoteMessage(message: string): SolanaWitnessVoteMessage {
  const lines = message.split("\n");
  if (lines.length !== 6 || lines[0] !== "OpenBet Solana v1 - WitnessVote") {
    throw new SolanaCodecError("Not a canonical WitnessVote message");
  }
  const field = (index: number, prefix: string): string => {
    if (!lines[index].startsWith(prefix)) {
      throw new SolanaCodecError(`WitnessVote message line ${index + 1} must start with "${prefix}"`);
    }
    return lines[index].slice(prefix.length);
  };
  const kind = field(2, "kind: ");
  if (kind !== "core" && kind !== "pool" && kind !== "order") {
    throw new SolanaCodecError(`WitnessVote.kind must be "core", "pool" or "order", got: ${kind}`);
  }
  return {
    programId: requireNonDefaultPubkey(field(1, "program: "), "WitnessVote.program"),
    kind,
    marketPda: requireNonDefaultPubkey(field(3, "market: "), "WitnessVote.market"),
    createdSlot: requireU64(parseDecimal(field(4, "slot: "), "WitnessVote.slot", false), "WitnessVote.slot"),
    outcome: parseOutcomeField(field(5, "outcome: "), "WitnessVote.outcome", 255),
  };
}

export type SolanaArbitrateKind = "core" | "pool" | "order";
export type SolanaArbitrateKindInput = SolanaArbitrateKind | MarketKind | 1 | 2 | 3;

export interface SolanaArbitrateVoteMessage {
  readonly programId: string;
  readonly marketKind?: SolanaArbitrateKindInput;
  readonly kind?: SolanaArbitrateKindInput;
  readonly marketPda: string;
  readonly createdSlot: bigint;
  readonly rulingOutcome: number;
  readonly refundBothBonds: boolean;
}

export interface ParsedSolanaArbitrateVoteMessage {
  readonly programId: string;
  readonly marketKind: SolanaArbitrateKind;
  readonly marketPda: string;
  readonly createdSlot: bigint;
  readonly rulingOutcome: number;
  readonly refundBothBonds: boolean;
}

function normalizeArbitrateKind(value: SolanaArbitrateKindInput | undefined): SolanaArbitrateKind {
  if (value === "core" || value === "Core" || value === 1) return "core";
  if (value === "pool" || value === "Pool" || value === 2) return "pool";
  if (value === "order" || value === "Order" || value === 3) return "order";
  throw new SolanaCodecError(
    `ArbitrateVote.marketKind must be "core"/"pool"/"order", "Core"/"Pool"/"Order", 1, 2 or 3, got: ${String(value)}`,
  );
}

/** Formats the exact 7-line `ArbitrateVote` envelope bound to `refund_both_bonds`. */
export function formatSolanaArbitrateVoteMessage(message: SolanaArbitrateVoteMessage): string {
  const kind = normalizeArbitrateKind(message.marketKind ?? message.kind);
  const programId = requireNonDefaultPubkey(message.programId, "ArbitrateVote.program");
  const marketPda = requireNonDefaultPubkey(message.marketPda, "ArbitrateVote.market");
  const createdSlot = requireU64(message.createdSlot, "ArbitrateVote.slot");
  const rulingOutcome = requireOutcome(message.rulingOutcome, "ArbitrateVote.rulingOutcome", 255);
  if (typeof message.refundBothBonds !== "boolean") {
    throw new SolanaCodecError("ArbitrateVote.refundBothBonds must be a boolean");
  }
  return assertPrintableEnvelope(
    [
      "OpenBetSolanaArbitrateVote v1",
      `program: ${programId}`,
      `kind: ${kind}`,
      `market: ${marketPda}`,
      `slot: ${createdSlot.toString()}`,
      `ruling: ${rulingOutcome}`,
      `refund_both_bonds: ${message.refundBothBonds ? 1 : 0}`,
    ].join("\n"),
    "ArbitrateVote message",
  );
}

export function parseSolanaArbitrateVoteMessage(message: string): ParsedSolanaArbitrateVoteMessage {
  const lines = message.split("\n");
  if (lines.length !== 7 || lines[0] !== "OpenBetSolanaArbitrateVote v1") {
    throw new SolanaCodecError("Not a canonical ArbitrateVote message");
  }
  const field = (index: number, prefix: string): string => {
    if (!lines[index].startsWith(prefix)) {
      throw new SolanaCodecError(`ArbitrateVote message line ${index + 1} must start with "${prefix}"`);
    }
    return lines[index].slice(prefix.length);
  };
  const kindField = field(2, "kind: ");
  if (kindField !== "core" && kindField !== "pool" && kindField !== "order") {
    throw new SolanaCodecError(
      `ArbitrateVote.kind must be "core", "pool" or "order", got: ${kindField}`,
    );
  }
  const refundField = field(6, "refund_both_bonds: ");
  if (refundField !== "0" && refundField !== "1") {
    throw new SolanaCodecError(
      `ArbitrateVote.refund_both_bonds must be 0 or 1, got: ${refundField}`,
    );
  }
  return {
    programId: requireNonDefaultPubkey(field(1, "program: "), "ArbitrateVote.program"),
    marketKind: kindField,
    marketPda: requireNonDefaultPubkey(field(3, "market: "), "ArbitrateVote.market"),
    createdSlot: requireU64(
      parseDecimal(field(4, "slot: "), "ArbitrateVote.slot", false),
      "ArbitrateVote.slot",
    ),
    rulingOutcome: parseOutcomeField(field(5, "ruling: "), "ArbitrateVote.rulingOutcome", 255),
    refundBothBonds: refundField === "1",
  };
}

/* -------------------------------------------------------------------------- */
/* Off-chain Ed25519 signing / verification                                   */
/* -------------------------------------------------------------------------- */

/** Signs the exact UTF-8 bytes of a canonical message with a 32-byte Ed25519 seed. */
export function signSolanaOffchainMessage(secretKey: Uint8Array, messageUtf8: string): Uint8Array {
  if (!(secretKey instanceof Uint8Array) || secretKey.length !== 32) {
    throw new SolanaCodecError("Ed25519 secret keys must be 32-byte seeds");
  }
  if (typeof messageUtf8 !== "string" || messageUtf8.length === 0) {
    throw new SolanaCodecError("Off-chain messages must be non-empty strings");
  }
  return ed25519.sign(utf8ToBytes(messageUtf8), secretKey);
}

function decodeSignature64(value: string): Uint8Array | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (/^(0x)?[0-9a-fA-F]{128}$/.test(trimmed)) {
    const bytes = hexToBytes(trimmed);
    return bytes.length === 64 ? bytes : null;
  }
  try {
    const bytes = decodeBase58(trimmed);
    return bytes.length === 64 ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * Verifies an off-chain Ed25519 signature over the exact UTF-8 message bytes.
 * The signature may be supplied as 64-byte hex or Base58; invalid input returns
 * `false` instead of throwing.
 */
export function verifySolanaOffchainSignature(
  pubkeyBase58: string,
  messageUtf8: string,
  signatureHexOrBase58: string,
): boolean {
  const pubkey = parseSolanaPubkey(pubkeyBase58);
  if (pubkey === null) return false;
  if (typeof messageUtf8 !== "string" || messageUtf8.length === 0) return false;
  const signature = decodeSignature64(signatureHexOrBase58);
  if (signature === null) return false;
  try {
    return ed25519.verify(signature, utf8ToBytes(messageUtf8), pubkeyToBytes(pubkey));
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* JSON tickets                                                               */
/* -------------------------------------------------------------------------- */

export interface SolanaWitnessVoteTicket {
  readonly ticketKind: "witness-vote";
  readonly kind: "core" | "pool" | "order";
  readonly programId: string;
  readonly market: string;
  readonly createdSlot: string;
  readonly outcome: number;
  readonly signer: string;
  readonly signature: string;
}

export interface SolanaMutualSignatureTicket {
  readonly ticketKind: "mutual-resolve";
  readonly programId: string;
  readonly bet: string;
  readonly createdSlot: string;
  readonly outcome: number;
  readonly deadline: string;
  readonly signer: string;
  readonly signature: string;
}

export interface SolanaPoolInviteTicket {
  readonly ticketKind: "pool-invite";
  readonly programId: string;
  readonly pool: string;
  readonly createdSlot: string;
  readonly bettor: string;
  readonly deadline: string;
  readonly signer: string;
  readonly signature: string;
}

function requireDecimalString(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) {
    throw new SolanaCodecError(`${label} must be a decimal string, got: ${String(value)}`);
  }
  return value;
}

function requireSignatureString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new SolanaCodecError(`${label} must be a Base58 or hex Ed25519 signature`);
  }
  const decoded = decodeSignature64(value);
  if (decoded === null) {
    throw new SolanaCodecError(`${label} is not a valid 64-byte Ed25519 signature: ${value}`);
  }
  return encodeBase58(decoded);
}

function parseTicketJson(json: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new SolanaCodecError(`Failed to parse ${label} JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SolanaCodecError(`${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

export function serializeSolanaWitnessVoteTicket(ticket: SolanaWitnessVoteTicket): string {
  if (ticket.ticketKind !== "witness-vote") {
    throw new SolanaCodecError(`WitnessVoteTicket.ticketKind must be "witness-vote"`);
  }
  if (ticket.kind !== "core" && ticket.kind !== "pool" && ticket.kind !== "order") {
    throw new SolanaCodecError(`WitnessVoteTicket.kind must be "core", "pool" or "order"`);
  }
  return JSON.stringify({
    ticketKind: "witness-vote",
    kind: ticket.kind,
    programId: requireNonDefaultPubkey(ticket.programId, "programId"),
    market: requireNonDefaultPubkey(ticket.market, "market"),
    createdSlot: requireU64(BigInt(requireDecimalString(ticket.createdSlot, "createdSlot")), "createdSlot").toString(),
    outcome: requireOutcome(ticket.outcome, "outcome", 255),
    signer: requireNonDefaultPubkey(ticket.signer, "signer"),
    signature: requireSignatureString(ticket.signature, "signature"),
  });
}

export function parseSolanaWitnessVoteTicket(json: string): SolanaWitnessVoteTicket {
  const raw = parseTicketJson(json, "WitnessVoteTicket");
  if (raw.ticketKind !== "witness-vote") {
    throw new SolanaCodecError(
      `WitnessVoteTicket.ticketKind must be "witness-vote", got: ${String(raw.ticketKind)}`,
    );
  }
  const kind = raw.kind;
  if (kind !== "core" && kind !== "pool" && kind !== "order") {
    throw new SolanaCodecError(
      `WitnessVoteTicket.kind must be "core", "pool" or "order", got: ${String(kind)}`,
    );
  }
  return {
    ticketKind: "witness-vote",
    kind,
    programId: requireNonDefaultPubkey(raw.programId as string, "programId"),
    market: requireNonDefaultPubkey(raw.market as string, "market"),
    createdSlot: requireDecimalString(raw.createdSlot, "createdSlot"),
    outcome: requireOutcome(Number(raw.outcome), "outcome", 255),
    signer: requireNonDefaultPubkey(raw.signer as string, "signer"),
    signature: requireSignatureString(raw.signature, "signature"),
  };
}

/** Rebuilds the canonical `WitnessVote` envelope for a parsed/serialized ticket. */
export function witnessVoteTicketMessage(ticket: SolanaWitnessVoteTicket): string {
  return formatSolanaWitnessVoteMessage({
    programId: ticket.programId,
    kind: ticket.kind,
    marketPda: ticket.market,
    createdSlot: BigInt(ticket.createdSlot),
    outcome: ticket.outcome,
  });
}

export function verifySolanaWitnessVoteTicket(ticket: SolanaWitnessVoteTicket): boolean {
  try {
    return verifySolanaOffchainSignature(
      ticket.signer,
      witnessVoteTicketMessage(ticket),
      ticket.signature,
    );
  } catch {
    return false;
  }
}

export function serializeSolanaMutualSignatureTicket(ticket: SolanaMutualSignatureTicket): string {
  return JSON.stringify({
    ticketKind: "mutual-resolve",
    programId: requireNonDefaultPubkey(ticket.programId, "programId"),
    bet: requireNonDefaultPubkey(ticket.bet, "bet"),
    createdSlot: requireU64(BigInt(requireDecimalString(ticket.createdSlot, "createdSlot")), "createdSlot").toString(),
    outcome: requireOutcome(ticket.outcome, "outcome", 2),
    deadline: requireDecimalString(ticket.deadline, "deadline"),
    signer: requireNonDefaultPubkey(ticket.signer, "signer"),
    signature: requireSignatureString(ticket.signature, "signature"),
  });
}

export function parseSolanaMutualSignatureTicket(json: string): SolanaMutualSignatureTicket {
  const raw = parseTicketJson(json, "MutualSignatureTicket");
  if (raw.ticketKind !== "mutual-resolve") {
    throw new SolanaCodecError(
      `MutualSignatureTicket.ticketKind must be "mutual-resolve", got: ${String(raw.ticketKind)}`,
    );
  }
  return {
    ticketKind: "mutual-resolve",
    programId: requireNonDefaultPubkey(raw.programId as string, "programId"),
    bet: requireNonDefaultPubkey(raw.bet as string, "bet"),
    createdSlot: requireDecimalString(raw.createdSlot, "createdSlot"),
    outcome: requireOutcome(Number(raw.outcome), "outcome", 2),
    deadline: requireDecimalString(raw.deadline, "deadline"),
    signer: requireNonDefaultPubkey(raw.signer as string, "signer"),
    signature: requireSignatureString(raw.signature, "signature"),
  };
}

export function mutualSignatureTicketMessage(ticket: SolanaMutualSignatureTicket): string {
  return formatSolanaMutualResolveMessage({
    programId: ticket.programId,
    betPda: ticket.bet,
    createdSlot: BigInt(ticket.createdSlot),
    outcome: ticket.outcome,
    deadline: BigInt(ticket.deadline),
  });
}

export function verifySolanaMutualSignatureTicket(ticket: SolanaMutualSignatureTicket): boolean {
  try {
    return verifySolanaOffchainSignature(
      ticket.signer,
      mutualSignatureTicketMessage(ticket),
      ticket.signature,
    );
  } catch {
    return false;
  }
}

export function serializeSolanaPoolInviteTicket(ticket: SolanaPoolInviteTicket): string {
  return JSON.stringify({
    ticketKind: "pool-invite",
    programId: requireNonDefaultPubkey(ticket.programId, "programId"),
    pool: requireNonDefaultPubkey(ticket.pool, "pool"),
    createdSlot: requireU64(BigInt(requireDecimalString(ticket.createdSlot, "createdSlot")), "createdSlot").toString(),
    bettor: requireNonDefaultPubkey(ticket.bettor, "bettor"),
    deadline: requireDecimalString(ticket.deadline, "deadline"),
    signer: requireNonDefaultPubkey(ticket.signer, "signer"),
    signature: requireSignatureString(ticket.signature, "signature"),
  });
}

export function parseSolanaPoolInviteTicket(json: string): SolanaPoolInviteTicket {
  const raw = parseTicketJson(json, "PoolInviteTicket");
  if (raw.ticketKind !== "pool-invite") {
    throw new SolanaCodecError(
      `PoolInviteTicket.ticketKind must be "pool-invite", got: ${String(raw.ticketKind)}`,
    );
  }
  return {
    ticketKind: "pool-invite",
    programId: requireNonDefaultPubkey(raw.programId as string, "programId"),
    pool: requireNonDefaultPubkey(raw.pool as string, "pool"),
    createdSlot: requireDecimalString(raw.createdSlot, "createdSlot"),
    bettor: requireNonDefaultPubkey(raw.bettor as string, "bettor"),
    deadline: requireDecimalString(raw.deadline, "deadline"),
    signer: requireNonDefaultPubkey(raw.signer as string, "signer"),
    signature: requireSignatureString(raw.signature, "signature"),
  };
}

export function poolInviteTicketMessage(ticket: SolanaPoolInviteTicket): string {
  return formatSolanaPoolInviteMessage({
    programId: ticket.programId,
    poolPda: ticket.pool,
    createdSlot: BigInt(ticket.createdSlot),
    bettor: ticket.bettor,
    deadline: BigInt(ticket.deadline),
  });
}

export function verifySolanaPoolInviteTicket(ticket: SolanaPoolInviteTicket): boolean {
  try {
    return verifySolanaOffchainSignature(
      ticket.signer,
      poolInviteTicketMessage(ticket),
      ticket.signature,
    );
  } catch {
    return false;
  }
}

export interface SolanaOrderInviteTicket {
  readonly ticketKind: "order-invite";
  readonly programId: string;
  readonly order: string;
  readonly createdSlot: string;
  readonly filler: string;
  readonly deadline: string;
  readonly signer: string;
  readonly signature: string;
}

export type SolanaOrderInviteTicketDraft = Omit<
  SolanaOrderInviteTicket,
  "ticketKind" | "signature" | "signer"
> & {
  readonly ticketKind?: "order-invite";
  readonly signer?: string;
  readonly signature?: string;
};

/** Signs the canonical `OrderInvite` envelope and returns a complete JSON-serialisable ticket. */
export function signSolanaOrderInviteTicket(
  secretKey: Uint8Array,
  ticket: SolanaOrderInviteTicketDraft,
): SolanaOrderInviteTicket;
export function signSolanaOrderInviteTicket(
  ticket: SolanaOrderInviteTicketDraft,
  secretKey: Uint8Array,
): SolanaOrderInviteTicket;
export function signSolanaOrderInviteTicket(
  first: Uint8Array | SolanaOrderInviteTicketDraft,
  second: SolanaOrderInviteTicketDraft | Uint8Array,
): SolanaOrderInviteTicket {
  const secretKey = first instanceof Uint8Array ? first : second;
  const ticket = first instanceof Uint8Array ? second : first;
  if (!(secretKey instanceof Uint8Array) || secretKey.length !== 32) {
    throw new SolanaCodecError("Ed25519 secret keys must be 32-byte seeds");
  }
  if (ticket instanceof Uint8Array || typeof ticket !== "object" || ticket === null) {
    throw new SolanaCodecError("OrderInviteTicket draft must be an object");
  }
  if (ticket.ticketKind !== undefined && ticket.ticketKind !== "order-invite") {
    throw new SolanaCodecError(`OrderInviteTicket.ticketKind must be "order-invite"`);
  }
  const signer = bytesToPubkey(ed25519.getPublicKey(secretKey));
  if (ticket.signer !== undefined) {
    const declared = requireNonDefaultPubkey(ticket.signer, "OrderInviteTicket.signer");
    if (declared !== signer) {
      throw new SolanaCodecError("OrderInviteTicket.signer does not match the signing secret key");
    }
  }
  const programId = requireNonDefaultPubkey(ticket.programId, "programId");
  const order = requireNonDefaultPubkey(ticket.order, "order");
  const createdSlot = requireU64(
    BigInt(requireDecimalString(ticket.createdSlot, "createdSlot")),
    "createdSlot",
  );
  const filler = requireNonDefaultPubkey(ticket.filler, "filler");
  const deadline = requireDecimalString(ticket.deadline, "deadline");
  const message = formatSolanaOrderInviteMessage({
    programId,
    order,
    createdSlot,
    filler,
    deadline: BigInt(deadline),
  });
  const signature = encodeBase58(signSolanaOffchainMessage(secretKey, message));
  return {
    ticketKind: "order-invite",
    programId,
    order,
    createdSlot: createdSlot.toString(),
    filler,
    deadline,
    signer,
    signature,
  };
}

export function serializeSolanaOrderInviteTicket(ticket: SolanaOrderInviteTicket): string {
  if (ticket.ticketKind !== "order-invite") {
    throw new SolanaCodecError(`OrderInviteTicket.ticketKind must be "order-invite"`);
  }
  return JSON.stringify({
    ticketKind: "order-invite",
    programId: requireNonDefaultPubkey(ticket.programId, "programId"),
    order: requireNonDefaultPubkey(ticket.order, "order"),
    createdSlot: requireU64(
      BigInt(requireDecimalString(ticket.createdSlot, "createdSlot")),
      "createdSlot",
    ).toString(),
    filler: requireNonDefaultPubkey(ticket.filler, "filler"),
    deadline: requireDecimalString(ticket.deadline, "deadline"),
    signer: requireNonDefaultPubkey(ticket.signer, "signer"),
    signature: requireSignatureString(ticket.signature, "signature"),
  });
}

export function parseSolanaOrderInviteTicket(json: string): SolanaOrderInviteTicket {
  const raw = parseTicketJson(json, "OrderInviteTicket");
  if (raw.ticketKind !== "order-invite") {
    throw new SolanaCodecError(
      `OrderInviteTicket.ticketKind must be "order-invite", got: ${String(raw.ticketKind)}`,
    );
  }
  return {
    ticketKind: "order-invite",
    programId: requireNonDefaultPubkey(raw.programId as string, "programId"),
    order: requireNonDefaultPubkey(raw.order as string, "order"),
    createdSlot: requireDecimalString(raw.createdSlot, "createdSlot"),
    filler: requireNonDefaultPubkey(raw.filler as string, "filler"),
    deadline: requireDecimalString(raw.deadline, "deadline"),
    signer: requireNonDefaultPubkey(raw.signer as string, "signer"),
    signature: requireSignatureString(raw.signature, "signature"),
  };
}

export function orderInviteTicketMessage(ticket: SolanaOrderInviteTicket): string {
  return formatSolanaOrderInviteMessage({
    programId: ticket.programId,
    order: ticket.order,
    createdSlot: BigInt(ticket.createdSlot),
    filler: ticket.filler,
    deadline: BigInt(ticket.deadline),
  });
}

export function verifySolanaOrderInviteTicket(ticket: SolanaOrderInviteTicket): boolean {
  try {
    return verifySolanaOffchainSignature(
      ticket.signer,
      orderInviteTicketMessage(ticket),
      ticket.signature,
    );
  } catch {
    return false;
  }
}

interface SolanaArbitrateVoteTicketBase {
  readonly ticketKind: "arbitrate-vote";
  readonly programId: string;
  readonly market: string;
  readonly createdSlot: string;
  readonly rulingOutcome: number;
  readonly refundBothBonds: boolean;
  readonly signer: string;
  readonly signature: string;
}

export type SolanaArbitrateVoteTicket =
  | (SolanaArbitrateVoteTicketBase & {
      readonly kind: SolanaArbitrateKind;
      readonly marketKind?: SolanaArbitrateKind;
    })
  | (SolanaArbitrateVoteTicketBase & {
      readonly marketKind: SolanaArbitrateKind;
      readonly kind?: SolanaArbitrateKind;
    });

function arbitrateTicketKind(ticket: SolanaArbitrateVoteTicket): SolanaArbitrateKind {
  return normalizeArbitrateKind(ticket.kind ?? ticket.marketKind);
}

export function serializeSolanaArbitrateVoteTicket(ticket: SolanaArbitrateVoteTicket): string {
  if (ticket.ticketKind !== "arbitrate-vote") {
    throw new SolanaCodecError(`ArbitrateVoteTicket.ticketKind must be "arbitrate-vote"`);
  }
  const kind = arbitrateTicketKind(ticket);
  if (typeof ticket.refundBothBonds !== "boolean") {
    throw new SolanaCodecError("ArbitrateVoteTicket.refundBothBonds must be a boolean");
  }
  return JSON.stringify({
    ticketKind: "arbitrate-vote",
    kind,
    programId: requireNonDefaultPubkey(ticket.programId, "programId"),
    market: requireNonDefaultPubkey(ticket.market, "market"),
    createdSlot: requireU64(
      BigInt(requireDecimalString(ticket.createdSlot, "createdSlot")),
      "createdSlot",
    ).toString(),
    rulingOutcome: requireOutcome(ticket.rulingOutcome, "rulingOutcome", 255),
    refundBothBonds: ticket.refundBothBonds,
    signer: requireNonDefaultPubkey(ticket.signer, "signer"),
    signature: requireSignatureString(ticket.signature, "signature"),
  });
}

export function parseSolanaArbitrateVoteTicket(json: string): SolanaArbitrateVoteTicket {
  const raw = parseTicketJson(json, "ArbitrateVoteTicket");
  if (raw.ticketKind !== "arbitrate-vote") {
    throw new SolanaCodecError(
      `ArbitrateVoteTicket.ticketKind must be "arbitrate-vote", got: ${String(raw.ticketKind)}`,
    );
  }
  const kind = normalizeArbitrateKind((raw.kind ?? raw.marketKind) as SolanaArbitrateKindInput);
  if (typeof raw.refundBothBonds !== "boolean") {
    throw new SolanaCodecError("ArbitrateVoteTicket.refundBothBonds must be a boolean");
  }
  return {
    ticketKind: "arbitrate-vote",
    kind,
    programId: requireNonDefaultPubkey(raw.programId as string, "programId"),
    market: requireNonDefaultPubkey(raw.market as string, "market"),
    createdSlot: requireDecimalString(raw.createdSlot, "createdSlot"),
    rulingOutcome: requireOutcome(Number(raw.rulingOutcome), "rulingOutcome", 255),
    refundBothBonds: raw.refundBothBonds,
    signer: requireNonDefaultPubkey(raw.signer as string, "signer"),
    signature: requireSignatureString(raw.signature, "signature"),
  };
}

/** Rebuilds the canonical 7-line `ArbitrateVote` envelope for a ticket. */
export function arbitrateVoteTicketMessage(ticket: SolanaArbitrateVoteTicket): string {
  return formatSolanaArbitrateVoteMessage({
    programId: ticket.programId,
    marketKind: arbitrateTicketKind(ticket),
    marketPda: ticket.market,
    createdSlot: BigInt(ticket.createdSlot),
    rulingOutcome: ticket.rulingOutcome,
    refundBothBonds: ticket.refundBothBonds,
  });
}

export function verifySolanaArbitrateVoteTicket(ticket: SolanaArbitrateVoteTicket): boolean {
  try {
    return verifySolanaOffchainSignature(
      ticket.signer,
      arbitrateVoteTicketMessage(ticket),
      ticket.signature,
    );
  } catch {
    return false;
  }
}
