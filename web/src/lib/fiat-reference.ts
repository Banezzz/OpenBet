import {
  computeOrderMatchedMakerSlice,
  formatTokenAmount,
  simulatePariMutuelSlippage,
} from "./math";

export type SupportedFiatAsset = "USDC" | "USDT" | "ETH" | "SOL";

export const SPOT_PRICE_CACHE_TTL_MS = 5 * 60 * 1000;
const SPOT_PRICE_FETCH_TIMEOUT_MS = 3_500;
const COINGECKO_SIMPLE_PRICE_URL =
  "https://api.coingecko.com/api/v3/simple/price?ids=ethereum,solana&vs_currencies=usd";

interface SpotPriceCacheEntry {
  priceUsd: number;
  fetchedAtMs: number;
}

const spotPriceCache = new Map<"ETH" | "SOL", SpotPriceCacheEntry>();
let inflightSpotRequest: Promise<Readonly<Partial<Record<"ETH" | "SOL", number>>>> | null =
  null;

/**
 * Normalize collateral symbols (including wrapped & local-mock variants) into a
 * canonical asset key for fiat reference estimates.
 */
export function normalizeAssetSymbol(
  symbol: string | null | undefined,
): SupportedFiatAsset | null {
  if (!symbol) return null;
  const cleaned = symbol.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (
    cleaned === "USDC" ||
    cleaned === "MUSDC" ||
    cleaned === "USDBC" ||
    cleaned === "USDCE"
  ) {
    return "USDC";
  }
  if (cleaned === "USDT" || cleaned === "MUSDT") {
    return "USDT";
  }
  if (cleaned === "ETH" || cleaned === "WETH" || cleaned === "WETH9") {
    return "ETH";
  }
  if (cleaned === "SOL" || cleaned === "WSOL") {
    return "SOL";
  }
  return null;
}

export function isStablecoinSymbol(symbol: string | null | undefined): boolean {
  const normalized = normalizeAssetSymbol(symbol);
  return normalized === "USDC" || normalized === "USDT";
}

export function isVolatileNativeSymbol(symbol: string | null | undefined): boolean {
  const normalized = normalizeAssetSymbol(symbol);
  return normalized === "ETH" || normalized === "SOL";
}

export function getCachedSpotPriceUsd(
  symbol: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  const normalized = normalizeAssetSymbol(symbol);
  if (normalized === null) return null;
  if (normalized === "USDC" || normalized === "USDT") return 1;
  const cached = spotPriceCache.get(normalized);
  if (!cached) return null;
  if (nowMs - cached.fetchedAtMs >= SPOT_PRICE_CACHE_TTL_MS) {
    spotPriceCache.delete(normalized);
    return null;
  }
  return cached.priceUsd;
}

export function setCachedSpotPriceUsd(
  asset: "ETH" | "SOL",
  priceUsd: number,
  nowMs: number = Date.now(),
): void {
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) return;
  spotPriceCache.set(asset, { priceUsd, fetchedAtMs: nowMs });
}

export function clearSpotPriceCache(): void {
  spotPriceCache.clear();
  inflightSpotRequest = null;
}

/**
 * Optional, non-blocking public spot-price fetch with a 5-minute memory cache
 * and silent fallback returning `null` whenever offline, blocked, in SSR, or
 * running without a browser environment. Never throws.
 */
export async function fetchSpotPriceUsd(
  symbol: string | null | undefined,
  options?: {
    fetchImpl?: typeof fetch;
    nowMs?: number;
    signal?: AbortSignal;
  },
): Promise<number | null> {
  const normalized = normalizeAssetSymbol(symbol);
  if (normalized === null) return null;
  if (normalized === "USDC" || normalized === "USDT") return 1;

  const nowMs = options?.nowMs ?? Date.now();
  const cached = getCachedSpotPriceUsd(normalized, nowMs);
  if (cached !== null) return cached;

  // Never make outbound network requests in SSR or headless test environments
  // unless the caller explicitly injects a fetch implementation.
  const hasExplicitFetch = typeof options?.fetchImpl === "function";
  if (!hasExplicitFetch) {
    if (typeof window === "undefined") return null;
    if (typeof navigator !== "undefined") {
      if (navigator.onLine === false) return null;
      if (navigator.webdriver === true) return null;
    }
  }

  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return null;

  try {
    if (!inflightSpotRequest || hasExplicitFetch) {
      const request = (async (): Promise<
        Readonly<Partial<Record<"ETH" | "SOL", number>>>
      > => {
        const controller =
          typeof AbortController !== "undefined" ? new AbortController() : null;
        const timer =
          controller && typeof setTimeout === "function"
            ? setTimeout(() => controller.abort(), SPOT_PRICE_FETCH_TIMEOUT_MS)
            : null;
        const onExternalAbort = () => controller?.abort();
        if (options?.signal && controller) {
          if (options.signal.aborted) {
            controller.abort();
          } else {
            options.signal.addEventListener("abort", onExternalAbort, { once: true });
          }
        }
        try {
          const response = await fetchFn(COINGECKO_SIMPLE_PRICE_URL, {
            method: "GET",
            headers: { Accept: "application/json" },
            signal: controller?.signal ?? options?.signal,
          });
          if (!response.ok) return {};
          const payload = (await response.json()) as {
            ethereum?: { usd?: unknown };
            solana?: { usd?: unknown };
          };
          const out: Partial<Record<"ETH" | "SOL", number>> = {};
          const ethUsd = Number(payload?.ethereum?.usd);
          if (Number.isFinite(ethUsd) && ethUsd > 0) {
            setCachedSpotPriceUsd("ETH", ethUsd, nowMs);
            out.ETH = ethUsd;
          }
          const solUsd = Number(payload?.solana?.usd);
          if (Number.isFinite(solUsd) && solUsd > 0) {
            setCachedSpotPriceUsd("SOL", solUsd, nowMs);
            out.SOL = solUsd;
          }
          return out;
        } catch {
          return {};
        } finally {
          if (timer !== null && typeof clearTimeout === "function") {
            clearTimeout(timer);
          }
          if (options?.signal) {
            options.signal.removeEventListener("abort", onExternalAbort);
          }
        }
      })();

      if (!hasExplicitFetch) {
        inflightSpotRequest = request;
        request.finally(() => {
          if (inflightSpotRequest === request) inflightSpotRequest = null;
        });
      }
      const prices = await request;
      return prices[normalized] ?? getCachedSpotPriceUsd(normalized, nowMs);
    }

    const prices = await inflightSpotRequest;
    return prices[normalized] ?? getCachedSpotPriceUsd(normalized, nowMs);
  } catch {
    return null;
  }
}

