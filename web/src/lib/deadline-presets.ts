/**
 * Pure deadline scheduling helpers for creation desks.
 *
 * All on-chain contracts enforce strict monotonic ordering:
 * `chainNow < close < expiry < resolveDeadline`.
 * These helpers compute valid timestamps anchored to `chainNow` (falling back
 * to the local wall clock only before the first chain timestamp arrives) and
 * automatically push downstream deadlines forward so quick-picks never produce
 * an invalid timeline.
 */

export const HOUR_SECONDS = 3_600n;
export const DAY_SECONDS = 86_400n;

/** Minimum gap enforced between `close` and `expiry` when auto-adjusting. */
export const MIN_EXPIRY_GAP_SECONDS = HOUR_SECONDS;

/**
 * Default dispute/settlement buffer after `expiry` (`+48h`).
 * Comfortably exceeds OptimisticBond's minimum `3600s challenge + 3600s buffer`
 * and Chainlink/Pyth touch challenge windows.
 */
export const DEFAULT_DISPUTE_BUFFER_SECONDS = 48n * HOUR_SECONDS;

/** Minimum dispute buffer preserved when keeping a user's existing resolve deadline. */
export const MIN_DISPUTE_BUFFER_SECONDS = 24n * HOUR_SECONDS;

export interface DeadlinePresetOption {
  readonly id: string;
  readonly label: string;
  readonly offsetSeconds: bigint;
}

export const CLOSE_DEADLINE_PRESETS: readonly DeadlinePresetOption[] = [
  { id: "1h", label: "+1h", offsetSeconds: 1n * HOUR_SECONDS },
  { id: "6h", label: "+6h", offsetSeconds: 6n * HOUR_SECONDS },
  { id: "24h", label: "+24h", offsetSeconds: 1n * DAY_SECONDS },
  { id: "3d", label: "+3d", offsetSeconds: 3n * DAY_SECONDS },
  { id: "7d", label: "+7d", offsetSeconds: 7n * DAY_SECONDS },
] as const;

export const EXPIRY_DEADLINE_PRESETS: readonly DeadlinePresetOption[] = [
  { id: "2h", label: "+2h", offsetSeconds: 2n * HOUR_SECONDS },
  { id: "24h", label: "+24h", offsetSeconds: 1n * DAY_SECONDS },
  { id: "3d", label: "+3d", offsetSeconds: 3n * DAY_SECONDS },
  { id: "7d", label: "+7d", offsetSeconds: 7n * DAY_SECONDS },
  { id: "30d", label: "+30d", offsetSeconds: 30n * DAY_SECONDS },
] as const;

export const DISPUTE_BUFFER_PRESETS: readonly DeadlinePresetOption[] = [
  { id: "24h", label: "+24h", offsetSeconds: 24n * HOUR_SECONDS },
  { id: "48h", label: "+48h", offsetSeconds: 48n * HOUR_SECONDS },
] as const;

export interface DeadlineSchedule {
  readonly close: bigint;
  readonly expiry: bigint;
  readonly resolve: bigint;
}

/**
 * Resolves the anchor unix timestamp in seconds, preferring on-chain time
 * whenever available.
 */
export function resolveAnchorNow(
  chainNow: bigint | null,
  fallbackNowMs: number = Date.now(),
): bigint {
  if (chainNow !== null && chainNow > 0n) return chainNow;
  const fallbackSec = Math.floor(fallbackNowMs / 1000);
  return BigInt(Math.max(1, Number.isFinite(fallbackSec) ? fallbackSec : 1));
}

function clampPositive(value: bigint, fallback: bigint): bigint {
  return value > 0n ? value : fallback;
}

/**
 * Applies a relative close-window preset (`anchorNow + closeOffset`) and
 * automatically pushes `expiry` and `resolve` forward whenever needed to
 * preserve `anchorNow < close < expiry < resolve`.
 */
