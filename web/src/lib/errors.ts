import { decodeErrorResult, type Hex } from "viem";

import { ChainlinkPriceResolverABI } from "../abi/ChainlinkPriceResolver";
import { IERC20ErrorsABI } from "../abi/IERC20Errors";
import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { OpenBetNativeRouterABI } from "../abi/OpenBetNativeRouter";
import { OpenBetOrderABI } from "../abi/OpenBetOrder";
import { OpenBetPoolABI } from "../abi/OpenBetPool";
import { OptimisticBondResolverABI } from "../abi/OptimisticBondResolver";
import { SocialMultisigResolverABI } from "../abi/SocialMultisigResolver";
import { formatTemplate } from "../i18n/index";
import type { TranslationDictionary } from "../i18n/types";
import { recordDecodedError } from "./ux-metrics";
import { isUserRejectedError } from "./wallet-rejection";

export type TargetKind = "core" | "pool" | "order";

const SHARED_ERROR_ABI = [
  ...SocialMultisigResolverABI,
  ...ChainlinkPriceResolverABI,
  ...OptimisticBondResolverABI,
  ...OpenBetNativeRouterABI,
  ...IERC20ErrorsABI,
] as const;

const CORE_ERROR_ABI = [...OpenBetCoreABI, ...SHARED_ERROR_ABI] as const;
const POOL_ERROR_ABI = [...OpenBetPoolABI, ...SHARED_ERROR_ABI] as const;
const ORDER_ERROR_ABI = [...OpenBetOrderABI, ...SHARED_ERROR_ABI] as const;
/** Every OpenBet market, resolver, router and ERC-20 custom error. */
const ALL_ERROR_ABI = [
  ...OpenBetCoreABI,
  ...OpenBetPoolABI,
  ...OpenBetOrderABI,
  ...SHARED_ERROR_ABI,
] as const;
const KNOWN_CUSTOM_ERROR_NAMES: ReadonlySet<string> = new Set(
  ALL_ERROR_ABI.flatMap((item) => (item.type === "error" ? [item.name] : [])),
);

const CORE_STATUS_KEYS = ["NONE", "OPEN", "LOCKED", "CANCELLED", "RESOLVED"] as const;
const POOL_STATUS_KEYS = ["NONE", "OPEN", "RESOLVED"] as const;
const ORDER_STATUS_KEYS = ["NONE", "OPEN", "CANCELLED", "RESOLVED"] as const;

interface DecodedError {
  errorName: string;
  args: readonly unknown[];
}

function decodeHexError(
  data: string,
  abi: typeof CORE_ERROR_ABI | typeof POOL_ERROR_ABI | typeof ORDER_ERROR_ABI,
): DecodedError | null {
  if (!/^0x[0-9a-fA-F]{8,}$/.test(data) || data.length % 2 !== 0) return null;
  try {
    const decoded = decodeErrorResult({
      abi,
      data: data as Hex,
    });
    return {
      errorName: decoded.errorName,
      args: decoded.args ?? [],
    };
  } catch {
    return null;
  }
}

function readDecodedObject(value: unknown): DecodedError | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.errorName !== "string") return null;
  return {
    errorName: record.errorName,
    args: Array.isArray(record.args) ? record.args : [],
  };
}

function extractRevertError(
  err: unknown,
  abi: typeof CORE_ERROR_ABI | typeof POOL_ERROR_ABI | typeof ORDER_ERROR_ABI,
): DecodedError | null {
  const queue: unknown[] = [err];
  const seen = new Set<unknown>();

  for (let index = 0; index < queue.length && index < 24; index += 1) {
    const current = queue[index];
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const record = current as Record<string, unknown>;

    const direct = readDecodedObject(current);
    if (direct) return direct;

    const fromDataObject = readDecodedObject(record.data);
    if (fromDataObject) return fromDataObject;

    const hexCandidates: unknown[] = [record.data, record.raw];
    if (record.data && typeof record.data === "object") {
      hexCandidates.push((record.data as Record<string, unknown>).data);
    }
    if (record.error && typeof record.error === "object") {
      const nested = record.error as Record<string, unknown>;
      const nestedDecoded = readDecodedObject(nested);
      if (nestedDecoded) return nestedDecoded;
      hexCandidates.push(nested.data);
      queue.push(record.error);
    }
    for (const candidate of hexCandidates) {
      if (typeof candidate === "string" && candidate.startsWith("0x")) {
        const decoded = decodeHexError(candidate, abi);
        if (decoded) return decoded;
      }
    }

    for (const key of ["cause", "originalError", "data"] as const) {
      const next = record[key];
      if (next && typeof next === "object") {
        queue.push(next);
      } else if (typeof next === "string" && next.startsWith("0x")) {
        const decoded = decodeHexError(next, abi);
        if (decoded) return decoded;
      }
    }
  }
  return null;
}

function stringifyArg(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "bigint") return value.toString();
  return String(value);
}

function statusLabel(raw: unknown, targetKind: TargetKind, dict: TranslationDictionary): string {
  let index: number | null = null;
  if (typeof raw === "bigint") {
    if (raw >= 0n && raw <= 255n) index = Number(raw);
  } else if (typeof raw === "number" && Number.isInteger(raw)) {
    index = raw;
  } else if (typeof raw === "string" && /^\d+$/.test(raw)) {
    index = Number(raw);
  }

  if (index === null) return dict.common.unknown;
  if (targetKind === "core") {
    const key = CORE_STATUS_KEYS[index];
    if (key) return dict.core.status[key];
  } else if (targetKind === "order") {
    const key = ORDER_STATUS_KEYS[index];
    if (key) return dict.order.status[key];
  } else {
    const key = POOL_STATUS_KEYS[index];
    if (key) return dict.pool.status[key];
  }
  return `${dict.common.unknown} #${index.toString()}`;
}

