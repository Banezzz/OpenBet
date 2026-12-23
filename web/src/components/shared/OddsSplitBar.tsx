"use client";

import React from "react";
import { Check } from "lucide-react";

import { formatTemplate } from "../../i18n";
import { useI18n } from "../Providers";
import { formatBpsDecimal } from "../guards";

const FULL_BPS = 10_000n;
const LEGEND_LIMIT = 3;
/** Dust-sized counter stakes would otherwise print ten-digit multipliers. */
const MAX_MULTIPLIER_BPS = 1_000n * FULL_BPS;

export interface BinaryOddsSplitBarProps {
  /** Outcome 1 side (maker on Core bets and fixed-odds orders). */
  sideAStake: bigint;
  /** Outcome 2 side (taker / fillers). */
  sideBStake: bigint;
  sideALabel: string;
  sideBLabel: string;
  /** `1` / `2` highlight a side, `0` means VOID, `null` means unsettled. */
  winningOutcome?: number | null;
  /** Filled share of a partially fillable order in basis points. */
  fillRatioBps?: number | null;
  className?: string;
}

export interface OddsSplitBarOutcome {
  /** 1-based protocol outcome index. */
  index: number;
  label: string;
  amount: bigint;
}

export interface MultiOutcomeOddsSplitBarProps {
  outcomes: ReadonlyArray<OddsSplitBarOutcome>;
  totalPool: bigint;
  winningOutcome?: number | null;
  className?: string;
}

export interface PoolTotalOddsSplitBarProps {
  totalPoolLabel?: string;
  numOutcomes?: number;
  className?: string;
}

export type OddsSplitBarProps =
  | BinaryOddsSplitBarProps
  | MultiOutcomeOddsSplitBarProps
  | PoolTotalOddsSplitBarProps;

export interface BinaryOdds {
  sideABps: number;
  sideBBps: number;
  /** Total pot / own stake in basis points; `null` for an empty side. */
  sideAMultiplierBps: bigint | null;
  sideBMultiplierBps: bigint | null;
}

/**
 * Integer implied odds for a two-sided market. Returns `null` without any
 * stake, and always keeps `sideABps + sideBBps === 10_000` otherwise.
 */
export function computeBinaryOdds(sideAStake: bigint, sideBStake: bigint): BinaryOdds | null {
  const sideA = sideAStake > 0n ? sideAStake : 0n;
  const sideB = sideBStake > 0n ? sideBStake : 0n;
  const total = sideA + sideB;
  if (total === 0n) return null;
  const sideABps = Number((sideA * FULL_BPS) / total);
  return {
    sideABps,
    sideBBps: Number(FULL_BPS) - sideABps,
    sideAMultiplierBps: sideA > 0n ? (total * FULL_BPS) / sideA : null,
    sideBMultiplierBps: sideB > 0n ? (total * FULL_BPS) / sideB : null,
  };
}

function formatShare(bps: number): string {
  const whole = Math.floor(bps / 100);
  const tenth = Math.floor((bps % 100) / 10);
  return tenth === 0 ? `${whole}%` : `${whole}.${tenth}%`;
}

function formatMultiplier(bps: bigint | null): string {
  if (bps === null) return "—";
  return bps >= MAX_MULTIPLIER_BPS ? ">999×" : formatBpsDecimal(bps, "×");
}

function clampBps(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(10_000, Math.max(0, Math.floor(value)));
}

function widthFromBps(bps: number): { width: string } {
  return { width: `${bps / 100}%` };
}

const TRACK_CLASS = "flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full bg-[var(--surface)]";

/**
 * Outcomes 1 to 3 use the semantic hues. The others mix in some ink, which
 * darkens them on the light theme and lightens them on the dark one.
 */
