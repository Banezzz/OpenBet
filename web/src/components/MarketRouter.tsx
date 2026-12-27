"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo } from "react";
import { useSearchParams } from "next/navigation";

import { resolveMarketRoute } from "./market-routing";
import { useI18n, useSolana } from "./Providers";
import { Card, PRIMARY_BUTTON_CLASS, useNavigateQuery } from "./ui";

function RouteLoadingCard() {
  const { dict } = useI18n();
  return (
    <div
      role="status"
      className="space-y-6 rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)]"
    >
      <span className="sr-only">{dict.common.loading}</span>
      <div aria-hidden className="animate-pulse space-y-6">
        <div className="space-y-3">
          <div className="h-7 w-64 max-w-full rounded-lg bg-[var(--surface)]" />
          <div className="h-4 w-96 max-w-full rounded-lg bg-[var(--surface)]" />
        </div>
        <div className="grid gap-4 lg:grid-cols-12">
          <div className="h-56 rounded-xl bg-[var(--surface)] lg:col-span-7" />
          <div className="h-56 rounded-xl bg-[var(--surface)] lg:col-span-5" />
        </div>
      </div>
    </div>
  );
}

const MarketExplorer = dynamic(
  () => import("./MarketExplorer").then((module) => module.MarketExplorer),
  { loading: RouteLoadingCard },
);
const CreateMarketHub = dynamic(
  () => import("./CreateMarketHub").then((module) => module.CreateMarketHub),
  { loading: RouteLoadingCard },
);
const CoreDesk = dynamic(
  () => import("./CoreDesk").then((module) => module.CoreDesk),
  { loading: RouteLoadingCard },
);
const PoolDesk = dynamic(
  () => import("./PoolDesk").then((module) => module.PoolDesk),
  { loading: RouteLoadingCard },
);
const OrderDesk = dynamic(
  () => import("./OrderDesk").then((module) => module.OrderDesk),
  { loading: RouteLoadingCard },
);
const CoreBetDetail = dynamic(
  () => import("./CoreBetDetail").then((module) => module.CoreBetDetail),
  { loading: RouteLoadingCard },
);
const PoolDetail = dynamic(
  () => import("./PoolDetail").then((module) => module.PoolDetail),
  { loading: RouteLoadingCard },
);
const OrderDetail = dynamic(
  () => import("./OrderDetail").then((module) => module.OrderDetail),
  { loading: RouteLoadingCard },
);
const PortfolioDashboard = dynamic(
  () => import("./PortfolioDashboard").then((module) => module.PortfolioDashboard),
  { loading: RouteLoadingCard },
);
const SolanaMarketExplorer = dynamic(
  () => import("./solana/SolanaMarketExplorer").then((module) => module.SolanaMarketExplorer),
  { loading: RouteLoadingCard },
);
const SolanaCoreDesk = dynamic(
  () => import("./solana/SolanaCoreDesk").then((module) => module.SolanaCoreDesk),
  { loading: RouteLoadingCard },
);
const SolanaPoolDesk = dynamic(
  () => import("./solana/SolanaPoolDesk").then((module) => module.SolanaPoolDesk),
  { loading: RouteLoadingCard },
);
const SolanaOrderDesk = dynamic(
  () => import("./solana/SolanaOrderDesk").then((module) => module.SolanaOrderDesk),
  { loading: RouteLoadingCard },
);
const SolanaCoreBetDetail = dynamic(
  () => import("./solana/SolanaCoreBetDetail").then((module) => module.SolanaCoreBetDetail),
  { loading: RouteLoadingCard },
);
const SolanaPoolDetail = dynamic(
  () => import("./solana/SolanaPoolDetail").then((module) => module.SolanaPoolDetail),
  { loading: RouteLoadingCard },
);
const SolanaOrderDetail = dynamic(
  () => import("./solana/SolanaOrderDetail").then((module) => module.SolanaOrderDetail),
  { loading: RouteLoadingCard },
);
const SolanaPortfolioDashboard = dynamic(
  () =>
    import("./solana/SolanaPortfolioDashboard").then(
      (module) => module.SolanaPortfolioDashboard,
    ),
  { loading: RouteLoadingCard },
);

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
  if (route.view === "solana-order-detail") {
    return (
      <SolanaOrderDetail key={`${rawQuery}:${activeCluster}`} market={route.market} />
    );
  }
  if (route.view === "solana-create-hub") return <CreateMarketHub family="solana" />;
  if (route.view === "solana-core-desk") return <SolanaCoreDesk />;
  if (route.view === "solana-pool-desk") return <SolanaPoolDesk />;
  if (route.view === "solana-order-desk") return <SolanaOrderDesk />;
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
  if (route.view === "order-detail") {
    return <OrderDetail key={rawQuery} market={route.market} />;
  }
  if (route.view === "create-hub") return <CreateMarketHub family="evm" />;
  if (route.view === "core-desk") return <CoreDesk />;
  if (route.view === "pool-desk") return <PoolDesk />;
  if (route.view === "order-desk") return <OrderDesk />;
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