function formatDecodedError(
  decoded: DecodedError,
  targetKind: TargetKind,
  dict: TranslationDictionary,
): string | null {
  const rawErrors = dict.errors as unknown as Record<string, unknown>;
  const template = rawErrors[decoded.errorName];
  if (typeof template !== "string") return null;

  const args = decoded.args;
  switch (decoded.errorName) {
    case "InvalidStatus":
      return formatTemplate(template, {
        expected: statusLabel(args[0], targetKind, dict),
        actual: statusLabel(args[1], targetKind, dict),
      });
    case "NotAWitness":
    case "DuplicateSigner":
    case "StakedWitnessForbidden":
    case "InvalidWitnessSignature":
    case "NotAnArbiter":
    case "DuplicateArbiter":
    case "StakedArbiterForbidden":
    case "InvalidArbiterSignature":
      return formatTemplate(template, { signer: stringifyArg(args[0]) });
    case "ERC20InsufficientAllowance":
      return formatTemplate(template, {
        spender: stringifyArg(args[0]),
        allowance: stringifyArg(args[1]),
        needed: stringifyArg(args[2]),
      });
    case "ERC20InsufficientBalance":
      return formatTemplate(template, {
        sender: stringifyArg(args[0]),
        balance: stringifyArg(args[1]),
        needed: stringifyArg(args[2]),
      });
    case "ERC20InvalidApprover":
      return formatTemplate(template, { approver: stringifyArg(args[0]) });
    case "ERC20InvalidReceiver":
      return formatTemplate(template, { receiver: stringifyArg(args[0]) });
    case "ERC20InvalidSender":
      return formatTemplate(template, { sender: stringifyArg(args[0]) });
    case "ERC20InvalidSpender":
      return formatTemplate(template, { spender: stringifyArg(args[0]) });
    case "SafeERC20FailedOperation":
      return formatTemplate(template, { token: stringifyArg(args[0]) });
    case "StringTooLong":
      return formatTemplate(template, { str: stringifyArg(args[0]) });
    default:
      return template;
  }
}

function extractDetail(err: unknown): string {
  if (typeof err === "string") return err.trim();
  if (!err || typeof err !== "object") return "";

  const queue: unknown[] = [err];
  const seen = new Set<unknown>();
  for (let index = 0; index < queue.length && index < 12; index += 1) {
    const current = queue[index];
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const record = current as Record<string, unknown>;

    for (const key of ["shortMessage", "reason", "message"] as const) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) {
        const firstLine = value.trim().split("\n")[0]?.trim();
        if (firstLine && firstLine !== "execution reverted") return firstLine;
      }
    }
    for (const key of ["cause", "originalError", "error"] as const) {
      const next = record[key];
      if (next && typeof next === "object") queue.push(next);
    }
  }
  return "";
}

/**
 * Returns the decoded revert when `err` (or any nested cause) carries a custom
 * error declared by the OpenBet market, resolver, router or ERC-20 error ABIs;
 * Solidity `Error(string)` / `Panic(uint256)` and undecodable payloads yield
 * `null`. Used to decide whether a pre-send simulation failure is a genuine
 * contract rejection worth surfacing before the wallet prompt.
 */
export function extractKnownOpenBetRevert(
  err: unknown,
): { errorName: string; args: readonly unknown[] } | null {
  try {
    const decoded = extractRevertError(err, ALL_ERROR_ABI as unknown as typeof CORE_ERROR_ABI);
    return decoded && KNOWN_CUSTOM_ERROR_NAMES.has(decoded.errorName) ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Decodes a viem/wagmi/EVM revert into a localized message. Core and Pool use
 * different ABIs so InvalidStatus(uint8,uint8) maps expected/actual to
 * BetStatus for "core" and PoolStatus for "pool" even though the selector is
 * identical (0xf924664d).
 */
export function decodeOpenBetError(
  err: unknown,
  targetKind: TargetKind,
  dict: TranslationDictionary,
): string {
  const abi =
    targetKind === "core"
      ? CORE_ERROR_ABI
      : targetKind === "order"
        ? ORDER_ERROR_ABI
        : POOL_ERROR_ABI;
  try {
    if (isUserRejectedError(err)) {
      try {
        recordDecodedError("UserRejected");
      } catch {
        // Diagnostics must never affect error decoding.
      }
      return dict.txToast.userRejected;
    }

    const decoded = extractRevertError(err, abi);
    if (decoded && decoded.errorName !== "Error" && decoded.errorName !== "Panic") {
      const formatted = formatDecodedError(decoded, targetKind, dict);
      if (formatted) {
        try {
          recordDecodedError(decoded.errorName);
        } catch {
          // Diagnostics must never affect error decoding.
        }
        return formatted;
      }
    }

    const detail = extractDetail(err);
    if (detail) {
      return formatTemplate(dict.errors.UnknownErrorWithDetail, { message: detail });
    }
  } catch {
    // Fall through to a localized generic error below.
  }
  return dict.errors.UnknownError;
}
