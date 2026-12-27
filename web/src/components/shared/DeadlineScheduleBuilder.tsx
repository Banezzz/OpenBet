"use client";

import React from "react";

import { formatTemplate } from "../../i18n";
import {
  CLOSE_DEADLINE_PRESETS,
  DISPUTE_BUFFER_PRESETS,
  EXPIRY_DEADLINE_PRESETS,
  applyClosePreset,
  applyDisputeBufferPreset,
  applyExpiryPreset,
  ceilToMinute,
  describeDeadlineTimeline,
  matchesPresetOffset,
  resolveAnchorNow,
  type DeadlineSchedule,
} from "../../lib/deadline-presets";
import { parseDateTimeLocalToTimestamp, timestampToDateTimeLocal } from "../guards";
import { useI18n } from "../Providers";

export interface DeadlineScheduleBuilderProps {
  now: bigint | null;
  closeValue: string;
  expiryValue: string;
  resolveValue: string;
  onApply: (next: { close: string; expiry: string; resolve: string }) => void;
  closeLabel: string;
  expiryLabel: string;
  resolveLabel: string;
}

const FOCUS_CLASS =
  "outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-strong)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg)]";

function presetPillClass(active: boolean): string {
  return `rounded-full border px-2.5 py-1 font-mono-tabular text-xs font-medium transition active:scale-[0.97] ${FOCUS_CLASS} ${
    active
      ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]"
      : "border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--fg)] hover:border-[var(--border-strong)]"
  }`;
}

/**
 * Relative deadline quick-pick strip + visual 3-point horizontal timeline.
 *
 * Stateless by design (zero `useState` hooks) so SSR positional `useState`
 * queues in desk tests remain unaffected, and avoids `<label>` elements so
 * Playwright `fieldControl` helpers continue targeting the exact datetime
 * inputs underneath.
 */
