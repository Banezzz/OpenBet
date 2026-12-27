import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { encode } from "uqr";
import { describe, expect, it, vi } from "vitest";

import { buildQrSvgModel, canUseNativeShare, shareNatively } from "../lib/share";

vi.mock("../components/Providers", async () => {
  const { getDictionary } = await import("../i18n");
  const dict = getDictionary("en");
  return { useI18n: () => ({ locale: "en", setLocale: () => {}, dict }) };
});

// Components compile with the classic JSX runtime under Vitest.
(globalThis as unknown as { React: typeof React }).React = React;

const URL_UNDER_TEST =
  "https://example.test/OpenBet/?chain=31337&kind=order&contract=0x1111111111111111111111111111111111111111&id=7";

/** Rasterizes the path back into a module grid to compare with the encoder. */
function rasterize(path: string, size: number): boolean[][] {
  const grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  for (const match of path.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)) {
    const [x, y, width, back] = match.slice(1).map(Number);
    expect(back).toBe(width);
    for (let dx = 0; dx < width; dx += 1) {
      expect(grid[y][x + dx]).toBe(false);
      grid[y][x + dx] = true;
    }
  }
  return grid;
}

describe("share kit", () => {
  it("encodes every dark QR module exactly once in a currentColor path", () => {
    const model = buildQrSvgModel(URL_UNDER_TEST);
    expect(model).not.toBeNull();
    const expected = encode(URL_UNDER_TEST, { ecc: "M", border: 2 });
    expect(model!.size).toBe(expected.size);
    expect(rasterize(model!.path, model!.size)).toEqual(expected.data);
    // Quiet zone stays empty on every edge.
    expect(expected.data[0].some(Boolean)).toBe(false);
    expect(expected.data[expected.size - 1].some(Boolean)).toBe(false);
  });

  it("returns null for empty or oversized payloads", () => {
    expect(buildQrSvgModel("")).toBeNull();
    expect(buildQrSvgModel("x".repeat(8000))).toBeNull();
  });

  it("detects Web Share support and honours canShare", () => {
    expect(canUseNativeShare(undefined)).toBe(false);
    expect(canUseNativeShare({})).toBe(false);
    expect(canUseNativeShare({ share: async () => {} })).toBe(true);
    expect(
      canUseNativeShare({ share: async () => {}, canShare: () => false }, { url: URL_UNDER_TEST }),
    ).toBe(false);
    expect(
      canUseNativeShare(
        {
          share: async () => {},
          canShare: () => {
            throw new Error("boom");
          },
        },
        { url: URL_UNDER_TEST },
      ),
    ).toBe(false);
  });

  it("treats a dismissed share sheet as aborted and other rejections as failures", async () => {
    const data = { title: "OpenBet", text: "hi", url: URL_UNDER_TEST };
    const share = vi.fn(async () => {});
    expect(await shareNatively({ share }, data)).toBe("shared");
    expect(share).toHaveBeenCalledWith(data);
    expect(await shareNatively(null, data)).toBe("unsupported");
    const abort = Object.assign(new Error("cancelled"), { name: "AbortError" });
    expect(
      await shareNatively({ share: async () => Promise.reject(abort) }, data),
    ).toBe("aborted");
    expect(
      await shareNatively({ share: async () => Promise.reject(new Error("NotAllowed")) }, data),
    ).toBe("failed");
  });

  it("renders the share card with a labelled QR code and keeps the URL paragraph text-only", async () => {
    const { ShareLinkCard } = await import("../components/shared/ShareLinkCard");
    const html = renderToStaticMarkup(
      React.createElement(ShareLinkCard, { query: "?chain=31337&kind=core&contract=0x1111111111111111111111111111111111111111&id=1" }),
    );
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="QR code for this market link"');
    expect(html).toContain('fill="currentColor"');
    expect(html).toContain("dark:bg-[var(--fg)]");
    expect(html).toContain("Show QR code");
    // Static export has no navigator: the Share button only appears after hydration.
    expect(html).not.toContain(">Share<");
    const paragraphs = Array.from(html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g), (m) => m[1]);
    const urlParagraph = paragraphs.find((text) => text.includes("chain=31337"));
    expect(urlParagraph).toBe(
      "?chain=31337&amp;kind=core&amp;contract=0x1111111111111111111111111111111111111111&amp;id=1",
    );
  });
});
