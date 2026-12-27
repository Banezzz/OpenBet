import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearSpotPriceCache,
  computeOrderOutcomeReceiptMath,
  computeOutcomeReceiptMath,
  computePoolOutcomeReceiptMath,
  estimateUsdValue,
  fetchSpotPriceUsd,
  formatUsdEstimate,
  getCachedSpotPriceUsd,
  isStablecoinSymbol,
  isVolatileNativeSymbol,
  normalizeAssetSymbol,
  setCachedSpotPriceUsd,
  SPOT_PRICE_CACHE_TTL_MS,
} from "../lib/fiat-reference";

afterEach(() => {
  clearSpotPriceCache();
});

describe("fiat-reference asset normalization & parity", () => {
  it("normalizes EVM and Solana collateral variants", () => {
    expect(normalizeAssetSymbol("USDC")).toBe("USDC");
    expect(normalizeAssetSymbol("mUSDC")).toBe("USDC");
    expect(normalizeAssetSymbol("USDbC")).toBe("USDC");
    expect(normalizeAssetSymbol("USDC.e")).toBe("USDC");
    expect(normalizeAssetSymbol("USDT")).toBe("USDT");
    expect(normalizeAssetSymbol("mUSDT")).toBe("USDT");
    expect(normalizeAssetSymbol("ETH")).toBe("ETH");
    expect(normalizeAssetSymbol("WETH9")).toBe("ETH");
    expect(normalizeAssetSymbol("SOL")).toBe("SOL");
    expect(normalizeAssetSymbol("wSOL")).toBe("SOL");
    expect(normalizeAssetSymbol("UNKNOWN")).toBeNull();
    expect(normalizeAssetSymbol("")).toBeNull();
    expect(normalizeAssetSymbol(null)).toBeNull();
  });

  it("returns $1.00 parity synchronously for stablecoins without network access", async () => {
    expect(isStablecoinSymbol("USDC")).toBe(true);
    expect(isStablecoinSymbol("USDT")).toBe(true);
    expect(isStablecoinSymbol("ETH")).toBe(false);
    expect(isVolatileNativeSymbol("WETH9")).toBe(true);
    expect(isVolatileNativeSymbol("wSOL")).toBe(true);
    expect(isVolatileNativeSymbol("USDC")).toBe(false);

    expect(getCachedSpotPriceUsd("USDC")).toBe(1);
    expect(getCachedSpotPriceUsd("mUSDT")).toBe(1);
    const spy = vi.fn();
    expect(await fetchSpotPriceUsd("USDC", { fetchImpl: spy as unknown as typeof fetch })).toBe(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it("caches ETH/SOL spot prices for 5 minutes and falls back silently on failure", async () => {
    const now = 1_700_000_000_000;
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ethereum: { usd: 3250.5 }, solana: { usd: 185.25 } }),
    })) as unknown as typeof fetch;

    const ethPrice = await fetchSpotPriceUsd("WETH9", { fetchImpl: mockFetch, nowMs: now });
    expect(ethPrice).toBe(3250.5);
    expect(getCachedSpotPriceUsd("ETH", now + 1000)).toBe(3250.5);
    expect(getCachedSpotPriceUsd("SOL", now + 1000)).toBe(185.25);

    // Subsequent fetch within TTL hits memory cache.
    const solPrice = await fetchSpotPriceUsd("wSOL", {
      fetchImpl: mockFetch,
      nowMs: now + 60_000,
    });
    expect(solPrice).toBe(185.25);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Expired cache entry returns null synchronously.
    expect(getCachedSpotPriceUsd("ETH", now + SPOT_PRICE_CACHE_TTL_MS + 1)).toBeNull();

    // Network rejection never throws and returns null silently.
    clearSpotPriceCache();
    const failingFetch = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await fetchSpotPriceUsd("ETH", { fetchImpl: failingFetch, nowMs: now })).toBeNull();

    // Non-200 HTTP response returns null silently.
    const badHttp = vi.fn(async () => ({ ok: false, status: 429 })) as unknown as typeof fetch;
    expect(await fetchSpotPriceUsd("SOL", { fetchImpl: badHttp, nowMs: now })).toBeNull();

    // Without fetchImpl in Node/SSR (typeof window === "undefined"), skips network cleanly.
    expect(await fetchSpotPriceUsd("ETH", { nowMs: now })).toBeNull();

    // Invalid manual cache values are ignored.
    setCachedSpotPriceUsd("ETH", -10, now);
    expect(getCachedSpotPriceUsd("ETH", now)).toBeNull();
  });

  it("estimates and formats USD values deterministically", () => {
    expect(estimateUsdValue(100_000_000n, 6, 1)).toBeCloseTo(100, 6);
    expect(estimateUsdValue(500_000_000_000_000_000n, 18, 3000)).toBeCloseTo(1500, 6);
    expect(estimateUsdValue(0n, 6, 1)).toBe(0);
    expect(estimateUsdValue(100n, null, 1)).toBeNull();
    expect(estimateUsdValue(100n, 6, null)).toBeNull();

    expect(formatUsdEstimate(1500)).toBe("≈ $1,500.00");
    expect(formatUsdEstimate(12.345)).toBe("≈ $12.35");
    expect(formatUsdEstimate(0.001)).toBe("< $0.01");
    expect(formatUsdEstimate(0)).toBe("≈ $0.00");
    expect(formatUsdEstimate(null)).toBeNull();
  });
});

describe("outcome receipt math", () => {
  it("computes Core 1v1 win profit and void refund", () => {
    const receipt = computeOutcomeReceiptMath({
      stake: 100_000_000n,
      totalPayoutOnWin: 250_000_000n,
    });
    expect(receipt).toEqual({
      stake: 100_000_000n,
      totalPayoutOnWin: 250_000_000n,
      netProfitOnWin: 150_000_000n,
      refundOnVoid: 100_000_000n,
    });
  });

  it("computes Pool pari-mutuel receipt with and without existing user stake", () => {
    const fresh = computePoolOutcomeReceiptMath({
      additionalStake: 50_000_000n,
      existingOutcomePool: 50_000_000n,
      existingTotalPool: 150_000_000n,
    });
    expect(fresh).not.toBeNull();
    // New outcome pool = 100, new total pool = 200 -> 50 * 200 / 100 = 100 payout, +50 net.
    expect(fresh?.totalPayoutOnWin).toBe(100_000_000n);
    expect(fresh?.netProfitOnWin).toBe(50_000_000n);
    expect(fresh?.refundOnVoid).toBe(50_000_000n);

    expect(
      computePoolOutcomeReceiptMath({
        additionalStake: 0n,
        existingOutcomePool: 50_000_000n,
        existingTotalPool: 150_000_000n,
      }),
    ).toBeNull();
  });

  it("computes Order partial-fill receipt", () => {
    const order = computeOrderOutcomeReceiptMath({
      fillAmount: 250_000_000n,
      totalMakerStake: 1_000_000_000n,
      totalTakerStake: 500_000_000n,
    });
    expect(order).toEqual({
      stake: 250_000_000n,
      totalPayoutOnWin: 750_000_000n,
      netProfitOnWin: 500_000_000n,
      refundOnVoid: 250_000_000n,
    });
  });
});
