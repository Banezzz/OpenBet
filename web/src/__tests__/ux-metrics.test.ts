import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CallExecutionError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  RawContractError,
  encodeErrorResult,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";

import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { preflightEvmCall, simulateAndWriteContract } from "../components/tx";
import { en } from "../i18n/en";
import { decodeOpenBetError } from "../lib/errors";
import { beginTrackedTx, resetTxTracker, settleTrackedTx } from "../lib/tx-tracker";
import {
  UX_METRICS_MAX_CLAIM_LATENCY_SAMPLES,
  UX_METRICS_MAX_DURATION_SAMPLES,
  UX_METRICS_MAX_ERROR_CODES,
  UX_METRICS_MAX_TEMPLATES,
  UX_METRICS_REPORT_SCHEMA,
  UX_METRICS_STORAGE_KEY,
  computeMedian,
  exportUxMetricsReport,
  getServerUxMetricsSnapshot,
  getUxMetricsSnapshot,
  recordClaimLatency,
  recordCreationComplete,
  recordCreationStart,
  recordCreationTemplatePick,
  recordDecodedError,
  recordMarketAction,
  recordMarketLanding,
  recordSimulationBlock,
  reloadUxMetricsFromStorage,
  resetUxMetrics,
  sanitizeMetricKey,
  subscribeUxMetrics,
  summarizeUxMetrics,
} from "../lib/ux-metrics";

function createMemoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() {
      return backing.size;
    },
    clear() {
      backing.clear();
    },
    getItem(key: string) {
      return backing.has(key) ? (backing.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(backing.keys())[index] ?? null;
    },
    removeItem(key: string) {
      backing.delete(key);
    },
    setItem(key: string, value: string) {
      backing.set(key, String(value));
    },
  };
}

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

function installStorage(storage: Storage | undefined) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: storage ? { localStorage: storage } : {},
  });
}

beforeEach(() => {
  installStorage(createMemoryStorage());
  resetUxMetrics();
  resetTxTracker();
});

afterEach(() => {
  resetUxMetrics();
  resetTxTracker();
  if (originalWindow) {
    Object.defineProperty(globalThis, "window", originalWindow);
  } else {
    delete (globalThis as { window?: unknown }).window;
  }
});

