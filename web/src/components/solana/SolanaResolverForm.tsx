"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Search, Trash2 } from "lucide-react";

import {
  KNOWN_PYTH_PRICE_FEEDS,
  PYTH_SOLANA_RECEIVER_PROGRAM_ID,
  classifyPythFeed,
  type SolanaCluster,
} from "../../config/solana";
import { getSupportedSolanaMints } from "../../config/tokens";
import { formatTemplate, type TranslationDictionary } from "../../i18n";
import { formatPythPrice } from "../../lib/links";
import { parseTokenAmount } from "../../lib/math";
import { parseSolanaPubkey } from "../../solana/base58";
import {
  MAX_INLINE_ARBITERS,
  MAX_INLINE_WITNESSES,
  MAX_WITNESS_SET_SIZE,
  MIN_OPTIMISTIC_CHALLENGE_WINDOW,
  MIN_OPTIMISTIC_SETTLEMENT_BUFFER,
  buildAppendWitnessesInstruction,
  buildFreezeWitnessSetInstruction,
  buildInitWitnessSetInstruction,
  decodePriceUpdateV2,
  priceUpdateVerificationTag,
  type OptimisticArbiterSpec,
  type PriceMode,
  type ResolverSpec,
} from "../../solana/codecs";
import { decodeSolanaOpenBetError } from "../../solana/errors";
import {
  discoverOnChainPythPriceUpdates,
  fetchHermesLatestPriceUpdate,
  selectBestPythAccountForMarket,
} from "../../solana/hermes";
import { deriveWitnessSetPda } from "../../solana/pda";
import { formatUtcTimestamp } from "../guards";
import { useI18n } from "../Providers";
import {
  AdvancedSettingsDetails,
  CHECKBOX_CLASS,
  READOUT_CLASS,
  ResolverOptionCard,
  TOGGLE_CLASS,
  TokenPill,
  type ResolverPreview,
} from "../ResolverConfigForm";
import { useRuntimeEndpoints } from "../runtime-settings";
import { FriendAddressQuickPick } from "../shared/AddressBadge";
import {
  Field,
  InlineAlert,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
  StatusPill,
} from "../ui";
import { useSolana } from "./SolanaProvider";
import {
  buildSolanaOutcomeLabels,
  formatPythFeedSymbol,
  isLegacyMarketProgram,
} from "./solana-view-helpers";

const PRICE_MODES: readonly PriceMode[] = [
  "ExpiryGte",
  "ExpiryLte",
  "TouchGte",
  "TouchLte",
];

const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_INT64 = (1n << 63n) - 1n;
const MIN_INT32 = -0x80000000;
const MAX_INT32 = 0x7fffffff;
const MAX_PYTH_EXPONENT_SCALE = 38;
const BUILD_CHUNK_SIZE = MAX_INLINE_WITNESSES;

export type SolanaResolverFormKind =
  | "inline"
  | "set"
  | "pyth"
  | "optimistic"
  | "SocialMultisigInline"
  | "SocialMultisigSet"
  | "PythPrice"
  | "OptimisticBond"
  | "witnessSet";

export interface SolanaResolverFormState {
  kind: SolanaResolverFormKind | string;
  witnesses: string[];
  threshold: number;
  allowEarlyResolve: boolean;
  forbidStakedWitness: boolean;
  witnessSetPda: string;
  witnessCount: string | number;
  setSeed: string | number | bigint;
  feedId: string;
  targetPrice: string | number;
  expectedExpo: string | number;
  maxConf: string | number | bigint;
  mode: PriceMode | string | number;
  maxStaleness: string | number | bigint;
  touchChallengeWindow: string | number | bigint;
  pythPriceAccount: string;
  optimisticBondAmount?: string;
  optimisticChallengeWindow?: string | number | bigint;
  optimisticSettlementBuffer?: string | number | bigint;
  optimisticArbiterMode?: "inline" | "set";
  optimisticArbiters?: string[];
  optimisticWitnessSetPda?: string;
  optimisticWitnessCount?: string | number;
  optimisticArbiterThreshold?: number;
  allowEarlyPropose?: boolean;
  forbidStakedArbiter?: boolean;
  /** Optional alternate name accepted by callers that keep the selector separately. */
  resolverKind?: SolanaResolverFormKind | string;
}

export interface SolanaResolverResolution {
  ok: boolean;
  resolver: ResolverSpec | null;
  witnessSetAccount?: string;
  pythPriceAccount?: string;
  errorMessage: string | null;
}

export interface SolanaResolverResolutionContext {
  numOutcomes: number;
  expiry: bigint | null;
  resolveDeadline: bigint | null;
  mintDecimals?: number | null;
  dict?: TranslationDictionary;
}

export function createInitialSolanaResolverFormState(): SolanaResolverFormState {
  return {
    kind: "inline",
    witnesses: [""],
    threshold: 1,
    allowEarlyResolve: false,
    forbidStakedWitness: true,
    witnessSetPda: "",
    witnessCount: "1",
    setSeed: "0",
    feedId: "",
    targetPrice: "3000",
    expectedExpo: "-8",
    maxConf: "500000000",
    mode: "ExpiryGte",
    maxStaleness: "3600",
    touchChallengeWindow: "3600",
    pythPriceAccount: "",
    optimisticBondAmount: "1",
    optimisticChallengeWindow: "3600",
    optimisticSettlementBuffer: "3600",
    optimisticArbiterMode: "inline",
    optimisticArbiters: [""],
    optimisticWitnessSetPda: "",
    optimisticWitnessCount: "1",
    optimisticArbiterThreshold: 1,
    allowEarlyPropose: false,
    forbidStakedArbiter: true,
  };
}

function normalizeResolverKind(
  value: unknown,
): "inline" | "set" | "pyth" | "optimistic" | null {
  if (typeof value !== "string") return null;
  const compact = value.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (
    compact === "inline" ||
    compact === "socialmultisiginline" ||
    compact === "socialmultisig" ||
    compact === "multisig" ||
    compact === "multisiginline"
  ) {
    return "inline";
  }
  if (
    compact === "set" ||
    compact === "witnessset" ||
    compact === "socialmultisigset" ||
    compact === "frozenset" ||
    compact === "frozenwitnessset"
  ) {
    return "set";
  }
  if (
    compact === "pyth" ||
    compact === "pythprice" ||
    compact === "pythoracle" ||
    compact === "chainlink" ||
    compact === "chainlinkprice" ||
    compact === "oracle"
  ) {
    return "pyth";
  }
  if (
    compact === "optimistic" ||
    compact === "optimisticbond" ||
    compact === "optimisticbondresolver" ||
    compact === "optimisticresolver" ||
    compact === "bond"
  ) {
    return "optimistic";
  }
  return null;
}

function normalizePriceMode(value: unknown): PriceMode | null {
  if (value === 0 || value === 0n || value === "0") return "ExpiryGte";
  if (value === 1 || value === 1n || value === "1") return "ExpiryLte";
  if (value === 2 || value === 2n || value === "2") return "TouchGte";
  if (value === 3 || value === 3n || value === "3") return "TouchLte";
  if (typeof value !== "string") return null;
  const compact = value.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (compact === "expirygte" || compact === "expirygreaterorequal") return "ExpiryGte";
  if (compact === "expirylte" || compact === "expirylessorequal") return "ExpiryLte";
  if (compact === "touchgte" || compact === "touchgreaterorequal") return "TouchGte";
  if (compact === "touchlte" || compact === "touchlessorequal") return "TouchLte";
  return null;
}

function isTouchMode(mode: PriceMode): boolean {
  return mode === "TouchGte" || mode === "TouchLte";
}

/**
 * Converts a human-readable Pyth price (`rawPrice * 10^expectedExpo`) into the
 * raw i64 price stored in `PythConfig`.
 */
function parsePythTargetPrice(
  rawTarget: string,
  expectedExpo: number,
): bigint | null {
  const trimmed = rawTarget.trim();
  if (expectedExpo <= 0) {
    const decimals = -expectedExpo;
    if (decimals > MAX_PYTH_EXPONENT_SCALE) return null;
    return parseTokenAmount(trimmed, decimals);
  }
  if (expectedExpo > MAX_PYTH_EXPONENT_SCALE) return null;
  if (!/^\d+$/.test(trimmed)) return null;
  const humanInt = parseTokenAmount(trimmed, 0);
  if (humanInt === null) return null;
  const scale = 10n ** BigInt(expectedExpo);
  if (humanInt <= 0n || humanInt % scale !== 0n) return null;
  const rawPrice = humanInt / scale;
  if (rawPrice <= 0n || rawPrice > MAX_INT64) return null;
  return rawPrice;
}

function parseUintBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

function parseSignedInteger(value: unknown): number | null {
  if (typeof value === "bigint") {
    if (value < BigInt(MIN_INT32) || value > BigInt(MAX_INT32)) return null;
    return Number(value);
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < MIN_INT32 || value > MAX_INT32) return null;
    return value;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  try {
    const parsed = BigInt(trimmed);
    if (parsed < BigInt(MIN_INT32) || parsed > BigInt(MAX_INT32)) return null;
    return Number(parsed);
  } catch {
    return null;
  }
}

function normalizeFeedId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const body =
    trimmed.startsWith("0x") || trimmed.startsWith("0X")
      ? trimmed.slice(2)
      : trimmed;
  if (!/^[0-9a-fA-F]{64}$/.test(body)) return null;
  return `0x${body.toLowerCase()}`;
}

function normalizeWitnessList(
  witnesses: readonly string[],
  max: number,
): { ok: true; witnesses: string[] } | { ok: false; error: string } {
  if (!Array.isArray(witnesses) || witnesses.length === 0 || witnesses.length > max) {
    return {
      ok: false,
      error: `The witness list is invalid: it must contain 1 to ${max} unique non-default pubkeys.`,
    };
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of witnesses) {
    const pubkey = typeof raw === "string" ? parseSolanaPubkey(raw) : null;
    if (pubkey === null) {
      return {
        ok: false,
        error: "Enter a valid non-default Base58 Solana public key.",
      };
    }
    if (seen.has(pubkey)) {
      return {
        ok: false,
        error: "A witness appears more than once in the proof or vote batch.",
      };
    }
    seen.add(pubkey);
    normalized.push(pubkey);
  }
  return { ok: true, witnesses: normalized };
}

function failure(errorMessage: string): SolanaResolverResolution {
  return {
    ok: false,
    resolver: null,
    errorMessage,
  };
}

const INVALID_PYTH_CONFIG_FALLBACK =
  "The Pyth price configuration is invalid (target, confidence, staleness, or window).";

function invalidPythConfigFailure(
  context: SolanaResolverResolutionContext,
): SolanaResolverResolution {
  return failure(
    context.dict?.errors.solana.InvalidPythConfig ??
      INVALID_PYTH_CONFIG_FALLBACK,
  );
}

const INVALID_OPTIMISTIC_CONFIG_FALLBACK =
  "The OptimisticBond configuration is invalid (bond amount, windows, overflow, or deadline fit).";

function invalidOptimisticConfigFailure(
  context: SolanaResolverResolutionContext,
): SolanaResolverResolution {
  return failure(
    context.dict?.errors.solana.InvalidOptimisticConfig ??
      INVALID_OPTIMISTIC_CONFIG_FALLBACK,
  );
}

function optimisticArbiterFailure(
  context: SolanaResolverResolutionContext,
  code: "InvalidWitnessList" | "InvalidThreshold",
  fallback: string,
): SolanaResolverResolution {
  return failure(context.dict?.errors.solana[code] ?? fallback);
}

/**
 * Validates the controlled `SolanaResolverFormState` and builds the matching
 * on-chain `ResolverSpec`. Also returns the extra account required by
 * `CreateBet`/`CreatePool` preflight (`witnessSetAccount` or
 * `pythPriceAccount`).
 */
