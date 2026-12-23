"use client";

import React, { type ReactNode } from "react";

import {
  computeIpfsRawCidV1,
  encodeCanonicalTermsBytes,
  type TermsEnvelopeV1,
  type TermsVerificationStatus,
} from "../../lib";
import { useI18n } from "../Providers";
import {
  Card,
  CopyButton,
  DataRow,
  Field,
  INPUT_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
  StatusPill,
  type StatusPillTone,
} from "../ui";

export interface TermsVerificationCardProps {
  termsHash: `0x${string}` | string;
  status: TermsVerificationStatus;
  envelope: TermsEnvelopeV1 | null;
  /** Optional custom description; defaults to the localized verification description. */
  description?: string | null;
  recoverySource?: "cache" | "companion" | "ipfs" | null;
  cid?: string | null;
  hideOutcomes?: boolean;
  showManualInput?: boolean;
  manualPayload?: string;
  onManualPayloadChange?: (value: string) => void;
  onClearManualPayload?: () => void;
  /** Label of the manual payload input; defaults to `dict.terms.payloadLabel`. */
  payloadFieldLabel?: string;
  companionUrl?: string | null;
  canPublish?: boolean;
  publishing?: boolean;
  publishMessage?: string | null;
  publishError?: string | null;
  onPublish?: () => void | Promise<void>;
  title?: ReactNode;
  className?: string;
}

const STATUS_TONE: Record<TermsVerificationStatus, StatusPillTone> = {
  verified: "yes",
  mismatch: "no",
  uncommitted: "neutral",
  "missing-payload": "warn",
};

function resolveStatusLabel(
  status: TermsVerificationStatus,
  dict: ReturnType<typeof useI18n>["dict"],
): string {
  switch (status) {
    case "verified":
      return dict.terms.verificationStates.verified;
    case "mismatch":
      return dict.terms.verificationStates.mismatch;
    case "uncommitted":
      return dict.terms.verificationStates.uncommitted;
    default:
      return dict.terms.verificationStates.missingPayload;
  }
}

function resolveStatusDescription(
  status: TermsVerificationStatus,
  dict: ReturnType<typeof useI18n>["dict"],
): string {
  switch (status) {
    case "verified":
      return dict.terms.verificationDescriptions.verified;
    case "mismatch":
      return dict.terms.verificationDescriptions.mismatch;
    case "uncommitted":
      return dict.terms.verificationDescriptions.uncommitted;
    default:
      return dict.terms.verificationDescriptions.missingPayload;
  }
}

function resolveRecoveryLabel(
  source: "cache" | "companion" | "ipfs" | null | undefined,
  dict: ReturnType<typeof useI18n>["dict"],
): string | null {
  if (source === "cache") return dict.v11.termsRecoveredFromCache;
  if (source === "companion") return dict.v11.termsRecoveredFromCompanion;
  if (source === "ipfs") return dict.v11.termsRecoveredFromIpfs;
  return null;
}

export function TermsVerificationCard({
  termsHash,
  status,
  envelope,
  description,
  recoverySource = null,
  cid = null,
  hideOutcomes = false,
  showManualInput,
  manualPayload = "",
  onManualPayloadChange,
  onClearManualPayload,
  payloadFieldLabel,
  companionUrl,
  canPublish,
  publishing = false,
  publishMessage = null,
  publishError = null,
  onPublish,
  title,
  className = "",
}: TermsVerificationCardProps) {
  const { dict } = useI18n();
  const statusLabel = resolveStatusLabel(status, dict);
  const statusDescription =
    description ?? resolveStatusDescription(status, dict);
  const recoveryLabel = resolveRecoveryLabel(recoverySource, dict);
  const shouldShowInput = showManualInput ?? status === "missing-payload";

  let resolvedCid: string | null = null;
  if (typeof cid === "string" && cid.trim() !== "") {
    resolvedCid = cid.trim();
  } else if (
    envelope &&
    (status === "verified" || status === "uncommitted")
  ) {
    try {
      resolvedCid = computeIpfsRawCidV1(encodeCanonicalTermsBytes(envelope));
    } catch {
      resolvedCid = null;
    }
  }

  const hasCompanion = typeof companionUrl === "string" && companionUrl.trim() !== "";
  const publishEnabled =
    (canPublish ?? status === "verified") && !publishing;

  return (
    <Card
      className={className}
      title={title ?? dict.terms.title}
      badge={
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone={STATUS_TONE[status]}>{statusLabel}</StatusPill>
          {recoveryLabel ? <StatusPill>{recoveryLabel}</StatusPill> : null}
          {resolvedCid ? (
            <StatusPill>{`${dict.v11.cidLabel}: ${resolvedCid.slice(0, 12)}…${resolvedCid.slice(-4)}`}</StatusPill>
          ) : null}
        </div>
      }
    >
      <div className="space-y-4">
        <p className="text-sm leading-relaxed text-[var(--muted)]">{statusDescription}</p>

        {shouldShowInput ? (
          <Field label={payloadFieldLabel ?? dict.terms.payloadLabel}>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={manualPayload}
                onChange={(event) => onManualPayloadChange?.(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
              {manualPayload.length > 0 && onClearManualPayload ? (
                <button
                  type="button"
                  onClick={onClearManualPayload}
                  className={`${SMALL_BUTTON_CLASS} shrink-0`}
                >
                  {dict.terms.clearPayload}
                </button>
              ) : null}
            </div>
          </Field>
        ) : null}

        {envelope && (status === "verified" || status === "uncommitted") ? (
          <div className="space-y-2.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
            <p className="text-base font-semibold leading-snug tracking-tight">{envelope.title}</p>
            {envelope.description ? (
              <p className="whitespace-pre-wrap text-sm leading-relaxed text-[var(--muted)]">
                {envelope.description}
              </p>
            ) : null}
            {!hideOutcomes && envelope.outcomes && envelope.outcomes.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {envelope.outcomes.map((outcome, index) => (
                  <span
                    key={index}
                    className="rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] px-2.5 py-0.5 text-xs font-medium"
                  >
                    {outcome}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        <dl>
          <DataRow label={dict.terms.hashLabel}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{termsHash}</span>
              <CopyButton
                value={termsHash}
                label={dict.terms.copyHash}
                className={SMALL_BUTTON_CLASS}
              />
            </div>
          </DataRow>
          {resolvedCid ? (
            <DataRow label={dict.v11.cidLabel}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>{resolvedCid}</span>
                <CopyButton
                  value={resolvedCid}
                  label={dict.common.copy}
                  className={SMALL_BUTTON_CLASS}
                />
              </div>
            </DataRow>
          ) : null}
        </dl>

        {hasCompanion ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void onPublish?.()}
              disabled={!publishEnabled}
              className={SMALL_BUTTON_CLASS}
            >
              {publishing ? <Spinner /> : null}
              {dict.v11.publishTermsAction}
            </button>
            {publishMessage ? (
              <span className="text-xs text-[var(--muted)]">{publishMessage}</span>
            ) : null}
            {publishError ? (
              <span className="text-xs font-medium text-[var(--no-fg)]">{publishError}</span>
            ) : null}
          </div>
        ) : null}
      </div>
    </Card>
  );
}
