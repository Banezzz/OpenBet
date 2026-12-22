/**
 * Pure-ESM canonical terms envelope, keccak256 verification, and deterministic
 * IPFS CIDv1 (`raw` multicodec + `sha2-256`, RFC 4648 lowercase Base32).
 *
 * Mirrors `web/src/lib/links.ts` byte-for-byte without importing TypeScript so
 * Node 22 scripts can share the exact commitment rules.
 */

import { sha256 } from "@noble/hashes/sha2";
import { keccak256 } from "viem";

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_LOOKUP = new Map(
  Array.from(BASE64URL_ALPHABET).map((char, index) => [char, index]),
);
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const BIDI_AND_ZERO_WIDTH_PATTERN = /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export function utf8ToBytes(value) {
  return textEncoder.encode(value);
}

export function bytesToUtf8(bytes) {
  return textDecoder.decode(bytes);
}

export function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function bytesToBase64Url(bytes) {
  let output = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : undefined;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : undefined;
    output += BASE64URL_ALPHABET[b0 >> 2];
    output += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    if (b1 !== undefined) {
      output += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    }
    if (b2 !== undefined) {
      output += BASE64URL_ALPHABET[b2 & 0x3f];
    }
  }
  return output;
}

export function base64UrlToBytes(input) {
  if (typeof input !== "string") throw new Error("Payload must be a string");
  const trimmed = input.trim();
  if (!trimmed || !/^[A-Za-z0-9_-]+={0,2}$/.test(trimmed)) {
    throw new Error("Invalid base64url payload");
  }
  const unpadded = trimmed.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) {
    throw new Error("Invalid base64url payload length");
  }
  const bytes = [];
  for (let i = 0; i < unpadded.length; i += 4) {
    const remaining = unpadded.length - i;
    const c0 = BASE64URL_LOOKUP.get(unpadded[i]);
    const c1 = BASE64URL_LOOKUP.get(unpadded[i + 1]);
    if (c0 === undefined || c1 === undefined) throw new Error("Invalid base64url payload");
    const c2 = remaining > 2 ? BASE64URL_LOOKUP.get(unpadded[i + 2]) : undefined;
    const c3 = remaining > 3 ? BASE64URL_LOOKUP.get(unpadded[i + 3]) : undefined;
    if (remaining > 2 && c2 === undefined) throw new Error("Invalid base64url payload");
    if (remaining > 3 && c3 === undefined) throw new Error("Invalid base64url payload");

    bytes.push((c0 << 2) | (c1 >> 4));
    if (c2 !== undefined) {
      bytes.push(((c1 & 0x0f) << 4) | (c2 >> 2));
      if (c3 !== undefined) {
        bytes.push(((c2 & 0x03) << 6) | c3);
      }
    }
  }
  return Uint8Array.from(bytes);
}

export function encodeBase32Lower(bytes) {
  let output = "";
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    buffer = (buffer << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32_ALPHABET[(buffer >> bits) & 0x1f];
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(buffer << (5 - bits)) & 0x1f];
  }
  return output;
}

/**
 * CIDv1 for raw bytes: version 1 (`0x01`), raw multicodec (`0x55`),
 * sha2-256 multihash (`0x12 0x20` + 32-byte digest), multibase base32 (`b`).
 */
export function computeCidV1Raw(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("computeCidV1Raw expects a Uint8Array");
  }
  const digest = sha256(bytes);
  const cidBytes = new Uint8Array(4 + digest.length);
  cidBytes[0] = 0x01;
  cidBytes[1] = 0x55;
  cidBytes[2] = 0x12;
  cidBytes[3] = 0x20;
  cidBytes.set(digest, 4);
  return `b${encodeBase32Lower(cidBytes)}`;
}

export const computeCidV1 = computeCidV1Raw;

export function keccak256Hex(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("keccak256Hex expects a Uint8Array");
  }
  return keccak256(bytes).toLowerCase();
}

/** Removes bidi override/isolate and zero-width characters, then normalizes to NFC. */
export function sanitizeDisplayText(value) {
  if (typeof value !== "string") return "";
  return value.replace(BIDI_AND_ZERO_WIDTH_PATTERN, "").normalize("NFC");
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates and sanitizes a `TermsEnvelopeV1` object. */
export function sanitizeTermsEnvelope(envelope) {
  if (!isPlainObject(envelope)) {
    throw new Error("Terms envelope must be an object");
  }
  if (envelope.v !== 1) throw new Error("Terms envelope version must be 1");
  if (typeof envelope.title !== "string") throw new Error("Terms envelope title must be a string");
  if (envelope.description !== undefined && typeof envelope.description !== "string") {
    throw new Error("Terms envelope description must be a string");
  }
  if (
    envelope.outcomes !== undefined &&
    (!Array.isArray(envelope.outcomes) || envelope.outcomes.some((item) => typeof item !== "string"))
  ) {
    throw new Error("Terms envelope outcomes must be an array of strings");
  }

  const sanitized = {
    v: 1,
    title: sanitizeDisplayText(envelope.title),
  };
  if (envelope.description !== undefined) {
    sanitized.description = sanitizeDisplayText(envelope.description);
  }
  if (envelope.outcomes !== undefined) {
    sanitized.outcomes = envelope.outcomes.map((item) => sanitizeDisplayText(item));
  }
  return sanitized;
}

/** Serializes a sanitized envelope in the fixed canonical key order. */
export function serializeTermsEnvelope(envelope) {
  const ordered = {
    v: 1,
    title: envelope.title,
  };
  if (envelope.description !== undefined) ordered.description = envelope.description;
  if (envelope.outcomes !== undefined) ordered.outcomes = envelope.outcomes;
  return JSON.stringify(ordered);
}

export function parseTermsEnvelopeJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.v !== 1 || typeof parsed.title !== "string") return null;
  if (parsed.description !== undefined && typeof parsed.description !== "string") return null;
  if (
    parsed.outcomes !== undefined &&
    (!Array.isArray(parsed.outcomes) ||
      parsed.outcomes.some((item) => typeof item !== "string"))
  ) {
    return null;
  }
  try {
    return sanitizeTermsEnvelope({
      v: 1,
      title: parsed.title,
      ...(typeof parsed.description === "string" ? { description: parsed.description } : {}),
      ...(Array.isArray(parsed.outcomes) ? { outcomes: parsed.outcomes } : {}),
    });
  } catch {
    return null;
  }
}

/** Canonicalizes and encodes a `TermsEnvelopeV1` exactly like the web client. */
export function encodeTermsPayload(envelope) {
  const sanitized = sanitizeTermsEnvelope(envelope);
  const canonicalJson = serializeTermsEnvelope(sanitized);
  const canonicalBytes = utf8ToBytes(canonicalJson);
  const termsHash = keccak256Hex(canonicalBytes);
  const payload = bytesToBase64Url(canonicalBytes);
  const cidV1 = computeCidV1Raw(canonicalBytes);
  return {
    envelope: sanitized,
    canonicalJson,
    canonicalBytes,
    payload,
    termsHash,
    cidV1,
  };
}

export const canonicalizeTermsEnvelope = encodeTermsPayload;

export function verifyTermsHash(bytesOrText, expectedTermsHash) {
  if (typeof expectedTermsHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(expectedTermsHash)) {
    return false;
  }
  const bytes =
    typeof bytesOrText === "string" ? utf8ToBytes(bytesOrText) : bytesOrText;
  if (!(bytes instanceof Uint8Array)) return false;
  return keccak256Hex(bytes) === expectedTermsHash.toLowerCase();
}
