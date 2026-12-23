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
import { isSolanaCluster, type SolanaCluster } from "../config/solana";
import { isBase58Signature, parseSolanaPubkey } from "../solana/base58";
import type { PythConfig } from "../solana/codecs";

export type MarketKind = "core" | "pool" | "order";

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
  cid?: string;
}

export interface ParsedMarketQuery extends MarketRef {
  payload?: string;
  inviteBettor?: Address;
  inviteDeadline?: bigint;
  inviteSig?: Hex;
  cid?: string;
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

/**
 * Validates an IPFS CIDv1 using the `raw` codec and `sha2-256` multihash in
 * lowercase RFC 4648 base32 (`b` multibase prefix). The exact length is 59
 * characters and every such CID is self-authenticating once decoded.
 */
export function isValidIpfsRawCidV1(cid: string): boolean {
  return typeof cid === "string" && /^bafkrei[a-z2-7]{52}$/.test(cid);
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
  if (params.kind !== "core" && params.kind !== "pool" && params.kind !== "order") {
    throw new RangeError("kind must be 'core', 'pool', or 'order'");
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
  if (params.cid !== undefined && params.cid !== "") {
    if (!isValidIpfsRawCidV1(params.cid)) {
      throw new RangeError("cid must be a valid IPFS CIDv1 raw sha2-256 value");
    }
    search.set("cid", params.cid);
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

  const kind: MarketKind | null =
    kindRaw === "core" ? "core" : kindRaw === "pool" ? "pool" : kindRaw === "order" ? "order" : null;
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

  const cid = search.get("cid");
  if (cid !== null && cid !== "") {
    if (!isValidIpfsRawCidV1(cid)) return null;
    parsed.cid = cid;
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

function encodeCanonicalTermsInternal(envelope: TermsEnvelopeV1): {
  sanitized: TermsEnvelopeV1;
  rawBytes: Uint8Array;
} {
  const sanitized = sanitizeTermsEnvelope(envelope);
  const canonicalJson = serializeTermsEnvelope(sanitized);
  return { sanitized, rawBytes: new TextEncoder().encode(canonicalJson) };
}

/**
 * Returns the exact canonical UTF-8 bytes committed by `termsHash` and hashed
 * by `computeIpfsRawCidV1`. Keeping one canonicalizer prevents cache/IPFS hash
 * drift from a second serialization implementation.
 */
export function encodeCanonicalTermsBytes(envelope: TermsEnvelopeV1): Uint8Array {
  return encodeCanonicalTermsInternal(envelope).rawBytes;
}

/**
 * Canonicalizes and encodes TermsEnvelopeV1:
 *   1. sanitize display text and NFC-normalize every field,
 *   2. serialize strict canonical JSON in fixed key order,
 *   3. hash the exact UTF-8 raw bytes with keccak256 for termsHash,
 *   4. encode those raw bytes as unpadded URL-safe base64url.
 */
export function encodeTermsPayload(envelope: TermsEnvelopeV1): EncodedTermsPayload {
  const { sanitized, rawBytes } = encodeCanonicalTermsInternal(envelope);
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

/* -------------------------------------------------------------------------- */
/* Solana market deep links                                                   */
/* -------------------------------------------------------------------------- */

export interface SolanaMarketRef {
  family: "solana";
  cluster: SolanaCluster;
  kind: MarketKind;
  program: string;
  market: string;
}

export interface SolanaMarketQueryParams {
  cluster: SolanaCluster;
  kind: MarketKind;
  program: string;
  market: string;
  payload?: string;
  inviteBettor?: string;
  inviteDeadline?: bigint | string | number;
  inviteSig?: string;
  cid?: string;
}

export interface ParsedSolanaMarketQuery extends SolanaMarketRef {
  payload?: string;
  inviteBettor?: string;
  /** Deadline as an exact uint64 integer. */
  inviteDeadline?: bigint;
  /** 64-byte hex (`0x` + 128 hex chars) or Base58 Ed25519 signature. */
  inviteSig?: string;
  cid?: string;
}

const MAX_UINT64 = (1n << 64n) - 1n;
const SOLANA_INVITE_SIG_HEX = /^0x[0-9a-fA-F]{128}$/;

function parseSolanaUint64(value: bigint | string | number): bigint | null {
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
    return parsed >= 0n && parsed <= MAX_UINT64 ? parsed : null;
  } catch {
    return null;
  }
}

function parseSolanaMarketPubkey(value: string | null | undefined): string | null {
  // Base58 is case-sensitive: preserve the exact canonical encoding and never
  // lowercase program or market addresses.
  return parseSolanaPubkey(value);
}

function isValidSolanaInviteSig(value: string): boolean {
  const trimmed = value.trim();
  return SOLANA_INVITE_SIG_HEX.test(trimmed) || isBase58Signature(trimmed);
}

/**
 * Stable storage/cache key for a Solana market. Base58 is case-sensitive, so
 * both the program and market pubkeys are preserved verbatim.
 */
export function solanaMarketStorageKey(ref: SolanaMarketRef): string {
  return `${ref.cluster}:${ref.kind}:${ref.program}:${ref.market}`;
}

/**
 * Builds the canonical Solana market deep-link query string:
 * `family=solana&cluster=...&kind=...&program=...&market=...` plus optional
 * terms payload and PoolInvite parameters.
 */
export function buildSolanaMarketQuery(params: SolanaMarketQueryParams): string {
  if (!isSolanaCluster(params.cluster)) {
    throw new RangeError("cluster must be 'mainnet-beta', 'devnet', or 'localnet'");
  }
  if (params.kind !== "core" && params.kind !== "pool" && params.kind !== "order") {
    throw new RangeError("kind must be 'core', 'pool', or 'order'");
  }
  const program = parseSolanaMarketPubkey(params.program);
  if (!program) throw new RangeError("program must be a valid non-default Base58 pubkey");
  const market = parseSolanaMarketPubkey(params.market);
  if (!market) throw new RangeError("market must be a valid non-default Base58 pubkey");

  const search = new URLSearchParams();
  search.set("family", "solana");
  search.set("cluster", params.cluster);
  search.set("kind", params.kind);
  search.set("program", program);
  search.set("market", market);

  if (params.payload !== undefined) {
    if (!isBase64UrlPayload(params.payload)) {
      throw new RangeError("payload must be URL-safe base64");
    }
    search.set("payload", params.payload);
  }
  if (params.inviteBettor !== undefined) {
    const bettor = parseSolanaMarketPubkey(params.inviteBettor);
    if (!bettor) throw new RangeError("inviteBettor must be a valid non-default Base58 pubkey");
    search.set("inviteBettor", bettor);
  }
  if (params.inviteDeadline !== undefined) {
    const deadline = parseSolanaUint64(params.inviteDeadline);
    if (deadline === null) throw new RangeError("inviteDeadline must be a uint64");
    search.set("inviteDeadline", deadline.toString());
  }
  if (params.inviteSig !== undefined) {
    const trimmed = params.inviteSig.trim();
    if (!isValidSolanaInviteSig(trimmed)) {
      throw new RangeError("inviteSig must be a 64-byte hex or Base58 Ed25519 signature");
    }
    search.set("inviteSig", trimmed);
  }
  if (params.cid !== undefined && params.cid !== "") {
    if (!isValidIpfsRawCidV1(params.cid)) {
      throw new RangeError("cid must be a valid IPFS CIDv1 raw sha2-256 value");
    }
    search.set("cid", params.cid);
  }

  return search.toString();
}

const EVM_ONLY_QUERY_KEYS = ["chain", "contract", "id"] as const;
const SOLANA_ONLY_QUERY_KEYS = ["cluster", "program", "market"] as const;

function readQuerySearch(input: URLSearchParams | string): URLSearchParams | null {
  if (typeof input === "string") {
    return new URLSearchParams(input.startsWith("?") ? input.slice(1) : input);
  }
  if (input instanceof URLSearchParams) return input;
  return null;
}

/**
 * Derives the chain family from a deep-link query for pre-hydration init.
 * Returns null for missing, unknown, or mixed-family queries so callers keep
 * their fail-closed default instead of guessing across chains.
 */
export function deriveChainFamilyFromQuery(
  input: URLSearchParams | string,
): "evm" | "solana" | null {
  const search = readQuerySearch(input);
  if (!search) return null;

  const family = search.get("family");
  if (family !== null && family !== "evm" && family !== "solana") return null;

  const hasEvmOnlyKeys = EVM_ONLY_QUERY_KEYS.some((key) => search.has(key));
  const hasSolanaOnlyKeys = SOLANA_ONLY_QUERY_KEYS.some((key) => search.has(key));
  if (hasEvmOnlyKeys && hasSolanaOnlyKeys) return null;

  if (family === "solana") {
    if (hasEvmOnlyKeys) return null;
    return "solana";
  }
  if (family === "evm") {
    if (hasSolanaOnlyKeys) return null;
    return "evm";
  }
  if (hasSolanaOnlyKeys) {
    return parseSolanaMarketQuery(search) ? "solana" : null;
  }
  if (hasEvmOnlyKeys) return "evm";
  return null;
}

const INVITE_SECRET_QUERY_KEYS = ["inviteSig", "inviteBettor", "inviteDeadline"] as const;

/**
 * Removes private invite parameters from a deep-link query before it is used
 * in public social share or OG image URLs.
 */
export function stripInviteSecretsFromQuery(input: URLSearchParams | string): string {
  const search = readQuerySearch(input);
  if (!search) return "";
  const sanitized = new URLSearchParams(search);
  for (const key of INVITE_SECRET_QUERY_KEYS) {
    sanitized.delete(key);
  }
  return sanitized.toString();
}

/** Builds a public social share URL with invite secrets stripped. */
export function buildSocialShareUrl(
  companionUrl: string,
  marketQuery: URLSearchParams | string,
): string {
  if (typeof companionUrl !== "string") {
    throw new RangeError("companionUrl must be a non-empty URL");
  }
  const base = companionUrl.trim().replace(/\/+$/, "");
  if (!base) throw new RangeError("companionUrl must be a non-empty URL");
  const sanitized = stripInviteSecretsFromQuery(marketQuery);
  return sanitized ? `${base}/v1/share?${sanitized}` : `${base}/v1/share`;
}

/**
 * Parses a Solana market deep-link query. Returns null when family, cluster,
 * program, market, or any optional field is missing or malformed so untrusted
 * links fail closed. Exact Base58 case is always preserved.
 */
export function parseSolanaMarketQuery(
  input: URLSearchParams | string,
): ParsedSolanaMarketQuery | null {
  let search: URLSearchParams;
  if (typeof input === "string") {
    search = new URLSearchParams(input.startsWith("?") ? input.slice(1) : input);
  } else if (input instanceof URLSearchParams) {
    search = input;
  } else {
    return null;
  }

  if (search.get("family") !== "solana") return null;
  if (EVM_ONLY_QUERY_KEYS.some((key) => search.has(key))) return null;

  const clusterRaw = search.get("cluster");
  const kindRaw = search.get("kind");
  const programRaw = search.get("program");
  const marketRaw = search.get("market");
  if (!clusterRaw || !kindRaw || !programRaw || !marketRaw) return null;
  if (!isSolanaCluster(clusterRaw)) return null;

  const kind: MarketKind | null =
    kindRaw === "core" ? "core" : kindRaw === "pool" ? "pool" : kindRaw === "order" ? "order" : null;
  if (!kind) return null;

  const program = parseSolanaMarketPubkey(programRaw);
  if (!program) return null;
  const market = parseSolanaMarketPubkey(marketRaw);
  if (!market) return null;

  const parsed: ParsedSolanaMarketQuery = {
    family: "solana",
    cluster: clusterRaw,
    kind,
    program,
    market,
  };

  const payload = search.get("payload");
  if (payload !== null && payload !== "") {
    if (!isBase64UrlPayload(payload)) return null;
    parsed.payload = payload;
  }

  const inviteBettor = search.get("inviteBettor");
  if (inviteBettor !== null && inviteBettor !== "") {
    const bettor = parseSolanaMarketPubkey(inviteBettor);
    if (!bettor) return null;
    parsed.inviteBettor = bettor;
  }

  const inviteDeadline = search.get("inviteDeadline");
  if (inviteDeadline !== null && inviteDeadline !== "") {
    if (!/^\d+$/.test(inviteDeadline.trim())) return null;
    const deadline = parseSolanaUint64(inviteDeadline);
    if (deadline === null) return null;
    parsed.inviteDeadline = deadline;
  }

  const inviteSig = search.get("inviteSig");
  if (inviteSig !== null && inviteSig !== "") {
    if (!isValidSolanaInviteSig(inviteSig)) return null;
    parsed.inviteSig = inviteSig.trim();
  }

  const cid = search.get("cid");
  if (cid !== null && cid !== "") {
    if (!isValidIpfsRawCidV1(cid)) return null;
    parsed.cid = cid;
  }

  return parsed;
}

const PYTH_MODE_KEYS = {
  ExpiryGte: "EXPIRY_GTE",
  ExpiryLte: "EXPIRY_LTE",
  TouchGte: "TOUCH_GTE",
  TouchLte: "TOUCH_LTE",
} as const;

const MAX_PYTH_FORMAT_EXPONENT = 38;

/**
 * Formats a Pyth integer price scaled by `10^expo` using pure bigint decimal
 * arithmetic (zero floating point).
 */
export function formatPythPrice(targetPrice: bigint, expectedExpo: number): string {
  if (!Number.isInteger(expectedExpo)) {
    throw new RangeError(`Pyth expectedExpo must be an integer, got: ${String(expectedExpo)}`);
  }
  if (Math.abs(expectedExpo) > MAX_PYTH_FORMAT_EXPONENT) {
    // Bounding the bigint exponent keeps extreme/untrusted on-chain exponents
    // O(1) instead of allocating multi-megabyte powers of ten or throwing.
    if (targetPrice === 0n) return "0";
    return `${targetPrice.toString()}e${expectedExpo > 0 ? "+" : ""}${expectedExpo.toString()}`;
  }
  const negative = targetPrice < 0n;
  const absolute = negative ? -targetPrice : targetPrice;
  let formatted: string;
  if (expectedExpo >= 0) {
    formatted = (absolute * 10n ** BigInt(expectedExpo)).toString();
  } else {
    const decimals = -expectedExpo;
    const scale = 10n ** BigInt(decimals);
    const whole = absolute / scale;
    const fraction = (absolute % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
    formatted = fraction.length > 0 ? `${whole.toString()}.${fraction}` : whole.toString();
  }
  return negative && formatted !== "0" ? `-${formatted}` : formatted;
}

/**
 * Derives non-spoofable outcome 1 / outcome 2 labels from the on-chain
 * `PythConfig`, so free-text terms outcomes can never invert GTE/LTE price
 * direction. Callers should pass a shortened `feed_id` prefix as `feedLabel`
 * for unverified feeds.
 */
export function derivePythOutcomeLabels(
  config: PythConfig,
  feedLabel: string,
  dict: TranslationDictionary,
): ChainlinkOutcomeLabels {
  const modeKey = PYTH_MODE_KEYS[config.mode];
  if (!modeKey) {
    throw new RangeError(`Unsupported Pyth mode: ${String(config.mode)}`);
  }
  const target = formatPythPrice(config.targetPrice, config.expectedExpo);
  const symbol = sanitizeDisplayText(feedLabel.trim());
  const templates = dict.resolvers.chainlinkPrice.outcomeLabels[modeKey];
  return {
    outcome1: formatTemplate(templates.outcome1, { symbol, target }),
    outcome2: formatTemplate(templates.outcome2, { symbol, target }),
  };
}
