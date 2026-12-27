"use client";

import React, { useEffect, useId, useState, type ReactNode } from "react";

import { useI18n } from "../Providers";
import { PRIMARY_BUTTON_CLASS } from "../ui";

export interface StickyBetSlipLayoutProps {
  /** Full-width breadcrumb / title bar above the grid. */
  hero?: ReactNode;
  /** DOM slot 1: the accept / fill / stake slip. */
  activeSlip?: ReactNode;
  /** DOM slot 2: market narrative and resolver studios. */
  main: ReactNode;
  /** DOM slot 3: claim and other post-resolution actions. */
  postResolutionSlip?: ReactNode;
  className?: string;
}

/** Height reserved under the content for the fixed mobile action bar. */
const MOBILE_BAR_PADDING_CLASS = "max-lg:pb-[calc(5.5rem+env(safe-area-inset-bottom))]";

/**
 * Flat 12-column detail layout. Explicit grid placement puts both slips in the
 * right column on desktop while the DOM order stays
 * `activeSlip` → `main` → `postResolutionSlip`. E2E relies on that order: the
 * same action label appears in the slip, a studio, and the claim card, and is
 * told apart with `.first()` / `.last()`.
 *
 * Below `lg` the visual order is `main` → slips through CSS `order` only, so a
 * phone reads the market before the bet form, and a fixed bottom bar jumps to
 * the slip while it is off screen.
 *
 * The trailing `1fr` row absorbs the height of `main`, which spans all rows;
 * otherwise it would be shared out and push the two slips apart. A lone slip
 * spans every row so it can stay sticky for the full length of `main`.
 */
export function StickyBetSlipLayout({
  hero,
  activeSlip,
  main,
  postResolutionSlip,
  className = "",
}: StickyBetSlipLayoutProps) {
  const hasActive = Boolean(activeSlip);
  const hasPost = Boolean(postResolutionSlip);
  const slipId = useId();
  const activeSlipId = `${slipId}active`;
  const postSlipId = `${slipId}post`;
  const mobileTarget = hasActive ? "active" : hasPost ? "post" : null;
  return (
    <div className={`space-y-6 ${mobileTarget ? MOBILE_BAR_PADDING_CLASS : ""} ${className}`}>
      {hero}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:grid-rows-[auto_auto_auto_1fr]">
        {hasActive ? (
          <div
            id={activeSlipId}
            tabIndex={-1}
            className={`min-w-0 scroll-mt-4 space-y-6 self-start outline-none max-lg:order-2 lg:sticky lg:top-24 lg:col-span-5 lg:col-start-8 lg:row-start-1 ${
              hasPost ? "" : "lg:row-span-4"
            }`}
          >
            {activeSlip}
          </div>
        ) : null}
        <div
          className={`min-w-0 space-y-6 max-lg:order-1 lg:col-start-1 lg:row-span-4 lg:row-start-1 ${
            hasActive || hasPost ? "lg:col-span-7" : "lg:col-span-12"
          }`}
        >
          {main}
        </div>
        {hasPost ? (
          <div
            id={postSlipId}
            tabIndex={-1}
            className={`min-w-0 scroll-mt-4 space-y-6 self-start outline-none max-lg:order-3 lg:col-span-5 lg:col-start-8 ${
              hasActive ? "lg:row-start-2" : "lg:sticky lg:top-24 lg:row-span-4 lg:row-start-1"
            }`}
          >
            {postResolutionSlip}
          </div>
        ) : null}
      </div>
      {/* Last child: its state hooks run after every slot. */}
      {mobileTarget ? (
        <MobileSlipBar
          targetId={mobileTarget === "active" ? activeSlipId : postSlipId}
          target={mobileTarget}
        />
      ) : null}
    </div>
  );
}

/**
 * Fixed bottom CTA shown below `lg` while the target slip is out of view. It
 * scrolls the slip into view and moves focus into it.
 */
function MobileSlipBar({ targetId, target }: { targetId: string; target: "active" | "post" }) {
  const { dict } = useI18n();
  const [slipOffscreen, setSlipOffscreen] = useState(false);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const element = document.getElementById(targetId);
    if (!element || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (entry) setSlipOffscreen(!entry.isIntersecting);
      },
      { threshold: 0.05 },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [targetId]);

  if (!slipOffscreen) return null;

  const jumpToSlip = () => {
    const element = document.getElementById(targetId);
    if (!element) return;
    const reduceMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
    element.focus({ preventScroll: true });
  };

  return (
    <div
      data-mobile-slip-bar=""
      className="fixed inset-x-0 bottom-0 z-30 border-t border-[var(--border)] bg-[color-mix(in_srgb,var(--bg)_92%,transparent)] px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-3 backdrop-blur-md lg:hidden"
    >
      <button
        type="button"
        onClick={jumpToSlip}
        aria-controls={targetId}
        className={`${PRIMARY_BUTTON_CLASS} w-full py-3 text-base`}
      >
        {target === "active" ? dict.mobileBar.openSlip : dict.mobileBar.openActions}
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          className="h-4 w-4"
        >
          <path d="m4 6 4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
    </div>
  );
}
