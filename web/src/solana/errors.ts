/**
 * Decodes Solana `ProgramError::Custom(code)` failures into localized
 * human-readable messages (`solana/SPEC.md` §6, codes 0..=53).
 *
 * Accepts raw JSON-RPC `InstructionError: [idx, { Custom: code }]` payloads,
 * `sendTransaction` simulation logs containing `custom program error: 0x...`,
 * and nested `Error` / `cause` / `data` objects.
 */

import { formatTemplate } from "../i18n/index";
import type { TranslationDictionary } from "../i18n/types";
import { isUserRejectedError } from "../lib/wallet-rejection";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  BPF_UPGRADEABLE_LOADER_ID,
  ED25519_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYS_PROGRAM_ID,
} from "./base58";
import { getOpenBetSolanaErrorName } from "./codecs";

const MAX_DEPTH = 8;

const KNOWN_FOREIGN_PROGRAM_IDS = new Set([
  SPL_TOKEN_PROGRAM_ID,
  SYS_PROGRAM_ID,
  ED25519_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  BPF_UPGRADEABLE_LOADER_ID,
]);

const PROGRAM_FAILURE_PATTERN =
  /Program\s+([1-9A-HJ-NP-Za-km-z]{32,44})\s+failed:\s*custom program error:/gi;

function parseDecimalCode(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0xffffffff ? parsed : null;
}

function parseHexCode(value: string): number | null {
  if (!/^[0-9a-fA-F]+$/.test(value)) return null;
  const parsed = Number.parseInt(value, 16);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0xffffffff ? parsed : null;
}

function parseCodeString(text: string): number | null {
  if (!text) return null;

  const instructionError = text.match(
    /InstructionError["']?\s*:\s*\[\s*\d+\s*,\s*\{\s*["']?Custom["']?\s*:\s*(\d+)\s*\}/i,
  );
  if (instructionError) {
    const code = parseDecimalCode(instructionError[1]);
    if (code !== null) return code;
  }

  const hexLog = text.match(/custom program error:\s*0x([0-9a-fA-F]+)/i);
  if (hexLog) {
    const code = parseHexCode(hexLog[1]);
    if (code !== null) return code;
  }

  const decimalLog = text.match(/custom program error:\s*(\d+)/i);
  if (decimalLog) {
    const code = parseDecimalCode(decimalLog[1]);
    if (code !== null) return code;
  }

  const custom = text.match(/["']?Custom["']?\s*:\s*(\d+)/i);
  if (custom) {
    const code = parseDecimalCode(custom[1]);
    if (code !== null) return code;
  }

  return null;
}

function parseInstructionErrorValue(value: unknown): number | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const detail = value[1];
  if (typeof detail === "object" && detail !== null && !Array.isArray(detail)) {
    const custom = (detail as Record<string, unknown>).Custom;
    if (typeof custom === "number" && Number.isInteger(custom) && custom >= 0) return custom;
    if (typeof custom === "string") return parseDecimalCode(custom);
  }
  return null;
}

function searchErrorValue(value: unknown, depth: number, seen: Set<unknown>): number | null {
  if (value === null || value === undefined || depth > MAX_DEPTH) return null;
  if (typeof value === "string") return parseCodeString(value);
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return null;
  }
  if (typeof value === "object") {
    if (seen.has(value)) return null;
    seen.add(value);
  }

  if (value instanceof Error) {
    const fromMessage = parseCodeString(value.message);
    if (fromMessage !== null) return fromMessage;
    const record = value as unknown as Record<string, unknown>;
    for (const key of ["cause", "data", "err", "logs", "transactionLogs"]) {
      if (key in record) {
        const found = searchErrorValue(record[key], depth + 1, seen);
        if (found !== null) return found;
      }
    }
    return null;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = searchErrorValue(item, depth + 1, seen);
      if (found !== null) return found;
    }
    return null;
  }

  const record = value as Record<string, unknown>;
  if ("InstructionError" in record) {
    const direct = parseInstructionErrorValue(record.InstructionError);
    if (direct !== null) return direct;
  }
  if ("Custom" in record) {
    const custom = record.Custom;
    if (typeof custom === "number" && Number.isInteger(custom) && custom >= 0) return custom;
    if (typeof custom === "string") {
      const parsed = parseDecimalCode(custom);
      if (parsed !== null) return parsed;
    }
  }

  for (const key of [
    "err",
    "error",
    "data",
    "cause",
    "logs",
    "transactionLogs",
    "message",
    "reason",
    "InstructionError",
  ]) {
    if (key in record) {
      const found = searchErrorValue(record[key], depth + 1, seen);
      if (found !== null) return found;
    }
  }

  return null;
}

