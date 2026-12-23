"use client";

import React from "react";

import type { CompanionSseStatus } from "../../lib/companion-sse";
import { buildSocialShareUrl, stripInviteSecretsFromQuery } from "../../lib/links";
import { useI18n } from "../Providers";
import {
  buildShareUrl,
  Card,
  CopyButton,
  PRIMARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  StatusPill,
} from "../ui";

export interface LiveSyncBadgeProps {
  status: CompanionSseStatus;
  className?: string;
}

export function LiveSyncBadge({ status, className = "" }: LiveSyncBadgeProps) {
  const { dict } = useI18n();
  const label =
    status === "connected"
      ? dict.liveSync.live
      : status === "reconnecting"
        ? dict.liveSync.reconnecting
        : status === "polling-fallback"
          ? dict.liveSync.pollingFallback
          : dict.liveSync.disabled;
  return (
    <span
      title={dict.liveSync.label}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
        status === "connected"
          ? "border-[var(--yes-border)] bg-[var(--yes-soft)] text-[var(--yes-fg)]"
          : "border-[var(--border)] bg-[var(--surface)] text-[var(--muted)]"
      } ${className}`}
    >
      <span
        aria-hidden
        className={`inline-block h-1.5 w-1.5 rounded-full ${
          status === "connected"
            ? "animate-pulse bg-[var(--yes)]"
            : status === "reconnecting"
              ? "bg-[var(--warn)]"
              : "bg-[var(--muted)]"
        }`}
      />
      <span>{label}</span>
    </span>
  );
}

export interface ShareLinkCardProps {
  query: string;
  companionUrl?: string | null;
  syncStatus?: CompanionSseStatus;
  className?: string;
}

export function ShareLinkCard({
  query,
  companionUrl,
  syncStatus = "disabled",
  className = "",
}: ShareLinkCardProps) {
  const { dict } = useI18n();
  const cleanQuery = query.replace(/^\?/, "");
  const canonicalUrl = buildShareUrl(cleanQuery);
  const baseCompanion =
    typeof companionUrl === "string" ? companionUrl.trim().replace(/\/+$/, "") : "";
  let socialUrl: string | null = null;
  let ogUrl: string | null = null;
  if (baseCompanion) {
    try {
      socialUrl = buildSocialShareUrl(baseCompanion, cleanQuery);
      const sanitizedQuery = stripInviteSecretsFromQuery(cleanQuery);
      ogUrl = sanitizedQuery
        ? `${baseCompanion}/v1/og.png?${sanitizedQuery}`
        : `${baseCompanion}/v1/og.png`;
    } catch {
      socialUrl = null;
      ogUrl = null;
    }
  }

  return (
    <Card
      className={className}
      title={dict.socialShare.title}
      badge={<LiveSyncBadge status={syncStatus} />}
    >
      <div className="space-y-5">
        <div className="space-y-3">
          <p className="text-[13px] font-medium">{dict.nav.joinByLink}</p>
          {/* E2E parses this paragraph's full text as a URL: keep it the only child. */}
          <p className="break-all rounded-xl border border-dashed border-[var(--border)] bg-[var(--surface)] px-3.5 py-3 font-mono-tabular text-xs leading-relaxed">
            {canonicalUrl}
          </p>
          <CopyButton value={canonicalUrl} label={dict.common.copy} className={PRIMARY_BUTTON_CLASS} />
        </div>

        {socialUrl && ogUrl ? (
          <div className="space-y-3 border-t border-dashed border-[var(--border)] pt-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CopyButton
                value={socialUrl}
                label={dict.socialShare.copyPreviewLink}
                className={SMALL_BUTTON_CLASS}
              />
              <StatusPill>OG PNG</StatusPill>
            </div>
            <p className="break-all font-mono-tabular text-xs leading-relaxed text-[var(--muted)]">
              {socialUrl}
            </p>
            <details className="group rounded-xl border border-[var(--border)] bg-[var(--surface)]">
              <summary className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium">
                <span>{dict.socialShare.ogCardPreview}</span>
                <svg
                  aria-hidden="true"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  className="h-3.5 w-3.5 text-[var(--muted)] transition-transform group-open:rotate-180"
                >
                  <path d="m4 6 4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </summary>
              <div className="space-y-2 px-3.5 pb-3.5">
                <a href={ogUrl} target="_blank" rel="noreferrer" className="block">
                  <img
                    src={ogUrl}
                    alt={dict.socialShare.ogCardPreview}
                    loading="lazy"
                    className="aspect-[1200/630] w-full rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] object-cover"
                  />
                </a>
                <p className="break-all font-mono-tabular text-[10px] text-[var(--muted)]">{ogUrl}</p>
              </div>
            </details>
            <p className="text-xs leading-relaxed text-[var(--muted)]">
              {dict.socialShare.privacyNote}
            </p>
          </div>
        ) : null}
      </div>
    </Card>
  );
}
