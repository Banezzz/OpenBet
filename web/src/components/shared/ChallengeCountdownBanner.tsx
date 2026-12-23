"use client";

import React from "react";

import { formatTemplate } from "../../i18n";
import { useI18n } from "../Providers";
import { formatUtcTimestamp, shortenAddress } from "../guards";
import { SMALL_BUTTON_CLASS, StatusPill } from "../ui";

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
 * Amber (crimson in the last hour) challenge window alert for optimistic proposals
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
      className={`space-y-4 rounded-2xl border p-5 text-[var(--fg)] ${
        urgent
          ? "border-[var(--no-border)] bg-[var(--no-soft)]"
          : "border-[var(--warn-border)] bg-[var(--warn-soft)]"
      } ${className}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="text-base font-semibold tracking-tight">{title}</p>
          <p className="text-sm leading-relaxed">{description}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {urgent ? (
            <StatusPill tone="no">{dict.challengeAlert.urgentBadge}</StatusPill>
          ) : null}
          <span
            className={`font-mono-tabular text-xl font-semibold tracking-tight ${
              urgent ? "text-[var(--no-fg)]" : "text-[var(--warn-fg)]"
            }`}
          >
            {formatRemaining(remaining)}
          </span>
        </div>
      </div>

      <dl
        className={`grid gap-3 border-t pt-4 text-xs sm:grid-cols-2 ${
          urgent ? "border-[var(--no-border)]" : "border-[var(--warn-border)]"
        }`}
      >
        {variant === "optimistic" ? (
          <>
            <div className="min-w-0">
              <dt className="font-medium text-[var(--muted)]">
                {dict.resolvers.optimisticBond.proposedOutcomeLabel}
              </dt>
              <dd className="mt-0.5 break-all font-mono-tabular">
                {proposedOutcome !== undefined
                  ? proposedOutcomeLabel
                    ? `${proposedOutcome} · ${proposedOutcomeLabel}`
                    : proposedOutcome.toString()
                  : dict.common.none}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="font-medium text-[var(--muted)]">{dict.order.makerLabel}</dt>
              <dd className="mt-0.5 break-all font-mono-tabular">
                {proposer ? shortenAddress(proposer) : dict.common.none}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="font-medium text-[var(--muted)]">
                {dict.resolvers.optimisticBond.challengeWindow}
              </dt>
              <dd className="mt-0.5 break-all font-mono-tabular">
                {challengeDeadline !== undefined && challengeDeadline !== null
                  ? `${formatUtcTimestamp(challengeDeadline)} · ${challengeDeadline.toString()}`
                  : dict.common.none}
              </dd>
            </div>
          </>
        ) : (
          <>
            <div className="min-w-0">
              <dt className="font-medium text-[var(--muted)]">{dict.common.expiry}</dt>
              <dd className="mt-0.5 break-all font-mono-tabular">
                {expiry !== undefined && expiry !== null
                  ? `${formatUtcTimestamp(expiry)} · ${expiry.toString()}`
                  : dict.common.none}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="font-medium text-[var(--muted)]">
                {dict.resolvers.chainlinkPrice.touchChallengeWindowLabel}
              </dt>
              <dd className="mt-0.5 break-all font-mono-tabular">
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
              className={SMALL_BUTTON_CLASS}
            >
              {dict.challengeAlert.action}
            </a>
          ) : (
            <button
              type="button"
              onClick={onAction}
              className={SMALL_BUTTON_CLASS}
            >
              {dict.challengeAlert.action}
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}
