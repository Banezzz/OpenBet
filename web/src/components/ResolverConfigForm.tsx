"use client";

import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { Check, Plus, Trash2 } from "lucide-react";
import type { Address } from "viem";

import { classifyPriceFeed, type ResolvedDeployment } from "../config/deployments";
import { formatTemplate, type TranslationDictionary } from "../i18n";
import {
  CREATION_TEMPLATE_IDS,
  type CreationTemplateId,
} from "../lib/creation-templates";
import { recordCreationTemplatePick } from "../lib/ux-metrics";
import {
  MAX_MULTISIG_WITNESSES,
  MIN_TOUCH_CHALLENGE_WINDOW,
  PRICE_MODE,
  formatTokenAmount,
  type PriceMode,
} from "../lib";
import { evaluateDeadlineBuffer, type DeadlineBufferStatus } from "../lib/math";
import { useDeploymentOverride, useI18n } from "./Providers";
import { useChainlinkFeed, type TokenInfoState, type useContractSupportedEvmTokens } from "./hooks";
import {
  formatChainlinkFeedSymbol,
  formatUtcTimestamp,
  parseAddressField,
  parseIntegerBigInt,
  resolverErrorMessage,
  resolveResolverForm,
  timestampToDateTimeLocal,
  type ResolverFormState,
  type ResolverResolution,
} from "./guards";
import {
  FriendAddressQuickPick,
  ShareLinkCard,
  type CreationStep,
  type MarketSummaryBadge,
} from "./shared";
import {
  CopyButton,
  DataRow,
  DeadlineInput,
  Field,
  InlineAlert,
  INPUT_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
  StatusPill,
} from "./ui";

const PRICE_MODES: PriceMode[] = [
  PRICE_MODE.EXPIRY_GTE,
  PRICE_MODE.EXPIRY_LTE,
  PRICE_MODE.TOUCH_GTE,
  PRICE_MODE.TOUCH_LTE,
];

const PRICE_MODE_KEYS = ["EXPIRY_GTE", "EXPIRY_LTE", "TOUCH_GTE", "TOUCH_LTE"] as const;

/* -------------------------------------------------------------------------- */
/* Creation studio primitives                                                 */
/* -------------------------------------------------------------------------- */

/*
 * Shared by the six EVM and Solana creation desks. Everything here must stay
 * free of `useState`: SSR tests feed desk state through a positional queue.
 */

export const TOGGLE_CLASS =
  "flex cursor-pointer items-start gap-2.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-3 text-sm transition hover:border-[var(--muted)]";
export const CHECKBOX_CLASS = "mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]";
export const READOUT_CLASS =
  "rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-xs";
const FOCUS_CLASS =
  "outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-strong)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg)]";

/** Builds the three rail entries; the first incomplete step is the active one. */
export function buildCreationSteps(
  dict: TranslationDictionary,
  complete: readonly [boolean, boolean, boolean],
): [CreationStep, CreationStep, CreationStep] {
  const activeIndex = complete.indexOf(false);
  const step = (index: 0 | 1 | 2, title: string, hint: string): CreationStep => ({
    id: `step-${index + 1}`,
    number: `0${index + 1}`,
    title,
    hint,
    complete: complete[index],
    active: index === activeIndex,
  });
  return [
    step(0, dict.uiV2.step1Title, dict.uiV2.step1Hint),
    step(1, dict.uiV2.step2Title, dict.uiV2.step2Hint),
    step(2, dict.uiV2.step3Title, dict.uiV2.step3Hint),
  ];
}

