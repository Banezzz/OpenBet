import { formatUnits, parseUnits } from "viem";

const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_UINT80 = (1n << 80n) - 1n;
export const MAX_UINT16 = 0xffffn;

export const MIN_HOURS = 3600n;
export const TOUCH_TIGHT_BUFFER = 4n * MIN_HOURS;
export const EXPIRY_TIGHT_BUFFER = 2n * MIN_HOURS;
export const DEFAULT_MAX_TOUCH_SCAN = 1024;
export const MAX_CONSECUTIVE_HOLE_SKIPS = 256;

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

export interface OrderMakerPayout {
  unmatchedComponent: bigint;
  matchedComponent: bigint;
  totalPayout: bigint;
}

function assertNonNegativeOrderValue(value: bigint, label: string): bigint {
  if (typeof value !== "bigint" || value < 0n) {
    throw new RangeError(`${label} must be a non-negative bigint`);
  }
  return value;
}

function assertOrderOutcome(finalOutcome: number | bigint): number {
  const normalized =
    typeof finalOutcome === "bigint"
      ? finalOutcome >= 0n && finalOutcome <= 2n
        ? Number(finalOutcome)
        : Number.NaN
      : finalOutcome;
  if (!Number.isInteger(normalized) || normalized < 0 || normalized > 2) {
    throw new RangeError("finalOutcome must be 0 (VOID), 1 (MAKER_WINS), or 2 (TAKERS_WIN)");
  }
  return normalized;
}

/**
 * Mirrors OpenBetOrder._fillOrder's floor division:
 *   matchedSlice = floor(fillAmount * totalMakerStake / totalTakerStake)
 */
export function computeOrderMatchedMakerSlice(
  fillAmount: bigint,
  totalMakerStake: bigint,
  totalTakerStake: bigint,
): bigint {
  assertNonNegativeOrderValue(fillAmount, "fillAmount");
  assertNonNegativeOrderValue(totalMakerStake, "totalMakerStake");
  assertNonNegativeOrderValue(totalTakerStake, "totalTakerStake");
  if (totalTakerStake === 0n) {
    throw new RangeError("totalTakerStake must be positive");
  }
  return (fillAmount * totalMakerStake) / totalTakerStake;
}

/**
 * Mirrors OpenBetOrder's tail-clamped minimum fill:
 *   minFillAmount == 0 ? 0 : min(minFillAmount, remainingTakerCapacity)
 */
export function computeOrderEffectiveMinFill(
  minFillAmount: bigint,
  remainingTakerCapacity: bigint,
): bigint {
  assertNonNegativeOrderValue(minFillAmount, "minFillAmount");
  assertNonNegativeOrderValue(remainingTakerCapacity, "remainingTakerCapacity");
  if (minFillAmount === 0n) return 0n;
  return minFillAmount < remainingTakerCapacity ? minFillAmount : remainingTakerCapacity;
}

/**
 * Mirrors OpenBetOrder._claim for the maker. `unmatchedWithdrawn` shares one
 * latch across `withdrawUnmatched` and the maker claim so the unmatched slice
 * is never paid twice.
 */
export function computeOrderMakerPayout(params: {
  totalMakerStake: bigint;
  matchedMakerStake: bigint;
  filledTakerStake: bigint;
  finalOutcome: number | bigint;
  unmatchedWithdrawn: boolean;
}): OrderMakerPayout {
  if (!params || typeof params !== "object") {
    throw new TypeError("computeOrderMakerPayout requires a params object");
  }
  const totalMakerStake = assertNonNegativeOrderValue(params.totalMakerStake, "totalMakerStake");
  const matchedMakerStake = assertNonNegativeOrderValue(params.matchedMakerStake, "matchedMakerStake");
  const filledTakerStake = assertNonNegativeOrderValue(params.filledTakerStake, "filledTakerStake");
  const finalOutcome = assertOrderOutcome(params.finalOutcome);
  if (matchedMakerStake > totalMakerStake) {
    throw new RangeError("matchedMakerStake must not exceed totalMakerStake");
  }

  const unmatchedComponent = params.unmatchedWithdrawn ? 0n : totalMakerStake - matchedMakerStake;
  let matchedComponent = 0n;
  if (finalOutcome === 0) {
    matchedComponent = matchedMakerStake;
  } else if (finalOutcome === 1) {
    matchedComponent = matchedMakerStake + filledTakerStake;
  }
  return {
    unmatchedComponent,
    matchedComponent,
    totalPayout: unmatchedComponent + matchedComponent,
  };
}