export function DeadlineScheduleBuilder({
  now,
  closeValue,
  expiryValue,
  resolveValue,
  onApply,
  closeLabel,
  expiryLabel,
  resolveLabel,
}: DeadlineScheduleBuilderProps) {
  const { dict } = useI18n();
  const copy = dict.deadlineBuilder;

  const anchorNow = resolveAnchorNow(now);
  const closeTs = parseDateTimeLocalToTimestamp(closeValue);
  const expiryTs = parseDateTimeLocalToTimestamp(expiryValue);
  const resolveTs = parseDateTimeLocalToTimestamp(resolveValue);

  const summary = describeDeadlineTimeline({
    anchorNow,
    close: closeTs,
    expiry: expiryTs,
    resolve: resolveTs,
  });

  const emitSchedule = (schedule: DeadlineSchedule) => {
    const close = ceilToMinute(schedule.close);
    const expiry = ceilToMinute(schedule.expiry > close ? schedule.expiry : close + 60n);
    const resolve = ceilToMinute(schedule.resolve > expiry ? schedule.resolve : expiry + 60n);
    onApply({
      close: timestampToDateTimeLocal(close),
      expiry: timestampToDateTimeLocal(expiry),
      resolve: timestampToDateTimeLocal(resolve),
    });
  };

  const timelineNodes = [
    {
      key: "close",
      name: closeLabel,
      readout: summary.closeInLabel
        ? formatTemplate(copy.closesIn, { span: summary.closeInLabel })
        : copy.unset,
      ready: summary.closeInLabel !== null,
    },
    {
      key: "expiry",
      name: expiryLabel,
      readout: summary.expiryInLabel
        ? formatTemplate(copy.expiresIn, { span: summary.expiryInLabel })
        : copy.unset,
      ready: summary.expiryInLabel !== null,
    },
    {
      key: "resolve",
      name: resolveLabel,
      readout: summary.disputeBufferLabel
        ? formatTemplate(copy.disputeBuffer, { span: summary.disputeBufferLabel })
        : copy.unset,
      ready: summary.disputeBufferLabel !== null,
    },
  ] as const;

  const hasAnyInput = closeValue !== "" || expiryValue !== "" || resolveValue !== "";

  return (
    <div className="space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface)] p-3.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="text-xs font-semibold tracking-tight">{copy.heading}</span>
        <span className="text-xs text-[var(--muted)]">{copy.hint}</span>
      </div>

      <div className="space-y-2.5">
        <div
          role="group"
          aria-label={copy.closeWindowLabel}
          className="flex flex-wrap items-center gap-1.5"
        >
          <span className="min-w-[6.5rem] text-xs font-medium text-[var(--muted)]">
            {copy.closeWindowLabel}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {CLOSE_DEADLINE_PRESETS.map((preset) => {
              const active = matchesPresetOffset(
                summary.closeInSeconds,
                preset.offsetSeconds,
              );
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    emitSchedule(
                      applyClosePreset({
                        anchorNow: resolveAnchorNow(now),
                        closeOffset: preset.offsetSeconds,
                        currentExpiry: expiryTs,
                        currentResolve: resolveTs,
                      }),
                    )
                  }
                  className={presetPillClass(active)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        <div
          role="group"
          aria-label={copy.expiryWindowLabel}
          className="flex flex-wrap items-center gap-1.5"
        >
          <span className="min-w-[6.5rem] text-xs font-medium text-[var(--muted)]">
            {copy.expiryWindowLabel}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {EXPIRY_DEADLINE_PRESETS.map((preset) => {
              const active = matchesPresetOffset(
                summary.expiryInSeconds,
                preset.offsetSeconds,
              );
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    emitSchedule(
                      applyExpiryPreset({
                        anchorNow: resolveAnchorNow(now),
                        expiryOffset: preset.offsetSeconds,
                        currentClose: closeTs,
                        currentResolve: resolveTs,
                      }),
                    )
                  }
                  className={presetPillClass(active)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        <div
          role="group"
          aria-label={copy.disputeBufferLabel}
          className="flex flex-wrap items-center gap-1.5"
        >
          <span className="min-w-[6.5rem] text-xs font-medium text-[var(--muted)]">
            {copy.disputeBufferLabel}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {DISPUTE_BUFFER_PRESETS.map((preset) => {
              const active = matchesPresetOffset(
                summary.disputeBufferSeconds,
                preset.offsetSeconds,
              );
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    emitSchedule(
                      applyDisputeBufferPreset({
                        anchorNow: resolveAnchorNow(now),
                        bufferOffset: preset.offsetSeconds,
                        currentClose: closeTs,
                        currentExpiry: expiryTs,
                      }),
                    )
                  }
                  className={presetPillClass(active)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 3-node horizontal timeline strip */}
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] px-3 py-2.5">
        <ol className="grid grid-cols-1 gap-2.5 sm:grid-cols-3 sm:gap-2">
          {timelineNodes.map((node, index) => (
            <li key={node.key} className="relative flex min-w-0 items-start gap-2.5 sm:flex-col sm:gap-1.5">
              <div className="flex items-center gap-2 sm:w-full">
                <span
                  aria-hidden="true"
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border font-mono-tabular text-[10px] font-semibold ${
                    summary.valid
                      ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]"
                      : node.ready
                        ? "border-[var(--border-strong)] bg-[var(--surface)] text-[var(--fg)]"
                        : "border-[var(--border)] bg-[var(--surface)] text-[var(--muted)]"
                  }`}
                >
                  {index + 1}
                </span>
                {index < timelineNodes.length - 1 ? (
                  <span
                    aria-hidden="true"
                    className="hidden h-px flex-1 bg-[var(--border)] sm:block"
                  />
                ) : null}
              </div>
              <div className="min-w-0">
                <p className="truncate text-[11px] font-medium text-[var(--muted)]">
                  {node.name}
                </p>
                <p className="break-words font-mono-tabular text-xs font-semibold text-[var(--fg)]">
                  {node.readout}
                </p>
              </div>
            </li>
          ))}
        </ol>
        {hasAnyInput && !summary.valid ? (
          <p className="mt-2 border-t border-[var(--border-subtle)] pt-2 text-[11px] font-medium text-[var(--warn-fg)]">
            {copy.orderWarning}
          </p>
        ) : null}
      </div>
    </div>
  );
}
