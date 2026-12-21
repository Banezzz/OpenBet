"use client";

import { useMemo } from "react";
import { useSearchParams } from "next/navigation";

import { resolveMarketRoute } from "./market-routing";
import { useI18n } from "./Providers";
import { CoreBetDetail } from "./CoreBetDetail";
import { CoreDesk } from "./CoreDesk";
import { MarketExplorer } from "./MarketExplorer";
import { PoolDesk } from "./PoolDesk";
import { PoolDetail } from "./PoolDetail";
import { Card, PRIMARY_BUTTON_CLASS, useNavigateQuery } from "./ui";

export function MarketRouter() {
  const { dict } = useI18n();
  const navigateQuery = useNavigateQuery();
  const searchParams = useSearchParams();
  const rawQuery = searchParams.toString();
  const route = useMemo(() => resolveMarketRoute(rawQuery), [rawQuery]);

  if (route.view === "core-detail") {
    const market = route.market;
    return <CoreBetDetail key={rawQuery} market={market} />;
  }
  if (route.view === "pool-detail") {
    const market = route.market;
    return <PoolDetail key={rawQuery} market={market} />;
  }
  if (route.view === "core-desk") return <CoreDesk />;
  if (route.view === "pool-desk") return <PoolDesk />;
  if (route.view === "invalid") {
    return (
      <Card title={dict.common.invalidInput}>
        <div className="space-y-3">
          <p className="text-sm text-[var(--muted)]">{dict.common.notFound}</p>
          <button
            type="button"
            onClick={() => navigateQuery("")}
            className={PRIMARY_BUTTON_CLASS}
          >
            {dict.common.back}
          </button>
        </div>
      </Card>
    );
  }
  return <MarketExplorer />;
}