const OUTCOME_COLORS = [
  "var(--yes)",
  "var(--no)",
  "var(--warn)",
  "color-mix(in srgb, #6366f1 88%, var(--fg))",
  "color-mix(in srgb, #06b6d4 88%, var(--fg))",
  "color-mix(in srgb, #8b5cf6 88%, var(--fg))",
  "color-mix(in srgb, #14b8a6 88%, var(--fg))",
  "color-mix(in srgb, #f97316 88%, var(--fg))",
] as const;

/** Pools have up to 32 outcomes, so the palette repeats every eight. */
function outcomeColor(index: number): string {
  return OUTCOME_COLORS[(Math.max(index, 1) - 1) % OUTCOME_COLORS.length];
}

function BinaryBar({
  sideAStake,
  sideBStake,
  sideALabel,
  sideBLabel,
  winningOutcome = null,
  fillRatioBps = null,
  className = "",
}: BinaryOddsSplitBarProps) {
  const { dict } = useI18n();
  const odds = computeBinaryOdds(sideAStake, sideBStake);
  const settled = winningOutcome !== null;
  const dimA = settled && winningOutcome !== 1 ? "opacity-45" : "";
  const dimB = settled && winningOutcome !== 2 ? "opacity-45" : "";
  const fillBps = fillRatioBps === null ? null : clampBps(fillRatioBps);

  return (
    <div className={`space-y-2.5 ${className}`}>
      <div className="flex items-start justify-between gap-4 text-xs">
        <div className={`min-w-0 ${dimA}`}>
          <p className="flex items-center gap-1 font-medium text-[var(--yes-fg)]">
            {winningOutcome === 1 ? <Check aria-hidden className="h-3.5 w-3.5 shrink-0" /> : null}
            <span className="line-clamp-2 break-words">{sideALabel}</span>
          </p>
          {odds ? (
            <p className="mt-0.5 font-mono-tabular text-[var(--muted)]">
              <span className="text-sm font-semibold text-[var(--fg)]">
                {formatShare(odds.sideABps)}
              </span>{" "}
              {formatMultiplier(odds.sideAMultiplierBps)}
            </p>
          ) : null}
        </div>
        <div className={`min-w-0 text-right ${dimB}`}>
          <p className="flex items-center justify-end gap-1 font-medium text-[var(--no-fg)]">
            {winningOutcome === 2 ? <Check aria-hidden className="h-3.5 w-3.5 shrink-0" /> : null}
            <span className="line-clamp-2 break-words">{sideBLabel}</span>
          </p>
          {odds ? (
            <p className="mt-0.5 font-mono-tabular text-[var(--muted)]">
              {formatMultiplier(odds.sideBMultiplierBps)}{" "}
              <span className="text-sm font-semibold text-[var(--fg)]">
                {formatShare(odds.sideBBps)}
              </span>
            </p>
          ) : null}
        </div>
      </div>

      <div className={TRACK_CLASS} aria-hidden>
        {odds ? (
          <>
            <div className={`h-full bg-[var(--yes)] ${dimA}`} style={widthFromBps(odds.sideABps)} />
            <div className={`h-full bg-[var(--no)] ${dimB}`} style={widthFromBps(odds.sideBBps)} />
          </>
        ) : null}
      </div>

      {odds === null ? (
        <p className="text-xs text-[var(--muted)]">{dict.uiV2.noStakesYet}</p>
      ) : null}

      {fillBps !== null ? (
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs text-[var(--muted)]">
            <span>{dict.uiV2.fillProgressLabel}</span>
            <span className="font-mono-tabular">{formatShare(fillBps)}</span>
          </div>
          <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--surface)]" aria-hidden>
            <div className="h-full rounded-full bg-[var(--fg)]" style={widthFromBps(fillBps)} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function MultiOutcomeBar({
  outcomes,
  totalPool,
  winningOutcome = null,
  className = "",
}: MultiOutcomeOddsSplitBarProps) {
  const { dict } = useI18n();
  const staked = outcomes.filter((outcome) => outcome.amount > 0n);
  const breakdownTotal = staked.reduce((sum, outcome) => sum + outcome.amount, 0n);
  // The breakdown can lag the pool total when they come from different sources.
  // Using the larger one leaves the unattributed share as visible empty track.
  const denominator = totalPool > breakdownTotal ? totalPool : breakdownTotal;
  const shareBps = (amount: bigint): number =>
    denominator > 0n && amount > 0n ? Number((amount * FULL_BPS) / denominator) : 0;
  const settled = winningOutcome !== null;

  const ranked = [...outcomes].sort((a, b) => {
    if (a.index === winningOutcome) return -1;
    if (b.index === winningOutcome) return 1;
    if (a.amount !== b.amount) return a.amount > b.amount ? -1 : 1;
    return a.index - b.index;
  });
  const legend = ranked.slice(0, LEGEND_LIMIT);
  const hiddenCount = ranked.length - legend.length;
  const note =
    denominator === 0n
      ? dict.uiV2.noStakesYet
      : hiddenCount > 0
        ? formatTemplate(dict.uiV2.moreOutcomesCount, { count: hiddenCount })
        : null;

  return (
    <div className={`space-y-2.5 ${className}`}>
      <div className={TRACK_CLASS} aria-hidden>
        {staked.map((outcome) => (
          <div
            key={outcome.index}
            title={`${outcome.label}: ${formatShare(shareBps(outcome.amount))}`}
            className={`h-full ${settled && outcome.index !== winningOutcome ? "opacity-35" : ""}`}
            style={{
              ...widthFromBps(shareBps(outcome.amount)),
              backgroundColor: outcomeColor(outcome.index),
            }}
          />
        ))}
      </div>
      <ul className="space-y-1.5">
        {legend.map((outcome) => (
          <li
            key={outcome.index}
            className={`flex items-center justify-between gap-3 text-xs ${
              settled && outcome.index !== winningOutcome ? "opacity-55" : ""
            }`}
          >
            <span className="flex min-w-0 items-center gap-2">
              {outcome.index === winningOutcome ? (
                <Check aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--yes-fg)]" />
              ) : (
                <span
                  aria-hidden
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: outcomeColor(outcome.index) }}
                />
              )}
              <span className="truncate font-medium">{outcome.label}</span>
            </span>
            <span className="shrink-0 font-mono-tabular text-[var(--muted)]">
              <span className="font-semibold text-[var(--fg)]">
                {formatShare(shareBps(outcome.amount))}
              </span>{" "}
              {formatMultiplier(
                outcome.amount > 0n ? (denominator * FULL_BPS) / outcome.amount : null,
              )}
            </span>
          </li>
        ))}
      </ul>
      {note ? <p className="text-xs text-[var(--muted)]">{note}</p> : null}
    </div>
  );
}

function PoolTotalBar({ totalPoolLabel, numOutcomes, className = "" }: PoolTotalOddsSplitBarProps) {
  const { dict } = useI18n();
  return (
    <div className={`space-y-2.5 ${className}`}>
      <div className={TRACK_CLASS} aria-hidden />
      {totalPoolLabel || numOutcomes ? (
        <div className="flex items-center justify-between gap-3 text-xs text-[var(--muted)]">
          <span>
            {numOutcomes
              ? formatTemplate(dict.uiV2.poolOutcomesCount, { count: numOutcomes })
              : null}
          </span>
          {totalPoolLabel ? (
            <span className="font-mono-tabular font-medium text-[var(--fg)]">{totalPoolLabel}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Stateless odds visualization with three shapes: a binary duel, a stacked
 * multi-outcome distribution, and a neutral track when no per-outcome
 * breakdown is loaded. Must stay free of `useState` (SSR tests feed component
 * state through a positional queue).
 */
export function OddsSplitBar(props: OddsSplitBarProps) {
  if ("sideAStake" in props) return <BinaryBar {...props} />;
  if ("outcomes" in props) return <MultiOutcomeBar {...props} />;
  return <PoolTotalBar {...props} />;
}
