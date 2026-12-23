/**
 * Pure-ESM OpenBet Solana v1 wire helpers for Node 22 scripts.
 *
 * Mirrors `web/src/solana/*` (Base58, PDA derivation, Borsh codecs, canonical
 * off-chain messages, legacy transaction compilation, JSON-RPC) without
 * importing TypeScript so `node web/scripts/companion-server.mjs` and
 * `node web/scripts/keeper.mjs` run directly.
 */

import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

export const SYS_PROGRAM_ID = "11111111111111111111111111111111";
export const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const SYSVAR_RENT_ID = "SysvarRent111111111111111111111111111111111";
export const SYSVAR_CLOCK_ID = "SysvarC1ock11111111111111111111111111111111";
export const SYSVAR_INSTRUCTIONS_ID = "Sysvar1nstructions1111111111111111111111111";
export const ED25519_PROGRAM_ID = "Ed25519SigVerify111111111111111111111111111";
export const BPF_UPGRADEABLE_LOADER_ID = "BPFLoaderUpgradeab1e11111111111111111111111";
export const PYTH_RECEIVER_PROGRAM_ID = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";

export const PACKET_DATA_SIZE = 1232;
export const ED25519_SIGNATURE_LENGTH = 64;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const DISCRIMINATOR = (ascii) => utf8ToBytes(ascii);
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
export const CLOSED_MARKET_TOMBSTONE_LEN = 9;
export const PRICE_UPDATE_V2_DISCRIMINATOR = new Uint8Array([34, 241, 35, 99, 157, 126, 244, 205]);

export const PRICE_UPDATE_V2_MIN_LENGTH = 133;
export const MAX_OUTCOMES = 32;
export const MAX_WITNESS_SET_SIZE = 32;
export const MUTUAL_OUTCOME_NONE = 255;
export const POOL_ACCOUNT_V1_1_LEN = 1015;
export const POOL_ACCOUNT_LEN = 1023;
export const ORDER_ACCOUNT_FIXED_LEN = 283;
export const ORDER_ACCOUNT_LEN = 803;
export const ORDER_FILL_ACCOUNT_LEN = 90;
export const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";

export const BET_STATUS_CODES = { Open: 1, Locked: 2, Cancelled: 3, Resolved: 4 };
export const POOL_STATUS_CODES = { Open: 1, Resolved: 2 };
export const ORDER_STATUS_CODES = { Open: 1, Cancelled: 3, Resolved: 4 };
export const BET_OUTCOME_CODES = { Void: 0, MakerWins: 1, TakerWins: 2 };
export const ORDER_OUTCOME_CODES = { Void: 0, MakerWins: 1, TakersWin: 2 };
export const MARKET_KIND_CODES = { Core: 1, Pool: 2, Order: 3 };
export const PRICE_MODE_CODES = { ExpiryGte: 0, ExpiryLte: 1, TouchGte: 2, TouchLte: 3 };
export const OPTIMISTIC_STATUS_CODES = { Proposed: 1, Challenged: 2, Arbitrated: 3 };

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
};

/* -------------------------------------------------------------------------- */
/* Bytes                                                                      */
/* -------------------------------------------------------------------------- */

const HEX_ALPHABET = "0123456789abcdef";
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

export class SolanaWireError extends Error {
  constructor(message) {
    super(message);
    this.name = "SolanaWireError";
  }
}

export function concatBytes(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function utf8ToBytes(value) {
  return textEncoder.encode(value);
}

export function bytesToUtf8(bytes) {
  return textDecoder.decode(bytes);
}

export function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += HEX_ALPHABET[bytes[i] >> 4];
    out += HEX_ALPHABET[bytes[i] & 15];
  }
  return out;
}

export function hexToBytes(value) {
  if (typeof value !== "string") throw new SolanaWireError("hexToBytes expects a string");
  const hex = value.startsWith("0x") || value.startsWith("0X") ? value.slice(2) : value;
  if (hex.length % 2 !== 0) throw new SolanaWireError(`Hex string must have even length, got ${hex.length}`);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const high = hexDigit(hex.charCodeAt(i * 2));
    const low = hexDigit(hex.charCodeAt(i * 2 + 1));
    out[i] = (high << 4) | low;
  }
  return out;
}

function hexDigit(code) {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  throw new SolanaWireError(`Invalid hex character: ${String.fromCharCode(code)}`);
}

export function bytesToBase64(bytes) {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)];
    out += BASE64_ALPHABET[b2 & 0x3f];
  }
  if (i < bytes.length) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[(b1 & 0x0f) << 2] : "=";
    out += "=";
  }
  return out;
}

export function base64ToBytes(value) {
  if (typeof value !== "string") throw new SolanaWireError("base64ToBytes expects a string");
  const compact = value.replace(/\s+/g, "");
  const withoutPadding = compact.replace(/=+$/, "");
  const padding = compact.length - withoutPadding.length;
  if (compact.length % 4 !== 0 && padding > 0) throw new SolanaWireError("Invalid base64 padding");
  if (withoutPadding.length % 4 === 1) throw new SolanaWireError("Invalid base64 length");
  if (padding > 2) throw new SolanaWireError("Invalid base64 padding");

  const outLength = Math.floor((withoutPadding.length * 3) / 4);
  const out = new Uint8Array(outLength);
  let outOffset = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < withoutPadding.length; i += 1) {
    const code = withoutPadding.charCodeAt(i);
    const digit = code < 128 ? BASE64_LOOKUP[code] : -1;
    if (digit < 0) throw new SolanaWireError(`Invalid base64 character: ${withoutPadding[i]}`);
    buffer = (buffer << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[outOffset] = (buffer >> bits) & 0xff;
      outOffset += 1;
    }
  }
  if (outOffset !== outLength) throw new SolanaWireError("Invalid base64 payload length");
  return out;
}

export function encodeU16LE(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) throw new SolanaWireError(`u16 out of range: ${value}`);
  return new Uint8Array([value & 0xff, (value >> 8) & 0xff]);
}

export function encodeU32LE(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new SolanaWireError(`u32 out of range: ${value}`);
  }
  const out = new Uint8Array(4);
  out[0] = value & 0xff;
  out[1] = (value >>> 8) & 0xff;
  out[2] = (value >>> 16) & 0xff;
  out[3] = (value >>> 24) & 0xff;
  return out;
}

export function encodeI32LE(value) {
  if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
    throw new SolanaWireError(`i32 out of range: ${value}`);
  }
  return encodeU32LE(value >>> 0);
}

const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

export function encodeU64LE(value) {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) {
    throw new SolanaWireError(`u64 out of range: ${String(value)}`);
  }
  const out = new Uint8Array(8);
  let remaining = value;
  for (let i = 0; i < 8; i += 1) {
    out[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return out;
}

export function encodeI64LE(value) {
  if (typeof value !== "bigint" || value < I64_MIN || value > I64_MAX) {
    throw new SolanaWireError(`i64 out of range: ${String(value)}`);
  }
  return encodeU64LE(BigInt.asUintN(64, value));
}

export function readU32LE(bytes, offset) {
  if (offset < 0 || offset + 4 > bytes.length) {
    throw new SolanaWireError(`Cannot read u32 at offset ${offset}: buffer length ${bytes.length}`);
  }
  return (
    (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
  );
}

export function readI32LE(bytes, offset) {
  return readU32LE(bytes, offset) | 0;
}

export function readU64LE(bytes, offset) {
  if (offset < 0 || offset + 8 > bytes.length) {
    throw new SolanaWireError(`Cannot read u64 at offset ${offset}: buffer length ${bytes.length}`);
  }
  let value = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    value = (value << 8n) | BigInt(bytes[offset + i]);
  }
  return value;
}

export function readI64LE(bytes, offset) {
  return BigInt.asIntN(64, readU64LE(bytes, offset));
}

export function isPrintableAscii(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code !== 0x0a && (code < 0x20 || code > 0x7e)) return false;
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/* Base58 (case-preserving)                                                   */
/* -------------------------------------------------------------------------- */

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE58_ALPHABET.length; i += 1) {
    table[BASE58_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

export function encodeBase58(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new SolanaWireError("encodeBase58 expects a Uint8Array");
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  const digits = [];
  for (let i = zeros; i < bytes.length; i += 1) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "";
  for (let i = 0; i < zeros; i += 1) out += "1";
  for (let i = digits.length - 1; i >= 0; i -= 1) out += BASE58_ALPHABET[digits[i]];
  return out;
}

export function decodeBase58(value) {
  if (typeof value !== "string") throw new SolanaWireError("decodeBase58 expects a string");
  let zeros = 0;
  while (zeros < value.length && value[zeros] === "1") zeros += 1;
  const bytes = [];
  for (let i = zeros; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const digit = code < 128 ? BASE58_LOOKUP[code] : -1;
    if (digit < 0) throw new SolanaWireError(`Invalid Base58 character: ${value[i]}`);
    let carry = digit;
    for (let j = 0; j < bytes.length; j += 1) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    out[zeros + bytes.length - 1 - i] = bytes[i];
  }
  return out;
}

export function parseSolanaPubkey(value, options = {}) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 44) return null;
  let bytes;
  try {
    bytes = decodeBase58(trimmed);
  } catch {
    return null;
  }
  if (bytes.length !== 32) return null;
  if (!options.allowDefault) {
    let allZero = true;
    for (const byte of bytes) {
      if (byte !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) return null;
  }
  return encodeBase58(bytes);
}

export function pubkeyToBytes(value) {
  const canonical = parseSolanaPubkey(value, { allowDefault: true });
  if (canonical === null) throw new SolanaWireError(`Invalid Solana public key: ${String(value)}`);
  return decodeBase58(canonical);
}

export function bytesToPubkey(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) {
    throw new SolanaWireError(`Solana public keys must be 32 bytes, got ${bytes?.length ?? "non-bytes"}`);
  }
  return encodeBase58(bytes);
}

