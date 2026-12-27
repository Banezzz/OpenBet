/**
 * Privacy-first local UX funnel & usability diagnostics store.
 *
 * All data lives strictly in memory and `localStorage` (`openbet.uxMetrics.v1`).
 * No network calls are ever made, and no wallet addresses, transaction hashes,
 * URLs, or arbitrary user inputs are stored.
 */

export const UX_METRICS_STORAGE_KEY = "openbet.uxMetrics.v1";
export const UX_METRICS_SCHEMA_VERSION = 1 as const;
export const UX_METRICS_REPORT_SCHEMA = "openbet.uxMetrics.report.v1" as const;

export const UX_METRICS_MAX_DURATION_SAMPLES = 50;
export const UX_METRICS_MAX_CLAIM_LATENCY_SAMPLES = 50;
export const UX_METRICS_MAX_ERROR_CODES = 32;
export const UX_METRICS_MAX_TEMPLATES = 16;

const MAX_CREATION_DURATION_SEC = 86_400;
const MAX_CLAIM_LATENCY_SEC = 31_536_000;
const METRIC_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const BASE58_PUBKEY_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,64}$/;
const HEX_BLOB_PATTERN = /0x[0-9a-fA-F]{8,}/;

export type UxMarketKind = "core" | "pool" | "order";
export type UxMarketAction = "accept" | "bet" | "fill" | "resolve" | "claim";
export type UxTxFailureKind = "reverted" | "unconfirmed";

export interface UxCreationMetrics {
  readonly starts: number;
  readonly completions: number;
  readonly startsByKind: Readonly<Record<UxMarketKind, number>>;
  readonly completionsByKind: Readonly<Record<UxMarketKind, number>>;
  readonly durationsSec: readonly number[];
  readonly templatePicks: Readonly<Record<string, number>>;
}

export interface UxFunnelMetrics {
  readonly landingsTotal: number;
  readonly deepLinkLandings: number;
  readonly landingsByKind: Readonly<Record<UxMarketKind, number>>;
  readonly actionsTotal: number;
  readonly deepLinkActions: number;
  readonly actionsByType: Readonly<Record<UxMarketAction, number>>;
}

export interface UxErrorMetrics {
  readonly simulationBlocks: number;
  readonly decodedErrors: number;
  readonly simulationByCode: Readonly<Record<string, number>>;
  readonly decodedByCode: Readonly<Record<string, number>>;
}

export interface UxClaimLatencyMetrics {
  readonly count: number;
  readonly samplesSec: readonly number[];
}

export interface UxTransactionMetrics {
  readonly confirmed: number;
  readonly failed: number;
  readonly reverted: number;
  readonly unconfirmed: number;
}

export interface UxMetricsSnapshot {
  readonly version: typeof UX_METRICS_SCHEMA_VERSION;
  readonly updatedAt: number | null;
  readonly creation: UxCreationMetrics;
  readonly funnel: UxFunnelMetrics;
  readonly errors: UxErrorMetrics;
  readonly claimLatency: UxClaimLatencyMetrics;
  readonly transactions: UxTransactionMetrics;
}

export interface UxErrorCodeSummary {
  readonly code: string;
  readonly count: number;
  readonly simulationBlocks: number;
  readonly decodedErrors: number;
}

export interface UxTemplateUsageSummary {
  readonly id: string;
  readonly count: number;
}

export interface UxMetricsSummary {
  readonly creationStarts: number;
  readonly creationCompletions: number;
  readonly creationCompletionRatePct: number | null;
  readonly medianCreationDurationSec: number | null;
  readonly topTemplates: readonly UxTemplateUsageSummary[];
  readonly landingsTotal: number;
  readonly deepLinkLandings: number;
  readonly actionsTotal: number;
  readonly deepLinkActions: number;
  readonly deepLinkConversionRatePct: number | null;
  readonly overallConversionRatePct: number | null;
  readonly simulationBlocks: number;
  readonly decodedErrors: number;
  readonly totalErrors: number;
  readonly topErrors: readonly UxErrorCodeSummary[];
  readonly claimLatencySamples: number;
  readonly medianClaimLatencySec: number | null;
  readonly txConfirmed: number;
  readonly txFailed: number;
  readonly txReverted: number;
  readonly txUnconfirmed: number;
}

