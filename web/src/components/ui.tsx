"use client";

import { useRouter } from "next/navigation";
import { useCallback, useId, useState, type ReactNode } from "react";
import { AlertTriangle, Check, Copy, Loader2 } from "lucide-react";

import { useI18n } from "./Providers";
import { formatUtcTimestamp, parseDateTimeLocalToTimestamp } from "./guards";

const FOCUS_RING_CLASS =
  "outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-strong)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg)]";

export const INPUT_CLASS =
  "w-full min-w-0 max-w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3.5 py-2.5 text-sm text-[var(--fg)] outline-none transition placeholder:text-[var(--muted)] hover:border-[var(--muted)] focus:border-[var(--border-strong)] focus:ring-2 focus:ring-[var(--border)] disabled:cursor-not-allowed disabled:opacity-50";
export const PRIMARY_BUTTON_CLASS = `inline-flex items-center justify-center gap-2 rounded-xl border border-[var(--accent)] bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--accent-fg)] shadow-[0_1px_2px_rgba(0,0,0,0.08)] transition hover:opacity-90 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100 ${FOCUS_RING_CLASS}`;
export const SECONDARY_BUTTON_CLASS = `inline-flex items-center justify-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] px-4 py-2.5 text-sm font-medium text-[var(--fg)] shadow-[0_1px_2px_rgba(0,0,0,0.04)] transition hover:border-[var(--border-strong)] hover:bg-[var(--surface)] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100 ${FOCUS_RING_CLASS}`;
export const SMALL_BUTTON_CLASS = `inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--fg)] transition hover:border-[var(--border-strong)] hover:bg-[var(--surface)] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100 ${FOCUS_RING_CLASS}`;

export function Spinner({ className = "" }: { className?: string }) {
  return <Loader2 aria-hidden className={`h-4 w-4 animate-spin ${className}`} />;
}

export function buildShareUrl(query: string): string {
  const normalized = query.replace(/^\?/, "");
  if (typeof window === "undefined") return normalized ? `?${normalized}` : "";
  let pathname = window.location.pathname;
  if (pathname.endsWith("/index.html")) {
    pathname = pathname.slice(0, -"index.html".length);
  } else if (!pathname.endsWith("/") && !pathname.split("/").pop()?.includes(".")) {
    pathname = `${pathname}/`;
  }
  const base = `${window.location.origin}${pathname}`;
  return normalized ? `${base}?${normalized}` : base;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to the legacy copy path below.
    }
  }
  if (typeof document === "undefined") return false;
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function CopyButton({
  value,
  label,
  className,
}: {
  value: string;
  label?: string;
  className?: string;
}) {
  const { dict } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const ok = await copyToClipboard(value);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <button type="button" onClick={handleCopy} className={className ?? SECONDARY_BUTTON_CLASS}>
      {copied ? (
        <Check aria-hidden className="h-3.5 w-3.5" />
      ) : (
        <Copy aria-hidden className="h-3.5 w-3.5" />
      )}
      <span className="font-sans">{copied ? dict.common.copied : label ?? dict.common.copy}</span>
    </button>
  );
}

export function useNavigateQuery() {
  const router = useRouter();
  return useCallback(
    (query?: string | URLSearchParams) => {
      const raw =
        typeof query === "string"
          ? query.replace(/^\?/, "")
          : query
            ? query.toString()
            : "";
      router.push(raw ? `/?${raw}` : "/", { scroll: false });
    },
    [router],
  );
}

export function Card({
  title,
  description,
  badge,
  actions,
  children,
  className = "",
}: {
  title?: ReactNode;
  description?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const hasHeader = Boolean(title || description || badge || actions);
  return (
    <section
      className={`rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] shadow-[0_1px_3px_rgba(0,0,0,0.04)] transition-colors ${className}`}
    >
      {hasHeader ? (
        <header className="flex flex-col gap-3 border-b border-[var(--border-subtle)] px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              {title ? <h2 className="text-base font-semibold tracking-tight">{title}</h2> : null}
              {badge}
            </div>
            {description ? (
              <p className="mt-1 max-w-3xl text-sm leading-relaxed text-[var(--muted)]">{description}</p>
            ) : null}
          </div>
          {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
        </header>
      ) : null}
      <div className="p-5">{children}</div>
    </section>
  );
}

/**
 * `<label>` renders only `label` and stays a direct sibling of `children`:
 * the E2E `fieldControl` and SSR `inputAfterLabel` helpers both resolve the
 * control through that exact structure.
 */
export function Field({
  label,
  hint,
  error,
  htmlFor,
  children,
  className = "",
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  htmlFor?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`space-y-1.5 ${className}`}>
      <label htmlFor={htmlFor} className="block text-[13px] font-medium text-[var(--fg)]">
        {label}
      </label>
      {children}
      {error ? <p className="text-xs font-medium text-[var(--no-fg)]">{error}</p> : null}
      {hint && !error ? <p className="text-xs leading-relaxed text-[var(--muted)]">{hint}</p> : null}
    </div>
  );
}

export function DataRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 border-b border-[var(--border-subtle)] py-2.5 last:border-b-0 sm:flex-row sm:items-baseline sm:justify-between sm:gap-6">
      <dt className="shrink-0 text-xs font-medium text-[var(--muted)]">{label}</dt>
      <dd className="min-w-0 break-all text-sm font-mono-tabular sm:text-right">{children}</dd>
    </div>
  );
}