export function isBase58Signature(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 88) return false;
  try {
    const bytes = decodeBase58(trimmed);
    return bytes.length === 64 && encodeBase58(bytes) === trimmed;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* PDA derivation                                                              */
/* -------------------------------------------------------------------------- */

const PDA_MARKER = utf8ToBytes("ProgramDerivedAddress");

export function isOnCurve(bytes) {
  if (bytes.length !== 32) return false;
  try {
    ed25519.ExtendedPoint.fromHex(bytes);
    return true;
  } catch {
    return false;
  }
}

export function createProgramAddressSync(seeds, programId) {
  if (!Array.isArray(seeds)) throw new SolanaWireError("PDA seeds must be an array");
  if (seeds.length > 16) throw new SolanaWireError(`PDA requires at most 16 seeds, got ${seeds.length}`);
  const chunks = [];
  for (const seed of seeds) {
    if (!(seed instanceof Uint8Array)) throw new SolanaWireError("Each PDA seed must be a Uint8Array");
    if (seed.length > 32) throw new SolanaWireError(`PDA seed exceeds 32 bytes: ${seed.length}`);
    chunks.push(seed);
  }
  chunks.push(pubkeyToBytes(programId), PDA_MARKER);
  const hash = sha256(concatBytes(chunks));
  if (isOnCurve(hash)) return null;
  return encodeBase58(hash);
}

export function findProgramAddressSync(seeds, programId) {
  if (!Array.isArray(seeds)) throw new SolanaWireError("PDA seeds must be an array");
  if (seeds.length >= 16) {
    throw new SolanaWireError("findProgramAddressSync requires at most 15 caller seeds");
  }
  for (let bump = 255; bump >= 0; bump -= 1) {
    const candidate = createProgramAddressSync([...seeds, new Uint8Array([bump])], programId);
    if (candidate !== null) return { address: candidate, bump };
  }
  throw new SolanaWireError(`Unable to find a viable program address for program ${programId}`);
}

function seedU64(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) return encodeU64LE(BigInt(value));
  return encodeU64LE(typeof value === "number" ? BigInt(value) : value);
}

function seedByte(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw new SolanaWireError(`${label} must be a u8, got: ${String(value)}`);
  }
  return new Uint8Array([value]);
}

export function deriveWitnessSetPda(programId, creator, setSeed) {
  return findProgramAddressSync(
    [utf8ToBytes("witness_set"), pubkeyToBytes(creator), seedU64(setSeed)],
    programId,
  ).address;
}

export function deriveBetPda(programId, maker, betSeed) {
  return findProgramAddressSync(
    [utf8ToBytes("bet"), pubkeyToBytes(maker), seedU64(betSeed)],
    programId,
  ).address;
}

export function deriveBetAuthPda(programId, betPda) {
  return findProgramAddressSync([utf8ToBytes("bet_auth"), pubkeyToBytes(betPda)], programId).address;
}

export function deriveBetVaultPda(programId, betPda) {
  return findProgramAddressSync([utf8ToBytes("bet_vault"), pubkeyToBytes(betPda)], programId).address;
}

export function derivePoolPda(programId, creator, poolSeed) {
  return findProgramAddressSync(
    [utf8ToBytes("pool"), pubkeyToBytes(creator), seedU64(poolSeed)],
    programId,
  ).address;
}

export function derivePoolAuthPda(programId, poolPda) {
  return findProgramAddressSync([utf8ToBytes("pool_auth"), pubkeyToBytes(poolPda)], programId).address;
}

export function derivePoolVaultPda(programId, poolPda) {
  return findProgramAddressSync([utf8ToBytes("pool_vault"), pubkeyToBytes(poolPda)], programId).address;
}

export function derivePositionPda(programId, poolPda, bettor) {
  return findProgramAddressSync(
    [utf8ToBytes("position"), pubkeyToBytes(poolPda), pubkeyToBytes(bettor)],
    programId,
  ).address;
}

export function deriveTallyPda(programId, marketPda, outcome) {
  return findProgramAddressSync(
    [utf8ToBytes("tally"), pubkeyToBytes(marketPda), seedByte(outcome, "Outcome seed")],
    programId,
  ).address;
}

export function deriveOptimisticStatePda(programId, marketPda) {
  return findProgramAddressSync(
    [utf8ToBytes("optimistic"), pubkeyToBytes(marketPda)],
    programId,
  ).address;
}

export function deriveOptimisticAuthPda(programId, marketPda) {
  return findProgramAddressSync(
    [utf8ToBytes("optimistic_auth"), pubkeyToBytes(marketPda)],
    programId,
  ).address;
}

export function deriveOptimisticVaultPda(programId, marketPda) {
  return findProgramAddressSync(
    [utf8ToBytes("optimistic_vault"), pubkeyToBytes(marketPda)],
    programId,
  ).address;
}

export function deriveOptimisticTallyPda(programId, marketPda, rulingOutcome, refundBothBonds) {
  const suffix = new Uint8Array([rulingOutcome & 0xff, refundBothBonds ? 1 : 0]);
  return findProgramAddressSync(
    [utf8ToBytes("opt_tally"), pubkeyToBytes(marketPda), suffix],
    programId,
  ).address;
}

export function deriveOrderPda(programId, maker, orderSeed) {
  return findProgramAddressSync(
    [utf8ToBytes("order"), pubkeyToBytes(maker), seedU64(orderSeed)],
    programId,
  ).address;
}

export function deriveOrderAuthPda(programId, orderPda) {
  return findProgramAddressSync(
    [utf8ToBytes("order_auth"), pubkeyToBytes(orderPda)],
    programId,
  ).address;
}

export function deriveOrderVaultPda(programId, orderPda) {
  return findProgramAddressSync(
    [utf8ToBytes("order_vault"), pubkeyToBytes(orderPda)],
    programId,
  ).address;
}

export function deriveOrderFillPda(programId, orderPda, filler) {
  return findProgramAddressSync(
    [utf8ToBytes("order_fill"), pubkeyToBytes(orderPda), pubkeyToBytes(filler)],
    programId,
  ).address;
}

/**
 * Decodes a 9-byte `OBCLOSED` market tombstone (`[..8] == "OBCLOSED"`, byte 8 = market kind).
 * Returns `{ marketKind: number }` for valid tombstones and `null` otherwise.
 */
export function decodeMarketTombstone(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== CLOSED_MARKET_TOMBSTONE_LEN) {
    return null;
  }
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== CLOSED_MARKET_DISCRIMINATOR[i]) return null;
  }
  return { marketKind: bytes[8] };
}

/* -------------------------------------------------------------------------- */
/* Borsh reader / writer                                                      */
/* -------------------------------------------------------------------------- */

function requirePubkey(value, label, { allowDefault = true } = {}) {
  const parsed = parseSolanaPubkey(value, { allowDefault });
  if (parsed === null) throw new SolanaWireError(`${label} is not a valid 32-byte Base58 public key: ${String(value)}`);
  return parsed;
}

function requireNonDefaultPubkey(value, label) {
  return requirePubkey(value, label, { allowDefault: false });
}

function requireU8(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw new SolanaWireError(`${label} must be a u8, got: ${String(value)}`);
  }
  return value;
}

function requireU64(value, label) {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) {
    throw new SolanaWireError(`${label} must be a u64 bigint, got: ${String(value)}`);
  }
  return value;
}

function requireI64(value, label) {
  if (typeof value !== "bigint" || value < I64_MIN || value > I64_MAX) {
    throw new SolanaWireError(`${label} must be an i64 bigint, got: ${String(value)}`);
  }
  return value;
}

function requireHash32Bytes(value, label) {
  let bytes;
  try {
    bytes = hexToBytes(value);
  } catch (error) {
    throw new SolanaWireError(`${label} must be a 32-byte hex string: ${error.message}`);
  }
  if (bytes.length !== 32) throw new SolanaWireError(`${label} must be exactly 32 bytes, got ${bytes.length}`);
  return bytes;
}

function hexPrefixed(bytes) {
  return `0x${bytesToHex(bytes)}`;
}

class BorshWriter {
  constructor() {
    this.chunks = [];
  }

