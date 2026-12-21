import { Suspense } from "react";

import { MarketRouter } from "../components/MarketRouter";

export default function HomePage() {
  return (
    <Suspense
      fallback={
        <div className="space-y-4" aria-hidden>
          <div className="h-8 w-48 bg-[var(--surface)]" />
          <div className="h-24 w-full border border-[var(--border)] bg-[var(--surface)]" />
          <div className="h-40 w-full border border-[var(--border)] bg-[var(--surface)]" />
        </div>
      }
    >
      <MarketRouter />
    </Suspense>
  );
}