export interface UxMetricsExportReport {
  readonly schema: typeof UX_METRICS_REPORT_SCHEMA;
  readonly privacy: "local-only-no-pii";
  readonly exportedAt: string;
  readonly summary: UxMetricsSummary;
  readonly raw: UxMetricsSnapshot;
}

const VALID_KINDS: ReadonlySet<string> = new Set<UxMarketKind>(["core", "pool", "order"]);
const VALID_ACTIONS: ReadonlySet<string> = new Set<UxMarketAction>([
  "accept",
  "bet",
  "fill",
  "resolve",
  "claim",
]);

function createEmptySnapshot(): UxMetricsSnapshot {
  return Object.freeze({
    version: UX_METRICS_SCHEMA_VERSION,
    updatedAt: null,
    creation: Object.freeze({
      starts: 0,
      completions: 0,
      startsByKind: Object.freeze({ core: 0, pool: 0, order: 0 }),
      completionsByKind: Object.freeze({ core: 0, pool: 0, order: 0 }),
      durationsSec: Object.freeze([]),
      templatePicks: Object.freeze({}),
    }),
    funnel: Object.freeze({
      landingsTotal: 0,
      deepLinkLandings: 0,
      landingsByKind: Object.freeze({ core: 0, pool: 0, order: 0 }),
      actionsTotal: 0,
      deepLinkActions: 0,
      actionsByType: Object.freeze({
        accept: 0,
        bet: 0,
        fill: 0,
        resolve: 0,
        claim: 0,
      }),
    }),
    errors: Object.freeze({
      simulationBlocks: 0,
      decodedErrors: 0,
      simulationByCode: Object.freeze({}),
      decodedByCode: Object.freeze({}),
    }),
    claimLatency: Object.freeze({
      count: 0,
      samplesSec: Object.freeze([]),
    }),
    transactions: Object.freeze({
      confirmed: 0,
      failed: 0,
      reverted: 0,
      unconfirmed: 0,
    }),
  });
}

const SERVER_EMPTY_SNAPSHOT: UxMetricsSnapshot = createEmptySnapshot();

type Listener = () => void;

let currentSnapshot: UxMetricsSnapshot = SERVER_EMPTY_SNAPSHOT;
let hydrated = false;
const listeners = new Set<Listener>();

// Ephemeral in-memory session state (never persisted to localStorage).
const activeCreationStartsMs = new Map<UxMarketKind, number>();
let lastLandingWasDeepLink = false;

/**
 * Accepts only short symbolic identifiers (error names, template ids). Rejects
 * addresses, hex blobs, Base58 public keys, URLs, and arbitrary free text.
 */
export function sanitizeMetricKey(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!METRIC_KEY_PATTERN.test(trimmed)) return null;
  if (HEX_BLOB_PATTERN.test(trimmed)) return null;
  if (BASE58_PUBKEY_PATTERN.test(trimmed) && /\d/.test(trimmed)) return null;
  return trimmed;
}

function getLocalStorageSafe(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    const candidate = window.localStorage;
    if (!candidate || typeof candidate.getItem !== "function") return null;
    return candidate;
  } catch {
    return null;
  }
}

function toNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function toBoundedNumberArray(value: unknown, maxLen: number, maxVal: number): readonly number[] {
  if (!Array.isArray(value)) return Object.freeze([]);
  const cleaned: number[] = [];
  for (const item of value) {
    if (typeof item === "number" && Number.isFinite(item) && item >= 0 && item <= maxVal) {
      cleaned.push(Math.round(item * 10) / 10);
    }
  }
  const sliced = cleaned.length > maxLen ? cleaned.slice(cleaned.length - maxLen) : cleaned;
  return Object.freeze(sliced);
}

