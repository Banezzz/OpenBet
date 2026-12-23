"use client";

import React from "react";

import { formatTemplate } from "../../i18n";
import { useI18n } from "../Providers";
import { formatUtcTimestamp, shortenAddress } from "../guards";

export interface ChallengeCountdownBannerProps {
  variant: "optimistic" | "touch";
  now: bigint | null;
  /** OptimisticBond proposal status (1 = PROPOSED). */
  proposalStatus?: number;
  proposedOutcome?: number;
  proposedOutcomeLabel?: string;
  proposer?: string | null;
  challengeDeadline?: bigint | null;
  /** Set for touch-price markets (Chainlink/Pyth). */
  expiry?: bigint | null;
  touchChallengeWindow?: bigint | null;
  actionHref?: string;
  onAction?: () => void;
  className?: string;
}

function formatRemaining(totalSeconds: bigint): string {
  const seconds = totalSeconds > 0n ? totalSeconds : 0n;
  const days = seconds / 86_400n;
  const hours = (seconds % 86_400n) / 3_600n;
  const minutes = (seconds % 3_600n) / 60n;
  const secs = seconds % 60n;
  const pad = (value: bigint) => value.toString().padStart(2, "0");
  if (days > 0n) {
    return `${days.toString()}d ${pad(hours)}h ${pad(minutes)}m ${pad(secs)}s`;
  }
  if (hours > 0n) {
    return `${hours.toString()}h ${pad(minutes)}m ${pad(secs)}s`;
  }
  if (minutes > 0n) {
    return `${minutes.toString()}m ${pad(secs)}s`;
  }
  return `${secs.toString()}s`;
}

/**
 * High-contrast monochrome challenge window alert for optimistic proposals
 * (PROPOSED and now <= challengeDeadline) and post-expiry touch-price windows.
 */
export function ChallengeCountdownBanner({
  variant,
  now,
  proposalStatus,
  proposedOutcome,
  proposedOutcomeLabel,
  proposer,
  challengeDeadline,
  expiry,
  touchChallengeWindow,
  actionHref,
  onAction,
  className = "",
}: ChallengeCountdownBannerProps) {
  const { dict } = useI18n();
  if (now === null) return null;

  let remaining: bigint;
  let urgent: boolean;
  let title: string;
  let description: string;

  if (variant === "optimistic") {
    if (
      proposalStatus !== undefined &&
      proposalStatus !== 1
    ) {
      return null;
    }
    if (challengeDeadline === undefined || challengeDeadline === null) return null;
    if (now > challengeDeadline) return null;
    remaining = challengeDeadline - now;
    urgent = remaining <= 3600n;
    title = dict.challengeAlert.optimisticTitle;
    description = formatTemplate(dict.challengeAlert.optimisticDescription, {
      remaining: formatRemaining(remaining),
    });
  } else {
    if (
      expiry === undefined ||
      expiry === null ||
      touchChallengeWindow === undefined ||
      touchChallengeWindow === null ||
      touchChallengeWindow <= 0n
    ) {
      return null;
    }
    const unlockAt = expiry + touchChallengeWindow;
    if (now < expiry || now >= unlockAt) return null;
    remaining = unlockAt - now;
    urgent = remaining <= 3600n;
    title = dict.challengeAlert.touchTitle;
    description = formatTemplate(dict.challengeAlert.touchDescription, {
      remaining: formatRemaining(remaining),
    });
  }

  const unlockAt =
    variant === "touch" &&
    expiry !== undefined &&
    expiry !== null &&
    touchChallengeWindow !== undefined &&
    touchChallengeWindow !== null
      ? expiry + touchChallengeWindow
      : null;

  return (
    <div
      role="alert"
      className={`space-y-3 border-2 border-[var(--accent)] bg-[var(--accent)] p-4 text-[var(--accent-fg)] ${className}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-semibold uppercase tracking-wide">{title}</p>
          <p className="text-sm">{description}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {urgent ? (
            <span className="border border-[var(--accent-fg)] bg-[var(--accent-fg)] px-2 py-0.5 text-xs font-semibold uppercase tracking-wide text-[var(--accent)]">
              {dict.challengeAlert.urgentBadge}
            </span>
          ) : null}
          <span className="font-mono-tabular text-sm font-semibold">
            {formatRemaining(remaining)}
          </span>
        </div>
      </div>

      <dl className="grid gap-2 border-t border-current pt-3 text-xs sm:grid-cols-2">
        {variant === "optimistic" ? (
          <>
            <div className="min-w-0">
              <dt className="font-medium uppercase tracking-wide">
                {dict.resolvers.optimisticBond.proposedOutcomeLabel}
              </dt>
              <dd className="break-all font-mono-tabular">
                {proposedOutcome !== undefined
                  ? proposedOutcomeLabel
                    ? `${proposedOutcome} · ${proposedOutcomeLabel}`
                    : proposedOutcome.toString()
                  : dict.common.none}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="font-medium uppercase tracking-wide">{dict.order.makerLabel}</dt>
              <dd className="break-all font-mono-tabular">
                {proposer ? shortenAddress(proposer) : dict.common.none}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="font-medium uppercase tracking-wide">
                {dict.resolvers.optimisticBond.challengeWindow}
              </dt>
              <dd className="break-all font-mono-tabular">
                {challengeDeadline !== undefined && challengeDeadline !== null
                  ? `${formatUtcTimestamp(challengeDeadline)} · ${challengeDeadline.toString()}`
                  : dict.common.none}
              </dd>
            </div>
          </>
        ) : (
          <>
            <div className="min-w-0">
              <dt className="font-medium uppercase tracking-wide">{dict.common.expiry}</dt>
              <dd className="break-all font-mono-tabular">
                {expiry !== undefined && expiry !== null
                  ? `${formatUtcTimestamp(expiry)} · ${expiry.toString()}`
                  : dict.common.none}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="font-medium uppercase tracking-wide">
                {dict.resolvers.chainlinkPrice.touchChallengeWindowLabel}
              </dt>
              <dd className="break-all font-mono-tabular">
                {unlockAt !== null
                  ? `${formatUtcTimestamp(unlockAt)} · ${unlockAt.toString()}`
                  : dict.common.none}
              </dd>
            </div>
            <div className="sm:col-span-2">
              <p>{dict.errors.TouchChallengeWindowActive}</p>
            </div>
          </>
        )}
      </dl>

      {actionHref || onAction ? (
        <div>
          {actionHref ? (
            <a
              href={actionHref}
              className="inline-flex items-center border border-[var(--accent-fg)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--accent-fg)] hover:text-[var(--accent)]"
            >
              {dict.challengeAlert.action}
            </a>
          ) : (
            <button
              type="button"
              onClick={onAction}
              className="inline-flex items-center border border-[var(--accent-fg)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--accent-fg)] hover:text-[var(--accent)]"
            >
              {dict.challengeAlert.action}
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}
