import {
  getAddress,
  isAddress,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";

import type {
  DeploymentSamples,
  MarketContractVerification,
  PriceFeedClassification,
  ResolvedDeployment,
  ResolverClassification,
} from "../config/deployments";
import { formatTemplate, type TranslationDictionary } from "../i18n";
import {
  MAX_INT256,
  MAX_MULTISIG_WITNESSES,
  MAX_UINT128,
  MAX_UINT64,
  MAX_UINT80,
  MIN_OPTIMISTIC_CHALLENGE_WINDOW,
  MIN_OPTIMISTIC_SETTLEMENT_BUFFER,
  PRICE_MODE,
  encodeChainlinkConfig,
  encodeMultisigConfig,
  encodeOptimisticConfig,
  isByteHex,
  validateChainlinkConfig,
  validateMultisigConfig,
  type ChainlinkConfig,
  type MultisigConfig,
  type OptimisticConfig,
  type PriceMode,
} from "../lib/codecs";
import type { DeadlineBufferStatus } from "../lib/math";
import { evaluateDeadlineBuffer, parseTokenAmount } from "../lib/math";
import {
  deriveChainlinkOutcomeLabels,
  sanitizeDisplayText,
  type TermsVerificationStatus,
} from "../lib/links";

const MAX_UINT256 = (1n << 256n) - 1n;

export function shortenAddress(value: string | null | undefined, start = 6, end = 4): string {
  if (!value) return "";
  if (value.length <= start + end + 2) return value;
  return `${value.slice(0, start)}…${value.slice(-end)}`;
}

export function parseAddressField(
  value: string,
  options: { allowZero?: boolean } = {},
): Address | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!isAddress(trimmed)) return null;
  try {
    const checksummed = getAddress(trimmed);
    if (!options.allowZero && checksummed === zeroAddress) return null;
    return checksummed;
  } catch {
    return null;
  }
}

export function parseIntegerBigInt(value: string): bigint | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  try {
    const parsed = BigInt(trimmed);
    return parsed >= 0n && parsed <= MAX_UINT256 ? parsed : null;
  } catch {
    return null;
  }
}

export function parseUint80Input(value: string): bigint | null {
  const parsed = parseIntegerBigInt(value);
  if (parsed === null || parsed > MAX_UINT80) return null;
  return parsed;
}

export function parseSignatureHex(value: string): Hex | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  return isByteHex(trimmed, { allowEmpty: false }) ? trimmed : null;
}

export interface ClaimRecipientState {
  recipient: string;
  lastConnected: Address | null;
}

export type ClaimRecipientStateEvent =
  | { type: "account-changed"; connected: Address | null }
  | { type: "user-input"; value: string };

export function createClaimRecipientState(
  connected: Address | null = null,
): ClaimRecipientState {
  return {
    recipient: connected ?? "",
    lastConnected: connected ?? null,
  };
}

/**
 * Stateful refund/claim recipient reducer: account changes always reset the
 * recipient to the active wallet so switching wallets cannot leave a previously
 * connected address as the destination, while manual edits only change the input.
 */
export function reduceRecipientState(
  state: ClaimRecipientState,
  event: ClaimRecipientStateEvent,
): ClaimRecipientState {
  if (event.type === "user-input") {
    return { ...state, recipient: event.value };
  }
  if (event.type === "account-changed") {
    return {
      recipient: event.connected ?? "",
      lastConnected: event.connected ?? null,
    };
  }
  return state;
}

/** True when a URL-supplied market contract does not match the resolved deployment. */
export function requiresUnverifiedContractAck(
  verification: MarketContractVerification,
): boolean {
  return verification === "unverified-contract";
}

/** Write/approval gate: unverified market contracts require explicit acknowledgment. */
export function canWriteAgainstMarketContract(
  verification: MarketContractVerification,
  acknowledged: boolean,
): boolean {
  return verification !== "unverified-contract" || acknowledged;
}

/**
 * Formats the feed symbol used in protocol-derived outcome labels. Unverified
 * feeds are always prefixed with their shortened address so attacker-controlled
 * metadata cannot impersonate a curated pair name like "ETH / USD".
 */