export type StatusPillTone = "neutral" | "yes" | "no" | "warn" | "accent";

const STATUS_PILL_TONE_CLASS: Record<StatusPillTone, string> = {
  neutral: "border-[var(--border)] bg-[var(--surface)] text-[var(--fg)]",
  yes: "border-[var(--yes-border)] bg-[var(--yes-soft)] text-[var(--yes-fg)]",
  no: "border-[var(--no-border)] bg-[var(--no-soft)] text-[var(--no-fg)]",
  warn: "border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn-fg)]",
  accent: "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]",
};

/** Tone is styling only: the pill never adds text, so exact-text queries keep matching. */
export function StatusPill({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: StatusPillTone;
}) {
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium tabular-nums ${STATUS_PILL_TONE_CLASS[tone]}`}
    >
      {children}
    </span>
  );
}

export type InlineAlertTone = "strong" | "plain" | "warn" | "success";

/**
 * Callers nest buttons styled with `--accent` / `--accent-fg` inside `strong`
 * alerts, so that tone remaps both tokens for its subtree to stay legible on
 * the tinted surface.
 */
const INLINE_ALERT_TONE_CLASS: Record<InlineAlertTone, { root: string; icon: string }> = {
  strong: {
    root: "border-[var(--no-border)] bg-[var(--no-soft)] text-[var(--fg)] [--accent-fg:var(--no-fg)] [--accent:var(--surface-elevated)]",
    icon: "text-[var(--no-fg)]",
  },
  plain: {
    root: "border-[var(--border)] bg-[var(--surface)] text-[var(--fg)]",
    icon: "text-[var(--muted)]",
  },
  warn: {
    root: "border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--fg)]",
    icon: "text-[var(--warn-fg)]",
  },
  success: {
    root: "border-[var(--yes-border)] bg-[var(--yes-soft)] text-[var(--fg)]",
    icon: "text-[var(--yes-fg)]",
  },
};

export function InlineAlert({
  title,
  children,
  tone = "strong",
}: {
  title?: ReactNode;
  children?: ReactNode;
  tone?: InlineAlertTone;
}) {
  const toneClass = INLINE_ALERT_TONE_CLASS[tone];
  const Icon = tone === "success" ? Check : AlertTriangle;
  return (
    <div
      className={`flex items-start gap-3 rounded-xl border px-4 py-3 text-sm ${toneClass.root}`}
      role="status"
    >
      <Icon aria-hidden className={`mt-0.5 h-4 w-4 shrink-0 ${toneClass.icon}`} />
      <div className="min-w-0 flex-1 space-y-1">
        {title ? <p className="font-semibold">{title}</p> : null}
        {children ? <div className="text-sm leading-relaxed">{children}</div> : null}
      </div>
    </div>
  );
}

export function DeadlineInput({
  label,
  value,
  onChange,
  hint,
  error,
  disabled,
}: {
  label: ReactNode;
  value: string;
  onChange: (value: string) => void;
  hint?: ReactNode;
  error?: ReactNode;
  disabled?: boolean;
}) {
  const id = useId();
  const parsed = parseDateTimeLocalToTimestamp(value);
  const utc = formatUtcTimestamp(parsed);
  return (
    <Field label={label} hint={hint} error={error} htmlFor={id}>
      <input
        id={id}
        type="datetime-local"
        step={60}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        className={`${INPUT_CLASS} font-mono-tabular`}
      />
      {utc ? <p className="font-mono-tabular text-xs text-[var(--muted)]">{utc}</p> : null}
    </Field>
  );
}

export function BytesLine({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <span className={`break-all font-mono-tabular text-xs ${className}`}>{children}</span>
  );
}
