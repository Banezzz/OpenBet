"use client";

import React from "react";

import { formatTemplate, type TranslationDictionary } from "../../i18n";
import { formatTokenAmount } from "../../lib/math";
import { useI18n } from "../Providers";
import { SMALL_BUTTON_CLASS } from "../ui";

export interface TxStepItem {
  label: string;
  detail?: string;
}

export interface TxStepProgressProps {
  steps: readonly TxStepItem[];
  /** 0-based index of the currently executing step, or `null` when previewing before submission. */
  activeIndex: number | null;
  className?: string;
}

/**
 * Compact inline 2-step progress indicator for multi-step wallet flows
 * (ERC-20 approve -> confirm, EIP-2612 permit -> confirm, native wrap -> lock).
 * Stateless so it never touches SSR hook queues.
 */
export function TxStepProgress({
  steps,
  activeIndex,
  className = "",
}: TxStepProgressProps) {
  const { dict } = useI18n();
  if (steps.length < 2) return null;
  const total = steps.length;
  return (
    <div
      data-tx-steps=""
      aria-label={dict.txSteps.heading}
      className={`space-y-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-3 text-xs ${className}`}
    >
      <p className="font-medium text-[var(--muted)]">{dict.txSteps.heading}</p>
      <ol className="space-y-2">
        {steps.map((step, index) => {
          const isActive = activeIndex !== null && index === activeIndex;
          const isCompleted = activeIndex !== null && index < activeIndex;
          return (
            <li
              key={`${index}-${step.label}`}
              aria-current={isActive ? "step" : undefined}
              className="flex items-start gap-2.5"
            >
              <span
                aria-hidden
                className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border font-mono-tabular text-[10px] font-semibold ${
                  isCompleted
                    ? "border-[var(--yes)] bg-[var(--yes)] text-white"
                    : isActive
                      ? "animate-pulse border-[var(--fg)] bg-[var(--fg)] text-[var(--bg)]"
                      : "border-[var(--border-strong)] bg-[var(--surface-elevated)] text-[var(--muted)]"
                }`}
              >
                {index + 1}
              </span>
              <div className="min-w-0 flex-1">
                <p
                  className={`font-medium leading-snug ${
                    isActive || isCompleted ? "text-[var(--fg)]" : "text-[var(--fg)]"
                  }`}
                >
                  <span className="mr-1.5 font-mono-tabular text-[11px] text-[var(--muted)]">
                    {formatTemplate(dict.txSteps.stepCounter, {
                      step: index + 1,
                      total,
                    })}
                  </span>
                  <span>{step.label}</span>
                </p>
                {step.detail ? (
                  <p className="mt-0.5 leading-relaxed text-[var(--muted)]">{step.detail}</p>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export interface ActionReasonHintProps {
  /** Human-readable explanation of why the primary button above is currently disabled. */
  reason: string | null | undefined;
  /** Optional 1-click remediation button label (e.g. "Switch network"). */
  actionLabel?: string;
  /** Optional click handler for the remediation button. */
  onAction?: () => void;
  actionDisabled?: boolean;
  className?: string;
}

/**
 * Small, scannable inline hint placed directly beneath a disabled primary CTA
 * so users always know why the button cannot be clicked yet.
 */
export function ActionReasonHint({
  reason,
  actionLabel,
  onAction,
  actionDisabled = false,
  className = "",
}: ActionReasonHintProps) {
  if (!reason || reason.trim() === "") return null;
  return (
    <div
      data-action-reason=""
      role="status"
      aria-live="polite"
      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface)] px-3 py-2 text-xs leading-relaxed text-[var(--muted)] ${className}`}
    >
      <span className="min-w-0 flex-1">{reason}</span>
      {actionLabel && onAction ? (
        <button
          type="button"
          onClick={onAction}
          disabled={actionDisabled}
          className={`${SMALL_BUTTON_CLASS} shrink-0`}
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

export interface FundingStepsInput {
  family: "evm" | "solana";
  /** Final action label shown in step 2 (e.g. "Accept bet", "Place bet", "Fill order"). */
  confirmActionLabel: string;
  /** Token symbol (e.g. "USDC", "WETH9", "SOL"). */
  tokenSymbol: string;
  /** Required stake in base units. */
  requiredAmount: bigint;
  /** EVM: current ERC-20 allowance; ignored on Solana. */
  currentAllowance?: bigint | null;
  /** EVM: current WETH9 balance; ignored on Solana. */
  currentWrappedBalance?: bigint | null;
  /** Whether the user enabled native ETH/SOL auto-wrap. */
  useNativeWrap: boolean;
  /** EVM: whether OpenBetNativeRouter is verified and bound (1-tx ETH or permit). */
  nativeRouterVerified?: boolean;
  dict: TranslationDictionary;
}

/**
 * Derive the 2-step preview list when a funding flow involves an approval,
 * off-chain permit signature, or native wrap prior to locking the stake.
 * Returns an empty array when only a single direct transaction is needed.
 */
export function buildFundingTxSteps(input: FundingStepsInput): TxStepItem[] {
  const {
    family,
    confirmActionLabel,
    tokenSymbol,
    requiredAmount,
    currentAllowance,
    currentWrappedBalance,
    useNativeWrap,
    nativeRouterVerified = false,
    dict,
  } = input;

  if (requiredAmount <= 0n) return [];
  const t = dict.txSteps;
  const symbol = tokenSymbol.trim() || dict.common.token;

  if (family === "solana") {
    if (!useNativeWrap) return [];
    return [
      {
        label: t.wrapSolTitle,
        detail: t.wrapSolDetail,
      },
      {
        label: confirmActionLabel,
        detail: t.confirmStakeAtomicDetail,
      },
    ];
  }

  if (useNativeWrap) {
    // Bound native router accepts native ETH directly in 1 transaction.
    if (nativeRouterVerified) return [];
    const needsWrap = (currentWrappedBalance ?? 0n) < requiredAmount;
    const needsApprove = (currentAllowance ?? 0n) < requiredAmount;
    if (!needsWrap && !needsApprove) return [];
    return [
      {
        label: needsWrap ? t.wrapEthTitle : formatTemplate(t.approveTokenTitle, { token: symbol }),
        detail: needsWrap ? t.wrapEthDetail : t.approveTokenDetail,
      },
      {
        label: confirmActionLabel,
        detail: t.confirmStakeDetail,
      },
    ];
  }

  if (currentAllowance === null || currentAllowance === undefined) return [];
  if (currentAllowance >= requiredAmount) return [];

  if (nativeRouterVerified) {
    return [
      {
        label: formatTemplate(t.signPermitTitle, { token: symbol }),
        detail: t.signPermitDetail,
      },
      {
        label: confirmActionLabel,
        detail: t.confirmStakeDetail,
      },
    ];
  }

  return [
    {
      label: formatTemplate(t.approveTokenTitle, { token: symbol }),
      detail: t.approveTokenDetail,
    },
    {
      label: confirmActionLabel,
      detail: t.confirmStakeDetail,
    },
  ];
}

/**
 * Format a concise insufficient-balance reason showing the exact shortfall.
 */
export function formatShortfallReason(params: {
  balance: bigint;
  needed: bigint;
  decimals: number | null;
  symbol: string;
  dict: TranslationDictionary;
}): string {
  const shortfall = params.needed > params.balance ? params.needed - params.balance : 0n;
  const formattedShortfall =
    params.decimals !== null
      ? `${formatTokenAmount(shortfall, params.decimals)} ${params.symbol}`.trim()
      : shortfall.toString();
  return formatTemplate(params.dict.txSteps.reasons.insufficientBalanceShortfall, {
    shortfall: formattedShortfall,
  });
}