export function formatChainlinkFeedSymbol(input: {
  classification: PriceFeedClassification;
  feedAddress: string | null | undefined;
  feedSymbol?: string | null;
  feedDescription?: string | null;
}): string {
  if (input.classification.verified) {
    return input.classification.pair ?? input.feedSymbol ?? input.feedDescription ?? "";
  }
  const shortAddress = shortenAddress(input.feedAddress ?? "");
  const description = input.feedDescription?.trim();
  if (shortAddress && description) return `${shortAddress} (${description})`;
  if (shortAddress) return shortAddress;
  return description ?? "";
}

/**
 * Keeps the manual terms payload input mounted while the user types across
 * missing-payload and mismatch states, and also when a URL-supplied payload
 * mismatches the on-chain hash.
 */
export function shouldShowManualPayloadInput(input: {
  rawUrlPayload: string | null;
  status: TermsVerificationStatus;
  userPayload: string;
}): boolean {
  if (input.userPayload.length > 0) return true;
  if (input.rawUrlPayload !== null) {
    return input.status === "mismatch";
  }
  return input.status === "missing-payload" || input.status === "mismatch";
}

export function formatBpsDecimal(bps: bigint, suffix = "x"): string {
  const whole = bps / 10_000n;
  const fraction = (bps % 10_000n) / 100n;
  return `${whole.toString()}.${fraction.toString().padStart(2, "0")}${suffix}`;
}

export function formatBpsPercent(bps: bigint): string {
  const whole = bps / 100n;
  const fraction = bps % 100n;
  return `${whole.toString()}.${fraction.toString().padStart(2, "0")}%`;
}

export function parseDateTimeLocalToTimestamp(value: string): bigint | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = new Date(trimmed).getTime();
  if (!Number.isFinite(ms)) return null;
  const seconds = Math.floor(ms / 1000);
  if (!Number.isSafeInteger(seconds) || seconds < 0) return null;
  return BigInt(seconds);
}