/**
 * Mirrors OpenBetOrder._claim for a filler. VOID refunds the taker fill;
 * TAKERS_WIN pays the taker fill plus the additive matched maker slice;
 * MAKER_WINS pays nothing to fillers.
 */
export function computeOrderFillerPayout(params: {
  userFill: bigint;
  userMatchedMaker: bigint;
  finalOutcome: number | bigint;
}): bigint {
  if (!params || typeof params !== "object") {
    throw new TypeError("computeOrderFillerPayout requires a params object");
  }
  const userFill = assertNonNegativeOrderValue(params.userFill, "userFill");
  const userMatchedMaker = assertNonNegativeOrderValue(params.userMatchedMaker, "userMatchedMaker");
  const finalOutcome = assertOrderOutcome(params.finalOutcome);
  if (finalOutcome === 0) return userFill;
  if (finalOutcome === 2) return userFill + userMatchedMaker;
  return 0n;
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

export interface PariMutuelSlippageParams {
  additionalStake: bigint;
  existingUserOutcomeStake: bigint;
  existingUserTotalStake: bigint;
  existingOutcomePool: bigint;
  existingTotalPool: bigint;
}

export interface PariMutuelSlippageSimulation {
  preBetMultiplierBps: bigint | null;
  postBetMultiplierBps: bigint | null;
  dilutionImpactBps: bigint | null;
  projectedPayout: bigint;
  projectedNetProfit: bigint;
  shareOfOutcomeBps: bigint;
  hasCounterLiquidity: boolean;
}

/**
 * Simulates pari-mutuel slippage and dilution using scalar pool balances, so
 * outcome-index bookkeeping cannot introduce an off-by-one bug. All arithmetic
 * uses bigint floor division and safely handles empty pools / zero stakes.
 */
export function simulatePariMutuelSlippage(
  params: PariMutuelSlippageParams,
): PariMutuelSlippageSimulation {
  if (!params || typeof params !== "object") {
    throw new TypeError("simulatePariMutuelSlippage requires a params object");
  }
  const {
    additionalStake,
    existingUserOutcomeStake,
    existingUserTotalStake,
    existingOutcomePool,
    existingTotalPool,
  } = params;
  for (const [label, value] of [
    ["additionalStake", additionalStake],
    ["existingUserOutcomeStake", existingUserOutcomeStake],
    ["existingUserTotalStake", existingUserTotalStake],
    ["existingOutcomePool", existingOutcomePool],
    ["existingTotalPool", existingTotalPool],
  ] as const) {
    if (typeof value !== "bigint" || value < 0n) {
      throw new RangeError(`${label} must be a non-negative bigint`);
    }
  }

  const newOutcomePool = existingOutcomePool + additionalStake;
  const newTotalPool = existingTotalPool + additionalStake;
  const preBetMultiplierBps =
    existingOutcomePool > 0n
      ? (existingTotalPool * 10_000n) / existingOutcomePool
      : null;
  const postBetMultiplierBps =
    newOutcomePool > 0n ? (newTotalPool * 10_000n) / newOutcomePool : null;
  const dilutionImpactBps =
    preBetMultiplierBps !== null &&
    preBetMultiplierBps > 0n &&
    postBetMultiplierBps !== null &&
    additionalStake > 0n
      ? ((preBetMultiplierBps - postBetMultiplierBps) * 10_000n) /
        preBetMultiplierBps
      : null;

  const projected = computePoolProjectedPayout(
    additionalStake,
    existingUserOutcomeStake,
    existingOutcomePool,
    existingTotalPool,
  );
  const projectedNetProfit =
    projected.payout - (existingUserTotalStake + additionalStake);

  return {
    preBetMultiplierBps,
    postBetMultiplierBps,
    dilutionImpactBps,
    projectedPayout: projected.payout,
    projectedNetProfit,
    shareOfOutcomeBps: projected.shareBps,
    hasCounterLiquidity: existingTotalPool > existingOutcomePool,
  };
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
    // Unexpected errors (RPC outages, aborts) must propagate and must never be
    // cached as if the round were simply missing.
    const raw = await readRound(roundId);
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

/**
 * Scans upward from `startAgg` for the first non-null round in a bounded
 * window of at most `maxHoles` skipped round ids. Bounding the scan prevents a
 * malicious feed with huge gaps from forcing unbounded serial RPC calls.
 */
async function probeNextNonNullRound(
  readRound: CachedRoundReader,
  phaseId: bigint,
  startAgg: bigint,
  maxAgg: bigint,
  maxHoles: number = MAX_CONSECUTIVE_HOLE_SKIPS,
  signal?: AbortSignal,
): Promise<{ agg: bigint; data: ChainlinkRoundData } | null> {
  if (startAgg < 1n) startAgg = 1n;
  if (startAgg > maxAgg) return null;
  const limit = startAgg + BigInt(Math.max(0, maxHoles));
  const upper = limit < maxAgg ? limit : maxAgg;
  for (let agg = startAgg; agg <= upper; agg += 1n) {
    throwIfAborted(signal);
    const data = await readRound(buildPhaseRoundId(phaseId, agg));
    if (data) return { agg, data };
  }
  return null;
}

async function firstNonNullInPhase(
  readRound: CachedRoundReader,
  phaseId: bigint,
  signal?: AbortSignal,
): Promise<ChainlinkRoundData | null> {
  const hit = await probeNextNonNullRound(
    readRound,
    phaseId,
    1n,
    MAX_UINT64,
    MAX_CONSECUTIVE_HOLE_SKIPS,
    signal,
  );
  return hit ? hit.data : null;
}

/** Finds the last existing aggregator round in a phase via exponential + binary search. */
async function findLastRoundInPhase(
  readRound: CachedRoundReader,
  phaseId: bigint,
  signal?: AbortSignal,
): Promise<ChainlinkRoundData | null> {
  throwIfAborted(signal);
  const firstHit = await probeNextNonNullRound(
    readRound,
    phaseId,
    1n,
    MAX_UINT64,
    MAX_CONSECUTIVE_HOLE_SKIPS,
    signal,
  );
  throwIfAborted(signal);
  if (!firstHit) return null;

  let lo = firstHit.agg;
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
      const afterHole = await probeNextNonNullRound(
        readRound,
        phaseId,
        probe + 1n,
        MAX_UINT64,
        MAX_CONSECUTIVE_HOLE_SKIPS,
        signal,
      );
      if (afterHole) {
        lo = afterHole.agg;
        step <<= 1n;
      } else {
        hi = probe;
        break;
      }
    }
  }

  while (hi - lo > 1n) {
    throwIfAborted(signal);
    const mid = (lo + hi) >> 1n;
    const data = await readRound(buildPhaseRoundId(phaseId, mid));
    if (data) {
      lo = mid;
    } else {
      const afterHole = await probeNextNonNullRound(
        readRound,
        phaseId,
        mid + 1n,
        hi - 1n,
        MAX_CONSECUTIVE_HOLE_SKIPS,
        signal,
      );
      if (afterHole) {
        lo = afterHole.agg;
      } else {
        hi = mid;
      }
    }
  }

  const last = await readRound(buildPhaseRoundId(phaseId, lo));
  throwIfAborted(signal);
  return last;
}

