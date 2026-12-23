import React, { type ReactNode } from "react";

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

/**
 * Flat 12-column detail layout. Explicit grid placement puts both slips in the
 * right column on desktop while the DOM order stays
 * `activeSlip` → `main` → `postResolutionSlip`. E2E relies on that order: the
 * same action label appears in the slip, a studio, and the claim card, and is
 * told apart with `.first()` / `.last()`.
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
  return (
    <div className={`space-y-6 ${className}`}>
      {hero}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:grid-rows-[auto_auto_auto_1fr]">
        {hasActive ? (
          <div
            className={`min-w-0 space-y-6 self-start lg:sticky lg:top-24 lg:col-span-5 lg:col-start-8 lg:row-start-1 ${
              hasPost ? "" : "lg:row-span-4"
            }`}
          >
            {activeSlip}
          </div>
        ) : null}
        <div
          className={`min-w-0 space-y-6 lg:col-start-1 lg:row-span-4 lg:row-start-1 ${
            hasActive || hasPost ? "lg:col-span-7" : "lg:col-span-12"
          }`}
        >
          {main}
        </div>
        {hasPost ? (
          <div
            className={`min-w-0 space-y-6 self-start lg:col-span-5 lg:col-start-8 ${
              hasActive ? "lg:row-start-2" : "lg:sticky lg:top-24 lg:row-span-4 lg:row-start-1"
            }`}
          >
            {postResolutionSlip}
          </div>
        ) : null}
      </div>
    </div>
  );
}