describe("ux-metrics store & aggregation", () => {
  it("tracks creation funnel, template picks, and median durations", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeUxMetrics(listener);

    recordCreationStart("core", 1_000);
    recordCreationTemplatePick("priceAbove");
    recordCreationComplete("core", 31_000); // 30s

    recordCreationStart("pool", 100_000);
    recordCreationTemplatePick("priceAbove");
    recordCreationTemplatePick("sportsMatch");
    recordCreationComplete("pool", 110_000); // 10s

    // Started but abandoned
    recordCreationStart("order", 200_000);

    const snapshot = getUxMetricsSnapshot();
    expect(getUxMetricsSnapshot()).toBe(snapshot);
    expect(listener).toHaveBeenCalled();
    unsubscribe();

    const summary = summarizeUxMetrics(snapshot);
    expect(summary.creationStarts).toBe(3);
    expect(summary.creationCompletions).toBe(2);
    expect(summary.creationCompletionRatePct).toBe(66.7);
    expect(summary.medianCreationDurationSec).toBe(20);
    expect(summary.topTemplates).toEqual([
      { id: "priceAbove", count: 2 },
      { id: "sportsMatch", count: 1 },
    ]);
  });

  it("tracks landing-to-action deep-link conversion and claim latency medians", () => {
    recordMarketLanding("pool", true);
    recordMarketAction("bet");
    recordMarketLanding("core", true);
    recordMarketLanding("order", false);
    recordMarketAction("fill");

    recordClaimLatency(1_000, 1_120); // 120s
    recordClaimLatency(2_000n, 2_060n); // 60s
    recordClaimLatency(3_000, 3_600); // 600s
    // Invalid or negative latency is ignored
    recordClaimLatency(5_000, 4_000);
    recordClaimLatency(0, 100);

    const summary = summarizeUxMetrics(getUxMetricsSnapshot());
    expect(summary.landingsTotal).toBe(3);
    expect(summary.deepLinkLandings).toBe(2);
    expect(summary.actionsTotal).toBe(2);
    expect(summary.deepLinkActions).toBe(1);
    expect(summary.deepLinkConversionRatePct).toBe(50);
    expect(summary.overallConversionRatePct).toBe(66.7);
    expect(summary.claimLatencySamples).toBe(3);
    expect(summary.medianClaimLatencySec).toBe(120);
  });

  it("persists to localStorage and hydrates cleanly across reloads", () => {
    recordCreationStart("core", 10_000);
    recordCreationComplete("core", 25_000);
    recordMarketLanding("core", true);
    recordMarketAction("accept");
    recordSimulationBlock("InvalidStatus");
    recordDecodedError("UserRejected");
    recordClaimLatency(100, 145);

    const raw = window.localStorage.getItem(UX_METRICS_STORAGE_KEY);
    expect(raw).not.toBeNull();

    const reloaded = reloadUxMetricsFromStorage();
    const summary = summarizeUxMetrics(reloaded);
    expect(summary.creationCompletions).toBe(1);
    expect(summary.medianCreationDurationSec).toBe(15);
    expect(summary.deepLinkActions).toBe(1);
    expect(summary.simulationBlocks).toBe(1);
    expect(summary.decodedErrors).toBe(1);
    expect(summary.medianClaimLatencySec).toBe(45);
  });

  it("bounds ring buffers and error/template cardinality", () => {
    for (let i = 0; i < UX_METRICS_MAX_DURATION_SAMPLES + 20; i += 1) {
      recordCreationStart("core", i * 100_000);
      recordCreationComplete("core", i * 100_000 + (i + 1) * 1000);
    }
    for (let i = 0; i < UX_METRICS_MAX_CLAIM_LATENCY_SAMPLES + 15; i += 1) {
      recordClaimLatency(1_000, 1_000 + i + 1);
    }
    for (let i = 0; i < UX_METRICS_MAX_ERROR_CODES + 12; i += 1) {
      recordSimulationBlock(`ErrCode_${i}`);
      recordDecodedError(`DecodedCode_${i}`);
    }
    for (let i = 0; i < UX_METRICS_MAX_TEMPLATES + 10; i += 1) {
      recordCreationTemplatePick(`tpl_${i}`);
    }

    const snapshot = getUxMetricsSnapshot();
    expect(snapshot.creation.durationsSec.length).toBe(UX_METRICS_MAX_DURATION_SAMPLES);
    expect(snapshot.creation.durationsSec[0]).toBe(21);
    expect(snapshot.claimLatency.samplesSec.length).toBe(UX_METRICS_MAX_CLAIM_LATENCY_SAMPLES);
    expect(Object.keys(snapshot.errors.simulationByCode).length).toBeLessThanOrEqual(
      UX_METRICS_MAX_ERROR_CODES,
    );
    expect(Object.keys(snapshot.errors.decodedByCode).length).toBeLessThanOrEqual(
      UX_METRICS_MAX_ERROR_CODES,
    );
    expect(Object.keys(snapshot.creation.templatePicks).length).toBeLessThanOrEqual(
      UX_METRICS_MAX_TEMPLATES,
    );
  });

  it("rejects wallet addresses, hashes, URLs, and PII from metric keys and JSON export", () => {
    const evmAddr = "0x1111111111111111111111111111111111111111";
    const solPubkey = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const txHash = `0x${"ab".repeat(32)}`;

    expect(sanitizeMetricKey(evmAddr)).toBeNull();
    expect(sanitizeMetricKey(solPubkey)).toBeNull();
    expect(sanitizeMetricKey(txHash)).toBeNull();
    expect(sanitizeMetricKey("user@example.com")).toBeNull();
    expect(sanitizeMetricKey("https://openbet.example/market")).toBeNull();
    expect(sanitizeMetricKey("InvalidStatus")).toBe("InvalidStatus");

    recordSimulationBlock(evmAddr);
    recordDecodedError(solPubkey);
    recordCreationTemplatePick(txHash);
    recordSimulationBlock("InvalidStatus");

    const json = exportUxMetricsReport(getUxMetricsSnapshot(), "2026-12-27T00:00:00.000Z");
    expect(json).not.toContain(evmAddr);
    expect(json).not.toContain(solPubkey);
    expect(json).not.toContain(txHash);

    const parsed = JSON.parse(json) as {
      schema: string;
      privacy: string;
      exportedAt: string;
      summary: { totalErrors: number };
    };
    expect(parsed.schema).toBe(UX_METRICS_REPORT_SCHEMA);
    expect(parsed.privacy).toBe("local-only-no-pii");
    expect(parsed.exportedAt).toBe("2026-12-27T00:00:00.000Z");
    expect(parsed.summary.totalErrors).toBe(1);
  });

  it("computes medians accurately for empty, odd, and even arrays", () => {
    expect(computeMedian([])).toBeNull();
    expect(computeMedian([42])).toBe(42);
    expect(computeMedian([30, 10, 20])).toBe(20);
    expect(computeMedian([10, 40, 20, 30])).toBe(25);
  });

  it("degrades safely when localStorage is unavailable or throws", () => {
    const throwingStorage: Storage = {
      length: 0,
      clear: () => {
        throw new Error("blocked");
      },
      getItem: () => {
        throw new Error("blocked");
      },
      key: () => null,
      removeItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota exceeded");
      },
    };
    installStorage(throwingStorage);
    expect(() => reloadUxMetricsFromStorage()).not.toThrow();
    expect(() => recordCreationStart("core", 1_000)).not.toThrow();
    expect(() => recordCreationComplete("core", 6_000)).not.toThrow();
    expect(getUxMetricsSnapshot().creation.completions).toBe(1);
    expect(() => resetUxMetrics()).not.toThrow();
    expect(getUxMetricsSnapshot().creation.completions).toBe(0);

    // Server snapshot is always empty and referentially stable.
    recordSimulationBlock("BettingClosed");
    expect(getServerUxMetricsSnapshot().errors.simulationBlocks).toBe(0);
    expect(getServerUxMetricsSnapshot()).toBe(getServerUxMetricsSnapshot());
  });

  it("resets all metrics and removes the localStorage entry", () => {
    recordCreationStart("pool", 1000);
    recordMarketLanding("pool", true);
    recordSimulationBlock("BettingClosed");
    expect(window.localStorage.getItem(UX_METRICS_STORAGE_KEY)).not.toBeNull();

    resetUxMetrics();
    expect(window.localStorage.getItem(UX_METRICS_STORAGE_KEY)).toBeNull();
    const summary = summarizeUxMetrics(getUxMetricsSnapshot());
    expect(summary.creationStarts).toBe(0);
    expect(summary.landingsTotal).toBe(0);
    expect(summary.totalErrors).toBe(0);
  });
});

