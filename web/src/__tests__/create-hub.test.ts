import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getDictionary } from "../i18n";
import { resolveMarketRoute } from "../components/market-routing";
import { CreateMarketHub, DeskModeSwitcher } from "../components/CreateMarketHub";
import { activeNavKey } from "../components/Header";
import { ResolverOptionCard } from "../components/ResolverConfigForm";

(globalThis as unknown as { React: typeof React }).React = React;

const pushSpy = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushSpy, replace: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({ address: undefined, isConnected: false }),
  useConnect: () => ({ connectors: [], connectAsync: vi.fn(), isPending: false }),
  useDisconnect: () => ({ disconnect: vi.fn() }),
  useSwitchChain: () => ({ switchChainAsync: vi.fn(), isPending: false }),
}));

vi.mock("../components/Providers", async () => {
  const i18n = await vi.importActual<typeof import("../i18n")>("../i18n");
  return {
    COINBASE_WALLET_CONNECTOR_ID: "coinbaseWalletSDK",
    useI18n: () => ({
      locale: "en" as const,
      setLocale: () => {},
      dict: i18n.getDictionary("en"),
    }),
    useTheme: () => ({ theme: "system" as const, setTheme: () => {} }),
    useDeploymentOverride: () => ({
      activeChainId: 8453,
      walletChainId: 8453,
      walletOnUnsupportedChain: false,
      resolvedDeployment: {
        contracts: null,
        isCustomOverride: false,
        source: "registry",
      },
      clearChainOverride: () => {},
      bytecodeStatus: { missing: [], checking: false, checked: false, rpcError: false },
      recheckBytecode: () => {},
    }),
    useChainTimestamp: () => ({
      chainNow: null,
      refreshChainTimestamp: async () => {},
    }),
    useSolana: () => ({
      chainFamily: "evm" as const,
      setChainFamily: () => {},
      activeCluster: "devnet" as const,
      setActiveCluster: () => {},
      resolvedSolanaDeployment: { programId: null, isCustomOverride: false },
      programImmutability: null,
      refreshProgramImmutability: async () => {},
      clearClusterOverride: () => {},
      solanaClockNow: null,
      refreshSolanaClock: async () => {},
      solanaWallet: {
        publicKey: null,
        wallets: [],
        isConnecting: false,
        connect: async () => null,
        disconnect: async () => {},
      },
    }),
  };
});

describe("CreateMarketHub and simplified header nav", () => {
  const dict = getDictionary("en");

  beforeEach(() => {
    pushSpy.mockReset();
  });

  it("routes ?view=create for EVM and Solana while keeping all existing routes intact", () => {
    expect(resolveMarketRoute("?view=create")).toEqual({ view: "create-hub" });
    expect(resolveMarketRoute("?family=evm&view=create")).toEqual({ view: "create-hub" });
    expect(resolveMarketRoute("?family=solana&view=create")).toEqual({
      view: "solana-create-hub",
    });
    expect(resolveMarketRoute("?view=core")).toEqual({ view: "core-desk" });
    expect(resolveMarketRoute("?view=pool")).toEqual({ view: "pool-desk" });
    expect(resolveMarketRoute("?view=order")).toEqual({ view: "order-desk" });
    expect(resolveMarketRoute("?view=portfolio")).toEqual({ view: "portfolio" });
    expect(resolveMarketRoute("?family=solana&view=core")).toEqual({ view: "solana-core-desk" });
    expect(resolveMarketRoute("?family=solana&view=pool")).toEqual({ view: "solana-pool-desk" });
    expect(resolveMarketRoute("?family=solana&view=order")).toEqual({
      view: "solana-order-desk",
    });
    expect(resolveMarketRoute("?family=solana&view=portfolio")).toEqual({
      view: "solana-portfolio",
    });
  });

  it("highlights the Create header tab across the create hub and all 6 creation desks", () => {
    expect(activeNavKey("explorer")).toBe("home");
    expect(activeNavKey("solana-explorer")).toBe("home");
    expect(activeNavKey("create-hub")).toBe("create");
    expect(activeNavKey("solana-create-hub")).toBe("create");
    expect(activeNavKey("core-desk")).toBe("create");
    expect(activeNavKey("pool-desk")).toBe("create");
    expect(activeNavKey("order-desk")).toBe("create");
    expect(activeNavKey("solana-core-desk")).toBe("create");
    expect(activeNavKey("solana-pool-desk")).toBe("create");
    expect(activeNavKey("solana-order-desk")).toBe("create");
    expect(activeNavKey("portfolio")).toBe("portfolio");
    expect(activeNavKey("solana-portfolio")).toBe("portfolio");
    expect(activeNavKey("invalid")).toBeNull();
  });

  it("renders the three scenario cards for EVM and Solana", () => {
    const evmHtml = renderToStaticMarkup(React.createElement(CreateMarketHub, { family: "evm" }));
    expect(evmHtml).toContain(dict.createHub.title);
    expect(evmHtml).toContain(dict.createHub.core.title);
    expect(evmHtml).toContain(dict.createHub.pool.title);
    expect(evmHtml).toContain(dict.createHub.order.title.replace(/&/g, "&amp;"));
    expect(evmHtml).toContain("Base");

    const solanaHtml = renderToStaticMarkup(
      React.createElement(CreateMarketHub, { family: "solana" }),
    );
    expect(solanaHtml).toContain(dict.family.solana);
    expect(solanaHtml).toContain(dict.solana.clusters.devnet);
    expect(solanaHtml).toContain(dict.createHub.core.cta);
    expect(solanaHtml).toContain(dict.createHub.pool.cta);
    expect(solanaHtml).toContain(dict.createHub.order.cta);
  });

  it("marks the active pill in DeskModeSwitcher", () => {
    const html = renderToStaticMarkup(
      React.createElement(DeskModeSwitcher, { family: "evm", active: "pool" }),
    );
    expect(html).toContain(dict.createHub.core.shortLabel);
    expect(html).toContain(dict.createHub.pool.shortLabel);
    expect(html).toContain(dict.createHub.order.shortLabel);
    const activeMatch = html.match(/<button[^>]*aria-current="page"[^>]*>([^<]+)<\/button>/);
    expect(activeMatch?.[1]).toBe(dict.createHub.pool.shortLabel);
  });

  it("renders plain-language title with protocol subtitle inside ResolverOptionCard button", () => {
    const optimisticHtml = renderToStaticMarkup(
      React.createElement(ResolverOptionCard, {
        icon: "bond",
        title: dict.createHub.resolverLabels.optimisticProposal,
        subtitle: dict.resolvers.optimisticBond.title,
        description: dict.resolvers.optimisticBond.description,
        active: false,
        onSelect: () => {},
      }),
    );
    expect(optimisticHtml).toMatch(/<button\b[^>]*>[\s\S]*Open Proposal \+ Dispute Bond[\s\S]*Optimistic Bond Resolver[\s\S]*<\/button>/i);

    const pythHtml = renderToStaticMarkup(
      React.createElement(ResolverOptionCard, {
        icon: "oracle",
        title: dict.createHub.resolverLabels.autoPriceFeed,
        subtitle: dict.solana.pyth.title,
        description: dict.solana.pyth.description,
        active: true,
        onSelect: () => {},
      }),
    );
    expect(pythHtml).toMatch(/<button\b[^>]*>[\s\S]*Auto Price Feed[\s\S]*Pyth Price Resolver[\s\S]*<\/button>/i);
  });
});