export function applyClosePreset(params: {
  anchorNow: bigint;
  closeOffset: bigint;
  currentExpiry: bigint | null;
  currentResolve: bigint | null;
  minExpiryGap?: bigint;
  minDisputeBuffer?: bigint;
  defaultDisputeBuffer?: bigint;
}): DeadlineSchedule {
  const minExpiryGap = clampPositive(
    params.minExpiryGap ?? MIN_EXPIRY_GAP_SECONDS,
    MIN_EXPIRY_GAP_SECONDS,
  );
  const minDisputeBuffer = clampPositive(
    params.minDisputeBuffer ?? MIN_DISPUTE_BUFFER_SECONDS,
    HOUR_SECONDS,
  );
  const defaultDisputeBuffer = clampPositive(
    params.defaultDisputeBuffer ?? DEFAULT_DISPUTE_BUFFER_SECONDS,
    minDisputeBuffer,
  );
  const effectiveBuffer =
    defaultDisputeBuffer >= minDisputeBuffer ? defaultDisputeBuffer : minDisputeBuffer;

  const safeCloseOffset = clampPositive(params.closeOffset, HOUR_SECONDS);
  const close = params.anchorNow + safeCloseOffset;

  const suggestedExpiryGap =
    safeCloseOffset < minExpiryGap
      ? minExpiryGap
      : safeCloseOffset > DAY_SECONDS
        ? DAY_SECONDS
        : safeCloseOffset;
  const minRequiredExpiry = close + minExpiryGap;
  const expiry =
    params.currentExpiry !== null && params.currentExpiry >= minRequiredExpiry
      ? params.currentExpiry
      : close + suggestedExpiryGap;

  const minRequiredResolve = expiry + minDisputeBuffer;
  const resolve =
    params.currentResolve !== null && params.currentResolve >= minRequiredResolve
      ? params.currentResolve
      : expiry + effectiveBuffer;

  return { close, expiry, resolve };
}

/**
 * Applies a relative expiry-window preset (`anchorNow + expiryOffset`), keeps
 * `close` if it is already strictly inside `(anchorNow, expiry)` (otherwise
 * places it midway so `anchorNow < close < expiry`), and pushes `resolve`
 * forward to maintain at least `minDisputeBuffer` after `expiry`.
 */
export function applyExpiryPreset(params: {
  anchorNow: bigint;
  expiryOffset: bigint;
  currentClose: bigint | null;
  currentResolve: bigint | null;
  minExpiryGap?: bigint;
  minDisputeBuffer?: bigint;
  defaultDisputeBuffer?: bigint;
}): DeadlineSchedule {
  const minExpiryGap = clampPositive(
    params.minExpiryGap ?? MIN_EXPIRY_GAP_SECONDS,
    MIN_EXPIRY_GAP_SECONDS,
  );
  const minDisputeBuffer = clampPositive(
    params.minDisputeBuffer ?? MIN_DISPUTE_BUFFER_SECONDS,
    HOUR_SECONDS,
  );
  const defaultDisputeBuffer = clampPositive(
    params.defaultDisputeBuffer ?? DEFAULT_DISPUTE_BUFFER_SECONDS,
    minDisputeBuffer,
  );
  const effectiveBuffer =
    defaultDisputeBuffer >= minDisputeBuffer ? defaultDisputeBuffer : minDisputeBuffer;

  const minTotalExpirySpan = 2n * minExpiryGap;
  const safeExpiryOffset =
    params.expiryOffset >= minTotalExpirySpan
      ? params.expiryOffset
      : params.expiryOffset >= 2n
        ? params.expiryOffset
        : minTotalExpirySpan;
  const expiry = params.anchorNow + safeExpiryOffset;

  let close: bigint;
  if (
    params.currentClose !== null &&
    params.currentClose > params.anchorNow &&
    params.currentClose < expiry
  ) {
    close = params.currentClose;
  } else {
    const halfSpan = safeExpiryOffset / 2n;
    const boundedOffset = halfSpan > DAY_SECONDS ? DAY_SECONDS : halfSpan;
    const closeOffset = boundedOffset > 0n ? boundedOffset : 1n;
    close = params.anchorNow + closeOffset;
    if (close >= expiry) {
      close = expiry - 1n;
    }
  }

  const minRequiredResolve = expiry + minDisputeBuffer;
  const resolve =
    params.currentResolve !== null && params.currentResolve >= minRequiredResolve
      ? params.currentResolve
      : expiry + effectiveBuffer;

  return { close, expiry, resolve };
}

/**
 * Applies an explicit dispute/settlement buffer (`+24h` or `+48h`) after
 * `expiry`, bootstrapping valid `close` and `expiry` if missing or inverted.
 */
