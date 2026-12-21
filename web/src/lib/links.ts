import {
  getAddress,
  isAddress,
  isHex,
  keccak256,
  zeroHash,
  type Address,
  type Hex,
} from "viem";

import type { TranslationDictionary } from "../i18n/types";
import { formatTemplate } from "../i18n/index";
import { formatTokenAmount } from "./math";
import type { ChainlinkConfig } from "./codecs";

export type MarketKind = "core" | "pool";

export interface MarketRef {
  chainId: number;
  kind: MarketKind;
  contract: Address;
  id: bigint;
}

export interface MarketQueryParams {
  chainId: number;
  kind: MarketKind;
  contract: Address;
  id: bigint | string | number;
  payload?: string;
  inviteBettor?: Address;
  inviteDeadline?: bigint | string | number;
  inviteSig?: Hex;
}

export interface ParsedMarketQuery extends MarketRef {
  payload?: string;
  inviteBettor?: Address;
  inviteDeadline?: bigint;
  inviteSig?: Hex;
}

const MAX_UINT256 = (1n << 256n) - 1n;

function parseNonZeroAddress(value: string): Address | null {
  const trimmed = value.trim();
  if (!trimmed || !isAddress(trimmed)) return null;
  try {
    const checksummed = getAddress(trimmed);
    return /^0x0{40}$/i.test(checksummed) ? null : checksummed;
  } catch {
    return null;
  }
}

function parsePositiveSafeInt(value: string | number): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseUintBigInt(value: bigint | string | number): bigint | null {
  try {
    let parsed: bigint;
    if (typeof value === "bigint") {
      parsed = value;
    } else if (typeof value === "number") {
      if (!Number.isSafeInteger(value)) return null;
      parsed = BigInt(value);
    } else if (typeof value === "string") {
      const trimmed = value.trim();
      if (!/^\d+$/.test(trimmed)) return null;
      parsed = BigInt(trimmed);
    } else {
      return null;
    }
    return parsed >= 0n && parsed <= MAX_UINT256 ? parsed : null;
  } catch {
    return null;
  }
}

function isBase64UrlPayload(value: string): boolean {
  return /^[A-Za-z0-9_-]+={0,2}$/.test(value);
}

function isHexBytes(value: string): value is Hex {
  return /^0x[0-9a-fA-F]*$/.test(value) && value.length % 2 === 0 && isHex(value);
}

/** Stable storage/cache key for a market across deep links and browser storage. */
export function marketStorageKey(ref: MarketRef): string {
  return `${ref.chainId}:${ref.kind}:${ref.contract.toLowerCase()}:${ref.id.toString()}`;
}

/**
 * Builds the canonical market deep-link query string. Only the `kind` field is
 * used (never `mode` or `type`).
 */
export function buildMarketQuery(params: MarketQueryParams): string {
  const chainId = parsePositiveSafeInt(params.chainId);
  if (chainId === null) throw new RangeError("chainId must be a positive safe integer");
  if (params.kind !== "core" && params.kind !== "pool") {
    throw new RangeError("kind must be 'core' or 'pool'");
  }
  const contract = parseNonZeroAddress(params.contract);
  if (!contract) throw new RangeError("contract must be a valid non-zero address");
  const id = parseUintBigInt(params.id);
  if (id === null) throw new RangeError("id must be a non-negative uint256");

  const search = new URLSearchParams();
  search.set("chain", chainId.toString());
  search.set("kind", params.kind);
  search.set("contract", contract);
  search.set("id", id.toString());

  if (params.payload !== undefined) {
    if (!isBase64UrlPayload(params.payload)) {
      throw new RangeError("payload must be URL-safe base64");
    }
    search.set("payload", params.payload);
  }
  if (params.inviteBettor !== undefined) {
    const bettor = parseNonZeroAddress(params.inviteBettor);
    if (!bettor) throw new RangeError("inviteBettor must be a valid non-zero address");
    search.set("inviteBettor", bettor);
  }
  if (params.inviteDeadline !== undefined) {
    const deadline = parseUintBigInt(params.inviteDeadline);
    if (deadline === null) throw new RangeError("inviteDeadline must be a non-negative uint256");
    search.set("inviteDeadline", deadline.toString());
  }
  if (params.inviteSig !== undefined) {
    if (!isHexBytes(params.inviteSig) || params.inviteSig.length <= 2) {
      throw new RangeError("inviteSig must be a non-empty hex signature");
    }
    search.set("inviteSig", params.inviteSig);
  }

  return search.toString();
}

