/**
 * Byte-level helpers shared by the pure-TypeScript OpenBet Solana SDK.
 *
 * Everything here is browser-native (no Node `Buffer`) so the module can be
 * bundled into the static-export Next.js frontend.
 */

const HEX_ALPHABET = "0123456789abcdef";

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export class SolanaBytesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolanaBytesError";
  }
}

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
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

export function utf8ToBytes(value: string): Uint8Array {
  return textEncoder.encode(value);
}

export function bytesToUtf8(bytes: Uint8Array): string {
  try {
    return textDecoder.decode(bytes);
  } catch (error) {
    throw new SolanaBytesError(`Invalid UTF-8 byte sequence: ${(error as Error).message}`);
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    out += HEX_ALPHABET[byte >> 4];
    out += HEX_ALPHABET[byte & 0x0f];
  }
  return out;
}

/** Strict hex decoder. Accepts an optional `0x` prefix and upper/lower case. */
export function hexToBytes(value: string): Uint8Array {
  if (typeof value !== "string") {
    throw new SolanaBytesError("hexToBytes expects a string");
  }
  let hex = value.startsWith("0x") || value.startsWith("0X") ? value.slice(2) : value;
  if (hex.length % 2 !== 0) {
    throw new SolanaBytesError(`Hex string must have an even length, got ${hex.length}`);
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const high = hexDigit(hex.charCodeAt(i * 2));
    const low = hexDigit(hex.charCodeAt(i * 2 + 1));
    out[i] = (high << 4) | low;
  }
  return out;
}

function hexDigit(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  throw new SolanaBytesError(`Invalid hex character: ${String.fromCharCode(code)}`);
}

export function bytesToBase64(bytes: Uint8Array): string {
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

/** Strict base64 decoder (padded or unpadded, embedded whitespace ignored). */
export function base64ToBytes(value: string): Uint8Array {
  if (typeof value !== "string") {
    throw new SolanaBytesError("base64ToBytes expects a string");
  }
  const compact = value.replace(/\s+/g, "");
  const withoutPadding = compact.replace(/=+$/, "");
  const padding = compact.length - withoutPadding.length;
  if (compact.length % 4 !== 0 && padding > 0) {
    throw new SolanaBytesError("Invalid base64 padding");
  }
  if (withoutPadding.length % 4 === 1) {
    throw new SolanaBytesError("Invalid base64 length");
  }
  if (padding > 2) {
    throw new SolanaBytesError("Invalid base64 padding");
  }

  const outLength = Math.floor((withoutPadding.length * 3) / 4);
  const out = new Uint8Array(outLength);
  let outOffset = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < withoutPadding.length; i += 1) {
    const code = withoutPadding.charCodeAt(i);
    const digit = code < 128 ? BASE64_LOOKUP[code] : -1;
    if (digit < 0) {
      throw new SolanaBytesError(`Invalid base64 character: ${withoutPadding[i]}`);
    }
    buffer = (buffer << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[outOffset] = (buffer >> bits) & 0xff;
      outOffset += 1;
    }
  }
  if (outOffset !== outLength) {
    throw new SolanaBytesError("Invalid base64 payload length");
  }
  return out;
}

export function encodeU16LE(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new SolanaBytesError(`u16 out of range: ${value}`);
  }
  return new Uint8Array([value & 0xff, (value >> 8) & 0xff]);
}

export function encodeU32LE(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new SolanaBytesError(`u32 out of range: ${value}`);
  }
  const out = new Uint8Array(4);
  out[0] = value & 0xff;
  out[1] = (value >>> 8) & 0xff;
  out[2] = (value >>> 16) & 0xff;
  out[3] = (value >>> 24) & 0xff;
  return out;
}

export function encodeI32LE(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
    throw new SolanaBytesError(`i32 out of range: ${value}`);
  }
  return encodeU32LE(value >>> 0);
}

const U64_MASK = (1n << 64n) - 1n;
const U64_MAX = U64_MASK;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

export function encodeU64LE(value: bigint): Uint8Array {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) {
    throw new SolanaBytesError(`u64 out of range: ${String(value)}`);
  }
  const out = new Uint8Array(8);
  let remaining = value;
  for (let i = 0; i < 8; i += 1) {
    out[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return out;
}

export function encodeI64LE(value: bigint): Uint8Array {
  if (typeof value !== "bigint" || value < I64_MIN || value > I64_MAX) {
    throw new SolanaBytesError(`i64 out of range: ${String(value)}`);
  }
  return encodeU64LE(BigInt.asUintN(64, value));
}

export function readU32LE(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > bytes.length) {
    throw new SolanaBytesError(`Cannot read u32 at offset ${offset}: buffer length ${bytes.length}`);
  }
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

export function readI32LE(bytes: Uint8Array, offset: number): number {
  return readU32LE(bytes, offset) | 0;
}

export function readU64LE(bytes: Uint8Array, offset: number): bigint {
  if (offset < 0 || offset + 8 > bytes.length) {
    throw new SolanaBytesError(`Cannot read u64 at offset ${offset}: buffer length ${bytes.length}`);
  }
  let value = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    value = (value << 8n) | BigInt(bytes[offset + i]);
  }
  return value;
}

export function readI64LE(bytes: Uint8Array, offset: number): bigint {
  return BigInt.asIntN(64, readU64LE(bytes, offset));
}

/** Restricts a string to the printable-ASCII envelope required by `solana/SPEC.md` §3. */
export function isPrintableAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const allowed = code === 0x0a || (code >= 0x20 && code <= 0x7e);
    if (!allowed) return false;
  }
  return true;
}