describe("ux-metrics integration hooks in tx, errors, and tx-tracker", () => {
  const CORE = "0x00000000000000000000000000000000000000c0" as const;
  const ACCOUNT = "0x00000000000000000000000000000000000000a1" as const;
  const INVALID_STATUS = encodeErrorResult({
    abi: OpenBetCoreABI,
    errorName: "InvalidStatus",
    args: [1, 4],
  });

  it("records simulation blocks from simulateAndWriteContract and preflightEvmCall", async () => {
    const revertErr = new ContractFunctionExecutionError(
      new ContractFunctionRevertedError({
        abi: OpenBetCoreABI,
        data: INVALID_STATUS,
        functionName: "claim",
      }),
      { abi: OpenBetCoreABI, functionName: "claim", args: [1n], contractAddress: CORE, sender: ACCOUNT },
    );
    const publicClient = {
      simulateContract: vi.fn(async () => {
        throw revertErr;
      }),
      call: vi.fn(async () => {
        throw new CallExecutionError(new RawContractError({ data: INVALID_STATUS }), {
          account: { address: ACCOUNT, type: "json-rpc" },
          to: CORE,
          data: "0x1234",
        });
      }),
    } as unknown as PublicClient;
    const walletClient = {
      account: { address: ACCOUNT, type: "json-rpc" },
      chain: undefined,
      writeContract: vi.fn(async () => `0x${"1".repeat(64)}` as Hex),
    } as unknown as WalletClient;

    await expect(
      simulateAndWriteContract(publicClient, walletClient, {
        account: ACCOUNT,
        chain: undefined,
        address: CORE,
        abi: OpenBetCoreABI,
        functionName: "claim",
        args: [1n, ACCOUNT],
      }),
    ).rejects.toBe(revertErr);

    await expect(
      preflightEvmCall(publicClient, { account: ACCOUNT, to: CORE, data: "0x1234" }),
    ).rejects.toBeInstanceOf(CallExecutionError);

    const summary = summarizeUxMetrics(getUxMetricsSnapshot());
    expect(summary.simulationBlocks).toBe(2);
    expect(summary.topErrors[0]).toMatchObject({
      code: "InvalidStatus",
      simulationBlocks: 2,
    });
  });

  it("records decoded contract errors and user rejections from decodeOpenBetError", () => {
    const revertErr = new ContractFunctionExecutionError(
      new ContractFunctionRevertedError({
        abi: OpenBetCoreABI,
        data: INVALID_STATUS,
        functionName: "claim",
      }),
      { abi: OpenBetCoreABI, functionName: "claim", args: [1n], contractAddress: CORE, sender: ACCOUNT },
    );

    decodeOpenBetError(revertErr, "core", en);
    decodeOpenBetError({ code: 4001, message: "User rejected the request." }, "core", en);

    const summary = summarizeUxMetrics(getUxMetricsSnapshot());
    expect(summary.decodedErrors).toBe(2);
    expect(summary.topErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "InvalidStatus", decodedErrors: 1 }),
        expect.objectContaining({ code: "UserRejected", decodedErrors: 1 }),
      ]),
    );
  });

  it("records confirmed and failed tx tallies from settleTrackedTx", () => {
    const id1 = beginTrackedTx({ family: "evm", hash: `0x${"a".repeat(64)}` });
    settleTrackedTx(id1, "success");

    const id2 = beginTrackedTx({ family: "evm", hash: `0x${"b".repeat(64)}` });
    settleTrackedTx(id2, "failed", { failure: "reverted" });

    const id3 = beginTrackedTx({ family: "evm", hash: `0x${"c".repeat(64)}` });
    settleTrackedTx(id3, "failed", { failure: "unconfirmed" });

    const summary = summarizeUxMetrics(getUxMetricsSnapshot());
    expect(summary.txConfirmed).toBe(1);
    expect(summary.txFailed).toBe(2);
    expect(summary.txReverted).toBe(1);
    expect(summary.txUnconfirmed).toBe(1);
  });
});
