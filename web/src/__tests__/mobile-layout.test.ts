import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../components/Providers", async () => {
  const { getDictionary } = await import("../i18n");
  const dict = getDictionary("en");
  return { useI18n: () => ({ locale: "en", setLocale: () => {}, dict }) };
});

// Components compile with the classic JSX runtime under Vitest.
(globalThis as unknown as { React: typeof React }).React = React;

const { StickyBetSlipLayout } = await import("../components/shared/StickyBetSlipLayout");

function wrapperClass(html: string, marker: string): string {
  return html.match(new RegExp(`class="([^"]*)">${marker}<`))?.[1] ?? "";
}

describe("StickyBetSlipLayout on phones", () => {
  const render = (props: Partial<React.ComponentProps<typeof StickyBetSlipLayout>>) =>
    renderToStaticMarkup(React.createElement(StickyBetSlipLayout, { main: "MAIN", ...props }));

  it("keeps the DOM order but shows main before the slips below lg", () => {
    const html = render({ activeSlip: "ACTIVE", postResolutionSlip: "CLAIM" });
    expect(html.indexOf("ACTIVE")).toBeLessThan(html.indexOf("MAIN"));
    expect(html.indexOf("MAIN")).toBeLessThan(html.indexOf("CLAIM"));
    expect(wrapperClass(html, "MAIN")).toContain("max-lg:order-1");
    expect(wrapperClass(html, "ACTIVE")).toContain("max-lg:order-2");
    expect(wrapperClass(html, "CLAIM")).toContain("max-lg:order-3");
    // Desktop placement is untouched.
    expect(wrapperClass(html, "ACTIVE")).toContain("lg:sticky lg:top-24");
  });

  it("makes slips focusable scroll targets and reserves safe-area padding for the bar", () => {
    const html = render({ activeSlip: "ACTIVE" });
    expect(html).toMatch(/<div id="[^"]+active" tabindex="-1" class="[^"]*scroll-mt-4/);
    expect(html).toContain("max-lg:pb-[calc(5.5rem+env(safe-area-inset-bottom))]");
    // The bar waits for IntersectionObserver, so the static export never renders it.
    expect(html).not.toContain("data-mobile-slip-bar");
  });

  it("reserves no bar padding without a slip", () => {
    const html = render({});
    expect(html).not.toContain("safe-area-inset-bottom");
    expect(html).not.toContain('tabindex="-1"');
  });
});