/**
 * Convert an integer token amount in base units into an approximate USD number.
 * Returns `null` for invalid inputs or non-finite values.
 */
export function estimateUsdValue(
  amount: bigint,
  decimals: number | null,
  usdPrice: number | null,
): number | null {
  if (
    decimals === null ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    usdPrice === null ||
    !Number.isFinite(usdPrice) ||
    usdPrice <= 0
  ) {
    return null;
  }
  if (amount <= 0n) return 0;
  try {
    const formatted = formatTokenAmount(amount, decimals, Math.min(decimals, 8));
    const numeric = Number(formatted);
    if (!Number.isFinite(numeric)) return null;
    const usd = numeric * usdPrice;
    return Number.isFinite(usd) ? usd : null;
  } catch {
    return null;
  }
}

/**
 * Deterministic, locale-independent USD estimate formatting (e.g. "≈ $1,234.50").
 */
export function formatUsdEstimate(usdValue: number | null): string | null {
  if (usdValue === null || !Number.isFinite(usdValue) || usdValue < 0) return null;
  if (usdValue === 0) return "≈ $0.00";
  if (usdValue < 0.01) return "< $0.01";
  const rounded = usdValue.toFixed(2);
  const [whole, frac] = rounded.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `≈ $${grouped}.${frac}`;
}

export interface OutcomeReceiptMath {
  stake: bigint;
  totalPayoutOnWin: bigint;
  netProfitOnWin: bigint;
  refundOnVoid: bigint;
}

export function computeOutcomeReceiptMath(params: {
  stake: bigint;
  totalPayoutOnWin: bigint;
  refundOnVoid?: bigint;
}): OutcomeReceiptMath {
  const stake = params.stake > 0n ? params.stake : 0n;
  const totalPayoutOnWin =
    params.totalPayoutOnWin > 0n ? params.totalPayoutOnWin : 0n;
  const netProfitOnWin =
    totalPayoutOnWin > stake ? totalPayoutOnWin - stake : 0n;
  const refundOnVoid =
    params.refundOnVoid !== undefined
      ? params.refundOnVoid > 0n
        ? params.refundOnVoid
        : 0n
      : stake;
  return { stake, totalPayoutOnWin, netProfitOnWin, refundOnVoid };
}

export function computePoolOutcomeReceiptMath(params: {
  additionalStake: bigint;
  existingUserOutcomeStake?: bigint;
  existingUserTotalStake?: bigint;
  existingOutcomePool: bigint;
  existingTotalPool: bigint;
}): OutcomeReceiptMath | null {
  if (params.additionalStake <= 0n) return null;
  try {
    const existingUserTotalStake = params.existingUserTotalStake ?? 0n;
    const simulation = simulatePariMutuelSlippage({
      additionalStake: params.additionalStake,
      existingUserOutcomeStake: params.existingUserOutcomeStake ?? 0n,
      existingUserTotalStake,
      existingOutcomePool: params.existingOutcomePool,
      existingTotalPool: params.existingTotalPool,
    });
    const totalStakeAtRisk = existingUserTotalStake + params.additionalStake;
    return computeOutcomeReceiptMath({
      stake: totalStakeAtRisk,
      totalPayoutOnWin: simulation.projectedPayout,
      refundOnVoid: totalStakeAtRisk,
    });
  } catch {
    return null;
  }
}

export function computeOrderOutcomeReceiptMath(params: {
  fillAmount: bigint;
  totalMakerStake: bigint;
  totalTakerStake: bigint;
}): OutcomeReceiptMath | null {
  if (
    params.fillAmount <= 0n ||
    params.totalMakerStake <= 0n ||
    params.totalTakerStake <= 0n
  ) {
    return null;
  }
  try {
    const matched = computeOrderMatchedMakerSlice(
      params.fillAmount,
      params.totalMakerStake,
      params.totalTakerStake,
    );
    return computeOutcomeReceiptMath({
      stake: params.fillAmount,
      totalPayoutOnWin: params.fillAmount + matched,
      refundOnVoid: params.fillAmount,
    });
  } catch {
    return null;
  }
}
