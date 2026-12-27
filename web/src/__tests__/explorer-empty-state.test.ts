import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { formatTemplate, getDictionary, LOCALES, type Locale } from "../i18n";
import {
  ExplorerEmptyState,
  triggerHeaderSettingsOpen,
} from "../components/shared/ExplorerEmptyState";

(globalThis as unknown as { React: typeof React }).React = React;

const mockState = vi.hoisted(() => ({
  locale: "en" as Locale,
  pushedRoutes: [] as string[],
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: (href: string) => {
      mockState.pushedRoutes.push(href);
    },
    replace: () => {},
    prefetch: () => {},
  }),
}));

vi.mock("../components/Providers", async () => {
  const i18n = await vi.importActual<typeof import("../i18n")>("../i18n");
  return {
    useI18n: () => ({
      locale: mockState.locale,
      setLocale: () => {},
      dict: i18n.getDictionary(mockState.locale),
    }),
  };
});

afterEach(() => {
  mockState.locale = "en";
  mockState.pushedRoutes = [];
});

describe("ExplorerEmptyState", () => {
  it("renders cold-start no-markets guidance with primary create CTA for EVM and Solana", () => {
    const dict = getDictionary("en");

    const evmHtml = renderToStaticMarkup(
      React.createElement(ExplorerEmptyState, {
        mode: "no-markets",
        family: "evm",
        networkName: "Base",
        badgeLabel: dict.common.notFound,
      }),
    );
    expect(evmHtml).toContain(
      formatTemplate(dict.emptyState.noMarketsTitleWithNetwork, { network: "Base" }),
    );
    expect(evmHtml).toContain(dict.emptyState.noMarketsDescription);
    expect(evmHtml).toContain(dict.emptyState.createFirstAction);
    expect(evmHtml).toContain(dict.emptyState.networkSwitchHintEvm);
    expect(evmHtml).toContain(dict.common.notFound);

    const solanaHtml = renderToStaticMarkup(
      React.createElement(ExplorerEmptyState, {
        mode: "no-markets",
        family: "solana",
        networkName: "Devnet",
      }),
    );
    expect(solanaHtml).toContain(
      formatTemplate(dict.emptyState.noMarketsTitleWithNetwork, { network: "Devnet" }),
    );
    expect(solanaHtml).toContain(dict.emptyState.createFirstAction);
    expect(solanaHtml).toContain(dict.emptyState.networkSwitchHintSolana);
  });

  it("renders filtered-empty state with active filter summary and Clear filters button", () => {
    const dict = getDictionary("en");
    const onClearFilters = vi.fn();

    const html = renderToStaticMarkup(
      React.createElement(ExplorerEmptyState, {
        mode: "filtered-empty",
        family: "evm",
        activeFilterSummary: dict.nav.pool,
        onClearFilters,
      }),
    );
    expect(html).toContain(dict.emptyState.filteredTitle);
    expect(html).toContain(
      formatTemplate(dict.emptyState.filteredDescription, { filter: dict.nav.pool }),
    );
    expect(html).toContain(dict.emptyState.clearFiltersAction);
  });

  it("renders rpc-or-offline state with troubleshooting hint, Retry, and Open Settings buttons", () => {
    const dict = getDictionary("en");
    const onRetry = vi.fn();
    const onOpenSettings = vi.fn();

    const html = renderToStaticMarkup(
      React.createElement(ExplorerEmptyState, {
        mode: "rpc-or-offline",
        family: "evm",
        errorMessage: dict.common.rpcError,
        onRetry,
        onOpenSettings,
      }),
    );
    expect(html).toContain(dict.emptyState.rpcOfflineTitle);
    expect(html).toContain(dict.common.rpcError);
    expect(html).toContain(dict.emptyState.rpcOfflineHint);
    expect(html).toContain(dict.common.retry);
    expect(html).toContain(dict.emptyState.openSettingsAction);
  });

  it("renders localized copy across all five locales for all three modes", () => {
    for (const { code } of LOCALES) {
      mockState.locale = code;
      const dict = getDictionary(code);

      const noMarkets = renderToStaticMarkup(
        React.createElement(ExplorerEmptyState, { mode: "no-markets", family: "evm" }),
      );
      expect(noMarkets).toContain(dict.emptyState.noMarketsTitle);
      expect(noMarkets).toContain(dict.emptyState.createFirstAction);

      const filtered = renderToStaticMarkup(
        React.createElement(ExplorerEmptyState, {
          mode: "filtered-empty",
          family: "solana",
          activeFilterSummary: dict.order.title,
          onClearFilters: () => {},
        }),
      );
      expect(filtered).toContain(dict.emptyState.filteredTitle);
      expect(filtered).toContain(dict.emptyState.clearFiltersAction);

      const offline = renderToStaticMarkup(
        React.createElement(ExplorerEmptyState, {
          mode: "rpc-or-offline",
          family: "evm",
          errorMessage: dict.common.rpcError,
          onRetry: () => {},
        }),
      );
      expect(offline).toContain(dict.emptyState.rpcOfflineTitle);
      expect(offline).toContain(dict.emptyState.openSettingsAction);
    }
  });

  it("safely returns false from triggerHeaderSettingsOpen when document is absent", () => {
    expect(triggerHeaderSettingsOpen("Settings")).toBe(false);
  });
});
