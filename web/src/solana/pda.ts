/**
 * Solana Program Derived Address (PDA) derivation matching `solana/SPEC.md` §2.
 *
 * A PDA is `sha256(seeds || program_id || "ProgramDerivedAddress")` interpreted
 * as an Ed25519 compressed point; the address is valid only when the hash does
 * NOT decompress to a curve point and the bump seed is iterated from 255 down.
 */

import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";

import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  BPF_UPGRADEABLE_LOADER_ID,
  encodeBase58,
  pubkeyToBytes,
  SPL_TOKEN_PROGRAM_ID,
} from "./base58";
import { concatBytes, encodeU64LE, utf8ToBytes } from "./bytes";

export const MAX_SEEDS = 16;
export const MAX_SEED_LENGTH = 32;

export const ORDER_SEED = "order";
export const ORDER_AUTH_SEED = "order_auth";
export const ORDER_VAULT_SEED = "order_vault";
export const ORDER_FILL_SEED = "order_fill";

const PDA_MARKER = utf8ToBytes("ProgramDerivedAddress");

export class SolanaPdaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolanaPdaError";
  }
}

export interface ProgramAddressResult {
  readonly address: string;
  readonly bump: number;
}

export type DerivedPda = ProgramAddressResult;

/**
 * Mirrors `solana_program::pubkey::bytes_are_curve_point`: a 32-byte value is
 * "on curve" when its compressed Edwards Y coordinate decompresses to a valid
 * point (including small-order / torsion points, which the Solana runtime also
 * treats as curve points). `@noble/curves` `fromHex` performs exactly this
 * decompression check.
 */
