import { afterEach, describe, expect, it, vi } from "vitest";
import { anvil, base, baseSepolia } from "viem/chains";

import {
  TX_TRACKER_MAX_ENTRIES,
  beginTrackedTx,
  buildEvmTxExplorerUrl,
  buildSolanaTxExplorerUrl,
  dismissTrackedTx,
  getServerTxTrackerSnapshot,
  getTxTrackerSnapshot,
  resetTxTracker,
  settleTrackedTx,
  shortenTxHash,
  subscribeTxTracker,
} from "../lib/tx-tracker";

const HASH_A = `0x${"a".repeat(64)}`;
const HASH_B = `0x${"b".repeat(64)}`;
const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";

afterEach(() => {
  resetTxTracker();
});

describe("tx explorer URL builders", () => {
  it("builds EVM links from the viem chain block explorer", () => {
    expect(buildEvmTxExplorerUrl(base, HASH_A)).toBe(`https://basescan.org/tx/${HASH_A}`);
    expect(buildEvmTxExplorerUrl(baseSepolia, HASH_A)).toBe(
      `https://sepolia.basescan.org/tx/${HASH_A}`,
    );
    expect(
      buildEvmTxExplorerUrl({ blockExplorers: { default: { url: "https://scan.example/" } } }, HASH_A),
    ).toBe(`https://scan.example/tx/${HASH_A}`);
  });

  it("returns no EVM link for Foundry/Anvil, missing chains, or malformed hashes", () => {
    expect(buildEvmTxExplorerUrl(anvil, HASH_A)).toBeNull();
    expect(buildEvmTxExplorerUrl(undefined, HASH_A)).toBeNull();
    expect(buildEvmTxExplorerUrl(base, "0x1234")).toBeNull();
    expect(
      buildEvmTxExplorerUrl({ blockExplorers: { default: { url: "javascript:alert(1)" } } }, HASH_A),
    ).toBeNull();
  });

  it("builds Solana Explorer links per cluster", () => {
    expect(buildSolanaTxExplorerUrl(SIG, "mainnet-beta")).toBe(
      `https://explorer.solana.com/tx/${SIG}`,
    );
    expect(buildSolanaTxExplorerUrl(SIG, "devnet")).toBe(
      `https://explorer.solana.com/tx/${SIG}?cluster=devnet`,
    );
    expect(buildSolanaTxExplorerUrl(SIG, "testnet")).toBe(
      `https://explorer.solana.com/tx/${SIG}?cluster=testnet`,
    );
    expect(buildSolanaTxExplorerUrl(SIG, "localnet", "http://127.0.0.1:18899")).toBe(
      `https://explorer.solana.com/tx/${SIG}?cluster=custom&customUrl=http%3A%2F%2F127.0.0.1%3A18899`,
    );
    expect(buildSolanaTxExplorerUrl(SIG, "localnet")).toBe(
      `https://explorer.solana.com/tx/${SIG}?cluster=custom&customUrl=http%3A%2F%2F127.0.0.1%3A8899`,
    );
    expect(buildSolanaTxExplorerUrl(SIG, "unknown")).toBeNull();
    expect(buildSolanaTxExplorerUrl("not a signature!", "devnet")).toBeNull();
  });

  it("shortens hashes for display", () => {
    expect(shortenTxHash(HASH_A)).toBe("0xaaaa…aaaa");
    expect(shortenTxHash("short")).toBe("short");
  });
});

describe("tx tracker store", () => {
  it("transitions pending → success and notifies subscribers with stable snapshots", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeTxTracker(listener);
    const id = beginTrackedTx({ family: "evm", hash: HASH_A, chainId: 8453, explorerUrl: "x" });
    const pendingSnapshot = getTxTrackerSnapshot();
    expect(pendingSnapshot).toHaveLength(1);
    expect(pendingSnapshot[0]).toMatchObject({
      id,
      family: "evm",
      chainId: 8453,
      hash: HASH_A,
      kind: "tx",
      status: "pending",
      explorerUrl: "x",
    });
    expect(typeof pendingSnapshot[0].startedAt).toBe("number");
    expect(getTxTrackerSnapshot()).toBe(pendingSnapshot);

    settleTrackedTx(id, "success");
    const settled = getTxTrackerSnapshot();
    expect(settled).not.toBe(pendingSnapshot);
    expect(settled[0].status).toBe("success");
    expect(settled[0].failure).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    dismissTrackedTx(id);
    expect(getTxTrackerSnapshot()).toHaveLength(0);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("records failure reasons and patches bundle ids into tx hashes", () => {
    const failedId = beginTrackedTx({ family: "solana", hash: SIG, cluster: "devnet" });
    settleTrackedTx(failedId, "failed", { failure: "unconfirmed" });
    expect(getTxTrackerSnapshot()[0]).toMatchObject({
      status: "failed",
      failure: "unconfirmed",
      cluster: "devnet",
    });

    const bundleId = beginTrackedTx({ family: "evm", hash: "bundle-1", kind: "bundle" });
    settleTrackedTx(bundleId, "success", { hash: HASH_B, kind: "tx", explorerUrl: "link" });
    const bundle = getTxTrackerSnapshot().find((entry) => entry.id === bundleId);
    expect(bundle).toMatchObject({ hash: HASH_B, kind: "tx", explorerUrl: "link", status: "success" });

    settleTrackedTx("missing", "success");
    expect(getTxTrackerSnapshot()).toHaveLength(2);
  });

  it("de-duplicates the same hash and resets settled entries back to pending", () => {
    const first = beginTrackedTx({ family: "evm", hash: HASH_A });
    expect(beginTrackedTx({ family: "evm", hash: HASH_A.toUpperCase().replace("0X", "0x") })).toBe(
      first,
    );
    expect(getTxTrackerSnapshot()).toHaveLength(1);

    settleTrackedTx(first, "failed", { failure: "unconfirmed" });
    expect(beginTrackedTx({ family: "evm", hash: HASH_A })).toBe(first);
    expect(getTxTrackerSnapshot()[0]).toMatchObject({ status: "pending" });
    expect(getTxTrackerSnapshot()[0].failure).toBeUndefined();

    // A different family with the same string is a different entry.
    beginTrackedTx({ family: "solana", hash: HASH_A });
    expect(getTxTrackerSnapshot()).toHaveLength(2);
  });

  it("caps history by dropping the oldest settled entries but keeps pending ones", () => {
    const pendingId = beginTrackedTx({ family: "evm", hash: `0x${"0".repeat(63)}1` });
    for (let index = 0; index < TX_TRACKER_MAX_ENTRIES + 5; index += 1) {
      const id = beginTrackedTx({ family: "evm", hash: `0x${index.toString(16).padStart(64, "f")}` });
      settleTrackedTx(id, "success");
    }
    const snapshot = getTxTrackerSnapshot();
    expect(snapshot.length).toBe(TX_TRACKER_MAX_ENTRIES);
    expect(snapshot.some((entry) => entry.id === pendingId)).toBe(true);
  });

  it("never exposes tracked entries during server rendering", () => {
    beginTrackedTx({ family: "evm", hash: HASH_A });
    expect(getServerTxTrackerSnapshot()).toEqual([]);
    expect(getServerTxTrackerSnapshot()).toBe(getServerTxTrackerSnapshot());
  });
});
