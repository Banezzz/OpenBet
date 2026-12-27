"use client";

import React from "react";
import { AlertTriangle, Plus, RefreshCw, Search } from "lucide-react";

import { formatTemplate } from "../../i18n";
import { useI18n } from "../Providers";
import {
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  StatusPill,
  useNavigateQuery,
} from "../ui";

export type ExplorerEmptyStateMode = "no-markets" | "filtered-empty" | "rpc-or-offline";
export type ExplorerEmptyStateFamily = "evm" | "solana";

export interface ExplorerEmptyStateProps {
  mode: ExplorerEmptyStateMode;
  family: ExplorerEmptyStateFamily;
  /** Active network or cluster name shown in cold-start guidance. */
  networkName?: string | null;
  /** Optional status pill text (e.g. localized "Not found"). */
  badgeLabel?: string | null;
  /** Human-readable summary of the active filter(s) for `filtered-empty`. */
  activeFilterSummary?: string | null;
  /** Specific RPC / deployment error description for `rpc-or-offline`. */
  errorMessage?: string | null;
  /** Overrides default create navigation (`?view=create` / `?family=solana&view=create`). */
  onCreateMarket?: () => void;
  /** Invoked when the user clicks "Clear filters" in `filtered-empty` mode. */
  onClearFilters?: () => void;
  /** Invoked when the user clicks "Retry" in `rpc-or-offline` mode. */
  onRetry?: () => void;
  /** Invoked when the user clicks "Open Settings" in `rpc-or-offline` mode. */
  onOpenSettings?: () => void;
  className?: string;
}

/**
 * Clicks the Header's Settings trigger button when no explicit settings handler
 * is supplied, without coupling to Header internal state.
 */
export function triggerHeaderSettingsOpen(settingsLabel: string): boolean {
  if (typeof document === "undefined") return false;
  const buttons = document.querySelectorAll<HTMLButtonElement>("header button[aria-label]");
  for (const button of buttons) {
    if (button.getAttribute("aria-label") === settingsLabel) {
      button.click();
      return true;
    }
  }
  return false;
}

function SettingsIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="h-4 w-4 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="8" cy="8" r="2.25" />
      <path d="M13.1 9.5a1.1 1.1 0 0 0 .22 1.21l.04.04a1.33 1.33 0 1 1-1.88 1.88l-.04-.04a1.1 1.1 0 0 0-1.21-.22 1.1 1.1 0 0 0-.67 1.01v.12a1.33 1.33 0 1 1-2.67 0v-.06a1.1 1.1 0 0 0-.72-1.01 1.1 1.1 0 0 0-1.21.22l-.04.04a1.33 1.33 0 1 1-1.88-1.88l.04-.04a1.1 1.1 0 0 0 .22-1.21 1.1 1.1 0 0 0-1.01-.67h-.12a1.33 1.33 0 1 1 0-2.67h.06a1.1 1.1 0 0 0 1.01-.72 1.1 1.1 0 0 0-.22-1.21l-.04-.04a1.33 1.33 0 1 1 1.88-1.88l.04.04a1.1 1.1 0 0 0 1.21.22h.05a1.1 1.1 0 0 0 .67-1.01v-.12a1.33 1.33 0 1 1 2.67 0v.06a1.1 1.1 0 0 0 .67 1.01 1.1 1.1 0 0 0 1.21-.22l.04-.04a1.33 1.33 0 1 1 1.88 1.88l-.04.04a1.1 1.1 0 0 0-.22 1.21v.05a1.1 1.1 0 0 0 1.01.67h.12a1.33 1.33 0 1 1 0 2.67h-.06a1.1 1.1 0 0 0-1.01.67Z" />
    </svg>
  );
}

function OnChainSparkIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      className="h-5 w-5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="10" cy="10" r="7.25" />
      <path d="M10 6.5v7M6.5 10h7" />
    </svg>
  );
}

/**
 * Stateless actionable empty-state surface for EVM and Solana market explorers.
 * Strictly free of `useState` hooks so positional SSR hook queues in explorers stay intact.
 */
