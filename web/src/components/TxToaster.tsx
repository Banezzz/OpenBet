"use client";

import { useEffect, useSyncExternalStore } from "react";
import { AlertTriangle, CircleCheck, CircleX, ExternalLink, Loader2, X } from "lucide-react";

import {
  dismissTrackedTx,
  getServerTxTrackerSnapshot,
  getTxTrackerSnapshot,
  shortenTxHash,
  subscribeTxTracker,
  type TrackedTx,
} from "../lib/tx-tracker";
import type { TranslationDictionary } from "../i18n/types";
import { useI18n } from "./Providers";

/** Confirmed transactions disappear on their own after this delay. */
export const TX_TOAST_SUCCESS_DISMISS_MS = 8_000;
/** Only the newest toasts are shown; older entries stay queued in the tracker. */
export const TX_TOAST_MAX_VISIBLE = 3;

type ToastTone = "pending" | "success" | "failed" | "unconfirmed";

function toneOf(tx: TrackedTx): ToastTone {
  if (tx.status === "failed") return tx.failure === "unconfirmed" ? "unconfirmed" : "failed";
  return tx.status;
}

const TONE_ICON_CLASS: Record<ToastTone, string> = {
  pending: "bg-[var(--surface)] text-[var(--fg)]",
  success: "bg-[var(--yes-soft)] text-[var(--yes-fg)]",
  failed: "bg-[var(--no-soft)] text-[var(--no-fg)]",
  unconfirmed: "bg-[var(--warn-soft)] text-[var(--warn-fg)]",
};

const TONE_BORDER_CLASS: Record<ToastTone, string> = {
  pending: "border-[var(--border)]",
  success: "border-[var(--yes-border)]",
  failed: "border-[var(--no-border)]",
  unconfirmed: "border-[var(--warn-border)]",
};

function toastTitle(tx: TrackedTx, tone: ToastTone, dict: TranslationDictionary): string {
  switch (tone) {
    case "pending":
      return tx.kind === "bundle" ? dict.txToast.bundlePending : dict.txToast.pending;
    case "success":
      return dict.txToast.success;
    case "failed":
      return dict.txToast.failed;
    default:
      return dict.txToast.unconfirmed;
  }
}

function networkLabel(tx: TrackedTx, dict: TranslationDictionary): string {
  if (tx.family === "solana") {
    const clusters = dict.solana.clusters as unknown as Record<string, string | undefined>;
    const cluster = tx.cluster ? (clusters[tx.cluster] ?? tx.cluster) : null;
    return cluster ? `${dict.family.solana} · ${cluster}` : dict.family.solana;
  }
  return tx.networkName ?? dict.family.evm;
}

function ToastIcon({ tone }: { tone: ToastTone }) {
  const className = "h-4 w-4";
  if (tone === "pending") return <Loader2 aria-hidden className={`${className} animate-spin`} />;
  if (tone === "success") return <CircleCheck aria-hidden className={className} />;
  if (tone === "failed") return <CircleX aria-hidden className={className} />;
  return <AlertTriangle aria-hidden className={className} />;
}

function TxToast({ tx, dict }: { tx: TrackedTx; dict: TranslationDictionary }) {
  const tone = toneOf(tx);
  const showHash = tx.kind === "tx";
  return (
    <li
      data-testid="tx-toast"
      data-status={tx.status}
      className={`pointer-events-auto flex w-full items-start gap-3 rounded-2xl border bg-[var(--surface-elevated)] p-3.5 text-[var(--fg)] shadow-[0_8px_30px_rgba(0,0,0,0.12)] ${TONE_BORDER_CLASS[tone]}`}
    >
      <span
        className={`mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${TONE_ICON_CLASS[tone]}`}
      >
        <ToastIcon tone={tone} />
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-sm font-semibold leading-5">{toastTitle(tx, tone, dict)}</p>
        <p className="flex min-w-0 items-center gap-1.5 text-xs text-[var(--muted)]">
          <span className="truncate">{networkLabel(tx, dict)}</span>
          {showHash ? (
            <>
              <span aria-hidden>·</span>
              <span className="font-mono-tabular shrink-0" title={tx.hash}>
                {shortenTxHash(tx.hash)}
              </span>
            </>
          ) : null}
        </p>
        {tx.explorerUrl ? (
          <a
            href={tx.explorerUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 rounded text-xs font-medium text-[var(--fg)] underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-[var(--border-strong)]"
          >
            {dict.txToast.viewOnExplorer}
            <ExternalLink aria-hidden className="h-3 w-3" />
          </a>
        ) : null}
      </div>
      <button
        type="button"
        onClick={() => dismissTrackedTx(tx.id)}
        aria-label={dict.txToast.dismiss}
        title={dict.txToast.dismiss}
        className="-mr-1 -mt-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--muted)] outline-none transition hover:bg-[var(--surface)] hover:text-[var(--fg)] focus-visible:ring-2 focus-visible:ring-[var(--border-strong)]"
      >
        <X aria-hidden className="h-4 w-4" />
      </button>
    </li>
  );
}

/** Newest `TX_TOAST_MAX_VISIBLE` entries, oldest first so the newest sits nearest the edge. */
export function selectVisibleTxToasts(entries: readonly TrackedTx[]): readonly TrackedTx[] {
  return entries.slice(-TX_TOAST_MAX_VISIBLE);
}

/**
 * Global transaction toaster. Rendered once in the root layout; mirrors the
 * transaction tracker store (EVM receipts, EIP-5792 bundles and Solana
 * signatures) as a polite live region.
 */
export function TxToaster() {
  const { dict } = useI18n();
  const entries = useSyncExternalStore(
    subscribeTxTracker,
    getTxTrackerSnapshot,
    getServerTxTrackerSnapshot,
  );

  // Auto-dismiss confirmed transactions relative to their settle time, even
  // while queued behind the visible limit, so stale successes never resurface.
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    const now = Date.now();
    for (const tx of entries) {
      if (tx.status !== "success") continue;
      const settledAt = tx.settledAt ?? now;
      const delay = Math.max(0, settledAt + TX_TOAST_SUCCESS_DISMISS_MS - now);
      timers.push(setTimeout(() => dismissTrackedTx(tx.id), delay));
    }
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [entries]);

  const visible = selectVisibleTxToasts(entries);

  return (
    <section
      aria-label={dict.txToast.regionLabel}
      className="pointer-events-none fixed inset-x-0 bottom-0 z-[60] px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:inset-x-auto sm:bottom-4 sm:right-4 sm:w-[22rem] sm:px-0 sm:pb-[env(safe-area-inset-bottom)]"
    >
      <ol aria-live="polite" aria-relevant="additions text" className="flex flex-col gap-2">
        {visible.map((tx) => (
          <TxToast key={tx.id} tx={tx} dict={dict} />
        ))}
      </ol>
    </section>
  );
}