  raw(bytes) {
    this.chunks.push(bytes);
    return this;
  }

  u8(value, label = "u8 value") {
    this.chunks.push(new Uint8Array([requireU8(value, label)]));
    return this;
  }

  bool(value) {
    this.chunks.push(new Uint8Array([value ? 1 : 0]));
    return this;
  }

  u32(value, label = "u32 value") {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new SolanaWireError(`${label} must be a u32, got: ${String(value)}`);
    }
    this.chunks.push(encodeU32LE(value));
    return this;
  }

  u64(value, label = "u64 value") {
    this.chunks.push(encodeU64LE(requireU64(value, label)));
    return this;
  }

  i64(value, label = "i64 value") {
    this.chunks.push(encodeI64LE(requireI64(value, label)));
    return this;
  }

  pubkey(value, label) {
    this.chunks.push(pubkeyToBytes(requirePubkey(value, label)));
    return this;
  }

  pubkeyVec(values, label) {
    this.u32(values.length, `${label}.len`);
    for (const value of values) this.pubkey(value, `${label} entry`);
    return this;
  }

  optionU8(value, label) {
    if (value === null || value === undefined) return this.u8(0);
    return this.u8(1).u8(value, label);
  }

  optionU64(value, label) {
    if (value === null || value === undefined) return this.u8(0);
    return this.u8(1).u64(value, label);
  }

  resolver(spec) {
    const kind = spec?.kind;
    if (kind === "SocialMultisigInline") {
      const cfg = spec.config;
      const witnesses = cfg.witnesses.map((w, i) => requireNonDefaultPubkey(w, `witness[${i}]`));
      this.u8(0).pubkeyVec(witnesses, "SocialMultisigInline.witnesses");
      this.u8(cfg.threshold, "SocialMultisigInline.threshold");
      this.bool(cfg.allowEarlyResolve).bool(cfg.forbidStakedWitness);
      return this;
    }
    if (kind === "SocialMultisigSet") {
      const cfg = spec.config;
      this.u8(1).pubkey(cfg.witnessSet, "SocialMultisigSet.witnessSet");
      this.u8(cfg.witnessCount, "SocialMultisigSet.witnessCount");
      this.u8(cfg.threshold, "SocialMultisigSet.threshold");
      this.bool(cfg.allowEarlyResolve).bool(cfg.forbidStakedWitness);
      return this;
    }
    if (kind === "PythPrice") {
      const cfg = spec.config;
      const mode = PRICE_MODE_CODES[cfg.mode];
      if (mode === undefined) throw new SolanaWireError(`Unknown PriceMode: ${String(cfg.mode)}`);
      this.u8(2).raw(requireHash32Bytes(cfg.feedId, "PythPrice.feedId"));
      this.i64(cfg.targetPrice, "PythPrice.targetPrice");
      this.u32(cfg.expectedExpo >>> 0, "PythPrice.expectedExpo");
      this.u64(cfg.maxConf, "PythPrice.maxConf");
      this.u8(mode);
      this.u64(cfg.maxStaleness, "PythPrice.maxStaleness");
      this.u64(cfg.touchChallengeWindow, "PythPrice.touchChallengeWindow");
      return this;
    }
    if (kind === "OptimisticBond") {
      const cfg = spec.config;
      this.u8(3);
      this.u64(cfg.bondAmount, "OptimisticBond.bondAmount");
      this.u64(cfg.challengeWindow, "OptimisticBond.challengeWindow");
      this.u64(cfg.settlementBuffer, "OptimisticBond.settlementBuffer");
      const arb = cfg.arbiters;
      if (arb.kind === "Inline") {
        this.u8(0);
        const witnesses = (arb.witnesses ?? arb.arbiters ?? []).map((w, i) =>
          requireNonDefaultPubkey(w, `OptimisticBond.arbiters[${i}]`),
        );
        this.pubkeyVec(witnesses, "OptimisticBond.arbiters");
      } else if (arb.kind === "Set") {
        this.u8(1);
        this.pubkey(arb.witnessSet, "OptimisticBond.witnessSet");
        this.u8(arb.witnessCount, "OptimisticBond.witnessCount");
      } else {
        throw new SolanaWireError(`Unknown OptimisticArbiterSpec: ${String(arb.kind)}`);
      }
      this.u8(cfg.arbiterThreshold, "OptimisticBond.arbiterThreshold");
      this.bool(cfg.allowEarlyPropose).bool(cfg.forbidStakedArbiter);
      return this;
    }
    throw new SolanaWireError(`Unknown ResolverSpec: ${JSON.stringify(spec)}`);
  }

  toBytes() {
    return concatBytes(this.chunks);
  }
}

class BorshReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }

  get remaining() {
    return this.bytes.length - this.offset;
  }

  take(length, label) {
    if (length < 0 || this.offset + length > this.bytes.length) {
      throw new SolanaWireError(
        `Truncated Borsh data while reading ${label} at offset ${this.offset} (need ${length}, have ${this.remaining})`,
      );
    }
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  u8(label) {
    return this.take(1, label)[0];
  }

  bool(label) {
    const value = this.u8(label);
    if (value !== 0 && value !== 1) throw new SolanaWireError(`Invalid bool for ${label}: ${value}`);
    return value === 1;
  }

  u32(label) {
    return readU32LE(this.take(4, label), 0);
  }

  u64(label) {
    return readU64LE(this.take(8, label), 0);
  }

  i32(label) {
    return readI32LE(this.take(4, label), 0);
  }

  i64(label) {
    return readI64LE(this.take(8, label), 0);
  }

  raw(length, label) {
    return this.take(length, label);
  }

  hash32(label) {
    return hexPrefixed(this.take(32, label));
  }

  pubkey(label) {
    return bytesToPubkey(this.take(32, label));
  }

  pubkeyVec(label, max) {
    const count = this.u32(`${label}.len`);
    if (count > max) throw new SolanaWireError(`${label} length ${count} exceeds maximum ${max}`);
    const values = [];
    for (let i = 0; i < count; i += 1) values.push(this.pubkey(`${label}[${i}]`));
    return values;
  }

  optionU8(label) {
    const tag = this.u8(`${label}.tag`);
    if (tag === 0) return null;
    if (tag !== 1) throw new SolanaWireError(`Invalid Option tag for ${label}: ${tag}`);
    return this.u8(`${label}.value`);
  }

  optionU64(label) {
    const tag = this.u8(`${label}.tag`);
    if (tag === 0) return null;
    if (tag !== 1) throw new SolanaWireError(`Invalid Option tag for ${label}: ${tag}`);
    return this.u64(`${label}.value`);
  }

  resolver() {
    const variant = this.u8("ResolverSpec.variant");
    if (variant === 0) {
      const witnesses = this.pubkeyVec("SocialMultisigInline.witnesses", 16);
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
      const mode = Object.keys(PRICE_MODE_CODES).find((key) => PRICE_MODE_CODES[key] === modeCode);
      if (mode === undefined) throw new SolanaWireError(`Unknown PriceMode code: ${modeCode}`);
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
      const arbiterVariant = this.u8("OptimisticBond.arbiters.variant");
      let arbiters;
      if (arbiterVariant === 0) {
        const witnesses = this.pubkeyVec("OptimisticBond.arbiters.inline", 12);
        arbiters = { kind: "Inline", witnesses };
      } else if (arbiterVariant === 1) {
        const witnessSet = this.pubkey("OptimisticBond.arbiters.witness_set");
        const witnessCount = this.u8("OptimisticBond.arbiters.witness_count");
        arbiters = { kind: "Set", witnessSet, witnessCount };
      } else {
        throw new SolanaWireError(`Unknown OptimisticArbiterSpec variant: ${arbiterVariant}`);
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
    throw new SolanaWireError(`Unknown ResolverSpec variant: ${variant}`);
  }
}

export function encodeResolverSpec(spec) {
  return new BorshWriter().resolver(spec).toBytes();
}

export function decodeResolverSpec(bytes) {
  const reader = new BorshReader(bytes);
  const spec = reader.resolver();
  if (reader.remaining !== 0) {
    throw new SolanaWireError(`Trailing bytes after ResolverSpec: ${reader.remaining}`);
  }
  return spec;
}

function expectDiscriminator(bytes, expected, label) {
  if (bytes.length < 8) throw new SolanaWireError(`${label} data is too short (${bytes.length} bytes)`);
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== expected[i]) {
      throw new SolanaWireError(
        `${label} discriminator mismatch: got 0x${bytesToHex(bytes.subarray(0, 8))}, expected 0x${bytesToHex(expected)}`,
      );
    }
  }
}

function findName(codes, code) {
  return Object.keys(codes).find((key) => codes[key] === code) ?? null;
}

/* -------------------------------------------------------------------------- */
/* Account decoders                                                           */
/* -------------------------------------------------------------------------- */

