import { formatUnits, parseUnits } from "viem";

const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_UINT80 = (1n << 80n) - 1n;
export const MAX_UINT16 = 0xffffn;

export const MIN_HOURS = 3600n;
export const TOUCH_TIGHT_BUFFER = 4n * MIN_HOURS;
export const EXPIRY_TIGHT_BUFFER = 2n * MIN_HOURS;
export const DEFAULT_MAX_TOUCH_SCAN = 256;

const TOKEN_DECIMALS_MAX = 255;

function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > TOKEN_DECIMALS_MAX) {
    throw new RangeError(`decimals must be an integer between 0 and ${TOKEN_DECIMALS_MAX}`);
  }
}

/**
 * Parses a human-readable decimal token amount into base units using viem's
 * exact string parser (never floating point). Returns null for empty,
 * negative, non-decimal, or over-precision input.
 */
export function parseTokenAmount(input: string, decimals: number): bigint | null {
  assertDecimals(decimals);
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) return null;
  const dot = trimmed.indexOf(".");
  if (dot !== -1) {
    const significantFraction = trimmed.slice(dot + 1).replace(/0+$/, "");
    if (significantFraction.length > decimals) return null;
  }

  try {
    const parsed = parseUnits(trimmed, decimals);
    return parsed >= 0n ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Formats base units into a decimal string with viem's exact formatter.
 * When `maxFrac` is supplied, extra fractional digits are truncated (never
 * rounded up) and trailing zeros are removed.
 */
export function formatTokenAmount(amount: bigint, decimals: number, maxFrac?: number): string {
  assertDecimals(decimals);
  if (maxFrac !== undefined && (!Number.isInteger(maxFrac) || maxFrac < 0)) {
    throw new RangeError("maxFrac must be a non-negative integer");
  }

  const formatted = formatUnits(amount, decimals);
  if (maxFrac === undefined) return formatted;

  const dot = formatted.indexOf(".");
  if (dot === -1) return formatted;
  const whole = formatted.slice(0, dot);
  const fraction = formatted.slice(dot + 1);
  if (maxFrac === 0) return whole;

  const truncated = fraction.slice(0, maxFrac).replace(/0+$/, "");
  return truncated.length > 0 ? `${whole}.${truncated}` : whole;
}

function formatBpsDecimal(bps: bigint, suffix: string): string {
  const whole = bps / 10_000n;
  const fraction = (bps % 10_000n) / 100n;
  return `${whole.toString()}.${fraction.toString().padStart(2, "0")}${suffix}`;
}

function formatBpsPercent(bps: bigint): string {
  const whole = bps / 100n;
  const fraction = bps % 100n;
  return `${whole.toString()}.${fraction.toString().padStart(2, "0")}%`;
}

export interface CoreImpliedOdds {
  totalPot: bigint;
  makerMultiplierBps: bigint;
  takerMultiplierBps: bigint;
  makerWinProbabilityBps: bigint;
  takerWinProbabilityBps: bigint;
  makerMultiplier: string;
  takerMultiplier: string;
  makerWinProbability: string;
  takerWinProbability: string;
}

/**
 * Fixed-odds 1v1 implied odds. The winner receives the entire pot, so:
 *   multiplier = totalPot / stake
 *   implied win probability = stake / totalPot
 * Everything is scaled in basis points with bigint floor division.
 */
export function computeCoreImpliedOdds(makerStake: bigint, takerStake: bigint): CoreImpliedOdds {
  if (makerStake <= 0n || takerStake <= 0n) {
    throw new RangeError("makerStake and takerStake must be positive");
  }
  const totalPot = makerStake + takerStake;
  const makerMultiplierBps = (totalPot * 10_000n) / makerStake;
  const takerMultiplierBps = (totalPot * 10_000n) / takerStake;
  const makerWinProbabilityBps = (makerStake * 10_000n) / totalPot;
  const takerWinProbabilityBps = (takerStake * 10_000n) / totalPot;

  return {
    totalPot,
    makerMultiplierBps,
    takerMultiplierBps,
    makerWinProbabilityBps,
    takerWinProbabilityBps,
    makerMultiplier: formatBpsDecimal(makerMultiplierBps, "x"),
    takerMultiplier: formatBpsDecimal(takerMultiplierBps, "x"),
    makerWinProbability: formatBpsPercent(makerWinProbabilityBps),
    takerWinProbability: formatBpsPercent(takerWinProbabilityBps),
  };
}

export interface PoolProjectedPayout {
  payout: bigint;
  multiplierBps: bigint;
  shareBps: bigint;
}

/**
 * Mirrors OpenBetPool.claim's floor division:
 *   payout = floor((existingUserWinStake + additional) * (existingTotalPool + additional)
 *                   / (existingOutcomePool + additional))
 * `multiplierBps` is projected payout per unit of the user's total winning stake;
 * `shareBps` is the user's projected share of the winning outcome pool.
 */
export function computePoolProjectedPayout(
  userAdditionalStake: bigint,
  existingUserWinStake: bigint,
  existingOutcomePool: bigint,
  existingTotalPool: bigint,
): PoolProjectedPayout {
  if (
    userAdditionalStake < 0n ||
    existingUserWinStake < 0n ||
    existingOutcomePool < 0n ||
    existingTotalPool < 0n
  ) {
    throw new RangeError("stake values must be non-negative");
  }

  const newUserWinStake = existingUserWinStake + userAdditionalStake;
  const newOutcomePool = existingOutcomePool + userAdditionalStake;
  const newTotalPool = existingTotalPool + userAdditionalStake;
  if (newOutcomePool === 0n) {
    return { payout: 0n, multiplierBps: 0n, shareBps: 0n };
  }

  const payout = (newUserWinStake * newTotalPool) / newOutcomePool;
  const multiplierBps = newUserWinStake > 0n ? (payout * 10_000n) / newUserWinStake : 0n;
  const shareBps = (newUserWinStake * 10_000n) / newOutcomePool;
  return { payout, multiplierBps, shareBps };
}

export interface PhaseRoundId {
  phaseId: bigint;
  aggRoundId: bigint;
}

/** Builds a Chainlink uint80 round id as (phaseId << 64) | aggRoundId. */
export function buildPhaseRoundId(phaseId: bigint, aggRoundId: bigint): bigint {
  if (phaseId < 0n || phaseId > MAX_UINT16) {
    throw new RangeError("phaseId must be a uint16");
  }
  if (aggRoundId < 0n || aggRoundId > MAX_UINT64) {
    throw new RangeError("aggRoundId must be a uint64");
  }
  return (phaseId << 64n) | aggRoundId;
}

/** Splits a Chainlink uint80 round id into its uint16 phase and uint64 round. */
export function splitPhaseRoundId(roundId: bigint): PhaseRoundId {
  if (roundId < 0n || roundId > MAX_UINT80) {
    throw new RangeError("roundId must be a uint80");
  }
  const phaseId = roundId >> 64n;
  const aggRoundId = roundId & MAX_UINT64;
  if (phaseId > MAX_UINT16) {
    throw new RangeError("phaseId must be a uint16");
  }
  return { phaseId, aggRoundId };
}

export interface ChainlinkRoundData {
  roundId: bigint;
  answer: bigint;
  updatedAt: bigint;
  startedAt?: bigint;
  answeredInRound?: bigint;
}

export type ChainlinkRoundTuple = readonly [bigint, bigint, bigint, bigint, bigint?];
export type ChainlinkRoundResult = ChainlinkRoundData | ChainlinkRoundTuple | null | undefined;

export type ReadChainlinkRound = (
  roundId: bigint,
) => Promise<ChainlinkRoundResult> | ChainlinkRoundResult;

export interface ExpiryAnchorResult {
  roundId: bigint;
  /** 0n means the anchor is still the latest round and the contract's Case A applies. */
  nextRoundId: bigint;
  anchor: ChainlinkRoundData;
  next: ChainlinkRoundData | null;
  isLatest: boolean;
}

type CachedRoundReader = (roundId: bigint) => Promise<ChainlinkRoundData | null>;

function toBigIntValue(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function normalizeRoundData(raw: unknown, expectedRoundId?: bigint): ChainlinkRoundData | null {
  let roundIdRaw: unknown;
  let answerRaw: unknown;
  let updatedAtRaw: unknown;
  let startedAtRaw: unknown;
  let answeredInRoundRaw: unknown;

  if (Array.isArray(raw)) {
    if (raw.length < 4) return null;
    [roundIdRaw, answerRaw, startedAtRaw, updatedAtRaw, answeredInRoundRaw] = raw;
  } else if (raw !== null && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    roundIdRaw = record.roundId;
    answerRaw = record.answer;
    updatedAtRaw = record.updatedAt;
    startedAtRaw = record.startedAt;
    answeredInRoundRaw = record.answeredInRound;
  } else {
    return null;
  }

  const roundId = toBigIntValue(roundIdRaw);
  const answer = toBigIntValue(answerRaw);
  const updatedAt = toBigIntValue(updatedAtRaw);
  if (roundId === null || answer === null || updatedAt === null) return null;
  if (roundId < 1n || roundId > MAX_UINT80) return null;
  if (updatedAt <= 0n) return null;
  if (expectedRoundId !== undefined && roundId !== expectedRoundId) return null;

  const result: ChainlinkRoundData = { roundId, answer, updatedAt };
  const startedAt = toBigIntValue(startedAtRaw);
  if (startedAt !== null) result.startedAt = startedAt;
  const answeredInRound = toBigIntValue(answeredInRoundRaw);
  if (answeredInRound !== null) result.answeredInRound = answeredInRound;
  return result;
}

function createCachedReader(readRound: ReadChainlinkRound): CachedRoundReader {
  const cache = new Map<bigint, ChainlinkRoundData | null>();
  return async (roundId: bigint): Promise<ChainlinkRoundData | null> => {
    const cached = cache.get(roundId);
    if (cached !== undefined) return cached;
    let raw: ChainlinkRoundResult = null;
    try {
      raw = await readRound(roundId);
    } catch {
      raw = null;
    }
    const normalized = normalizeRoundData(raw, roundId);
    cache.set(roundId, normalized);
    return normalized;
  };
}

async function resolveLatestRound(
  latestRound: bigint | ChainlinkRoundData | ChainlinkRoundTuple,
  readRound: CachedRoundReader,
): Promise<ChainlinkRoundData | null> {
  if (typeof latestRound === "bigint") {
    return readRound(latestRound);
  }
  return normalizeRoundData(latestRound);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason !== undefined) throw signal.reason;
  const error = new Error("Aborted");
  error.name = "AbortError";
  throw error;
}

async function readPhaseFirstRound(
  readRound: CachedRoundReader,
  phaseId: bigint,
): Promise<ChainlinkRoundData | null> {
  return readRound(buildPhaseRoundId(phaseId, 1n));
}

/** Finds the last existing aggregator round in a phase via exponential + binary search. */
async function findLastRoundInPhase(
  readRound: CachedRoundReader,
  phaseId: bigint,
  signal?: AbortSignal,
): Promise<ChainlinkRoundData | null> {
  throwIfAborted(signal);
  const first = await readRound(buildPhaseRoundId(phaseId, 1n));
  if (!first) return null;

  let lo = 1n;
  let step = 1n;
  let hi: bigint;
  for (;;) {
    throwIfAborted(signal);
    const probe = lo + step;
    if (probe > MAX_UINT64) {
      hi = MAX_UINT64 + 1n;
      break;
    }
    const data = await readRound(buildPhaseRoundId(phaseId, probe));
    if (data) {
      lo = probe;
      step <<= 1n;
    } else {
      hi = probe;
      break;
    }
  }

  while (hi - lo > 1n) {
    throwIfAborted(signal);
    const mid = (lo + hi) >> 1n;
    const data = await readRound(buildPhaseRoundId(phaseId, mid));
    if (data) lo = mid;
    else hi = mid;
  }

  return readRound(buildPhaseRoundId(phaseId, lo));
}

async function detectPhaseStart(readRound: CachedRoundReader, latestPhase: bigint): Promise<bigint> {
  if (latestPhase === 0n) return 0n;
  const phaseZeroFirst = await readRound(1n);
  return phaseZeroFirst ? 0n : 1n;
}

/**
 * Finds the European expiry anchor round and its adjacent successor round:
 *  - `roundId`: latest round with `updatedAt <= expiry` (fresh within maxStaleness),
 *  - `nextRoundId`: first adjacent round with `updatedAt > expiry`, or 0n when the
 *    anchor is still the latest round and `chainNow > expiry` (contract Case A).
 * Returns null when no valid proof anchor can be constructed yet.
 */
export async function findExpiryAnchorRound(
  readRound: ReadChainlinkRound,
  latestRound: bigint | ChainlinkRoundData | ChainlinkRoundTuple,
  expiry: bigint,
  maxStaleness: bigint,
  chainNow: bigint,
): Promise<ExpiryAnchorResult | null> {
  if (expiry < 0n || maxStaleness < 0n || chainNow < 0n) {
    throw new RangeError("expiry, maxStaleness, and chainNow must be non-negative");
  }
  if (chainNow < expiry) return null;

  const reader = createCachedReader(readRound);
  const latest = await resolveLatestRound(latestRound, reader);
  if (!latest) return null;

  // Latest round is at or before expiry: contract Case A (nextRoundId = 0).
  if (latest.updatedAt <= expiry) {
    if (latest.answer <= 0n) return null;
    if (expiry - latest.updatedAt > maxStaleness) return null;
    if (chainNow <= expiry) return null;
    return {
      roundId: latest.roundId,
      nextRoundId: 0n,
      anchor: latest,
      next: null,
      isLatest: true,
    };
  }

  // Latest round is beyond expiry: locate the latest phase whose first round is <= expiry.
  const latestPhase = latest.roundId >> 64n;
  const latestAgg = latest.roundId & MAX_UINT64;
  const phaseStart = await detectPhaseStart(reader, latestPhase);
  const firstRound = await readPhaseFirstRound(reader, phaseStart);
  if (!firstRound || firstRound.updatedAt > expiry) return null;

  let loPhase = phaseStart;
  let hiPhase = latestPhase;
  while (loPhase < hiPhase) {
    const mid = (loPhase + hiPhase + 1n) >> 1n;
    const first = await readPhaseFirstRound(reader, mid);
    if (first && first.updatedAt <= expiry) loPhase = mid;
    else hiPhase = mid - 1n;
  }
  const phase = loPhase;

  let lastAgg: bigint;
  if (phase === latestPhase) {
    lastAgg = latestAgg;
  } else {
    const lastRound = await findLastRoundInPhase(reader, phase);
    if (!lastRound) return null;
    lastAgg = lastRound.roundId & MAX_UINT64;
  }

  let foundAgg = 0n;
  let low = 1n;
  let high = lastAgg;
  while (low <= high) {
    const mid = (low + high) >> 1n;
    const data = await reader(buildPhaseRoundId(phase, mid));
    if (!data) {
      high = mid - 1n;
    } else if (data.updatedAt <= expiry) {
      foundAgg = mid;
      low = mid + 1n;
    } else {
      high = mid - 1n;
    }
  }
  if (foundAgg === 0n) return null;

  const anchorId = buildPhaseRoundId(phase, foundAgg);
  const anchor = await reader(anchorId);
  if (!anchor || anchor.updatedAt > expiry || anchor.answer <= 0n) return null;
  if (expiry - anchor.updatedAt > maxStaleness) return null;

  let next: ChainlinkRoundData | null = null;
  let samePhaseNext: ChainlinkRoundData | null = null;
  if (foundAgg < MAX_UINT64) {
    samePhaseNext = await reader(anchorId + 1n);
    if (samePhaseNext && samePhaseNext.updatedAt > expiry) {
      next = samePhaseNext;
    }
  }

  if (!next && phase < MAX_UINT16) {
    const nextPhaseFirst = await readPhaseFirstRound(reader, phase + 1n);
    // Contract cross-phase migration requires roundId + 1 to be missing (or updatedAt == 0).
    if (!samePhaseNext && nextPhaseFirst && nextPhaseFirst.updatedAt > expiry) {
      next = nextPhaseFirst;
    }
  }

  if (!next) return null;
  return {
    roundId: anchorId,
    nextRoundId: next.roundId,
    anchor,
    next,
    isLatest: false,
  };
}

/**
 * Scans backwards from the latest Chainlink round to find a round whose
 * updatedAt lies in [observationStart, expiry] and satisfies the touch
 * condition (mode 2 = TOUCH_GTE: answer >= targetPrice; mode 3 = TOUCH_LTE:
 * answer <= targetPrice). Returns the most recent matching round or null.
 */
export async function scanTouchRound(
  readRound: ReadChainlinkRound,
  latestRound: bigint | ChainlinkRoundData | ChainlinkRoundTuple,
  observationStart: bigint,
  expiry: bigint,
  targetPrice: bigint,
  mode: 2 | 3,
  maxScan: number = DEFAULT_MAX_TOUCH_SCAN,
  signal?: AbortSignal,
): Promise<ChainlinkRoundData | null> {
  if (mode !== 2 && mode !== 3) {
    throw new RangeError("mode must be 2 (TOUCH_GTE) or 3 (TOUCH_LTE)");
  }
  if (observationStart < 0n || expiry < 0n || targetPrice < 0n) {
    throw new RangeError("observationStart, expiry, and targetPrice must be non-negative");
  }
  if (observationStart > expiry) return null;
  if (!Number.isInteger(maxScan) || maxScan < 0) {
    throw new RangeError("maxScan must be a non-negative integer");
  }
  if (maxScan === 0) return null;
  throwIfAborted(signal);

  const reader = createCachedReader(readRound);
  const latest = await resolveLatestRound(latestRound, reader);
  if (!latest) return null;
  if (latest.updatedAt < observationStart) return null;

  let current: ChainlinkRoundData | null = latest;
  let inspected = 0;
  while (current && inspected < maxScan) {
    throwIfAborted(signal);
    inspected += 1;

    if (current.updatedAt < observationStart) break;
    if (current.updatedAt <= expiry && current.answer > 0n) {
      const touched =
        mode === 2 ? current.answer >= targetPrice : current.answer <= targetPrice;
      if (touched) return current;
    }

    const phase = current.roundId >> 64n;
    const agg = current.roundId & MAX_UINT64;
    if (agg > 1n) {
      current = await reader(current.roundId - 1n);
    } else if (phase > 0n) {
      const previousPhaseLast = await findLastRoundInPhase(reader, phase - 1n, signal);
      if (!previousPhaseLast) break;
      if (previousPhaseLast.updatedAt < observationStart) break;
      current = previousPhaseLast;
    } else {
      break;
    }
  }

  return null;
}

export type DeadlineBufferStatus = "invalid" | "zero-buffer" | "tight-buffer" | "healthy";

/**
 * Evaluates the submission buffer left between the earliest valid resolution
 * time and resolveDeadline.
 */
export function evaluateDeadlineBuffer(
  mode: "expiry" | "touch",
  expiry: bigint,
  touchChallengeWindow: bigint,
  resolveDeadline: bigint,
): DeadlineBufferStatus {
  if (mode === "expiry") {
    if (resolveDeadline <= expiry) return "invalid";
    const margin = resolveDeadline - expiry;
    if (margin < EXPIRY_TIGHT_BUFFER) return "tight-buffer";
    return "healthy";
  }

  if (mode !== "touch") {
    return "invalid";
  }
  if (touchChallengeWindow < 0n) return "invalid";
  const earliestResolution = expiry + touchChallengeWindow;
  if (resolveDeadline < earliestResolution) return "invalid";
  if (resolveDeadline === earliestResolution) return "zero-buffer";
  const margin = resolveDeadline - earliestResolution;
  if (margin < TOUCH_TIGHT_BUFFER) return "tight-buffer";
  return "healthy";
}
