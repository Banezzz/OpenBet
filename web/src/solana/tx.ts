/**
 * Pure-TypeScript Solana instruction/account codecs and transaction primitives.
 *
 * `AccountMeta` ordering follows the Solana runtime message specification:
 * writable signers (fee payer first), read-only signers, writable non-signers,
 * read-only non-signers.
 */

import { ED25519_PROGRAM_ID, parseSolanaPubkey, pubkeyToBytes } from "./base58";
import {
  concatBytes,
  encodeU16LE,
  encodeU32LE,
  encodeU64LE,
  isPrintableAscii,
  utf8ToBytes,
} from "./bytes";

/** Maximum serialized transaction packet size accepted by the Solana runtime. */
export const PACKET_DATA_SIZE = 1232;

/** Solana `ComputeBudget` program id for priority-fee instructions. */
export const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";

/** Solana signs legacy transactions with Ed25519; the precompile takes no accounts. */
export const ED25519_SIGNATURE_LENGTH = 64;

export interface SolanaAccountMeta {
  readonly pubkey: string;
  readonly isSigner: boolean;
  readonly isWritable: boolean;
}

export interface SolanaInstruction {
  readonly programId: string;
  readonly keys: readonly SolanaAccountMeta[];
  readonly data: Uint8Array;
}

export function solanaAccount(
  pubkey: string,
  flags: { isSigner?: boolean; isWritable?: boolean } = {},
): SolanaAccountMeta {
  return {
    pubkey: requirePubkey(pubkey, "account meta pubkey"),
    isSigner: flags.isSigner === true,
    isWritable: flags.isWritable === true,
  };
}

export class SolanaCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolanaCodecError";
  }
}

export class SolanaPacketTooLargeError extends Error {
  readonly estimatedPacketBytes: number;

  constructor(estimatedPacketBytes: number) {
    super(
      `Solana transaction packet is ${estimatedPacketBytes} bytes, exceeding the ${PACKET_DATA_SIZE}-byte limit`,
    );
    this.name = "SolanaPacketTooLargeError";
    this.estimatedPacketBytes = estimatedPacketBytes;
  }
}

/**
 * Validates a 32-byte Base58 public key for use in instruction account metas.
 * The all-zero System Program id is accepted here because programs and rent
 * sysvars legitimately appear in account lists.
 */
function requirePubkey(value: string | null | undefined, label: string): string {
  const parsed = parseSolanaPubkey(value, { allowDefault: true });
  if (parsed === null) {
    throw new SolanaCodecError(`${label} is not a valid 32-byte Base58 public key: ${String(value)}`);
  }
  return parsed;
}

/** ComputeBudget `SetComputeUnitLimit` (tag `2`, u32 units). */
export function buildSetComputeUnitLimitInstruction(units: number): SolanaInstruction {
  if (!Number.isInteger(units) || units < 0 || units > 0xffffffff) {
    throw new SolanaCodecError(`Compute unit limit must be a u32, got: ${String(units)}`);
  }
  return {
    programId: COMPUTE_BUDGET_PROGRAM_ID,
    keys: [],
    data: concatBytes([new Uint8Array([2]), encodeU32LE(units)]),
  };
}

/** ComputeBudget `SetComputeUnitPrice` (tag `3`, u64 micro-lamports per CU). */
export function buildSetComputeUnitPriceInstruction(microLamports: bigint): SolanaInstruction {
  if (typeof microLamports !== "bigint" || microLamports < 0n || microLamports > (1n << 64n) - 1n) {
    throw new SolanaCodecError(
      `Compute unit price must be an unsigned u64 micro-lamport value, got: ${String(microLamports)}`,
    );
  }
  return {
    programId: COMPUTE_BUDGET_PROGRAM_ID,
    keys: [],
    data: concatBytes([new Uint8Array([3]), encodeU64LE(microLamports)]),
  };
}