/**
 * Parses a deep-link query. Returns null when required fields are missing or
 * malformed, so untrusted links fail closed before any contract interaction.
 */
export function parseMarketQuery(input: URLSearchParams | string): ParsedMarketQuery | null {
  let search: URLSearchParams;
  if (typeof input === "string") {
    search = new URLSearchParams(input.startsWith("?") ? input.slice(1) : input);
  } else if (input instanceof URLSearchParams) {
    search = input;
  } else {
    return null;
  }

  const chainRaw = search.get("chain");
  const kindRaw = search.get("kind");
  const contractRaw = search.get("contract");
  const idRaw = search.get("id");
  if (!chainRaw || !kindRaw || !contractRaw || !idRaw) return null;

  const chainId = parsePositiveSafeInt(chainRaw);
  if (chainId === null) return null;

  const kind: MarketKind | null = kindRaw === "core" ? "core" : kindRaw === "pool" ? "pool" : null;
  if (!kind) return null;

  const contract = parseNonZeroAddress(contractRaw);
  if (!contract) return null;

  if (!/^\d+$/.test(idRaw.trim())) return null;
  const id = parseUintBigInt(idRaw);
  if (id === null) return null;

  const parsed: ParsedMarketQuery = {
    chainId,
    kind,
    contract,
    id,
  };

  const payload = search.get("payload");
  if (payload !== null && payload !== "") {
    if (!isBase64UrlPayload(payload)) return null;
    parsed.payload = payload;
  }

  const inviteBettor = search.get("inviteBettor");
  if (inviteBettor !== null && inviteBettor !== "") {
    const bettor = parseNonZeroAddress(inviteBettor);
    if (!bettor) return null;
    parsed.inviteBettor = bettor;
  }

  const inviteDeadline = search.get("inviteDeadline");
  if (inviteDeadline !== null && inviteDeadline !== "") {
    if (!/^\d+$/.test(inviteDeadline.trim())) return null;
    const deadline = parseUintBigInt(inviteDeadline);
    if (deadline === null) return null;
    parsed.inviteDeadline = deadline;
  }

  const inviteSig = search.get("inviteSig");
  if (inviteSig !== null && inviteSig !== "") {
    if (!isHexBytes(inviteSig) || inviteSig.length <= 2) return null;
    parsed.inviteSig = inviteSig;
  }

  return parsed;
}

export interface TermsEnvelopeV1 {
  v: 1;
  title: string;
  description?: string;
  outcomes?: string[];
}

const BIDI_AND_ZERO_WIDTH_PATTERN = /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/**
 * Removes bidi override/isolate and zero-width characters, then normalizes
 * the visible text to Unicode NFC.
 */
export function sanitizeDisplayText(s: string): string {
  if (typeof s !== "string") return "";
  return s.replace(BIDI_AND_ZERO_WIDTH_PATTERN, "").normalize("NFC");
}

