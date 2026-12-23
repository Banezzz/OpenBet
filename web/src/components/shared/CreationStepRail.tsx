"use client";

import React, { type ReactNode } from "react";
import { Check } from "lucide-react";

import { useI18n } from "../Providers";

export interface CreationStep {
  /** Also the DOM id of the matching form section for anchor navigation. */
  id: string;
  /** Display ordinal such as `01`. */
  number: string;
  title: string;
  hint?: string;
  complete?: boolean;
  active?: boolean;
}

export interface CreationStepRailProps {
  steps: ReadonlyArray<CreationStep>;
  /** Without a handler every step is a plain `#id` anchor. */
  onSelectStep?: (id: string) => void;
  className?: string;
}

const STEP_CLASS =
  "flex h-full w-full items-start gap-3 rounded-2xl border px-4 py-3 text-left outline-none transition focus-visible:ring-2 focus-visible:ring-[var(--border-strong)]";

/** Stateless progress rail; must stay free of `useState`. */
export function CreationStepRail({ steps, onSelectStep, className = "" }: CreationStepRailProps) {
  return (
    <ol className={`grid gap-3 sm:grid-cols-3 ${className}`}>
      {steps.map((step) => {
        const stateClass = step.active
          ? "border-[var(--border-strong)] bg-[var(--surface-elevated)] shadow-[0_1px_3px_rgba(0,0,0,0.04)]"
          : "border-[var(--border)] bg-[var(--surface)] hover:border-[var(--muted)]";
        const numberClass = step.complete
          ? "border-[var(--yes-border)] bg-[var(--yes-soft)] text-[var(--yes-fg)]"
          : step.active
            ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]"
            : "border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--muted)]";
        const content = (
          <>
            <span
              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full border font-mono-tabular text-xs font-semibold ${numberClass}`}
            >
              {step.complete ? <Check aria-hidden className="h-3.5 w-3.5" /> : step.number}
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold">{step.title}</span>
              {step.hint ? (
                <span className="mt-0.5 block text-xs leading-relaxed text-[var(--muted)]">
                  {step.hint}
                </span>
              ) : null}
            </span>
          </>
        );
        return (
          <li key={step.id}>
            {onSelectStep ? (
              <button
                type="button"
                onClick={() => onSelectStep(step.id)}
                aria-current={step.active ? "step" : undefined}
                className={`${STEP_CLASS} ${stateClass}`}
              >
                {content}
              </button>
            ) : (
              <a
                href={`#${step.id}`}
                aria-current={step.active ? "step" : undefined}
                className={`${STEP_CLASS} ${stateClass}`}
              >
                {content}
              </a>
            )}
          </li>
        );
      })}
    </ol>
  );
}

export interface CreationStudioShellProps {
  rail?: ReactNode;
  /** Form sections. All of them stay mounted and visible at every step. */
  children: ReactNode;
  preview?: ReactNode;
  className?: string;
}

/** Two-column creation studio: form stack on the left, sticky preview on the right. */
export function CreationStudioShell({
  rail,
  children,
  preview,
  className = "",
}: CreationStudioShellProps) {
  const { dict } = useI18n();
  return (
    <div className={`space-y-6 ${className}`}>
      {rail}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className={`min-w-0 space-y-6 ${preview ? "lg:col-span-7" : "lg:col-span-12"}`}>
          {children}
        </div>
        {preview ? (
          <aside className="min-w-0 space-y-3 self-start lg:sticky lg:top-24 lg:col-span-5">
            <div>
              <h2 className="text-sm font-semibold tracking-tight">{dict.uiV2.livePreviewTitle}</h2>
              <p className="mt-0.5 text-xs text-[var(--muted)]">{dict.uiV2.livePreviewSubtitle}</p>
            </div>
            {preview}
          </aside>
        ) : null}
      </div>
    </div>
  );
}