export function resolveSolanaResolverForm(
  state: SolanaResolverFormState,
  context: SolanaResolverResolutionContext,
): SolanaResolverResolution {
  let kind = normalizeResolverKind(state.resolverKind);
  if (kind === null) {
    const modeAsKind =
      normalizePriceMode(state.mode) === null
        ? normalizeResolverKind(state.mode)
        : null;
    kind = modeAsKind ?? normalizeResolverKind(state.kind);
  }
  if (kind === null) {
    kind = normalizeResolverKind(state.kind);
  }
  if (kind === null) {
    return failure("Unsupported resolver kind.");
  }

  if (kind === "inline") {
    const parsed = normalizeWitnessList(state.witnesses, MAX_INLINE_WITNESSES);
    if (!parsed.ok) return failure(parsed.error);

    const thresholdRaw = parseUintBigInt(state.threshold);
    if (
      thresholdRaw === null ||
      thresholdRaw < 1n ||
      thresholdRaw > BigInt(parsed.witnesses.length)
    ) {
      return failure(
        "The witness threshold must be between 1 and the number of witnesses.",
      );
    }

    const resolver: ResolverSpec = {
      kind: "SocialMultisigInline",
      config: {
        witnesses: parsed.witnesses,
        threshold: Number(thresholdRaw),
        allowEarlyResolve: Boolean(state.allowEarlyResolve),
        forbidStakedWitness: Boolean(state.forbidStakedWitness),
      },
    };
    return { ok: true, resolver, errorMessage: null };
  }

  if (kind === "set") {
    const witnessSet = parseSolanaPubkey(state.witnessSetPda);
    if (witnessSet === null) {
      return failure("Enter a valid non-default Base58 Solana public key.");
    }

    const witnessCountRaw = parseUintBigInt(state.witnessCount);
    if (
      witnessCountRaw === null ||
      witnessCountRaw < 1n ||
      witnessCountRaw > BigInt(MAX_WITNESS_SET_SIZE)
    ) {
      return failure(
        "The cache witness count must be between 1 and 32 unique non-default pubkeys.",
      );
    }
    const witnessCount = Number(witnessCountRaw);

    const thresholdRaw = parseUintBigInt(state.threshold);
    if (
      thresholdRaw === null ||
      thresholdRaw < 1n ||
      thresholdRaw > BigInt(witnessCount)
    ) {
      return failure(
        "The witness threshold must be between 1 and the number of witnesses.",
      );
    }

    const resolver: ResolverSpec = {
      kind: "SocialMultisigSet",
      config: {
        witnessSet,
        witnessCount,
        threshold: Number(thresholdRaw),
        allowEarlyResolve: Boolean(state.allowEarlyResolve),
        forbidStakedWitness: Boolean(state.forbidStakedWitness),
      },
    };
    return {
      ok: true,
      resolver,
      witnessSetAccount: witnessSet,
      errorMessage: null,
    };
  }

  if (kind === "optimistic") {
    const bondInput =
      typeof state.optimisticBondAmount === "string"
        ? state.optimisticBondAmount.trim()
        : "1";
    const mintDecimals =
      typeof context.mintDecimals === "number" &&
      Number.isInteger(context.mintDecimals) &&
      context.mintDecimals >= 0 &&
      context.mintDecimals <= 255
        ? context.mintDecimals
        : 0;
    let bondAmount: bigint | null = null;
    try {
      bondAmount =
        bondInput === "" ? null : parseTokenAmount(bondInput, mintDecimals);
    } catch {
      bondAmount = null;
    }
    if (bondAmount === null || bondAmount < 1n || bondAmount > MAX_UINT64) {
      return invalidOptimisticConfigFailure(context);
    }

    const challengeWindow = parseUintBigInt(
      state.optimisticChallengeWindow ?? "3600",
    );
    if (
      challengeWindow === null ||
      challengeWindow < MIN_OPTIMISTIC_CHALLENGE_WINDOW ||
      challengeWindow > MAX_INT64
    ) {
      return invalidOptimisticConfigFailure(context);
    }
    const settlementBuffer = parseUintBigInt(
      state.optimisticSettlementBuffer ?? "3600",
    );
    if (
      settlementBuffer === null ||
      settlementBuffer < MIN_OPTIMISTIC_SETTLEMENT_BUFFER ||
      settlementBuffer > MAX_INT64
    ) {
      return invalidOptimisticConfigFailure(context);
    }

    if (
      context.expiry === null ||
      context.resolveDeadline === null ||
      typeof context.expiry !== "bigint" ||
      typeof context.resolveDeadline !== "bigint"
    ) {
      return failure(
        "The deadline ordering is invalid. Time must increase strictly across each phase.",
      );
    }
    const expiry = context.expiry;
    const resolveDeadline = context.resolveDeadline;
    if (expiry > MAX_INT64 || resolveDeadline > MAX_INT64) {
      return invalidOptimisticConfigFailure(context);
    }
    const settlementDeadline = expiry + challengeWindow + settlementBuffer;
    if (
      settlementDeadline > MAX_INT64 ||
      settlementDeadline > resolveDeadline
    ) {
      return invalidOptimisticConfigFailure(context);
    }

    const arbiterMode =
      typeof state.optimisticArbiterMode === "string" &&
      state.optimisticArbiterMode.toLowerCase() === "set"
        ? "set"
        : "inline";
    let arbiters: OptimisticArbiterSpec;
    let arbiterCount: number;
    let witnessSetAccount: string | undefined;
    if (arbiterMode === "set") {
      const witnessSet = parseSolanaPubkey(state.optimisticWitnessSetPda ?? "");
      if (witnessSet === null) {
        return optimisticArbiterFailure(
          context,
          "InvalidWitnessList",
          "The witness list is invalid: it must contain 1 to 32 unique non-default pubkeys.",
        );
      }
      const witnessCountRaw = parseUintBigInt(state.optimisticWitnessCount ?? "1");
      if (
        witnessCountRaw === null ||
        witnessCountRaw < 1n ||
        witnessCountRaw > BigInt(MAX_WITNESS_SET_SIZE)
      ) {
        return optimisticArbiterFailure(
          context,
          "InvalidWitnessList",
          "The witness list is invalid: it must contain 1 to 32 unique non-default pubkeys.",
        );
      }
      arbiterCount = Number(witnessCountRaw);
      arbiters = {
        kind: "Set",
        witnessSet,
        witnessCount: arbiterCount,
      };
      witnessSetAccount = witnessSet;
    } else {
      const parsedArbiters = normalizeWitnessList(
        Array.isArray(state.optimisticArbiters) ? state.optimisticArbiters : [""],
        MAX_INLINE_ARBITERS,
      );
      if (!parsedArbiters.ok) {
        return optimisticArbiterFailure(
          context,
          "InvalidWitnessList",
          "The witness list is invalid: it must contain 1 to 12 unique non-default pubkeys.",
        );
      }
      arbiterCount = parsedArbiters.witnesses.length;
      arbiters = {
        kind: "Inline",
        arbiters: parsedArbiters.witnesses,
      };
    }

    const thresholdRaw = parseUintBigInt(state.optimisticArbiterThreshold ?? 1);
    if (
      thresholdRaw === null ||
      thresholdRaw < 1n ||
      thresholdRaw > BigInt(arbiterCount)
    ) {
      return optimisticArbiterFailure(
        context,
        "InvalidThreshold",
        "The witness threshold must be between 1 and the number of witnesses.",
      );
    }

    const resolver: ResolverSpec = {
      kind: "OptimisticBond",
      config: {
        bondAmount,
        challengeWindow,
        settlementBuffer,
        arbiters,
        arbiterThreshold: Number(thresholdRaw),
        allowEarlyPropose: Boolean(state.allowEarlyPropose),
        forbidStakedArbiter:
          state.forbidStakedArbiter === undefined
            ? true
            : Boolean(state.forbidStakedArbiter),
      },
    };
    return {
      ok: true,
      resolver,
      ...(witnessSetAccount !== undefined ? { witnessSetAccount } : {}),
      errorMessage: null,
    };
  }

  // PythPrice
  if (context.numOutcomes !== 2) {
    return failure("PythPriceResolver only supports two-outcome markets.");
  }
  if (
    context.expiry === null ||
    context.resolveDeadline === null ||
    typeof context.expiry !== "bigint" ||
    typeof context.resolveDeadline !== "bigint"
  ) {
    return failure(
      "The deadline ordering is invalid. Time must increase strictly across each phase.",
    );
  }
  const expiry = context.expiry;
  const resolveDeadline = context.resolveDeadline;

  const feedId = normalizeFeedId(state.feedId);
  if (feedId === null) {
    return failure("Enter a valid 32-byte hex Pyth feed id.");
  }

  const expectedExpo = parseSignedInteger(state.expectedExpo);
  if (expectedExpo === null) {
    return failure("Enter an integer Pyth expected exponent.");
  }

  const rawTarget =
    typeof state.targetPrice === "string"
      ? state.targetPrice
      : typeof state.targetPrice === "number" && Number.isFinite(state.targetPrice)
        ? String(state.targetPrice)
        : "";
  let targetPrice: bigint | null = null;
  try {
    targetPrice = parsePythTargetPrice(rawTarget, expectedExpo);
  } catch {
    targetPrice = null;
  }
  if (targetPrice === null || targetPrice <= 0n || targetPrice > MAX_INT64) {
    return failure("The target price must be greater than zero.");
  }

  const maxConf = parseUintBigInt(state.maxConf);
  if (maxConf === null || maxConf <= 0n || maxConf > MAX_UINT64) {
    return failure("The max confidence interval must be a positive u64 integer.");
  }

  const mode = normalizePriceMode(state.mode);
  if (mode === null) {
    return failure("Unsupported Pyth price mode.");
  }

  const maxStaleness = parseUintBigInt(state.maxStaleness);
  if (maxStaleness !== null && maxStaleness > MAX_INT64) {
    return invalidPythConfigFailure(context);
  }
  if (
    maxStaleness === null ||
    maxStaleness < 60n ||
    maxStaleness > MAX_UINT64
  ) {
    return failure("The maximum price staleness must be at least 60 seconds.");
  }
  if (
    (mode === "ExpiryGte" || mode === "ExpiryLte") &&
    expiry + maxStaleness > MAX_INT64
  ) {
    return invalidPythConfigFailure(context);
  }

  const parsedTouchWindow = parseUintBigInt(state.touchChallengeWindow);
  if (parsedTouchWindow !== null && parsedTouchWindow > MAX_INT64) {
    return invalidPythConfigFailure(context);
  }
  let touchChallengeWindow = 0n;
  if (isTouchMode(mode)) {
    if (
      parsedTouchWindow === null ||
      parsedTouchWindow < 3600n ||
      parsedTouchWindow > MAX_UINT64
    ) {
      return failure(
        "The touch challenge window is invalid for the selected mode or deadline.",
      );
    }
    touchChallengeWindow = parsedTouchWindow;
  }
  if (expiry + touchChallengeWindow > resolveDeadline) {
    return failure(
      "The touch challenge window is invalid for the selected mode or deadline.",
    );
  }

  const pythPriceAccount = parseSolanaPubkey(state.pythPriceAccount);
  if (pythPriceAccount === null) {
    return failure(
      "Enter a valid non-default Base58 Pyth PriceUpdateV2 account.",
    );
  }

  const resolver: ResolverSpec = {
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
  return {
    ok: true,
    resolver,
    pythPriceAccount,
    errorMessage: null,
  };
}

type ActiveResolverKind = "inline" | "set" | "pyth" | "optimistic";

/** Resolver kind selected in the form, including legacy state aliases. */
function activeResolverKind(value: SolanaResolverFormState): ActiveResolverKind {
  return (
    normalizeResolverKind(value.resolverKind) ??
    (normalizePriceMode(value.mode) === null ? normalizeResolverKind(value.mode) : null) ??
    normalizeResolverKind(value.kind) ??
    "inline"
  );
}

/**
 * Preview counterpart of the explorer's resolver description. Two-sided Pyth
 * markets never fall back to creator-written outcome text, which could swap the
 * two directions of the price condition. With more outcomes there is no label
 * pair, so the preview keeps every outcome of the form.
 */
export function describeSolanaResolverPreview(
  value: SolanaResolverFormState,
  resolution: SolanaResolverResolution,
  dict: TranslationDictionary,
  numOutcomes = 2,
): ResolverPreview {
  const kind = activeResolverKind(value);
  if (kind !== "pyth") {
    const label =
      kind === "inline"
        ? dict.solana.witness.inlineTitle
        : kind === "set"
          ? dict.solana.witness.setTitle
          : dict.resolvers.optimisticBond.title;
    return { badge: { label }, condition: null, outcomeLabels: null };
  }
  const resolver = resolution.ok ? resolution.resolver : null;
  if (resolver?.kind !== "PythPrice") {
    return {
      badge: { label: dict.solana.pyth.title },
      condition: null,
      outcomeLabels:
        numOutcomes === 2
          ? [
              formatTemplate(dict.pool.outcomeLabel, { index: 1 }),
              formatTemplate(dict.pool.outcomeLabel, { index: 2 }),
            ]
          : null,
    };
  }
  const [outcome1, outcome2] = buildSolanaOutcomeLabels({ numOutcomes: 2, resolver, dict });
  return {
    badge: formatPythFeedSymbol(resolver.config.feedId).verified
      ? { label: dict.uiV2.oracleProtectedBadge, tone: "yes" }
      : { label: dict.solana.warnings.unverifiedPythBadge, tone: "warn" },
    condition: outcome1,
    outcomeLabels: numOutcomes === 2 ? [outcome1, outcome2] : null,
  };
}

/** Display symbol of an allowlisted mint, or an empty string. */
export function solanaMintSymbol(mint: string | null, cluster: SolanaCluster): string {
  if (mint === null) return "";
  // Devnet programs accept both the devnet and the mainnet stablecoin mints.
  for (const set of [getSupportedSolanaMints(cluster), getSupportedSolanaMints("mainnet-beta")]) {
    if (mint === set.sol) return "SOL";
    if (mint === set.usdc) return "USDC";
    if (mint === set.usdt) return "USDT";
  }
  return "";
}

/** Mint quick-select pills, custom mint input, and live mint readout. */
export function SolanaMintField({
  value,
  onChange,
  onSelectNativeSol,
  parsedMint,
  cluster,
  error,
  isLoading,
  decimals,
  balance,
  loadError,
}: {
  value: string;
  onChange: (value: string) => void;
  /** Runs after the wSOL mint was filled in by the native SOL pill. */
  onSelectNativeSol?: () => void;
  parsedMint: string | null;
  cluster: SolanaCluster;
  error?: string | null;
  isLoading: boolean;
  /** Live mint decimals; `null` hides the readout. */
  decimals: number | null;
  /** Formatted balance; `null` hides the balance entry. */
  balance: string | null;
  loadError?: string | null;
}) {
  const { dict } = useI18n();
  const mints = getSupportedSolanaMints(cluster);
  return (
    <div className="space-y-2.5">
      <Field
        label={dict.solana.desks.common.mintLabel}
        hint={dict.solana.desks.common.mintHint}
        error={error}
      >
        <div className="flex flex-wrap gap-2 pb-1">
          <TokenPill
            active={parsedMint === mints.sol}
            title={mints.sol}
            ariaLabel={dict.v11.useNativeSolLabel}
            onSelect={() => {
              onChange(mints.sol);
              onSelectNativeSol?.();
            }}
          >
            Native SOL (wSOL)
          </TokenPill>
          <TokenPill
            active={parsedMint === mints.usdc}
            title={mints.usdc}
            onSelect={() => onChange(mints.usdc)}
          >
            USDC
          </TokenPill>
          <TokenPill
            active={parsedMint === mints.usdt}
            title={mints.usdt}
            onSelect={() => onChange(mints.usdt)}
          >
            USDT
          </TokenPill>
        </div>
        <input
          type="text"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          spellCheck={false}
          autoComplete="off"
          className={`${INPUT_CLASS} font-mono-tabular`}
        />
      </Field>
      {isLoading ? (
        <p className="flex items-center gap-2 text-xs text-[var(--muted)]">
          <Spinner />
          {dict.solana.desks.common.mintLoading}
        </p>
      ) : parsedMint !== null && decimals !== null ? (
        <div className={`${READOUT_CLASS} flex flex-wrap gap-x-5 gap-y-1 font-mono-tabular`}>
          <span className="text-[var(--muted)]">
            {`${dict.solana.desks.common.mintDecimalsLabel}: ${decimals}`}
          </span>
          {balance !== null ? (
            <span>{`${dict.solana.desks.common.mintBalanceLabel}: ${balance}`}</span>
          ) : null}
        </div>
      ) : null}
      {loadError ? <InlineAlert tone="plain">{loadError}</InlineAlert> : null}
    </div>
  );
}

export interface SolanaResolverFormProps {
  value: SolanaResolverFormState;
  onChange: (next: SolanaResolverFormState) => void;
  numOutcomes: number;
  expiry: bigint | null;
  resolveDeadline: bigint | null;
  onResolutionChange?: (resolution: SolanaResolverResolution) => void;
  /** Gates on-chain WitnessSet builder transactions; read-only inspection stays enabled. */
  writeAllowed?: boolean;
  /** Live mint decimals for token-denominated OptimisticBond inputs. */
  mintDecimals?: number | null;
}

export function SolanaResolverForm({
  value,
  onChange,
  numOutcomes,
  expiry,
  resolveDeadline,
  onResolutionChange,
  writeAllowed = true,
  mintDecimals,
}: SolanaResolverFormProps) {
  const { dict } = useI18n();
  const { pythHermesUrl } = useRuntimeEndpoints();
  const solana = useSolana();
  const {
    rpc,
    submitInstructions,
    solanaWallet,
    resolvedSolanaDeployment,
    activeCluster,
  } = solana;
  const programId = resolvedSolanaDeployment?.programId ?? null;
  const clusterRpc =
    typeof solana.getRpcForCluster === "function"
      ? solana.getRpcForCluster(activeCluster)
      : rpc;
  const legacyProgramIds = resolvedSolanaDeployment?.legacyProgramIds ?? [];
  const optimisticDisabled =
    isLegacyMarketProgram(programId, resolvedSolanaDeployment) ||
    (programId !== null && legacyProgramIds.includes(programId)) ||
    (programId === null && legacyProgramIds.length > 0);
  const latestValueRef = useRef(value);
  latestValueRef.current = value;

  const [inspectingSet, setInspectingSet] = useState(false);
  const [setInspectError, setSetInspectError] = useState<string | null>(null);
  const [setInspectNotice, setSetInspectNotice] = useState<string | null>(null);
  const [builderBusy, setBuilderBusy] = useState(false);
  const [builderError, setBuilderError] = useState<string | null>(null);
  const [builderNotice, setBuilderNotice] = useState<string | null>(null);
  const [inspectingPyth, setInspectingPyth] = useState(false);
  const [pythInspectError, setPythInspectError] = useState<string | null>(null);
  const [pythInspectNotice, setPythInspectNotice] = useState<string | null>(null);
  const [discoveringPyth, setDiscoveringPyth] = useState(false);
  const [hermesChecking, setHermesChecking] = useState(false);
  const [hermesError, setHermesError] = useState<string | null>(null);
  const [hermesNotice, setHermesNotice] = useState<string | null>(null);

  const resolution = useMemo(
    () =>
      resolveSolanaResolverForm(value, {
        numOutcomes,
        expiry,
        resolveDeadline,
        mintDecimals,
        dict,
      }),
    [value, numOutcomes, expiry, resolveDeadline, mintDecimals, dict],
  );

  const resolutionKey = useMemo(
    () =>
      JSON.stringify(
        [
          resolution.ok,
          resolution.errorMessage,
          resolution.witnessSetAccount ?? null,
          resolution.pythPriceAccount ?? null,
          resolution.resolver,
        ],
        (_key, value) => (typeof value === "bigint" ? value.toString() : value),
      ),
    [resolution],
  );

  useEffect(() => {
    onResolutionChange?.(resolution);
    // The serialized key captures every parent-visible change without relying
    // on resolver object identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolutionKey]);

  const resolverKind = activeResolverKind(value);

  const update = (patch: Partial<SolanaResolverFormState>) => {
    onChange({ ...value, ...patch });
  };

  const witnesses = Array.isArray(value.witnesses) ? value.witnesses : [];
  const maxWitnesses =
    resolverKind === "inline" ? MAX_INLINE_WITNESSES : MAX_WITNESS_SET_SIZE;

  const updateWitness = (index: number, nextValue: string) => {
    const next = witnesses.slice();
    next[index] = nextValue;
    update({ witnesses: next });
  };

  const addWitness = () => {
    if (witnesses.length >= maxWitnesses) return;
    update({ witnesses: [...witnesses, ""] });
  };

  const removeWitness = (index: number) => {
    if (witnesses.length <= 1) return;
    const next = witnesses.filter((_, itemIndex) => itemIndex !== index);
    const maxThreshold = resolverKind === "inline" ? next.length : witnessCountNumber();
    update({
      witnesses: next,
      threshold: Math.min(Math.max(1, value.threshold), Math.max(1, maxThreshold)),
    });
  };

  function witnessCountNumber(): number {
    const parsed = parseUintBigInt(value.witnessCount);
    if (parsed === null || parsed < 1n || parsed > BigInt(MAX_WITNESS_SET_SIZE)) {
      return Math.max(1, witnesses.length);
    }
    return Number(parsed);
  }

  const thresholdMax =
    resolverKind === "inline"
      ? Math.max(1, witnesses.length)
      : Math.max(1, witnessCountNumber());
  const rawThreshold =
    typeof value.threshold === "number"
      ? value.threshold
      : Number(value.threshold);
  const thresholdValue = Math.min(
    Math.max(1, Number.isFinite(rawThreshold) ? Math.floor(rawThreshold) : 1),
    thresholdMax,
  );

  const priceMode = normalizePriceMode(value.mode) ?? "ExpiryGte";
  const touchMode = isTouchMode(priceMode);
  const feedClassification = classifyPythFeed(value.feedId);
  const normalizedFeedId = normalizeFeedId(value.feedId);

  const arbiterMode: "inline" | "set" =
    typeof value.optimisticArbiterMode === "string" &&
    value.optimisticArbiterMode.toLowerCase() === "set"
      ? "set"
      : "inline";
  const optimisticArbiters = Array.isArray(value.optimisticArbiters)
    ? value.optimisticArbiters
    : [""];
  const optimisticWitnessCountNumber = (() => {
    const parsed = parseUintBigInt(value.optimisticWitnessCount ?? "1");
    if (parsed === null || parsed < 1n || parsed > BigInt(MAX_WITNESS_SET_SIZE)) {
      return 1;
    }
    return Number(parsed);
  })();
  const optimisticThresholdMax =
    arbiterMode === "inline"
      ? Math.max(1, optimisticArbiters.length)
      : optimisticWitnessCountNumber;
  const rawOptimisticThreshold =
    typeof value.optimisticArbiterThreshold === "number"
      ? value.optimisticArbiterThreshold
      : Number(value.optimisticArbiterThreshold ?? 1);
  const optimisticThresholdValue = Math.min(
    Math.max(
      1,
      Number.isFinite(rawOptimisticThreshold)
        ? Math.floor(rawOptimisticThreshold)
        : 1,
    ),
    optimisticThresholdMax,
  );

  const updateOptimisticArbiter = (index: number, nextValue: string) => {
    const next = optimisticArbiters.slice();
    next[index] = nextValue;
    update({ optimisticArbiters: next });
  };

  const addOptimisticArbiter = () => {
    if (optimisticArbiters.length >= MAX_INLINE_ARBITERS) return;
    update({ optimisticArbiters: [...optimisticArbiters, ""] });
  };

  const removeOptimisticArbiter = (index: number) => {
    if (optimisticArbiters.length <= 1) return;
    const next = optimisticArbiters.filter(
      (_, itemIndex) => itemIndex !== index,
    );
    update({
      optimisticArbiters: next,
      optimisticArbiterThreshold: Math.min(
        Math.max(1, value.optimisticArbiterThreshold ?? 1),
        Math.max(1, next.length),
      ),
    });
  };

  const handleInspectWitnessSet = async () => {
    setSetInspectError(null);
    setSetInspectNotice(null);
    const pda = parseSolanaPubkey(value.witnessSetPda);
    if (pda === null) {
      setSetInspectError(dict.solana.tx.invalidPubkey);
      return;
    }
    setInspectingSet(true);
    try {
      const set =
        programId !== null
          ? await rpc.getWitnessSetAccount(pda, programId)
          : await rpc.getWitnessSetAccount(pda);
      if (set === null) {
        setSetInspectError(dict.common.notFound);
        return;
      }
      onChange({
        ...latestValueRef.current,
        witnessSetPda: pda,
        witnessCount: String(set.witnesses.length),
      });
      if (!set.frozen) {
        setSetInspectError(dict.solana.witness.unfrozenLabel);
        return;
      }
      setSetInspectNotice(
        `${dict.solana.witness.frozenLabel} · ${formatTemplate(
          dict.solana.witness.witnessesCountLabel,
          { count: set.witnesses.length },
        )}`,
      );
    } catch (error) {
      setSetInspectError(decodeSolanaOpenBetError(error, dict, programId ?? undefined));
    } finally {
      setInspectingSet(false);
    }
  };

  const parseBuilderContext = (): {
    creator: string;
    seed: bigint;
    witnesses: string[];
    program: string;
  } | null => {
    const creator =
      typeof solanaWallet?.publicKey === "string"
        ? parseSolanaPubkey(solanaWallet.publicKey)
        : null;
    if (creator === null) {
      setBuilderError(dict.solana.tx.notConnected);
      return null;
    }
    if (programId === null) {
      setBuilderError(dict.common.notFound);
      return null;
    }
    const seed = parseUintBigInt(value.setSeed);
    if (seed === null || seed > MAX_UINT64) {
      setBuilderError(dict.solana.tx.invalidSeed);
      return null;
    }
    const parsed = normalizeWitnessList(witnesses, MAX_WITNESS_SET_SIZE);
    if (!parsed.ok) {
      setBuilderError(parsed.error);
      return null;
    }
    return { creator, seed, witnesses: parsed.witnesses, program: programId };
  };

  const handleInitWitnessSet = async () => {
    if (!writeAllowed) return;
    setBuilderError(null);
    setBuilderNotice(null);
    const context = parseBuilderContext();
    if (!context) return;
    const initialWitnesses = context.witnesses.slice(0, MAX_INLINE_WITNESSES);
    let witnessSetPda: string;
    try {
      witnessSetPda = deriveWitnessSetPda(
        context.program,
        context.creator,
        context.seed,
      );
    } catch (error) {
      setBuilderError(decodeSolanaOpenBetError(error, dict, programId ?? undefined));
      return;
    }
    setBuilderBusy(true);
    try {
      await submitInstructions([
        buildInitWitnessSetInstruction({
          programId: context.program,
          creator: context.creator,
          witnessSetPda,
          args: {
            setSeed: context.seed,
            initialWitnesses,
          },
        }),
      ]);
      onChange({
        ...latestValueRef.current,
        witnessSetPda,
        witnessCount: String(initialWitnesses.length),
        witnesses: context.witnesses,
      });
      setBuilderNotice(dict.solana.tx.success);
    } catch (error) {
      setBuilderError(decodeSolanaOpenBetError(error, dict, programId ?? undefined));
    } finally {
      setBuilderBusy(false);
    }
  };

  const handleAppendWitnesses = async () => {
    if (!writeAllowed) return;
    setBuilderError(null);
    setBuilderNotice(null);
    const context = parseBuilderContext();
    if (!context) return;
    const remaining = context.witnesses.slice(MAX_INLINE_WITNESSES);
    if (remaining.length === 0) {
      setBuilderError(dict.common.invalidInput);
      return;
    }
    let witnessSetPda: string;
    try {
      witnessSetPda = deriveWitnessSetPda(
        context.program,
        context.creator,
        context.seed,
      );
    } catch (error) {
      setBuilderError(decodeSolanaOpenBetError(error, dict, programId ?? undefined));
      return;
    }
    setBuilderBusy(true);
    try {
      for (let offset = 0; offset < remaining.length; offset += BUILD_CHUNK_SIZE) {
        const chunk = remaining.slice(offset, offset + BUILD_CHUNK_SIZE);
        await submitInstructions([
          buildAppendWitnessesInstruction({
            programId: context.program,
            creator: context.creator,
            witnessSetPda,
            args: { witnesses: chunk },
          }),
        ]);
      }
      onChange({
        ...latestValueRef.current,
        witnessSetPda,
        witnessCount: String(context.witnesses.length),
        witnesses: context.witnesses,
      });
      setBuilderNotice(dict.solana.tx.success);
    } catch (error) {
      setBuilderError(decodeSolanaOpenBetError(error, dict, programId ?? undefined));
    } finally {
      setBuilderBusy(false);
    }
  };

  const handleFreezeWitnessSet = async () => {
    if (!writeAllowed) return;
    setBuilderError(null);
    setBuilderNotice(null);
    const creator =
      typeof solanaWallet?.publicKey === "string"
        ? parseSolanaPubkey(solanaWallet.publicKey)
        : null;
    if (creator === null) {
      setBuilderError(dict.solana.tx.notConnected);
      return;
    }
    if (programId === null) {
      setBuilderError(dict.common.notFound);
      return;
    }
    const seed = parseUintBigInt(value.setSeed);
    let witnessSetPda: string | null = null;
    if (seed !== null && seed <= MAX_UINT64) {
      try {
        witnessSetPda = deriveWitnessSetPda(programId, creator, seed);
      } catch {
        witnessSetPda = null;
      }
    }
    if (witnessSetPda === null) {
      witnessSetPda = parseSolanaPubkey(value.witnessSetPda);
    }
    if (witnessSetPda === null) {
      setBuilderError(dict.common.invalidInput);
      return;
    }
    setBuilderBusy(true);
    try {
      await submitInstructions([
        buildFreezeWitnessSetInstruction({
          programId,
          creator,
          witnessSetPda,
        }),
      ]);
      const current = latestValueRef.current;
      const currentWitnesses = Array.isArray(current.witnesses)
        ? current.witnesses
        : [];
      const parsed = normalizeWitnessList(currentWitnesses, MAX_WITNESS_SET_SIZE);
      onChange({
        ...current,
        witnessSetPda,
        witnessCount: parsed.ok
          ? String(parsed.witnesses.length)
          : String(current.witnessCount),
        witnesses: parsed.ok ? parsed.witnesses : currentWitnesses,
      });
      setBuilderNotice(dict.solana.witness.frozenLabel);
    } catch (error) {
      setBuilderError(decodeSolanaOpenBetError(error, dict, programId ?? undefined));
    } finally {
      setBuilderBusy(false);
    }
  };

  const handleInspectPythAccount = async () => {
    setPythInspectError(null);
    setPythInspectNotice(null);
    const pda = parseSolanaPubkey(value.pythPriceAccount);
    if (pda === null) {
      setPythInspectError(dict.solana.tx.invalidPubkey);
      return;
    }
    setInspectingPyth(true);
    try {
      const info = await rpc.getAccountInfo(pda);
      if (
        info === null ||
        info.owner !== PYTH_SOLANA_RECEIVER_PROGRAM_ID ||
        priceUpdateVerificationTag(info.data) !== "Full"
      ) {
        setPythInspectError(dict.solana.pyth.preflightError);
        return;
      }
      const decoded = decodePriceUpdateV2(info.data);
      const current = latestValueRef.current;
      const expectedFeed = normalizeFeedId(current.feedId);
      const configuredMaxConf = parseUintBigInt(current.maxConf);
      const configuredMaxStaleness = parseUintBigInt(current.maxStaleness);
      const nowUnix =
        solana.solanaClockNow ?? BigInt(Math.floor(Date.now() / 1000));
      if (
        expectedFeed === null ||
        decoded.feedId.toLowerCase() !== expectedFeed.toLowerCase() ||
        decoded.price <= 0n ||
        decoded.prevPublishTime <= 0n ||
        (configuredMaxConf !== null &&
          configuredMaxConf > 0n &&
          decoded.conf > configuredMaxConf) ||
        (configuredMaxStaleness !== null &&
          configuredMaxStaleness > 0n &&
          configuredMaxStaleness <= MAX_INT64 &&
          decoded.publishTime < nowUnix - configuredMaxStaleness)
      ) {
        setPythInspectError(dict.solana.pyth.preflightError);
        return;
      }
      onChange({
        ...latestValueRef.current,
        pythPriceAccount: pda,
        expectedExpo: String(decoded.expo),
      });
      const feed = formatPythFeedSymbol(decoded.feedId);
      setPythInspectNotice(
        `${feed.label} · ${formatPythPrice(decoded.price, decoded.expo)} · ${formatUtcTimestamp(
          decoded.publishTime,
        )}`,
      );
    } catch {
      setPythInspectError(dict.solana.pyth.preflightError);
    } finally {
      setInspectingPyth(false);
    }
  };

  const handleDiscoverPythAccount = async () => {
    setPythInspectError(null);
    setPythInspectNotice(null);
    const targetFeedId =
      normalizeFeedId(latestValueRef.current.feedId) ?? normalizedFeedId;
    if (targetFeedId === null) {
      setPythInspectError(dict.solana.pyth.preflightError);
      return;
    }
    setDiscoveringPyth(true);
    try {
      const current = latestValueRef.current;
      const hints = current.pythPriceAccount.trim()
        ? [current.pythPriceAccount]
        : [];
      const discovered = await discoverOnChainPythPriceUpdates(
        clusterRpc,
        targetFeedId,
        { hints },
      );
      const configuredMaxConf = parseUintBigInt(current.maxConf);
      const configuredMaxStaleness = parseUintBigInt(current.maxStaleness);
      const configuredExpo = parseSignedInteger(current.expectedExpo);
      const nowUnix =
        solana.solanaClockNow ?? BigInt(Math.floor(Date.now() / 1000));
      const baseCriteria = {
        purpose: "creation" as const,
        feedId: targetFeedId,
        ...(configuredMaxConf !== null && configuredMaxConf > 0n
          ? { maxConf: configuredMaxConf }
          : {}),
        ...(configuredMaxStaleness !== null &&
        configuredMaxStaleness > 0n &&
        configuredMaxStaleness <= MAX_INT64
          ? { now: nowUnix, maxStaleness: configuredMaxStaleness }
          : {}),
      };
      let best =
        configuredExpo !== null
          ? selectBestPythAccountForMarket(discovered.accounts, {
              ...baseCriteria,
              expectedExpo: configuredExpo,
            })
          : null;
      if (best === null) {
        best = selectBestPythAccountForMarket(
          discovered.accounts,
          baseCriteria,
        );
      }
      if (best === null) {
        setPythInspectError(dict.v11.noMatchingOnChainPyth);
        return;
      }
      onChange({
        ...latestValueRef.current,
        pythPriceAccount: best.address,
        expectedExpo: String(best.decoded.expo),
      });
      const feed = formatPythFeedSymbol(best.decoded.feedId);
      setPythInspectNotice(
        `${feed.label} · ${formatPythPrice(
          best.decoded.price,
          best.decoded.expo,
        )} · ${formatUtcTimestamp(best.decoded.publishTime)}`,
      );
    } catch (error) {
      setPythInspectError(
        error instanceof Error
          ? error.message
          : dict.solana.pyth.preflightError,
      );
    } finally {
      setDiscoveringPyth(false);
    }
  };

  const handleCheckHermes = async () => {
    setHermesError(null);
    setHermesNotice(null);
    const targetFeedId =
      normalizeFeedId(latestValueRef.current.feedId) ?? normalizedFeedId;
    if (targetFeedId === null) {
      setHermesError(dict.solana.pyth.preflightError);
      return;
    }
    setHermesChecking(true);
    try {
      const update = await fetchHermesLatestPriceUpdate(targetFeedId, {
        baseUrl: pythHermesUrl,
      });
      const price = formatPythPrice(update.price.price, update.price.expo);
      const conf = formatPythPrice(update.price.conf, update.price.expo);
      const prevPublishTime =
        update.prevPublishTime ?? update.prev_publish_time;
      setHermesNotice(
        `${dict.v11.hermesLatestLabel}: ${price} · conf ${conf} · expo ${
          update.price.expo
        } · ${formatUtcTimestamp(update.price.publishTime)}${
          prevPublishTime !== null
            ? ` · prev ${formatUtcTimestamp(prevPublishTime)}`
            : ""
        }`,
      );
    } catch (error) {
      setHermesError(
        error instanceof Error ? error.message : dict.common.rpcError,
      );
    } finally {
      setHermesChecking(false);
    }
  };

  const pythDisabled = numOutcomes !== 2;
  const errorText = resolution.ok ? null : resolution.errorMessage;

  return (
    <div className="space-y-5">
      <h3 className="text-sm font-semibold tracking-tight">{dict.common.resolver}</h3>
      <div className="grid gap-2.5 sm:grid-cols-2">
        <ResolverOptionCard
          icon="multisig"
          title={dict.createHub.resolverLabels.friendsVote}
          subtitle={dict.solana.witness.inlineTitle}
          description={dict.solana.witness.inlineDescription}
          active={resolverKind === "inline"}
          onSelect={() => update({ kind: "inline" })}
        />
        <ResolverOptionCard
          icon="frozenSet"
          title={dict.createHub.resolverLabels.frozenVoterGroup}
          subtitle={dict.solana.witness.setTitle}
          description={dict.solana.witness.setDescription}
          active={resolverKind === "set"}
          onSelect={() => update({ kind: "set" })}
        />
        <ResolverOptionCard
          icon="oracle"
          title={dict.createHub.resolverLabels.autoPriceFeed}
          subtitle={dict.solana.pyth.title}
          description={
            pythDisabled
              ? dict.errors.solana.UnsupportedOutcomeCount
              : dict.solana.pyth.description
          }
          active={resolverKind === "pyth"}
          disabled={pythDisabled}
          onSelect={() => update({ kind: "pyth" })}
        />
        <ResolverOptionCard
          icon="bond"
          title={dict.createHub.resolverLabels.optimisticProposal}
          subtitle={dict.resolvers.optimisticBond.title}
          description={dict.resolvers.optimisticBond.description}
          active={resolverKind === "optimistic"}
          disabled={optimisticDisabled}
          onSelect={() => update({ kind: "optimistic" })}
        />
      </div>

      {resolverKind === "inline" || resolverKind === "set" ? (
        <div className="space-y-4">
          {resolverKind === "set" ? (
            <div className="space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4">
              <Field
                label={dict.solana.witness.witnessSetPdaLabel}
                hint={dict.solana.witness.setDescription}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={value.witnessSetPda}
                    onChange={(event) =>
                      update({ witnessSetPda: event.target.value })
                    }
                    spellCheck={false}
                    autoComplete="off"
                    className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
                  />
                  <button
                    type="button"
                    onClick={() => void handleInspectWitnessSet()}
                    disabled={inspectingSet}
                    className={SECONDARY_BUTTON_CLASS}
                  >
                    {inspectingSet ? <Spinner /> : <Search aria-hidden className="h-4 w-4" />}
                    {dict.solana.witness.useSetAction}
                  </button>
                </div>
              </Field>
              <Field label={dict.solana.witness.witnessCountLabel}>
                <input
                  type="text"
                  inputMode="numeric"
                  value={String(value.witnessCount ?? "")}
                  onChange={(event) =>
                    update({ witnessCount: event.target.value })
                  }
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              {setInspectError ? (
                <InlineAlert tone="plain">{setInspectError}</InlineAlert>
              ) : null}
              {setInspectNotice ? (
                <InlineAlert tone="plain">{setInspectNotice}</InlineAlert>
              ) : null}
            </div>
          ) : null}

          <div className="space-y-2">
            <p className="text-[13px] font-medium">
              {dict.solana.witness.witnessListLabel}
            </p>
            <div className="space-y-2">
              {witnesses.map((witness, index) => (
                <div key={index} className="space-y-1">
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={witness}
                      onChange={(event) => updateWitness(index, event.target.value)}
                      placeholder={dict.solana.witness.witnessPlaceholder}
                      spellCheck={false}
                      autoComplete="off"
                      className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
                    />
                    <button
                      type="button"
                      onClick={() => removeWitness(index)}
                      disabled={witnesses.length <= 1}
                      aria-label={dict.solana.witness.removeWitness}
                      title={dict.solana.witness.removeWitness}
                      className={`${SMALL_BUTTON_CLASS} shrink-0 px-2 py-2`}
                    >
                      <Trash2 aria-hidden className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <FriendAddressQuickPick
                    family="solana"
                    value={witness}
                    onSelect={(nextAddress) => updateWitness(index, nextAddress)}
                  />
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={addWitness}
              disabled={witnesses.length >= maxWitnesses}
              className={SMALL_BUTTON_CLASS}
            >
              <Plus aria-hidden className="h-3.5 w-3.5" />
              {dict.solana.witness.addWitness}
            </button>
          </div>

          {resolverKind === "set" ? (
            <div className="space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4">
              <div>
                <p className="text-sm font-semibold">
                  {dict.solana.witness.setBuilderTitle}
                </p>
                <p className="mt-1 text-xs text-[var(--muted)]">
                  {dict.solana.witness.setBuilderDescription}
                </p>
              </div>
              <Field label={dict.solana.witness.setSeedLabel}>
                <input
                  type="text"
                  inputMode="numeric"
                  value={String(value.setSeed ?? "")}
                  onChange={(event) => update({ setSeed: event.target.value })}
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleInitWitnessSet()}
                  disabled={!writeAllowed || builderBusy}
                  className={PRIMARY_BUTTON_CLASS}
                >
                  {builderBusy ? <Spinner /> : null}
                  {dict.solana.witness.initAction}
                </button>
                <button
                  type="button"
                  onClick={() => void handleAppendWitnesses()}
                  disabled={
                    !writeAllowed ||
                    builderBusy ||
                    witnesses.length <= MAX_INLINE_WITNESSES
                  }
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {dict.solana.witness.appendAction}
                </button>
                <button
                  type="button"
                  onClick={() => void handleFreezeWitnessSet()}
                  disabled={!writeAllowed || builderBusy}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {dict.solana.witness.freezeAction}
                </button>
              </div>
              {builderError ? (
                <InlineAlert tone="plain">{builderError}</InlineAlert>
              ) : null}
              {builderNotice ? (
                <InlineAlert tone="plain">{builderNotice}</InlineAlert>
              ) : null}
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={dict.solana.witness.thresholdLabel}
              hint={dict.solana.witness.thresholdHint}
            >
              <select
                value={thresholdValue}
                onChange={(event) =>
                  update({ threshold: Number(event.target.value) })
                }
                className={`${INPUT_CLASS} font-mono-tabular`}
              >
                {Array.from({ length: thresholdMax }, (_, index) => index + 1).map(
                  (threshold) => (
                    <option key={threshold} value={threshold}>
                      {threshold}
                    </option>
                  ),
                )}
              </select>
            </Field>
            <div className="space-y-3 pt-1">
              <label className={TOGGLE_CLASS}>
                <input
                  type="checkbox"
                  checked={value.allowEarlyResolve}
                  onChange={(event) =>
                    update({ allowEarlyResolve: event.target.checked })
                  }
                  className={CHECKBOX_CLASS}
                />
                <span>
                  <span className="block font-medium">
                    {dict.solana.witness.allowEarlyResolveLabel}
                  </span>
                  <span className="block text-xs text-[var(--muted)]">
                    {dict.solana.witness.allowEarlyResolveHint}
                  </span>
                </span>
              </label>
              <label className={TOGGLE_CLASS}>
                <input
                  type="checkbox"
                  checked={value.forbidStakedWitness}
                  onChange={(event) =>
                    update({ forbidStakedWitness: event.target.checked })
                  }
                  className={CHECKBOX_CLASS}
                />
                <span>
                  <span className="block font-medium">
                    {dict.solana.witness.forbidStakedWitnessLabel}
                  </span>
                  <span className="block text-xs text-[var(--muted)]">
                    {dict.solana.witness.forbidStakedWitnessHint}
                  </span>
                </span>
              </label>
            </div>
          </div>
        </div>
      ) : resolverKind === "optimistic" ? (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label={dict.resolvers.optimisticBond.bondAmount}>
              <input
                type="text"
                inputMode="decimal"
                value={String(value.optimisticBondAmount ?? "1")}
                onChange={(event) =>
                  update({ optimisticBondAmount: event.target.value })
                }
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field label={dict.resolvers.optimisticBond.challengeWindow}>
              <input
                type="text"
                inputMode="numeric"
                value={String(value.optimisticChallengeWindow ?? "3600")}
                onChange={(event) =>
                  update({ optimisticChallengeWindow: event.target.value })
                }
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field label={dict.resolvers.optimisticBond.settlementBuffer}>
              <input
                type="text"
                inputMode="numeric"
                value={String(value.optimisticSettlementBuffer ?? "3600")}
                onChange={(event) =>
                  update({ optimisticSettlementBuffer: event.target.value })
                }
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
          </div>

          <div className="space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4">
            <div className="flex flex-wrap gap-2">
              <TokenPill
                active={arbiterMode === "inline"}
                onSelect={() =>
                  update({
                    optimisticArbiterMode: "inline",
                    optimisticArbiterThreshold: Math.min(
                      Math.max(1, value.optimisticArbiterThreshold ?? 1),
                      Math.max(1, optimisticArbiters.length),
                    ),
                  })
                }
              >
                {dict.solana.witness.inlineTitle}
              </TokenPill>
              <TokenPill
                active={arbiterMode === "set"}
                onSelect={() =>
                  update({
                    optimisticArbiterMode: "set",
                    optimisticArbiterThreshold: Math.min(
                      Math.max(1, value.optimisticArbiterThreshold ?? 1),
                      optimisticWitnessCountNumber,
                    ),
                  })
                }
              >
                {dict.solana.witness.setTitle}
              </TokenPill>
            </div>

            {arbiterMode === "set" ? (
              <div className="space-y-3">
                <Field label={dict.solana.witness.witnessSetPdaLabel}>
                  <input
                    type="text"
                    value={String(value.optimisticWitnessSetPda ?? "")}
                    onChange={(event) =>
                      update({ optimisticWitnessSetPda: event.target.value })
                    }
                    placeholder={dict.solana.witness.witnessPlaceholder}
                    spellCheck={false}
                    autoComplete="off"
                    className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
                  />
                </Field>
                <Field label={dict.solana.witness.witnessCountLabel}>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={String(value.optimisticWitnessCount ?? "1")}
                    onChange={(event) =>
                      update({ optimisticWitnessCount: event.target.value })
                    }
                    spellCheck={false}
                    autoComplete="off"
                    className={`${INPUT_CLASS} font-mono-tabular`}
                  />
                </Field>
              </div>
            ) : (
              <div className="space-y-2">
                <p className="text-[13px] font-medium">
                  {dict.resolvers.optimisticBond.arbiters}
                </p>
                {optimisticArbiters.map((arbiter, index) => (
                  <div key={index} className="space-y-1">
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={arbiter}
                        onChange={(event) =>
                          updateOptimisticArbiter(index, event.target.value)
                        }
                        placeholder={dict.solana.witness.witnessPlaceholder}
                        spellCheck={false}
                        autoComplete="off"
                        className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
                      />
                      <button
                        type="button"
                        onClick={() => removeOptimisticArbiter(index)}
                        disabled={optimisticArbiters.length <= 1}
                        aria-label={dict.resolvers.optimisticBond.removeArbiter}
                        title={dict.resolvers.optimisticBond.removeArbiter}
                        className={`${SMALL_BUTTON_CLASS} shrink-0 px-2 py-2`}
                      >
                        <Trash2 aria-hidden className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <FriendAddressQuickPick
                      family="solana"
                      value={arbiter}
                      onSelect={(nextAddress) => updateOptimisticArbiter(index, nextAddress)}
                    />
                  </div>
                ))}
                <button
                  type="button"
                  onClick={addOptimisticArbiter}
                  disabled={optimisticArbiters.length >= MAX_INLINE_ARBITERS}
                  className={SMALL_BUTTON_CLASS}
                >
                  <Plus aria-hidden className="h-3.5 w-3.5" />
                  {dict.resolvers.optimisticBond.addArbiter}
                </button>
              </div>
            )}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={dict.resolvers.optimisticBond.arbiterThreshold}>
              <select
                value={optimisticThresholdValue}
                onChange={(event) =>
                  update({
                    optimisticArbiterThreshold: Number(event.target.value),
                  })
                }
                className={`${INPUT_CLASS} font-mono-tabular`}
              >
                {Array.from(
                  { length: optimisticThresholdMax },
                  (_, index) => index + 1,
                ).map((threshold) => (
                  <option key={threshold} value={threshold}>
                    {threshold}
                  </option>
                ))}
              </select>
            </Field>
            <div className="space-y-3 pt-1">
              <label className={TOGGLE_CLASS}>
                <input
                  type="checkbox"
                  checked={Boolean(value.allowEarlyPropose)}
                  onChange={(event) =>
                    update({ allowEarlyPropose: event.target.checked })
                  }
                  className={CHECKBOX_CLASS}
                />
                <span>{dict.resolvers.optimisticBond.allowEarlyPropose}</span>
              </label>
              <label className={TOGGLE_CLASS}>
                <input
                  type="checkbox"
                  checked={
                    value.forbidStakedArbiter === undefined
                      ? true
                      : Boolean(value.forbidStakedArbiter)
                  }
                  onChange={(event) =>
                    update({ forbidStakedArbiter: event.target.checked })
                  }
                  className={CHECKBOX_CLASS}
                />
                <span>{dict.resolvers.optimisticBond.forbidStakedArbiter}</span>
              </label>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="space-y-2">
            <p className="text-[13px] font-medium">
              {dict.solana.pyth.feedLabel}
            </p>
            <div className="flex flex-wrap gap-2">
              {Object.entries(KNOWN_PYTH_PRICE_FEEDS).map(([feedId, pair]) => (
                <TokenPill
                  key={feedId}
                  active={normalizedFeedId === feedId}
                  onSelect={() => update({ feedId })}
                >
                  {pair}
                </TokenPill>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={value.feedId}
                onChange={(event) => update({ feedId: event.target.value })}
                placeholder={dict.solana.pyth.feedPlaceholder}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
              />
              <StatusPill tone={feedClassification.verified ? "yes" : "warn"}>
                {feedClassification.verified
                  ? dict.solana.pyth.verifiedFeedBadge
                  : dict.solana.pyth.unverifiedFeedBadge}
              </StatusPill>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={dict.solana.pyth.modeLabel}
              hint={dict.solana.pyth.modeDescriptions[priceMode]}
            >
              <select
                value={priceMode}
                onChange={(event) => {
                  const nextMode =
                    normalizePriceMode(event.target.value) ?? "ExpiryGte";
                  const nextIsTouch = isTouchMode(nextMode);
                  const currentWindow = parseUintBigInt(value.touchChallengeWindow);
                  update({
                    mode: nextMode,
                    ...(nextIsTouch &&
                    (currentWindow === null || currentWindow < 3600n)
                      ? { touchChallengeWindow: "3600" }
                      : {}),
                  });
                }}
                className={INPUT_CLASS}
              >
                {PRICE_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {dict.solana.pyth.modes[mode]}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={dict.solana.pyth.targetPriceLabel}>
              <input
                type="text"
                inputMode="decimal"
                value={String(value.targetPrice ?? "")}
                onChange={(event) =>
                  update({ targetPrice: event.target.value })
                }
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
          </div>

          <AdvancedSettingsDetails
            hint={dict.creationTemplates.advancedOracleHint}
            autoOpen={
              String(value.expectedExpo ?? "-8").trim() !== "-8" ||
              String(value.maxConf ?? "500000000").trim() !== "500000000" ||
              String(value.maxStaleness ?? "3600").trim() !== "3600" ||
              touchMode
            }
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={dict.solana.pyth.expectedExpoLabel}
                hint={dict.solana.pyth.targetPriceHint}
              >
                <input
                  type="text"
                  inputMode="numeric"
                  value={String(value.expectedExpo ?? "")}
                  onChange={(event) =>
                    update({ expectedExpo: event.target.value })
                  }
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <Field
                label={dict.solana.pyth.maxConfLabel}
                hint={dict.solana.pyth.maxConfHint}
              >
                <input
                  type="text"
                  inputMode="numeric"
                  value={String(value.maxConf ?? "")}
                  onChange={(event) => update({ maxConf: event.target.value })}
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <Field label={dict.solana.pyth.maxStalenessLabel}>
                <input
                  type="text"
                  inputMode="numeric"
                  value={String(value.maxStaleness ?? "")}
                  onChange={(event) =>
                    update({ maxStaleness: event.target.value })
                  }
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <Field label={dict.solana.pyth.touchChallengeWindowLabel}>
                <input
                  type="text"
                  inputMode="numeric"
                  value={touchMode ? String(value.touchChallengeWindow ?? "") : "0"}
                  disabled={!touchMode}
                  onChange={(event) =>
                    update({ touchChallengeWindow: event.target.value })
                  }
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
            </div>
          </AdvancedSettingsDetails>

          <Field
            label={dict.solana.pyth.priceUpdateAccountLabel}
            hint={dict.solana.pyth.priceUpdateAccountHint}
          >
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={value.pythPriceAccount}
                onChange={(event) =>
                  update({ pythPriceAccount: event.target.value })
                }
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
              />
              <button
                type="button"
                onClick={() => void handleInspectPythAccount()}
                disabled={inspectingPyth}
                className={SECONDARY_BUTTON_CLASS}
              >
                {inspectingPyth ? <Spinner /> : <Search aria-hidden className="h-4 w-4" />}
                {inspectingPyth
                  ? dict.solana.pyth.inspecting
                  : dict.solana.pyth.inspectAction}
              </button>
            </div>
          </Field>
          {normalizedFeedId !== null ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleDiscoverPythAccount()}
                disabled={discoveringPyth}
                className={SECONDARY_BUTTON_CLASS}
              >
                {discoveringPyth ? <Spinner /> : <Search aria-hidden className="h-4 w-4" />}
                {dict.v11.discoverPythAction}
              </button>
              <button
                type="button"
                onClick={() => void handleCheckHermes()}
                disabled={hermesChecking}
                className={SECONDARY_BUTTON_CLASS}
              >
                {hermesChecking ? <Spinner /> : null}
                {dict.v11.checkHermesAction}
              </button>
            </div>
          ) : null}
          {pythInspectError ? (
            <InlineAlert tone="plain">{pythInspectError}</InlineAlert>
          ) : null}
          {pythInspectNotice ? (
            <InlineAlert tone="plain">{pythInspectNotice}</InlineAlert>
          ) : null}
          {hermesError ? (
            <InlineAlert tone="plain">{hermesError}</InlineAlert>
          ) : null}
          {hermesNotice ? (
            <InlineAlert tone="plain">{hermesNotice}</InlineAlert>
          ) : null}
        </div>
      )}

      {errorText ? <InlineAlert tone="warn">{errorText}</InlineAlert> : null}
    </div>
  );
}
