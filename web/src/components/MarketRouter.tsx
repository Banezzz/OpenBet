"use client";

import { useEffect, useMemo } from "react";
import { useSearchParams } from "next/navigation";

import { resolveMarketRoute } from "./market-routing";
import { useI18n, useSolana } from "./Providers";
import { CoreBetDetail } from "./CoreBetDetail";
import { CoreDesk } from "./CoreDesk";
import { MarketExplorer } from "./MarketExplorer";
import { PoolDesk } from "./PoolDesk";
import { PoolDetail } from "./PoolDetail";
import { PortfolioDashboard } from "./PortfolioDashboard";
import { SolanaCoreBetDetail } from "./solana/SolanaCoreBetDetail";
import { SolanaCoreDesk } from "./solana/SolanaCoreDesk";
import { SolanaMarketExplorer } from "./solana/SolanaMarketExplorer";
import { SolanaPoolDesk } from "./solana/SolanaPoolDesk";
import { SolanaPoolDetail } from "./solana/SolanaPoolDetail";
import { SolanaPortfolioDashboard } from "./solana/SolanaPortfolioDashboard";
import { Card, PRIMARY_BUTTON_CLASS, useNavigateQuery } from "./ui";

export function MarketRouter() {
  const { dict } = useI18n();
  const { activeCluster, chainFamily, syncChainFamilyFromQuery } = useSolana();
  const navigateQuery = useNavigateQuery();
  const searchParams = useSearchParams();
  const rawQuery = searchParams.toString();
  const route = useMemo(() => resolveMarketRoute(rawQuery), [rawQuery]);

  useEffect(() => {
    syncChainFamilyFromQuery(rawQuery);
  }, [rawQuery, syncChainFamilyFromQuery]);

  if (route.view === "solana-core-detail") {
    return (
      <SolanaCoreBetDetail key={`${rawQuery}:${activeCluster}`} market={route.market} />
    );
  }
  if (route.view === "solana-pool-detail") {
    return (
      <SolanaPoolDetail key={`${rawQuery}:${activeCluster}`} market={route.market} />
    );
  }
  if (route.view === "solana-core-desk") return <SolanaCoreDesk />;
  if (route.view === "solana-pool-desk") return <SolanaPoolDesk />;
  if (route.view === "solana-portfolio") return <SolanaPortfolioDashboard />;
  if (route.view === "solana-explorer") return <SolanaMarketExplorer />;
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
  if (route.view === "portfolio") return <PortfolioDashboard />;
  if (route.view === "invalid") {
    const invalidBackQuery =
      rawQuery.includes("family=solana") || chainFamily === "solana" ? "family=solana" : "";
    return (
      <Card title={dict.common.invalidInput}>
        <div className="space-y-3">
          <p className="text-sm text-[var(--muted)]">{dict.common.notFound}</p>
          <button
            type="button"
            onClick={() => navigateQuery(invalidBackQuery)}
            className={PRIMARY_BUTTON_CLASS}
          >
            {dict.common.back}
          </button>
        </div>
      </Card>
    );
  }
  if (rawQuery === "" && chainFamily === "solana") {
    return <SolanaMarketExplorer />;
  }
  return <MarketExplorer />;
}
