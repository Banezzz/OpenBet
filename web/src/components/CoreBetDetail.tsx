"use client";

import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, ArrowRight, Check, RefreshCw } from "lucide-react";
import { useAccount, usePublicClient, useSwitchChain, useWalletClient } from "wagmi";
import { encodeFunctionData, zeroAddress, zeroHash, type Address, type Hex } from "viem";

import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { getSupportedChain } from "../config/chains";
import {
  classifyPriceFeed,
  classifyResolver,
  resolveDeployment,
  verifyMarketContract,
  type ResolverClassification,
} from "../config/deployments";
import { formatTemplate } from "../i18n";
import {
  buildEvmTicketMarketKey,
  buildMarketQuery,
  buildMutualResolveTypedData,
  buildNativeRouterEthDepositCall,
  buildNativeRouterEthUnwrapCall,
  buildNativeRouterPermitDepositCall,
  canUnwrapWethClaim,
  decodeChainlinkConfig,
  decodeMultisigConfig,
  decodeOptimisticConfig,
  deriveChainlinkOutcomeLabels,
  executeEvmBatchOrSequential,
  fetchTicketsFromRelay,
  formatTokenAmount,
  getCanonicalWeth9Address,
  hashMutualResolveTypedData,
  inspectAndUnwrapSignature,
  marketStorageKey,
  PRICE_MODE,
  planEvmFundingCalls,
  publishTicketToRelay,
  EvmBatchPendingTimeoutError,
  verifyOnChainCompatibleTypedSignature,
  verifyTermsPayload,
  waitForEvmBatchConfirmation,
  type ChainlinkConfig,
  type Eip1193RequestFn,
  type MultisigConfig,
  type ParsedMarketQuery,
  type PlannedEvmCall,
  type TermsEnvelopeV1,
  type TermsVerificationStatus,
} from "../lib";
import type { CompanionSseStatus } from "../lib/companion-sse";
import {
  cacheVerifiedTermsPayload,
  getCachedTermsPayload,
  publishTermsToCompanion,
  resolveTermsForMarket,
} from "../lib/terms-store";
import { decodeOpenBetError } from "../lib/errors";
import { isAddressInList } from "../lib/market-role";
import { buildPostCreationEvmKey } from "../lib/post-creation";
import { recordMarketAction } from "../lib/ux-metrics";
import { trackLocalEvmMarket, useRuntimeEndpoints } from "./runtime-settings";
import {
  useChainTimestamp,
  useDeploymentOverride,
  useI18n,
} from "./Providers";
import { UndeployedSmartWalletAlert } from "./shared/SmartWalletDeploymentAlert";
import {
  useChainlinkFeed,
  useContractSupportedEvmTokens,
  useCoreBet,
  useCoreClaimed,
  useTokenInfo,
} from "./hooks";
import {
  buildPoolOutcomeLabels,
  canWriteAgainstMarketContract,
  createClaimRecipientState,
  formatBpsDecimal,
  formatBpsPercent,
  formatChainlinkFeedSymbol,
  formatUtcTimestamp,
  parseAddressField,
  parseDateTimeLocalToTimestamp,
  parseSignatureHex,
  reduceRecipientState,
  shouldShowManualPayloadInput,
  timestampToDateTimeLocal,
} from "./guards";
import { isContractDeployed, simulateAndWriteContract, waitForSuccessfulReceipt } from "./tx";
import {
  ActionReasonHint,
  ChallengeCountdownBanner,
  LiveSyncBadge,
  OddsSplitBar,
  OutcomeReceiptPreview,
  PostCreationCard,
  ResolutionRulesDisclosure,
  RoleContextBanner,
  ShareLinkCard,
  StickyBetSlipLayout,
  TermsVerificationCard,
  TxStepProgress,
  buildEvmLiveMarketKey,
  buildFundingTxSteps,
  computeBinaryOdds,
  formatCompactDuration,
  formatShortfallReason,
  useCompanionLiveSync,
  type OddsSplitBarProps,
} from "./shared";
import { formatCorePotLabel } from "./shared/MarketSummaryCard";
import {
  checkNativeRouterBinding,
  getPermitDeadline,
  sendPlannedCall,
  signEip2612Permit,
  useNativeRouterBinding,
} from "./shared/native-router";
import { ChainlinkProofStudio } from "./ChainlinkProofStudio";
import { NotifyBell } from "./NotifyBell";
import { OptimisticBondStudio, ToggleCard } from "./OptimisticBondStudio";
import { WitnessVoteStudio } from "./WitnessVoteStudio";
import {
  Card,
  CopyButton,
  DataRow,
  DeadlineInput,
  Field,
  InlineAlert,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
  StatusPill,
  useNavigateQuery,
  type StatusPillTone,
} from "./ui";

const STATUS_KEYS = ["NONE", "OPEN", "LOCKED", "CANCELLED", "RESOLVED"] as const;
const CHAINLINK_MODE_KEYS = ["EXPIRY_GTE", "EXPIRY_LTE", "TOUCH_GTE", "TOUCH_LTE"] as const;

const WETH9_WITHDRAW_ABI = [
  {
    type: "function",
    name: "withdraw",
    stateMutability: "nonpayable",
    inputs: [{ name: "amount", type: "uint256" }],
    outputs: [],
  },
] as const;

interface MutualResolveRelayTicket {
  chainId: number;
  core: Address;
  betId: string;
  outcome: number;
  deadline: string;
  signer: Address;
  signature: Hex;
}

function parseMutualResolveRelayTicket(raw: string): MutualResolveRelayTicket | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const chainId = Number(record.chainId);
    if (!Number.isInteger(chainId) || chainId <= 0) return null;
    const coreRaw = record.core ?? record.coreAddress;
    if (typeof coreRaw !== "string") return null;
    const core = parseAddressField(coreRaw);
    if (!core) return null;
    const betIdRaw = record.betId ?? record.marketId;
    let betId: string | null = null;
    if (typeof betIdRaw === "string" && /^\d+$/.test(betIdRaw.trim())) {
      betId = BigInt(betIdRaw.trim()).toString();
    } else if (
      typeof betIdRaw === "number" &&
      Number.isSafeInteger(betIdRaw) &&
      betIdRaw >= 0
    ) {
      betId = BigInt(betIdRaw).toString();
    }
    if (betId === null) return null;
    const outcome = Number(record.outcome);
    if (!Number.isInteger(outcome) || outcome < 0 || outcome > 2) return null;
    const deadlineRaw = record.deadline;
    let deadline: string | null = null;
    if (typeof deadlineRaw === "string" && /^\d+$/.test(deadlineRaw.trim())) {
      deadline = BigInt(deadlineRaw.trim()).toString();
    } else if (
      typeof deadlineRaw === "number" &&
      Number.isSafeInteger(deadlineRaw) &&
      deadlineRaw >= 0
    ) {
      deadline = BigInt(deadlineRaw).toString();
    } else if (typeof deadlineRaw === "bigint" && deadlineRaw >= 0n) {
      deadline = deadlineRaw.toString();
    }
    if (deadline === null) return null;
    if (typeof record.signer !== "string") return null;
    const signer = parseAddressField(record.signer);
    if (!signer) return null;
    if (typeof record.signature !== "string") return null;
    const signature = parseSignatureHex(record.signature);
    if (!signature) return null;
    return { chainId, core, betId, outcome, deadline, signer, signature };
  } catch {
    return null;
  }
}

function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

function classificationLabel(
  classification: ResolverClassification,
  dict: ReturnType<typeof useI18n>["dict"],
): string {
  if (classification === "social-multisig") return dict.resolvers.socialMultisig.title;
  if (classification === "chainlink-price") return dict.resolvers.chainlinkPrice.title;
  if (classification === "optimistic-bond") return dict.resolvers.optimisticBond.title;
  return dict.resolvers.custom.warningBadge;
}

/* -------------------------------------------------------------------------- */
/* Stateless detail chrome shared by the Core, Pool, and Order views           */
/* -------------------------------------------------------------------------- */

export const SLIP_BUTTON_CLASS = `${PRIMARY_BUTTON_CLASS} w-full py-3`;

export type MarketLifecycleStage = "open" | "locked" | "resolved" | "cancelled";

export function MarketDetailTopBar({
  title,
  marketLabel,
  syncStatus,
  children,
}: {
  title: string;
  marketLabel: string;
  syncStatus: CompanionSseStatus;
  /** Status and trust pills. */
  children?: ReactNode;
}) {
  const { dict } = useI18n();
  const navigateQuery = useNavigateQuery();
  return (
    <div className="space-y-4">
      <button type="button" onClick={() => navigateQuery()} className={SMALL_BUTTON_CLASS}>
        <ArrowRight aria-hidden className="h-3.5 w-3.5 rotate-180" />
        {dict.uiV2.allMarketsTab}
      </button>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
          <span className="rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] px-2.5 py-1 font-mono-tabular text-xs text-[var(--muted)]">
            {marketLabel}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {children}
          <LiveSyncBadge status={syncStatus} />
        </div>
      </div>
    </div>
  );
}

export function MarketNetworkAlert({
  unsupported,
  expected,
  connected,
  switching,
  canSwitch,
  onSwitch,
}: {
  unsupported: boolean;
  expected: { name: string; chainId: number };
  connected: { name: string; chainId: number };
  switching: boolean;
  canSwitch: boolean;
  onSwitch: () => void;
}) {
  const { dict } = useI18n();
  return (
    <InlineAlert tone="strong" title={dict.wallet.switchNetwork}>
      <div className="space-y-2">
        <p>
          {unsupported
            ? dict.wallet.unsupportedChain
            : formatTemplate(dict.wallet.networkMismatchDescription, { chain: expected.name })}
        </p>
        <p className="font-mono-tabular text-xs">
          {`${dict.wallet.networkMismatchExpected}: ${expected.name} (${expected.chainId})`}
        </p>
        <p className="font-mono-tabular text-xs">
          {`${dict.wallet.networkMismatchConnected}: ${connected.name} (${connected.chainId})`}
        </p>
        <button
          type="button"
          disabled={switching || !canSwitch}
          onClick={onSwitch}
          className="rounded-lg border border-[var(--accent-fg)] px-3 py-1.5 text-xs font-semibold transition hover:bg-[var(--accent-fg)] hover:text-[var(--accent)] disabled:opacity-50"
        >
          {switching ? dict.wallet.connecting : dict.wallet.networkMismatchAction}
        </button>
      </div>
    </InlineAlert>
  );
}

/** Blocking trust warning that needs an explicit acknowledgement before writes. */
export function SecurityGateCard({
  tone,
  title,
  description,
  children,
  acknowledged,
  onAcknowledge,
  acknowledgeLabel,
}: {
  tone: "no" | "warn";
  title: string;
  description: string;
  children?: ReactNode;
  acknowledged: boolean;
  onAcknowledge: (value: boolean) => void;
  acknowledgeLabel: string;
}) {
  return (
    <Card
      className={
        tone === "no"
          ? "border-2 border-[var(--no)]! bg-[var(--no-soft)]!"
          : "border-2 border-[var(--warn)]! bg-[var(--warn-soft)]!"
      }
      title={
        <span className="inline-flex items-center gap-2">
          <AlertTriangle
            aria-hidden
            className={`h-4 w-4 shrink-0 ${
              tone === "no" ? "text-[var(--no-fg)]" : "text-[var(--warn-fg)]"
            }`}
          />
          {title}
        </span>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="break-words leading-relaxed">{description}</p>
        {children ? <dl>{children}</dl> : null}
        <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] p-3.5 font-medium">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(event) => onAcknowledge(event.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
          />
          <span>{acknowledgeLabel}</span>
        </label>
      </div>
    </Card>
  );
}