/** Form section matching one rail entry. Always mounted and visible. */
export function StudioStep({ step, children }: { step: CreationStep; children: ReactNode }) {
  return (
    <section
      id={step.id}
      aria-labelledby={`${step.id}-title`}
      className="rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] shadow-[0_1px_3px_rgba(0,0,0,0.04)]"
    >
      <div className="flex items-start gap-3.5 border-b border-[var(--border-subtle)] px-5 py-4">
        <span
          aria-hidden
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border font-mono-tabular text-xs font-semibold ${
            step.complete
              ? "border-[var(--yes-border)] bg-[var(--yes-soft)] text-[var(--yes-fg)]"
              : "border-[var(--border)] bg-[var(--surface)] text-[var(--fg)]"
          }`}
        >
          {step.number}
        </span>
        <div className="min-w-0">
          <h2 id={`${step.id}-title`} className="text-base font-semibold tracking-tight">
            {step.title}
          </h2>
          {step.hint ? (
            <p className="mt-0.5 text-sm leading-relaxed text-[var(--muted)]">{step.hint}</p>
          ) : null}
        </div>
      </div>
      <div className="space-y-5 p-5">{children}</div>
    </section>
  );
}

/** Separated block inside a step, with an optional heading. */
export function StudioGroup({ title, children }: { title?: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-4 border-t border-[var(--border-subtle)] pt-5">
      {title ? <h3 className="text-sm font-semibold tracking-tight">{title}</h3> : null}
      {children}
    </div>
  );
}

/**
 * One-click starter templates for all six creation desks.
 * Stateless by design so SSR positional `useState` queues stay unaffected.
 */
export function CreationTemplateBar({
  onSelect,
}: {
  onSelect: (id: CreationTemplateId) => void;
}) {
  const { dict } = useI18n();
  const copy = dict.creationTemplates;
  return (
    <div
      role="group"
      aria-label={copy.heading}
      className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface)] p-3.5"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="text-xs font-semibold tracking-tight">{copy.heading}</span>
        <span className="text-xs text-[var(--muted)]">{copy.hint}</span>
      </div>
      <div className="flex flex-wrap gap-2">
        {CREATION_TEMPLATE_IDS.map((id) => (
          <button
            key={id}
            type="button"
            onClick={() => {
              recordCreationTemplatePick(id);
              onSelect(id);
            }}
            className={`inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--fg)] transition hover:border-[var(--border-strong)] active:scale-[0.98] ${FOCUS_CLASS}`}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]"
            >
              <path d="M8 2.25 9.35 6.65 13.75 8 9.35 9.35 8 13.75 6.65 9.35 2.25 8 6.65 6.65Z" />
            </svg>
            <span className="truncate">{copy.items[id].label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Closed-by-default disclosure for optional/technical settings (raw seeds,
 * gate signers, oracle tolerance overrides). Auto-opens when a contained field
 * has a non-default value or validation error. Stateless by design.
 */
export function AdvancedSettingsDetails({
  title,
  hint,
  autoOpen = false,
  children,
}: {
  title?: string;
  hint?: string;
  autoOpen?: boolean;
  children: ReactNode;
}) {
  const { dict } = useI18n();
  return (
    <details
      open={autoOpen ? true : undefined}
      className="group rounded-xl border border-[var(--border)] bg-[var(--surface)]"
    >
      <summary
        className={`flex cursor-pointer list-none items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-xs font-medium [&::-webkit-details-marker]:hidden ${FOCUS_CLASS}`}
      >
        <span className="min-w-0">
          <span className="block">{title ?? dict.creationTemplates.advancedTitle}</span>
          {hint ? (
            <span className="mt-0.5 block font-normal text-[var(--muted)]">{hint}</span>
          ) : null}
        </span>
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          className="h-3.5 w-3.5 shrink-0 text-[var(--muted)] transition-transform group-open:rotate-180"
        >
          <path d="m4 6 4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </summary>
      <div className="space-y-4 border-t border-[var(--border)] px-3.5 py-3.5">{children}</div>
    </details>
  );
}

/** Token quick-select pill. The label is the accessible name unless overridden. */
export function TokenPill({
  active,
  onSelect,
  title,
  ariaLabel,
  children,
}: {
  active: boolean;
  onSelect: () => void;
  title?: string;
  ariaLabel?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      title={title}
      aria-label={ariaLabel}
      aria-pressed={active}
      className={`inline-flex items-center rounded-full border px-3.5 py-1.5 text-xs font-medium transition active:scale-[0.98] ${FOCUS_CLASS} ${
        active
          ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]"
          : "border-[var(--border)] bg-[var(--surface)] text-[var(--fg)] hover:border-[var(--border-strong)]"
      }`}
    >
      {children}
    </button>
  );
}

/** Collateral pills, custom address input, and live token readout for EVM desks. */
export function EvmCollateralField({
  label,
  value,
  onChange,
  onSelectPreset,
  tokens,
  tokenAddress,
  tokenInfo,
  tokenReady,
  error,
  connected,
  showAllowance = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onSelectPreset: (token: Address, isWeth: boolean) => void;
  tokens: ReturnType<typeof useContractSupportedEvmTokens>;
  tokenAddress: Address | null;
  tokenInfo: TokenInfoState;
  /** `tokenInfo` belongs to `tokenAddress` and has finished loading. */
  tokenReady: boolean;
  error: string | null;
  connected: boolean;
  showAllowance?: boolean;
}) {
  const { dict } = useI18n();
  const presets = [
    { token: tokens.weth, name: tokens.isLocalMocks ? "WETH9" : "ETH (WETH9)", isWeth: true },
    { token: tokens.usdc, name: tokens.isLocalMocks ? "mUSDC" : "USDC", isWeth: false },
    { token: tokens.usdt, name: tokens.isLocalMocks ? "mUSDT" : "USDT", isWeth: false },
  ];
  const decimals = tokenReady && !tokenInfo.isError ? tokenInfo.decimals : null;
  const symbol = tokenInfo.symbol ?? "";
  return (
    <div className="space-y-2.5">
      <Field label={label} error={error}>
        {presets.some((preset) => preset.token) ? (
          <div className="flex flex-wrap gap-2 pb-1">
            {presets.map(({ token, name, isWeth }) =>
              token ? (
                <TokenPill
                  key={name}
                  active={tokenAddress?.toLowerCase() === token.toLowerCase()}
                  onSelect={() => onSelectPreset(token, isWeth)}
                >
                  {`${name} · ${token.slice(0, 6)}…${token.slice(-4)}`}
                </TokenPill>
              ) : null,
            )}
          </div>
        ) : null}
        <input
          type="text"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          spellCheck={false}
          autoComplete="off"
          className={`${INPUT_CLASS} font-mono-tabular`}
        />
      </Field>
      {tokenAddress && !tokenInfo.isError && !tokenReady ? (
        <p className="flex items-center gap-2 text-xs text-[var(--muted)]">
          <Spinner />
          {dict.common.loading}
        </p>
      ) : tokenAddress && decimals !== null ? (
        <div className={`${READOUT_CLASS} flex flex-wrap gap-x-5 gap-y-1 font-mono-tabular`}>
          <span className="font-semibold">{symbol}</span>
          <span className="text-[var(--muted)]">
            {`${dict.resolvers.chainlinkPrice.decimalsLabel}: ${decimals}`}
          </span>
          {connected && tokenInfo.balance !== null ? (
            <span>{`balanceOf: ${formatTokenAmount(tokenInfo.balance, decimals)} ${symbol}`}</span>
          ) : null}
          {connected && showAllowance && tokenInfo.allowance !== null ? (
            <span>{`allowance: ${formatTokenAmount(tokenInfo.allowance, decimals)} ${symbol}`}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const DEADLINE_PRESETS = [
  { key: "preset1h", offset: 3_600n },
  { key: "preset24h", offset: 86_400n },
  { key: "preset7d", offset: 604_800n },
] as const;

export interface TimelineDeadline {
  label: string;
  value: string;
  onChange: (value: string) => void;
}

/**
 * Vertical market timeline. Presets are offsets from the chain clock, because
 * the contracts compare deadlines with block time; the local clock is used only
 * until the first chain timestamp arrives.
 */
export function DeadlineTimeline({
  now,
  deadlines,
  error,
}: {
  now: bigint | null;
  deadlines: ReadonlyArray<TimelineDeadline>;
  error?: string | null;
}) {
  const { dict } = useI18n();
  const applyPreset = (deadline: TimelineDeadline, offset: bigint) => {
    const anchor = now ?? BigInt(Math.floor(Date.now() / 1000));
    deadline.onChange(timestampToDateTimeLocal(anchor + offset));
  };
  return (
    <div className="space-y-3">
      <ol className="space-y-5 border-l border-[var(--border)] pl-5">
        {deadlines.map((deadline) => (
          <li key={deadline.label} className="relative">
            <span
              aria-hidden
              className={`absolute -left-[25px] top-1.5 h-2.5 w-2.5 rounded-full border-2 border-[var(--surface-elevated)] ${
                deadline.value ? "bg-[var(--fg)]" : "bg-[var(--muted)]"
              }`}
            />
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-3">
              <div className="min-w-0 flex-1">
                <DeadlineInput
                  label={deadline.label}
                  value={deadline.value}
                  onChange={deadline.onChange}
                />
              </div>
              <div
                role="group"
                aria-label={deadline.label}
                className="flex shrink-0 flex-wrap gap-1.5 sm:pt-[31px]"
              >
                {DEADLINE_PRESETS.map((preset) => (
                  <button
                    key={preset.key}
                    type="button"
                    onClick={() => applyPreset(deadline, preset.offset)}
                    className={`rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--fg)] active:scale-[0.97] ${FOCUS_CLASS}`}
                  >
                    {`+${dict.uiV2[preset.key]}`}
                  </button>
                ))}
              </div>
            </div>
          </li>
        ))}
      </ol>
      {error ? <InlineAlert tone="strong">{error}</InlineAlert> : null}
    </div>
  );
}

export interface CompanionPublishProps {
  onPublish: () => void;
  publishing: boolean;
  message?: string | null;
  error?: string | null;
  children?: ReactNode;
}

/** Companion publish action with its live status. */
export function CompanionPublishRow({
  onPublish,
  publishing,
  message,
  error,
  children,
}: CompanionPublishProps) {
  const { dict } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-3 text-xs">
      {children}
      <button
        type="button"
        onClick={onPublish}
        disabled={publishing}
        className={SMALL_BUTTON_CLASS}
      >
        {publishing ? <Spinner /> : null}
        {dict.v11.publishTermsAction}
      </button>
      {message ? <span className="font-medium text-[var(--fg)]">{message}</span> : null}
      {error ? <span className="font-medium text-[var(--no-fg)]">{error}</span> : null}
    </div>
  );
}

export interface ProvenanceEntry {
  label: string;
  value: string;
  copyLabel?: string;
}

/** Collapsed hashes, payloads, and PDAs. Read-only: never put inputs in here. */
export function ProvenanceDetails({ entries }: { entries: ReadonlyArray<ProvenanceEntry> }) {
  const { dict } = useI18n();
  return (
    <details className="group rounded-xl border border-[var(--border)] bg-[var(--surface)] text-xs">
      <summary
        className={`flex list-none items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 font-medium [&::-webkit-details-marker]:hidden ${FOCUS_CLASS}`}
      >
        <span>{dict.uiV2.technicalProvenanceTitle}</span>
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
      <div className="divide-y divide-[var(--border)] border-t border-[var(--border)] px-3.5">
        {entries.map((entry) => (
          <div key={entry.label} className="space-y-1.5 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-[var(--muted)]">{entry.label}</span>
              {entry.copyLabel ? (
                <CopyButton
                  value={entry.value}
                  label={entry.copyLabel}
                  className={SMALL_BUTTON_CLASS}
                />
              ) : null}
            </div>
            <p className="break-all font-mono-tabular leading-relaxed">{entry.value}</p>
          </div>
        ))}
      </div>
    </details>
  );
}

/**
 * Post-creation receipt for the preview column. The link comes first; the
 * publish action stays after it so it is the last publish button on the page.
 */
export function CreationReceipt({
  title,
  badge,
  rows,
  query,
  payload,
  companionUrl,
  publish,
  actions,
}: {
  title: string;
  badge?: ReactNode;
  rows: ReadonlyArray<{ label: string; value: string }>;
  query: string;
  payload: string;
  companionUrl: string | null | undefined;
  publish: CompanionPublishProps;
  actions?: ReactNode;
}) {
  const { dict } = useI18n();
  const receiptRef = useRef<HTMLElement>(null);
  // The submit button sits at the end of a long form, where the sticky preview
  // column is already scrolled past its top and would hide the new link.
  useEffect(() => {
    receiptRef.current?.scrollIntoView({ block: "start" });
  }, []);
  return (
    <section
      ref={receiptRef}
      aria-live="polite"
      className="space-y-4 rounded-2xl border border-[var(--yes-border)] bg-[var(--yes-soft)] p-4 shadow-[0_8px_24px_rgba(0,0,0,0.08)]"
    >
      <div className="flex items-start gap-3">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--yes-border)] bg-[var(--surface-elevated)] text-[var(--yes-fg)]">
          <Check aria-hidden className="h-4 w-4" />
        </span>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 pt-1">
          <h3 className="text-sm font-semibold leading-relaxed">{title}</h3>
          {badge}
        </div>
      </div>
      <ShareLinkCard query={query} companionUrl={companionUrl} syncStatus="disabled" />
      <div className="space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] px-4 pb-4 pt-1.5">
        <dl>
          {rows.map((row) => (
            <DataRow key={row.label} label={row.label}>
              {row.value}
            </DataRow>
          ))}
        </dl>
        <div className="flex flex-wrap gap-2">
          <CopyButton
            value={payload}
            label={dict.terms.copyPayload}
            className={SMALL_BUTTON_CLASS}
          />
          {actions}
        </div>
        {companionUrl ? <CompanionPublishRow {...publish} /> : null}
      </div>
    </section>
  );
}

/** Stake breakdown under the preview card, e.g. upfront escrow versus full pot. */
export function StakeReadout({
  rows,
  children,
}: {
  rows: ReadonlyArray<{ label: string; value: string; strong?: boolean }>;
  children?: ReactNode;
}) {
  return (
    <div className="space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
      {children}
      <dl className="space-y-2 text-xs">
        {rows.map((row) => (
          <div key={row.label} className="flex items-baseline justify-between gap-4">
            <dt className="text-[var(--muted)]">{row.label}</dt>
            <dd
              className={`break-all text-right font-mono-tabular ${
                row.strong ? "text-sm font-semibold" : "font-medium"
              }`}
            >
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** Every outcome of a multi-outcome market as a numbered badge. */
export function OutcomeBadges({ labels }: { labels: ReadonlyArray<string> }) {
  return (
    <ul className="flex flex-wrap gap-1.5">
      {labels.map((label, index) => (
        <li
          key={index}
          className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] px-2.5 py-1 text-xs font-medium"
        >
          <span aria-hidden className="font-mono-tabular text-[var(--muted)]">
            {index + 1}
          </span>
          <span className="truncate">{label}</span>
        </li>
      ))}
    </ul>
  );
}

const RESOLVER_ICON_PATHS = {
  multisig: [
    "M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
    "M2.5 19a5.5 5.5 0 0 1 11 0",
    "M16 11.5a2.5 2.5 0 1 0-1.2-4.7",
    "M16 14.2a4.6 4.6 0 0 1 5.5 4.6",
  ],
  frozenSet: [
    "M5 10.5h14v9H5z",
    "M8 10.5V8a4 4 0 0 1 8 0v2.5",
    "M12 14v2.5",
  ],
  oracle: ["M3 17.5 8.5 12l4 3.5L21 7", "M15.5 7H21v5.5"],
  bond: [
    "M12 3.5 19 6v5.5c0 4.4-2.9 7.6-7 9-4.1-1.4-7-4.6-7-9V6l7-2.5Z",
    "m9 12 2.2 2.2L15.2 10",
  ],
} as const;

export type ResolverIconKind = keyof typeof RESOLVER_ICON_PATHS;

/** Resolver choice card. Must stay a `<button>`: E2E selects it by button role. */
export function ResolverOptionCard({
  icon,
  title,
  subtitle,
  description,
  active,
  disabled = false,
  onSelect,
}: {
  icon: ResolverIconKind;
  title: string;
  subtitle?: string;
  description: string;
  active: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={onSelect}
      className={`flex w-full items-start gap-3.5 rounded-2xl border p-4 text-left transition enabled:active:scale-[0.995] disabled:cursor-not-allowed disabled:opacity-45 ${FOCUS_CLASS} ${
        active
          ? "border-[var(--border-strong)] bg-[var(--surface-elevated)] shadow-[0_2px_8px_rgba(0,0,0,0.06)] ring-1 ring-[var(--border-strong)]"
          : "border-[var(--border)] bg-[var(--surface)] enabled:hover:border-[var(--muted)]"
      }`}
    >
      <span
        className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${
          active
            ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]"
            : "border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--muted)]"
        }`}
      >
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
          {RESOLVER_ICON_PATHS[icon].map((path) => (
            <path key={path} d={path} />
          ))}
        </svg>
      </span>
      <span className="min-w-0 flex-1">
        <span className="block break-words text-sm font-semibold">{title}</span>
        {subtitle ? (
          <span className="mt-0.5 block break-words font-mono-tabular text-[11px] font-medium text-[var(--muted)]">
            {subtitle}
          </span>
        ) : null}
        <span className="mt-1 block text-xs leading-relaxed text-[var(--muted)]">
          {description}
        </span>
      </span>
      <span
        aria-hidden
        className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${
          active
            ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]"
            : "border-[var(--border)]"
        }`}
      >
        {active ? <Check aria-hidden className="h-3 w-3" /> : null}
      </span>
    </button>
  );
}

export interface ResolverPreview {
  badge: MarketSummaryBadge | null;
  condition: string | null;
  /**
   * Oracle-derived side labels; `null` when creator text may name the sides or
   * the market does not have exactly two outcomes.
   */
  outcomeLabels: [string, string] | null;
}

/**
 * Preview counterpart of the explorer's resolver description. Two-sided oracle
 * markets never fall back to creator-written outcome text, which could swap the
 * two directions of the price condition. With more outcomes there is no label
 * pair, so the preview keeps every outcome of the form.
 */
export function describeEvmResolverPreview(
  state: ResolverFormState,
  resolution: ResolverResolution | null,
  chainId: number,
  resolvedDeployment: ResolvedDeployment,
  dict: TranslationDictionary,
  numOutcomes = 2,
): ResolverPreview {
  if (state.kind !== "chainlinkPrice") {
    return {
      badge: { label: dict.resolvers[state.kind].title },
      condition: null,
      outcomeLabels: null,
    };
  }
  const copy = dict.resolvers.chainlinkPrice;
  const priceFeed = parseAddressField(state.priceFeed);
  if (!resolution?.ok || !priceFeed) {
    return {
      badge: { label: copy.title },
      condition: null,
      outcomeLabels:
        numOutcomes === 2
          ? [
              formatTemplate(dict.pool.outcomeLabel, { index: 1 }),
              formatTemplate(dict.pool.outcomeLabel, { index: 2 }),
            ]
          : null,
    };
  }
  const classification = classifyPriceFeed(chainId, priceFeed, resolvedDeployment);
  const templates = copy.outcomeLabels[PRICE_MODE_KEYS[PRICE_MODES.indexOf(state.mode)]];
  const params = {
    symbol: formatChainlinkFeedSymbol({ classification, feedAddress: priceFeed }),
    target: state.targetPrice.trim(),
  };
  const outcome1 = formatTemplate(templates.outcome1, params);
  return {
    badge: classification.verified
      ? { label: dict.uiV2.oracleProtectedBadge, tone: "yes" }
      : { label: copy.unverifiedFeedBadge, tone: "warn" },
    condition: outcome1,
    outcomeLabels:
      numOutcomes === 2 ? [outcome1, formatTemplate(templates.outcome2, params)] : null,
  };
}

/* -------------------------------------------------------------------------- */
/* Resolver form                                                              */
/* -------------------------------------------------------------------------- */

export function ResolverConfigForm({
  state,
  onChange,
  numOutcomes,
  expiry,
  resolveDeadline,
  stakeTokenDecimals,
  stakeTokenSymbol,
  onResolutionChange,
}: {
  state: ResolverFormState;
  onChange: (next: ResolverFormState) => void;
  numOutcomes: number;
  expiry: bigint | null;
  resolveDeadline: bigint | null;
  stakeTokenDecimals?: number | null;
  stakeTokenSymbol?: string;
  onResolutionChange: (resolution: ResolverResolution) => void;
}) {
  const { dict } = useI18n();
  const { activeChainId, resolvedDeployment } = useDeploymentOverride();
  const feedAddress =
    state.kind === "chainlinkPrice" ? parseAddressField(state.priceFeed) : null;
  const feed = useChainlinkFeed(feedAddress, activeChainId);
  const feedMatchesInput = Boolean(
    feedAddress && feed.feedAddress?.toLowerCase() === feedAddress.toLowerCase(),
  );
  const feedReady = Boolean(feedAddress && feedMatchesInput && !feed.isLoading);
  const feedDecimals = feedReady ? feed.decimals : null;
  const feedClassification = feedAddress
    ? classifyPriceFeed(activeChainId, feedAddress, resolvedDeployment)
    : null;

  const resolution = useMemo(
    () =>
      resolveResolverForm(state, {
        numOutcomes,
        expiry,
        resolveDeadline,
        resolvedDeployment,
        feedDecimals,
        stakeTokenDecimals,
      }),
    [
      state,
      numOutcomes,
      expiry,
      resolveDeadline,
      resolvedDeployment,
      feedDecimals,
      stakeTokenDecimals,
    ],
  );

  const resolutionKey = useMemo(
    () =>
      JSON.stringify([
        resolution.ok,
        resolution.resolverAddress,
        resolution.resolverData,
        resolution.errorCode,
        resolution.errorDetail,
        resolution.deadlineBuffer,
      ]),
    [resolution],
  );

  useEffect(() => {
    onResolutionChange(resolution);
    // The serialized key captures every parent-visible change without depending on object identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolutionKey]);

  const update = (patch: Partial<ResolverFormState>) => {
    onChange({ ...state, ...patch });
  };

  const updateWitness = (index: number, value: string) => {
    const next = state.witnesses.slice();
    next[index] = value;
    update({ witnesses: next });
  };

  const addWitness = () => {
    if (state.witnesses.length >= MAX_MULTISIG_WITNESSES) return;
    update({ witnesses: [...state.witnesses, ""] });
  };

  const removeWitness = (index: number) => {
    if (state.witnesses.length <= 1) return;
    const next = state.witnesses.filter((_, itemIndex) => itemIndex !== index);
    update({
      witnesses: next,
      threshold: Math.min(state.threshold, Math.max(1, next.length)),
    });
  };

  const updateArbiter = (index: number, value: string) => {
    const next = state.arbiters.slice();
    next[index] = value;
    update({ arbiters: next });
  };

  const addArbiter = () => {
    if (state.arbiters.length >= MAX_MULTISIG_WITNESSES) return;
    update({ arbiters: [...state.arbiters, ""] });
  };

  const removeArbiter = (index: number) => {
    if (state.arbiters.length <= 1) return;
    const next = state.arbiters.filter((_, itemIndex) => itemIndex !== index);
    update({
      arbiters: next,
      arbiterThreshold: Math.min(state.arbiterThreshold, Math.max(1, next.length)),
    });
  };

  const isExpiryMode = state.mode === PRICE_MODE.EXPIRY_GTE || state.mode === PRICE_MODE.EXPIRY_LTE;
  const isTouchMode = state.kind === "chainlinkPrice" && !isExpiryMode;

  let bufferStatus: DeadlineBufferStatus | null = null;
  if (state.kind === "chainlinkPrice" && expiry !== null && resolveDeadline !== null) {
    if (isExpiryMode) {
      bufferStatus = evaluateDeadlineBuffer("expiry", expiry, 0n, resolveDeadline);
    } else {
      const parsedWindow = parseIntegerBigInt(state.touchChallengeWindow);
      bufferStatus =
        parsedWindow === null
          ? "invalid"
          : evaluateDeadlineBuffer("touch", expiry, parsedWindow, resolveDeadline);
    }
  }

  const bufferMessage =
    bufferStatus === "invalid"
      ? dict.resolvers.chainlinkPrice.deadlineBuffer.invalid
      : bufferStatus === "zero-buffer"
        ? dict.resolvers.chainlinkPrice.deadlineBuffer.zeroBuffer
        : bufferStatus === "tight-buffer"
          ? dict.resolvers.chainlinkPrice.deadlineBuffer.tightBuffer
          : bufferStatus === "healthy"
            ? dict.resolvers.chainlinkPrice.deadlineBuffer.healthy
            : null;

  const errorText =
    resolution.errorCode === "feedUnavailable" &&
    (feed.isLoading || (feedAddress !== null && !feedMatchesInput))
      ? dict.common.loading
      : resolverErrorMessage(resolution.errorCode, resolution.errorDetail, dict);

  const thresholdMax = Math.max(1, state.witnesses.length);
  const thresholdValue = Math.min(Math.max(1, state.threshold), thresholdMax);
  const arbiterThresholdMax = Math.max(1, state.arbiters.length);
  const arbiterThresholdValue = Math.min(
    Math.max(1, state.arbiterThreshold),
    arbiterThresholdMax,
  );
  const chainlinkDisabled = numOutcomes !== 2;
  const optimisticDisabled = !resolvedDeployment.contracts?.optimisticBondResolver;

  return (
    <div className="space-y-5">
      <h3 className="text-sm font-semibold tracking-tight">{dict.common.resolver}</h3>
      <div className="grid gap-2.5">
        <ResolverOptionCard
          icon="multisig"
          title={dict.createHub.resolverLabels.friendsVote}
          subtitle={dict.resolvers.socialMultisig.title}
          description={dict.resolvers.socialMultisig.description}
          active={state.kind === "socialMultisig"}
          onSelect={() => update({ kind: "socialMultisig" })}
        />
        <ResolverOptionCard
          icon="oracle"
          title={dict.createHub.resolverLabels.autoPriceFeed}
          subtitle={dict.resolvers.chainlinkPrice.title}
          description={
            chainlinkDisabled
              ? dict.errors.UnsupportedOutcomeCount
              : dict.resolvers.chainlinkPrice.description
          }
          active={state.kind === "chainlinkPrice"}
          disabled={chainlinkDisabled}
          onSelect={() => update({ kind: "chainlinkPrice" })}
        />
        <ResolverOptionCard
          icon="bond"
          title={dict.createHub.resolverLabels.optimisticProposal}
          subtitle={dict.resolvers.optimisticBond.title}
          description={dict.resolvers.optimisticBond.description}
          active={state.kind === "optimisticBond"}
          disabled={optimisticDisabled}
          onSelect={() => update({ kind: "optimisticBond" })}
        />
      </div>

      {state.kind === "optimisticBond" ? (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field
              label={dict.resolvers.optimisticBond.bondAmount}
              hint={stakeTokenSymbol ? `${stakeTokenSymbol}` : undefined}
            >
              <input
                type="text"
                inputMode="decimal"
                value={state.bondAmount}
                onChange={(event) => update({ bondAmount: event.target.value })}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field label={dict.resolvers.optimisticBond.challengeWindow}>
              <input
                type="text"
                inputMode="numeric"
                value={state.optimisticChallengeWindow}
                onChange={(event) =>
                  update({ optimisticChallengeWindow: event.target.value })
                }
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field label={dict.resolvers.optimisticBond.settlementBuffer}>
              <input
                type="text"
                inputMode="numeric"
                value={state.settlementBuffer}
                onChange={(event) => update({ settlementBuffer: event.target.value })}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
          </div>

          <div className="space-y-2">
            <p className="text-[13px] font-medium">
              {dict.resolvers.optimisticBond.arbiters}
            </p>
            <div className="space-y-2">
              {state.arbiters.map((arbiter, index) => (
                <div key={index} className="space-y-1">
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={arbiter}
                      onChange={(event) => updateArbiter(index, event.target.value)}
                      placeholder={dict.resolvers.optimisticBond.arbiterPlaceholder}
                      spellCheck={false}
                      autoComplete="off"
                      className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
                    />
                    <button
                      type="button"
                      onClick={() => removeArbiter(index)}
                      disabled={state.arbiters.length <= 1}
                      aria-label={dict.resolvers.optimisticBond.removeArbiter}
                      title={dict.resolvers.optimisticBond.removeArbiter}
                      className={`${SMALL_BUTTON_CLASS} shrink-0 px-2 py-2`}
                    >
                      <Trash2 aria-hidden className="h-3.5 w-3.5" />
                      <span className="max-sm:sr-only">{dict.resolvers.optimisticBond.removeArbiter}</span>
                    </button>
                  </div>
                  <FriendAddressQuickPick
                    family="evm"
                    value={arbiter}
                    onSelect={(nextAddress) => updateArbiter(index, nextAddress)}
                  />
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={addArbiter}
              disabled={state.arbiters.length >= MAX_MULTISIG_WITNESSES}
              className={SMALL_BUTTON_CLASS}
            >
              <Plus aria-hidden className="h-3.5 w-3.5" />
              {dict.resolvers.optimisticBond.addArbiter}
            </button>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={dict.resolvers.optimisticBond.arbiterThreshold}>
              <select
                value={arbiterThresholdValue}
                onChange={(event) =>
                  update({ arbiterThreshold: Number(event.target.value) })
                }
                className={`${INPUT_CLASS} font-mono-tabular`}
              >
                {Array.from({ length: arbiterThresholdMax }, (_, index) => index + 1).map(
                  (value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ),
                )}
              </select>
            </Field>
            <div className="space-y-3 pt-1">
              <label className={TOGGLE_CLASS}>
                <input
                  type="checkbox"
                  checked={state.allowEarlyPropose}
                  onChange={(event) => update({ allowEarlyPropose: event.target.checked })}
                  className={CHECKBOX_CLASS}
                />
                <span>{dict.resolvers.optimisticBond.allowEarlyPropose}</span>
              </label>
              <label className={TOGGLE_CLASS}>
                <input
                  type="checkbox"
                  checked={state.forbidStakedArbiter}
                  onChange={(event) => update({ forbidStakedArbiter: event.target.checked })}
                  className={CHECKBOX_CLASS}
                />
                <span>{dict.resolvers.optimisticBond.forbidStakedArbiter}</span>
              </label>
            </div>
          </div>
        </div>
      ) : state.kind === "socialMultisig" ? (
        <div className="space-y-4">
          <div className="space-y-2">
            <p className="text-[13px] font-medium">
              {dict.resolvers.socialMultisig.witnessListLabel}
            </p>
            <div className="space-y-2">
              {state.witnesses.map((witness, index) => (
                <div key={index} className="space-y-1">
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={witness}
                      onChange={(event) => updateWitness(index, event.target.value)}
                      placeholder={dict.resolvers.socialMultisig.witnessPlaceholder}
                      spellCheck={false}
                      autoComplete="off"
                      className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
                    />
                    <button
                      type="button"
                      onClick={() => removeWitness(index)}
                      disabled={state.witnesses.length <= 1}
                      aria-label={dict.resolvers.socialMultisig.removeWitness}
                      title={dict.resolvers.socialMultisig.removeWitness}
                      className={`${SMALL_BUTTON_CLASS} shrink-0 px-2 py-2`}
                    >
                      <Trash2 aria-hidden className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <FriendAddressQuickPick
                    family="evm"
                    value={witness}
                    onSelect={(nextAddress) => updateWitness(index, nextAddress)}
                  />
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={addWitness}
              disabled={state.witnesses.length >= MAX_MULTISIG_WITNESSES}
              className={SMALL_BUTTON_CLASS}
            >
              <Plus aria-hidden className="h-3.5 w-3.5" />
              {dict.resolvers.socialMultisig.addWitness}
            </button>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={dict.resolvers.socialMultisig.thresholdLabel}
              hint={dict.resolvers.socialMultisig.thresholdHint}
            >
              <select
                value={thresholdValue}
                onChange={(event) => update({ threshold: Number(event.target.value) })}
                className={`${INPUT_CLASS} font-mono-tabular`}
              >
                {Array.from({ length: thresholdMax }, (_, index) => index + 1).map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </Field>
            <div className="space-y-3 pt-1">
              <label className={TOGGLE_CLASS}>
                <input
                  type="checkbox"
                  checked={state.allowEarlyResolve}
                  onChange={(event) => update({ allowEarlyResolve: event.target.checked })}
                  className={CHECKBOX_CLASS}
                />
                <span>
                  <span className="block font-medium">
                    {dict.resolvers.socialMultisig.allowEarlyResolveLabel}
                  </span>
                  <span className="block text-xs text-[var(--muted)]">
                    {dict.resolvers.socialMultisig.allowEarlyResolveHint}
                  </span>
                </span>
              </label>
              <label className={TOGGLE_CLASS}>
                <input
                  type="checkbox"
                  checked={state.forbidStakedWitness}
                  onChange={(event) => update({ forbidStakedWitness: event.target.checked })}
                  className={CHECKBOX_CLASS}
                />
                <span>
                  <span className="block font-medium">
                    {dict.resolvers.socialMultisig.forbidStakedWitnessLabel}
                  </span>
                  <span className="block text-xs text-[var(--muted)]">
                    {dict.resolvers.socialMultisig.forbidStakedWitnessHint}
                  </span>
                </span>
              </label>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {chainlinkDisabled ? (
            <InlineAlert tone="plain">{dict.errors.UnsupportedOutcomeCount}</InlineAlert>
          ) : null}
          <Field label={dict.resolvers.chainlinkPrice.feedAddressLabel}>
            <input
              type="text"
              value={state.priceFeed}
              onChange={(event) => update({ priceFeed: event.target.value })}
              spellCheck={false}
              autoComplete="off"
              className={`${INPUT_CLASS} font-mono-tabular`}
            />
          </Field>

          <div className={`${READOUT_CLASS} space-y-1`}>
            {feedAddress && feedClassification ? (
              <p className="flex flex-wrap items-center gap-2">
                <span className="text-[var(--muted)]">
                  {dict.resolvers.chainlinkPrice.feedAddressLabel}:{" "}
                </span>
                <StatusPill tone={feedClassification.verified ? "yes" : "warn"}>
                  {feedClassification.verified
                    ? dict.resolvers.chainlinkPrice.verifiedFeedBadge
                    : dict.resolvers.chainlinkPrice.unverifiedFeedBadge}
                </StatusPill>
              </p>
            ) : null}
            {feedAddress && (feed.isLoading || !feedMatchesInput) ? (
              <p className="flex items-center gap-2 text-[var(--muted)]">
                <Spinner />
                {dict.common.loading}
              </p>
            ) : null}
            {!feed.isLoading && feedMatchesInput && feed.isError ? (
              <p className="text-[var(--muted)]">{dict.common.invalidInput}</p>
            ) : null}
            {feedReady && !feed.isError && feedDecimals !== null ? (
              <>
                <p>
                  <span className="text-[var(--muted)]">
                    {dict.resolvers.chainlinkPrice.feedSymbolLabel}:{" "}
                  </span>
                  <span className="font-mono-tabular">{feed.symbol}</span>
                </p>
                <p>
                  <span className="text-[var(--muted)]">
                    {dict.resolvers.chainlinkPrice.decimalsLabel}:{" "}
                  </span>
                  <span className="font-mono-tabular">{feedDecimals}</span>
                </p>
                {feed.latestRound ? (
                  <p className="font-mono-tabular text-[var(--muted)]">
                    {formatTemplate(dict.resolvers.chainlinkPrice.foundRound, {
                      roundId: feed.latestRound.roundId.toString(),
                      answer: formatTokenAmount(feed.latestRound.answer, feedDecimals),
                      updatedAt: formatUtcTimestamp(feed.latestRound.updatedAt),
                    })}
                  </p>
                ) : null}
              </>
            ) : null}
            {feedAddress && feedClassification && !feedClassification.verified ? (
              <p className="text-[var(--muted)]">
                {dict.resolvers.chainlinkPrice.unverifiedFeedDescription}
              </p>
            ) : null}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={dict.resolvers.chainlinkPrice.targetPriceLabel}>
              <input
                type="text"
                inputMode="decimal"
                value={state.targetPrice}
                onChange={(event) => update({ targetPrice: event.target.value })}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field label={dict.resolvers.chainlinkPrice.modeLabel}>
              <select
                value={state.mode}
                onChange={(event) => {
                  const nextMode = Number(event.target.value) as PriceMode;
                  const nextIsExpiry =
                    nextMode === PRICE_MODE.EXPIRY_GTE || nextMode === PRICE_MODE.EXPIRY_LTE;
                  update({
                    mode: nextMode,
                    ...(nextIsExpiry
                      ? { touchChallengeWindow: "0" }
                      : {
                          touchChallengeWindow:
                            state.touchChallengeWindow.trim() === "" ||
                            state.touchChallengeWindow === "0"
                              ? "3600"
                              : state.touchChallengeWindow,
                        }),
                  });
                }}
                className={INPUT_CLASS}
              >
                {PRICE_MODES.map((mode, index) => (
                  <option key={mode} value={mode}>
                    {dict.resolvers.chainlinkPrice.modes[PRICE_MODE_KEYS[index]]}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <p className="text-xs text-[var(--muted)]">
            {
              dict.resolvers.chainlinkPrice.modeDescriptions[
                PRICE_MODE_KEYS[PRICE_MODES.indexOf(state.mode)]
              ]
            }
          </p>

          <AdvancedSettingsDetails
            hint={dict.creationTemplates.advancedOracleHint}
            autoOpen={
              state.maxStaleness.trim() !== "3600" ||
              isTouchMode ||
              bufferStatus === "invalid" ||
              resolution.errorCode === "InvalidMaxStaleness" ||
              resolution.errorCode === "InvalidTouchChallengeWindow"
            }
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={dict.resolvers.chainlinkPrice.maxStalenessLabel}
                hint={dict.resolvers.chainlinkPrice.maxStalenessHint}
              >
                <input
                  type="text"
                  inputMode="numeric"
                  value={state.maxStaleness}
                  onChange={(event) => update({ maxStaleness: event.target.value })}
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <Field
                label={dict.resolvers.chainlinkPrice.touchChallengeWindowLabel}
                hint={dict.resolvers.chainlinkPrice.touchChallengeWindowHint}
              >
                <input
                  type="text"
                  inputMode="numeric"
                  value={isExpiryMode ? "0" : state.touchChallengeWindow}
                  disabled={isExpiryMode}
                  onChange={(event) => update({ touchChallengeWindow: event.target.value })}
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
            </div>

            {isTouchMode ? (
              <p className="text-xs text-[var(--muted)]">
                {`${dict.resolvers.chainlinkPrice.touchChallengeWindowLabel}: >= ${MIN_TOUCH_CHALLENGE_WINDOW.toString()}`}
              </p>
            ) : null}
          </AdvancedSettingsDetails>

          {bufferMessage ? (
            <InlineAlert tone={bufferStatus === "invalid" ? "strong" : "plain"}>
              {bufferMessage}
            </InlineAlert>
          ) : null}
        </div>
      )}

      {errorText ? (
        <p
          className="rounded-xl border border-[var(--warn-border)] bg-[var(--warn-soft)] px-3.5 py-2.5 text-xs font-medium"
          role="alert"
        >
          {errorText}
        </p>
      ) : null}
    </div>
  );
}
