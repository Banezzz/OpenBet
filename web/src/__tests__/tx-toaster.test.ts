import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { en } from "../i18n/en";
import type { TrackedTx } from "../lib/tx-tracker";

const HASH = `0x${"d".repeat(64)}`;
const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";

const fixtures: { entries: readonly TrackedTx[] } = { entries: [] };

// Components are compiled with the classic JSX runtime under Vitest.
(globalThis as unknown as { React: typeof React }).React = React;

vi.mock("../components/Providers", () => ({
  useI18n: () => ({ locale: "en", setLocale: () => undefined, dict: en }),
}));

vi.mock("../lib/tx-tracker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/tx-tracker")>();
  return { ...actual, getServerTxTrackerSnapshot: () => fixtures.entries };
});

const { TxToaster, selectVisibleTxToasts, TX_TOAST_MAX_VISIBLE } = await import(
  "../components/TxToaster"
);

function entry(overrides: Partial<TrackedTx> & Pick<TrackedTx, "id">): TrackedTx {
  return {
    family: "evm",
    hash: HASH,
    kind: "tx",
    status: "pending",
    startedAt: 1,
    explorerUrl: null,
    ...overrides,
  };
}

describe("TxToaster", () => {
  it("renders an empty polite live region by default", () => {
    fixtures.entries = [];
    const html = renderToStaticMarkup(createElement(TxToaster));
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-label="Transaction updates"');
    expect(html).toContain("env(safe-area-inset-bottom)");
    expect(html).not.toContain('data-testid="tx-toast"');
  });

  it("renders pending, success, failed and unconfirmed states with explorer links", () => {
    fixtures.entries = [
      entry({ id: "a", status: "pending", networkName: "Base" }),
      entry({
        id: "b",
        status: "success",
        explorerUrl: `https://basescan.org/tx/${HASH}`,
        networkName: "Base",
      }),
      entry({ id: "c", family: "solana", hash: SIG, cluster: "devnet", status: "failed", failure: "reverted" }),
    ];
    const html = renderToStaticMarkup(createElement(TxToaster));
    expect(html).toContain(en.txToast.pending);
    expect(html).toContain(en.txToast.success);
    expect(html).toContain(en.txToast.failed);
    expect(html).toContain("0xdddd…dddd");
    expect(html).toContain(`href="https://basescan.org/tx/${HASH}"`);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noreferrer"');
    expect(html).toContain(en.txToast.viewOnExplorer);
    expect(html).toContain(`Solana · ${en.solana.clusters.devnet}`);
    expect(html.match(/aria-label="Dismiss"/g)).toHaveLength(3);

    fixtures.entries = [
      entry({ id: "d", status: "failed", failure: "unconfirmed" }),
      entry({ id: "e", kind: "bundle", hash: "0xbundle" }),
    ];
    const second = renderToStaticMarkup(createElement(TxToaster));
    expect(second).toContain(en.txToast.unconfirmed.replace(/'/g, "&#x27;"));
    expect(second).toContain(en.txToast.bundlePending);
    expect(second).not.toContain("0xbundle");
    expect(second).not.toContain("<a ");
  });

  it("shows at most three toasts, newest last", () => {
    const entries = ["1", "2", "3", "4", "5"].map((id) => entry({ id }));
    expect(TX_TOAST_MAX_VISIBLE).toBe(3);
    expect(selectVisibleTxToasts(entries).map((tx) => tx.id)).toEqual(["3", "4", "5"]);
    fixtures.entries = entries;
    const html = renderToStaticMarkup(createElement(TxToaster));
    expect(html.match(/data-testid="tx-toast"/g)).toHaveLength(3);
  });
});
