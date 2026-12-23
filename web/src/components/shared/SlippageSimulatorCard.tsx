"use client";

import React, { type ReactNode } from "react";

import {
  computeCoreImpliedOdds,
  computeOrderMatchedMakerSlice,
  formatTokenAmount,
  simulatePariMutuelSlippage,
} from "../../lib";
import { useI18n } from "../Providers";
import { formatBpsDecimal, formatBpsPercent } from "../guards";
import { DataRow } from "../ui";

export interface PoolSlippageSimulatorCardProps {
  mode?: "pool";
  decimals: number | null;
  symbol?: string;
  additionalStake: bigint;
  existingUserOutcomeStake?: bigint;
  existingUserTotalStake?: bigint;
  existingOutcomePool: bigint;
  existingTotalPool: bigint;
  title?: ReactNode;
  className?: string;
}

export interface OrderSlippageSimulatorCardProps {
  mode: "order";
  decimals: number | null;
  symbol?: string;
  fillAmount: bigint;
  totalMakerStake: bigint;
  totalTakerStake: bigint;
  title?: ReactNode;
  className?: string;
}

export type SlippageSimulatorCardProps =
  | PoolSlippageSimulatorCardProps
  | OrderSlippageSimulatorCardProps;

export function SlippageSimulatorCard(props: SlippageSimulatorCardProps) {
  const { dict } = useI18n();
  const { decimals, symbol = "" } = props;
  const formatAmount = (amount: bigint): string =>
    decimals !== null
      ? `${formatTokenAmount(amount, decimals)} ${symbol}`.trim()
      : amount.toString();
  const formatSigned = (amount: bigint): string => {
    if (amount > 0n) return `+${formatAmount(amount)}`;
    if (amount < 0n) return `-${formatAmount(-amount)}`;
    return formatAmount(0n);
  };

  if (props.mode === "order") {
    const { fillAmount, totalMakerStake, totalTakerStake } = props;
    if (
      fillAmount <= 0n ||
      totalMakerStake <= 0n ||
      totalTakerStake <= 0n ||
      fillAmount > totalTakerStake
    ) {
      return null;
    }
    let matchedSlice: bigint;
    let odds: ReturnType<typeof computeCoreImpliedOdds>;
    try {
      matchedSlice = computeOrderMatchedMakerSlice(
        fillAmount,
        totalMakerStake,
        totalTakerStake,
      );
      odds = computeCoreImpliedOdds(totalMakerStake, totalTakerStake);
    } catch {
      return null;
    }
    const totalPayoutOnWin = fillAmount + matchedSlice;
    const netProfit = matchedSlice;
    const fillMultiplierBps =
      fillAmount > 0n ? (totalPayoutOnWin * 10_000n) / fillAmount : 0n;

    return (
      <section
        className={`space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 ${props.className ?? ""}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold tracking-tight">
            {props.title ?? dict.order.impliedOdds}
          </h3>
          <span className="font-mono-tabular text-lg font-semibold tracking-tight text-[var(--yes-fg)]">
            {formatBpsDecimal(fillMultiplierBps)}
          </span>
        </div>
        <dl>
          <DataRow label={dict.core.impliedOdds.makerMultiplierLabel}>
            {odds.makerMultiplier}
          </DataRow>
          <DataRow label={dict.core.impliedOdds.takerMultiplierLabel}>
            {odds.takerMultiplier}
          </DataRow>
          <DataRow label={dict.order.fillAmountLabel}>
            {formatAmount(fillAmount)}
          </DataRow>
          <DataRow label={dict.order.matchedMakerStake}>
            {formatAmount(matchedSlice)}
          </DataRow>
          <DataRow label={dict.order.impliedOdds}>
            {formatBpsDecimal(fillMultiplierBps)}
          </DataRow>
          <DataRow label={dict.pool.claim.payoutLabel}>
            {formatAmount(totalPayoutOnWin)}
          </DataRow>
          <DataRow label={dict.v11.projectedNetProfitLabel}>
            {formatSigned(netProfit)}
          </DataRow>
        </dl>
        <p className="text-xs leading-relaxed text-[var(--muted)]">{dict.order.zeroDustNote}</p>
      </section>
    );
  }

  const {
    additionalStake,
    existingUserOutcomeStake = 0n,
    existingUserTotalStake = 0n,
    existingOutcomePool,
    existingTotalPool,
  } = props;
  if (additionalStake <= 0n) return null;
  let simulation: ReturnType<typeof simulatePariMutuelSlippage>;
  try {
    simulation = simulatePariMutuelSlippage({
      additionalStake,
      existingUserOutcomeStake,
      existingUserTotalStake,
      existingOutcomePool,
      existingTotalPool,
    });
  } catch {
    return null;
  }

  return (
    <section
      className={`space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 ${props.className ?? ""}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold tracking-tight">
          {props.title ?? dict.pool.projectedPayoutLabel}
        </h3>
        <span className="font-mono-tabular text-lg font-semibold tracking-tight text-[var(--yes-fg)]">
          {simulation.postBetMultiplierBps !== null
            ? formatBpsDecimal(simulation.postBetMultiplierBps)
            : "—"}
        </span>
      </div>
      <dl>
        <DataRow label={dict.v11.preBetMultiplierLabel}>
          {simulation.preBetMultiplierBps !== null
            ? formatBpsDecimal(simulation.preBetMultiplierBps)
            : "—"}
        </DataRow>
        <DataRow label={dict.v11.postBetMultiplierLabel}>
          {simulation.postBetMultiplierBps !== null
            ? formatBpsDecimal(simulation.postBetMultiplierBps)
            : "—"}
        </DataRow>
        <DataRow label={dict.v11.dilutionImpactLabel}>
          {simulation.dilutionImpactBps !== null
            ? formatBpsPercent(simulation.dilutionImpactBps)
            : "0.00%"}
        </DataRow>
        <DataRow label={dict.pool.projectedPayoutLabel}>
          {formatAmount(simulation.projectedPayout)}
        </DataRow>
        <DataRow label={dict.v11.projectedNetProfitLabel}>
          {formatSigned(simulation.projectedNetProfit)}
        </DataRow>
      </dl>
      {!simulation.hasCounterLiquidity ? (
        <p className="rounded-lg border border-[var(--warn-border)] bg-[var(--warn-soft)] px-3 py-2 text-xs font-medium text-[var(--warn-fg)]">
          {dict.v11.noCounterLiquidityWarning}
        </p>
      ) : null}
    </section>
  );
}
