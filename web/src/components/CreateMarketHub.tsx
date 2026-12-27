"use client";

import React, { useEffect } from "react";

import { getSupportedChain } from "../config/chains";
import { recordCreationStart } from "../lib/ux-metrics";
import { useDeploymentOverride, useI18n, useSolana, type ChainFamily } from "./Providers";
import { StatusPill, useNavigateQuery } from "./ui";

export type CreationDeskKind = "core" | "pool" | "order";

const FOCUS_CLASS =
  "outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-strong)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg)]";

const CARD_ICONS: Record<CreationDeskKind, readonly string[]> = {
  core: [
    "M8 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
    "M16 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
    "M3 19a5 5 0 0 1 10 0",
    "M11 19a5 5 0 0 1 10 0",
  ],
  pool: [
    "M12 3 3 8l9 5 9-5-9-5Z",
    "m3 12.5 9 5 9-5",
    "m3 17 9 5 9-5",
  ],
  order: [
    "M4 7h10",
    "M18 7h2",
    "M14 5v4",
    "M4 12h4",
    "M12 12h8",
    "M8 10v4",
    "M4 17h12",
    "M20 17h0",
    "M16 15v4",
  ],
};

function deskQuery(family: ChainFamily, kind: CreationDeskKind): string {
  return family === "solana" ? `family=solana&view=${kind}` : `view=${kind}`;
}

/**
 * Compact 3-pill mode switcher mounted at the top of all 6 creation desks.
 * Stateless by design so SSR positional `useState` queues remain unaffected.
 */
export function DeskModeSwitcher({
  family,
  active,
}: {
  family: ChainFamily;
  active: CreationDeskKind;
}) {
  const { dict } = useI18n();
  const navigateQuery = useNavigateQuery();
  useEffect(() => {
    recordCreationStart(active);
  }, [active]);
  const items: ReadonlyArray<{ kind: CreationDeskKind; label: string }> = [
    { kind: "core", label: dict.createHub.core.shortLabel },
    { kind: "pool", label: dict.createHub.pool.shortLabel },
    { kind: "order", label: dict.createHub.order.shortLabel },
  ];

  return (
    <div
      role="group"
      aria-label={dict.createHub.switcherLabel}
      className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] p-1"
    >
      {items.map((item) => {
        const isCurrent = item.kind === active;
        return (
          <button
            key={item.kind}
            type="button"
            aria-current={isCurrent ? "page" : undefined}
            onClick={() => navigateQuery(deskQuery(family, item.kind))}
            className={`rounded-full px-3.5 py-1 text-xs font-medium transition ${FOCUS_CLASS} ${
              isCurrent
                ? "bg-[var(--surface-elevated)] text-[var(--fg)] shadow-[0_1px_2px_rgba(0,0,0,0.12)] dark:bg-[var(--border)]"
                : "text-[var(--muted)] hover:text-[var(--fg)]"
            }`}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Unified 3-card market creation hub tailored to the active chain family
 * (`?view=create` for EVM, `?family=solana&view=create` for Solana).
 */
export function CreateMarketHub({ family }: { family?: ChainFamily }) {
  const { dict } = useI18n();
  const { activeChainId } = useDeploymentOverride();
  const { activeCluster, chainFamily } = useSolana();
  const navigateQuery = useNavigateQuery();

  const resolvedFamily: ChainFamily = family ?? chainFamily;
  const networkLabel =
    resolvedFamily === "solana"
      ? `${dict.family.solana} · ${dict.solana.clusters[activeCluster]}`
      : `${dict.family.evm} · ${getSupportedChain(activeChainId)?.name ?? `#${activeChainId}`}`;

  const cards: ReadonlyArray<{
    kind: CreationDeskKind;
    copy: typeof dict.createHub.core;
  }> = [
    { kind: "core", copy: dict.createHub.core },
    { kind: "pool", copy: dict.createHub.pool },
    { kind: "order", copy: dict.createHub.order },
  ];

  return (
    <section className="space-y-6">
      <div className="space-y-3">
        <StatusPill>{networkLabel}</StatusPill>
        <h1 className="text-3xl font-semibold tracking-tight">{dict.createHub.title}</h1>
        <p className="max-w-2xl text-base leading-relaxed text-[var(--muted)]">
          {dict.createHub.subtitle}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {cards.map(({ kind, copy }) => (
          <button
            key={kind}
            type="button"
            onClick={() => navigateQuery(deskQuery(resolvedFamily, kind))}
            className={`group flex h-full min-w-0 flex-col justify-between gap-5 rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] p-5 text-left shadow-[0_1px_3px_rgba(0,0,0,0.04)] transition hover:border-[var(--border-strong)] hover:shadow-[0_6px_20px_rgba(0,0,0,0.08)] active:scale-[0.995] ${FOCUS_CLASS}`}
          >
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--border)] bg-[var(--surface)] text-[var(--fg)] transition group-hover:border-[var(--accent)] group-hover:bg-[var(--accent)] group-hover:text-[var(--accent-fg)]">
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-5 w-5"
                  >
                    {CARD_ICONS[kind].map((d) => (
                      <path key={d} d={d} />
                    ))}
                  </svg>
                </span>
                <span className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--muted)]">
                  {copy.badge}
                </span>
              </div>

              <div className="space-y-1.5">
                <h2 className="break-words text-lg font-semibold tracking-tight">{copy.title}</h2>
                <p className="text-sm leading-relaxed text-[var(--muted)]">{copy.description}</p>
              </div>

              <ul className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3 text-xs leading-relaxed text-[var(--muted)]">
                {[copy.bullet1, copy.bullet2, copy.bullet3].map((bullet) => (
                  <li key={bullet} className="flex items-start gap-2">
                    <span
                      aria-hidden="true"
                      className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--border-strong)]"
                    />
                    <span className="min-w-0 break-words">{bullet}</span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3 text-sm font-semibold text-[var(--fg)]">
              <span className="truncate">{copy.cta}</span>
              <span
                aria-hidden="true"
                className="shrink-0 text-[var(--muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--fg)]"
              >
                →
              </span>
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}