function toBoundedCountRecord(value: unknown, maxKeys: number): Readonly<Record<string, number>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return Object.freeze({});
  }
  const entries: Array<[string, number]> = [];
  for (const [rawKey, rawCount] of Object.entries(value as Record<string, unknown>)) {
    const key = sanitizeMetricKey(rawKey);
    const count = toNonNegativeInt(rawCount);
    if (key && count > 0) entries.push([key, count]);
  }
  entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const result: Record<string, number> = {};
  for (const [key, count] of entries.slice(0, maxKeys)) {
    result[key] = count;
  }
  return Object.freeze(result);
}

function toKindCounts(value: unknown): Readonly<Record<UxMarketKind, number>> {
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return Object.freeze({
    core: toNonNegativeInt(record.core),
    pool: toNonNegativeInt(record.pool),
    order: toNonNegativeInt(record.order),
  });
}

function toActionCounts(value: unknown): Readonly<Record<UxMarketAction, number>> {
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return Object.freeze({
    accept: toNonNegativeInt(record.accept),
    bet: toNonNegativeInt(record.bet),
    fill: toNonNegativeInt(record.fill),
    resolve: toNonNegativeInt(record.resolve),
    claim: toNonNegativeInt(record.claim),
  });
}

function parseStoredSnapshot(raw: string): UxMetricsSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const root = parsed as Record<string, unknown>;
    if (root.version !== UX_METRICS_SCHEMA_VERSION) return null;

    const creation =
      root.creation && typeof root.creation === "object"
        ? (root.creation as Record<string, unknown>)
        : {};
    const funnel =
      root.funnel && typeof root.funnel === "object"
        ? (root.funnel as Record<string, unknown>)
        : {};
    const errors =
      root.errors && typeof root.errors === "object"
        ? (root.errors as Record<string, unknown>)
        : {};
    const claimLatency =
      root.claimLatency && typeof root.claimLatency === "object"
        ? (root.claimLatency as Record<string, unknown>)
        : {};
    const transactions =
      root.transactions && typeof root.transactions === "object"
        ? (root.transactions as Record<string, unknown>)
        : {};

    const updatedAt =
      typeof root.updatedAt === "number" && Number.isFinite(root.updatedAt) && root.updatedAt > 0
        ? Math.floor(root.updatedAt)
        : null;

    return Object.freeze({
      version: UX_METRICS_SCHEMA_VERSION,
      updatedAt,
      creation: Object.freeze({
        starts: toNonNegativeInt(creation.starts),
        completions: toNonNegativeInt(creation.completions),
        startsByKind: toKindCounts(creation.startsByKind),
        completionsByKind: toKindCounts(creation.completionsByKind),
        durationsSec: toBoundedNumberArray(
          creation.durationsSec,
          UX_METRICS_MAX_DURATION_SAMPLES,
          MAX_CREATION_DURATION_SEC,
        ),
        templatePicks: toBoundedCountRecord(creation.templatePicks, UX_METRICS_MAX_TEMPLATES),
      }),
      funnel: Object.freeze({
        landingsTotal: toNonNegativeInt(funnel.landingsTotal),
        deepLinkLandings: toNonNegativeInt(funnel.deepLinkLandings),
        landingsByKind: toKindCounts(funnel.landingsByKind),
        actionsTotal: toNonNegativeInt(funnel.actionsTotal),
        deepLinkActions: toNonNegativeInt(funnel.deepLinkActions),
        actionsByType: toActionCounts(funnel.actionsByType),
      }),
      errors: Object.freeze({
        simulationBlocks: toNonNegativeInt(errors.simulationBlocks),
        decodedErrors: toNonNegativeInt(errors.decodedErrors),
        simulationByCode: toBoundedCountRecord(errors.simulationByCode, UX_METRICS_MAX_ERROR_CODES),
        decodedByCode: toBoundedCountRecord(errors.decodedByCode, UX_METRICS_MAX_ERROR_CODES),
      }),
      claimLatency: Object.freeze({
        count: toNonNegativeInt(claimLatency.count),
        samplesSec: toBoundedNumberArray(
          claimLatency.samplesSec,
          UX_METRICS_MAX_CLAIM_LATENCY_SAMPLES,
          MAX_CLAIM_LATENCY_SEC,
        ),
      }),
      transactions: Object.freeze({
        confirmed: toNonNegativeInt(transactions.confirmed),
        failed: toNonNegativeInt(transactions.failed),
        reverted: toNonNegativeInt(transactions.reverted),
        unconfirmed: toNonNegativeInt(transactions.unconfirmed),
      }),
    });
  } catch {
    return null;
  }
}