export function isOnCurve(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  try {
    ed25519.ExtendedPoint.fromHex(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Derives a program address for the given seeds without searching for a bump.
 * Returns `null` when the resulting hash lands on the Ed25519 curve (the Solana
 * runtime rejects such seeds), matching `Pubkey::create_program_address`.
 */
export function createProgramAddressSync(
  seeds: readonly Uint8Array[],
  programId: string,
): string | null {
  if (!Array.isArray(seeds)) {
    throw new SolanaPdaError("PDA seeds must be an array");
  }
  if (seeds.length > MAX_SEEDS) {
    throw new SolanaPdaError(`PDA requires at most ${MAX_SEEDS} seeds, got ${seeds.length}`);
  }
  const programIdBytes = pubkeyToBytes(programId);

  const chunks: Uint8Array[] = [];
  for (const seed of seeds) {
    if (!(seed instanceof Uint8Array)) {
      throw new SolanaPdaError("Each PDA seed must be a Uint8Array");
    }
    if (seed.length > MAX_SEED_LENGTH) {
      throw new SolanaPdaError(`PDA seed exceeds ${MAX_SEED_LENGTH} bytes: ${seed.length}`);
    }
    chunks.push(seed);
  }
  chunks.push(programIdBytes, PDA_MARKER);

  const hash = sha256(concatBytes(chunks));
  if (isOnCurve(hash)) return null;
  return encodeBase58(hash);
}

/**
 * Finds a valid off-curve program address by iterating `bump` from 255 down to
 * 0, matching `Pubkey::find_program_address`.
 */
export function findProgramAddressSync(
  seeds: readonly Uint8Array[],
  programId: string,
): ProgramAddressResult {
  if (!Array.isArray(seeds)) {
    throw new SolanaPdaError("PDA seeds must be an array");
  }
  if (seeds.length >= MAX_SEEDS) {
    throw new SolanaPdaError(
      `findProgramAddressSync requires at most ${MAX_SEEDS - 1} caller seeds (the bump seed is appended)`,
    );
  }
  for (let bump = 255; bump >= 0; bump -= 1) {
    const candidate = createProgramAddressSync([...seeds, new Uint8Array([bump])], programId);
    if (candidate !== null) {
      return { address: candidate, bump };
    }
  }
  throw new SolanaPdaError(
    `Unable to find a viable program address for program ${programId} after 256 bumps`,
  );
}

function seedU64(value: bigint | number): Uint8Array {
  const normalized = typeof value === "number" ? BigInt(value) : value;
  return encodeU64LE(normalized);
}

function seedOutcome(outcome: number): Uint8Array {
  return new Uint8Array([requireOutcomeSeed(outcome, "Outcome")]);
}

function requireOutcomeSeed(outcome: number, label: string): number {
  if (!Number.isInteger(outcome) || outcome < 0 || outcome > 255) {
    throw new SolanaPdaError(`${label} seed must be a u8, got: ${String(outcome)}`);
  }
  return outcome;
}

/** `["witness_set", creator, &set_seed_le_u64]` -> `WitnessSetAccount`. */
export function deriveWitnessSetPda(
  programId: string,
  creator: string,
  setSeed: bigint | number,
): string {
  return findProgramAddressSync(
    [utf8ToBytes("witness_set"), pubkeyToBytes(creator), seedU64(setSeed)],
    programId,
  ).address;
}

/** `["bet", maker, &bet_seed_le_u64]` -> `BetAccount`. */
export function deriveBetPda(programId: string, maker: string, betSeed: bigint | number): string {
  return findProgramAddressSync(
    [utf8ToBytes("bet"), pubkeyToBytes(maker), seedU64(betSeed)],
    programId,
  ).address;
}

/** `["bet_auth", bet_pda]` -> `BetVault` authority PDA. */
export function deriveBetAuthPda(programId: string, betPda: string): string {
  return findProgramAddressSync([utf8ToBytes("bet_auth"), pubkeyToBytes(betPda)], programId).address;
}

/** `["bet_vault", bet_pda]` -> `BetVault` SPL Token account. */
export function deriveBetVaultPda(programId: string, betPda: string): string {
  return findProgramAddressSync([utf8ToBytes("bet_vault"), pubkeyToBytes(betPda)], programId)
    .address;
}

/** `["pool", creator, &pool_seed_le_u64]` -> `PoolAccount`. */
export function derivePoolPda(
  programId: string,
  creator: string,
  poolSeed: bigint | number,
): string {
  return findProgramAddressSync(
    [utf8ToBytes("pool"), pubkeyToBytes(creator), seedU64(poolSeed)],
    programId,
  ).address;
}

/** `["pool_auth", pool_pda]` -> `PoolVault` authority PDA. */
export function derivePoolAuthPda(programId: string, poolPda: string): string {
  return findProgramAddressSync([utf8ToBytes("pool_auth"), pubkeyToBytes(poolPda)], programId)
    .address;
}

/** `["pool_vault", pool_pda]` -> `PoolVault` SPL Token account. */
export function derivePoolVaultPda(programId: string, poolPda: string): string {
  return findProgramAddressSync([utf8ToBytes("pool_vault"), pubkeyToBytes(poolPda)], programId)
    .address;
}

/** `["position", pool_pda, bettor]` -> `PoolPositionAccount`. */
export function derivePositionPda(programId: string, poolPda: string, bettor: string): string {
  return findProgramAddressSync(
    [utf8ToBytes("position"), pubkeyToBytes(poolPda), pubkeyToBytes(bettor)],
    programId,
  ).address;
}

/** `["tally", market_pda, &[outcome]]` -> `VoteTallyAccount`. */
export function deriveTallyPda(programId: string, marketPda: string, outcome: number): string {
  return findProgramAddressSync(
    [utf8ToBytes("tally"), pubkeyToBytes(marketPda), seedOutcome(outcome)],
    programId,
  ).address;
}

/** `["optimistic", market_pda]` -> `OptimisticStateAccount`. */
export function deriveOptimisticStatePda(programId: string, marketPda: string): string {
  return findProgramAddressSync(
    [utf8ToBytes("optimistic"), pubkeyToBytes(marketPda)],
    programId,
  ).address;
}

/** `["optimistic_auth", market_pda]` -> optimistic vault authority PDA. */
export function deriveOptimisticAuthPda(programId: string, marketPda: string): string {
  return findProgramAddressSync(
    [utf8ToBytes("optimistic_auth"), pubkeyToBytes(marketPda)],
    programId,
  ).address;
}

/** `["optimistic_vault", market_pda]` -> optimistic vault SPL Token account. */
export function deriveOptimisticVaultPda(programId: string, marketPda: string): string {
  return findProgramAddressSync(
    [utf8ToBytes("optimistic_vault"), pubkeyToBytes(marketPda)],
    programId,
  ).address;
}

/**
 * `["opt_tally", market_pda, &[ruling_outcome, u8::from(refund_both_bonds)]]`
 * -> `OptimisticTallyAccount`.
 */
export function deriveOptimisticTallyPda(
  programId: string,
  marketPda: string,
  rulingOutcome: number,
  refundBothBonds: boolean,
): string {
  const suffix = new Uint8Array([
    requireOutcomeSeed(rulingOutcome, "Ruling outcome"),
    refundBothBonds ? 1 : 0,
  ]);
  return findProgramAddressSync(
    [utf8ToBytes("opt_tally"), pubkeyToBytes(marketPda), suffix],
    programId,
  ).address;
}

/** `["order", maker, &order_seed_le_u64]` -> `OrderAccount`. */
export function deriveOrderPda(
  programId: string,
  maker: string,
  orderSeed: bigint,
): DerivedPda {
  return findProgramAddressSync(
    [utf8ToBytes(ORDER_SEED), pubkeyToBytes(maker), seedU64(orderSeed)],
    programId,
  );
}

/** `["order_auth", order_pda]` -> `OrderVault` authority PDA. */
export function deriveOrderAuthPda(programId: string, orderPda: string): DerivedPda {
  return findProgramAddressSync(
    [utf8ToBytes(ORDER_AUTH_SEED), pubkeyToBytes(orderPda)],
    programId,
  );
}

/** `["order_vault", order_pda]` -> `OrderVault` SPL Token account. */
export function deriveOrderVaultPda(programId: string, orderPda: string): DerivedPda {
  return findProgramAddressSync(
    [utf8ToBytes(ORDER_VAULT_SEED), pubkeyToBytes(orderPda)],
    programId,
  );
}

/** `["order_fill", order_pda, filler]` -> `OrderFillAccount`. */
export function deriveOrderFillPda(
  programId: string,
  orderPda: string,
  filler: string,
): DerivedPda {
  return findProgramAddressSync(
    [
      utf8ToBytes(ORDER_FILL_SEED),
      pubkeyToBytes(orderPda),
      pubkeyToBytes(filler),
    ],
    programId,
  );
}

/** Classic SPL Associated Token Account: `[owner, token_program, mint]`. */
export function deriveAssociatedTokenAddress(owner: string, mint: string): string {
  return findProgramAddressSync(
    [pubkeyToBytes(owner), pubkeyToBytes(SPL_TOKEN_PROGRAM_ID), pubkeyToBytes(mint)],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  ).address;
}

/** BPFLoaderUpgradeable `ProgramData` account: `[program_id]`. */
export function deriveProgramDataAddress(programId: string): string {
  return findProgramAddressSync([pubkeyToBytes(programId)], BPF_UPGRADEABLE_LOADER_ID).address;
}
