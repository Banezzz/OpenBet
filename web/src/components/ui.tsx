"use client";

import { useRouter } from "next/navigation";
import { useCallback, useId, useState, type ReactNode } from "react";
import { Check, Copy, Loader2 } from "lucide-react";

import { useI18n } from "./Providers";
import { formatUtcTimestamp, parseDateTimeLocalToTimestamp } from "./guards";

export const INPUT_CLASS =
  "w-full border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--fg)] outline-none transition-colors placeholder:text-[var(--muted)] focus:border-[var(--border-strong)] disabled:cursor-not-allowed disabled:opacity-50";
export const PRIMARY_BUTTON_CLASS =
  "inline-flex items-center justify-center gap-2 border border-[var(--accent)] bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--accent-fg)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40";
export const SECONDARY_BUTTON_CLASS =
  "inline-flex items-center justify-center gap-2 border border-[var(--border-strong)] bg-[var(--surface-elevated)] px-3 py-2 text-sm font-medium text-[var(--fg)] transition-colors hover:bg-[var(--surface)] disabled:cursor-not-allowed disabled:opacity-40";
export const SMALL_BUTTON_CLASS =
  "inline-flex items-center justify-center gap-1 border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-xs text-[var(--fg)] transition-colors hover:border-[var(--border-strong)] disabled:cursor-not-allowed disabled:opacity-40";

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
    <section className={`border border-[var(--border)] bg-[var(--surface-elevated)] ${className}`}>
      {hasHeader ? (
        <header className="flex flex-col gap-3 border-b border-[var(--border)] px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              {title ? <h2 className="text-base font-semibold tracking-tight">{title}</h2> : null}
              {badge}
            </div>
            {description ? (
              <p className="mt-1 max-w-3xl text-sm text-[var(--muted)]">{description}</p>
            ) : null}
          </div>
          {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
        </header>
      ) : null}
      <div className="p-4">{children}</div>
    </section>
  );
}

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
      <label htmlFor={htmlFor} className="block text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
        {label}
      </label>
      {children}
      {error ? <p className="text-xs text-[var(--fg)]">{error}</p> : null}
      {hint && !error ? <p className="text-xs text-[var(--muted)]">{hint}</p> : null}
    </div>
  );
}

export function DataRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 border-b border-[var(--border)] py-2 last:border-b-0 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
      <dt className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">{label}</dt>
      <dd className="min-w-0 break-all text-sm font-mono-tabular">{children}</dd>
    </div>
  );
}

export function StatusPill({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center border border-[var(--border-strong)] px-2 py-0.5 text-xs font-medium uppercase tracking-wide font-mono-tabular">
      {children}
    </span>
  );
}

export function InlineAlert({
  title,
  children,
  tone = "strong",
}: {
  title?: ReactNode;
  children?: ReactNode;
  tone?: "strong" | "plain";
}) {
  const toneClass =
    tone === "strong"
      ? "border border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]"
      : "border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--fg)]";
  return (
    <div className={`flex items-start gap-2 px-4 py-3 text-sm ${toneClass}`} role="status">
      <span className="mt-0.5 shrink-0" aria-hidden>
        !
      </span>
      <div className="min-w-0 space-y-1">
        {title ? <p className="font-semibold">{title}</p> : null}
        {children ? <div className="text-sm opacity-90">{children}</div> : null}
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