async function detectPhaseStart(
  readRound: CachedRoundReader,
  latestPhase: bigint,
  signal?: AbortSignal,
): Promise<bigint> {
  throwIfAborted(signal);
  if (latestPhase === 0n) return 0n;
  const phaseZeroFirst = await readRound(1n);
  throwIfAborted(signal);
  return phaseZeroFirst ? 0n : 1n;
}

/**
 * Locates the latest existing round whose `updatedAt` is at or before
 * `timestamp`, using O(log N) phase + intra-phase binary searches.
 */
async function findLatestRoundAtOrBefore(
  readRound: CachedRoundReader,
  latest: ChainlinkRoundData,
  timestamp: bigint,
  signal?: AbortSignal,
): Promise<ChainlinkRoundData | null> {
  throwIfAborted(signal);
  if (latest.updatedAt <= timestamp) return latest;

  const latestPhase = latest.roundId >> 64n;
  const latestAgg = latest.roundId & MAX_UINT64;
  const phaseStart = await detectPhaseStart(readRound, latestPhase, signal);
  throwIfAborted(signal);
  const firstRound = await firstNonNullInPhase(readRound, phaseStart, signal);
  throwIfAborted(signal);
  if (!firstRound || firstRound.updatedAt > timestamp) return null;

  let loPhase = phaseStart;
  let hiPhase = latestPhase;
  while (loPhase < hiPhase) {
    throwIfAborted(signal);
    const mid = (loPhase + hiPhase + 1n) >> 1n;
    const first = await firstNonNullInPhase(readRound, mid, signal);
    if (first) {
      if (first.updatedAt <= timestamp) loPhase = mid;
      else hiPhase = mid - 1n;
      continue;
    }
    // The intermediate phase has no non-null round within the bounded hole
    // window. Probe upward toward hiPhase so a sparse/empty phase never
    // discards a later phase that still holds the anchor.
    let foundUpward = false;
    for (let probePhase = mid + 1n; probePhase <= hiPhase; probePhase += 1n) {
      throwIfAborted(signal);
      const upwardFirst = await firstNonNullInPhase(readRound, probePhase, signal);
      if (!upwardFirst) continue;
      foundUpward = true;
      if (upwardFirst.updatedAt <= timestamp) {
        loPhase = probePhase;
      } else {
        hiPhase = mid - 1n;
      }
      break;
    }
    if (!foundUpward) hiPhase = mid - 1n;
  }
  throwIfAborted(signal);
  const phase = loPhase;

  let lastAgg: bigint;
  if (phase === latestPhase) {
    lastAgg = latestAgg;
  } else {
    const lastRound = await findLastRoundInPhase(readRound, phase, signal);
    throwIfAborted(signal);
    if (!lastRound) return null;
    lastAgg = lastRound.roundId & MAX_UINT64;
  }

  let foundAgg = 0n;
  let low = 1n;
  let high = lastAgg;
  let upwardProbeExhausted = false;
  while (low <= high) {
    throwIfAborted(signal);
    const mid = (low + high) >> 1n;
    const data = await readRound(buildPhaseRoundId(phase, mid));
    if (!data) {
      // A missing/zero round id is a hole, not proof that every higher round is
      // also past the timestamp. Probe upward within the current search window,
      // bounded by MAX_CONSECUTIVE_HOLE_SKIPS so a malicious sparse feed cannot
      // trigger unbounded serial RPC calls.
      if (!upwardProbeExhausted) {
        const hit = await probeNextNonNullRound(
          readRound,
          phase,
          mid + 1n,
          high,
          MAX_CONSECUTIVE_HOLE_SKIPS,
          signal,
        );
        if (!hit) {
          if (high > mid + 1n + BigInt(MAX_CONSECUTIVE_HOLE_SKIPS)) {
            upwardProbeExhausted = true;
          }
          high = mid - 1n;
        } else if (hit.data.updatedAt <= timestamp) {
          foundAgg = hit.agg;
          low = hit.agg + 1n;
        } else {
          high = mid - 1n;
        }
      } else {
        high = mid - 1n;
      }
    } else if (data.updatedAt <= timestamp) {
      foundAgg = mid;
      low = mid + 1n;
    } else {
      high = mid - 1n;
    }
  }
  throwIfAborted(signal);
  if (foundAgg === 0n) return null;

  const found = await readRound(buildPhaseRoundId(phase, foundAgg));
  throwIfAborted(signal);
  if (!found || found.updatedAt > timestamp) return null;
  return found;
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
  signal?: AbortSignal,
): Promise<ExpiryAnchorResult | null> {
  throwIfAborted(signal);
  if (expiry < 0n || maxStaleness < 0n || chainNow < 0n) {
    throw new RangeError("expiry, maxStaleness, and chainNow must be non-negative");
  }
  if (chainNow < expiry) return null;

  const reader = createCachedReader(readRound);
  const latest = await resolveLatestRound(latestRound, reader);
  throwIfAborted(signal);
  if (!latest) return null;

  // Latest round is at or before expiry: contract Case A (nextRoundId = 0).
  if (latest.updatedAt <= expiry) {
    if (latest.answer <= 0n) return null;
    if (expiry - latest.updatedAt > maxStaleness) return null;
    if (chainNow <= expiry) return null;
    throwIfAborted(signal);
    return {
      roundId: latest.roundId,
      nextRoundId: 0n,
      anchor: latest,
      next: null,
      isLatest: true,
    };
  }

  // Latest round is beyond expiry: locate the latest phase/round whose updatedAt <= expiry.
  const anchor = await findLatestRoundAtOrBefore(reader, latest, expiry, signal);
  if (!anchor || anchor.answer <= 0n) return null;
  if (expiry - anchor.updatedAt > maxStaleness) return null;

  const anchorId = anchor.roundId;
  const phase = anchorId >> 64n;
  const foundAgg = anchorId & MAX_UINT64;

  let next: ChainlinkRoundData | null = null;
  let samePhaseNext: ChainlinkRoundData | null = null;
  throwIfAborted(signal);
  if (foundAgg < MAX_UINT64) {
    samePhaseNext = await reader(anchorId + 1n);
    throwIfAborted(signal);
    if (samePhaseNext && samePhaseNext.updatedAt > expiry) {
      next = samePhaseNext;
    }
  }

  if (!next && phase < MAX_UINT16) {
    throwIfAborted(signal);
    const nextPhaseFirst = await readPhaseFirstRound(reader, phase + 1n);
    throwIfAborted(signal);
    // Contract cross-phase migration requires roundId + 1 to be missing (or updatedAt == 0).
    if (!samePhaseNext && nextPhaseFirst && nextPhaseFirst.updatedAt > expiry) {
      next = nextPhaseFirst;
    }
  }

  if (!next) return null;
  throwIfAborted(signal);
  return {
    roundId: anchorId,
    nextRoundId: next.roundId,
    anchor,
    next,
    isLatest: false,
  };
}

