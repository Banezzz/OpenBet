"use client";

import React, { useEffect, useReducer } from "react";
import { Check, Copy } from "lucide-react";

import {
  consumeOrReadJustCreated,
  dismissJustCreated,
} from "../../lib/post-creation";
import { useI18n } from "../Providers";
import {
  buildShareUrl,
  copyToClipboard,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  StatusPill,
} from "../ui";

export interface PostCreationCardProps {
  /** Canonical sessionStorage key built with `buildPostCreationEvmKey` or `buildPostCreationSolanaKey`. */
  marketKey: string;
  /** Canonical deep-link query string (without origin). */
  shareQuery: string;
  /** DOM ID wrapping `ShareLinkCard` (defaults to `"market-share"`). */
  shareAnchorId?: string;
  className?: string;
}

interface CardState {
  visible: boolean;
  copied: boolean;
}

type CardAction =
  | { type: "sync"; visible: boolean }
  | { type: "dismiss" }
  | { type: "copied"; value: boolean };

function cardReducer(state: CardState, action: CardAction): CardState {
  switch (action.type) {
    case "sync":
      return { visible: action.visible, copied: false };
    case "dismiss":
      return { visible: false, copied: false };
    case "copied":
      return { ...state, copied: action.value };
    default:
      return state;
  }
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function highlightElement(el: HTMLElement): void {
  el.classList.add("ring-2", "ring-[var(--border-strong)]", "rounded-2xl");
  if (typeof window !== "undefined") {
    window.setTimeout(() => {
      el.classList.remove("ring-2", "ring-[var(--border-strong)]", "rounded-2xl");
    }, 1800);
  }
}

/**
 * Shown at the top of a detail page right after the creator lands on a freshly
 * created market. Reads `sessionStorage` only on the client via `useReducer`
 * so SSR renders nothing and never touches `useState` / `useRef` hook queues.
 */
export function PostCreationCard({
  marketKey,
  shareQuery,
  shareAnchorId = "market-share",
  className = "",
}: PostCreationCardProps) {
  const { dict } = useI18n();
  const [state, dispatch] = useReducer(cardReducer, {
    visible: false,
    copied: false,
  });

  useEffect(() => {
    const active = consumeOrReadJustCreated(marketKey);
    dispatch({ type: "sync", visible: active });
  }, [marketKey]);

  useEffect(() => {
    if (!state.copied || typeof window === "undefined") return;
    const timer = window.setTimeout(() => {
      dispatch({ type: "copied", value: false });
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [state.copied]);

  if (!state.visible) return null;

  const shareUrl = buildShareUrl(shareQuery);

  const handleCopyLink = async () => {
    if (!shareUrl) return;
    const ok = await copyToClipboard(shareUrl);
    if (ok) dispatch({ type: "copied", value: true });
  };

  const handleShowQr = () => {
    if (typeof document === "undefined") return;
    const container = document.getElementById(shareAnchorId);
    if (!container) return;
    const qrDetails = container.querySelector("details");
    if (qrDetails) {
      qrDetails.setAttribute("open", "");
    }
    container.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "start",
    });
    highlightElement(container);
  };

  const handleEnableAlerts = () => {
    if (typeof document === "undefined") return;
    const bellWrapper = document.querySelector<HTMLElement>('[data-testid="notify-bell"]');
    if (!bellWrapper) return;
    bellWrapper.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "center",
    });
    highlightElement(bellWrapper);
    const bellButton = bellWrapper.querySelector<HTMLButtonElement>("button");
    bellButton?.focus({ preventScroll: true });
  };

  const handleDismiss = () => {
    dismissJustCreated(marketKey);
    dispatch({ type: "dismiss" });
  };

  return (
    <section
      data-post-creation-card=""
      aria-label={dict.nextSteps.title}
      className={`space-y-3.5 rounded-2xl border border-[var(--yes-border)] bg-[var(--yes-soft)] p-5 shadow-[0_2px_8px_rgba(0,0,0,0.04)] ${className}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone="yes">{dict.nextSteps.liveBadge}</StatusPill>
            <h2 className="text-base font-semibold tracking-tight text-[var(--fg)]">
              {dict.nextSteps.title}
            </h2>
          </div>
          <p className="text-sm leading-relaxed text-[var(--muted)]">
            {dict.nextSteps.description}
          </p>
        </div>
        <button
          type="button"
          onClick={handleDismiss}
          className={`${SMALL_BUTTON_CLASS} shrink-0`}
        >
          {dict.nextSteps.dismissAction}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void handleCopyLink()}
          className={PRIMARY_BUTTON_CLASS}
        >
          {state.copied ? (
            <Check aria-hidden className="h-3.5 w-3.5" />
          ) : (
            <Copy aria-hidden className="h-3.5 w-3.5" />
          )}
          <span>{state.copied ? dict.common.copied : dict.nextSteps.copyLinkAction}</span>
        </button>
        <button
          type="button"
          onClick={handleShowQr}
          className={SECONDARY_BUTTON_CLASS}
        >
          {dict.nextSteps.showQrAction}
        </button>
        <button
          type="button"
          onClick={handleEnableAlerts}
          className={SECONDARY_BUTTON_CLASS}
        >
          {dict.nextSteps.enableAlertsAction}
        </button>
      </div>
    </section>
  );
}