function sanitizeTermsEnvelope(envelope: TermsEnvelopeV1): TermsEnvelopeV1 {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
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

  const sanitized: TermsEnvelopeV1 = {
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

function serializeTermsEnvelope(envelope: TermsEnvelopeV1): string {
  const ordered: TermsEnvelopeV1 = {
    v: 1,
    title: envelope.title,
  };
  if (envelope.description !== undefined) ordered.description = envelope.description;
  if (envelope.outcomes !== undefined) ordered.outcomes = envelope.outcomes;
  return JSON.stringify(ordered);
}

function parseTermsEnvelopeJson(text: string): TermsEnvelopeV1 | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const candidate = parsed as Record<string, unknown>;
  if (candidate.v !== 1 || typeof candidate.title !== "string") return null;
  if (candidate.description !== undefined && typeof candidate.description !== "string") return null;
  if (
    candidate.outcomes !== undefined &&
    (!Array.isArray(candidate.outcomes) ||
      candidate.outcomes.some((item) => typeof item !== "string"))
  ) {
    return null;
  }
  try {
    return sanitizeTermsEnvelope({
      v: 1,
      title: candidate.title,
      ...(typeof candidate.description === "string" ? { description: candidate.description } : {}),
      ...(Array.isArray(candidate.outcomes)
        ? { outcomes: candidate.outcomes as string[] }
        : {}),
    });
  } catch {
    return null;
  }
}

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_LOOKUP: ReadonlyMap<string, number> = new Map(
  Array.from(BASE64URL_ALPHABET).map((char, index) => [char, index]),
);

function bytesToBase64Url(bytes: Uint8Array): string {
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

function base64UrlToBytes(input: string): Uint8Array {
  if (typeof input !== "string") throw new Error("Payload must be a string");
  const trimmed = input.trim();
  if (!trimmed || !/^[A-Za-z0-9_-]+={0,2}$/.test(trimmed)) {
    throw new Error("Invalid base64url payload");
  }
  const unpadded = trimmed.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) {
    throw new Error("Invalid base64url payload length");
  }
  const bytes: number[] = [];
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

export interface EncodedTermsPayload {
  payload: string;
  termsHash: Hex;
  envelope: TermsEnvelopeV1;
}

/**
 * Canonicalizes and encodes TermsEnvelopeV1:
 *   1. sanitize display text and NFC-normalize every field,
 *   2. serialize strict canonical JSON in fixed key order,
 *   3. hash the exact UTF-8 raw bytes with keccak256 for termsHash,
 *   4. encode those raw bytes as unpadded URL-safe base64url.
 */
export function encodeTermsPayload(envelope: TermsEnvelopeV1): EncodedTermsPayload {
  const sanitized = sanitizeTermsEnvelope(envelope);
  const canonicalJson = serializeTermsEnvelope(sanitized);
  const rawBytes = new TextEncoder().encode(canonicalJson);
  return {
    payload: bytesToBase64Url(rawBytes),
    termsHash: keccak256(rawBytes),
    envelope: sanitized,
  };
}

export type TermsVerificationStatus =
  | "verified"
  | "mismatch"
  | "uncommitted"
  | "missing-payload";

export interface TermsVerificationResult {
  status: TermsVerificationStatus;
  envelope: TermsEnvelopeV1 | null;
  computedHash?: Hex | null;
}

function tryDecodeEnvelope(rawBytes: Uint8Array): TermsEnvelopeV1 | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    return parseTermsEnvelopeJson(text);
  } catch {
    return null;
  }
}

/**
 * Verifies a TermsEnvelopeV1 payload against an on-chain termsHash. The hash
 * is always computed over the exact raw bytes BEFORE JSON.parse or any NFC /
 * sanitization normalization, preserving byte-level commitment integrity.
 */
export function verifyTermsPayload(
  payloadBase64Url: string | null | undefined,
  onChainTermsHash: Hex,
): TermsVerificationResult {
  const expectedHash = typeof onChainTermsHash === "string" ? onChainTermsHash.toLowerCase() : "";

  if (expectedHash === zeroHash.toLowerCase()) {
    let envelope: TermsEnvelopeV1 | null = null;
    if (payloadBase64Url) {
      try {
        envelope = tryDecodeEnvelope(base64UrlToBytes(payloadBase64Url));
      } catch {
        envelope = null;
      }
    }
    return { status: "uncommitted", envelope };
  }

  if (!payloadBase64Url) {
    return { status: "missing-payload", envelope: null };
  }

  let rawBytes: Uint8Array;
  try {
    rawBytes = base64UrlToBytes(payloadBase64Url);
  } catch {
    return { status: "mismatch", computedHash: null, envelope: null };
  }

  const computedHash = keccak256(rawBytes);
  const envelope = tryDecodeEnvelope(rawBytes);
  const status: TermsVerificationStatus =
    computedHash.toLowerCase() === expectedHash ? "verified" : "mismatch";

  return { status, computedHash, envelope };
}

const CHAINLINK_MODE_KEYS = [
  "EXPIRY_GTE",
  "EXPIRY_LTE",
  "TOUCH_GTE",
  "TOUCH_LTE",
] as const;

export interface ChainlinkOutcomeLabels {
  outcome1: string;
  outcome2: string;
}

/**
 * Derives non-spoofable outcome 1 / outcome 2 labels directly from the on-chain
 * ChainlinkConfig so a pool creator cannot invert outcome semantics in free-form
 * terms text.
 */
export function deriveChainlinkOutcomeLabels(
  config: ChainlinkConfig,
  decimals: number,
  feedSymbol: string,
  dict: TranslationDictionary,
): ChainlinkOutcomeLabels {
  const modeKey = CHAINLINK_MODE_KEYS[config.mode];
  if (!modeKey) {
    throw new RangeError(`Unsupported Chainlink mode: ${String(config.mode)}`);
  }
  const target = formatTokenAmount(config.targetPrice, decimals);
  const symbol = sanitizeDisplayText(feedSymbol.trim());
  const templates = dict.resolvers.chainlinkPrice.outcomeLabels[modeKey];
  return {
    outcome1: formatTemplate(templates.outcome1, { symbol, target }),
    outcome2: formatTemplate(templates.outcome2, { symbol, target }),
  };
}
