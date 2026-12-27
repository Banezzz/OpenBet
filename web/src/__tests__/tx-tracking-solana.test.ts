import { afterEach, describe, expect, it } from "vitest";

import { SolanaRpcClient, SolanaTransactionError } from "../solana/rpc";
import { getTxTrackerSnapshot, resetTxTracker } from "../lib/tx-tracker";

const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const RPC_URL = "http://127.0.0.1:18899";

type StatusValue = { slot: number; confirmations: number | null; err: unknown; confirmationStatus: string } | null;

function mockRpc(statuses: StatusValue[], blockHeight = 10): typeof fetch {
  let statusIndex = 0;
  return (async (_url: string, init: { body: string }) => {
    const { id, method } = JSON.parse(init.body) as { id: number; method: string };
    let result: unknown;
    if (method === "sendTransaction") result = SIG;
    else if (method === "getSignatureStatuses") {
      const value = statuses[Math.min(statusIndex, statuses.length - 1)];
      statusIndex += 1;
      result = { value: [value] };
    } else if (method === "getBlockHeight") result = blockHeight;
    else throw new Error(`unexpected ${method}`);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200 });
  }) as unknown as typeof fetch;
}

afterEach(() => {
  resetTxTracker();
});

describe("Solana send/confirm tracking", () => {
  it("tracks a confirmed signature with a localnet explorer link", async () => {
    const rpc = new SolanaRpcClient({
      url: RPC_URL,
      fetch: mockRpc([null, { slot: 5, confirmations: 1, err: null, confirmationStatus: "confirmed" }]),
    });
    const pending = rpc.sendAndConfirmWithBlockhashExpiry({
      transaction: new Uint8Array([1, 2, 3]),
      lastValidBlockHeight: 100,
      pollIntervalMs: 0,
      track: { cluster: "localnet" },
    });
    const result = await pending;
    expect(result.signature).toBe(SIG);
    expect(getTxTrackerSnapshot()).toHaveLength(1);
    expect(getTxTrackerSnapshot()[0]).toMatchObject({
      family: "solana",
      cluster: "localnet",
      hash: SIG,
      status: "success",
      explorerUrl: `https://explorer.solana.com/tx/${SIG}?cluster=custom&customUrl=${encodeURIComponent(RPC_URL)}`,
    });
  });

  it("marks on-chain errors as reverted and expired blockhashes as unconfirmed", async () => {
    const failing = new SolanaRpcClient({
      url: "https://api.devnet.solana.com",
      fetch: mockRpc([
        { slot: 5, confirmations: 0, err: { InstructionError: [0, { Custom: 3 }] }, confirmationStatus: "processed" },
      ]),
    });
    await expect(
      failing.confirmSignatureWithBlockhashExpiry({
        signature: SIG,
        lastValidBlockHeight: 100,
        pollIntervalMs: 0,
        track: { cluster: "devnet" },
      }),
    ).rejects.toBeInstanceOf(SolanaTransactionError);
    expect(getTxTrackerSnapshot()[0]).toMatchObject({
      status: "failed",
      failure: "reverted",
      explorerUrl: `https://explorer.solana.com/tx/${SIG}?cluster=devnet`,
    });

    resetTxTracker();
    const expired = new SolanaRpcClient({ url: RPC_URL, fetch: mockRpc([null], 200) });
    await expect(
      expired.confirmSignatureWithBlockhashExpiry({
        signature: SIG,
        lastValidBlockHeight: 100,
        pollIntervalMs: 0,
        track: { cluster: "mainnet-beta" },
      }),
    ).rejects.toThrow("Blockhash expired");
    expect(getTxTrackerSnapshot()[0]).toMatchObject({
      status: "failed",
      failure: "unconfirmed",
      explorerUrl: `https://explorer.solana.com/tx/${SIG}`,
    });
  });

  it("does not track without the opt-in", async () => {
    const rpc = new SolanaRpcClient({
      url: RPC_URL,
      fetch: mockRpc([{ slot: 5, confirmations: null, err: null, confirmationStatus: "finalized" }]),
    });
    await rpc.sendAndConfirmWithBlockhashExpiry({
      transaction: new Uint8Array([1]),
      lastValidBlockHeight: 100,
      pollIntervalMs: 0,
    });
    expect(getTxTrackerSnapshot()).toHaveLength(0);
  });
});