function ensureHydrated(): void {
  if (hydrated) return;
  hydrated = true;
  const storage = getLocalStorageSafe();
  if (!storage) return;
  try {
    const raw = storage.getItem(UX_METRICS_STORAGE_KEY);
    if (!raw) return;
    const parsed = parseStoredSnapshot(raw);
    if (parsed) currentSnapshot = parsed;
  } catch {
    // Ignore storage read errors (e.g. private browsing restrictions).
  }
}

function persistSnapshot(next: UxMetricsSnapshot): void {
  const storage = getLocalStorageSafe();
  if (!storage) return;
  try {
    storage.setItem(UX_METRICS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore quota or private browsing write failures.
  }
}

function commit(next: UxMetricsSnapshot): void {
  currentSnapshot = next;
  persistSnapshot(next);
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Never let a subscriber break metrics updates.
    }
  }
}

function appendBoundedSample(
  existing: readonly number[],
  value: number,
  maxLen: number,
): readonly number[] {
  const rounded = Math.round(value * 10) / 10;
  const next =
    existing.length >= maxLen
      ? [...existing.slice(existing.length - maxLen + 1), rounded]
      : [...existing, rounded];
  return Object.freeze(next);
}

function incrementBoundedCount(
  existing: Readonly<Record<string, number>>,
  key: string,
  maxKeys: number,
): Readonly<Record<string, number>> {
  if (Object.prototype.hasOwnProperty.call(existing, key)) {
    return Object.freeze({ ...existing, [key]: existing[key] + 1 });
  }
  const entries = Object.entries(existing);
  if (entries.length < maxKeys) {
    return Object.freeze({ ...existing, [key]: 1 });
  }
  // Evict the lowest-frequency bucket so total cardinality stays strictly bounded.
  entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const kept = entries.slice(0, Math.max(0, maxKeys - 1));
  const next: Record<string, number> = {};
  for (const [k, v] of kept) next[k] = v;
  next[key] = 1;
  return Object.freeze(next);
}

/** `useSyncExternalStore` subscribe callback. */
export function subscribeUxMetrics(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** `useSyncExternalStore` client snapshot (referentially stable until mutated). */
export function getUxMetricsSnapshot(): UxMetricsSnapshot {
  ensureHydrated();
  return currentSnapshot;
}

/** `useSyncExternalStore` server snapshot: always empty during SSR. */
export function getServerUxMetricsSnapshot(): UxMetricsSnapshot {
  return SERVER_EMPTY_SNAPSHOT;
}

/** Re-reads persisted state from `localStorage` (useful after external storage updates or in tests). */
export function reloadUxMetricsFromStorage(): UxMetricsSnapshot {
  hydrated = false;
  currentSnapshot = SERVER_EMPTY_SNAPSHOT;
  activeCreationStartsMs.clear();
  lastLandingWasDeepLink = false;
  ensureHydrated();
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
  return currentSnapshot;
}

/** Clears all local UX metrics from memory and `localStorage`. */
export function resetUxMetrics(): void {
  try {
    hydrated = true;
    activeCreationStartsMs.clear();
    lastLandingWasDeepLink = false;
    currentSnapshot = SERVER_EMPTY_SNAPSHOT;
    const storage = getLocalStorageSafe();
    if (storage) {
      try {
        storage.removeItem(UX_METRICS_STORAGE_KEY);
      } catch {
        // Ignore storage errors.
      }
    }
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors.
      }
    }
  } catch {
    // Never throw.
  }
}

