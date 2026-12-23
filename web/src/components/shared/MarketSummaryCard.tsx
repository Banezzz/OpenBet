"use client";

import React, { type ReactNode } from "react";
import { ArrowRight, Plus, RefreshCw, Search } from "lucide-react";

import {
  TERMS_CACHE_STORAGE_KEY,
  formatTokenAmount,
  verifyTermsPayload,
  type TermsEnvelopeV1,
} from "../../lib";
import { formatTemplate, type TranslationDictionary } from "../../i18n";
import { useI18n } from "../Providers";
import { formatUtcTimestamp, shortenAddress } from "../guards";
import {
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  StatusPill,
  type StatusPillTone,
} from "../ui";
import { OddsSplitBar, type OddsSplitBarProps } from "./OddsSplitBar";

/* -------------------------------------------------------------------------- */
/* Verified terms for summary cards                                           */
/* -------------------------------------------------------------------------- */

const MAX_TERMS_REQUESTS = 24;
const TERMS_CONCURRENCY = 4;
const TERMS_TIMEOUT_MS = 3_500;
/** Terms are often published right after creation, so a 404 is only a hint. */
const TERMS_MISS_TTL_MS = 10_000;
/** Base64url of the 32 KiB terms cap plus the Companion JSON envelope. */
const MAX_TERMS_RESPONSE_BYTES = 48_000;
const ZERO_HASH_PATTERN = /^0x0{64}$/;

type SummaryTermsCacheEntry =
  | { kind: "terms"; envelope: TermsEnvelopeV1 }
  /**
   * The Companion had no usable terms. An expired miss is retryable but stays in
   * the cache, so it queues behind hashes that were never answered.
   */
  | { kind: "miss"; expiresAt: number; lastTriedAt: number }
  /**
   * The last attempt failed without an answer. Always retryable, but queued like
   * an expired miss so a failing run cannot starve hashes that were never tried.
   */
  | { kind: "transient"; lastTriedAt: number };

const summaryTermsCache = new Map<string, SummaryTermsCacheEntry>();
let missesCompanionUrl: string | null = null;
/** Bumped by every forget, so a 404 already in flight cannot restore a miss. */
let missGeneration = 0;
/** Logical clock for `lastTriedAt`: unlike `Date.now()` it never ties. */
let attemptClock = 0;

/** Canonical cache key, or `null` for malformed and uncommitted (zero) hashes. */
export function normalizeSummaryTermsHash(value: string | null | undefined): `0x${string}` | null {
  if (typeof value !== "string") return null;
  const lowered = value.trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(lowered) || ZERO_HASH_PATTERN.test(lowered)) return null;
  return lowered as `0x${string}`;
}

/** Lets an explicit refresh retry terms that were not published last time. */
export function forgetSummaryTermsMisses(): void {
  missGeneration += 1;
  for (const [hash, entry] of summaryTermsCache) {
    if (entry.kind === "miss") summaryTermsCache.set(hash, { ...entry, expiresAt: 0 });
  }
}

function verifyEnvelope(payload: unknown, termsHash: `0x${string}`): TermsEnvelopeV1 | null {
  if (typeof payload !== "string") return null;
  const result = verifyTermsPayload(payload, termsHash);
  return result.status === "verified" ? result.envelope : null;
}

/**
 * Reads the unified terms cache without touching it. `getCachedTermsEntry`
 * rewrites LRU order on every hit, so scrolling an explorer through it would
 * evict the terms of markets the user actually opened.
 */
