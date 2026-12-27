import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicClient } from "viem";
import { anvil, base } from "viem/chains";

import { waitForSuccessfulReceipt } from "../components/tx";
import { EvmBatchPendingTimeoutError, waitForEvmBatchConfirmation } from "../lib/evm-batch";
import { getTxTrackerSnapshot, resetTxTracker } from "../lib/tx-tracker";

const HASH = `0x${"c".repeat(64)}` as const;

function receiptClient(
  chain: typeof base | typeof anvil,
  wait: () => Promise<{ status: "success" | "reverted" }>,
): PublicClient {
  return { chain, waitForTransactionReceipt: vi.fn(wait) } as unknown as PublicClient;
}

afterEach(() => {
  resetTxTracker();
});

describe("waitForSuccessfulReceipt tracking", () => {
  it("tracks a confirmed EVM transaction with an explorer link", async () => {
    const client = receiptClient(base, async () => ({ status: "success" }));
    const pending = waitForSuccessfulReceipt(client, HASH);
    expect(getTxTrackerSnapshot()[0]).toMatchObject({
      family: "evm",
      chainId: base.id,
      networkName: base.name,
      hash: HASH,
      status: "pending",
      explorerUrl: `https://basescan.org/tx/${HASH}`,
    });
    await pending;
    expect(getTxTrackerSnapshot()[0].status).toBe("success");
  });

  it("marks reverted receipts as failed/reverted and has no link on Anvil", async () => {
    const client = receiptClient(anvil, async () => ({ status: "reverted" }));
    await expect(waitForSuccessfulReceipt(client, HASH)).rejects.toThrow("Transaction reverted");
    expect(getTxTrackerSnapshot()[0]).toMatchObject({
      status: "failed",
      failure: "reverted",
      explorerUrl: null,
    });
  });

  it("marks receipt wait errors as failed/unconfirmed and rethrows", async () => {
    const client = receiptClient(base, async () => {
      throw new Error("timeout");
    });
    await expect(waitForSuccessfulReceipt(client, HASH)).rejects.toThrow("timeout");
    expect(getTxTrackerSnapshot()[0]).toMatchObject({ status: "failed", failure: "unconfirmed" });
  });
});

describe("waitForEvmBatchConfirmation tracking", () => {
  it("tracks the bundle and swaps in the confirmed transaction hash", async () => {
    let calls = 0;
    const request = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return { status: 100, receipts: [] };
      return { status: 200, receipts: [{ transactionHash: HASH, status: "0x1", logs: [] }] };
    });
    const pending = waitForEvmBatchConfirmation({
      request,
      batchId: "0xbundle",
      publicClient: { chain: base } as never,
      pollIntervalMs: 0,
    });
    expect(getTxTrackerSnapshot()[0]).toMatchObject({
      hash: "0xbundle",
      kind: "bundle",
      status: "pending",
      explorerUrl: null,
    });
    await pending;
    expect(getTxTrackerSnapshot()[0]).toMatchObject({
      hash: HASH,
      kind: "tx",
      status: "success",
      explorerUrl: `https://basescan.org/tx/${HASH}`,
    });
  });

  it("marks failed bundles as reverted and timed-out bundles as unconfirmed", async () => {
    await expect(
      waitForEvmBatchConfirmation({
        request: async () => ({ status: 500, receipts: [] }),
        batchId: "0xfailed",
        pollIntervalMs: 0,
      }),
    ).rejects.toThrow("EIP-5792 batch failed");
    await expect(
      waitForEvmBatchConfirmation({
        request: async () => ({ status: 100, receipts: [] }),
        batchId: "0xslow",
        pollIntervalMs: 0,
        maxAttempts: 2,
      }),
    ).rejects.toBeInstanceOf(EvmBatchPendingTimeoutError);
    const [failed, slow] = getTxTrackerSnapshot();
    expect(failed).toMatchObject({ hash: "0xfailed", status: "failed", failure: "reverted" });
    expect(slow).toMatchObject({ hash: "0xslow", status: "failed", failure: "unconfirmed" });
  });

  it("does not track invalid invocations", async () => {
    await expect(waitForEvmBatchConfirmation({ request: async () => ({}), batchId: "" })).rejects.toThrow(
      "batchId is required",
    );
    expect(getTxTrackerSnapshot()).toHaveLength(0);
  });
});