export function ExplorerEmptyState({
  mode,
  family,
  networkName,
  badgeLabel,
  activeFilterSummary,
  errorMessage,
  onCreateMarket,
  onClearFilters,
  onRetry,
  onOpenSettings,
  className = "",
}: ExplorerEmptyStateProps) {
  const { dict } = useI18n();
  const navigateQuery = useNavigateQuery();
  const copy = dict.emptyState;

  const handleCreateMarket = () => {
    if (onCreateMarket) {
      onCreateMarket();
      return;
    }
    navigateQuery(family === "solana" ? "family=solana&view=create" : "view=create");
  };

  const handleOpenSettings = () => {
    if (onOpenSettings) {
      onOpenSettings();
      return;
    }
    triggerHeaderSettingsOpen(dict.nav.settings);
  };

  if (mode === "rpc-or-offline") {
    return (
      <section
        role="status"
        className={`rounded-2xl border border-[var(--no-border)] bg-[var(--no-soft)] px-4 py-8 text-center sm:px-8 sm:py-10 ${className}`}
      >
        <div className="mx-auto flex max-w-lg flex-col items-center gap-4">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--no-border)] bg-[var(--surface-elevated)] text-[var(--no-fg)]">
            <AlertTriangle aria-hidden className="h-5 w-5" />
          </div>
          <div className="space-y-1.5">
            <h2 className="text-base font-semibold tracking-tight text-[var(--fg)]">
              {copy.rpcOfflineTitle}
            </h2>
            {errorMessage ? (
              <p className="text-sm font-medium text-[var(--fg)]">{errorMessage}</p>
            ) : null}
            <p className="text-xs leading-relaxed text-[var(--muted)]">{copy.rpcOfflineHint}</p>
          </div>
          <div className="flex w-full flex-col items-stretch justify-center gap-2 sm:w-auto sm:flex-row sm:items-center">
            {onRetry ? (
              <button type="button" onClick={onRetry} className={PRIMARY_BUTTON_CLASS}>
                <RefreshCw aria-hidden className="h-4 w-4" />
                {dict.common.retry}
              </button>
            ) : null}
            <button
              type="button"
              onClick={handleOpenSettings}
              className={SECONDARY_BUTTON_CLASS}
            >
              <SettingsIcon />
              {copy.openSettingsAction}
            </button>
          </div>
        </div>
      </section>
    );
  }

  if (mode === "filtered-empty") {
    const filterText = activeFilterSummary?.trim() || dict.uiV2.allMarketsTab;
    return (
      <section
        className={`rounded-2xl border border-dashed border-[var(--border)] bg-[var(--surface-elevated)] px-4 py-8 text-center sm:px-8 sm:py-12 ${className}`}
      >
        <div className="mx-auto flex max-w-lg flex-col items-center gap-4">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--border)] bg-[var(--surface)] text-[var(--muted)]">
            <Search aria-hidden className="h-5 w-5" />
          </div>
          {badgeLabel ? <StatusPill tone="neutral">{badgeLabel}</StatusPill> : null}
          <div className="space-y-1.5">
            <h2 className="text-base font-semibold tracking-tight text-[var(--fg)]">
              {copy.filteredTitle}
            </h2>
            <p className="text-sm leading-relaxed text-[var(--muted)]">
              {formatTemplate(copy.filteredDescription, { filter: filterText })}
            </p>
          </div>
          {onClearFilters ? (
            <button type="button" onClick={onClearFilters} className={SECONDARY_BUTTON_CLASS}>
              {copy.clearFiltersAction}
            </button>
          ) : null}
        </div>
      </section>
    );
  }

  const trimmedNetwork = networkName?.trim();
  const title = trimmedNetwork
    ? formatTemplate(copy.noMarketsTitleWithNetwork, { network: trimmedNetwork })
    : copy.noMarketsTitle;
  const switchHint =
    family === "solana" ? copy.networkSwitchHintSolana : copy.networkSwitchHintEvm;

  return (
    <section
      className={`rounded-2xl border border-dashed border-[var(--border)] bg-[var(--surface-elevated)] px-4 py-8 text-center sm:px-8 sm:py-12 ${className}`}
    >
      <div className="mx-auto flex max-w-lg flex-col items-center gap-4">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--border)] bg-[var(--surface)] text-[var(--fg)]">
          <OnChainSparkIcon />
        </div>
        {badgeLabel ? <StatusPill tone="neutral">{badgeLabel}</StatusPill> : null}
        <div className="space-y-1.5">
          <h2 className="text-lg font-semibold tracking-tight text-[var(--fg)]">{title}</h2>
          <p className="text-sm leading-relaxed text-[var(--muted)]">
            {copy.noMarketsDescription}
          </p>
        </div>
        <div className="flex w-full flex-col items-stretch justify-center gap-2 sm:w-auto sm:flex-row sm:items-center">
          <button type="button" onClick={handleCreateMarket} className={PRIMARY_BUTTON_CLASS}>
            <Plus aria-hidden className="h-4 w-4" />
            {copy.createFirstAction}
          </button>
        </div>
        <p className="text-xs leading-relaxed text-[var(--muted)]">{switchHint}</p>
      </div>
    </section>
  );
}