export function decodeBetAccount(data) {
  if (!(data instanceof Uint8Array)) throw new SolanaWireError("decodeBetAccount expects a Uint8Array");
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
  const status = findName(BET_STATUS_CODES, statusCode);
  if (status === null) throw new SolanaWireError(`Unknown BetStatus code: ${statusCode}`);
  const finalOutcome = findName(BET_OUTCOME_CODES, outcomeCode);
  if (finalOutcome === null) throw new SolanaWireError(`Unknown BetOutcome code: ${outcomeCode}`);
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

export function decodePoolAccount(data) {
  if (!(data instanceof Uint8Array)) throw new SolanaWireError("decodePoolAccount expects a Uint8Array");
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
  const outcomePools = [];
  for (let i = 0; i < MAX_OUTCOMES; i += 1) outcomePools.push(reader.u64(`PoolAccount.outcome_pools[${i}]`));
  const termsHash = reader.hash32("PoolAccount.terms_hash");
  const resolver = reader.resolver();
  const status = findName(POOL_STATUS_CODES, statusCode);
  if (status === null) throw new SolanaWireError(`Unknown PoolStatus code: ${statusCode}`);
  // v1.2 appends a trailing `claimed_eligible_stake: u64` at absolute offset 1015.
  // Legacy 1015-byte v1.1 accounts (and shorter Borsh-padded payloads) report 0n.
  const claimedEligibleStake =
    data.length >= POOL_ACCOUNT_LEN ? readU64LE(data, POOL_ACCOUNT_V1_1_LEN) : 0n;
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

export function decodePoolPositionAccount(data) {
  if (!(data instanceof Uint8Array)) throw new SolanaWireError("decodePoolPositionAccount expects a Uint8Array");
  expectDiscriminator(data, POOL_POSITION_DISCRIMINATOR, "PoolPositionAccount");
  const reader = new BorshReader(data);
  reader.raw(8, "PoolPositionAccount.discriminator");
  const bump = reader.u8("PoolPositionAccount.bump");
  const claimed = reader.bool("PoolPositionAccount.claimed");
  const pool = reader.pubkey("PoolPositionAccount.pool");
  const bettor = reader.pubkey("PoolPositionAccount.bettor");
  const totalStake = reader.u64("PoolPositionAccount.total_stake");
  const outcomeStakes = [];
  for (let i = 0; i < MAX_OUTCOMES; i += 1) {
    outcomeStakes.push(reader.u64(`PoolPositionAccount.outcome_stakes[${i}]`));
  }
  return { bump, claimed, pool, bettor, totalStake, outcomeStakes };
}

export function decodeOrderAccount(data) {
  if (!(data instanceof Uint8Array)) throw new SolanaWireError("decodeOrderAccount expects a Uint8Array");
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
  const status = findName(ORDER_STATUS_CODES, statusCode);
  if (status === null) throw new SolanaWireError(`Unknown OrderStatus code: ${statusCode}`);
  const finalOutcome = findName(ORDER_OUTCOME_CODES, outcomeCode);
  if (finalOutcome === null) throw new SolanaWireError(`Unknown OrderOutcome code: ${outcomeCode}`);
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

export function decodeOrderFillAccount(data) {
  if (!(data instanceof Uint8Array)) {
    throw new SolanaWireError("decodeOrderFillAccount expects a Uint8Array");
  }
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

export function decodeWitnessSetAccount(data) {
  if (!(data instanceof Uint8Array)) throw new SolanaWireError("decodeWitnessSetAccount expects a Uint8Array");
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

export function decodeVoteTallyAccount(data) {
  if (!(data instanceof Uint8Array)) throw new SolanaWireError("decodeVoteTallyAccount expects a Uint8Array");
  expectDiscriminator(data, VOTE_TALLY_DISCRIMINATOR, "VoteTallyAccount");
  const reader = new BorshReader(data);
  reader.raw(8, "VoteTallyAccount.discriminator");
  const bump = reader.u8("VoteTallyAccount.bump");
  const kindCode = reader.u8("VoteTallyAccount.market_kind");
  const outcome = reader.u8("VoteTallyAccount.outcome");
  const payer = reader.pubkey("VoteTallyAccount.payer");
  const market = reader.pubkey("VoteTallyAccount.market");
  const seenMask = reader.u32("VoteTallyAccount.seen_mask");
  const marketKind = findName(MARKET_KIND_CODES, kindCode);
  if (marketKind === null) throw new SolanaWireError(`Unknown MarketKind code: ${kindCode}`);
  return { bump, marketKind, outcome, payer, market, seenMask };
}

export function decodeOptimisticStateAccount(data) {
  if (!(data instanceof Uint8Array)) throw new SolanaWireError("decodeOptimisticStateAccount expects a Uint8Array");
  if (data.length < 139) {
    throw new SolanaWireError(`OptimisticStateAccount is too short: ${data.length} bytes (expected 139)`);
  }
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
  const marketKind = findName(MARKET_KIND_CODES, kindCode);
  if (marketKind === null) throw new SolanaWireError(`Unknown MarketKind code: ${kindCode}`);
  const status = findName(OPTIMISTIC_STATUS_CODES, statusCode);
  if (status === null) throw new SolanaWireError(`Unknown OptimisticStatus code: ${statusCode}`);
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

export function decodeOptimisticTallyAccount(data) {
  if (!(data instanceof Uint8Array)) throw new SolanaWireError("decodeOptimisticTallyAccount expects a Uint8Array");
  if (data.length < 80) {
    throw new SolanaWireError(`OptimisticTallyAccount is too short: ${data.length} bytes (expected 80)`);
  }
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
  const marketKind = findName(MARKET_KIND_CODES, kindCode);
  if (marketKind === null) throw new SolanaWireError(`Unknown MarketKind code: ${kindCode}`);
  return { bump, marketKind, rulingOutcome, refundBothBonds, payer, market, seenMask };
}

/* -------------------------------------------------------------------------- */
/* Pyth PriceUpdateV2                                                         */
/* -------------------------------------------------------------------------- */

export function priceUpdateVerificationTag(data) {
  if (!(data instanceof Uint8Array) || data.length < 41) return null;
  for (let i = 0; i < 8; i += 1) {
    if (data[i] !== PRICE_UPDATE_V2_DISCRIMINATOR[i]) return null;
  }
  if (data[40] === 1) return "Full";
  if (data[40] === 0) return "Partial";
  return null;
}

export function decodePriceUpdateV2(data) {
  if (!(data instanceof Uint8Array)) throw new SolanaWireError("decodePriceUpdateV2 expects a Uint8Array");
  if (data.length < PRICE_UPDATE_V2_MIN_LENGTH) {
    throw new SolanaWireError(
      `PriceUpdateV2 account is too short: ${data.length} bytes (minimum ${PRICE_UPDATE_V2_MIN_LENGTH})`,
    );
  }
  for (let i = 0; i < 8; i += 1) {
    if (data[i] !== PRICE_UPDATE_V2_DISCRIMINATOR[i]) {
      throw new SolanaWireError("PriceUpdateV2 discriminator mismatch");
    }
  }
  if (data[40] !== 1) {
    throw new SolanaWireError(
      data[40] === 0
        ? "PriceUpdateV2 verification level is Partial; only Full (tag 1) updates are accepted"
        : `PriceUpdateV2 verification level tag is invalid: ${data[40]}`,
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

export function isValidExpiryCrossingAnchor({ prevPublishTime, publishTime, expiry, maxStaleness }) {
  if (
    prevPublishTime <= 0n ||
    maxStaleness < 0n ||
    maxStaleness > I64_MAX ||
    expiry + maxStaleness > I64_MAX
  ) {
    return false;
  }
  return (
    prevPublishTime < expiry &&
    expiry <= publishTime &&
    publishTime <= expiry + maxStaleness
  );
}

export function isTouchConditionMet(mode, price, targetPrice) {
  return mode === "TouchGte" || mode === 2 ? price >= targetPrice : price <= targetPrice;
}

export function resolveExpiryOutcome(mode, price, targetPrice) {
  if (mode === "ExpiryGte" || mode === 0) return price >= targetPrice ? 1 : 2;
  return price <= targetPrice ? 1 : 2;
}

/* -------------------------------------------------------------------------- */
/* Instruction encoding                                                       */
/* -------------------------------------------------------------------------- */

export function encodeOpenBetInstruction(instruction) {
  const writer = new BorshWriter();
  switch (instruction.name) {
    case "InitWitnessSet": {
      const witnesses = instruction.initialWitnesses.map((w, i) => requireNonDefaultPubkey(w, `initialWitnesses[${i}]`));
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.InitWitnessSet)
        .u64(instruction.setSeed, "setSeed")
        .pubkeyVec(witnesses, "initialWitnesses")
        .toBytes();
    }
    case "AppendWitnesses": {
      const witnesses = instruction.witnesses.map((w, i) => requireNonDefaultPubkey(w, `witnesses[${i}]`));
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.AppendWitnesses)
        .pubkeyVec(witnesses, "witnesses")
        .toBytes();
    }
    case "FreezeWitnessSet":
      return writer.u8(OPENBET_INSTRUCTION_CODES.FreezeWitnessSet).toBytes();
    case "CreateBet":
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
    case "CancelBet":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CancelBet).toBytes();
    case "AcceptBet":
      return writer.u8(OPENBET_INSTRUCTION_CODES.AcceptBet).toBytes();
    case "RecordWitnessVotes":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.RecordWitnessVotes)
        .u8(MARKET_KIND_CODES[instruction.marketKind], "marketKind")
        .u8(instruction.outcome, "outcome")
        .optionU8(instruction.ed25519IxIndex, "ed25519IxIndex")
        .toBytes();
    case "ResolveBet":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ResolveBet)
        .u8(instruction.outcomeOrFlag, "outcomeOrFlag")
        .toBytes();
    case "ApproveMutualResolveBet":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ApproveMutualResolveBet)
        .u8(instruction.outcome, "outcome")
        .i64(instruction.deadline, "deadline")
        .toBytes();
    case "MutualResolveBet":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.MutualResolveBet)
        .u8(instruction.outcome, "outcome")
        .i64(instruction.deadline, "deadline")
        .u8(instruction.ed25519IxIndex, "ed25519IxIndex")
        .toBytes();
    case "TriggerTimeoutVoidBet":
      return writer.u8(OPENBET_INSTRUCTION_CODES.TriggerTimeoutVoidBet).toBytes();
    case "ClaimBet":
      return writer.u8(OPENBET_INSTRUCTION_CODES.ClaimBet).toBytes();
    case "CreatePool":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.CreatePool)
        .u64(instruction.poolSeed, "poolSeed")
        .pubkey(instruction.gateSigner, "gateSigner")
        .i64(instruction.bettingCloseTime, "bettingCloseTime")
        .i64(instruction.expiry, "expiry")
        .i64(instruction.resolveDeadline, "resolveDeadline")
        .u8(instruction.numOutcomes, "numOutcomes")
        .u64(instruction.maxStakePerUser, "maxStakePerUser")
        .raw(requireHash32Bytes(instruction.termsHash, "termsHash"))
        .resolver(instruction.resolver)
        .toBytes();
    case "PlaceBet":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.PlaceBet)
        .u8(instruction.outcomeId, "outcomeId")
        .u64(instruction.amount, "amount")
        .optionU64(instruction.expectedUserTotalBefore, "expectedUserTotalBefore")
        .i64(instruction.gateDeadline, "gateDeadline")
        .optionU8(instruction.ed25519IxIndex, "ed25519IxIndex")
        .toBytes();
    case "VoidUnmatchedPool":
      return writer.u8(OPENBET_INSTRUCTION_CODES.VoidUnmatchedPool).toBytes();
    case "ResolvePool":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ResolvePool)
        .u8(instruction.outcomeOrFlag, "outcomeOrFlag")
        .toBytes();
    case "TriggerTimeoutVoidPool":
      return writer.u8(OPENBET_INSTRUCTION_CODES.TriggerTimeoutVoidPool).toBytes();
    case "ClaimPool":
      return writer.u8(OPENBET_INSTRUCTION_CODES.ClaimPool).toBytes();
    case "CloseClaimedPosition":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CloseClaimedPosition).toBytes();
    case "CloseVoteTally":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CloseVoteTally).toBytes();
    case "ProposeOptimisticOutcome":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ProposeOptimisticOutcome)
        .u8(instruction.marketKind, "marketKind")
        .u8(instruction.outcome, "outcome")
        .toBytes();
    case "ChallengeOptimisticOutcome":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ChallengeOptimisticOutcome)
        .u8(instruction.marketKind, "marketKind")
        .toBytes();
    case "RecordArbitrateVotes":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.RecordArbitrateVotes)
        .u8(instruction.marketKind, "marketKind")
        .u8(instruction.rulingOutcome, "rulingOutcome")
        .bool(instruction.refundBothBonds)
        .optionU8(instruction.ed25519IxIndex, "ed25519IxIndex")
        .toBytes();
    case "ArbitrateOptimisticOutcome":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ArbitrateOptimisticOutcome)
        .u8(instruction.marketKind, "marketKind")
        .u8(instruction.rulingOutcome, "rulingOutcome")
        .bool(instruction.refundBothBonds)
        .toBytes();
    case "ClaimOptimisticBond":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ClaimOptimisticBond)
        .u8(instruction.marketKind, "marketKind")
        .toBytes();
    case "CloseOptimisticState":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.CloseOptimisticState)
        .u8(instruction.marketKind, "marketKind")
        .toBytes();
    case "CloseOptimisticTally":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.CloseOptimisticTally)
        .u8(instruction.marketKind, "marketKind")
        .u8(instruction.rulingOutcome, "rulingOutcome")
        .bool(instruction.refundBothBonds)
        .toBytes();
    case "CloseBet":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CloseBet).toBytes();
    case "ClosePool":
      return writer.u8(OPENBET_INSTRUCTION_CODES.ClosePool).toBytes();
    case "CreateOrder":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.CreateOrder)
        .u64(instruction.orderSeed, "orderSeed")
        .pubkey(instruction.gateSigner, "gateSigner")
        .u64(instruction.totalMakerStake, "totalMakerStake")
        .u64(instruction.totalTakerStake, "totalTakerStake")
        .u64(instruction.minFillAmount, "minFillAmount")
        .u64(instruction.maxFillPerUser, "maxFillPerUser")
        .i64(instruction.fillCloseTime, "fillCloseTime")
        .i64(instruction.expiry, "expiry")
        .i64(instruction.resolveDeadline, "resolveDeadline")
        .raw(requireHash32Bytes(instruction.termsHash, "termsHash"))
        .resolver(instruction.resolver)
        .toBytes();
    case "FillOrder":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.FillOrder)
        .u64(instruction.amount ?? instruction.fillAmount, "amount")
        .optionU64(instruction.expectedUserFillBefore, "expectedUserFillBefore")
        .i64(instruction.gateDeadline, "gateDeadline")
        .optionU8(instruction.ed25519IxIndex, "ed25519IxIndex")
        .toBytes();
    case "CancelOrder":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CancelOrder).toBytes();
    case "VoidUnmatchedOrder":
      return writer.u8(OPENBET_INSTRUCTION_CODES.VoidUnmatchedOrder).toBytes();
    case "WithdrawUnmatchedOrder":
      return writer.u8(OPENBET_INSTRUCTION_CODES.WithdrawUnmatchedOrder).toBytes();
    case "ResolveOrder":
      return writer
        .u8(OPENBET_INSTRUCTION_CODES.ResolveOrder)
        .u8(instruction.outcomeOrFlag, "outcomeOrFlag")
        .toBytes();
    case "TriggerTimeoutVoidOrder":
      return writer.u8(OPENBET_INSTRUCTION_CODES.TriggerTimeoutVoidOrder).toBytes();
    case "ClaimOrder":
      return writer.u8(OPENBET_INSTRUCTION_CODES.ClaimOrder).toBytes();
    case "CloseOrder":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CloseOrder).toBytes();
    case "CloseOrderFill":
      return writer.u8(OPENBET_INSTRUCTION_CODES.CloseOrderFill).toBytes();
    default:
      throw new SolanaWireError(`Unknown OpenBetInstruction: ${JSON.stringify(instruction)}`);
  }
}

