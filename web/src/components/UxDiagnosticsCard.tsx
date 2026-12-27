"use client";

import React, { useState, useSyncExternalStore } from "react";
import { Check, Trash2 } from "lucide-react";

import { formatTemplate } from "../i18n";
import {
  exportUxMetricsReport,
  getServerUxMetricsSnapshot,
  getUxMetricsSnapshot,
  resetUxMetrics,
  subscribeUxMetrics,
  summarizeUxMetrics,
  type UxMetricsSnapshot,
} from "../lib/ux-metrics";
import { useI18n } from "./Providers";
import { formatCompactDuration } from "./shared/MarketSummaryCard";
import { copyToClipboard, SMALL_BUTTON_CLASS, StatusPill } from "./ui";

const REPORT_FILENAME = "openbet-ux-report.json";

/** Formats a duration in seconds for KPI display, returning `fallback` when empty. */
export function formatMetricDuration(seconds: number | null, fallback: string): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return fallback;
  if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`;
  return formatCompactDuration(seconds);
}

function formatMetricPercent(ratePct: number | null, fallback: string): string {
  if (ratePct === null || !Number.isFinite(ratePct)) return fallback;
  return `${ratePct}%`;
}

function downloadJsonFile(filename: string, content: string): boolean {
  if (typeof document === "undefined" || typeof URL === "undefined") return false;
  if (typeof URL.createObjectURL !== "function") return false;
  try {
    const blob = new Blob([content], { type: "application/json;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(objectUrl);
    return true;
  } catch {
    return false;
  }
}

export interface UxDiagnosticsCardProps {
  /** Optional snapshot override (primarily for deterministic rendering or previews). */
  snapshot?: UxMetricsSnapshot;
  /** Render expanded on mount when true. */
  defaultOpen?: boolean;
  className?: string;
}

/**
 * Collapsible monochrome usability diagnostics card backed strictly by the
 * local browser `ux-metrics` store. Uses zero network calls and stores no PII.
 */
export function UxDiagnosticsCard({
  snapshot: snapshotOverride,
  defaultOpen = false,
  className = "",
}: UxDiagnosticsCardProps) {
  const { dict } = useI18n();
  const liveSnapshot = useSyncExternalStore(
    subscribeUxMetrics,
    getUxMetricsSnapshot,
    getServerUxMetricsSnapshot,
  );
  const snapshot = snapshotOverride ?? liveSnapshot;
  const summary = summarizeUxMetrics(snapshot);
  const [feedback, setFeedback] = useState<"idle" | "exported" | "copied" | "reset">("idle");

  const copy = dict.uxMetrics;
  const noData = copy.noData;

  const creationRate = formatMetricPercent(summary.creationCompletionRatePct, noData);
  const creationMedian = formatMetricDuration(summary.medianCreationDurationSec, noData);
  const conversionRate = formatMetricPercent(
    summary.deepLinkLandings > 0
      ? summary.deepLinkConversionRatePct
      : summary.overallConversionRatePct,
    noData,
  );
  const conversionActions =
    summary.deepLinkLandings > 0 ? summary.deepLinkActions : summary.actionsTotal;
  const conversionLandings =
    summary.deepLinkLandings > 0 ? summary.deepLinkLandings : summary.landingsTotal;
  const claimMedian = formatMetricDuration(summary.medianClaimLatencySec, noData);

  const handleExport = async () => {
    const json = exportUxMetricsReport(snapshot);
    const downloaded = downloadJsonFile(REPORT_FILENAME, json);
    if (downloaded) {
      setFeedback("exported");
      return;
    }
    const copied = await copyToClipboard(json);
    if (copied) setFeedback("copied");
  };

  const handleReset = () => {
    resetUxMetrics();
    setFeedback("reset");
  };

  return (
    <details
      open={defaultOpen || undefined}
      className={`group rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] shadow-[0_1px_3px_rgba(0,0,0,0.04)] transition-colors ${className}`}
    >
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-3 rounded-2xl px-5 py-4 outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-strong)] [&::-webkit-details-marker]:hidden">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <span className="text-sm font-semibold tracking-tight text-[var(--fg)]">
            {copy.title}
          </span>
          <StatusPill tone="yes">{copy.privacyBadge}</StatusPill>
        </div>
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          className="h-4 w-4 shrink-0 text-[var(--muted)] transition-transform group-open:rotate-180"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4 6l4 4 4-4" />
        </svg>
      </summary>

      <div className="space-y-4 border-t border-[var(--border-subtle)] px-5 py-4">
        <p className="text-xs leading-relaxed text-[var(--muted)]">{copy.privacyDescription}</p>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <div className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
            <span className="text-xs font-medium text-[var(--muted)]">{copy.creationLabel}</span>
            <span className="font-mono-tabular text-2xl font-semibold tracking-tight text-[var(--fg)]">
              {creationRate}
            </span>
            <div className="space-y-0.5 text-xs text-[var(--muted)]">
              <p className="font-mono-tabular">
                {formatTemplate(copy.creationDetail, {
                  completed: summary.creationCompletions,
                  started: summary.creationStarts,
                })}
              </p>
              <p className="font-mono-tabular">
                {formatTemplate(copy.medianDuration, { duration: creationMedian })}
              </p>
            </div>
          </div>

          <div className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
            <span className="text-xs font-medium text-[var(--muted)]">{copy.conversionLabel}</span>
            <span className="font-mono-tabular text-2xl font-semibold tracking-tight text-[var(--fg)]">
              {conversionRate}
            </span>
            <p className="font-mono-tabular text-xs text-[var(--muted)]">
              {formatTemplate(copy.conversionDetail, {
                actions: conversionActions,
                landings: conversionLandings,
              })}
            </p>
          </div>

          <div className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
            <span className="text-xs font-medium text-[var(--muted)]">{copy.errorsLabel}</span>
            <span className="font-mono-tabular text-2xl font-semibold tracking-tight text-[var(--fg)]">
              {summary.totalErrors.toString()}
            </span>
            <div className="space-y-1.5">
              <p className="font-mono-tabular text-xs text-[var(--muted)]">
                {formatTemplate(copy.errorsDetail, {
                  blocked: summary.simulationBlocks,
                  decoded: summary.decodedErrors,
                })}
              </p>
              {summary.topErrors.length > 0 ? (
                <div className="flex flex-wrap gap-1">
                  {summary.topErrors.slice(0, 3).map((entry) => (
                    <span
                      key={entry.code}
                      className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono-tabular text-[11px] text-[var(--fg)]"
                    >
                      <span className="truncate">{entry.code}</span>
                      <span className="text-[var(--muted)]">{`×${entry.count}`}</span>
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-[var(--muted)]">{copy.noErrorsYet}</p>
              )}
            </div>
          </div>

          <div className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
            <span className="text-xs font-medium text-[var(--muted)]">
              {copy.claimLatencyLabel}
            </span>
            <span className="font-mono-tabular text-2xl font-semibold tracking-tight text-[var(--fg)]">
              {claimMedian}
            </span>
            <div className="space-y-0.5 text-xs text-[var(--muted)]">
              <p className="font-mono-tabular">
                {formatTemplate(copy.claimLatencyDetail, {
                  samples: summary.claimLatencySamples,
                })}
              </p>
              <p className="font-mono-tabular">
                {formatTemplate(copy.txSettlementSummary, {
                  confirmed: summary.txConfirmed,
                  failed: summary.txFailed,
                })}
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleExport()}
              className={SMALL_BUTTON_CLASS}
            >
              {feedback === "exported" || feedback === "copied" ? (
                <Check aria-hidden className="h-3.5 w-3.5" />
              ) : (
                <svg
                  aria-hidden="true"
                  viewBox="0 0 16 16"
                  className="h-3.5 w-3.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M8 2.5v7.5m0 0L5.25 7.25M8 10l2.75-2.75M3 12.5h10" />
                </svg>
              )}
              {copy.exportAction}
            </button>
            <button type="button" onClick={handleReset} className={SMALL_BUTTON_CLASS}>
              <Trash2 aria-hidden className="h-3.5 w-3.5" />
              {copy.resetAction}
            </button>
          </div>
          {feedback !== "idle" ? (
            <span role="status" className="text-xs font-medium text-[var(--muted)]">
              {feedback === "exported"
                ? copy.exportedNotice
                : feedback === "copied"
                  ? copy.copiedNotice
                  : copy.resetNotice}
            </span>
          ) : null}
        </div>
      </div>
    </details>
  );
}
