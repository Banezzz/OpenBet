"use client";

import React, { useEffect, type ReactNode } from "react";
import { ArrowRight } from "lucide-react";

import { formatTemplate, type TranslationDictionary } from "../../i18n";
import { recordMarketLanding } from "../../lib/ux-metrics";
import {
  deriveMarketRole,
  type MarketRoleInput,
  type MarketRoleJumpTarget,
  type MarketRoleResult,
} from "../../lib/market-role";
import { useI18n } from "../Providers";
import { SMALL_BUTTON_CLASS, StatusPill } from "../ui";

export interface RoleContextBannerProps {
  input: MarketRoleInput;
  /** Optional custom DOM anchor IDs for smooth-scroll jumps. */
  targetIds?: Partial<Record<Exclude<MarketRoleJumpTarget, null>, string>>;
  className?: string;
}

const DEFAULT_TARGET_IDS: Record<Exclude<MarketRoleJumpTarget, null>, string> = {
  slip: "market-slip",
  claim: "market-claim",
  resolve: "resolve",
  share: "market-share",
  timeout: "market-timeout",
};

function scrollToTarget(targetId: string): void {
  if (typeof document === "undefined") return;
  const el = document.getElementById(targetId);
  if (!el) return;
  const reduceMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
}

function buildRoleSentence(
  result: MarketRoleResult,
  input: MarketRoleInput,
  dict: TranslationDictionary,
): { badge: string; message: string; jumpLabel: string | null } {
  const rb = dict.roleBanner;
  switch (result.role) {
    case "claimableWinner":
      return {
        badge: rb.badges.claimableWinner,
        message: result.payoutDisplay
          ? formatTemplate(rb.messages.claimableWinnerWithAmount, {
              payout: result.payoutDisplay,
            })
          : rb.messages.claimableWinner,
        jumpLabel: rb.jumps.claim,
      };
    case "claimableRefund":
      return {
        badge: rb.badges.claimableRefund,
        message: result.payoutDisplay
          ? formatTemplate(rb.messages.claimableRefundWithAmount, {
              payout: result.payoutDisplay,
            })
          : rb.messages.claimableRefund,
        jumpLabel: rb.jumps.claim,
      };
    case "witnessDue":
      return {
        badge: rb.badges.witnessDue,
        message: rb.messages.witnessDue,
        jumpLabel: rb.jumps.resolve,
      };
    case "invitedTaker":
      return {
        badge: rb.badges.invitedTaker,
        message:
          result.stakeDisplay && result.payoutDisplay
            ? formatTemplate(rb.messages.invitedTakerWithAmounts, {
                stake: result.stakeDisplay,
                payout: result.payoutDisplay,
              })
            : rb.messages.invitedTaker,
        jumpLabel: rb.jumps.slip,
      };
    case "openChallenger":
      return {
        badge: rb.badges.openChallenger,
        message:
          input.kind === "core" && result.stakeDisplay && result.payoutDisplay
            ? formatTemplate(rb.messages.openChallengerCoreWithAmounts, {
                stake: result.stakeDisplay,
                payout: result.payoutDisplay,
              })
            : input.kind === "pool"
              ? rb.messages.openChallengerPool
              : input.kind === "order"
                ? rb.messages.openChallengerOrder
                : rb.messages.openChallenger,
        jumpLabel: rb.jumps.slip,
      };
    case "makerWaiting":
      return {
        badge: rb.badges.makerWaiting,
        message:
          input.kind === "order"
            ? rb.messages.makerWaitingOrder
            : rb.messages.makerWaitingCore,
        jumpLabel: rb.jumps.share,
      };
    case "lockedParticipant":
      return {
        badge: rb.badges.lockedParticipant,
        message: rb.messages.lockedParticipant,
        jumpLabel: null,
      };
    case "resolvableNow":
      return {
        badge: rb.badges.resolvableNow,
        message: rb.messages.resolvableNow,
        jumpLabel: rb.jumps.resolve,
      };
    case "timeoutVoidable":
      return {
        badge: rb.badges.timeoutVoidable,
        message: rb.messages.timeoutVoidable,
        jumpLabel: rb.jumps.timeout,
      };
    case "spectator":
    default:
      return {
        badge: rb.badges.spectator,
        message:
          input.status === "resolved"
            ? rb.messages.spectatorResolved
            : input.status === "cancelled"
              ? rb.messages.spectatorCancelled
              : rb.messages.spectator,
        jumpLabel: null,
      };
  }
}

/**
 * Calm monochrome contextual card translating the current market phase and
 * viewer relationship into one plain human sentence with an optional jump CTA.
 * Stateless so it never touches SSR `useState` / `useRef` hook queues.
 */
export function RoleContextBanner({
  input,
  targetIds,
  className = "",
}: RoleContextBannerProps) {
  const { dict } = useI18n();
  useEffect(() => {
    const viaDeepLink =
      typeof window !== "undefined" &&
      typeof document !== "undefined" &&
      (!document.referrer || !document.referrer.startsWith(window.location.origin));
    recordMarketLanding(input.kind, viaDeepLink);
  }, [input.kind]);
  const result = deriveMarketRole(input);
  const { badge, message, jumpLabel } = buildRoleSentence(result, input, dict);

  const resolvedTargetId =
    result.jumpTarget !== null
      ? (targetIds?.[result.jumpTarget] ?? DEFAULT_TARGET_IDS[result.jumpTarget])
      : null;

  return (
    <section
      data-role-banner={result.role}
      aria-label={badge}
      className={`flex flex-col gap-3 rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] px-4 py-3.5 shadow-[0_1px_2px_rgba(0,0,0,0.03)] sm:flex-row sm:items-center sm:justify-between ${className}`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
        <StatusPill tone={result.tone}>{badge}</StatusPill>
        <p className="min-w-0 text-sm leading-relaxed text-[var(--fg)]">{message}</p>
      </div>
      {jumpLabel && resolvedTargetId ? (
        <button
          type="button"
          onClick={() => scrollToTarget(resolvedTargetId)}
          className={`${SMALL_BUTTON_CLASS} shrink-0 self-start sm:self-center`}
        >
          <span>{jumpLabel}</span>
          <ArrowRight aria-hidden className="h-3.5 w-3.5" />
        </button>
      ) : null}
    </section>
  );
}

/**
 * Collapses future resolution tools/rules inside a `<details>` element ONLY
 * when `collapsed` is strictly true (e.g. pre-lock Core bet or pre-close Pool
 * / Order where resolution cannot happen yet). In every active resolution or
 * post-resolution state, renders `children` directly so all controls stay open.
 */
export function ResolutionRulesDisclosure({
  collapsed,
  summary,
  children,
}: {
  collapsed: boolean;
  summary?: string;
  children: ReactNode;
}) {
  const { dict } = useI18n();
  if (!children) return null;
  if (!collapsed) return <>{children}</>;
  return (
    <details className="group rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)]">
      <summary className="flex cursor-pointer items-center justify-between gap-3 px-5 py-3.5 text-sm font-medium text-[var(--fg)]">
        <span>{summary ?? dict.roleBanner.resolutionToolsSummary}</span>
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          className="h-4 w-4 shrink-0 text-[var(--muted)] transition-transform group-open:rotate-180"
        >
          <path d="m4 6 4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </summary>
      <div className="space-y-4 border-t border-[var(--border-subtle)] p-4">{children}</div>
    </details>
  );
}
