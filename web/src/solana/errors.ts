/**
 * Decodes Solana `ProgramError::Custom(code)` failures into localized
 * human-readable messages (`solana/SPEC.md` §6, codes 0..=38).
 *
 * Accepts raw JSON-RPC `InstructionError: [idx, { Custom: code }]` payloads,
 * `sendTransaction` simulation logs containing `custom program error: 0x...`,
 * and nested `Error` / `cause` / `data` objects.
 */

import { formatTemplate } from "../i18n/index";
import type { TranslationDictionary } from "../i18n/types";
import { getOpenBetSolanaErrorName } from "./codecs";

const MAX_DEPTH = 8;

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

/** Extracts an `OpenBetSolanaError` custom code from an RPC or wallet error, if present. */
export function extractSolanaOpenBetErrorCode(error: unknown): number | null {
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

/**
 * Decodes a Solana RPC, simulation log, or wallet error into a localized
 * message. Known custom codes `0..=38` map to `dict.errors.solana.<Variant>`;
 * unknown failures fall back to the localized unknown-error templates.
 */
export function decodeSolanaOpenBetError(error: unknown, dict: TranslationDictionary): string {
  const code = extractSolanaOpenBetErrorCode(error);
  if (code !== null) {
    const name = getOpenBetSolanaErrorName(code);
    if (name !== null) return dict.errors.solana[name];
  }

  const detail = extractDetail(error);
  if (detail) {
    return formatTemplate(dict.errors.UnknownErrorWithDetail, { message: detail });
  }
  return dict.errors.UnknownError;
}