function collectErrorLogStrings(
  value: unknown,
  depth: number,
  seen: Set<unknown>,
  out: string[],
): void {
  if (value === null || value === undefined || depth > MAX_DEPTH) return;
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (value instanceof Error) {
    if (typeof value.message === "string") out.push(value.message);
    const record = value as unknown as Record<string, unknown>;
    for (const key of ["cause", "data", "logs", "transactionLogs"]) {
      if (key in record) collectErrorLogStrings(record[key], depth + 1, seen, out);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectErrorLogStrings(item, depth + 1, seen, out);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of ["logs", "transactionLogs", "message", "cause", "data"]) {
    if (key in record) collectErrorLogStrings(record[key], depth + 1, seen, out);
  }
}

function findFailedProgramPubkeys(error: unknown): string[] {
  const strings: string[] = [];
  collectErrorLogStrings(error, 0, new Set(), strings);
  const pubkeys: string[] = [];
  for (const text of strings) {
    PROGRAM_FAILURE_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PROGRAM_FAILURE_PATTERN.exec(text)) !== null) {
      pubkeys.push(match[1]);
    }
  }
  return pubkeys;
}

/**
 * Extracts an `OpenBetSolanaError` custom code from an RPC or wallet error, if
 * present. Returns `null` when the error log identifies a foreign CPI program
 * (SPL Token, System, Ed25519, Associated Token, or BPF Upgradeable Loader) or
 * when `expectedProgramId` is supplied and the failing program differs from it.
 */
export function extractSolanaOpenBetErrorCode(
  error: unknown,
  expectedProgramId?: string,
): number | null {
  for (const pubkey of findFailedProgramPubkeys(error)) {
    if (KNOWN_FOREIGN_PROGRAM_IDS.has(pubkey)) return null;
    if (expectedProgramId !== undefined && pubkey !== expectedProgramId) return null;
  }
  return searchErrorValue(error, 0, new Set());
}

function extractDetail(error: unknown): string | null {
  if (typeof error === "string") return error.trim() || null;
  if (error instanceof Error) return error.message.trim() || null;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
    try {
      const serialized = JSON.stringify(error);
      return serialized && serialized !== "{}" ? serialized : null;
    } catch {
      return null;
    }
  }
  return null;
}

const OPTIMISTIC_ERROR_FALLBACKS: Readonly<
  Partial<Record<Exclude<ReturnType<typeof getOpenBetSolanaErrorName>, null>, string>>
> = {
  InvalidOptimisticConfig:
    "The OptimisticBond configuration is invalid (bond amount, windows, or deadline fit).",
  ProposalWindowClosed:
    "The challenge and settlement windows no longer fit before the resolve deadline.",
  ProposalAlreadyExists: "An optimistic proposal already exists for this market.",
  ChallengeWindowActive:
    "The optimistic challenge window is still active or already closed for this action.",
  SelfChallengeForbidden: "A proposer cannot challenge their own optimistic proposal.",
  OptimisticNotFinalized: "The optimistic proposal is not finalized yet.",
  OptimisticBondsUnclaimed:
    "All owed optimistic bond entitlements must be claimed before closing.",
  UnsupportedMint:
    "Unsupported collateral mint: OpenBet on Solana only accepts SOL (wSOL), USDC, and USDT.",
  MarketPayoutsUnclaimed:
    "All required payouts and claimed-stake tracking must be settled before closing the market.",
  InvalidFillLimits:
    "Invalid order fill limits: min_fill_amount must not exceed total_taker_stake or a non-zero max_fill_per_user.",
  OrderCapacityExceeded:
    "The fill exceeds the remaining order capacity or the per-filler maximum fill.",
  BelowMinFill: "The fill amount is below the effective minimum fill.",
  FillTooSmall: "The matched maker slice rounds down to zero.",
  OrderAlreadyFilled:
    "This order already has fills and cannot be cancelled, voided as unmatched, or filled further.",
  OrderUnmatched: "This order has no fills yet.",
};

/**
 * Decodes a Solana RPC, simulation log, or wallet error into a localized
 * message. Known custom codes `0..=53` map to `dict.errors.solana.<Variant>`
 * when that locale provides a translation, with an English fallback for the
 * v1.1/v1.2 codes `39..=53`; unknown failures fall back to the localized
 * unknown-error templates.
 */
export function decodeSolanaOpenBetError(
  error: unknown,
  dict: TranslationDictionary,
  expectedProgramId?: string,
): string {
  if (isUserRejectedError(error)) return dict.txToast.userRejected;

  const code = extractSolanaOpenBetErrorCode(error, expectedProgramId);
  if (code !== null) {
    const name = getOpenBetSolanaErrorName(code);
    if (name !== null) {
      const localized = (dict.errors.solana as unknown as Record<string, string | undefined>)[name];
      if (typeof localized === "string" && localized.length > 0) return localized;
      const fallback = OPTIMISTIC_ERROR_FALLBACKS[name];
      if (fallback !== undefined) return fallback;
    }
  }

  const detail = extractDetail(error);
  if (detail) {
    return formatTemplate(dict.errors.UnknownErrorWithDetail, { message: detail });
  }
  return dict.errors.UnknownError;
}
