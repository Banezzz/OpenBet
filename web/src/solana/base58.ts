/**
 * Bitcoin-alphabet Base58 codec and Solana program/sysvar address constants.
 *
 * Solana uses the Bitcoin Base58 alphabet with no checksum, and encodes 32-byte
 * public keys (43-44 characters, or 32 `1`s for the all-zero System Program).
 */

import { SolanaBytesError } from "./bytes";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE58_ALPHABET.length; i += 1) {
    table[BASE58_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

export const SYS_PROGRAM_ID = "11111111111111111111111111111111";
export const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const SYSVAR_RENT_ID = "SysvarRent111111111111111111111111111111111";
export const SYSVAR_CLOCK_ID = "SysvarC1ock11111111111111111111111111111111";
export const SYSVAR_INSTRUCTIONS_ID = "Sysvar1nstructions1111111111111111111111111";
export const ED25519_PROGRAM_ID = "Ed25519SigVerify111111111111111111111111111";
export const BPF_UPGRADEABLE_LOADER_ID = "BPFLoaderUpgradeab1e11111111111111111111111";

export const SOLANA_PUBKEY_BYTES = 32;

export class SolanaBase58Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolanaBase58Error";
  }
}

/** Encodes raw bytes with the Bitcoin/Solana Base58 alphabet. */
export function encodeBase58(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) {
    throw new SolanaBase58Error("encodeBase58 expects a Uint8Array");
  }
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;

  // Little-endian base-58 digits of the non-zero suffix.
  const digits: number[] = [];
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

/** Decodes a Bitcoin/Solana Base58 string into raw bytes. */
export function decodeBase58(value: string): Uint8Array {
  if (typeof value !== "string") {
    throw new SolanaBase58Error("decodeBase58 expects a string");
  }
  let zeros = 0;
  while (zeros < value.length && value[zeros] === "1") zeros += 1;

  const bytes: number[] = [];
  for (let i = zeros; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const digit = code < 128 ? BASE58_LOOKUP[code] : -1;
    if (digit < 0) {
      throw new SolanaBase58Error(`Invalid Base58 character: ${value[i]}`);
    }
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

export interface ParseSolanaPubkeyOptions {
  /** Accept the all-zero System Program address (`11111111111111111111111111111111`). */
  readonly allowDefault?: boolean;
}

/**
 * Validates a Base58-encoded 32-byte Solana public key and returns its
 * canonical encoding, or `null` when the input is not a valid public key.
 *
 * The all-zero System Program address is rejected unless `allowDefault` is set,
 * because every OpenBet account/market/witness pubkey must be non-default.
 */
export function parseSolanaPubkey(
  value: string | null | undefined,
  options: ParseSolanaPubkeyOptions = {},
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 44) return null;
  let bytes: Uint8Array;
  try {
    bytes = decodeBase58(trimmed);
  } catch {
    return null;
  }
  if (bytes.length !== SOLANA_PUBKEY_BYTES) return null;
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

/** Decodes a validated Base58 public key into 32 bytes; throws otherwise. */
export function pubkeyToBytes(value: string): Uint8Array {
  const canonical = parseSolanaPubkey(value, { allowDefault: true });
  if (canonical === null) {
    throw new SolanaBase58Error(`Invalid Solana public key: ${String(value)}`);
  }
  return decodeBase58(canonical);
}

/** Validates a 32-byte Solana public key and returns its canonical Base58 form. */
export function bytesToPubkey(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array) || bytes.length !== SOLANA_PUBKEY_BYTES) {
    throw new SolanaBytesError(
      `Solana public keys must be exactly ${SOLANA_PUBKEY_BYTES} bytes, got ${bytes?.length ?? "non-bytes"}`,
    );
  }
  return encodeBase58(bytes);
}

/** Returns true when the input is a valid 32-byte Base58 Ed25519 signature (64 bytes). */
export function isBase58Signature(value: string | null | undefined): value is string {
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