function accountMeta(pubkey, { isSigner = false, isWritable = false } = {}) {
  return {
    pubkey: requirePubkey(pubkey, "account meta pubkey"),
    isSigner,
    isWritable,
  };
}

function resolveArgs(params) {
  return params.args ?? params;
}

export function buildResolveBetInstruction(params) {
  const args = resolveArgs(params);
  const outcomeOrFlag = args.outcomeOrFlag ?? args.outcome;
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      accountMeta(params.betPda, { isWritable: true }),
      accountMeta(params.proofAccount),
    ],
    data: encodeOpenBetInstruction({ name: "ResolveBet", outcomeOrFlag }),
  };
}

export function buildResolvePoolInstruction(params) {
  const args = resolveArgs(params);
  const outcomeOrFlag = args.outcomeOrFlag ?? args.outcome;
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      accountMeta(params.poolPda, { isWritable: true }),
      accountMeta(params.proofAccount),
    ],
    data: encodeOpenBetInstruction({ name: "ResolvePool", outcomeOrFlag }),
  };
}

export function buildVoidUnmatchedPoolInstruction(params) {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [accountMeta(params.poolPda, { isWritable: true })],
    data: encodeOpenBetInstruction({ name: "VoidUnmatchedPool" }),
  };
}

export function buildTriggerTimeoutVoidBetInstruction(params) {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [accountMeta(params.betPda, { isWritable: true })],
    data: encodeOpenBetInstruction({ name: "TriggerTimeoutVoidBet" }),
  };
}

export function buildTriggerTimeoutVoidPoolInstruction(params) {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [accountMeta(params.poolPda, { isWritable: true })],
    data: encodeOpenBetInstruction({ name: "TriggerTimeoutVoidPool" }),
  };
}

function resolveOrderPda(params) {
  return params.order ?? params.orderPda;
}