function readStoredPayloads(): Record<string, unknown> {
  try {
    if (typeof window === "undefined") return {};
    const raw = window.localStorage.getItem(TERMS_CACHE_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Decoded body, or `null` once it exceeds `MAX_TERMS_RESPONSE_BYTES`. Chunked
 * responses declare no length, so the cap is enforced while streaming.
 */
async function readBoundedText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    return new TextEncoder().encode(text).byteLength > MAX_TERMS_RESPONSE_BYTES ? null : text;
  }
  if (Number(response.headers.get("content-length") ?? 0) > MAX_TERMS_RESPONSE_BYTES) {
    await reader.cancel().catch(() => {});
    return null;
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    totalBytes += read.value.byteLength;
    if (totalBytes > MAX_TERMS_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(read.value);
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(bytes);
}

/**
 * `"miss"` means the Companion definitively has no usable terms: a 404 or an
 * oversized body. Everything else that yields no verified terms (abort, timeout,
 * network, 429, 5xx, bad payload) is `null` and must stay retryable on the next
 * pass.
 */
async function fetchCompanionTerms(
  companionUrl: string,
  termsHash: `0x${string}`,
  signal: AbortSignal,
): Promise<TermsEnvelopeV1 | "miss" | null> {
  if (signal.aborted) return null;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, TERMS_TIMEOUT_MS);
  try {
    const response = await fetch(`${companionUrl}/v1/terms/${termsHash}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (response.status === 404) return "miss";
    if (!response.ok) return null;
    const text = await readBoundedText(response);
    if (text === null) return "miss";
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== "object") return null;
    return verifyEnvelope((body as Record<string, unknown>).payload, termsHash);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

export interface LoadSummaryTermsParams {
  termsHashes: ReadonlyArray<string | null | undefined>;
  companionUrl: string | null | undefined;
  signal: AbortSignal;
  /** Called once per hash with terms that match the on-chain commitment. */
  onTerms: (termsHash: string, envelope: TermsEnvelopeV1) => void;
}

/**
 * Resolves hash-verified terms for visible summary cards: in-memory cache,
 * then a read-only localStorage lookup, then bounded Companion requests. Hashes
 * that were never tried go first; past misses and transient failures rotate
 * oldest first, so a long run of either starves nothing.
 */
export async function loadSummaryTerms({
  termsHashes,
  companionUrl,
  signal,
  onTerms,
}: LoadSummaryTermsParams): Promise<void> {
  const base = typeof companionUrl === "string" ? companionUrl.trim().replace(/\/+$/, "") : "";
  if (missesCompanionUrl !== base) {
    forgetSummaryTermsMisses();
    missesCompanionUrl = base;
  }

  const hashes = new Set<`0x${string}`>();
  for (const value of termsHashes) {
    const hash = normalizeSummaryTermsHash(value);
    if (hash) hashes.add(hash);
  }

  const unseenHashes: Array<`0x${string}`> = [];
  const retryHashes: Array<{ hash: `0x${string}`; lastTriedAt: number }> = [];
  let stored: Record<string, unknown> | null = null;
  for (const hash of hashes) {
    const cached = summaryTermsCache.get(hash);
    if (cached?.kind === "terms") {
      onTerms(hash, cached.envelope);
      continue;
    }
    stored ??= readStoredPayloads();
    const entry = stored[hash];
    const local =
      entry && typeof entry === "object"
        ? verifyEnvelope((entry as Record<string, unknown>).payload, hash)
        : null;
    if (local) {
      summaryTermsCache.set(hash, { kind: "terms", envelope: local });
      onTerms(hash, local);
    } else if (cached === undefined) {
      unseenHashes.push(hash);
    } else if (cached.kind === "transient" || cached.expiresAt <= Date.now()) {
      retryHashes.push({ hash, lastTriedAt: cached.lastTriedAt });
    }
  }

  if (!base || typeof fetch !== "function") return;
  retryHashes.sort((a, b) => a.lastTriedAt - b.lastTriedAt);
  const queue = [...unseenHashes, ...retryHashes.map(({ hash }) => hash)].slice(
    0,
    MAX_TERMS_REQUESTS,
  );
  const worker = async () => {
    for (let hash = queue.shift(); hash !== undefined; hash = queue.shift()) {
      const generation = missGeneration;
      const result = await fetchCompanionTerms(base, hash, signal);
      if (result !== null && result !== "miss") {
        summaryTermsCache.set(hash, { kind: "terms", envelope: result });
        if (!signal.aborted) onTerms(hash, result);
      } else if (
        // A caller abort says nothing about the hash, so it stays untried.
        (result === "miss" || !signal.aborted) &&
        // An overlapping pass may already have found the terms.
        summaryTermsCache.get(hash)?.kind !== "terms"
      ) {
        attemptClock += 1;
        summaryTermsCache.set(
          hash,
          result === "miss"
            ? {
                kind: "miss",
                expiresAt: generation === missGeneration ? Date.now() + TERMS_MISS_TTL_MS : 0,
                lastTriedAt: attemptClock,
              }
            : { kind: "transient", lastTriedAt: attemptClock },
        );
      }
      if (signal.aborted) return;
    }
  };
  await Promise.all(Array.from({ length: TERMS_CONCURRENCY }, worker));
}

/* -------------------------------------------------------------------------- */
/* Card                                                                       */
/* -------------------------------------------------------------------------- */

export interface MarketSummaryBadge {
  label: string;
  tone?: StatusPillTone;
}

export interface MarketSummaryCardProps {
  /** Localized market kind (`1v1 Core`, `Pool`, `Fixed-Odds Order`). */
  kindLabel: string;
  statusLabel: string;
  statusTone?: StatusPillTone;
  /** Hash-verified proposition title; omit while terms are not available. */
  title?: string | null;
  /** Market ID or shortened PDA, used as the headline when `title` is missing. */
  marketLabel: string;
  /** True when a non-zero `termsHash` is committed but its payload is unknown. */
  awaitingTerms?: boolean;
  /** Protocol-derived settlement condition; never pass creator-supplied text. */
  oracleCondition?: string | null;
  /** Trust badges (oracle protection, unverified feed / resolver / contract). */
  badges?: ReadonlyArray<MarketSummaryBadge>;
  /** Entry deadline; omit once the market no longer accepts stakes. */
  closeTime?: bigint | null;
  expiry?: bigint | null;
  /** Terminal markets hide the countdown. */
  settled?: boolean;
  /** Chain clock in seconds. `null` renders absolute UTC deadlines instead. */
  nowSec: number | null;
  odds?: OddsSplitBarProps | null;
  /** Closed Solana market whose PDA is only a 9-byte tombstone. */
  tombstoned?: boolean;
  /** Formatted total pot such as `1.5 ETH`. */
  potLabel?: string | null;
  primaryLabel?: string;
  primaryAddress?: string | null;
  onOpen?: () => void;
  className?: string;
}

/** Two most significant units, e.g. `2d 4h`, `4h 12m`, `12m 5s`. */
export function formatCompactDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

function resolveDeadlineBadge(
  input: Pick<MarketSummaryCardProps, "closeTime" | "expiry" | "settled" | "nowSec">,
  dict: TranslationDictionary,
): MarketSummaryBadge | null {
  if (input.settled) return null;
  const closeTime = input.closeTime && input.closeTime > 0n ? input.closeTime : null;
  const expiry = input.expiry && input.expiry > 0n ? input.expiry : null;
  if (closeTime === null && expiry === null) return null;
  if (input.nowSec === null) {
    return { label: formatUtcTimestamp(closeTime ?? expiry), tone: "neutral" };
  }
  const now = input.nowSec;
  const countdown = (deadline: bigint, template: string): MarketSummaryBadge | null => {
    const remaining = Number(deadline) - now;
    if (remaining <= 0) return null;
    return {
      label: formatTemplate(template, { remaining: formatCompactDuration(remaining) }),
      tone: remaining <= 3_600 ? "warn" : "neutral",
    };
  };
  return (
    (closeTime !== null ? countdown(closeTime, dict.uiV2.closesIn) : null) ??
    (expiry !== null ? countdown(expiry, dict.uiV2.expiresIn) : null) ?? {
      label: dict.uiV2.closedLabel,
      tone: "neutral",
    }
  );
}

/**
 * Stateless market tile shared by the EVM and Solana explorers. The title is
 * the only interactive element and stretches over the card, so the accessible
 * name stays the proposition. Must stay free of `useState` and `<header>`.
 */
export function MarketSummaryCard({
  kindLabel,
  statusLabel,
  statusTone = "neutral",
  title,
  marketLabel,
  awaitingTerms = false,
  oracleCondition,
  badges = [],
  closeTime,
  expiry,
  settled = false,
  nowSec,
  odds,
  tombstoned = false,
  potLabel,
  primaryLabel,
  primaryAddress,
  onOpen,
  className = "",
}: MarketSummaryCardProps) {
  const { dict } = useI18n();
  const deadline = tombstoned
    ? null
    : resolveDeadlineBadge({ closeTime, expiry, settled, nowSec }, dict);
  const verifiedTitle = title?.trim() || null;
  const headline = (
    <span className="line-clamp-2 break-words">{verifiedTitle ?? marketLabel}</span>
  );

  return (
    <article
      className={`group relative flex h-full flex-col gap-4 rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] transition ${
        onOpen
          ? "focus-within:border-[var(--border-strong)] hover:-translate-y-0.5 hover:border-[var(--border-strong)] hover:shadow-[0_8px_24px_rgba(0,0,0,0.08)]"
          : ""
      } ${tombstoned ? "opacity-75" : ""} ${className}`}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-xs font-semibold text-[var(--muted)]">{kindLabel}</span>
        <StatusPill tone={statusTone}>{statusLabel}</StatusPill>
        {deadline ? (
          <span className="ml-auto">
            <StatusPill tone={deadline.tone}>{deadline.label}</StatusPill>
          </span>
        ) : null}
      </div>

      <div className="space-y-2">
        <h3
          className={`text-base font-semibold leading-snug tracking-tight text-[var(--fg)] ${
            verifiedTitle ? "" : "font-mono-tabular"
          }`}
        >
          {onOpen ? (
            <button
              type="button"
              onClick={onOpen}
              className="w-full text-left outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-[var(--border-strong)]"
            >
              {headline}
            </button>
          ) : (
            headline
          )}
        </h3>
        {verifiedTitle ? (
          <p className="font-mono-tabular text-xs text-[var(--muted)]">{marketLabel}</p>
        ) : awaitingTerms ? (
          <p className="text-xs text-[var(--muted)]">{dict.uiV2.awaitingTermsFallback}</p>
        ) : null}
        {oracleCondition ? (
          <p className="rounded-lg bg-[var(--surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--fg)]">
            <span className="text-[var(--muted)]">{dict.uiV2.oracleConditionLabel}</span>{" "}
            {oracleCondition}
          </p>
        ) : null}
        {badges.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {badges.map((badge) => (
              <StatusPill key={badge.label} tone={badge.tone}>
                {badge.label}
              </StatusPill>
            ))}
          </div>
        ) : null}
      </div>

      {tombstoned ? (
        <div
          aria-hidden
          className="h-2.5 rounded-full border border-dashed border-[var(--border)] bg-[var(--surface)]"
        />
      ) : odds ? (
        <OddsSplitBar {...odds} />
      ) : null}

      <div className="mt-auto flex items-end justify-between gap-3 border-t border-[var(--border-subtle)] pt-3 text-xs">
        <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1">
          {potLabel ? (
            <span className="text-[var(--muted)]">
              {dict.uiV2.totalPotLabel}{" "}
              <span className="font-mono-tabular font-semibold text-[var(--fg)]">{potLabel}</span>
            </span>
          ) : null}
          {primaryAddress ? (
            <span className="text-[var(--muted)]">
              {primaryLabel}{" "}
              <span className="font-mono-tabular">{shortenAddress(primaryAddress)}</span>
            </span>
          ) : null}
        </div>
        {onOpen ? (
          <ArrowRight
            aria-hidden
            className="h-4 w-4 shrink-0 text-[var(--muted)] transition group-hover:translate-x-0.5 group-hover:text-[var(--fg)]"
          />
        ) : null}
      </div>
    </article>
  );
}

/** Stake volume without a symbol; dust below the display precision reads `<0.0001`. */
export function formatPotAmount(amount: bigint, decimals: number): string {
  const formatted = formatTokenAmount(amount, decimals, 4);
  return formatted === "0" && amount > 0n ? "<0.0001" : formatted;
}

export function formatPotLabel(amount: bigint, decimals: number, symbol: string): string {
  return `${formatPotAmount(amount, decimals)} ${symbol}`;
}

export interface OrderPotStakes {
  totalMakerStake: bigint;
  totalTakerStake: bigint;
  filledTakerStake: bigint;
  matchedMakerStake: bigint;
}

/**
 * Pot of a fixed-odds order. Only matched stakes are ever paid out, so unfilled
 * capacity is never part of the pot: it appears after a slash, and only while
 * takers can still fill it (`0.5 / 1 ETH`).
 */
export function formatOrderPotLabel(
  order: OrderPotStakes,
  acceptsFills: boolean,
  formatNumber: (amount: bigint) => string,
  symbol: string,
): string {
  const matched = formatNumber(order.matchedMakerStake + order.filledTakerStake);
  const fillable = acceptsFills && order.filledTakerStake < order.totalTakerStake;
  const pot = fillable
    ? `${matched} / ${formatNumber(order.totalMakerStake + order.totalTakerStake)}`
    : matched;
  return `${pot} ${symbol}`.trim();
}

/**
 * Pot of a 1v1 Core bet. The taker only deposits on acceptance and a cancelled
 * bet refunds the maker, so the full pot is escrowed only once the bet is locked:
 * open bets read `funded / full` (`1 / 1.5 ETH`) and cancelled ones read `0`.
 */
export function formatCorePotLabel(
  bet: { makerStake: bigint; takerStake: bigint },
  state: "open" | "funded" | "cancelled",
  formatNumber: (amount: bigint) => string,
  symbol: string,
): string {
  const full = formatNumber(bet.makerStake + bet.takerStake);
  const pot =
    state === "cancelled"
      ? formatNumber(0n)
      : state === "open"
        ? `${formatNumber(bet.makerStake)} / ${full}`
        : full;
  return `${pot} ${symbol}`.trim();
}

/**
 * Largest stake a pool bettor can still place: the spendable balance capped by
 * the remaining per-user limit. A `null` (unknown) balance leaves only the limit,
 * and `0n` means there is nothing to derive a quick stake from.
 */
export function computePoolStakeBudget(params: {
  balance: bigint | null;
  /** `0n` means the pool has no per-user limit. */
  maxStakePerUser: bigint;
  userTotalStake: bigint;
}): bigint {
  const { balance, maxStakePerUser, userTotalStake } = params;
  if (maxStakePerUser <= 0n) return balance ?? 0n;
  const remaining = maxStakePerUser > userTotalStake ? maxStakePerUser - userTotalStake : 0n;
  return balance !== null && balance < remaining ? balance : remaining;
}

/* -------------------------------------------------------------------------- */
/* Explorer shell                                                             */
/* -------------------------------------------------------------------------- */

export interface MarketExplorerShellProps<Kind extends string, Filter extends string> {
  title: string;
  description: string;
  syncBadge: ReactNode;
  /** The first action renders as the primary button. */
  actions: ReadonlyArray<{ label: string; onSelect: () => void }>;
  quickOpen: {
    kind: Kind;
    kinds: ReadonlyArray<{ value: Kind; label: string }>;
    onKindChange: (kind: Kind) => void;
    value: string;
    onValueChange: (value: string) => void;
    /** Accessible name and placeholder of the ID / PDA input. */
    valueLabel: string;
    numeric?: boolean;
    error: string | null;
    submitLabel: string;
    onSubmit: () => void;
  };
  filter: Filter;
  filters: ReadonlyArray<{ value: Filter; label: string; count?: string }>;
  onFilterChange: (filter: Filter) => void;
  refreshLabel: string;
  onRefresh: () => void;
  isRefreshing: boolean;
  pagination?: { page: number; pageCount: number; onPageChange: (page: number) => void };
  children: ReactNode;
}

export interface FilterPillsProps<Filter extends string> {
  filter: Filter;
  filters: ReadonlyArray<{ value: Filter; label: string; count?: string }>;
  onFilterChange: (filter: Filter) => void;
  /** Accessible name of the pill group. */
  label?: string;
}

/** Stateless single-choice pill bar shared by the explorers and portfolios. */
export function FilterPills<Filter extends string>({
  filter,
  filters,
  onFilterChange,
  label,
}: FilterPillsProps<Filter>) {
  return (
    <div role={label ? "group" : undefined} aria-label={label} className="flex flex-wrap gap-1.5">
      {filters.map((item) => {
        const active = filter === item.value;
        return (
          <button
            key={item.value}
            type="button"
            onClick={() => onFilterChange(item.value)}
            aria-pressed={active}
            className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-sm font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-[var(--border-strong)] ${
              active
                ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]"
                : "border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--fg)]"
            }`}
          >
            {item.label}
            {item.count !== undefined ? (
              <span className="font-mono-tabular text-xs opacity-70">{item.count}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/** Stateless discovery chrome shared by the EVM and Solana explorers. */
export function MarketExplorerShell<Kind extends string, Filter extends string>({
  title,
  description,
  syncBadge,
  actions,
  quickOpen,
  filter,
  filters,
  onFilterChange,
  refreshLabel,
  onRefresh,
  isRefreshing,
  pagination,
  children,
}: MarketExplorerShellProps<Kind, Filter>) {
  const { dict } = useI18n();
  return (
    <div className="space-y-6">
      <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] shadow-[0_1px_3px_rgba(0,0,0,0.04)]">
        <div className="flex flex-col gap-6 p-6 sm:p-8 lg:flex-row lg:items-end lg:justify-between">
          <div className="max-w-2xl space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill>{dict.uiV2.heroBadge}</StatusPill>
              {syncBadge}
            </div>
            <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{title}</h1>
            <p className="text-base leading-relaxed text-[var(--muted)]">{description}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {actions.map((action, index) => (
              <button
                key={action.label}
                type="button"
                onClick={action.onSelect}
                className={index === 0 ? PRIMARY_BUTTON_CLASS : SECONDARY_BUTTON_CLASS}
              >
                <Plus aria-hidden className="h-4 w-4" />
                {action.label}
              </button>
            ))}
          </div>
        </div>
        <form
          className="space-y-2 border-t border-[var(--border-subtle)] px-6 py-4 sm:px-8"
          onSubmit={(event) => {
            event.preventDefault();
            quickOpen.onSubmit();
          }}
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <h2 className="flex shrink-0 items-center gap-2 text-sm font-medium sm:mr-2">
              <Search aria-hidden className="h-4 w-4 text-[var(--muted)]" />
              {dict.uiV2.quickJumpTitle}
            </h2>
            <select
              aria-label={dict.solana.program.marketKindLabel}
              value={quickOpen.kind}
              onChange={(event) => quickOpen.onKindChange(event.target.value as Kind)}
              className={`${INPUT_CLASS} sm:w-44`}
            >
              {quickOpen.kinds.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
            <input
              type="text"
              inputMode={quickOpen.numeric ? "numeric" : "text"}
              aria-label={quickOpen.valueLabel}
              aria-invalid={quickOpen.error !== null}
              placeholder={quickOpen.valueLabel}
              value={quickOpen.value}
              onChange={(event) => quickOpen.onValueChange(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              className={`${INPUT_CLASS} font-mono-tabular sm:flex-1`}
            />
            <button type="submit" className={`${SECONDARY_BUTTON_CLASS} shrink-0`}>
              {quickOpen.submitLabel}
            </button>
          </div>
          {quickOpen.error ? (
            <p className="text-xs font-medium text-[var(--no-fg)]">{quickOpen.error}</p>
          ) : null}
        </form>
      </section>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <FilterPills filter={filter} filters={filters} onFilterChange={onFilterChange} />
        <button type="button" onClick={onRefresh} className={SMALL_BUTTON_CLASS}>
          <RefreshCw
            aria-hidden
            className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`}
          />
          {refreshLabel}
        </button>
      </div>

      {children}

      {pagination && pagination.pageCount > 1 ? (
        <div className="flex flex-wrap items-center justify-center gap-1.5">
          {Array.from({ length: pagination.pageCount }, (_, pageIndex) => (
            <button
              key={pageIndex}
              type="button"
              onClick={() => pagination.onPageChange(pageIndex)}
              aria-pressed={pageIndex === pagination.page}
              className={`h-8 min-w-8 rounded-lg border px-2 font-mono-tabular text-xs font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-[var(--border-strong)] ${
                pageIndex === pagination.page
                  ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]"
                  : "border-[var(--border)] bg-[var(--surface-elevated)] hover:border-[var(--border-strong)]"
              }`}
            >
              {(pageIndex + 1).toString()}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const MARKET_GRID_CLASS = "grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3";

export function MarketSummaryGrid({ children }: { children: ReactNode }) {
  return <div className={MARKET_GRID_CLASS}>{children}</div>;
}

export function MarketSummaryGridSkeleton() {
  const { dict } = useI18n();
  return (
    <div role="status">
      <span className="sr-only">{dict.common.loading}</span>
      <div aria-hidden className={`${MARKET_GRID_CLASS} animate-pulse`}>
        {[0, 1, 2].map((index) => (
          <div
            key={index}
            className="h-56 rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)]"
          />
        ))}
      </div>
    </div>
  );
}

export function MarketSummaryEmptyState({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-2xl border border-dashed border-[var(--border)] px-6 py-12 text-center text-sm text-[var(--muted)]">
      {children}
    </p>
  );
}