/** Records that a user opened or started creating a market of `kind`. */
export function recordCreationStart(kind: UxMarketKind, nowMs: number = Date.now()): void {
  try {
    if (!VALID_KINDS.has(kind)) return;
    ensureHydrated();
    const ts = Number.isFinite(nowMs) ? nowMs : Date.now();
    activeCreationStartsMs.set(kind, ts);
    const prev = currentSnapshot;
    commit(
      Object.freeze({
        ...prev,
        updatedAt: Math.floor(ts),
        creation: Object.freeze({
          ...prev.creation,
          starts: prev.creation.starts + 1,
          startsByKind: Object.freeze({
            ...prev.creation.startsByKind,
            [kind]: prev.creation.startsByKind[kind] + 1,
          }),
        }),
      }),
    );
  } catch {
    // Never throw into UI or tx flows.
  }
}

/** Records a creation template selection by its symbolic template identifier. */
export function recordCreationTemplatePick(templateId: string): void {
  try {
    const key = sanitizeMetricKey(templateId);
    if (!key) return;
    ensureHydrated();
    const prev = currentSnapshot;
    commit(
      Object.freeze({
        ...prev,
        updatedAt: Date.now(),
        creation: Object.freeze({
          ...prev.creation,
          templatePicks: incrementBoundedCount(
            prev.creation.templatePicks,
            key,
            UX_METRICS_MAX_TEMPLATES,
          ),
        }),
      }),
    );
  } catch {
    // Never throw.
  }
}

/** Records successful market creation completion and elapsed duration since start. */
export function recordCreationComplete(kind: UxMarketKind, nowMs: number = Date.now()): void {
  try {
    if (!VALID_KINDS.has(kind)) return;
    ensureHydrated();
    const ts = Number.isFinite(nowMs) ? nowMs : Date.now();
    const startMs = activeCreationStartsMs.get(kind);
    activeCreationStartsMs.delete(kind);

    let durationsSec = currentSnapshot.creation.durationsSec;
    if (startMs !== undefined && ts >= startMs) {
      const elapsedSec = (ts - startMs) / 1000;
      if (Number.isFinite(elapsedSec) && elapsedSec >= 0 && elapsedSec <= MAX_CREATION_DURATION_SEC) {
        durationsSec = appendBoundedSample(durationsSec, elapsedSec, UX_METRICS_MAX_DURATION_SAMPLES);
      }
    }

    const prev = currentSnapshot;
    commit(
      Object.freeze({
        ...prev,
        updatedAt: Math.floor(ts),
        creation: Object.freeze({
          ...prev.creation,
          completions: prev.creation.completions + 1,
          completionsByKind: Object.freeze({
            ...prev.creation.completionsByKind,
            [kind]: prev.creation.completionsByKind[kind] + 1,
          }),
          durationsSec,
        }),
      }),
    );
  } catch {
    // Never throw.
  }
}

/** Records landing on a market detail view, flagging whether it arrived via a deep link. */
export function recordMarketLanding(kind: UxMarketKind, viaDeepLink: boolean): void {
  try {
    if (!VALID_KINDS.has(kind)) return;
    ensureHydrated();
    const isDeepLink = Boolean(viaDeepLink);
    lastLandingWasDeepLink = isDeepLink;
    const prev = currentSnapshot;
    commit(
      Object.freeze({
        ...prev,
        updatedAt: Date.now(),
        funnel: Object.freeze({
          ...prev.funnel,
          landingsTotal: prev.funnel.landingsTotal + 1,
          deepLinkLandings: prev.funnel.deepLinkLandings + (isDeepLink ? 1 : 0),
          landingsByKind: Object.freeze({
            ...prev.funnel.landingsByKind,
            [kind]: prev.funnel.landingsByKind[kind] + 1,
          }),
        }),
      }),
    );
  } catch {
    // Never throw.
  }
}

/**
 * Records a completed market action (`accept`, `bet`, `fill`, `resolve`, `claim`).
 * Attributes to deep-link conversion when `viaDeepLink` is true or the most
 * recent market landing was a deep link.
 */