export type TouchScanOutcome =
  | { status: "found"; round: ChainlinkRoundData; inspected: number }
  | { status: "not-found"; inspected: number }
  | { status: "truncated"; inspected: number; stoppedAtRoundId: bigint };

/**
 * Scans backwards from the latest Chainlink round to find a round whose
 * updatedAt lies in [observationStart, expiry] and satisfies the touch
 * condition (mode 2 = TOUCH_GTE: answer >= targetPrice; mode 3 = TOUCH_LTE:
 * answer <= targetPrice), reporting whether the bounded scan was truncated.
 */
export async function scanTouchRoundDetailed(
  readRound: ReadChainlinkRound,
  latestRound: bigint | ChainlinkRoundData | ChainlinkRoundTuple,
  observationStart: bigint,
  expiry: bigint,
  targetPrice: bigint,
  mode: 2 | 3,
  maxScan: number = DEFAULT_MAX_TOUCH_SCAN,
  signal?: AbortSignal,
): Promise<TouchScanOutcome> {
  if (mode !== 2 && mode !== 3) {
    throw new RangeError("mode must be 2 (TOUCH_GTE) or 3 (TOUCH_LTE)");
  }
  if (observationStart < 0n || expiry < 0n || targetPrice < 0n) {
    throw new RangeError("observationStart, expiry, and targetPrice must be non-negative");
  }
  if (observationStart > expiry) return { status: "not-found", inspected: 0 };
  if (!Number.isInteger(maxScan) || maxScan < 0) {
    throw new RangeError("maxScan must be a non-negative integer");
  }
  throwIfAborted(signal);

  const reader = createCachedReader(readRound);
  const latest = await resolveLatestRound(latestRound, reader);
  throwIfAborted(signal);
  if (!latest) return { status: "not-found", inspected: 0 };
  if (latest.updatedAt < observationStart) return { status: "not-found", inspected: 0 };

  // Fast-forward past post-expiry rounds via binary search instead of spending
  // the bounded scan budget one-by-one on rounds after expiry.
  const startRound =
    latest.updatedAt <= expiry
      ? latest
      : await findLatestRoundAtOrBefore(reader, latest, expiry, signal);
  throwIfAborted(signal);
  if (!startRound || startRound.updatedAt < observationStart) {
    return { status: "not-found", inspected: 0 };
  }

  let current: ChainlinkRoundData | null = startRound;
  let inspected = 0;
  if (maxScan === 0) {
    return { status: "truncated", inspected: 0, stoppedAtRoundId: current.roundId };
  }

  while (current !== null) {
    throwIfAborted(signal);
    if (current.updatedAt < observationStart) {
      return { status: "not-found", inspected };
    }
    if (inspected >= maxScan) {
      return { status: "truncated", inspected, stoppedAtRoundId: current.roundId };
    }
    inspected += 1;

    if (current.updatedAt <= expiry && current.answer > 0n) {
      const touched =
        mode === 2 ? current.answer >= targetPrice : current.answer <= targetPrice;
      if (touched) {
        return { status: "found", round: current, inspected };
      }
    }

    const phase = current.roundId >> 64n;
    const agg = current.roundId & MAX_UINT64;
    if (agg > 1n) {
      let nextAgg = agg - 1n;
      let nextRound: ChainlinkRoundData | null = null;
      let holeSkips = 0;
      while (nextAgg > 0n) {
        throwIfAborted(signal);
        nextRound = await reader(buildPhaseRoundId(phase, nextAgg));
        if (nextRound) break;
        nextAgg -= 1n;
        holeSkips += 1;
        if (nextAgg === 0n) break;
        if (holeSkips >= MAX_CONSECUTIVE_HOLE_SKIPS) {
          return {
            status: "truncated",
            inspected,
            stoppedAtRoundId: buildPhaseRoundId(phase, nextAgg),
          };
        }
      }
      if (nextRound) {
        current = nextRound;
      } else if (phase > 0n) {
        current = await findLastRoundInPhase(reader, phase - 1n, signal);
      } else {
        current = null;
      }
    } else if (phase > 0n) {
      current = await findLastRoundInPhase(reader, phase - 1n, signal);
    } else {
      current = null;
    }
  }

  throwIfAborted(signal);
  return { status: "not-found", inspected };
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

  const outcome = await scanTouchRoundDetailed(
    readRound,
    latestRound,
    observationStart,
    expiry,
    targetPrice,
    mode,
    maxScan,
    signal,
  );
  return outcome.status === "found" ? outcome.round : null;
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