export function timestampToDateTimeLocal(timestamp: bigint | null): string {
  if (timestamp === null) return "";
  if (timestamp > BigInt(Number.MAX_SAFE_INTEGER)) return "";
  const date = new Date(Number(timestamp) * 1000);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${date.getFullYear().toString().padStart(4, "0")}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatUtcTimestamp(timestamp: bigint | null | undefined): string {
  if (timestamp === null || timestamp === undefined) return "";
  if (timestamp > BigInt(Number.MAX_SAFE_INTEGER)) return timestamp.toString();
  const date = new Date(Number(timestamp) * 1000);
  if (Number.isNaN(date.getTime())) return timestamp.toString();
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

export interface TimelineValidationResult {
  valid: boolean;
  error: "InvalidDeadlines" | "InvalidInput" | null;
}

export function validateMarketTimeline(
  chainNow: bigint | null,
  firstDeadline: bigint | null,
  expiry: bigint | null,
  resolveDeadline: bigint | null,
): TimelineValidationResult {
  if (firstDeadline === null || expiry === null || resolveDeadline === null) {
    return { valid: false, error: "InvalidInput" };
  }
  if (chainNow === null) {
    return { valid: false, error: null };
  }
  if (firstDeadline <= chainNow || firstDeadline >= expiry || expiry >= resolveDeadline) {
    return { valid: false, error: "InvalidDeadlines" };
  }
  return { valid: true, error: null };
}

export type PoolInvitePrecheckCode =
  | "public"
  | "ok"
  | "missing-wallet"
  | "invalid-bettor"
  | "invalid-deadline"
  | "invalid-signature"
  | "wrong-bettor"
  | "expired"
  | "loading-time";

export interface PoolInvitePrecheckInput {
  gateSigner: Address | string | null | undefined;
  connectedAddress: Address | string | null | undefined;
  inviteBettor: string | null | undefined;
  inviteDeadline: bigint | string | number | null | undefined;
  inviteSig: string | null | undefined;
  chainNow: bigint | null;
}

export interface PoolInvitePrecheckResult {
  ok: boolean;
  code: PoolInvitePrecheckCode;
  bettor?: Address;
  deadline?: bigint;
  signature?: Hex;
}

function coerceUintBigInt(value: bigint | string | number | null | undefined): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    return value >= 0n && value <= MAX_UINT256 ? value : null;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  return parseIntegerBigInt(value);
}

/**
 * Pre-validates PoolInvite gate parameters before any ERC-20 approval or
 * `placeBet` call. Validates the invite signature shape, exact bettor binding,
 * and deadline against the chain clock.
 */
export function preValidatePoolInvite(input: PoolInvitePrecheckInput): PoolInvitePrecheckResult {
  const gateSigner =
    typeof input.gateSigner === "string" ? parseAddressField(input.gateSigner, { allowZero: true }) : null;

  if (!gateSigner || gateSigner === zeroAddress) {
    return { ok: true, code: "public" };
  }

  const bettor = parseAddressField(input.inviteBettor ?? "");
  if (!bettor) return { ok: false, code: "invalid-bettor" };

  const deadline = coerceUintBigInt(input.inviteDeadline);
  if (deadline === null) return { ok: false, code: "invalid-deadline", bettor };

  const signature = parseSignatureHex(input.inviteSig ?? "");
  if (!signature) return { ok: false, code: "invalid-signature", bettor, deadline };

  const connected =
    typeof input.connectedAddress === "string"
      ? parseAddressField(input.connectedAddress)
      : null;
  if (!connected) {
    return { ok: false, code: "missing-wallet", bettor, deadline, signature };
  }

  if (connected.toLowerCase() !== bettor.toLowerCase()) {
    return { ok: false, code: "wrong-bettor", bettor, deadline, signature };
  }

  if (input.chainNow === null) {
    return { ok: false, code: "loading-time", bettor, deadline, signature };
  }

  if (input.chainNow > deadline) {
    return { ok: false, code: "expired", bettor, deadline, signature };
  }

  return { ok: true, code: "ok", bettor, deadline, signature };
}

export interface PoolOutcomeLabelContext {
  numOutcomes: number;
  resolverClass: ResolverClassification;
  chainlinkConfig: ChainlinkConfig | null;
  feedDecimals: number | null;
  feedSymbol: string;
  termsOutcomes?: readonly string[] | null;
  dict: TranslationDictionary;
}

/**
 * Builds outcome labels for display. Chainlink markets always override the
 * first two labels with the protocol-derived conditions so free-form terms
 * cannot invert price direction.
 */
export function buildPoolOutcomeLabels(context: PoolOutcomeLabelContext): string[] {
  const labels = Array.from({ length: context.numOutcomes }, (_, index) => {
    const term = context.termsOutcomes?.[index];
    if (typeof term === "string" && term.trim().length > 0) {
      return sanitizeDisplayText(term.trim());
    }
    return formatTemplate(context.dict.pool.outcomeLabel, { index: index + 1 });
  });

  if (context.resolverClass === "chainlink-price" && context.numOutcomes >= 2) {
    const canDerive =
      context.chainlinkConfig !== null &&
      context.feedDecimals !== null &&
      Number.isInteger(context.feedDecimals) &&
      context.feedDecimals >= 0 &&
      context.feedDecimals <= 255 &&
      context.numOutcomes === 2;
    if (canDerive && context.chainlinkConfig && context.feedDecimals !== null) {
      const derived = deriveChainlinkOutcomeLabels(
        context.chainlinkConfig,
        context.feedDecimals,
        context.feedSymbol,
        context.dict,
      );
      labels[0] = derived.outcome1;
      labels[1] = derived.outcome2;
    } else {
      // Fail closed while feed metadata is loading or config decoding failed:
      // never expose creator-supplied labels for Chainlink outcomes.
      labels[0] = formatTemplate(context.dict.pool.outcomeLabel, { index: 1 });
      labels[1] = formatTemplate(context.dict.pool.outcomeLabel, { index: 2 });
    }
  }

  return labels;
}

export type ResolverKind = "socialMultisig" | "chainlinkPrice" | "optimisticBond";

export interface ResolverFormState {
  kind: ResolverKind;
  witnesses: string[];
  threshold: number;
  allowEarlyResolve: boolean;
  forbidStakedWitness: boolean;
  priceFeed: string;
  targetPrice: string;
  mode: PriceMode;
  maxStaleness: string;
  touchChallengeWindow: string;
  bondAmount: string;
  optimisticChallengeWindow: string;
  settlementBuffer: string;
  arbiters: string[];
  arbiterThreshold: number;
  allowEarlyPropose: boolean;
  forbidStakedArbiter: boolean;
}

export function createInitialResolverFormState(samples?: DeploymentSamples): ResolverFormState {
  return {
    kind: "socialMultisig",
    witnesses: [""],
    threshold: 1,
    allowEarlyResolve: false,
    forbidStakedWitness: true,
    priceFeed: samples?.ethUsdFeed ?? "",
    targetPrice: "3000",
    mode: PRICE_MODE.EXPIRY_GTE,
    maxStaleness: "3600",
    touchChallengeWindow: "3600",
    bondAmount: "100",
    optimisticChallengeWindow: "3600",
    settlementBuffer: "3600",
    arbiters: [""],
    arbiterThreshold: 1,
    allowEarlyPropose: false,
    forbidStakedArbiter: true,
  };
}

export type ResolverValidationErrorKey =
  | "resolverUnconfigured"
  | "InvalidDeadlines"
  | "InvalidWitnessList"
  | "ZeroAddress"
  | "DuplicateSigner"
  | "InvalidThreshold"
  | "UnsupportedOutcomeCount"
  | "InvalidPriceFeed"
  | "InvalidTargetPrice"
  | "InvalidMaxStaleness"
  | "InvalidTouchChallengeWindow"
  | "InvalidBondAmount"
  | "InvalidChallengeWindow"
  | "InvalidSettlementBuffer"
  | "InvalidArbiterList"
  | "InvalidArbiterThreshold"
  | "feedUnavailable";

export interface ResolverResolutionContext {
  numOutcomes: number;
  expiry: bigint | null;
  resolveDeadline: bigint | null;
  resolvedDeployment: ResolvedDeployment;
  feedDecimals: number | null;
  stakeTokenDecimals?: number | null;
}

export interface ResolverResolution {
  ok: boolean;
  resolverAddress: Address | null;
  resolverData: Hex | null;
  errorCode: ResolverValidationErrorKey | null;
  errorDetail?: string;
  multisigConfig: MultisigConfig | null;
  chainlinkConfig: ChainlinkConfig | null;
  optimisticConfig: OptimisticConfig | null;
  deadlineBuffer: DeadlineBufferStatus | null;
}

function resolverFailure(
  errorCode: ResolverValidationErrorKey,
  extra: Partial<ResolverResolution> = {},
): ResolverResolution {
  return {
    ok: false,
    resolverAddress: null,
    resolverData: null,
    errorCode,
    multisigConfig: null,
    chainlinkConfig: null,
    optimisticConfig: null,
    deadlineBuffer: null,
    ...extra,
  };
}

export function resolveResolverForm(
  state: ResolverFormState,
  context: ResolverResolutionContext,
): ResolverResolution {
  const contracts = context.resolvedDeployment.contracts;
  if (!contracts) return resolverFailure("resolverUnconfigured");

  if (state.kind === "socialMultisig") {
    if (
      state.witnesses.length === 0 ||
      state.witnesses.length > MAX_MULTISIG_WITNESSES
    ) {
      return resolverFailure("InvalidWitnessList");
    }
    const witnesses: Address[] = [];
    const seen = new Set<string>();
    for (const raw of state.witnesses) {
      const trimmed = raw.trim();
      if (!trimmed || !isAddress(trimmed)) {
        return resolverFailure("InvalidWitnessList");
      }
      let checksummed: Address;
      try {
        checksummed = getAddress(trimmed);
      } catch {
        return resolverFailure("InvalidWitnessList");
      }
      if (checksummed === zeroAddress) return resolverFailure("ZeroAddress");
      const key = checksummed.toLowerCase();
      if (seen.has(key)) {
        return resolverFailure("DuplicateSigner", { errorDetail: checksummed });
      }
      seen.add(key);
      witnesses.push(checksummed);
    }

    if (
      !Number.isInteger(state.threshold) ||
      state.threshold < 1 ||
      state.threshold > witnesses.length
    ) {
      return resolverFailure("InvalidThreshold");
    }

    const config: MultisigConfig = {
      witnesses,
      threshold: state.threshold,
      allowEarlyResolve: state.allowEarlyResolve,
      forbidStakedWitness: state.forbidStakedWitness,
    };
    try {
      validateMultisigConfig(config);
      const resolverData = encodeMultisigConfig(config);
      return {
        ok: true,
        resolverAddress: contracts.socialMultisigResolver,
        resolverData,
        errorCode: null,
        multisigConfig: config,
        chainlinkConfig: null,
        optimisticConfig: null,
        deadlineBuffer: null,
      };
    } catch {
      return resolverFailure("InvalidWitnessList");
    }
  }

  if (state.kind === "optimisticBond") {
    const optimisticResolver = contracts.optimisticBondResolver;
    if (!optimisticResolver) return resolverFailure("resolverUnconfigured");
    if (context.expiry === null || context.resolveDeadline === null) {
      return resolverFailure("InvalidDeadlines");
    }

    const stakeDecimals =
      context.stakeTokenDecimals === undefined ? 18 : context.stakeTokenDecimals;
    if (
      stakeDecimals === null ||
      !Number.isInteger(stakeDecimals) ||
      stakeDecimals < 0 ||
      stakeDecimals > 255
    ) {
      return resolverFailure("InvalidBondAmount");
    }

    const bondAmount = parseTokenAmount(state.bondAmount, stakeDecimals);
    if (bondAmount === null || bondAmount <= 0n || bondAmount > MAX_UINT128) {
      return resolverFailure("InvalidBondAmount");
    }

    const challengeWindow = parseIntegerBigInt(state.optimisticChallengeWindow);
    if (
      challengeWindow === null ||
      challengeWindow < MIN_OPTIMISTIC_CHALLENGE_WINDOW ||
      challengeWindow > MAX_UINT64
    ) {
      return resolverFailure("InvalidChallengeWindow");
    }

    const settlementBuffer = parseIntegerBigInt(state.settlementBuffer);
    if (
      settlementBuffer === null ||
      settlementBuffer < MIN_OPTIMISTIC_SETTLEMENT_BUFFER ||
      settlementBuffer > MAX_UINT64
    ) {
      return resolverFailure("InvalidSettlementBuffer");
    }

    if (
      context.expiry + challengeWindow + settlementBuffer >
      context.resolveDeadline
    ) {
      return resolverFailure("InvalidDeadlines", { deadlineBuffer: "invalid" });
    }

    if (
      state.arbiters.length === 0 ||
      state.arbiters.length > MAX_MULTISIG_WITNESSES
    ) {
      return resolverFailure("InvalidArbiterList");
    }
    const arbiters: Address[] = [];
    const seenArbiters = new Set<string>();
    for (const raw of state.arbiters) {
      const trimmed = raw.trim();
      if (!trimmed || !isAddress(trimmed)) {
        return resolverFailure("InvalidArbiterList");
      }
      let checksummed: Address;
      try {
        checksummed = getAddress(trimmed);
      } catch {
        return resolverFailure("InvalidArbiterList");
      }
      if (checksummed === zeroAddress) return resolverFailure("ZeroAddress");
      const key = checksummed.toLowerCase();
      if (seenArbiters.has(key)) {
        return resolverFailure("DuplicateSigner", { errorDetail: checksummed });
      }
      seenArbiters.add(key);
      arbiters.push(checksummed);
    }

    if (
      !Number.isInteger(state.arbiterThreshold) ||
      state.arbiterThreshold < 1 ||
      state.arbiterThreshold > arbiters.length
    ) {
      return resolverFailure("InvalidArbiterThreshold");
    }

    const config: OptimisticConfig = {
      bondAmount,
      challengeWindow,
      settlementBuffer,
      arbiters,
      arbiterThreshold: state.arbiterThreshold,
      allowEarlyPropose: state.allowEarlyPropose,
      forbidStakedArbiter: state.forbidStakedArbiter,
    };

    const deadlineBuffer = evaluateDeadlineBuffer(
      "touch",
      context.expiry,
      challengeWindow + settlementBuffer,
      context.resolveDeadline,
    );

    try {
      const resolverData = encodeOptimisticConfig(config);
      return {
        ok: true,
        resolverAddress: optimisticResolver,
        resolverData,
        errorCode: null,
        multisigConfig: null,
        chainlinkConfig: null,
        optimisticConfig: config,
        deadlineBuffer,
      };
    } catch {
      return resolverFailure("InvalidArbiterList");
    }
  }

  if (context.numOutcomes !== 2) {
    return resolverFailure("UnsupportedOutcomeCount");
  }
  if (context.expiry === null || context.resolveDeadline === null) {
    return resolverFailure("InvalidDeadlines");
  }

  const priceFeed = parseAddressField(state.priceFeed);
  if (!priceFeed) return resolverFailure("InvalidPriceFeed");
  if (context.feedDecimals === null) return resolverFailure("feedUnavailable");

  const targetPrice = parseTokenAmount(state.targetPrice, context.feedDecimals);
  if (targetPrice === null || targetPrice <= 0n || targetPrice > MAX_INT256) {
    return resolverFailure("InvalidTargetPrice");
  }

  const maxStaleness = parseIntegerBigInt(state.maxStaleness);
  if (maxStaleness === null) return resolverFailure("InvalidMaxStaleness");

  const isExpiryMode = state.mode === PRICE_MODE.EXPIRY_GTE || state.mode === PRICE_MODE.EXPIRY_LTE;
  let touchChallengeWindow = 0n;
  if (!isExpiryMode) {
    const parsedWindow = parseIntegerBigInt(state.touchChallengeWindow);
    if (parsedWindow === null) return resolverFailure("InvalidTouchChallengeWindow");
    touchChallengeWindow = parsedWindow;
  }

  const config: ChainlinkConfig = {
    priceFeed,
    targetPrice,
    mode: state.mode,
    maxStaleness,
    touchChallengeWindow,
  };

  try {
    validateChainlinkConfig(config);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("targetPrice")) return resolverFailure("InvalidTargetPrice");
    if (message.includes("maxStaleness")) return resolverFailure("InvalidMaxStaleness");
    if (message.includes("touchChallengeWindow")) return resolverFailure("InvalidTouchChallengeWindow");
    if (message.includes("priceFeed")) return resolverFailure("InvalidPriceFeed");
    return resolverFailure("InvalidPriceFeed");
  }

  const deadlineBuffer = evaluateDeadlineBuffer(
    isExpiryMode ? "expiry" : "touch",
    context.expiry,
    touchChallengeWindow,
    context.resolveDeadline,
  );
  if (deadlineBuffer === "invalid") {
    return resolverFailure(isExpiryMode ? "InvalidDeadlines" : "InvalidTouchChallengeWindow", {
      deadlineBuffer,
    });
  }

  try {
    const resolverData = encodeChainlinkConfig(config);
    return {
      ok: true,
      resolverAddress: contracts.chainlinkPriceResolver,
      resolverData,
      errorCode: null,
      multisigConfig: null,
      chainlinkConfig: config,
      optimisticConfig: null,
      deadlineBuffer,
    };
  } catch {
    return resolverFailure("InvalidPriceFeed");
  }
}