export function recordMarketAction(action: UxMarketAction, viaDeepLink?: boolean): void {
  try {
    if (!VALID_ACTIONS.has(action)) return;
    ensureHydrated();
    const countAsDeepLink = viaDeepLink ?? lastLandingWasDeepLink;
    const prev = currentSnapshot;
    commit(
      Object.freeze({
        ...prev,
        updatedAt: Date.now(),
        funnel: Object.freeze({
          ...prev.funnel,
          actionsTotal: prev.funnel.actionsTotal + 1,
          deepLinkActions: prev.funnel.deepLinkActions + (countAsDeepLink ? 1 : 0),
          actionsByType: Object.freeze({
            ...prev.funnel.actionsByType,
            [action]: prev.funnel.actionsByType[action] + 1,
          }),
        }),
      }),
    );
  } catch {
    // Never throw.
  }
}

/** Records a pre-send simulation block for a known ABI error name. */
export function recordSimulationBlock(errorName: string): void {
  try {
    const key = sanitizeMetricKey(errorName);
    if (!key) return;
    ensureHydrated();
    const prev = currentSnapshot;
    commit(
      Object.freeze({
        ...prev,
        updatedAt: Date.now(),
        errors: Object.freeze({
          ...prev.errors,
          simulationBlocks: prev.errors.simulationBlocks + 1,
          simulationByCode: incrementBoundedCount(
            prev.errors.simulationByCode,
            key,
            UX_METRICS_MAX_ERROR_CODES,
          ),
        }),
      }),
    );
  } catch {
    // Never throw.
  }
}

/** Records a decoded contract error or user rejection code name. */
export function recordDecodedError(errorName: string): void {
  try {
    const key = sanitizeMetricKey(errorName);
    if (!key) return;
    ensureHydrated();
    const prev = currentSnapshot;
    commit(
      Object.freeze({
        ...prev,
        updatedAt: Date.now(),
        errors: Object.freeze({
          ...prev.errors,
          decodedErrors: prev.errors.decodedErrors + 1,
          decodedByCode: incrementBoundedCount(
            prev.errors.decodedByCode,
            key,
            UX_METRICS_MAX_ERROR_CODES,
          ),
        }),
      }),
    );
  } catch {
    // Never throw.
  }
}

/** Records resolution-to-claim latency in seconds (`claimedAtSec - resolvedAtSec`). */
export function recordClaimLatency(
  resolvedAtSec: number | bigint,
  claimedAtSec: number | bigint,
): void {
  try {
    const resolved = typeof resolvedAtSec === "bigint" ? Number(resolvedAtSec) : resolvedAtSec;
    const claimed = typeof claimedAtSec === "bigint" ? Number(claimedAtSec) : claimedAtSec;
    if (!Number.isFinite(resolved) || !Number.isFinite(claimed)) return;
    if (resolved <= 0 || claimed < resolved) return;
    const latencySec = claimed - resolved;
    if (!Number.isFinite(latencySec) || latencySec > MAX_CLAIM_LATENCY_SEC) return;

    ensureHydrated();
    const prev = currentSnapshot;
    commit(
      Object.freeze({
        ...prev,
        updatedAt: Date.now(),
        claimLatency: Object.freeze({
          count: prev.claimLatency.count + 1,
          samplesSec: appendBoundedSample(
            prev.claimLatency.samplesSec,
            latencySec,
            UX_METRICS_MAX_CLAIM_LATENCY_SAMPLES,
          ),
        }),
      }),
    );
  } catch {
    // Never throw.
  }
}

/** Records a settled transaction tally from the global tx tracker. */
export function recordTrackedTxSettlement(
  status: "success" | "failed",
  failure?: UxTxFailureKind,
): void {
  try {
    ensureHydrated();
    const prev = currentSnapshot;
    if (status === "success") {
      commit(
        Object.freeze({
          ...prev,
          updatedAt: Date.now(),
          transactions: Object.freeze({
            ...prev.transactions,
            confirmed: prev.transactions.confirmed + 1,
          }),
        }),
      );
      return;
    }
    const reason: UxTxFailureKind = failure === "unconfirmed" ? "unconfirmed" : "reverted";
    commit(
      Object.freeze({
        ...prev,
        updatedAt: Date.now(),
        transactions: Object.freeze({
          ...prev.transactions,
          failed: prev.transactions.failed + 1,
          reverted: prev.transactions.reverted + (reason === "reverted" ? 1 : 0),
          unconfirmed: prev.transactions.unconfirmed + (reason === "unconfirmed" ? 1 : 0),
        }),
      }),
    );
  } catch {
    // Never throw.
  }
}