function optionalAccountMeta(pubkey, flags = {}) {
  if (pubkey === undefined || pubkey === null || pubkey === "") return null;
  return accountMeta(pubkey, flags);
}

export function buildVoidUnmatchedOrderInstruction(params) {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [accountMeta(resolveOrderPda(params), { isWritable: true })],
    data: encodeOpenBetInstruction({ name: "VoidUnmatchedOrder" }),
  };
}

export function buildResolveOrderInstruction(params) {
  const args = resolveArgs(params);
  const outcomeOrFlag =
    args.outcomeOrFlag ??
    args.outcome ??
    args.args?.outcomeOrFlag ??
    args.args?.outcome;
  const proof = params.proof ?? params.proofAccount ?? args.proof ?? args.proofAccount;
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      accountMeta(resolveOrderPda(params), { isWritable: true }),
      accountMeta(proof),
    ],
    data: encodeOpenBetInstruction({ name: "ResolveOrder", outcomeOrFlag }),
  };
}

export function buildTriggerTimeoutVoidOrderInstruction(params) {
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [accountMeta(resolveOrderPda(params), { isWritable: true })],
    data: encodeOpenBetInstruction({ name: "TriggerTimeoutVoidOrder" }),
  };
}

export function buildCloseBetInstruction(params) {
  const keys = [];
  const owner = params.maker ?? params.owner ?? params.caller;
  const betPda = params.betPda ?? params.bet;
  const ownerMeta = optionalAccountMeta(owner, { isSigner: true });
  if (ownerMeta) keys.push(ownerMeta);
  keys.push(accountMeta(betPda, { isWritable: true }));
  for (const [value, flags] of [
    [params.vaultAuthPda ?? params.vaultAuth, {}],
    [params.vaultPda ?? params.vault, { isWritable: true }],
    [params.mint, {}],
    [params.dustRecipientTokenAccount ?? params.dustRecipient, { isWritable: true }],
    [params.destination ?? params.destinationLamports, { isWritable: true }],
    [params.tokenProgram, {}],
    [params.optimisticStatePda, {}],
  ]) {
    const meta = optionalAccountMeta(value, flags);
    if (meta) keys.push(meta);
  }
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeOpenBetInstruction({ name: "CloseBet" }),
  };
}

export function buildClosePoolInstruction(params) {
  const keys = [];
  const owner = params.creator ?? params.owner ?? params.caller;
  const poolPda = params.poolPda ?? params.pool;
  const ownerMeta = optionalAccountMeta(owner, { isSigner: true });
  if (ownerMeta) keys.push(ownerMeta);
  keys.push(accountMeta(poolPda, { isWritable: true }));
  for (const [value, flags] of [
    [params.vaultAuthPda ?? params.vaultAuth, {}],
    [params.vaultPda ?? params.vault, { isWritable: true }],
    [params.mint, {}],
    [params.dustRecipientTokenAccount ?? params.dustRecipient, { isWritable: true }],
    [params.destination ?? params.destinationLamports, { isWritable: true }],
    [params.tokenProgram, {}],
    [params.optimisticStatePda, {}],
  ]) {
    const meta = optionalAccountMeta(value, flags);
    if (meta) keys.push(meta);
  }
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeOpenBetInstruction({ name: "ClosePool" }),
  };
}

export function buildCloseOrderInstruction(params) {
  const keys = [];
  const owner = params.maker ?? params.owner ?? params.caller;
  const orderPda = resolveOrderPda(params);
  const ownerMeta = optionalAccountMeta(owner, { isSigner: true });
  if (ownerMeta) keys.push(ownerMeta);
  keys.push(accountMeta(orderPda, { isWritable: true }));
  for (const [value, flags] of [
    [params.vaultAuthPda ?? params.vaultAuth, {}],
    [params.vaultPda ?? params.vault, { isWritable: true }],
    [params.mint, {}],
    [params.dustRecipientTokenAccount ?? params.dustRecipient, { isWritable: true }],
    [params.destination ?? params.destinationLamports, { isWritable: true }],
    [params.tokenProgram, {}],
    [params.optimisticStatePda, {}],
  ]) {
    const meta = optionalAccountMeta(value, flags);
    if (meta) keys.push(meta);
  }
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeOpenBetInstruction({ name: "CloseOrder" }),
  };
}

export function buildCloseOrderFillInstruction(params) {
  const keys = [];
  const fillerMeta = optionalAccountMeta(params.filler, { isSigner: true });
  if (fillerMeta) keys.push(fillerMeta);
  keys.push(accountMeta(resolveOrderPda(params)));
  keys.push(accountMeta(params.orderFill ?? params.orderFillPda ?? params.fillPda, { isWritable: true }));
  const destinationMeta = optionalAccountMeta(
    params.destination ?? params.destinationLamports,
    { isWritable: true },
  );
  if (destinationMeta) keys.push(destinationMeta);
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys,
    data: encodeOpenBetInstruction({ name: "CloseOrderFill" }),
  };
}

export function buildClaimPoolInstruction(params) {
  const poolPda = params.poolPda ?? params.pool;
  return {
    programId: requirePubkey(params.programId, "programId"),
    keys: [
      accountMeta(params.bettor, { isSigner: true }),
      accountMeta(poolPda, { isWritable: true }),
      accountMeta(params.positionPda, { isWritable: true }),
      accountMeta(params.vaultAuthPda ?? params.vaultAuth),
      accountMeta(params.vaultPda ?? params.vault, { isWritable: true }),
      accountMeta(params.mint),
      accountMeta(params.recipientTokenAccount, { isWritable: true }),
      accountMeta(params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID),
    ],
    data: encodeOpenBetInstruction({ name: "ClaimPool" }),
  };
}

export function buildSetComputeUnitLimitInstruction(units) {
  const numeric = typeof units === "bigint" ? Number(units) : units;
  if (!Number.isInteger(numeric) || numeric < 0 || numeric > 0xffffffff) {
    throw new SolanaWireError(`Compute unit limit must be a u32, got: ${String(units)}`);
  }
  return {
    programId: COMPUTE_BUDGET_PROGRAM_ID,
    keys: [],
    data: concatBytes([new Uint8Array([2]), encodeU32LE(numeric)]),
  };
}

export function buildSetComputeUnitPriceInstruction(microLamports) {
  const value = typeof microLamports === "bigint" ? microLamports : BigInt(microLamports);
  if (value < 0n || value > U64_MAX) {
    throw new SolanaWireError(`Compute unit price must be a u64, got: ${String(microLamports)}`);
  }
  return {
    programId: COMPUTE_BUDGET_PROGRAM_ID,
    keys: [],
    data: concatBytes([new Uint8Array([3]), encodeU64LE(value)]),
  };
}

/* -------------------------------------------------------------------------- */
/* Canonical messages & off-chain signatures                                  */
/* -------------------------------------------------------------------------- */

function assertPrintableEnvelope(message, label) {
  if (!isPrintableAscii(message) || message.includes("\u0000") || message.endsWith("\n")) {
    throw new SolanaWireError(`${label} must be printable ASCII UTF-8 without a trailing newline`);
  }
  return message;
}

function requireI64Value(value, label) {
  let parsed;
  if (typeof value === "bigint") parsed = value;
  else if (typeof value === "number" && Number.isInteger(value)) parsed = BigInt(value);
  else if (typeof value === "string" && /^-?\d+$/.test(value)) parsed = BigInt(value);
  else throw new SolanaWireError(`${label} must be an integer`);
  return requireI64(parsed, label);
}

function requireU64Value(value, label) {
  let parsed;
  if (typeof value === "bigint") parsed = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) parsed = BigInt(value);
  else if (typeof value === "string" && /^\d+$/.test(value)) parsed = BigInt(value);
  else throw new SolanaWireError(`${label} must be an unsigned integer`);
  return requireU64(parsed, label);
}

function normalizeKind(kind, marketKind) {
  if (kind === "core" || kind === "pool" || kind === "order") return kind;
  if (marketKind === 1 || marketKind === "1" || marketKind === "Core") return "core";
  if (marketKind === 2 || marketKind === "2" || marketKind === "Pool") return "pool";
  if (marketKind === 3 || marketKind === "3" || marketKind === "Order") return "order";
  throw new SolanaWireError(
    `kind must be "core", "pool", or "order", got: ${String(kind ?? marketKind)}`,
  );
}

function requireOutcome(value, label, max) {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(numeric) || numeric < 0 || numeric > max) {
    throw new SolanaWireError(`${label} must be an integer in 0..=${max}, got: ${String(value)}`);
  }
  return numeric;
}