export function ActionFeedback({
  error,
  success,
}: {
  error: string | null;
  success: string | null;
}) {
  return (
    <>
      {error ? <InlineAlert tone="strong">{error}</InlineAlert> : null}
      {success ? <InlineAlert tone="success">{success}</InlineAlert> : null}
    </>
  );
}

function LifecycleRail({ stage }: { stage: MarketLifecycleStage }) {
  const { dict } = useI18n();
  const steps = [
    dict.uiV2.lifecycleCreated,
    dict.uiV2.lifecycleOpen,
    dict.uiV2.lifecycleLocked,
    dict.uiV2.lifecycleResolved,
  ];
  // A cancelled market never advances past its publication.
  const current = stage === "open" ? 1 : stage === "locked" ? 2 : stage === "resolved" ? 3 : 0;
  return (
    <ol className="grid grid-cols-4 gap-2">
      {steps.map((label, index) => {
        const reached = index <= current;
        const active = index === current;
        return (
          <li key={label} aria-current={active ? "step" : undefined} className="min-w-0 space-y-2">
            <span
              aria-hidden
              className={`block h-1 rounded-full ${reached ? "bg-[var(--fg)]" : "bg-[var(--border)]"}`}
            />
            <span
              className={`flex items-start gap-1.5 text-xs leading-snug ${
                active ? "font-semibold" : ""
              } ${reached ? "text-[var(--fg)]" : "text-[var(--muted)]"}`}
            >
              {reached && !active ? (
                <Check aria-hidden className="mt-px hidden h-3.5 w-3.5 shrink-0 sm:block" />
              ) : (
                <span
                  aria-hidden
                  className={`mt-1 hidden h-2 w-2 shrink-0 rounded-full border sm:block ${
                    active
                      ? "border-[var(--fg)] bg-[var(--fg)]"
                      : "border-[var(--border)] bg-[var(--surface-elevated)]"
                  }`}
                />
              )}
              <span className="min-w-0 break-words">{label}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function resolveDeadlinePill(
  stage: MarketLifecycleStage,
  chainNow: bigint | null,
  closeTime: bigint,
  expiry: bigint,
  dict: ReturnType<typeof useI18n>["dict"],
): { label: string; tone: StatusPillTone } | null {
  if (chainNow === null || stage === "resolved" || stage === "cancelled") return null;
  const countdown = (
    deadline: bigint,
    template: string,
  ): { label: string; tone: StatusPillTone } | null => {
    const remaining = deadline - chainNow;
    if (remaining <= 0n) return null;
    return {
      label: formatTemplate(template, { remaining: formatCompactDuration(Number(remaining)) }),
      tone: remaining <= 3_600n ? "warn" : "neutral",
    };
  };
  return (
    (stage === "open" ? countdown(closeTime, dict.uiV2.closesIn) : null) ??
    countdown(expiry, dict.uiV2.expiresIn) ?? { label: dict.uiV2.closedLabel, tone: "neutral" }
  );
}

export function MarketHeroCard({
  potLabel,
  pot,
  stage,
  chainNow,
  closeTime,
  expiry,
  odds,
  tiles,
}: {
  potLabel: string;
  pot: string;
  stage: MarketLifecycleStage;
  chainNow: bigint | null;
  closeTime: bigint;
  expiry: bigint;
  odds: OddsSplitBarProps;
  tiles: ReadonlyArray<{ label: string; value: string }>;
}) {
  const { dict } = useI18n();
  const deadline = resolveDeadlinePill(stage, chainNow, closeTime, expiry, dict);
  return (
    <Card>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-medium text-[var(--muted)]">{potLabel}</p>
            <p className="mt-1 break-all font-mono-tabular text-3xl font-semibold tracking-tight">
              {pot}
            </p>
          </div>
          {deadline ? <StatusPill tone={deadline.tone}>{deadline.label}</StatusPill> : null}
        </div>
        <OddsSplitBar {...odds} />
        <LifecycleRail stage={stage} />
        <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {tiles.map((tile) => (
            <div key={tile.label} className="min-w-0 rounded-xl bg-[var(--surface)] px-3.5 py-3">
              <dt className="text-xs text-[var(--muted)]">{tile.label}</dt>
              <dd className="mt-1 break-words font-mono-tabular text-sm font-semibold">
                {tile.value}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </Card>
  );
}

/** Elevated right-column card used by the bet and settlement slips. */
export function SlipCard({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <Card
      title={title}
      description={description}
      className="shadow-[0_12px_32px_rgba(0,0,0,0.08)]!"
    >
      <div className="space-y-4">{children}</div>
    </Card>
  );
}

const OUTCOME_CARD_TONE = {
  yes: {
    idle: "border-[var(--yes-border)] bg-[var(--yes-soft)]",
    selected: "border-[var(--yes)] bg-[var(--yes-soft)] ring-1 ring-[var(--yes)]",
    text: "text-[var(--yes-fg)]",
  },
  no: {
    idle: "border-[var(--no-border)] bg-[var(--no-soft)]",
    selected: "border-[var(--no)] bg-[var(--no-soft)] ring-1 ring-[var(--no)]",
    text: "text-[var(--no-fg)]",
  },
  neutral: {
    idle: "border-[var(--border)] bg-[var(--surface)]",
    selected:
      "border-[var(--border-strong)] bg-[var(--surface)] ring-1 ring-[var(--border-strong)]",
    text: "text-[var(--fg)]",
  },
} as const;

/** Outcome tile: a toggle button with `onSelect`, a static preview without it. */
export function OutcomeCard({
  tone,
  label,
  probabilityBps,
  multiplierBps,
  footnote,
  selected = false,
  onSelect,
}: {
  tone: keyof typeof OUTCOME_CARD_TONE;
  label: string;
  probabilityBps: bigint | null;
  multiplierBps: bigint | null;
  footnote?: string;
  selected?: boolean;
  onSelect?: () => void;
}) {
  const styles = OUTCOME_CARD_TONE[tone];
  const className = `block w-full min-w-0 rounded-xl border p-3.5 text-left ${
    selected ? styles.selected : styles.idle
  }`;
  const body = (
    <>
      <span
        className={`flex items-start justify-between gap-2 text-sm font-semibold ${styles.text}`}
      >
        <span className="line-clamp-2 min-w-0 break-words">{label}</span>
        {selected ? <Check aria-hidden className="mt-0.5 h-4 w-4 shrink-0" /> : null}
      </span>
      <span className="mt-2 flex flex-wrap items-baseline justify-between gap-x-2 font-mono-tabular">
        <span className="text-xl font-semibold tracking-tight text-[var(--fg)]">
          {probabilityBps !== null ? formatBpsPercent(probabilityBps) : "—"}
        </span>
        <span className="text-xs text-[var(--muted)]">
          {multiplierBps !== null ? formatBpsDecimal(multiplierBps, "×") : "—"}
        </span>
      </span>
      {footnote ? (
        <span className="mt-1.5 block break-words text-xs text-[var(--muted)]">{footnote}</span>
      ) : null}
    </>
  );
  return onSelect ? (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={`${className} outline-none transition hover:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-strong)] active:scale-[0.99]`}
    >
      {body}
    </button>
  ) : (
    <div className={className}>{body}</div>
  );
}

/** Emerald / crimson duel preview for the two-sided Core and Order markets. */
export function BinaryOutcomePreview({
  labels,
  makerStake,
  takerStake,
  formatAmount,
  highlighted,
}: {
  labels: readonly [string, string];
  makerStake: bigint;
  takerStake: bigint;
  formatAmount: (amount: bigint) => string;
  /** Outcome the connected account holds or is about to take. */
  highlighted: 1 | 2 | null;
}) {
  const { dict } = useI18n();
  const odds = computeBinaryOdds(makerStake, takerStake);
  const footnote = (label: string, role: string, stake: bigint) =>
    label === role ? formatAmount(stake) : `${role} · ${formatAmount(stake)}`;
  return (
    <div className="grid grid-cols-2 gap-3">
      <OutcomeCard
        tone="yes"
        label={labels[0]}
        probabilityBps={odds ? BigInt(odds.sideABps) : null}
        multiplierBps={odds?.sideAMultiplierBps ?? null}
        footnote={footnote(labels[0], dict.core.makerLabel, makerStake)}
        selected={highlighted === 1}
      />
      <OutcomeCard
        tone="no"
        label={labels[1]}
        probabilityBps={odds ? BigInt(odds.sideBBps) : null}
        multiplierBps={odds?.sideBMultiplierBps ?? null}
        footnote={footnote(labels[1], dict.core.takerLabel, takerStake)}
        selected={highlighted === 2}
      />
    </div>
  );
}

/** `Maker wins`, plus the side's own name when the terms or oracle give it one. */
export function describeBinaryWinner(
  finalOutcome: number,
  finalOutcomeLabel: string,
  labels: readonly [string, string],
  dict: ReturnType<typeof useI18n>["dict"],
): string {
  if (finalOutcome !== 1 && finalOutcome !== 2) return finalOutcomeLabel;
  const side = labels[finalOutcome - 1];
  return side === dict.core.makerLabel || side === dict.core.takerLabel
    ? finalOutcomeLabel
    : `${finalOutcomeLabel} · ${side}`;
}

/** Explains the automatic permit path for collateral that is not WETH9. */
export function PermitFundingNote() {
  const { dict } = useI18n();
  return (
    <div className="space-y-1 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3.5">
      <p className="text-sm font-medium">{dict.nativeRouter.permitDepositLabel}</p>
      <p className="text-xs leading-relaxed text-[var(--muted)]">
        {dict.nativeRouter.permitFallbackNote}
      </p>
    </div>
  );
}

/** Unmet acknowledgements that currently keep the slip's CTA disabled. */
export function PendingGateHints({ hints }: { hints: ReadonlyArray<string | null> }) {
  const visible = hints.filter((hint): hint is string => hint !== null);
  if (visible.length === 0) return null;
  return (
    <ul className="space-y-1.5 rounded-xl border border-[var(--warn-border)] bg-[var(--warn-soft)] p-3.5 text-xs leading-relaxed">
      {visible.map((hint) => (
        <li key={hint}>{hint}</li>
      ))}
    </ul>
  );
}

export function SettlementSummary({
  outcome,
  isVoid,
  payout,
  payoutLabel,
  rows,
}: {
  outcome: string;
  isVoid: boolean;
  /** `null` while no wallet is connected. */
  payout: string | null;
  payoutLabel: string;
  rows: ReadonlyArray<{ label: string; value: string }>;
}) {
  const { dict } = useI18n();
  return (
    <>
      <div
        className={`flex items-center gap-3 rounded-xl border p-4 ${
          isVoid
            ? "border-[var(--warn-border)] bg-[var(--warn-soft)]"
            : "border-[var(--yes-border)] bg-[var(--yes-soft)]"
        }`}
      >
        <span
          aria-hidden
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--surface-elevated)] ${
            isVoid ? "text-[var(--warn-fg)]" : "text-[var(--yes-fg)]"
          }`}
        >
          {isVoid ? <RefreshCw className="h-4 w-4" /> : <Check className="h-5 w-5" />}
        </span>
        <div className="min-w-0">
          <p className="text-xs text-[var(--muted)]">{dict.common.winner}</p>
          <p className="break-words text-base font-semibold tracking-tight">{outcome}</p>
        </div>
      </div>
      <div className="rounded-xl bg-[var(--surface)] p-4">
        <p className="text-xs text-[var(--muted)]">{payoutLabel}</p>
        <p className="mt-1 break-all font-mono-tabular text-2xl font-semibold tracking-tight">
          {payout ?? dict.common.none}
        </p>
        {rows.length > 0 ? (
          <dl className="mt-3 border-t border-[var(--border)] pt-1">
            {rows.map((row) => (
              <DataRow key={row.label} label={row.label}>
                {row.value}
              </DataRow>
            ))}
          </dl>
        ) : null}
      </div>
    </>
  );
}

/**
 * Display names for the maker (1) and taker (2) sides. Creator-written outcomes
 * count only once they are hash-verified, and never for a Chainlink market:
 * they could swap the two directions of the price condition.
 */
export function resolveBinarySideLabels(params: {
  classification: ResolverClassification;
  chainlinkConfig: ChainlinkConfig | null;
  feedDecimals: number | null;
  feedSymbol: string;
  terms: { status: TermsVerificationStatus; envelope: TermsEnvelopeV1 | null };
  dict: ReturnType<typeof useI18n>["dict"];
}): readonly [string, string] {
  const { classification, chainlinkConfig, feedDecimals, feedSymbol, terms, dict } = params;
  const isChainlink = classification === "chainlink-price";
  const verifiedOutcomes =
    !isChainlink && terms.status === "verified" && terms.envelope?.outcomes?.length === 2
      ? terms.envelope.outcomes
      : null;
  if (!isChainlink && !verifiedOutcomes) return [dict.core.makerLabel, dict.core.takerLabel];
  const [sideA, sideB] = buildPoolOutcomeLabels({
    numOutcomes: 2,
    resolverClass: classification,
    chainlinkConfig,
    feedDecimals,
    feedSymbol,
    termsOutcomes: verifiedOutcomes,
    dict,
  });
  return [sideA, sideB];
}

export function CoreBetDetail({ market }: { market: ParsedMarketQuery }) {
  const { dict } = useI18n();
  const {
    activeChainId,
    walletChainId,
    resolvedDeployment,
    overrides,
  } = useDeploymentOverride();
  const { companionUrl, ipfsGatewayUrl, evmPaymasterUrl } = useRuntimeEndpoints();
  const { chainNow, refreshChainTimestamp } = useChainTimestamp(market.chainId);
  const { address, isConnected } = useAccount();
  const { switchChainAsync, isPending: switchingChain } = useSwitchChain();
  const publicClient = usePublicClient({ chainId: market.chainId });
  const { data: walletClient } = useWalletClient();

  const marketDeployment = useMemo(
    () =>
      market.chainId === activeChainId
        ? resolvedDeployment
        : resolveDeployment(market.chainId, overrides),
    [market.chainId, activeChainId, resolvedDeployment, overrides],
  );

  const marketChain = getSupportedChain(market.chainId);
  const supportedChain = Boolean(marketChain);
  const marketChainName = marketChain?.name ?? `#${market.chainId}`;
  const effectiveConnectedChainId = walletChainId ?? activeChainId;
  const mismatch = isConnected
    ? walletChainId !== market.chainId
    : market.chainId !== activeChainId;
  const connectedChainUnsupported =
    isConnected &&
    (walletChainId === null || !getSupportedChain(walletChainId));
  const connectedChainName =
    walletChainId !== null
      ? (getSupportedChain(walletChainId)?.name ?? `#${walletChainId}`)
      : isConnected
        ? `#${walletChainId ?? "?"}`
        : (getSupportedChain(activeChainId)?.name ?? `#${activeChainId}`);
  const connected = address ? parseAddressField(address) : null;
  const contractVerification = verifyMarketContract(
    "core",
    market.contract,
    marketDeployment,
  );
  const unverifiedMarketContract = contractVerification === "unverified-contract";

  const { bet, isLoading: betLoading, isError: betError, refresh: refreshBet } = useCoreBet(
    market.chainId,
    supportedChain ? market.contract : null,
    market.id,
  );

  const {
    claimed,
    refresh: refreshClaimed,
  } = useCoreClaimed(
    market.chainId,
    supportedChain ? market.contract : null,
    market.id,
    connected,
  );

  const tokenInfo = useTokenInfo(
    bet?.token ?? null,
    connected ?? undefined,
    market.contract,
    market.chainId,
  );
  const supportedTokens = useContractSupportedEvmTokens(
    market.chainId,
    supportedChain ? market.contract : null,
    marketDeployment,
  );

  const [cachedPayload, setCachedPayload] = useState<string | null>(null);
  const [userPayload, setUserPayload] = useState("");
  const [customResolverAck, setCustomResolverAck] = useState(false);
  const [unverifiedContractAck, setUnverifiedContractAck] = useState(false);
  const [unverifiedFeedAck, setUnverifiedFeedAck] = useState(false);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [cancelRecipientState, dispatchCancelRecipient] = useReducer(
    reduceRecipientState,
    connected,
    createClaimRecipientState,
  );
  const [claimRecipientState, dispatchClaimRecipient] = useReducer(
    reduceRecipientState,
    connected,
    createClaimRecipientState,
  );
  const cancelRecipient = cancelRecipientState.recipient;
  const claimRecipient = claimRecipientState.recipient;

  const [mutualOutcome, setMutualOutcome] = useState(1);
  const [mutualDeadline, setMutualDeadline] = useState("");
  const [makerSig, setMakerSig] = useState("");
  const [takerSig, setTakerSig] = useState("");
  const [mutualSigning, setMutualSigning] = useState<"maker" | "taker" | null>(null);
  const [mutualErc6492, setMutualErc6492] = useState(false);
  const [termsRecoverySource, setTermsRecoverySource] = useState<
    "cache" | "companion" | "ipfs" | null
  >(null);
  const [termsPublishing, setTermsPublishing] = useState(false);
  const [termsPublishMessage, setTermsPublishMessage] = useState<string | null>(null);
  const [termsPublishError, setTermsPublishError] = useState<string | null>(null);
  const [useNativeEth, setUseNativeEth] = useState(false);
  const [relayBusy, setRelayBusy] = useState<string | null>(null);
  const [relayMessage, setRelayMessage] = useState<string | null>(null);
  const [mutualSignedTicket, setMutualSignedTicket] = useState<{
    role: "maker" | "taker";
    outcome: number;
    deadline: bigint;
  } | null>(null);
  const [unwrapNativeEth, setUnwrapNativeEth] = useState(false);
  const weth9Address =
    supportedTokens.weth ?? getCanonicalWeth9Address(market.chainId, marketDeployment);
  const nativeRouterAddress = marketDeployment.contracts?.nativeRouter ?? null;
  const nativeRouterVerified = useNativeRouterBinding({
    publicClient,
    routerAddress: nativeRouterAddress,
    weth9Address,
    targetKind: "core",
    targetAddress: market.contract,
  });
  const { syncStatus } = useCompanionLiveSync({
    companionUrl,
    marketKey: buildEvmLiveMarketKey({
      chainId: market.chainId,
      kind: "core",
      contract: market.contract,
      id: market.id,
    }),
    termsHash: bet?.termsHash,
    family: "evm",
    chainId: market.chainId,
    onUpdate: () => {
      refreshBet();
      refreshClaimed();
      tokenInfo.refresh();
      void refreshChainTimestamp();
    },
  });
  const mutualDeadlineInit = useRef(false);
  const acceptPendingBatchRef = useRef<{
    batchId: string;
    account: string;
    callData: `0x${string}`;
  } | null>(null);

  useEffect(() => {
    acceptPendingBatchRef.current = null;
    setCachedPayload(null);
    setUserPayload("");
    setCustomResolverAck(false);
    setUnverifiedContractAck(false);
    setUnverifiedFeedAck(false);
    setActionError(null);
    setActionSuccess(null);
    dispatchCancelRecipient({ type: "account-changed", connected });
    dispatchClaimRecipient({ type: "account-changed", connected });
    mutualDeadlineInit.current = false;
    setMutualDeadline("");
    setMakerSig("");
    setTakerSig("");
    setMutualErc6492(false);
    setTermsRecoverySource(null);
    setTermsPublishing(false);
    setTermsPublishMessage(null);
    setTermsPublishError(null);
    setUseNativeEth(false);
    setRelayBusy(null);
    setRelayMessage(null);
    setMutualSignedTicket(null);
    setCachedPayload(null);
    // Reset only when the identity of the market changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [market.chainId, market.kind, market.contract, market.id]);

  useEffect(() => {
    dispatchCancelRecipient({ type: "account-changed", connected });
    dispatchClaimRecipient({ type: "account-changed", connected });
  }, [connected]);

  useEffect(() => {
    if (chainNow === null || mutualDeadlineInit.current) return;
    mutualDeadlineInit.current = true;
    const defaultDeadline = timestampToDateTimeLocal(chainNow + 3600n);
    setMutualDeadline(defaultDeadline);
  }, [chainNow, market.chainId, market.kind, market.contract, market.id]);

  useEffect(() => {
    if (!bet || bet.maker === zeroAddress) return;
    trackLocalEvmMarket({
      chainId: market.chainId,
      kind: "core",
      contract: market.contract,
      id: market.id,
    });
  }, [bet, market.chainId, market.contract, market.id]);

  useEffect(() => {
    if (!bet) return;
    if (bet.termsHash === zeroHash) {
      setCachedPayload(null);
      return;
    }
    try {
      const cached = getCachedTermsPayload(bet.termsHash, marketStorageKey(market));
      setCachedPayload(cached);
    } catch {
      // Cache lookups are best-effort; the deep link or remote tiers remain available.
    }
  }, [bet, market.chainId, market.kind, market.contract, market.id]);

  const rawUrlPayload = market.payload ?? null;
  const typedPayload = userPayload.trim() !== "" ? userPayload.trim() : null;
  const effectivePayload = typedPayload ?? rawUrlPayload ?? cachedPayload;
  const termsVerification = useMemo(
    () =>
      bet
        ? verifyTermsPayload(effectivePayload, bet.termsHash)
        : { status: "missing-payload" as const, envelope: null },
    [bet, effectivePayload],
  );

  useEffect(() => {
    if (!bet || bet.termsHash === zeroHash) return;
    if (termsVerification.status !== "verified" || !effectivePayload) return;
    try {
      cacheVerifiedTermsPayload(effectivePayload, bet.termsHash, marketStorageKey(market));
    } catch {
      // Browser cache persistence is best-effort.
    }
  }, [bet, termsVerification.status, effectivePayload, market]);

  useEffect(() => {
    if (!bet || bet.termsHash === zeroHash) return;
    if (typedPayload || rawUrlPayload) return;
    let cancelled = false;
    void resolveTermsForMarket({
      onchainTermsHash: bet.termsHash,
      urlPayload: rawUrlPayload,
      manualPayload: typedPayload,
      legacyMarketKey: marketStorageKey(market),
      cidHint: market.cid ?? null,
      companionUrl,
      ipfsGatewayUrl,
    })
      .then((resolved) => {
        if (cancelled) return;
        if (
          resolved.status === "verified" &&
          resolved.payload &&
          (resolved.source === "cache" ||
            resolved.source === "companion" ||
            resolved.source === "ipfs")
        ) {
          setCachedPayload(resolved.payload);
          setTermsRecoverySource(resolved.source);
        }
      })
      .catch(() => {
        // Remote recovery is best-effort and always verified before display.
      });
    return () => {
      cancelled = true;
    };
  }, [
    bet,
    typedPayload,
    rawUrlPayload,
    market.chainId,
    market.kind,
    market.contract,
    market.id,
    market.cid,
    companionUrl,
    ipfsGatewayUrl,
  ]);
  const showPayloadInput = shouldShowManualPayloadInput({
    rawUrlPayload,
    status: termsVerification.status,
    userPayload,
  });

  const termsStatusDescription =
    termsVerification.status === "verified"
      ? dict.terms.verificationDescriptions.verified
      : termsVerification.status === "mismatch"
        ? dict.terms.verificationDescriptions.mismatch
        : termsVerification.status === "uncommitted"
          ? dict.terms.verificationDescriptions.uncommitted
          : dict.terms.verificationDescriptions.missingPayload;

  const classification: ResolverClassification = bet
    ? classifyResolver(bet.resolver, marketDeployment)
    : "custom-unknown";

  const multisigConfig: MultisigConfig | null = useMemo(() => {
    if (!bet || classification !== "social-multisig") return null;
    try {
      return decodeMultisigConfig(bet.resolverData);
    } catch {
      return null;
    }
  }, [bet, classification]);

  const chainlinkConfig = useMemo(() => {
    if (!bet || classification !== "chainlink-price") return null;
    try {
      return decodeChainlinkConfig(bet.resolverData);
    } catch {
      return null;
    }
  }, [bet, classification]);

  const optimisticConfig = useMemo(() => {
    if (!bet || classification !== "optimistic-bond") return null;
    try {
      return decodeOptimisticConfig(bet.resolverData);
    } catch {
      return null;
    }
  }, [bet, classification]);

  const feed = useChainlinkFeed(chainlinkConfig?.priceFeed ?? null, market.chainId);
  const feedClassification = useMemo(
    () =>
      chainlinkConfig
        ? classifyPriceFeed(market.chainId, chainlinkConfig.priceFeed, marketDeployment)
        : null,
    [chainlinkConfig, market.chainId, marketDeployment],
  );
  const feedMatchesConfig = Boolean(
    chainlinkConfig &&
      feed.feedAddress?.toLowerCase() === chainlinkConfig.priceFeed.toLowerCase(),
  );
  const feedReady = Boolean(
    chainlinkConfig &&
      feedMatchesConfig &&
      !feed.isLoading &&
      !feed.isError &&
      feed.decimals !== null,
  );
  const feedDecimals = feedReady ? feed.decimals : null;
  const feedUnverified = Boolean(
    chainlinkConfig && feedClassification && !feedClassification.verified,
  );
  const feedSymbol = chainlinkConfig
    ? formatChainlinkFeedSymbol({
        classification:
          feedClassification ?? { verified: false, pair: null, source: "unverified" },
        feedAddress: chainlinkConfig.priceFeed,
        feedSymbol: feedReady ? feed.symbol : "",
        feedDescription: feedReady ? feed.description : "",
      })
    : "";
  const unverifiedFeedConfirmed = !feedUnverified || unverifiedFeedAck;
  const unverifiedContractConfirmed = canWriteAgainstMarketContract(
    contractVerification,
    unverifiedContractAck,
  );
  const chainlinkMetadataReady =
    classification !== "chainlink-price" || (chainlinkConfig !== null && feedReady);

  const chainlinkDerivedLabels = useMemo(() => {
    if (!chainlinkConfig || feedDecimals === null) return null;
    try {
      return deriveChainlinkOutcomeLabels(
        chainlinkConfig,
        feedDecimals,
        feedSymbol,
        dict,
      );
    } catch {
      return null;
    }
  }, [chainlinkConfig, feedDecimals, feedSymbol, dict]);

  const writeBlocked =
    mismatch ||
    !supportedChain ||
    chainNow === null ||
    !unverifiedContractConfirmed;

  const refreshAfterTx = async () => {
    refreshBet();
    refreshClaimed();
    tokenInfo.refresh();
    await refreshChainTimestamp();
  };

  const handleSwitchNetwork = async () => {
    if (!marketChain) return;
    setActionError(null);
    try {
      await switchChainAsync({ chainId: marketChain.id });
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    }
  };

  const marketLabel = `${dict.core.betIdLabel} #${market.id.toString()}`;
  const plainHero = (
    <MarketDetailTopBar
      title={dict.core.detailTitle}
      marketLabel={marketLabel}
      syncStatus={syncStatus}
    />
  );
  const networkAlert = (
    <MarketNetworkAlert
      unsupported={connectedChainUnsupported}
      expected={{ name: marketChainName, chainId: market.chainId }}
      connected={{ name: connectedChainName, chainId: effectiveConnectedChainId }}
      switching={switchingChain}
      canSwitch={Boolean(marketChain)}
      onSwitch={() => void handleSwitchNetwork()}
    />
  );

  if (!supportedChain) {
    return (
      <div className="space-y-6">
        {plainHero}
        <InlineAlert tone="strong">{dict.wallet.unsupportedChain}</InlineAlert>
      </div>
    );
  }

  if (betLoading && !bet) {
    return (
      <div className="flex items-center gap-2 text-sm text-[var(--muted)]">
        <Spinner />
        {dict.common.loading}
      </div>
    );
  }

  if (betError || !bet || bet.maker === zeroAddress) {
    return (
      <div className="space-y-6">
        {plainHero}
        <InlineAlert tone="plain">{dict.common.notFound}</InlineAlert>
        {mismatch ? networkAlert : null}
        <ActionFeedback error={actionError} success={null} />
      </div>
    );
  }

  const statusKey = STATUS_KEYS[bet.status] ?? "NONE";
  const statusLabel = dict.core.status[statusKey] ?? dict.common.unknown;
  const finalOutcomeLabel =
    bet.finalOutcome === 0
      ? dict.core.outcomeLabels.VOID
      : bet.finalOutcome === 1
        ? dict.core.outcomeLabels.MAKER_WINS
        : bet.finalOutcome === 2
          ? dict.core.outcomeLabels.TAKER_WINS
          : dict.common.none;

  const tokenMatchesBet = tokenInfo.token?.toLowerCase() === bet.token.toLowerCase();
  const tokenReady = tokenMatchesBet && !tokenInfo.isLoading;
  const decimals = tokenReady ? tokenInfo.decimals : null;
  const tokenSymbol = tokenReady ? (tokenInfo.symbol ?? "") : "";
  const formatStake = (amount: bigint): string =>
    decimals !== null
      ? `${formatTokenAmount(amount, decimals)} ${tokenSymbol}`.trim()
      : amount.toString();

  const isMaker = sameAddress(connected, bet.maker);
  const isTaker = sameAddress(connected, bet.taker);
  const isOpen = bet.status === 1;
  const isLocked = bet.status === 2;
  const isResolved = bet.status === 4;

  const acceptDeadlinePassed = chainNow !== null && chainNow > bet.acceptDeadline;
  const designatedMismatch =
    bet.taker !== zeroAddress && connected !== null && !sameAddress(connected, bet.taker);
  const customResolverConfirmed =
    classification !== "custom-unknown" || customResolverAck;

  const cancelRecipientAddress = parseAddressField(cancelRecipient);
  const cancelRecipientError =
    cancelRecipient.trim() !== "" && !cancelRecipientAddress ? dict.common.invalidInput : null;

  const claimRecipientAddress = parseAddressField(claimRecipient);
  const claimRecipientError =
    claimRecipient.trim() !== "" && !claimRecipientAddress ? dict.common.invalidInput : null;

  let claimPayout: bigint | null = null;
  if (connected) {
    if (bet.finalOutcome === 0) {
      if (sameAddress(connected, bet.maker)) claimPayout = bet.makerStake;
      else if (sameAddress(connected, bet.taker)) claimPayout = bet.takerStake;
      else claimPayout = 0n;
    } else if (bet.finalOutcome === 1) {
      claimPayout = sameAddress(connected, bet.maker) ? bet.makerStake + bet.takerStake : 0n;
    } else if (bet.finalOutcome === 2) {
      claimPayout = sameAddress(connected, bet.taker) ? bet.makerStake + bet.takerStake : 0n;
    }
  }

  const betTokenIsWeth9 = Boolean(
    weth9Address && bet.token.toLowerCase() === weth9Address.toLowerCase(),
  );
  const useNativeWrap = useNativeEth && betTokenIsWeth9;
  const canUnwrapClaim = canUnwrapWethClaim({
    chainId: market.chainId,
    tokenAddress: bet.token,
    connectedAddress: connected,
    recipientAddress: claimRecipientAddress,
    weth9Address,
    resolvedDeployment: marketDeployment,
  });
  const unwrapClaimAmount =
    tokenInfo.balance !== null && tokenInfo.balance > 0n
      ? tokenInfo.balance
      : claimed && claimPayout !== null && claimPayout > 0n
        ? claimPayout
        : 0n;
  const showUnwrapClaim =
    canUnwrapClaim &&
    unwrapClaimAmount > 0n &&
    (claimed || (tokenInfo.balance !== null && tokenInfo.balance > 0n));

  const handlePublishTerms = async () => {
    if (!companionUrl || !bet || !effectivePayload) return;
    setTermsPublishing(true);
    setTermsPublishMessage(null);
    setTermsPublishError(null);
    try {
      const ok = await publishTermsToCompanion({
        companionUrl,
        payload: effectivePayload,
        termsHash: bet.termsHash,
      });
      if (!ok) throw new Error("publish-rejected");
      setTermsPublishMessage(dict.terms.verificationStates.verified);
    } catch (error) {
      setTermsPublishError(decodeOpenBetError(error, "core", dict));
    } finally {
      setTermsPublishing(false);
    }
  };

  const handleCancel = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || !cancelRecipientAddress) return;
    if (writeBlocked) return;
    setPendingAction("cancel");
    try {
      let routed = false;
      if (unwrapNativeEth && betTokenIsWeth9 && nativeRouterAddress) {
        const routerBound = await checkNativeRouterBinding({
          publicClient,
          routerAddress: nativeRouterAddress,
          weth9Address,
          targetKind: "core",
          targetAddress: market.contract,
        });
        if (routerBound) {
          const call = buildNativeRouterEthUnwrapCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "cancelBetWithEth",
            betId: market.id,
            recipient: cancelRecipientAddress,
          });
          await sendPlannedCall({
            walletClient,
            publicClient,
            account: connected,
            call,
          });
          routed = true;
        }
      }
      if (!routed) {
        const hash = await simulateAndWriteContract(publicClient, walletClient, {
          account: connected,
          address: market.contract,
          abi: OpenBetCoreABI,
          functionName: "cancelBet",
          args: [market.id, cancelRecipientAddress],
        });
        await waitForSuccessfulReceipt(publicClient, hash);
      }
      await refreshAfterTx();
      setActionSuccess(dict.core.cancel.success);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleAccept = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient) return;
    if (writeBlocked) return;
    if (customResolverConfirmed === false) return;
    if (!unverifiedFeedConfirmed || !chainlinkMetadataReady) return;
    if (!tokenReady || tokenInfo.isLoading) return;
    setPendingAction("accept");
    const acceptData = encodeFunctionData({
      abi: OpenBetCoreABI,
      functionName: "acceptBet",
      args: [market.id],
    });
    const existingPending = acceptPendingBatchRef.current;
    let activeBatchId =
      existingPending &&
      existingPending.account === connected.toLowerCase() &&
      existingPending.callData === acceptData
        ? existingPending.batchId
        : null;
    try {
      const request = walletClient
        ? (walletClient as unknown as { request?: Eip1193RequestFn }).request
        : undefined;
      if (activeBatchId) {
        await waitForEvmBatchConfirmation({
          request,
          batchId: activeBatchId,
          publicClient,
          requireReceipts: true,
        });
      } else {
        const routerBound = nativeRouterAddress
          ? await checkNativeRouterBinding({
              publicClient,
              routerAddress: nativeRouterAddress,
              weth9Address,
              targetKind: "core",
              targetAddress: market.contract,
            })
          : false;
        let routed = false;
        if (useNativeWrap && nativeRouterAddress && routerBound) {
          const call = buildNativeRouterEthDepositCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "acceptBetWithEth",
            betId: market.id,
            value: bet.takerStake,
          });
          await sendPlannedCall({
            walletClient,
            publicClient,
            account: connected,
            call,
          });
          routed = true;
        } else if (
          !useNativeWrap &&
          nativeRouterAddress &&
          routerBound &&
          tokenInfo.allowance !== null &&
          tokenInfo.allowance < bet.takerStake
        ) {
          const permit = await signEip2612Permit({
            publicClient,
            walletClient,
            chainId: market.chainId,
            tokenAddress: bet.token,
            owner: connected,
            spender: nativeRouterAddress,
            value: bet.takerStake,
            deadline: getPermitDeadline(chainNow),
          });
          if (permit) {
            const call = buildNativeRouterPermitDepositCall({
              routerAddress: nativeRouterAddress,
              entrypoint: "acceptBetWithPermit",
              betId: market.id,
              permit,
            });
            await sendPlannedCall({
              walletClient,
              publicClient,
              account: connected,
              call,
            });
            routed = true;
          }
        }
        if (!routed) {
          const fundingPlan = planEvmFundingCalls({
            requiredStake: bet.takerStake,
            currentAllowance: tokenInfo.allowance ?? 0n,
            spender: market.contract,
            useNativeEth: useNativeWrap,
            currentWethBalance: tokenInfo.balance ?? 0n,
            tokenAddress: bet.token,
            weth9Address: weth9Address ?? undefined,
            chainId: market.chainId,
            resolvedDeployment: marketDeployment,
          });
          const fundingCalls: PlannedEvmCall[] = fundingPlan.map((call) => ({
            to: call.to,
            data: call.data,
            ...(call.value !== undefined ? { value: call.value } : {}),
          }));
          const result = await executeEvmBatchOrSequential({
            chainId: market.chainId,
            calls: [...fundingCalls, { to: market.contract, data: acceptData }],
            request,
            address: connected,
            paymasterUrl: evmPaymasterUrl,
            sendSequentialCall: async (call) => {
              if (
                call.to.toLowerCase() === market.contract.toLowerCase() &&
                call.data === acceptData
              ) {
                const hash = await simulateAndWriteContract(publicClient, walletClient, {
                  account: connected,
                  address: market.contract,
                  abi: OpenBetCoreABI,
                  functionName: "acceptBet",
                  args: [market.id],
                });
                await waitForSuccessfulReceipt(publicClient, hash);
                return hash;
              }
              const hash = await walletClient.sendTransaction({
                account: connected,
                to: call.to,
                data: call.data,
                ...(call.value !== undefined ? { value: BigInt(call.value) } : {}),
              });
              await waitForSuccessfulReceipt(publicClient, hash);
              return hash;
            },
          });
          if (result.mode === "eip5792") {
            activeBatchId = result.batchId;
            await waitForEvmBatchConfirmation({
              request,
              batchId: result.batchId,
              publicClient,
              requireReceipts: true,
            });
          }
        }
      }
      acceptPendingBatchRef.current = null;
      await refreshAfterTx();
      recordMarketAction("accept");
      setActionSuccess(dict.core.accept.success);
    } catch (error) {
      if (error instanceof EvmBatchPendingTimeoutError && activeBatchId) {
        acceptPendingBatchRef.current = {
          batchId: activeBatchId,
          account: connected.toLowerCase(),
          callData: acceptData,
        };
      } else {
        acceptPendingBatchRef.current = null;
      }
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const mutualDeadlineTs = parseDateTimeLocalToTimestamp(mutualDeadline);
  const mutualDeadlineExpired =
    chainNow !== null && mutualDeadlineTs !== null && chainNow > mutualDeadlineTs;
  const makerSigValid = parseSignatureHex(makerSig) !== null;
  const takerSigValid = parseSignatureHex(takerSig) !== null;
  const canSubmitMutual =
    connected !== null &&
    walletClient !== undefined &&
    publicClient !== undefined &&
    !writeBlocked &&
    !pendingAction &&
    mutualDeadlineTs !== null &&
    !mutualDeadlineExpired &&
    makerSigValid &&
    takerSigValid &&
    chainNow !== null;

  const handleSignMutual = async (role: "maker" | "taker") => {
    setActionError(null);
    setMutualErc6492(false);
    if (!connected || !walletClient || !publicClient) {
      setActionError(dict.wallet.connect);
      return;
    }
    if (mutualDeadlineTs === null) {
      setActionError(dict.common.invalidInput);
      return;
    }
    if (role === "maker" && !isMaker) {
      setActionError(dict.errors.UnauthorizedCaller);
      return;
    }
    if (role === "taker" && !isTaker) {
      setActionError(dict.errors.UnauthorizedCaller);
      return;
    }
    setMutualSigning(role);
    try {
      const typed = buildMutualResolveTypedData({
        chainId: market.chainId,
        coreAddress: market.contract,
        betId: market.id,
        outcome: mutualOutcome,
        deadline: mutualDeadlineTs,
      });
      const signature = await walletClient.signTypedData({
        account: connected,
        domain: typed.domain,
        types: typed.types,
        primaryType: typed.primaryType,
        message: typed.message,
      });
      const deployed = await isContractDeployed(publicClient, connected);
      const inspected = inspectAndUnwrapSignature(signature, deployed);
      if (inspected.status === "undeployed-erc6492") {
        setMutualErc6492(true);
        return;
      }
      if (role === "maker") setMakerSig(inspected.unwrappedSignature);
      else setTakerSig(inspected.unwrappedSignature);
      setMutualSignedTicket({
        role,
        outcome: mutualOutcome,
        deadline: mutualDeadlineTs,
      });
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setMutualSigning(null);
    }
  };

  const handleMutualSubmit = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!canSubmitMutual || !connected || !walletClient || !publicClient) return;
    const makerSignature = parseSignatureHex(makerSig);
    const takerSignature = parseSignatureHex(takerSig);
    if (!makerSignature || !takerSignature || mutualDeadlineTs === null) return;
    setPendingAction("mutual");
    try {
      const hash = await simulateAndWriteContract(publicClient, walletClient, {
        account: connected,
        address: market.contract,
        abi: OpenBetCoreABI,
        functionName: "mutualResolve",
        args: [market.id, mutualOutcome, mutualDeadlineTs, makerSignature, takerSignature],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshAfterTx();
      recordMarketAction("resolve");
      setActionSuccess(dict.core.mutualResolve.success);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handlePublishMutualRelay = async () => {
    setActionError(null);
    setRelayMessage(null);
    if (!companionUrl) return;
    if (!connected) {
      setActionError(dict.wallet.connect);
      return;
    }
    const role: "maker" | "taker" | null = isMaker ? "maker" : isTaker ? "taker" : null;
    if (!role) {
      setActionError(dict.errors.UnauthorizedCaller);
      return;
    }
    const signature = parseSignatureHex(role === "maker" ? makerSig : takerSig);
    if (!signature) {
      setActionError(dict.common.invalidInput);
      return;
    }
    const outcome =
      mutualSignedTicket && mutualSignedTicket.role === role
        ? mutualSignedTicket.outcome
        : mutualOutcome;
    const deadline =
      mutualSignedTicket && mutualSignedTicket.role === role
        ? mutualSignedTicket.deadline
        : mutualDeadlineTs;
    if (deadline === null) {
      setActionError(dict.common.invalidInput);
      return;
    }
    setRelayBusy("publish");
    try {
      const rawTicket = JSON.stringify({
        chainId: market.chainId,
        core: market.contract,
        betId: market.id.toString(),
        outcome,
        deadline: deadline.toString(),
        signer: connected,
        signature,
      });
      const ok = await publishTicketToRelay({
        companionUrl,
        ticketKind: "evm-mutual-resolve",
        marketKey: buildEvmTicketMarketKey(market.chainId, market.contract, market.id),
        rawTicket,
      });
      if (!ok) throw new Error("relay-rejected");
      setRelayMessage(formatTemplate(dict.v11.relaySyncedCount, { count: 1 }));
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setRelayBusy(null);
    }
  };

  const handleFetchMutualRelay = async () => {
    setActionError(null);
    setRelayMessage(null);
    if (!companionUrl) return;
    if (!publicClient) {
      setActionError(dict.wallet.connect);
      return;
    }
    setRelayBusy("fetch");
    try {
      const verifiedByRaw = new Map<
        string,
        { ticket: MutualResolveRelayTicket; signature: Hex }
      >();
      const raws = await fetchTicketsFromRelay({
        companionUrl,
        ticketKind: "evm-mutual-resolve",
        marketKey: buildEvmTicketMarketKey(market.chainId, market.contract, market.id),
        verifyTicket: async (rawTicket) => {
          try {
            const ticket = parseMutualResolveRelayTicket(rawTicket);
            if (!ticket) return false;
            if (ticket.chainId !== market.chainId) return false;
            if (ticket.core.toLowerCase() !== market.contract.toLowerCase()) return false;
            if (ticket.betId !== market.id.toString()) return false;
            if (
              !sameAddress(ticket.signer, bet.maker) &&
              !sameAddress(ticket.signer, bet.taker)
            ) {
              return false;
            }
            const verification = await verifyOnChainCompatibleTypedSignature({
              publicClient,
              signer: ticket.signer,
              digest: hashMutualResolveTypedData({
                chainId: ticket.chainId,
                coreAddress: ticket.core,
                betId: BigInt(ticket.betId),
                outcome: ticket.outcome,
                deadline: BigInt(ticket.deadline),
              }),
              signature: ticket.signature,
            });
            if (verification.undeployedErc6492) {
              setMutualErc6492(true);
              return false;
            }
            if (!verification.valid) return false;
            verifiedByRaw.set(rawTicket, {
              ticket,
              signature: verification.unwrappedSignature,
            });
            return true;
          } catch {
            return false;
          }
        },
      });
      const entries = raws
        .map((rawTicket) => verifiedByRaw.get(rawTicket))
        .filter((entry): entry is { ticket: MutualResolveRelayTicket; signature: Hex } =>
          Boolean(entry),
        );
      if (entries.length === 0) {
        setRelayMessage(formatTemplate(dict.v11.relaySyncedCount, { count: 0 }));
        return;
      }
      const matching =
        entries.find(
          (entry) =>
            entry.ticket.outcome === mutualOutcome &&
            mutualDeadlineTs !== null &&
            BigInt(entry.ticket.deadline) === mutualDeadlineTs,
        ) ?? entries[entries.length - 1];
      setMutualOutcome(matching.ticket.outcome);
      setMutualDeadline(timestampToDateTimeLocal(BigInt(matching.ticket.deadline)));
      for (const entry of entries) {
        if (
          entry.ticket.outcome !== matching.ticket.outcome ||
          entry.ticket.deadline !== matching.ticket.deadline
        ) {
          continue;
        }
        if (sameAddress(entry.ticket.signer, bet.maker)) {
          setMakerSig(entry.signature);
        } else if (sameAddress(entry.ticket.signer, bet.taker)) {
          setTakerSig(entry.signature);
        }
      }
      setRelayMessage(formatTemplate(dict.v11.relaySyncedCount, { count: entries.length }));
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setRelayBusy(null);
    }
  };

  const handleTimeoutVoid = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || writeBlocked) return;
    setPendingAction("timeout");
    try {
      const hash = await simulateAndWriteContract(publicClient, walletClient, {
        account: connected,
        address: market.contract,
        abi: OpenBetCoreABI,
        functionName: "triggerTimeoutVoid",
        args: [market.id],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshAfterTx();
      setActionSuccess(dict.core.timeoutVoid.success);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleClaim = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || !claimRecipientAddress) return;
    if (writeBlocked) return;
    setPendingAction("claim");
    try {
      let routed = false;
      if (unwrapNativeEth && betTokenIsWeth9 && nativeRouterAddress) {
        const routerBound = await checkNativeRouterBinding({
          publicClient,
          routerAddress: nativeRouterAddress,
          weth9Address,
          targetKind: "core",
          targetAddress: market.contract,
        });
        if (routerBound) {
          const call = buildNativeRouterEthUnwrapCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "claimBetWithEth",
            betId: market.id,
            recipient: claimRecipientAddress,
          });
          await sendPlannedCall({
            walletClient,
            publicClient,
            account: connected,
            call,
          });
          routed = true;
        }
      }
      if (!routed) {
        const hash = await simulateAndWriteContract(publicClient, walletClient, {
          account: connected,
          address: market.contract,
          abi: OpenBetCoreABI,
          functionName: "claim",
          args: [market.id, claimRecipientAddress],
        });
        await waitForSuccessfulReceipt(publicClient, hash);
      }
      await refreshAfterTx();
      recordMarketAction("claim");
      setActionSuccess(dict.core.claim.success);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleUnwrapWethClaim = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || !weth9Address) return;
    if (!showUnwrapClaim || writeBlocked || pendingAction !== null) return;
    setPendingAction("unwrap");
    try {
      const hash = await simulateAndWriteContract(publicClient, walletClient, {
        account: connected,
        address: weth9Address,
        abi: WETH9_WITHDRAW_ABI,
        functionName: "withdraw",
        args: [unwrapClaimAmount],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshAfterTx();
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const acceptDisabled =
    !connected ||
    !walletClient ||
    !publicClient ||
    writeBlocked ||
    pendingAction !== null ||
    acceptDeadlinePassed ||
    isMaker ||
    designatedMismatch ||
    !customResolverConfirmed ||
    !unverifiedFeedConfirmed ||
    !chainlinkMetadataReady ||
    tokenInfo.isLoading ||
    !tokenReady ||
    (!useNativeWrap && (tokenInfo.balance === null || tokenInfo.balance < bet.takerStake)) ||
    tokenInfo.isError;

  const cancelDisabled =
    !connected ||
    !walletClient ||
    !publicClient ||
    writeBlocked ||
    pendingAction !== null ||
    !cancelRecipientAddress;

  const claimDisabled =
    !connected ||
    !walletClient ||
    !publicClient ||
    writeBlocked ||
    pendingAction !== null ||
    claimed ||
    claimPayout === null ||
    claimPayout <= 0n ||
    !claimRecipientAddress;

  const activeOutcomeLabels = [
    dict.core.outcomeLabels.VOID,
    dict.core.outcomeLabels.MAKER_WINS,
    dict.core.outcomeLabels.TAKER_WINS,
  ];

  let canonicalQuery = "";
  try {
    canonicalQuery = buildMarketQuery({
      chainId: market.chainId,
      kind: market.kind,
      contract: market.contract,
      id: market.id,
      ...(effectivePayload ? { payload: effectivePayload } : {}),
      ...(market.cid ? { cid: market.cid } : {}),
    });
  } catch {
    try {
      canonicalQuery = buildMarketQuery({
        chainId: market.chainId,
        kind: market.kind,
        contract: market.contract,
        id: market.id,
      });
    } catch {
      canonicalQuery = "";
    }
  }

  const touchWindowActive = Boolean(
    chainlinkConfig &&
      (chainlinkConfig.mode === PRICE_MODE.TOUCH_GTE ||
        chainlinkConfig.mode === PRICE_MODE.TOUCH_LTE) &&
      chainNow !== null &&
      chainNow >= bet.expiry &&
      chainNow < bet.expiry + chainlinkConfig.touchChallengeWindow,
  );

  const stage: MarketLifecycleStage = isOpen
    ? "open"
    : isLocked
      ? "locked"
      : isResolved
        ? "resolved"
        : "cancelled";
  const statusTone: StatusPillTone = isOpen
    ? "yes"
    : isLocked
      ? "warn"
      : isResolved
        ? "neutral"
        : "no";
  const totalPot = bet.makerStake + bet.takerStake;
  const sideLabels = resolveBinarySideLabels({
    classification,
    chainlinkConfig,
    feedDecimals,
    feedSymbol,
    terms: termsVerification,
    dict,
  });

  const outcomePreview = (highlighted: 1 | 2 | null) => (
    <BinaryOutcomePreview
      labels={sideLabels}
      makerStake={bet.makerStake}
      takerStake={bet.takerStake}
      formatAmount={formatStake}
      highlighted={highlighted}
    />
  );

  const feedback = <ActionFeedback error={actionError} success={actionSuccess} />;

  const cancelSlip = (
    <SlipCard title={dict.core.cancel.title} description={dict.core.cancel.description}>
      {feedback}
      {outcomePreview(1)}
      <Field
        label={dict.core.cancel.recipientLabel}
        hint={dict.core.cancel.recipientHint}
        error={cancelRecipientError}
      >
        <input
          type="text"
          value={cancelRecipient}
          onChange={(event) =>
            dispatchCancelRecipient({ type: "user-input", value: event.target.value })
          }
          spellCheck={false}
          autoComplete="off"
          className={`${INPUT_CLASS} font-mono-tabular`}
        />
      </Field>
      {betTokenIsWeth9 && nativeRouterAddress ? (
        <ToggleCard
          label={dict.nativeRouter.ethUnwrapLabel}
          checked={unwrapNativeEth}
          onChange={setUnwrapNativeEth}
        />
      ) : null}
      <button
        type="button"
        onClick={() => void handleCancel()}
        disabled={cancelDisabled}
        className={SLIP_BUTTON_CLASS}
      >
        {pendingAction === "cancel" ? <Spinner /> : null}
        {dict.core.cancel.action}
      </button>
    </SlipCard>
  );

  const acceptTxSteps = buildFundingTxSteps({
    family: "evm",
    confirmActionLabel: dict.core.accept.action,
    tokenSymbol,
    requiredAmount: bet.takerStake,
    currentAllowance: tokenInfo.allowance,
    currentWrappedBalance: tokenInfo.balance,
    useNativeWrap,
    nativeRouterVerified,
    dict,
  });

  const acceptDisabledReason: {
    reason: string;
    showSwitch?: boolean;
  } | null = !acceptDisabled || pendingAction !== null
    ? null
    : !connected
      ? { reason: dict.txSteps.reasons.connectWallet }
      : mismatch
        ? {
            reason: formatTemplate(dict.txSteps.reasons.wrongNetwork, {
              network: marketChainName,
            }),
            showSwitch: true,
          }
        : !unverifiedContractConfirmed || !customResolverConfirmed || !unverifiedFeedConfirmed
          ? { reason: dict.txSteps.reasons.securityAckRequired }
          : acceptDeadlinePassed
            ? { reason: dict.txSteps.reasons.deadlinePassed }
            : isMaker
              ? { reason: dict.txSteps.reasons.makerCannotTake }
              : designatedMismatch
                ? { reason: dict.txSteps.reasons.designatedTakerOnly }
                : !useNativeWrap &&
                    tokenInfo.balance !== null &&
                    tokenInfo.balance < bet.takerStake
                  ? {
                      reason: formatShortfallReason({
                        balance: tokenInfo.balance,
                        needed: bet.takerStake,
                        decimals,
                        symbol: tokenSymbol,
                        dict,
                      }),
                    }
                  : { reason: dict.txSteps.reasons.loadingMetadata };

  const claimDisabledReason: {
    reason: string;
    showSwitch?: boolean;
  } | null = !claimDisabled || pendingAction !== null
    ? null
    : !connected
      ? { reason: dict.txSteps.reasons.connectWallet }
      : mismatch
        ? {
            reason: formatTemplate(dict.txSteps.reasons.wrongNetwork, {
              network: marketChainName,
            }),
            showSwitch: true,
          }
        : !unverifiedContractConfirmed
          ? { reason: dict.txSteps.reasons.securityAckRequired }
          : claimed
            ? { reason: dict.txSteps.reasons.alreadyClaimed }
            : claimPayout === null || claimPayout <= 0n
              ? { reason: dict.txSteps.reasons.nothingToClaim }
              : !claimRecipientAddress
                ? { reason: dict.txSteps.reasons.invalidRecipient }
                : { reason: dict.txSteps.reasons.loadingMetadata };

  const acceptSlip = (
    <SlipCard title={dict.uiV2.betSlipTitle} description={dict.core.accept.description}>
      {feedback}
      {outcomePreview(2)}
      <dl className="rounded-xl bg-[var(--surface)] px-4 py-1">
        <DataRow label={dict.core.takerStakeLabel}>{formatStake(bet.takerStake)}</DataRow>
        <DataRow label={dict.pool.projectedPayoutLabel}>
          <span className="text-base font-semibold text-[var(--yes-fg)]">
            {formatStake(totalPot)}
          </span>
        </DataRow>
      </dl>
      {betTokenIsWeth9 ? (
        <ToggleCard
          label={dict.v11.useNativeEthLabel}
          checked={useNativeEth}
          onChange={setUseNativeEth}
          badge={
            nativeRouterVerified ? (
              <StatusPill tone="yes">{dict.nativeRouter.oneTxBadge}</StatusPill>
            ) : null
          }
        />
      ) : nativeRouterVerified &&
        tokenInfo.allowance !== null &&
        tokenInfo.allowance < bet.takerStake ? (
        <PermitFundingNote />
      ) : null}
      {designatedMismatch ? (
        <InlineAlert tone="warn">{dict.core.accept.designatedOnlyHint}</InlineAlert>
      ) : null}
      {acceptDeadlinePassed ? (
        <InlineAlert tone="warn">{dict.errors.AcceptDeadlinePassed}</InlineAlert>
      ) : null}
      {!useNativeWrap &&
      connected &&
      tokenInfo.balance !== null &&
      tokenInfo.balance < bet.takerStake &&
      decimals !== null ? (
        <InlineAlert tone="warn">
          {formatTemplate(dict.errors.ERC20InsufficientBalance, {
            sender: connected,
            balance: formatTokenAmount(tokenInfo.balance, decimals),
            needed: formatTokenAmount(bet.takerStake, decimals),
          })}
        </InlineAlert>
      ) : null}
      <PendingGateHints
        hints={[
          customResolverConfirmed ? null : dict.resolvers.custom.confirmCheckbox,
          unverifiedFeedConfirmed ? null : dict.resolvers.chainlinkPrice.unverifiedFeedCheckbox,
          unverifiedContractConfirmed ? null : dict.wallet.unverifiedContractCheckbox,
        ]}
      />
      {!connected ? (
        <p className="text-sm text-[var(--muted)]">{dict.wallet.connect}</p>
      ) : null}
      <OutcomeReceiptPreview
        stake={bet.takerStake}
        totalPayoutOnWin={totalPot}
        refundOnVoid={bet.takerStake}
        decimals={decimals}
        symbol={tokenSymbol}
        irreversibleNote={dict.outcomeReceipt.coreLockNote}
      />
      <TxStepProgress
        steps={acceptTxSteps}
        activeIndex={pendingAction === "accept" ? 0 : null}
      />
      <button
        type="button"
        onClick={() => void handleAccept()}
        disabled={acceptDisabled}
        className={SLIP_BUTTON_CLASS}
      >
        {pendingAction === "accept" ? <Spinner /> : null}
        {pendingAction === "accept" ? dict.core.accept.accepting : dict.core.accept.action}
      </button>
      <ActionReasonHint
        reason={acceptDisabledReason?.reason}
        actionLabel={
          acceptDisabledReason?.showSwitch && marketChain
            ? dict.wallet.networkMismatchAction
            : undefined
        }
        onAction={
          acceptDisabledReason?.showSwitch && marketChain
            ? () => void handleSwitchNetwork()
            : undefined
        }
        actionDisabled={switchingChain}
      />
    </SlipCard>
  );

  // Once both stakes are escrowed the slip turns into a read-only position summary.
  const lockedSlip = (
    <SlipCard title={dict.uiV2.betSlipTitle}>
      {feedback}
      {outcomePreview(isMaker ? 1 : isTaker ? 2 : null)}
      <dl className="rounded-xl bg-[var(--surface)] px-4 py-1">
        <DataRow label={dict.uiV2.escrowedLiquidityLabel}>{formatStake(totalPot)}</DataRow>
        <DataRow label={dict.core.resolveDeadlineLabel}>
          {formatUtcTimestamp(bet.resolveDeadline)}
        </DataRow>
      </dl>
    </SlipCard>
  );

  const claimSlip = (
    <SlipCard title={dict.uiV2.settlementSlipTitle} description={dict.core.claim.description}>
      {feedback}
      <SettlementSummary
        outcome={describeBinaryWinner(bet.finalOutcome, finalOutcomeLabel, sideLabels, dict)}
        isVoid={bet.finalOutcome === 0}
        payoutLabel={dict.core.claim.payoutLabel}
        payout={connected && claimPayout !== null ? formatStake(claimPayout) : null}
        rows={[
          { label: dict.core.makerStakeLabel, value: formatStake(bet.makerStake) },
          { label: dict.core.takerStakeLabel, value: formatStake(bet.takerStake) },
        ]}
      />
      {claimed ? <InlineAlert tone="plain">{dict.errors.AlreadyClaimed}</InlineAlert> : null}
      {connected && !claimed && claimPayout === 0n ? (
        <InlineAlert tone="plain">{dict.errors.NothingToClaim}</InlineAlert>
      ) : null}
      <h3 className="text-sm font-semibold tracking-tight">{dict.core.claim.title}</h3>
      <Field
        label={dict.core.claim.recipientLabel}
        hint={dict.core.claim.recipientHint}
        error={claimRecipientError}
      >
        <input
          type="text"
          value={claimRecipient}
          onChange={(event) =>
            dispatchClaimRecipient({ type: "user-input", value: event.target.value })
          }
          spellCheck={false}
          autoComplete="off"
          className={`${INPUT_CLASS} font-mono-tabular`}
        />
      </Field>
      {betTokenIsWeth9 && nativeRouterAddress ? (
        <ToggleCard
          label={dict.nativeRouter.ethUnwrapLabel}
          checked={unwrapNativeEth}
          onChange={setUnwrapNativeEth}
        />
      ) : null}
      {!connected ? (
        <p className="text-sm text-[var(--muted)]">{dict.wallet.connect}</p>
      ) : null}
      <button
        type="button"
        onClick={() => void handleClaim()}
        disabled={claimDisabled}
        className={SLIP_BUTTON_CLASS}
      >
        {pendingAction === "claim" ? <Spinner /> : null}
        {dict.core.claim.action}
      </button>
      <ActionReasonHint
        reason={claimDisabledReason?.reason}
        actionLabel={
          claimDisabledReason?.showSwitch && marketChain
            ? dict.wallet.networkMismatchAction
            : undefined
        }
        onAction={
          claimDisabledReason?.showSwitch && marketChain
            ? () => void handleSwitchNetwork()
            : undefined
        }
        actionDisabled={switchingChain}
      />
      {showUnwrapClaim ? (
        <button
          type="button"
          onClick={() => void handleUnwrapWethClaim()}
          disabled={pendingAction !== null || !connected || writeBlocked}
          className={`${SECONDARY_BUTTON_CLASS} w-full`}
        >
          {pendingAction === "unwrap" ? <Spinner /> : null}
          {dict.v11.unwrapWethAction}
        </button>
      ) : null}
    </SlipCard>
  );

  const activeSlipContent = isOpen ? (isMaker ? cancelSlip : acceptSlip) : isLocked ? lockedSlip : null;
  const activeSlip = activeSlipContent ? (
    <div id="market-slip" className="scroll-mt-24 space-y-6">
      {activeSlipContent}
    </div>
  ) : null;
  const postResolutionSlip = isResolved ? (
    <div id="market-claim" className="scroll-mt-24 space-y-6">
      {claimSlip}
    </div>
  ) : null;

  const isWitnessOrArbiter =
    isAddressInList(connected, multisigConfig?.witnesses) ||
    isAddressInList(connected, optimisticConfig?.arbiters);
  const canTimeoutVoid = isLocked && chainNow !== null && chainNow > bet.resolveDeadline;
  const canResolveNow =
    isLocked &&
    !canTimeoutVoid &&
    chainNow !== null &&
    chainNow <= bet.resolveDeadline &&
    (multisigConfig
      ? multisigConfig.allowEarlyResolve || chainNow >= bet.expiry
      : optimisticConfig
        ? optimisticConfig.allowEarlyPropose || chainNow >= bet.expiry
        : chainlinkConfig
          ? chainlinkConfig.mode === PRICE_MODE.TOUCH_GTE ||
            chainlinkConfig.mode === PRICE_MODE.TOUCH_LTE ||
            chainNow >= bet.expiry
          : chainNow >= bet.expiry);

  const proofStudio =
    isLocked &&
    !mismatch &&
    chainNow !== null &&
    chainNow <= bet.resolveDeadline &&
    classification !== "optimistic-bond" ? (
      classification === "social-multisig" && multisigConfig ? (
        <WitnessVoteStudio
          kind="core"
          chainId={market.chainId}
          coreAddress={market.contract}
          resolverAddress={bet.resolver}
          marketId={market.id}
          numOutcomes={2}
          outcomeLabels={activeOutcomeLabels}
          expiry={bet.expiry}
          resolveDeadline={bet.resolveDeadline}
          chainNow={chainNow}
          multisigConfig={multisigConfig}
          writeDisabled={!unverifiedContractConfirmed}
          onResolved={refreshAfterTx}
        />
      ) : classification === "chainlink-price" && chainlinkConfig ? (
        <ChainlinkProofStudio
          kind="core"
          chainId={market.chainId}
          coreAddress={market.contract}
          marketId={market.id}
          expiry={bet.expiry}
          resolveDeadline={bet.resolveDeadline}
          observationStart={bet.lockedAt}
          chainNow={chainNow}
          chainlinkConfig={chainlinkConfig}
          feedDecimals={feedDecimals}
          feedSymbol={feedSymbol}
          writeDisabled={!unverifiedContractConfirmed}
          onResolved={refreshAfterTx}
        />
      ) : classification === "custom-unknown" ? (
        <InlineAlert tone="warn">
          {formatTemplate(dict.resolvers.custom.unverifiedDescription, {
            address: bet.resolver,
          })}
        </InlineAlert>
      ) : (
        <InlineAlert tone="strong">{dict.common.invalidInput}</InlineAlert>
      )
    ) : null;

  // Stays mounted after RESOLVED so bonds can still be claimed and unwrapped.
  const bondStudio =
    classification === "optimistic-bond" && optimisticConfig && (isLocked || isResolved) ? (
      <OptimisticBondStudio
        kind="core"
        chainId={market.chainId}
        coreAddress={market.contract}
        resolverAddress={bet.resolver}
        marketId={market.id}
        marketStatus={isResolved ? "RESOLVED" : "LOCKED"}
        tokenAddress={bet.token}
        tokenDecimals={decimals}
        tokenSymbol={tokenSymbol}
        numOutcomes={2}
        outcomeLabels={activeOutcomeLabels}
        observationStart={bet.lockedAt}
        expiry={bet.expiry}
        resolveDeadline={bet.resolveDeadline}
        chainNow={chainNow}
        optimisticConfig={optimisticConfig}
        writeDisabled={!unverifiedContractConfirmed || mismatch}
        onUpdated={refreshAfterTx}
      />
    ) : null;

  const hero = (
    <>
      <MarketDetailTopBar
        title={dict.core.detailTitle}
        marketLabel={marketLabel}
        syncStatus={syncStatus}
      >
        <StatusPill tone={statusTone}>{statusLabel}</StatusPill>
        <StatusPill tone={unverifiedMarketContract ? "no" : "neutral"}>
          {unverifiedMarketContract
            ? dict.wallet.unverifiedContractBadge
            : classificationLabel(classification, dict)}
        </StatusPill>
        <NotifyBell market={market} />
      </MarketDetailTopBar>

      {mismatch ? networkAlert : null}
      {activeSlip || postResolutionSlip ? null : feedback}

      {unverifiedMarketContract ? (
        <SecurityGateCard
          tone="no"
          title={dict.wallet.unverifiedContractTitle}
          description={dict.wallet.unverifiedContractDescription}
          acknowledged={unverifiedContractAck}
          onAcknowledge={setUnverifiedContractAck}
          acknowledgeLabel={dict.wallet.unverifiedContractCheckbox}
        >
          <DataRow label={dict.common.contractAddress}>{market.contract}</DataRow>
          <DataRow label={dict.wallet.unverifiedContractCanonicalLabel}>
            {marketDeployment.contracts?.core ?? dict.wallet.unverifiedContractNoCanonical}
          </DataRow>
        </SecurityGateCard>
      ) : null}

      {classification === "custom-unknown" ? (
        <SecurityGateCard
          tone="warn"
          title={dict.resolvers.custom.unverifiedTitle}
          description={formatTemplate(dict.resolvers.custom.unverifiedDescription, {
            address: bet.resolver,
          })}
          acknowledged={customResolverAck}
          onAcknowledge={setCustomResolverAck}
          acknowledgeLabel={dict.resolvers.custom.confirmCheckbox}
        />
      ) : null}

      {chainlinkConfig && feedUnverified ? (
        <SecurityGateCard
          tone="warn"
          title={dict.resolvers.chainlinkPrice.unverifiedFeedTitle}
          description={dict.resolvers.chainlinkPrice.unverifiedFeedDescription}
          acknowledged={unverifiedFeedAck}
          onAcknowledge={setUnverifiedFeedAck}
          acknowledgeLabel={dict.resolvers.chainlinkPrice.unverifiedFeedCheckbox}
        >
          <DataRow label={dict.resolvers.chainlinkPrice.feedAddressLabel}>
            {chainlinkConfig.priceFeed}
          </DataRow>
        </SecurityGateCard>
      ) : null}

      {touchWindowActive && chainlinkConfig && chainNow !== null ? (
        <ChallengeCountdownBanner
          variant="touch"
          now={chainNow}
          expiry={bet.expiry}
          touchChallengeWindow={chainlinkConfig.touchChallengeWindow}
          actionHref="#resolve"
        />
      ) : null}

      <PostCreationCard
        marketKey={buildPostCreationEvmKey(market.chainId, "core", market.contract, market.id)}
        shareQuery={canonicalQuery}
      />

      <RoleContextBanner
        input={{
          kind: "core",
          status: stage,
          connected: connected !== null,
          isMaker,
          isParticipant: isTaker,
          isDesignatedTaker: bet.taker !== zeroAddress && isTaker,
          isDesignatedToOther: bet.taker !== zeroAddress && !isTaker,
          isWitnessOrArbiter,
          isVoidOutcome: isResolved && bet.finalOutcome === 0,
          alreadyClaimed: claimed,
          claimablePayout: claimPayout,
          entryOpen: isOpen && !acceptDeadlinePassed,
          canResolveNow,
          canTimeoutVoid,
          stakeDisplay: formatStake(bet.takerStake),
          payoutDisplay: isResolved
            ? claimPayout !== null
              ? formatStake(claimPayout)
              : null
            : formatStake(totalPot),
        }}
      />
    </>
  );

  const main = (
    <>
      <MarketHeroCard
        potLabel={dict.uiV2.totalPotLabel}
        pot={formatCorePotLabel(
          bet,
          isOpen ? "open" : bet.status === 3 ? "cancelled" : "funded",
          (amount) => (decimals !== null ? formatTokenAmount(amount, decimals) : amount.toString()),
          tokenSymbol,
        )}
        stage={stage}
        chainNow={chainNow}
        closeTime={bet.acceptDeadline}
        expiry={bet.expiry}
        odds={{
          sideAStake: bet.makerStake,
          sideBStake: bet.takerStake,
          sideALabel: sideLabels[0],
          sideBLabel: sideLabels[1],
          winningOutcome: isResolved ? bet.finalOutcome : null,
        }}
        tiles={[
          { label: dict.core.makerStakeLabel, value: formatStake(bet.makerStake) },
          { label: dict.core.takerStakeLabel, value: formatStake(bet.takerStake) },
          { label: dict.core.acceptDeadlineLabel, value: formatUtcTimestamp(bet.acceptDeadline) },
          { label: dict.core.expiryLabel, value: formatUtcTimestamp(bet.expiry) },
        ]}
      />

      <TermsVerificationCard
        termsHash={bet.termsHash}
        status={termsVerification.status}
        envelope={termsVerification.envelope}
        description={termsStatusDescription}
        recoverySource={termsRecoverySource}
        cid={market.cid ?? null}
        hideOutcomes={classification === "chainlink-price"}
        showManualInput={showPayloadInput}
        manualPayload={userPayload}
        onManualPayloadChange={setUserPayload}
        onClearManualPayload={() => setUserPayload("")}
        companionUrl={companionUrl}
        canPublish={termsVerification.status === "verified" && Boolean(effectivePayload)}
        publishing={termsPublishing}
        publishMessage={termsPublishMessage}
        publishError={termsPublishError}
        onPublish={handlePublishTerms}
      />

      {proofStudio || bondStudio ? (
        <div id="resolve" className="scroll-mt-28">
          {proofStudio}
          {bondStudio}
        </div>
      ) : null}

      {isLocked && chainNow !== null && chainNow > bet.resolveDeadline ? (
        <div id="market-timeout" className="scroll-mt-24">
          <Card title={dict.core.timeoutVoid.title} description={dict.core.timeoutVoid.description}>
            <div className="space-y-3">
              {!connected ? (
                <p className="text-sm text-[var(--muted)]">{dict.wallet.connect}</p>
              ) : null}
              <button
                type="button"
                onClick={() => void handleTimeoutVoid()}
                disabled={writeBlocked || pendingAction !== null || !connected}
                className={PRIMARY_BUTTON_CLASS}
              >
                {pendingAction === "timeout" ? <Spinner /> : null}
                {dict.core.timeoutVoid.action}
              </button>
            </div>
          </Card>
        </div>
      ) : null}

      {isLocked ? (
        <Card title={dict.core.mutualResolve.title} description={dict.core.mutualResolve.description}>
          <div className="space-y-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={dict.core.mutualResolve.outcomeLabel}>
                <select
                  value={mutualOutcome}
                  onChange={(event) => setMutualOutcome(Number(event.target.value))}
                  className={INPUT_CLASS}
                >
                  <option value={0}>{dict.core.mutualResolve.outcomeVoid}</option>
                  <option value={1}>{dict.core.mutualResolve.outcomeMakerWins}</option>
                  <option value={2}>{dict.core.mutualResolve.outcomeTakerWins}</option>
                </select>
              </Field>
              <DeadlineInput
                label={dict.core.mutualResolve.deadlineLabel}
                value={mutualDeadline}
                onChange={setMutualDeadline}
                error={mutualDeadlineExpired ? dict.errors.SignatureExpired : undefined}
              />
            </div>

            <UndeployedSmartWalletAlert chainId={market.chainId} />
            {mutualErc6492 ? (
              <InlineAlert tone="strong" title={dict.resolvers.socialMultisig.erc6492WarningTitle}>
                {dict.resolvers.socialMultisig.erc6492WarningDescription}
              </InlineAlert>
            ) : null}

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
                <Field label={dict.core.mutualResolve.makerSignatureLabel}>
                  <textarea
                    value={makerSig}
                    onChange={(event) => setMakerSig(event.target.value)}
                    rows={2}
                    spellCheck={false}
                    className={`${INPUT_CLASS} font-mono-tabular`}
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleSignMutual("maker")}
                    disabled={
                      !connected || !isMaker || mutualSigning !== null || mutualDeadlineTs === null
                    }
                    className={SECONDARY_BUTTON_CLASS}
                  >
                    {mutualSigning === "maker" ? <Spinner /> : null}
                    {mutualSigning === "maker"
                      ? dict.core.mutualResolve.signing
                      : dict.core.mutualResolve.signMakerAction}
                  </button>
                  {makerSig ? (
                    <CopyButton
                      value={makerSig}
                      label={dict.common.copy}
                      className={SMALL_BUTTON_CLASS}
                    />
                  ) : null}
                </div>
              </div>
              <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
                <Field label={dict.core.mutualResolve.takerSignatureLabel}>
                  <textarea
                    value={takerSig}
                    onChange={(event) => setTakerSig(event.target.value)}
                    rows={2}
                    spellCheck={false}
                    className={`${INPUT_CLASS} font-mono-tabular`}
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleSignMutual("taker")}
                    disabled={
                      !connected || !isTaker || mutualSigning !== null || mutualDeadlineTs === null
                    }
                    className={SECONDARY_BUTTON_CLASS}
                  >
                    {mutualSigning === "taker" ? <Spinner /> : null}
                    {mutualSigning === "taker"
                      ? dict.core.mutualResolve.signing
                      : dict.core.mutualResolve.signTakerAction}
                  </button>
                  {takerSig ? (
                    <CopyButton
                      value={takerSig}
                      label={dict.common.copy}
                      className={SMALL_BUTTON_CLASS}
                    />
                  ) : null}
                </div>
              </div>
            </div>

            {companionUrl ? (
              <div className="space-y-3 border-t border-[var(--border-subtle)] pt-4">
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void handlePublishMutualRelay()}
                    disabled={
                      relayBusy !== null ||
                      pendingAction !== null ||
                      !connected ||
                      !(isMaker ? makerSig : isTaker ? takerSig : "")
                    }
                    className={SECONDARY_BUTTON_CLASS}
                  >
                    {relayBusy === "publish" ? <Spinner /> : null}
                    {dict.v11.publishToRelayAction}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleFetchMutualRelay()}
                    disabled={
                      relayBusy !== null || pendingAction !== null || !connected || !publicClient
                    }
                    className={SECONDARY_BUTTON_CLASS}
                  >
                    {relayBusy === "fetch" ? <Spinner /> : null}
                    {dict.v11.fetchFromRelayAction}
                  </button>
                </div>
                {relayMessage ? <InlineAlert tone="plain">{relayMessage}</InlineAlert> : null}
              </div>
            ) : null}

            {!connected ? (
              <p className="text-sm text-[var(--muted)]">{dict.wallet.connect}</p>
            ) : null}

            <button
              type="button"
              onClick={() => void handleMutualSubmit()}
              disabled={!canSubmitMutual}
              className={PRIMARY_BUTTON_CLASS}
            >
              {pendingAction === "mutual" ? <Spinner /> : null}
              {dict.core.mutualResolve.submitAction}
            </button>
          </div>
        </Card>
      ) : null}

      {chainlinkConfig ? (
        <ResolutionRulesDisclosure collapsed={isOpen}>
          <Card
            title={dict.resolvers.chainlinkPrice.title}
            badge={
              feedClassification ? (
                <StatusPill tone={feedClassification.verified ? "yes" : "warn"}>
                  {feedClassification.verified
                    ? dict.resolvers.chainlinkPrice.verifiedFeedBadge
                    : dict.resolvers.chainlinkPrice.unverifiedFeedBadge}
                </StatusPill>
              ) : null
            }
            description={
              dict.resolvers.chainlinkPrice.modeDescriptions[
                CHAINLINK_MODE_KEYS[chainlinkConfig.mode]
              ]
            }
          >
            <dl>
              <DataRow label={dict.resolvers.chainlinkPrice.modeLabel}>
                {dict.resolvers.chainlinkPrice.modes[CHAINLINK_MODE_KEYS[chainlinkConfig.mode]]}
              </DataRow>
              <DataRow label={dict.resolvers.chainlinkPrice.feedAddressLabel}>
                {chainlinkConfig.priceFeed}
              </DataRow>
              {feedDecimals !== null ? (
                <DataRow label={dict.resolvers.chainlinkPrice.decimalsLabel}>
                  {`${feedSymbol} · ${feedDecimals}`}
                </DataRow>
              ) : null}
              <DataRow label={dict.resolvers.chainlinkPrice.targetPriceLabel}>
                {feedDecimals !== null
                  ? formatTokenAmount(chainlinkConfig.targetPrice, feedDecimals)
                  : chainlinkConfig.targetPrice.toString()}
              </DataRow>
              {chainlinkDerivedLabels ? (
                <>
                  <DataRow label={dict.core.outcomeLabels.MAKER_WINS}>
                    {chainlinkDerivedLabels.outcome1}
                  </DataRow>
                  <DataRow label={dict.core.outcomeLabels.TAKER_WINS}>
                    {chainlinkDerivedLabels.outcome2}
                  </DataRow>
                </>
              ) : null}
            </dl>
          </Card>
        </ResolutionRulesDisclosure>
      ) : null}

      <div id="market-share" className="scroll-mt-24">
        <ShareLinkCard query={canonicalQuery} companionUrl={companionUrl} syncStatus={syncStatus} />
      </div>

      <Card title={dict.uiV2.technicalProvenanceTitle}>
        <dl>
          <DataRow label={dict.common.contractAddress}>{market.contract}</DataRow>
          <DataRow label={dict.core.makerLabel}>{bet.maker}</DataRow>
          <DataRow label={dict.core.takerLabel}>
            {bet.taker === zeroAddress ? dict.core.openLinkLabel : bet.taker}
          </DataRow>
          <DataRow label={dict.common.token}>
            {tokenSymbol && decimals !== null ? `${tokenSymbol} · ${bet.token}` : bet.token}
          </DataRow>
          <DataRow label={dict.common.resolver}>
            <span className="block">{bet.resolver}</span>
            <span className="block font-sans text-xs text-[var(--muted)]">
              {unverifiedMarketContract
                ? dict.wallet.unverifiedContractBadge
                : classificationLabel(classification, dict)}
            </span>
          </DataRow>
          {multisigConfig ? (
            <DataRow label={dict.resolvers.socialMultisig.thresholdLabel}>
              {`${multisigConfig.threshold} / ${multisigConfig.witnesses.length}`}
            </DataRow>
          ) : null}
          {optimisticConfig ? (
            <DataRow label={dict.resolvers.optimisticBond.arbiterThreshold}>
              {`${optimisticConfig.arbiterThreshold} / ${optimisticConfig.arbiters.length}`}
            </DataRow>
          ) : null}
          <DataRow label={dict.core.acceptDeadlineLabel}>
            {`${formatUtcTimestamp(bet.acceptDeadline)} · ${bet.acceptDeadline.toString()}`}
          </DataRow>
          <DataRow label={dict.core.expiryLabel}>
            {`${formatUtcTimestamp(bet.expiry)} · ${bet.expiry.toString()}`}
          </DataRow>
          <DataRow label={dict.core.resolveDeadlineLabel}>
            {`${formatUtcTimestamp(bet.resolveDeadline)} · ${bet.resolveDeadline.toString()}`}
          </DataRow>
        </dl>
      </Card>
    </>
  );

  return (
    <StickyBetSlipLayout
      hero={hero}
      activeSlip={activeSlip}
      main={main}
      postResolutionSlip={postResolutionSlip}
    />
  );
}