/**
 * Serializes the Solana Ed25519SigVerify precompile instruction.
 *
 * Layout (`solana/SPEC.md` §3): `[num_signatures: u8][0u8]` then 14 bytes per
 * signature (7 little-endian `u16` offsets), followed by all 64-byte signatures,
 * all 32-byte public keys, and finally the shared UTF-8 message bytes once.
 * Every instruction index is `0xFFFF` so the precompile is fully self-contained
 * and cross-instruction offset redirection is impossible.
 */
export function buildEd25519VerifyInstruction(
  entries: ReadonlyArray<{ pubkey: string; signature: Uint8Array }>,
  sharedMessageUtf8: string,
): SolanaInstruction {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new SolanaCodecError("Ed25519SigVerify requires at least one signature entry");
  }
  if (entries.length > 255) {
    throw new SolanaCodecError("Ed25519SigVerify supports at most 255 signature entries");
  }
  if (!isPrintableAscii(sharedMessageUtf8) || sharedMessageUtf8.length === 0) {
    throw new SolanaCodecError(
      "Ed25519SigVerify messages must be non-empty printable ASCII UTF-8 (see solana/SPEC.md §3)",
    );
  }
  const messageBytes = utf8ToBytes(sharedMessageUtf8);
  const count = entries.length;
  const headerLength = 2 + 14 * count;
  const signatureOffset = headerLength;
  const publicKeyOffset = signatureOffset + 64 * count;
  const messageOffset = publicKeyOffset + 32 * count;
  const totalLength = messageOffset + messageBytes.length;
  if (messageOffset > 0xffff || totalLength > 0xffff) {
    throw new SolanaCodecError("Ed25519SigVerify payload exceeds the u16 offset space");
  }

  const data = new Uint8Array(totalLength);
  data[0] = count;
  data[1] = 0;

  for (let i = 0; i < count; i += 1) {
    const entry = entries[i];
    const signature = entry.signature;
    if (!(signature instanceof Uint8Array) || signature.length !== ED25519_SIGNATURE_LENGTH) {
      throw new SolanaCodecError(
        `Ed25519 signature ${i} must be exactly ${ED25519_SIGNATURE_LENGTH} bytes`,
      );
    }
    const publicKey = pubkeyToBytes(requirePubkey(entry.pubkey, `Ed25519 signer ${i}`));
    const base = 2 + 14 * i;
    const sigOffset = signatureOffset + 64 * i;
    const pkOffset = publicKeyOffset + 32 * i;
    data.set(encodeU16LE(sigOffset), base);
    data.set(encodeU16LE(0xffff), base + 2);
    data.set(encodeU16LE(pkOffset), base + 4);
    data.set(encodeU16LE(0xffff), base + 6);
    data.set(encodeU16LE(messageOffset), base + 8);
    data.set(encodeU16LE(messageBytes.length), base + 10);
    data.set(encodeU16LE(0xffff), base + 12);
    data.set(signature, sigOffset);
    data.set(publicKey, pkOffset);
  }
  data.set(messageBytes, messageOffset);

  return { programId: ED25519_PROGRAM_ID, keys: [], data };
}

export interface CompileLegacyTransactionMessageParams {
  readonly feePayer: string;
  readonly recentBlockhash: string;
  readonly instructions: readonly SolanaInstruction[];
}

export interface CompiledLegacyTransactionMessage {
  readonly messageBytes: Uint8Array;
  /** Signer public keys in message order; the fee payer is always first. */
  readonly signersOrder: readonly string[];
  readonly accountKeys: readonly string[];
  readonly requiredSignatures: number;
  readonly estimatedPacketBytes: number;
}

const SIGNER_OFFSETS = { writableSigner: 0, readonlySigner: 1, writableNonSigner: 2, readonlyNonSigner: 3 } as const;

/**
 * Compiles instructions into a legacy (pre-v0) Solana transaction message and
 * verifies the resulting packet still fits inside `PACKET_DATA_SIZE`.
 */
