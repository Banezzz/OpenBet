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
      className={`inline-flex items-center gap-1.5 border border-[var(--border)] px-2 py-0.5 text-xs font-medium uppercase tracking-wide text-[var(--muted)] ${className}`}
    >
      <span
        aria-hidden
        className={`inline-block h-1.5 w-1.5 ${
          status === "connected" ? "bg-[var(--fg)]" : "bg-[var(--muted)]"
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
      <div className="space-y-4">
        <div className="space-y-1">
          <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
            {dict.nav.joinByLink}
          </p>
          <p className="break-all border border-[var(--border)] bg-[var(--surface)] p-2 font-mono-tabular text-xs">
            {canonicalUrl}
          </p>
          <div className="flex flex-wrap gap-2">
            <CopyButton value={canonicalUrl} label={dict.common.copy} className={PRIMARY_BUTTON_CLASS} />
          </div>
        </div>

        {socialUrl && ogUrl ? (
          <div className="space-y-2 border-t border-[var(--border)] pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                {dict.socialShare.ogCardPreview}
              </p>
              <StatusPill>OG PNG</StatusPill>
            </div>
            <p className="break-all border border-[var(--border)] bg-[var(--surface)] p-2 font-mono-tabular text-xs">
              {socialUrl}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <CopyButton
                value={socialUrl}
                label={dict.socialShare.copyPreviewLink}
                className={SMALL_BUTTON_CLASS}
              />
              <a
                href={ogUrl}
                target="_blank"
                rel="noreferrer"
                className={SMALL_BUTTON_CLASS}
              >
                {dict.socialShare.ogCardPreview}
              </a>
            </div>
            <p className="break-all font-mono-tabular text-[10px] text-[var(--muted)]">
              {ogUrl}
            </p>
            <p className="text-xs text-[var(--muted)]">{dict.socialShare.privacyNote}</p>
          </div>
        ) : null}
      </div>
    </Card>
  );
}