/** Pure median helper returning `null` for an empty sample set. */
export function computeMedian(values: readonly number[]): number | null {
  const finite = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw =
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(raw * 10) / 10;
}

function computeRatePct(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  const pct = (numerator / denominator) * 100;
  return Math.min(100, Math.round(pct * 10) / 10);
}

/** Pure KPI aggregation over any `UxMetricsSnapshot`. */
export function summarizeUxMetrics(snapshot: UxMetricsSnapshot): UxMetricsSummary {
  const combinedErrors = new Map<
    string,
    { simulationBlocks: number; decodedErrors: number }
  >();
  for (const [code, count] of Object.entries(snapshot.errors.simulationByCode)) {
    const existing = combinedErrors.get(code) ?? { simulationBlocks: 0, decodedErrors: 0 };
    existing.simulationBlocks += count;
    combinedErrors.set(code, existing);
  }
  for (const [code, count] of Object.entries(snapshot.errors.decodedByCode)) {
    const existing = combinedErrors.get(code) ?? { simulationBlocks: 0, decodedErrors: 0 };
    existing.decodedErrors += count;
    combinedErrors.set(code, existing);
  }

  const topErrors: UxErrorCodeSummary[] = Array.from(combinedErrors, ([code, counts]) => ({
    code,
    count: counts.simulationBlocks + counts.decodedErrors,
    simulationBlocks: counts.simulationBlocks,
    decodedErrors: counts.decodedErrors,
  }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
    .slice(0, 5);

  const topTemplates: UxTemplateUsageSummary[] = Object.entries(snapshot.creation.templatePicks)
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
    .slice(0, 5);

  return {
    creationStarts: snapshot.creation.starts,
    creationCompletions: snapshot.creation.completions,
    creationCompletionRatePct: computeRatePct(
      snapshot.creation.completions,
      snapshot.creation.starts,
    ),
    medianCreationDurationSec: computeMedian(snapshot.creation.durationsSec),
    topTemplates,
    landingsTotal: snapshot.funnel.landingsTotal,
    deepLinkLandings: snapshot.funnel.deepLinkLandings,
    actionsTotal: snapshot.funnel.actionsTotal,
    deepLinkActions: snapshot.funnel.deepLinkActions,
    deepLinkConversionRatePct: computeRatePct(
      snapshot.funnel.deepLinkActions,
      snapshot.funnel.deepLinkLandings,
    ),
    overallConversionRatePct: computeRatePct(
      snapshot.funnel.actionsTotal,
      snapshot.funnel.landingsTotal,
    ),
    simulationBlocks: snapshot.errors.simulationBlocks,
    decodedErrors: snapshot.errors.decodedErrors,
    totalErrors: snapshot.errors.simulationBlocks + snapshot.errors.decodedErrors,
    topErrors,
    claimLatencySamples: snapshot.claimLatency.count,
    medianClaimLatencySec: computeMedian(snapshot.claimLatency.samplesSec),
    txConfirmed: snapshot.transactions.confirmed,
    txFailed: snapshot.transactions.failed,
    txReverted: snapshot.transactions.reverted,
    txUnconfirmed: snapshot.transactions.unconfirmed,
  };
}

/**
 * Serializes a clean, versioned, zero-PII JSON report suitable for moderated
 * usability testing sessions.
 */
export function exportUxMetricsReport(
  snapshot: UxMetricsSnapshot,
  exportedAtIso: string = new Date().toISOString(),
): string {
  const report: UxMetricsExportReport = {
    schema: UX_METRICS_REPORT_SCHEMA,
    privacy: "local-only-no-pii",
    exportedAt: exportedAtIso,
    summary: summarizeUxMetrics(snapshot),
    raw: snapshot,
  };
  return JSON.stringify(report, null, 2);
}