export function formatSolanaMutualResolveMessage(message) {
  const programId = requireNonDefaultPubkey(message.programId, "MutualResolve.program");
  const betPda = requireNonDefaultPubkey(message.betPda ?? message.bet, "MutualResolve.bet");
  const createdSlot = requireU64Value(message.createdSlot ?? message.slot, "MutualResolve.slot");
  const outcome = requireOutcome(message.outcome, "MutualResolve.outcome", 2);
  const deadline = requireI64Value(message.deadline, "MutualResolve.deadline");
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

export function formatSolanaPoolInviteMessage(message) {
  const programId = requireNonDefaultPubkey(message.programId, "PoolInvite.program");
  const poolPda = requireNonDefaultPubkey(message.poolPda ?? message.pool, "PoolInvite.pool");
  const bettor = requireNonDefaultPubkey(message.bettor, "PoolInvite.bettor");
  const createdSlot = requireU64Value(message.createdSlot ?? message.slot, "PoolInvite.slot");
  const deadline = requireI64Value(message.deadline, "PoolInvite.deadline");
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

export function formatSolanaOrderInviteMessage(message) {
  const programId = requireNonDefaultPubkey(message.programId, "OrderInvite.program");
  const orderPda = requireNonDefaultPubkey(
    message.orderPda ?? message.order ?? message.marketPda,
    "OrderInvite.order",
  );
  const createdSlot = requireU64Value(message.createdSlot ?? message.slot, "OrderInvite.created_slot");
  const filler = requireNonDefaultPubkey(message.filler, "OrderInvite.filler");
  const deadline = requireI64Value(message.deadline, "OrderInvite.deadline");
  return assertPrintableEnvelope(
    [
      "OpenBetSolanaOrderInvite",
      `program: ${programId}`,
      `order: ${orderPda}`,
      `created_slot: ${createdSlot.toString()}`,
      `filler: ${filler}`,
      `deadline: ${deadline.toString()}`,
    ].join("\n"),
    "OrderInvite message",
  );
}

export function formatSolanaWitnessVoteMessage(message) {
  const kind = normalizeKind(message.kind, message.marketKind);
  const programId = requireNonDefaultPubkey(message.programId, "WitnessVote.program");
  const marketPda = requireNonDefaultPubkey(message.marketPda ?? message.market, "WitnessVote.market");
  const createdSlot = requireU64Value(message.createdSlot ?? message.slot, "WitnessVote.slot");
  const outcome = requireOutcome(message.outcome, "WitnessVote.outcome", 255);
  return assertPrintableEnvelope(
    [
      "OpenBet Solana v1 - WitnessVote",
      `program: ${programId}`,
      `kind: ${kind}`,
      `market: ${marketPda}`,
      `slot: ${createdSlot.toString()}`,
      `outcome: ${outcome}`,
    ].join("\n"),
    "WitnessVote message",
  );
}

export function formatSolanaArbitrateVoteMessage(message) {
  const kind = normalizeKind(message.kind, message.marketKind);
  const programId = requireNonDefaultPubkey(message.programId, "ArbitrateVote.program");
  const marketPda = requireNonDefaultPubkey(message.marketPda ?? message.market, "ArbitrateVote.market");
  const createdSlot = requireU64Value(message.createdSlot ?? message.slot, "ArbitrateVote.slot");
  const rulingOutcome = requireOutcome(
    message.rulingOutcome ?? message.outcome,
    "ArbitrateVote.ruling",
    255,
  );
  const refundBothBonds = message.refundBothBonds === true ? 1 : message.refundBothBonds === false ? 0 : null;
  if (refundBothBonds === null) {
    throw new SolanaWireError("ArbitrateVote.refundBothBonds must be a boolean");
  }
  return assertPrintableEnvelope(
    [
      "OpenBetSolanaArbitrateVote v1",
      `program: ${programId}`,
      `kind: ${kind}`,
      `market: ${marketPda}`,
      `slot: ${createdSlot.toString()}`,
      `ruling: ${rulingOutcome}`,
      `refund_both_bonds: ${refundBothBonds}`,
    ].join("\n"),
    "ArbitrateVote message",
  );
}

// Conventional aliases used by callers importing from this module.
export const formatArbitrateVoteMessage = formatSolanaArbitrateVoteMessage;
export const formatMutualResolveMessage = formatSolanaMutualResolveMessage;
export const formatPoolInviteMessage = formatSolanaPoolInviteMessage;
export const formatWitnessVoteMessage = formatSolanaWitnessVoteMessage;
export const formatOrderInviteMessage = formatSolanaOrderInviteMessage;

export function signSolanaOffchainMessage(secretKeySeed, messageUtf8) {
  if (!(secretKeySeed instanceof Uint8Array) || secretKeySeed.length !== 32) {
    throw new SolanaWireError("Ed25519 secret keys must be 32-byte seeds");
  }
  if (typeof messageUtf8 !== "string" || messageUtf8.length === 0) {
    throw new SolanaWireError("Off-chain messages must be non-empty strings");
  }
  return ed25519.sign(utf8ToBytes(messageUtf8), secretKeySeed);
}

export function decodeSignature64(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (/^(0x)?[0-9a-fA-F]{128}$/.test(trimmed)) {
    try {
      const bytes = hexToBytes(trimmed);
      return bytes.length === 64 ? bytes : null;
    } catch {
      return null;
    }
  }
  try {
    const bytes = decodeBase58(trimmed);
    return bytes.length === 64 ? bytes : null;
  } catch {
    return null;
  }
}

export function verifySolanaOffchainSignature(pubkeyBase58, messageUtf8, signatureHexOrBase58) {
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
/* Legacy transaction compilation                                             */
/* -------------------------------------------------------------------------- */

export function solanaAccount(pubkey, flags = {}) {
  return accountMeta(pubkey, flags);
}

export function encodeShortVec(value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new SolanaWireError(`shortvec length must be a non-negative integer, got ${String(value)}`);
  }
  const out = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining > 0) byte |= 0x80;
    out.push(byte);
  } while (remaining > 0);
  return new Uint8Array(out);
}

export function compileLegacyTransactionMessage(params) {
  const feePayer = requirePubkey(params.feePayer, "feePayer");
  const recentBlockhashBytes = pubkeyToBytes(requirePubkey(params.recentBlockhash, "recentBlockhash"));
  if (!Array.isArray(params.instructions) || params.instructions.length === 0) {
    throw new SolanaWireError("A Solana transaction requires at least one instruction");
  }

  const flags = new Map();
  const register = (pubkey, isSigner, isWritable) => {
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

  const buckets = [[], [], [], []];
  const bucketOf = (entry) => {
    if (entry.isSigner) return entry.isWritable ? 0 : 1;
    return entry.isWritable ? 2 : 3;
  };
  for (const entry of flags.values()) buckets[bucketOf(entry)].push(entry);
  const feePayerEntry = flags.get(feePayer);
  const feePayerIndex = buckets[0].indexOf(feePayerEntry);
  if (feePayerIndex > 0) {
    buckets[0].splice(feePayerIndex, 1);
    buckets[0].unshift(feePayerEntry);
  }

  const accountKeys = [...buckets[0], ...buckets[1], ...buckets[2], ...buckets[3]];
  const indexByKey = new Map();
  accountKeys.forEach((entry, index) => indexByKey.set(entry.pubkey, index));
  const signersOrder = accountKeys.filter((entry) => entry.isSigner).map((entry) => entry.pubkey);
  const requiredSignatures = signersOrder.length;
  if (requiredSignatures > 255) throw new SolanaWireError("Legacy transactions support at most 255 signers");
  if (accountKeys.length > 256) throw new SolanaWireError("Legacy transactions support at most 256 account keys");

  const instructionPayloads = [];
  for (const instruction of params.instructions) {
    const accountIndices = instruction.keys.map((key) => {
      const accountIndex = indexByKey.get(requirePubkey(key.pubkey, "instruction account"));
      if (accountIndex === undefined) throw new SolanaWireError(`Instruction account missing: ${key.pubkey}`);
      return accountIndex;
    });
    const programIndex = indexByKey.get(requirePubkey(instruction.programId, "instruction programId"));
    if (programIndex === undefined) throw new SolanaWireError(`Instruction programId missing: ${instruction.programId}`);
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
    new Uint8Array([
      requiredSignatures,
      buckets[1].length,
      buckets[3].length,
    ]),
    encodeShortVec(accountKeys.length),
    concatBytes(accountKeys.map((entry) => pubkeyToBytes(entry.pubkey))),
    recentBlockhashBytes,
    encodeShortVec(params.instructions.length),
    ...instructionPayloads,
  ]);

  const estimatedPacketBytes = messageBytes.length + 1 + ED25519_SIGNATURE_LENGTH * requiredSignatures;
  if (estimatedPacketBytes > PACKET_DATA_SIZE) {
    throw new SolanaWireError(
      `Solana transaction packet is ${estimatedPacketBytes} bytes, exceeding the ${PACKET_DATA_SIZE}-byte limit`,
    );
  }

  return {
    messageBytes,
    signersOrder,
    accountKeys: accountKeys.map((entry) => entry.pubkey),
    requiredSignatures,
    estimatedPacketBytes,
  };
}