export function compileLegacyTransactionMessage(
  params: CompileLegacyTransactionMessageParams,
): CompiledLegacyTransactionMessage {
  const feePayer = requirePubkey(params.feePayer, "feePayer");
  const recentBlockhashBytes = pubkeyToBytes(requirePubkey(params.recentBlockhash, "recentBlockhash"));
  if (!Array.isArray(params.instructions) || params.instructions.length === 0) {
    throw new SolanaCodecError("A Solana transaction requires at least one instruction");
  }

  interface KeyFlags {
    pubkey: string;
    isSigner: boolean;
    isWritable: boolean;
  }

  const flags = new Map<string, KeyFlags>();
  const register = (pubkey: string, isSigner: boolean, isWritable: boolean) => {
    const existing = flags.get(pubkey);
    if (existing === undefined) {
      flags.set(pubkey, { pubkey, isSigner, isWritable });
      return;
    }
    if (isSigner && !existing.isSigner) existing.isSigner = true;
    if (isWritable && !existing.isWritable) existing.isWritable = true;
  };

  register(feePayer, true, true);
  for (const instruction of params.instructions) {
    register(requirePubkey(instruction.programId, "instruction programId"), false, false);
    for (const key of instruction.keys) {
      register(requirePubkey(key.pubkey, "instruction account"), key.isSigner === true, key.isWritable === true);
    }
  }

  // Stable partition keeping first-registration order inside each bucket while
  // pinning the fee payer to index 0.
  const buckets: KeyFlags[][] = [[], [], [], []];
  for (const entry of flags.values()) buckets[bucketOf(entry)].push(entry);
  const feePayerEntry = flags.get(feePayer);
  if (feePayerEntry === undefined) throw new SolanaCodecError("feePayer missing from account keys");
  const writableSigners = buckets[SIGNER_OFFSETS.writableSigner];
  const feePayerIndex = writableSigners.indexOf(feePayerEntry);
  if (feePayerIndex > 0) {
    writableSigners.splice(feePayerIndex, 1);
    writableSigners.unshift(feePayerEntry);
  }

  const accountKeys = [...buckets[0], ...buckets[1], ...buckets[2], ...buckets[3]];
  const indexByKey = new Map<string, number>();
  accountKeys.forEach((entry, index) => indexByKey.set(entry.pubkey, index));

  const signersOrder = accountKeys
    .filter((entry) => entry.isSigner)
    .map((entry) => entry.pubkey);

  const requiredSignatures = signersOrder.length;
  const readonlySignedAccounts = buckets[SIGNER_OFFSETS.readonlySigner].length;
  const readonlyUnsignedAccounts = buckets[SIGNER_OFFSETS.readonlyNonSigner].length;
  if (requiredSignatures > 255) {
    throw new SolanaCodecError("Legacy transactions support at most 255 required signatures");
  }
  if (accountKeys.length > 256) {
    throw new SolanaCodecError("Legacy transactions support at most 256 account keys");
  }

  const instructionPayloads: Uint8Array[] = [];
  for (const instruction of params.instructions) {
    const programId = requirePubkey(instruction.programId, "instruction programId");
    const accountIndices: number[] = [];
    for (const key of instruction.keys) {
      const accountKey = requirePubkey(key.pubkey, "instruction account");
      const accountIndex = indexByKey.get(accountKey);
      if (accountIndex === undefined) {
        throw new SolanaCodecError(`Instruction account missing from account keys: ${accountKey}`);
      }
      accountIndices.push(accountIndex);
    }
    if (accountIndices.length > 255) {
      throw new SolanaCodecError("Legacy transaction instructions support at most 255 accounts");
    }
    if (instruction.data.length > 0xffff) {
      throw new SolanaCodecError("Legacy transaction instruction data exceeds 65535 bytes");
    }
    const programIndex = indexByKey.get(programId);
    if (programIndex === undefined) {
      throw new SolanaCodecError(`Instruction programId missing from account keys: ${programId}`);
    }
    instructionPayloads.push(
      concatBytes([
        new Uint8Array([programIndex]),
        encodeShortVec(accountIndices.length),
        new Uint8Array(accountIndices),
        encodeShortVec(instruction.data.length),
        instruction.data,
      ]),
    );
  }

  const messageBytes = concatBytes([
    new Uint8Array([requiredSignatures, readonlySignedAccounts, readonlyUnsignedAccounts]),
    encodeShortVec(accountKeys.length),
    concatBytes(accountKeys.map((entry) => pubkeyToBytes(entry.pubkey))),
    recentBlockhashBytes,
    encodeShortVec(params.instructions.length),
    ...instructionPayloads,
  ]);

  const estimatedPacketBytes = messageBytes.length + 1 + ED25519_SIGNATURE_LENGTH * requiredSignatures;
  if (estimatedPacketBytes > PACKET_DATA_SIZE) {
    throw new SolanaPacketTooLargeError(estimatedPacketBytes);
  }

  return {
    messageBytes,
    signersOrder,
    accountKeys: accountKeys.map((entry) => entry.pubkey),
    requiredSignatures,
    estimatedPacketBytes,
  };
}

