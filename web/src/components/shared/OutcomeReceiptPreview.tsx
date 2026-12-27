"use client";

import React, { useEffect, useReducer } from "react";

import { formatTemplate } from "../../i18n";
import {
  computeOutcomeReceiptMath,
  estimateUsdValue,
  fetchSpotPriceUsd,
  formatUsdEstimate,
  getCachedSpotPriceUsd,
  isVolatileNativeSymbol,
} from "../../lib/fiat-reference";
import { formatTokenAmount } from "../../lib/math";
import { useI18n } from "../Providers";

export interface OutcomeReceiptPreviewProps {
  stake: bigint;
  totalPayoutOnWin: bigint;
  refundOnVoid?: bigint;
  decimals: number | null;
  symbol: string;
  /** Optional irreversible-action reminder (e.g., Pools lock stakes until resolution). */
  irreversibleNote?: string | null;
  className?: string;
}

interface SpotState {
  symbol: string;
  priceUsd: number | null;
}

function spotReducer(
  _state: SpotState,
  action: { symbol: string; priceUsd: number | null },
): SpotState {
  return action;
}

/**
 * Plain-language two-scenario outcome receipt ("If you win" / "If void or timeout")
 * with optional non-blocking USD reference estimates.
 *
 * Uses `useReducer` rather than `useState` / `useRef` so mounting it inside
 * detail views never shifts positional SSR hook queues.
 */
export function OutcomeReceiptPreview({
  stake,
  totalPayoutOnWin,
  refundOnVoid,
  decimals,
  symbol,
  irreversibleNote,
  className = "",
}: OutcomeReceiptPreviewProps) {
  const { dict } = useI18n();
  const [spot, dispatchSpot] = useReducer(spotReducer, {
    symbol,
    priceUsd: getCachedSpotPriceUsd(symbol),
  });

  useEffect(() => {
    const syncPrice = getCachedSpotPriceUsd(symbol);
    dispatchSpot({ symbol, priceUsd: syncPrice });
    if (syncPrice !== null || !isVolatileNativeSymbol(symbol)) return;
    const controller =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    let cancelled = false;
    void fetchSpotPriceUsd(symbol, { signal: controller?.signal }).then((price) => {
      if (!cancelled && price !== null) {
        dispatchSpot({ symbol, priceUsd: price });
      }
    });
    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [symbol]);

  if (stake <= 0n) return null;

  const receipt = computeOutcomeReceiptMath({
    stake,
    totalPayoutOnWin,
    refundOnVoid,
  });

  const formatAmount = (amount: bigint): string =>
    decimals !== null
      ? `${formatTokenAmount(amount, decimals)} ${symbol}`.trim()
      : amount.toString();

  const activeSpotUsd = spot.symbol === symbol ? spot.priceUsd : getCachedSpotPriceUsd(symbol);
  const winTotalUsd = formatUsdEstimate(
    estimateUsdValue(receipt.totalPayoutOnWin, decimals, activeSpotUsd),
  );
  const refundUsd = formatUsdEstimate(
    estimateUsdValue(receipt.refundOnVoid, decimals, activeSpotUsd),
  );
  const showVolatileDisclaimer =
    isVolatileNativeSymbol(symbol) && (winTotalUsd !== null || refundUsd !== null);

  return (
    <section
      data-outcome-receipt=""
      aria-label={dict.outcomeReceipt.heading}
      className={`space-y-2.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3.5 text-xs ${className}`}
    >
      <p className="font-medium text-[var(--muted)]">{dict.outcomeReceipt.heading}</p>
      <dl className="space-y-2">
        <div className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-3">
          <dt className="shrink-0 font-medium text-[var(--fg)]">
            {dict.outcomeReceipt.ifYouWin}
          </dt>
          <dd className="min-w-0 font-mono-tabular sm:text-right">
            <span className="font-semibold text-[var(--yes-fg)]">
              {formatTemplate(dict.outcomeReceipt.netProfitInline, {
                profit: `+${formatAmount(receipt.netProfitOnWin)}`,
              })}
            </span>
            <span className="ml-1.5 text-[var(--muted)]">
              {formatTemplate(dict.outcomeReceipt.totalInline, {
                total: formatAmount(receipt.totalPayoutOnWin),
              })}
            </span>
            {winTotalUsd ? (
              <span className="ml-1.5 text-[var(--muted)]">{`(${winTotalUsd})`}</span>
            ) : null}
          </dd>
        </div>

        <div className="flex flex-col gap-0.5 border-t border-[var(--border-subtle)] pt-2 sm:flex-row sm:items-baseline sm:justify-between sm:gap-3">
          <dt className="shrink-0 font-medium text-[var(--fg)]">
            {dict.outcomeReceipt.ifVoidOrTimeout}
          </dt>
          <dd className="min-w-0 font-mono-tabular sm:text-right">
            <span className="font-medium text-[var(--fg)]">
              {formatTemplate(dict.outcomeReceipt.fullRefundInline, {
                refund: formatAmount(receipt.refundOnVoid),
              })}
            </span>
            {refundUsd ? (
              <span className="ml-1.5 text-[var(--muted)]">{`(${refundUsd})`}</span>
            ) : null}
          </dd>
        </div>
      </dl>

      {showVolatileDisclaimer ? (
        <p className="border-t border-[var(--border-subtle)] pt-2 leading-relaxed text-[var(--muted)]">
          {dict.outcomeReceipt.volatileSettlementDisclaimer}
        </p>
      ) : null}

      {irreversibleNote ? (
        <p className="border-t border-[var(--border-subtle)] pt-2 leading-relaxed text-[var(--muted)]">
          {irreversibleNote}
        </p>
      ) : null}
    </section>
  );
}