export function resolverErrorMessage(
  errorCode: ResolverValidationErrorKey | null,
  errorDetail: string | undefined,
  dict: TranslationDictionary,
): string | null {
  if (!errorCode) return null;
  switch (errorCode) {
    case "resolverUnconfigured":
      return dict.common.notFound;
    case "InvalidDeadlines":
      return dict.errors.InvalidDeadlines;
    case "InvalidWitnessList":
      return dict.errors.InvalidWitnessList;
    case "ZeroAddress":
      return dict.errors.ZeroAddress;
    case "DuplicateSigner":
      return formatTemplate(dict.errors.DuplicateSigner, { signer: errorDetail ?? "" });
    case "InvalidThreshold":
      return dict.errors.InvalidThreshold;
    case "UnsupportedOutcomeCount":
      return dict.errors.UnsupportedOutcomeCount;
    case "InvalidPriceFeed":
      return dict.errors.InvalidPriceFeed;
    case "InvalidTargetPrice":
      return dict.errors.InvalidTargetPrice;
    case "InvalidMaxStaleness":
      return dict.errors.InvalidMaxStaleness;
    case "InvalidTouchChallengeWindow":
      return dict.errors.InvalidTouchChallengeWindow;
    case "InvalidBondAmount":
      return dict.errors.InvalidBondAmount;
    case "InvalidChallengeWindow":
      return dict.errors.InvalidChallengeWindow;
    case "InvalidSettlementBuffer":
      return dict.errors.InvalidSettlementBuffer;
    case "InvalidArbiterList":
      return dict.errors.InvalidArbiterList;
    case "InvalidArbiterThreshold":
      return dict.errors.InvalidArbiterThreshold;
    case "feedUnavailable":
      return dict.common.invalidInput;
    default:
      return dict.common.invalidInput;
  }
}
