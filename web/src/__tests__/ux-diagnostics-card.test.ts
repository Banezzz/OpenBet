import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDictionary, LOCALES, type Locale } from "../i18n";
import {
  getUxMetricsSnapshot,
  recordClaimLatency,
  recordCreationComplete,
  recordCreationStart,
  recordDecodedError,
  recordMarketAction,
  recordMarketLanding,
  recordSimulationBlock,
  recordTrackedTxSettlement,
  resetUxMetrics,
} from "../lib/ux-metrics";
import { UxDiagnosticsCard, formatMetricDuration } from "../components/UxDiagnosticsCard";

(globalThis as unknown as { React: typeof React }).React = React;

const mockState = vi.hoisted(() => ({
  locale: "en" as Locale,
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
  resetUxMetrics();
});

function decodeEntities(html: string): string {
  return html.replace(/&amp;/g, "&").replace(/&#x27;/g, "'");
}

describe("UxDiagnosticsCard", () => {
  it("renders a collapsed details shell with privacy badge and action buttons during SSR", () => {
    const dict = getDictionary("en");
    const html = decodeEntities(renderToStaticMarkup(React.createElement(UxDiagnosticsCard)));

    expect(html).toContain("<details");
    expect(html).toContain(dict.uxMetrics.title);
    expect(html).toContain(dict.uxMetrics.privacyBadge);
    expect(html).toContain(dict.uxMetrics.creationLabel);
    expect(html).toContain(dict.uxMetrics.conversionLabel);
    expect(html).toContain(dict.uxMetrics.errorsLabel);
    expect(html).toContain(dict.uxMetrics.claimLatencyLabel);
    expect(html).toContain(dict.uxMetrics.exportAction);
    expect(html).toContain(dict.uxMetrics.resetAction);
    expect(html).toContain(dict.uxMetrics.noErrorsYet);
  });

  it("renders aggregated funnel KPIs and top error codes from a populated snapshot", () => {
    recordCreationStart("core", 10_000);
    recordCreationComplete("core", 55_000); // 45s
    recordCreationStart("pool", 100_000);
    recordMarketLanding("core", true);
    recordMarketAction("accept");
    recordSimulationBlock("InvalidStatus");
    recordSimulationBlock("InvalidStatus");
    recordDecodedError("UserRejected");
    recordClaimLatency(1_000, 1_180); // 3m 0s
    recordTrackedTxSettlement("success");
    recordTrackedTxSettlement("failed", "reverted");

    const snapshot = getUxMetricsSnapshot();
    const html = decodeEntities(
      renderToStaticMarkup(
        React.createElement(UxDiagnosticsCard, { snapshot, defaultOpen: true }),
      ),
    );

    expect(html).toContain("50%");
    expect(html).toContain("45s");
    expect(html).toContain("100%");
    expect(html).toContain("InvalidStatus");
    expect(html).toContain("×2");
    expect(html).toContain("UserRejected");
    expect(html).toContain("3m 0s");
    expect(html).toContain("Settled tx: 1 confirmed · 1 failed");
  });

  it("renders localized labels across all five locales", () => {
    for (const { code } of LOCALES) {
      mockState.locale = code;
      const dict = getDictionary(code);
      const html = decodeEntities(renderToStaticMarkup(React.createElement(UxDiagnosticsCard)));
      expect(html).toContain(dict.uxMetrics.title);
      expect(html).toContain(dict.uxMetrics.privacyBadge);
      expect(html).toContain(dict.uxMetrics.exportAction);
      expect(html).toContain(dict.uxMetrics.resetAction);
    }
  });

  it("formats short and long durations cleanly", () => {
    expect(formatMetricDuration(null, "—")).toBe("—");
    expect(formatMetricDuration(12.4, "—")).toBe("12.4s");
    expect(formatMetricDuration(125, "—")).toBe("2m 5s");
    expect(formatMetricDuration(7_260, "—")).toBe("2h 1m");
  });
});
