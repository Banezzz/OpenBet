"use client";

import { useEffect, useMemo, type MouseEvent } from "react";
import { ArrowRight, Bell } from "lucide-react";
import { useAccount } from "wagmi";

import { formatTemplate } from "../i18n";
import type { ActionCenterCategory } from "../lib/action-center";
import { buildEvmActionCenterRows, buildSolanaActionCenterRows, type ActionCenterRowView } from "./portfolio/action-center-rows";
import { useEvmPortfolioSnapshot } from "./portfolio/evm-portfolio";
import { useI18n, useSolana } from "./Providers";
import { useSolanaPortfolioSnapshot } from "./solana/solana-portfolio-data";
import { Spinner, useNavigateQuery } from "./ui";

export interface ActionCenterProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const FOCUS_CLASS =
  "outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-strong)]";

const CATEGORY_DOT_CLASS: Record<ActionCenterCategory, string> = {
  claim: "bg-[var(--yes)]",
  invite: "bg-[var(--fg)]",
  vote: "bg-[var(--warn)]",
  resolve: "bg-[var(--warn)]",
  timeoutVoid: "bg-[var(--muted)]",
};

/** Header badge for EVM duties of the connected account on the active chain. */
export function EvmActionCenter({ open, onOpenChange }: ActionCenterProps) {
  const { dict } = useI18n();
  const { address } = useAccount();
  const state = useEvmPortfolioSnapshot({
    enabled: Boolean(address),
    mode: "join",
    withMarketTokens: false,
  });
  const { refresh } = state;
  useEffect(() => {
    if (open) refresh();
    // Reload when the menu opens; `refresh` changes identity every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const rows = useMemo(
    () => buildEvmActionCenterRows(state.snapshot, state.chainId, dict),
    [state.snapshot, state.chainId, dict],
  );
  if (!address) return null;
  return (
    <ActionCenterMenu
      open={open}
      onOpenChange={onOpenChange}
      rows={rows}
      isLoading={state.isLoading}
      loadError={state.loadError}
      portfolioQuery="view=portfolio"
    />
  );
}

/** Header badge for Solana duties of the connected wallet on the active cluster. */
export function SolanaActionCenter({ open, onOpenChange }: ActionCenterProps) {
  const { dict } = useI18n();
  const { activeCluster, solanaWallet } = useSolana();
  const state = useSolanaPortfolioSnapshot({
    enabled: Boolean(solanaWallet?.publicKey),
    mode: "join",
    withMintBackfill: false,
  });
  const { refresh, walletPublicKey } = state;
  useEffect(() => {
    if (open) refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const rows = useMemo(
    () => buildSolanaActionCenterRows(state.snapshot, activeCluster, state.programId, dict),
    [state.snapshot, activeCluster, state.programId, dict],
  );
  if (!walletPublicKey) return null;
  return (
    <ActionCenterMenu
      open={open}
      onOpenChange={onOpenChange}
      rows={rows}
      isLoading={state.isLoading}
      loadError={state.loadError}
      portfolioQuery="family=solana&view=portfolio"
    />
  );
}

function ActionCenterMenu({
  open,
  onOpenChange,
  rows,
  isLoading,
  loadError,
  portfolioQuery,
}: ActionCenterProps & {
  rows: readonly ActionCenterRowView[];
  isLoading: boolean;
  loadError: boolean;
  portfolioQuery: string;
}) {
  const { dict } = useI18n();
  const navigateQuery = useNavigateQuery();
  const count = rows.length;
  const go = (event: MouseEvent<HTMLAnchorElement>, query: string) => {
    // Plain clicks stay in the SPA; modified clicks open the deep link natively.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    onOpenChange(false);
    navigateQuery(query);
  };
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="true"
        aria-label={
          count > 0
            ? formatTemplate(dict.actionCenter.triggerLabel, { count })
            : dict.actionCenter.label
        }
        title={dict.actionCenter.label}
        onClick={() => onOpenChange(!open)}
        className={`relative shrink-0 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] p-2 text-[var(--muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--fg)] ${FOCUS_CLASS}`}
      >
        <Bell aria-hidden className="h-4 w-4" />
        {count > 0 ? (
          <span
            aria-hidden
            className="absolute -right-1 -top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--accent)] px-1 font-mono-tabular text-[10px] font-semibold leading-none text-[var(--accent-fg)] ring-2 ring-[var(--bg)]"
          >
            {count > 99 ? "99+" : count}
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="absolute top-full z-50 mt-2 rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] p-3 shadow-[0_12px_32px_rgba(0,0,0,0.16)] max-sm:inset-x-4 max-sm:w-auto sm:right-0 sm:w-80 sm:max-w-[calc(100vw-2rem)]">
          <div className="flex items-center justify-between gap-2 px-1 pb-2">
            <span className="text-sm font-semibold">{dict.actionCenter.title}</span>
            {isLoading ? <Spinner className="text-[var(--muted)]" /> : null}
          </div>
          {count === 0 ? (
            <div className="px-1 py-3 text-xs leading-relaxed text-[var(--muted)]">
              {loadError
                ? dict.actionCenter.loadError
                : isLoading
                  ? dict.actionCenter.loading
                  : dict.actionCenter.empty}
            </div>
          ) : (
            <ul className="max-h-[min(60vh,24rem)] space-y-1.5 overflow-y-auto">
              {rows.map((row) => (
                <li key={row.id}>
                  <a
                    href={`?${row.query}`}
                    onClick={(event) => go(event, row.query)}
                    className={`group flex items-center justify-between gap-3 rounded-xl border border-[var(--border)] px-3 py-2.5 transition hover:border-[var(--border-strong)] hover:bg-[var(--surface)] ${FOCUS_CLASS}`}
                  >
                    <span className="min-w-0 space-y-1">
                      <span className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-wide text-[var(--muted)]">
                        <span
                          aria-hidden
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${CATEGORY_DOT_CLASS[row.category]}`}
                        />
                        {dict.actionCenter.categories[row.category]}
                      </span>
                      <span className="block truncate font-mono-tabular text-sm font-semibold">
                        {row.title}
                      </span>
                      <span className="block truncate text-xs text-[var(--muted)]">
                        {row.detail}
                      </span>
                    </span>
                    <ArrowRight
                      aria-hidden
                      className="h-4 w-4 shrink-0 text-[var(--muted)] transition group-hover:translate-x-0.5 group-hover:text-[var(--fg)]"
                    />
                  </a>
                </li>
              ))}
            </ul>
          )}
          <a
            href={`?${portfolioQuery}`}
            onClick={(event) => go(event, portfolioQuery)}
            className={`mt-2 flex w-full items-center justify-center rounded-xl px-3 py-2 text-xs font-medium text-[var(--muted)] transition hover:bg-[var(--surface)] hover:text-[var(--fg)] ${FOCUS_CLASS}`}
          >
            {dict.actionCenter.openPortfolio}
          </a>
        </div>
      ) : null}
    </>
  );
}