export function serializeLegacyTransactionPacket(messageBytes, signatures) {
  if (signatures.length > 255) throw new SolanaWireError("Legacy transactions support at most 255 signatures");
  for (const signature of signatures) {
    if (!(signature instanceof Uint8Array) || signature.length !== 64) {
      throw new SolanaWireError("Transaction signatures must be 64 bytes of Ed25519 data");
    }
  }
  const packet = concatBytes([encodeShortVec(signatures.length), ...signatures, messageBytes]);
  if (packet.length > PACKET_DATA_SIZE) {
    throw new SolanaWireError(`Solana transaction packet is ${packet.length} bytes, exceeding ${PACKET_DATA_SIZE}`);
  }
  return packet;
}

/* -------------------------------------------------------------------------- */
/* Minimal Solana JSON-RPC client                                             */
/* -------------------------------------------------------------------------- */

function toBigIntSafe(value) {
  if (value === undefined || value === null) return 0n;
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

export function decodeAccountValue(value) {
  if (!value) return null;
  let data;
  if (Array.isArray(value.data)) {
    data = base64ToBytes(value.data[0]);
  } else if (typeof value.data === "string") {
    data = base64ToBytes(value.data);
  } else {
    data = new Uint8Array(0);
  }
  return {
    lamports: toBigIntSafe(value.lamports),
    owner: typeof value.owner === "string" ? value.owner : "",
    executable: value.executable === true,
    rentEpoch: toBigIntSafe(value.rentEpoch),
    space: typeof value.space === "number" ? value.space : data.length,
    data,
  };
}

export class SolanaRpcError extends Error {
  constructor(message, code = null, data = null) {
    super(message);
    this.name = "SolanaRpcError";
    this.code = code;
    this.data = data;
  }
}

export class SolanaRpcClient {
  constructor(options = {}) {
    const url = typeof options.url === "string" ? options.url.trim() : "";
    if (!url) throw new SolanaRpcError("SolanaRpcClient requires a non-empty RPC URL");
    this.url = url;
    this.fetchImpl = options.fetchImpl ?? options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") {
      throw new SolanaRpcError("No fetch implementation available for Solana JSON-RPC");
    }
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.commitment = options.commitment ?? "confirmed";
    this.nextRequestId = 0;
  }

  async request(method, params) {
    this.nextRequestId += 1;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    const fetchFn = this.fetchImpl;
    try {
      const response = await fetchFn(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: this.nextRequestId, method, params }),
        signal: controller?.signal,
      });
      if (!response.ok) {
        throw new SolanaRpcError(`Solana JSON-RPC HTTP ${response.status} for ${method}`);
      }
      const payload = await response.json();
      if (payload.error) {
        throw new SolanaRpcError(
          `Solana JSON-RPC ${method} failed (${payload.error.code ?? "unknown"}): ${payload.error.message ?? "unknown error"}`,
          payload.error.code ?? null,
          payload.error.data ?? null,
        );
      }
      if (payload.result === undefined) {
        throw new SolanaRpcError(`Solana JSON-RPC ${method} returned no result`);
      }
      return payload.result;
    } catch (error) {
      if (error instanceof SolanaRpcError) throw error;
      throw new SolanaRpcError(`Solana JSON-RPC ${method} transport error: ${error.message}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async getGenesisHash() {
    const result = await this.request("getGenesisHash", []);
    const parsed = parseSolanaPubkey(result, { allowDefault: true });
    if (parsed === null) throw new SolanaRpcError(`getGenesisHash returned malformed hash: ${String(result)}`);
    return parsed;
  }

  async getSlot(commitment = this.commitment) {
    return this.request("getSlot", [{ commitment }]);
  }

  async getLatestBlockhash(commitment = this.commitment) {
    const result = await this.request("getLatestBlockhash", [{ commitment }]);
    const blockhash = parseSolanaPubkey(result?.value?.blockhash, { allowDefault: true });
    if (blockhash === null || !Number.isInteger(result?.value?.lastValidBlockHeight)) {
      throw new SolanaRpcError("getLatestBlockhash returned a malformed result");
    }
    return { blockhash, lastValidBlockHeight: result.value.lastValidBlockHeight };
  }

  async getAccountInfo(pubkey, options = {}) {
    const config = { encoding: "base64", commitment: options.commitment ?? this.commitment };
    if (options.dataSlice) config.dataSlice = options.dataSlice;
    const result = await this.request("getAccountInfo", [
      requirePubkey(pubkey, "pubkey"),
      config,
    ]);
    return decodeAccountValue(result?.value);
  }

  async getAccountData(pubkey) {
    const info = await this.getAccountInfo(pubkey);
    return info ? info.data : null;
  }

  async getProgramAccounts(programId, options = {}) {
    const normalizedProgramId = requirePubkey(programId, "programId");
    const config = {
      encoding: "base64",
      commitment: options.commitment ?? this.commitment,
    };
    if (options.filters) config.filters = options.filters;
    if (options.dataSlice) config.dataSlice = options.dataSlice;
    const rawResult = await this.request("getProgramAccounts", [normalizedProgramId, config]);
    const entries = Array.isArray(rawResult) ? rawResult : (rawResult?.value ?? []);
    const accounts = [];
    for (const entry of entries) {
      if (!entry || typeof entry.pubkey !== "string") continue;
      const info = decodeAccountValue(entry.account);
      if (!info) continue;
      const address = parseSolanaPubkey(entry.pubkey, { allowDefault: true });
      if (address === null) continue;
      accounts.push({
        pubkey: address,
        ...info,
        // `getProgramAccounts` is program-scoped; tolerate minimal RPC mocks
        // that omit `owner` while still filtering mismatched owners.
        owner: info.owner || normalizedProgramId,
      });
    }
    return accounts;
  }

  /** Reads the on-chain Clock sysvar unix timestamp (seconds). */
  async getClockUnixTimestamp() {
    const data = await this.getAccountData(SYSVAR_CLOCK_ID);
    if (data === null || data.length < 40) {
      throw new SolanaRpcError("Clock sysvar account is missing or malformed");
    }
    return readI64LE(data, 32);
  }

  async sendTransaction(transaction, options = {}) {
    const encoded = typeof transaction === "string" ? transaction : bytesToBase64(transaction);
    return this.request("sendTransaction", [
      encoded,
      {
        encoding: "base64",
        skipPreflight: options.skipPreflight ?? false,
        preflightCommitment: options.preflightCommitment ?? this.commitment,
        maxRetries: options.maxRetries ?? 3,
      },
    ]);
  }

  async getSignatureStatuses(signatures, searchTransactionHistory = false) {
    const result = await this.request("getSignatureStatuses", [[...signatures], { searchTransactionHistory }]);
    return (result?.value ?? []).map((entry) => {
      if (!entry) return null;
      return {
        slot: entry.slot ?? 0,
        confirmations: entry.confirmations ?? null,
        err: entry.err ?? null,
        confirmationStatus: entry.confirmationStatus ?? null,
      };
    });
  }

  async getRecentPrioritizationFees(addresses = []) {
    const result = await this.request("getRecentPrioritizationFees", [
      Array.isArray(addresses) ? addresses : [addresses],
    ]);
    return Array.isArray(result) ? result : [];
  }
}

/** Decodes any OpenBet program-owned account by its 8-byte discriminator. */
export function decodeOpenBetProgramAccount(data) {
  if (!(data instanceof Uint8Array) || data.length < 8) return null;
  const header = bytesToHex(data.subarray(0, 8));
  if (header === bytesToHex(BET_DISCRIMINATOR)) {
    return { type: "BetAccount", account: decodeBetAccount(data) };
  }
  if (header === bytesToHex(POOL_DISCRIMINATOR)) {
    return { type: "PoolAccount", account: decodePoolAccount(data) };
  }
  if (header === bytesToHex(POOL_POSITION_DISCRIMINATOR)) {
    return { type: "PoolPositionAccount", account: decodePoolPositionAccount(data) };
  }
  if (header === bytesToHex(WITNESS_SET_DISCRIMINATOR)) {
    return { type: "WitnessSetAccount", account: decodeWitnessSetAccount(data) };
  }
  if (header === bytesToHex(VOTE_TALLY_DISCRIMINATOR)) {
    return { type: "VoteTallyAccount", account: decodeVoteTallyAccount(data) };
  }
  if (header === bytesToHex(OPTIMISTIC_STATE_DISCRIMINATOR)) {
    return { type: "OptimisticStateAccount", account: decodeOptimisticStateAccount(data) };
  }
  if (header === bytesToHex(OPTIMISTIC_TALLY_DISCRIMINATOR)) {
    return { type: "OptimisticTallyAccount", account: decodeOptimisticTallyAccount(data) };
  }
  if (header === bytesToHex(ORDER_DISCRIMINATOR)) {
    return { type: "OrderAccount", account: decodeOrderAccount(data) };
  }
  if (header === bytesToHex(ORDER_FILL_DISCRIMINATOR)) {
    return { type: "OrderFillAccount", account: decodeOrderFillAccount(data) };
  }
  if (header === bytesToHex(CLOSED_MARKET_DISCRIMINATOR)) {
    const tombstone = decodeMarketTombstone(data);
    if (tombstone) return { type: "ClosedMarketTombstone", account: tombstone };
  }
  return null;
}