function bucketOf(entry: { isSigner: boolean; isWritable: boolean }): number {
  if (entry.isSigner) return entry.isWritable ? SIGNER_OFFSETS.writableSigner : SIGNER_OFFSETS.readonlySigner;
  return entry.isWritable ? SIGNER_OFFSETS.writableNonSigner : SIGNER_OFFSETS.readonlyNonSigner;
}

/** Solana's compact-u16 (shortvec) length prefix. */
export function encodeShortVec(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0) {
    throw new SolanaCodecError(`shortvec length must be a non-negative integer, got ${String(value)}`);
  }
  const out: number[] = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining > 0) byte |= 0x80;
    out.push(byte);
  } while (remaining > 0);
  return new Uint8Array(out);
}

/** Serializes a signed legacy transaction packet: shortvec count + 64-byte signatures + message. */
export function serializeLegacyTransactionPacket(
  messageBytes: Uint8Array,
  signatures: readonly Uint8Array[],
): Uint8Array {
  if (signatures.length > 255) {
    throw new SolanaCodecError("Legacy transactions support at most 255 signatures");
  }
  for (const signature of signatures) {
    if (!(signature instanceof Uint8Array) || signature.length !== ED25519_SIGNATURE_LENGTH) {
      throw new SolanaCodecError(
        `Transaction signatures must be ${ED25519_SIGNATURE_LENGTH} bytes of Ed25519 data`,
      );
    }
  }
  const packet = concatBytes([
    encodeShortVec(signatures.length),
    ...signatures,
    messageBytes,
  ]);
  if (packet.length > PACKET_DATA_SIZE) {
    throw new SolanaPacketTooLargeError(packet.length);
  }
  return packet;
}

/** Number of witness votes that reliably fit one `Ed25519SigVerify` batch transaction. */
export const MAX_WITNESSES_PER_BATCH_TX = 4;

export interface WitnessVoteSignatureEntry {
  readonly pubkey: string;
  readonly signature: Uint8Array;
}

/**
 * Chunks off-chain witness votes into `Ed25519SigVerify` batches. When the
 * canonical witness message is supplied, every batch is compiled up-front so an
 * oversized packet fails before anything is signed.
 */
export function chunkWitnessVotes(
  entries: readonly WitnessVoteSignatureEntry[],
  options: { maxPerBatch?: number; messageUtf8?: string } = {},
): WitnessVoteSignatureEntry[][] {
  const maxPerBatch = options.maxPerBatch ?? MAX_WITNESSES_PER_BATCH_TX;
  if (!Number.isInteger(maxPerBatch) || maxPerBatch < 1) {
    throw new SolanaCodecError(`maxPerBatch must be a positive integer, got ${String(maxPerBatch)}`);
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new SolanaCodecError("chunkWitnessVotes requires at least one witness signature");
  }
  const batches: WitnessVoteSignatureEntry[][] = [];
  for (let i = 0; i < entries.length; i += maxPerBatch) {
    const batch = entries.slice(i, i + maxPerBatch);
    if (options.messageUtf8 !== undefined) {
      buildEd25519VerifyInstruction(batch, options.messageUtf8);
    }
    batches.push(batch);
  }
  return batches;
}