export function applyDisputeBufferPreset(params: {
  anchorNow: bigint;
  bufferOffset: bigint;
  currentClose: bigint | null;
  currentExpiry: bigint | null;
}): DeadlineSchedule {
  const safeBuffer = clampPositive(params.bufferOffset, MIN_DISPUTE_BUFFER_SECONDS);
  const hasValidClose =
    params.currentClose !== null && params.currentClose > params.anchorNow;
  const close = hasValidClose
    ? (params.currentClose as bigint)
    : params.anchorNow + DAY_SECONDS;
  const hasValidExpiry =
    params.currentExpiry !== null && params.currentExpiry > close;
  const expiry = hasValidExpiry
    ? (params.currentExpiry as bigint)
    : close + DAY_SECONDS;
  const resolve = expiry + safeBuffer;
  return { close, expiry, resolve };
}

/** Rounds a unix timestamp in seconds up to a whole minute for `datetime-local` inputs. */
export function ceilToMinute(timestampSeconds: bigint): bigint {
  const remainder = timestampSeconds % 60n;
  return remainder === 0n ? timestampSeconds : timestampSeconds + (60n - remainder);
}

/**
 * Formats a positive duration in seconds into a compact human-readable span
 * such as `45m`, `6h`, `1d`, `2d 12h`, or `30d`.
 */
export function formatRelativeSpan(seconds: bigint): string {
  if (seconds <= 0n) return "0m";
  const totalMinutes = seconds < 60n ? 1n : (seconds + 30n) / 60n;
  if (totalMinutes < 60n) {
    return `${totalMinutes.toString()}m`;
  }
  const totalHours = totalMinutes / 60n;
  const remainingMinutes = totalMinutes % 60n;
  if (totalHours < 24n) {
    return remainingMinutes > 0n
      ? `${totalHours.toString()}h ${remainingMinutes.toString()}m`
      : `${totalHours.toString()}h`;
  }
  const days = totalHours / 24n;
  const remainingHours = totalHours % 24n;
  return remainingHours > 0n
    ? `${days.toString()}d ${remainingHours.toString()}h`
    : `${days.toString()}d`;
}

export interface DeadlineTimelineSummary {
  readonly valid: boolean;
  readonly closeInSeconds: bigint | null;
  readonly expiryInSeconds: bigint | null;
  readonly disputeBufferSeconds: bigint | null;
  readonly closeInLabel: string | null;
  readonly expiryInLabel: string | null;
  readonly disputeBufferLabel: string | null;
}

/** Computes relative spacing across the three timeline milestones. */
export function describeDeadlineTimeline(params: {
  anchorNow: bigint;
  close: bigint | null;
  expiry: bigint | null;
  resolve: bigint | null;
}): DeadlineTimelineSummary {
  const closeInSeconds =
    params.close !== null ? params.close - params.anchorNow : null;
  const expiryInSeconds =
    params.expiry !== null ? params.expiry - params.anchorNow : null;
  const disputeBufferSeconds =
    params.expiry !== null && params.resolve !== null
      ? params.resolve - params.expiry
      : null;

  const valid =
    params.close !== null &&
    params.expiry !== null &&
    params.resolve !== null &&
    params.close > params.anchorNow &&
    params.expiry > params.close &&
    params.resolve > params.expiry;

  return {
    valid,
    closeInSeconds,
    expiryInSeconds,
    disputeBufferSeconds,
    closeInLabel:
      closeInSeconds !== null && closeInSeconds > 0n
        ? formatRelativeSpan(closeInSeconds)
        : null,
    expiryInLabel:
      expiryInSeconds !== null && expiryInSeconds > 0n
        ? formatRelativeSpan(expiryInSeconds)
        : null,
    disputeBufferLabel:
      disputeBufferSeconds !== null && disputeBufferSeconds > 0n
        ? formatRelativeSpan(disputeBufferSeconds)
        : null,
  };
}

/** Returns true when `actual` is within `toleranceSeconds` (default 60s) of `expected`. */
export function matchesPresetOffset(
  actual: bigint | null,
  expected: bigint,
  toleranceSeconds = 60n,
): boolean {
  if (actual === null) return false;
  const diff = actual >= expected ? actual - expected : expected - actual;
  return diff <= toleranceSeconds;
}
