import { Suspense } from "react";

import { MarketRouter } from "../components/MarketRouter";

export default function HomePage() {
  return (
    <Suspense
      fallback={
        <div className="animate-pulse space-y-6" aria-hidden>
          <div className="h-44 w-full rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)]" />
          <div className="h-10 w-72 max-w-full rounded-full bg-[var(--surface)]" />
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {[0, 1, 2].map((index) => (
              <div
                key={index}
                className="h-56 rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)]"
              />
            ))}
          </div>
        </div>
      }
    >
      <MarketRouter />
    </Suspense>
  );
}
