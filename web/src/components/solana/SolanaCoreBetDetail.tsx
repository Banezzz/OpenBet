"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useState,
  type ReactNode,
} from "react";
import { AlertTriangle, ArrowRight, Check } from "lucide-react";

import {
  classifyPythFeed,
  getSolanaRpcUrl,
  resolveSolanaDeployment,
  verifySolanaProgram,
  type SolanaCluster,
} from "../../config/solana";
import { getSupportedSolanaMints } from "../../config/tokens";
import { formatTemplate, type TranslationDictionary } from "../../i18n";
import type { CompanionSseStatus } from "../../lib/companion-sse";
import {
  solanaMarketStorageKey,
  verifyTermsPayload,
  type ParsedSolanaMarketQuery,
} from "../../lib/links";
import { formatTokenAmount } from "../../lib/math";
import { isAddressInList } from "../../lib/market-role";
import { buildPostCreationSolanaKey } from "../../lib/post-creation";
import {
  getCachedTermsPayload,
  publishTermsToCompanion,
  resolveTermsForMarket,
} from "../../lib/terms-store";
import {
  buildSolanaTicketMarketKey,
  fetchTicketsFromRelay,
  publishTicketToRelay,
} from "../../lib/ticket-relay";
import {
  BET_ACCOUNT_LEN,
  CLOSED_MARKET_TOMBSTONE_LEN,
  MUTUAL_OUTCOME_NONE,
  SYS_PROGRAM_ID,
  WSOL_DECIMALS,
  buildAcceptBetInstruction,
  buildApproveMutualResolveBetInstruction,
  buildCancelBetInstruction,
  buildClaimBetInstruction,
  buildCloseOptimisticTallyInstruction,
  buildCloseVoteTallyInstruction,
  buildEd25519VerifyInstruction,
  buildMutualResolveBetInstruction,
  buildTriggerTimeoutVoidBetInstruction,
  decodeBase58,
  decodeSolanaOpenBetError,
  deriveAssociatedTokenAddress,
  deriveBetAuthPda,
  deriveOptimisticStatePda,
  encodeBase58,
  formatSolanaMutualResolveMessage,
  hexToBytes,
  isNativeSolMint,
  parseSolanaMutualSignatureTicket,
  parseSolanaPubkey,
  planWsolClaimInstructions,
  planWsolFundingInstructions,
  serializeSolanaMutualSignatureTicket,
  verifySolanaMutualSignatureTicket,
  SolanaBlockhashExpiredError,
  SolanaRpcClient,
  type BetAccountData,
  type OptimisticStateAccountData,
  type ResolverSpec,
  type SolanaInstruction,
  type SolanaMarketTombstone,
  type SolanaMutualSignatureTicket,
} from "../../solana/index";
import {
  formatBpsDecimal,
  formatBpsPercent,
  formatUtcTimestamp,
  parseDateTimeLocalToTimestamp,
  shortenAddress,
  shouldShowManualPayloadInput,
  timestampToDateTimeLocal,
} from "../guards";
import { useI18n } from "../Providers";
import { NotifyBell } from "../NotifyBell";
import { useRuntimeEndpoints } from "../runtime-settings";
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
  buildFundingTxSteps,
  computeBinaryOdds,
  formatCompactDuration,
  formatShortfallReason,
  type OddsSplitBarProps,
} from "../shared";
import { formatCorePotLabel } from "../shared/MarketSummaryCard";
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
} from "../ui";
import * as SolanaProviderModule from "./SolanaProvider";
import { programImmutabilityKey, useSolana } from "./SolanaProvider";
import { SolanaOptimisticStudio } from "./SolanaOptimisticStudio";
import { SolanaPythStudio } from "./SolanaPythStudio";
import {
  buildMainMarketCloseInstructions,
  buildSolanaDeepLinkQuery,
  buildSolanaOutcomeLabels,
  buildSolanaSocialShareUrlForMarket,
  canWriteAgainstSolanaMarket,
  computeOptimisticChallengeCountdown,
  computePythTouchChallengeCountdown,
  computeSolanaMarketWriteAllowed,
  createSolanaRecipientAtaState,
  isBetCloseSettled,
  isLegacyMarketProgram,
  readWsolFundingContext,
  reduceSolanaRecipientAtaState,
  selectSplFundingTokenAccount,
  useSolanaLiveSync,
  useSplMintState,
  type SolanaLiveSyncStatus,
} from "./solana-view-helpers";
import {
  SOLANA_PANEL_CLASS,
  SolanaToggleRow,
  SolanaWitnessStudio,
} from "./SolanaWitnessStudio";

interface LoadedBetState {
  status: "loading" | "ready" | "error" | "tombstone";
  bet: BetAccountData | null;
  tombstone: SolanaMarketTombstone | null;
}

function describeCoreError(
  error: unknown,
  dict: TranslationDictionary,
  programId?: string | null,
): string {
  if (error instanceof SolanaBlockhashExpiredError) {
    return dict.solana.tx.blockhashExpired;
  }
  return decodeSolanaOpenBetError(error, dict, programId ?? undefined);
}

type SolanaClockHook = (targetCluster?: SolanaCluster) => {
  clockNow: bigint | null;
  refreshClock: () => Promise<void>;
};

const useSolanaClockSafe: SolanaClockHook = (() => {
  let actual: SolanaClockHook | null = null;
  try {
    const candidate = (SolanaProviderModule as unknown as Record<string, unknown>)
      .useSolanaClock;
    if (typeof candidate === "function") {
      actual = candidate as SolanaClockHook;
    }
  } catch {
    actual = null;
  }
  return (targetCluster?: SolanaCluster) => {
    if (actual !== null) {
      try {
        return actual(targetCluster);
      } catch {
        // Partial provider mocks can expose the real hook without a provider.
      }
    }
    const ctx = useSolana();
    return {
      clockNow: ctx.solanaClockNow ?? null,
      refreshClock:
        typeof ctx.refreshSolanaClock === "function"
          ? ctx.refreshSolanaClock
          : async () => {},
    };
  };
})();

function decodeSignature64(value: string): Uint8Array | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^(0x)?[0-9a-fA-F]{128}$/.test(trimmed)) {
    try {
      const bytes = hexToBytes(trimmed);
      return bytes.length === 64 ? bytes : null;
    } catch {
      return null;
    }
  }
  try {
    const bytes = decodeBase58(trimmed);
    return bytes.length === 64 ? bytes : null;
  } catch {
    return null;
  }
}

function parseMutualTicketInput(text: string): SolanaMutualSignatureTicket[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error("empty");
  const candidates: string[] = [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      for (const item of parsed) candidates.push(JSON.stringify(item));
    } else {
      candidates.push(JSON.stringify(parsed));
    }
  } catch {
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0) throw new Error("empty");
    for (const line of lines) candidates.push(line);
  }
  return candidates.map((json) => parseSolanaMutualSignatureTicket(json));
}

function termsStorageKey(market: ParsedSolanaMarketQuery): string {
  return `openbet.terms.${solanaMarketStorageKey({
    family: "solana",
    cluster: market.cluster,
    kind: market.kind,
    program: market.program,
    market: market.market,
  })}`;
}

function readStoredPayload(
  market: ParsedSolanaMarketQuery,
  termsHash?: string | null,
): string | null {
  const storageKey = solanaMarketStorageKey({
    family: "solana",
    cluster: market.cluster,
    kind: market.kind,
    program: market.program,
    market: market.market,
  });
  if (termsHash) {
    const cached = getCachedTermsPayload(termsHash, storageKey);
    if (cached) return cached;
  }
  if (market.payload) return null;
  try {
    const storage =
      typeof window !== "undefined" && window.localStorage
        ? window.localStorage
        : (globalThis as { localStorage?: Storage }).localStorage;
    if (!storage) return null;
    const stored = storage.getItem(termsStorageKey(market));
    return stored && stored.length > 0 ? stored : null;
  } catch {
    return null;
  }
}

function useRecipientAtaState(connectedWallet: string | null, mint: string | null) {
  const [state, dispatch] = useReducer(
    reduceSolanaRecipientAtaState,
    null,
    () => createSolanaRecipientAtaState(connectedWallet, mint),
  );
  const rawState =
    state && typeof state === "object"
      ? state
      : createSolanaRecipientAtaState(connectedWallet, mint);
  const current = reduceSolanaRecipientAtaState(rawState, {
    type: "context-changed",
    connectedWallet,
    mint,
  });

  useEffect(() => {
    dispatch({ type: "context-changed", connectedWallet, mint });
  }, [connectedWallet, mint]);

  const setRecipientTokenAccount = useCallback(
    (value: string) => {
      dispatch({ type: "context-changed", connectedWallet, mint });
      dispatch({ type: "user-input", value });
    },
    [connectedWallet, mint],
  );

  const resetRecipientToDerived = useCallback(() => {
    dispatch({ type: "context-changed", connectedWallet, mint });
    dispatch({ type: "reset-derived" });
  }, [connectedWallet, mint]);

  return {
    recipientTokenAccount: current.recipientTokenAccount,
    derivedAta: current.derivedAta,
    setRecipientTokenAccount,
    resetRecipientToDerived,
  };
}

/* -------------------------------------------------------------------------- */
/* Detail chrome shared with the Pool and Order details                       */
/*                                                                            */
/* Everything in this block must stay free of `useState`: SSR tests feed the  */
/* state of the detail views through a positional queue.                      */
/* -------------------------------------------------------------------------- */

export const SOLANA_STATUS_TONES: Readonly<Record<string, StatusPillTone>> = {
  Open: "yes",
  Locked: "warn",
  Resolved: "neutral",
  Cancelled: "no",
};

/** In-page target of the challenge banners. */
export const SOLANA_RESOLUTION_ANCHOR = "solana-resolution";

const LIVE_SYNC_BADGE_STATUS: Readonly<Record<SolanaLiveSyncStatus, CompanionSseStatus>> = {
  live: "connected",
  reconnecting: "reconnecting",
  polling: "polling-fallback",
};

/** Symbol and decimals of allowlisted collateral; `null` for any other mint. */
export function resolveSolanaCollateral(
  mint: string | null | undefined,
  cluster: SolanaCluster,
): { symbol: string; decimals: number } | null {
  if (!mint) return null;
  // Devnet programs accept both the devnet and the mainnet stablecoin mints.
  for (const set of [getSupportedSolanaMints(cluster), getSupportedSolanaMints("mainnet-beta")]) {
    if (mint === set.sol) return { symbol: "SOL", decimals: WSOL_DECIMALS };
    if (mint === set.usdc) return { symbol: "USDC", decimals: 6 };
    if (mint === set.usdt) return { symbol: "USDT", decimals: 6 };
  }
  return null;
}

const RENT_LAMPORTS_PER_BYTE = 6_960n;
const ACCOUNT_STORAGE_OVERHEAD = 128;
const SPL_TOKEN_ACCOUNT_LEN = 165;

/** Rent-exempt minimum for `dataLength` bytes at the default cluster rate. */
export function rentExemptLamports(dataLength: number): bigint {
  return BigInt(ACCOUNT_STORAGE_OVERHEAD + dataLength) * RENT_LAMPORTS_PER_BYTE;
}

/** Vault rent plus the market rent above what the 9-byte tombstone retains. */
export function estimateMarketCloseLamports(marketAccountLength: number): bigint {
  return (
    rentExemptLamports(SPL_TOKEN_ACCOUNT_LEN) +
    rentExemptLamports(marketAccountLength) -
    rentExemptLamports(CLOSED_MARKET_TOMBSTONE_LEN)
  );
}

/** Localized countdown to `deadline`, or `null` once it has passed. */
export function describeSolanaCountdown(
  template: string,
  deadline: bigint,
  clockNow: bigint | null,
): string | null {
  if (clockNow === null || deadline <= clockNow) return null;
  return formatTemplate(template, {
    remaining: formatCompactDuration(Number(deadline - clockNow)),
  });
}

export function SolanaDetailHero({
  title,
  market,
  liveStatus,
  pills,
  children,
}: {
  title: string;
  market: ParsedSolanaMarketQuery;
  liveStatus: SolanaLiveSyncStatus;
  pills: ReactNode;
  children?: ReactNode;
}) {
  const { dict } = useI18n();
  const navigateQuery = useNavigateQuery();
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => navigateQuery("family=solana")}
            className={SMALL_BUTTON_CLASS}
          >
            <ArrowRight aria-hidden className="h-3.5 w-3.5 rotate-180" />
            {dict.common.back}
          </button>
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          <span
            title={market.market}
            className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-2.5 py-0.5 font-mono-tabular text-xs text-[var(--muted)]"
          >
            {shortenAddress(market.market)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {pills}
          <LiveSyncBadge status={LIVE_SYNC_BADGE_STATUS[liveStatus]} />
        </div>
      </div>
      {children}
    </div>
  );
}

export function SolanaChallengeBanners({
  clockNow,
  optimisticState,
  resolver,
  expiry,
  outcomeLabels,
}: {
  clockNow: bigint | null;
  optimisticState: OptimisticStateAccountData | null;
  resolver: ResolverSpec;
  expiry: bigint;
  outcomeLabels: readonly string[];
}) {
  const { dict } = useI18n();
  const actionHref = `#${SOLANA_RESOLUTION_ANCHOR}`;
  const touchActive = computePythTouchChallengeCountdown(resolver, expiry, clockNow) !== null;
  const optimisticActive =
    computeOptimisticChallengeCountdown(optimisticState, clockNow) !== null;
  return (
    <>
      {optimisticActive && optimisticState !== null ? (
        <ChallengeCountdownBanner
          variant="optimistic"
          now={clockNow}
          proposedOutcome={optimisticState.proposedOutcome}
          proposedOutcomeLabel={
            optimisticState.proposedOutcome === 0
              ? dict.solana.coreDetail.outcomes.Void
              : outcomeLabels[optimisticState.proposedOutcome - 1]
          }
          proposer={optimisticState.proposer}
          challengeDeadline={optimisticState.challengeDeadline}
          actionHref={actionHref}
        />
      ) : null}
      {touchActive && resolver.kind === "PythPrice" ? (
        <ChallengeCountdownBanner
          variant="touch"
          now={clockNow}
          expiry={expiry}
          touchChallengeWindow={resolver.config.touchChallengeWindow}
          actionHref={actionHref}
        />
      ) : null}
    </>
  );
}

export function SolanaClusterMismatchAlert({
  marketCluster,
  activeCluster,
  onSwitch,
}: {
  marketCluster: SolanaCluster;
  activeCluster: SolanaCluster;
  onSwitch: (cluster: SolanaCluster) => void;
}) {
  const { dict } = useI18n();
  if (activeCluster === marketCluster) return null;
  return (
    <InlineAlert tone="strong" title={dict.wallet.switchNetwork}>
      <div className="space-y-2">
        <p>
          {formatTemplate(dict.wallet.networkMismatchDescription, {
            chain: dict.solana.clusters[marketCluster],
          })}
        </p>
        <p className="font-mono-tabular text-xs">
          {`${dict.wallet.networkMismatchExpected}: ${dict.solana.clusters[marketCluster]}`}
        </p>
        <p className="font-mono-tabular text-xs">
          {`${dict.wallet.networkMismatchConnected}: ${dict.solana.clusters[activeCluster]}`}
        </p>
        <button
          type="button"
          onClick={() => onSwitch(marketCluster)}
          className={SMALL_BUTTON_CLASS}
        >
          {dict.wallet.switchNetwork}
        </button>
      </div>
    </InlineAlert>
  );
}

/** Fail-closed risk warning; `acknowledgement` adds the opt-in checkbox. */
export function SolanaRiskGateCard({
  title,
  description,
  rows = [],
  acknowledgement,
}: {
  title: string;
  description: string;
  rows?: ReadonlyArray<{ label: string; value: ReactNode }>;
  acknowledgement?: {
    label: string;
    checked: boolean;
    onChange: (checked: boolean) => void;
  };
}) {
  return (
    <section className="space-y-3 rounded-2xl border border-[var(--no-border)] bg-[var(--no-soft)] p-5 text-sm">
      <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight">
        <AlertTriangle aria-hidden className="h-4 w-4 shrink-0 text-[var(--no-fg)]" />
        {title}
      </h2>
      <p className="leading-relaxed">{description}</p>
      {rows.length > 0 ? (
        <dl>
          {rows.map((row) => (
            <DataRow key={row.label} label={row.label}>
              {row.value}
            </DataRow>
          ))}
        </dl>
      ) : null}
      {acknowledgement ? (
        <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-[var(--no-border)] bg-[var(--surface-elevated)] px-3.5 py-3 font-medium">
          <input
            type="checkbox"
            checked={acknowledgement.checked}
            onChange={(event) => acknowledgement.onChange(event.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--no)]"
          />
          <span>{acknowledgement.label}</span>
        </label>
      ) : null}
    </section>
  );
}

export function SolanaActionFeedback({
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

/** Current lifecycle node: 1 open for entry, 2 stakes locked, 3 settled. */
export type SolanaLifecycleStage = 1 | 2 | 3;

export interface SolanaLifecycleRailProps {
  stage: SolanaLifecycleStage;
  /** Cancelled markets settle without ever reaching the locked node. */
  cancelledLabel?: string | null;
  createdDetail?: string | null;
  openDetail?: string | null;
  lockedDetail?: string | null;
  settledDetail?: string | null;
}

export function SolanaLifecycleRail({
  stage,
  cancelledLabel = null,
  createdDetail,
  openDetail,
  lockedDetail,
  settledDetail,
}: SolanaLifecycleRailProps) {
  const { dict } = useI18n();
  const cancelled = cancelledLabel !== null;
  const nodes = [
    { label: dict.uiV2.lifecycleCreated, detail: createdDetail },
    { label: dict.uiV2.lifecycleOpen, detail: openDetail },
    { label: dict.uiV2.lifecycleLocked, detail: lockedDetail },
    { label: cancelledLabel ?? dict.uiV2.lifecycleResolved, detail: settledDetail },
  ];
  return (
    <ol className="isolate grid grid-cols-4">
      {nodes.map((node, index) => {
        const skipped = cancelled && index === 2;
        const current = index === stage;
        const done = !skipped && (index < stage || (current && index === 3 && !cancelled));
        const reached = !skipped && index <= stage;
        return (
          <li
            key={index}
            aria-current={current ? "step" : undefined}
            className="relative min-w-0 px-1 text-center"
          >
            {index > 0 ? (
              <span
                aria-hidden
                className={`absolute right-1/2 top-[11px] h-0.5 w-full ${
                  reached && !(cancelled && index === 3)
                    ? "bg-[var(--yes)]"
                    : "bg-[var(--border)]"
                }`}
              />
            ) : null}
            <span
              aria-hidden
              className={`relative z-10 mx-auto flex h-6 w-6 items-center justify-center rounded-full border-2 ${
                done
                  ? "border-[var(--yes)] bg-[var(--yes)] text-white"
                  : current
                    ? "border-[var(--border-strong)] bg-[var(--surface-elevated)]"
                    : "border-[var(--border)] bg-[var(--surface-elevated)]"
              }`}
            >
              {done ? (
                <Check aria-hidden className="h-3 w-3" />
              ) : current ? (
                <span className="h-2 w-2 rounded-full bg-[var(--border-strong)]" />
              ) : null}
            </span>
            <p
              className={`mt-2 break-words text-xs font-medium leading-tight ${
                reached ? "text-[var(--fg)]" : "text-[var(--muted)]"
              }`}
            >
              {node.label}
            </p>
            {node.detail ? (
              <p className="mt-1 break-words text-[11px] leading-snug text-[var(--muted)]">
                {node.detail}
              </p>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

export interface SolanaStat {
  label: string;
  value: ReactNode;
  detail?: ReactNode;
  /** Raw base units for hover inspection. */
  title?: string;
}

export function SolanaStatGrid({ stats }: { stats: ReadonlyArray<SolanaStat> }) {
  return (
    <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
      {stats.map((stat) => (
        <div
          key={stat.label}
          className="min-w-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface)] px-3.5 py-3"
        >
          <dt className="text-xs font-medium text-[var(--muted)]">{stat.label}</dt>
          <dd
            title={stat.title}
            className="mt-1 break-words font-mono-tabular text-sm font-semibold"
          >
            {stat.value}
            {stat.detail ? (
              <span className="mt-0.5 block text-xs font-normal text-[var(--muted)]">
                {stat.detail}
              </span>
            ) : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function SolanaMarketHeroCard({
  kindLabel,
  resolverLabel,
  potLabel,
  potValue,
  potTitle,
  odds,
  lifecycle,
  stats,
}: {
  kindLabel: string;
  resolverLabel: string;
  potLabel: string;
  potValue: string;
  potTitle?: string;
  odds: OddsSplitBarProps;
  lifecycle: SolanaLifecycleRailProps;
  stats: ReadonlyArray<SolanaStat>;
}) {
  return (
    <section className="space-y-6 rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] sm:p-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-[var(--muted)]">{potLabel}</p>
          <p
            title={potTitle}
            className="mt-1 break-all font-mono-tabular text-3xl font-semibold tracking-tight"
          >
            {potValue}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusPill>{kindLabel}</StatusPill>
          <StatusPill>{resolverLabel}</StatusPill>
        </div>
      </div>
      <OddsSplitBar {...odds} />
      <div className="border-t border-[var(--border-subtle)] pt-5">
        <SolanaLifecycleRail {...lifecycle} />
      </div>
      <SolanaStatGrid stats={stats} />
    </section>
  );
}

/** Elevated right-column card behind both the bet slip and the settlement slip. */
export function SolanaSlipCard({
  title,
  badge,
  children,
}: {
  title: string;
  badge?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] shadow-[0_12px_32px_rgba(0,0,0,0.08)]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-5 py-4">
        <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
        {badge}
      </div>
      <div className="space-y-6 p-5">{children}</div>
    </section>
  );
}

export function SolanaSlipSection({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-4 border-t border-[var(--border-subtle)] pt-6 first:border-t-0 first:pt-0">
      <div>
        <h3 className="text-sm font-semibold tracking-tight">{title}</h3>
        {description ? (
          <p className="mt-1 text-xs leading-relaxed text-[var(--muted)]">{description}</p>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/** Outcome 1 is emerald, outcome 2 crimson, every further outcome neutral. */
export function SolanaOutcomeTile({
  outcome,
  label,
  probability,
  multiplier,
  caption,
  selected = false,
  onSelect,
}: {
  outcome: number;
  label: string;
  probability: string;
  multiplier: string;
  caption?: ReactNode;
  selected?: boolean;
  onSelect?: () => void;
}) {
  const { dict } = useI18n();
  const tone =
    outcome === 1
      ? { active: "border-[var(--yes)] bg-[var(--yes-soft)]", text: "text-[var(--yes-fg)]" }
      : outcome === 2
        ? { active: "border-[var(--no)] bg-[var(--no-soft)]", text: "text-[var(--no-fg)]" }
        : { active: "border-[var(--border-strong)] bg-[var(--surface)]", text: "text-[var(--fg)]" };
  const className = `block w-full min-w-0 rounded-xl border-2 p-3.5 text-left outline-none transition focus-visible:ring-2 focus-visible:ring-[var(--border-strong)] ${
    selected
      ? tone.active
      : `border-[var(--border)] bg-[var(--surface-elevated)] ${
          onSelect ? "hover:border-[var(--muted)] active:scale-[0.99]" : "opacity-75"
        }`
  }`;
  const content = (
    <>
      <span className={`flex items-start justify-between gap-2 text-sm font-semibold ${tone.text}`}>
        <span className="line-clamp-2 min-w-0 break-words">{label}</span>
        {selected ? <Check aria-hidden className="mt-0.5 h-4 w-4 shrink-0" /> : null}
      </span>
      <span className="mt-2 flex items-baseline justify-between gap-2 font-mono-tabular">
        <span title={dict.uiV2.impliedProbability} className="text-lg font-semibold">
          {probability}
        </span>
        <span title={dict.uiV2.payoutMultiplier} className="text-xs text-[var(--muted)]">
          {multiplier}
        </span>
      </span>
      {caption ? (
        <span className="mt-1 block break-words text-xs text-[var(--muted)]">{caption}</span>
      ) : null}
    </>
  );
  return onSelect ? (
    <button type="button" aria-pressed={selected} onClick={onSelect} className={className}>
      {content}
    </button>
  ) : (
    <div className={className}>{content}</div>
  );
}

/** The two fixed-odds sides of a Core bet or an Order. */
export function SolanaDuelTiles({
  makerStake,
  takerStake,
  outcomeLabels,
  selected,
  formatStake,
}: {
  makerStake: bigint;
  takerStake: bigint;
  outcomeLabels: readonly string[];
  selected: 1 | 2 | null;
  formatStake: (amount: bigint) => string;
}) {
  const { dict } = useI18n();
  const odds = computeBinaryOdds(makerStake, takerStake);
  const multiplier = (bps: bigint | null | undefined): string =>
    bps === null || bps === undefined ? "—" : formatBpsDecimal(bps, "×");
  return (
    <div className="grid grid-cols-2 gap-2.5">
      <SolanaOutcomeTile
        outcome={1}
        label={outcomeLabels[0] ?? dict.solana.coreDetail.outcome1Label}
        probability={odds ? formatBpsPercent(BigInt(odds.sideABps)) : "—"}
        multiplier={multiplier(odds?.sideAMultiplierBps)}
        caption={`${dict.solana.coreDetail.makerLabel} · ${formatStake(makerStake)}`}
        selected={selected === 1}
      />
      <SolanaOutcomeTile
        outcome={2}
        label={outcomeLabels[1] ?? dict.solana.coreDetail.outcome2Label}
        probability={odds ? formatBpsPercent(BigInt(odds.sideBBps)) : "—"}
        multiplier={multiplier(odds?.sideBMultiplierBps)}
        caption={`${dict.solana.coreDetail.takerLabel} · ${formatStake(takerStake)}`}
        selected={selected === 2}
      />
    </div>
  );
}

export function SolanaPayoutHighlight({
  label,
  value,
  title,
  positive,
}: {
  label: string;
  value: string;
  title?: string;
  positive: boolean;
}) {
  return (
    <div
      className={`flex flex-wrap items-baseline justify-between gap-2 rounded-xl border px-4 py-3.5 ${
        positive
          ? "border-[var(--yes-border)] bg-[var(--yes-soft)]"
          : "border-[var(--border)] bg-[var(--surface)]"
      }`}
    >
      <span className="text-xs font-medium text-[var(--muted)]">{label}</span>
      <span
        title={title}
        className={`min-w-0 break-all font-mono-tabular text-xl font-semibold tracking-tight ${
          positive ? "text-[var(--yes-fg)]" : ""
        }`}
      >
        {value}
      </span>
    </div>
  );
}

export function SolanaRentCallout({ lamports }: { lamports: bigint }) {
  const { dict } = useI18n();
  return (
    <SolanaPayoutHighlight
      label={dict.rentReclaim.estimatedSolRecoverable}
      value={`≈ ${formatTokenAmount(lamports, WSOL_DECIMALS, 6)} SOL`}
      title={`${lamports.toString()} lamports`}
      positive
    />
  );
}

export function SolanaRecipientField({
  label,
  hint,
  value,
  derivedAta,
  error,
  onChange,
  onReset,
}: {
  label: string;
  hint?: string;
  value: string;
  derivedAta: string | null;
  error: string | null;
  onChange: (value: string) => void;
  onReset: () => void;
}) {
  const { dict } = useI18n();
  return (
    <div className="space-y-2">
      <Field label={label} hint={hint} error={error ?? undefined}>
        <input
          type="text"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          spellCheck={false}
          autoComplete="off"
          className={`${INPUT_CLASS} font-mono-tabular`}
        />
      </Field>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 break-all font-mono-tabular text-xs text-[var(--muted)]">
          {`${dict.solana.wallet.derivedAta}: ${derivedAta ?? dict.common.none}`}
        </p>
        <button type="button" onClick={onReset} className={`${SMALL_BUTTON_CLASS} shrink-0`}>
          {dict.solana.coreDetail.resetDerivedAta}
        </button>
      </div>
    </div>
  );
}

export function SolanaLamportDestinationField({
  value,
  error,
  onChange,
}: {
  value: string;
  error: string | null;
  onChange: (value: string) => void;
}) {
  const { dict } = useI18n();
  return (
    <Field
      label={dict.solana.rent.destinationLabel}
      hint={dict.solana.rent.destinationHint}
      error={error ?? undefined}
    >
      <input
        type="text"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        spellCheck={false}
        autoComplete="off"
        className={`${INPUT_CLASS} font-mono-tabular`}
      />
    </Field>
  );
}

/** Canonical deep link plus the Companion preview; never carries invite fields. */
export function SolanaShareCard({
  market,
  payload,
  companionUrl,
  liveStatus,
}: {
  market: ParsedSolanaMarketQuery;
  payload: string | null;
  companionUrl: string | null;
  liveStatus: SolanaLiveSyncStatus;
}) {
  const query = buildSolanaDeepLinkQuery(market, { payload, cid: market.cid ?? null });
  if (query === null) return null;
  return (
    <ShareLinkCard
      query={query}
      companionUrl={companionUrl}
      syncStatus={LIVE_SYNC_BADGE_STATUS[liveStatus]}
    />
  );
}

export function SolanaProvenanceCard({
  market,
  vault,
  mint,
  createdSlot,
  seed,
  children,
}: {
  market: ParsedSolanaMarketQuery;
  vault: string;
  mint: string;
  createdSlot: bigint;
  seed: bigint;
  children?: ReactNode;
}) {
  const { dict } = useI18n();
  return (
    <Card title={dict.uiV2.technicalProvenanceTitle}>
      <dl>
        <DataRow label={dict.solana.program.clusterLabel}>{market.cluster}</DataRow>
        <DataRow label={dict.solana.program.programIdLabel}>{market.program}</DataRow>
        <DataRow label={dict.solana.program.marketPdaLabel}>{market.market}</DataRow>
        <DataRow label={dict.solana.program.vaultPdaLabel}>{vault}</DataRow>
        <DataRow label={dict.solana.program.splMintLabel}>{mint}</DataRow>
        <DataRow label={dict.solana.program.createdSlotLabel}>{createdSlot.toString()}</DataRow>
        <DataRow label={dict.solana.program.marketSeedLabel}>{seed.toString()}</DataRow>
        {children}
      </dl>
    </Card>
  );
}

export function SolanaTallyCloseRow({
  label,
  actionLabel,
  pending,
  disabled,
  onClose,
}: {
  label: string;
  actionLabel: string;
  pending: boolean;
  disabled: boolean;
  onClose: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
      <span className="min-w-0 flex-1 break-all font-mono-tabular text-xs">{label}</span>
      <button type="button" onClick={onClose} disabled={disabled} className={SMALL_BUTTON_CLASS}>
        {pending ? <Spinner /> : null}
        {actionLabel}
      </button>
    </div>
  );
}

/**
 * Page frame for a market whose PDA is only the 9-byte `OBCLOSED` tombstone.
 * `children` hold the rent actions for child accounts that are still open. The
 * single `CopyButton` stays last so no hook moves ahead of the view's own.
 */
export function SolanaTombstoneShell({
  title,
  market,
  kindLabel,
  liveStatus,
  companionUrl,
  connected,
  actionError,
  actionSuccess,
  children,
}: {
  title: string;
  market: ParsedSolanaMarketQuery;
  kindLabel: string;
  liveStatus: SolanaLiveSyncStatus;
  companionUrl: string | null;
  connected: boolean;
  actionError: string | null;
  actionSuccess: string | null;
  children: ReactNode;
}) {
  const { dict } = useI18n();
  const shareUrl = buildSolanaSocialShareUrlForMarket(companionUrl, market);
  return (
    <div className="space-y-6">
      <SolanaDetailHero
        title={title}
        market={market}
        liveStatus={liveStatus}
        pills={<StatusPill>{dict.rentReclaim.tombstonedBadge}</StatusPill>}
      />
      <SolanaActionFeedback error={actionError} success={actionSuccess} />
      <div className="mx-auto max-w-3xl space-y-6">
        <Card
          title={dict.rentReclaim.tombstonedBadge}
          description={dict.rentReclaim.description}
        >
          <dl>
            <DataRow label={dict.solana.program.programIdLabel}>{market.program}</DataRow>
            <DataRow label={dict.solana.program.marketPdaLabel}>{market.market}</DataRow>
            <DataRow label={dict.solana.program.marketKindLabel}>{kindLabel}</DataRow>
          </dl>
        </Card>
        {connected ? (
          children
        ) : (
          <InlineAlert tone="plain">{dict.solana.tx.notConnected}</InlineAlert>
        )}
        {shareUrl ? (
          <Card title={dict.socialShare.title}>
            <div className="space-y-3">
              <p className="break-all rounded-xl border border-dashed border-[var(--border)] bg-[var(--surface)] px-3.5 py-3 font-mono-tabular text-xs leading-relaxed">
                {shareUrl}
              </p>
              <CopyButton value={shareUrl} label={dict.socialShare.copyPreviewLink} />
              <p className="text-xs leading-relaxed text-[var(--muted)]">
                {dict.socialShare.privacyNote}
              </p>
            </div>
          </Card>
        ) : null}
      </div>
    </div>
  );
}

export function SolanaCoreBetDetail({
  market,
  initialBet = null,
}: {
  market: ParsedSolanaMarketQuery;
  initialBet?: BetAccountData | null;
}) {
  const { dict } = useI18n();
  const { inspectProgram } = useSolana();
  const [loadedBetState, setLoadedBetState] = useState<LoadedBetState>(() => ({
    status: initialBet === null ? "loading" : "ready",
    bet: initialBet,
    tombstone: null,
  }));

  const fetchBet = useCallback(
    async (preserveExisting = false): Promise<void> => {
      setLoadedBetState((prev) => ({
        status: "loading",
        bet: preserveExisting ? prev.bet : null,
        tombstone: null,
      }));
      try {
        const clusterRpc = new SolanaRpcClient({ url: getSolanaRpcUrl(market.cluster) });
        const account = await clusterRpc.getBetAccount(market.market, market.program);
        if (account === null) {
          let tombstone: SolanaMarketTombstone | null = null;
          try {
            tombstone = await clusterRpc.fetchMarketTombstone(market.market);
          } catch {
            tombstone = null;
          }
          if (tombstone !== null && tombstone.marketKind === 1) {
            setLoadedBetState({ status: "tombstone", bet: null, tombstone });
            return;
          }
          setLoadedBetState({ status: "error", bet: null, tombstone: null });
          return;
        }
        setLoadedBetState({ status: "ready", bet: account, tombstone: null });
      } catch {
        setLoadedBetState({ status: "error", bet: null, tombstone: null });
      }
    },
    [market.cluster, market.market, market.program],
  );

  useEffect(() => {
    if (initialBet !== null) {
      setLoadedBetState({ status: "ready", bet: initialBet, tombstone: null });
      return;
    }
    void fetchBet(false);
  }, [initialBet, fetchBet]);

  useEffect(() => {
    if (initialBet !== null) return;
    void Promise.resolve(inspectProgram(market.cluster, market.program)).catch(() => {});
  }, [initialBet, market.cluster, market.program, inspectProgram]);

  const refreshBet = useCallback(() => {
    if (initialBet === null) void fetchBet(true);
  }, [initialBet, fetchBet]);

  const bet = initialBet ?? loadedBetState.bet;

  if (!bet) {
    if (loadedBetState.status === "tombstone" && loadedBetState.tombstone !== null) {
      return (
        <SolanaCoreTombstoneView
          market={market}
          tombstone={loadedBetState.tombstone}
        />
      );
    }
    if (loadedBetState.status === "error") {
      return (
        <div className="space-y-6">
          <h1 className="text-2xl font-semibold tracking-tight">
            {dict.solana.coreDetail.title}
          </h1>
          <InlineAlert tone="plain">{dict.common.notFound}</InlineAlert>
        </div>
      );
    }
    return (
      <div className="flex items-center gap-2 text-sm text-[var(--muted)]">
        <Spinner />
        {dict.common.loading}
      </div>
    );
  }

  return <SolanaCoreBetDetailContent market={market} bet={bet} refreshBet={refreshBet} />;
}

function SolanaCoreBetDetailContent({
  market,
  bet,
  refreshBet,
}: {
  market: ParsedSolanaMarketQuery;
  bet: BetAccountData;
  refreshBet: () => void;
}) {
  const { dict } = useI18n();
  const {
    activeCluster,
    rpc,
    programImmutability,
    programImmutabilityByKey,
    resolveDeploymentForCluster,
    resolvedSolanaDeployment,
    setActiveCluster,
    solanaWallet,
    submitInstructions,
  } = useSolana();
  const { companionUrl, ipfsGatewayUrl } = useRuntimeEndpoints();

  const { clockNow } = useSolanaClockSafe(market.cluster);
  const solanaPublicKey = solanaWallet?.publicKey ?? null;
  const connected = solanaPublicKey ? parseSolanaPubkey(solanaPublicKey) : null;

  const [unverifiedProgramAck, setUnverifiedProgramAck] = useState(false);
  const [upgradeableProgramAck, setUpgradeableProgramAck] = useState(false);
  const [unverifiedPythAck, setUnverifiedPythAck] = useState(false);
  const [userPayload, setUserPayload] = useState("");
  const [savedPayload, setSavedPayload] = useState<string | null>(() =>
    readStoredPayload(market, bet.termsHash),
  );
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [mutualOutcome, setMutualOutcome] = useState(1);
  const [mutualDeadline, setMutualDeadline] = useState<string>(() =>
    timestampToDateTimeLocal(
      clockNow !== null ? clockNow + 3600n : bet.resolveDeadline,
    ),
  );
  const [mutualTicketText, setMutualTicketText] = useState("");
  const [makerTicket, setMakerTicket] = useState<SolanaMutualSignatureTicket | null>(null);
  const [takerTicket, setTakerTicket] = useState<SolanaMutualSignatureTicket | null>(null);
  const [signedTicketJson, setSignedTicketJson] = useState<string | null>(null);
  const [mutualSigning, setMutualSigning] = useState(false);
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [acceptNativeSol, setAcceptNativeSol] = useState(true);
  const [cancelUnwrapWsol, setCancelUnwrapWsol] = useState(true);
  const [claimUnwrapWsol, setClaimUnwrapWsol] = useState(true);
  const [recoveredTerms, setRecoveredTerms] = useState<{
    payload: string;
    source: "cache" | "companion" | "ipfs";
  } | null>(() => {
    if (market.payload) return null;
    const cached = getCachedTermsPayload(
      bet.termsHash,
      solanaMarketStorageKey({
        family: "solana",
        cluster: market.cluster,
        kind: market.kind,
        program: market.program,
        market: market.market,
      }),
    );
    return cached ? { payload: cached, source: "cache" } : null;
  });
  const [termsPublishBusy, setTermsPublishBusy] = useState(false);
  const [termsPublishNotice, setTermsPublishNotice] = useState<string | null>(
    null,
  );
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayNotice, setRelayNotice] = useState<string | null>(null);
  const [relayError, setRelayError] = useState<string | null>(null);

  const cancelRecipient = useRecipientAtaState(solanaPublicKey, bet.mint);
  const claimRecipient = useRecipientAtaState(solanaPublicKey, bet.mint);
  const mintState = useSplMintState(bet.mint, solanaPublicKey, market.cluster);

  const liveMarketKey = (() => {
    try {
      return buildSolanaTicketMarketKey(
        market.cluster,
        market.program,
        market.market,
      );
    } catch {
      return null;
    }
  })();
  const liveSync = useSolanaLiveSync({
    companionUrl,
    marketKey: liveMarketKey,
    termsHash: bet.termsHash,
    cluster: market.cluster,
    onRefresh: refreshBet,
  });
  const [optimisticState, setOptimisticState] =
    useState<OptimisticStateAccountData | null>(null);
  const [optimisticChecked, setOptimisticChecked] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (bet.resolver.kind !== "OptimisticBond") {
      setOptimisticState(null);
      setOptimisticChecked(true);
      return () => {
        cancelled = true;
      };
    }
    if (typeof rpc?.fetchOptimisticState !== "function") {
      setOptimisticState(null);
      setOptimisticChecked(true);
      return () => {
        cancelled = true;
      };
    }
    setOptimisticChecked(false);
    void (async () => {
      try {
        const state = await rpc.fetchOptimisticState(market.program, market.market);
        if (!cancelled) {
          setOptimisticState(state);
          setOptimisticChecked(true);
        }
      } catch {
        if (!cancelled) {
          setOptimisticState(null);
          setOptimisticChecked(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    bet.resolver,
    bet.status,
    market.program,
    market.market,
    rpc,
    liveSync.refreshCount,
  ]);

  useEffect(() => {
    setUnverifiedProgramAck(false);
    setUpgradeableProgramAck(false);
    setUnverifiedPythAck(false);
    setUserPayload("");
    setSavedPayload(readStoredPayload(market, bet.termsHash));
    setRecoveredTerms(null);
    setTermsPublishNotice(null);
    setMakerTicket(null);
    setTakerTicket(null);
    setMutualTicketText("");
    setSignedTicketJson(null);
    setTicketError(null);
    setRelayNotice(null);
    setRelayError(null);
    setActionError(null);
    setActionSuccess(null);
    // Reset only when the market identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [market.cluster, market.kind, market.program, market.market, market.payload]);

  useEffect(() => {
    if (typeof mutualDeadline === "string" && mutualDeadline.trim() !== "") return;
    setMutualDeadline(
      timestampToDateTimeLocal(
        clockNow !== null ? clockNow + 3600n : bet.resolveDeadline,
      ),
    );
  }, [mutualDeadline, clockNow, bet.resolveDeadline]);

  const marketDeployment =
    typeof resolveDeploymentForCluster === "function"
      ? resolveDeploymentForCluster(market.cluster)
      : resolvedSolanaDeployment && resolvedSolanaDeployment.cluster === market.cluster
        ? resolvedSolanaDeployment
        : resolveSolanaDeployment(market.cluster);
  const programVerification = verifySolanaProgram(
    market.cluster,
    market.program,
    marketDeployment,
  );
  const unverifiedProgram = programVerification === "unverified-program";
  const immutabilityKey =
    typeof programImmutabilityKey === "function"
      ? programImmutabilityKey(market.cluster, market.program)
      : `${market.cluster}:${market.program}`;
  const keyedImmutability =
    programImmutabilityByKey &&
    typeof programImmutabilityByKey === "object"
      ? programImmutabilityByKey[immutabilityKey] ?? null
      : null;
  const activeClusterFallback =
    activeCluster === market.cluster && !unverifiedProgram
      ? programImmutability ?? null
      : null;
  const immutability = keyedImmutability ?? activeClusterFallback;

  const pythConfig = bet.resolver.kind === "PythPrice" ? bet.resolver.config : null;
  const pythFeedClassification = pythConfig ? classifyPythFeed(pythConfig.feedId) : null;
  const pythFeedVerified = pythConfig ? pythFeedClassification?.verified === true : true;

  const writeAllowed = canWriteAgainstSolanaMarket({
    cluster: market.cluster,
    activeCluster,
    programVerification,
    unverifiedProgramAck,
    programImmutability: immutability,
    upgradeableProgramAck,
    isPythResolver: pythConfig !== null,
    pythFeedVerified,
    unverifiedPythAck,
  });

  const showUpgradeableProgramGate =
    market.cluster === "mainnet-beta" &&
    immutability !== null &&
    immutability.exists &&
    immutability.executable &&
    immutability.upgradeAuthority !== null;
  const showUnverifiedPythGate = pythConfig !== null && !pythFeedVerified;

  const rawUrlPayload = market.payload ?? null;
  const effectivePayload =
    userPayload.trim() !== ""
      ? userPayload.trim()
      : rawUrlPayload ?? recoveredTerms?.payload ?? savedPayload;
  const termsVerification = useMemo(
    () => verifyTermsPayload(effectivePayload, bet.termsHash as `0x${string}`),
    [effectivePayload, bet.termsHash],
  );
  const showPayloadInput = shouldShowManualPayloadInput({
    rawUrlPayload,
    status: termsVerification.status,
    userPayload,
  });
  const legacyMarketKey = solanaMarketStorageKey({
    family: "solana",
    cluster: market.cluster,
    kind: market.kind,
    program: market.program,
    market: market.market,
  });
  const recoverySource =
    recoveredTerms !== null && effectivePayload === recoveredTerms.payload
      ? recoveredTerms.source
      : null;
  // A payload that fails the on-chain commitment must not travel further.
  const shareablePayload =
    termsVerification.status === "verified" || termsVerification.status === "uncommitted"
      ? effectivePayload
      : null;

  useEffect(() => {
    let cancelled = false;
    const expectedHash = bet.termsHash;
    const cached = getCachedTermsPayload(expectedHash, legacyMarketKey);
    if (cached && !rawUrlPayload && userPayload.trim() === "") {
      setRecoveredTerms({ payload: cached, source: "cache" });
    }
    void (async () => {
      try {
        const result = await resolveTermsForMarket({
          onchainTermsHash: expectedHash,
          urlPayload: rawUrlPayload,
          manualPayload: userPayload.trim() !== "" ? userPayload : null,
          legacyMarketKey,
          cidHint: market.cid ?? null,
          companionUrl,
          ipfsGatewayUrl,
        });
        if (cancelled) return;
        if (
          result.status === "verified" &&
          result.payload &&
          (result.source === "cache" ||
            result.source === "companion" ||
            result.source === "ipfs")
        ) {
          setRecoveredTerms({
            payload: result.payload,
            source: result.source,
          });
        }
      } catch {
        // Best-effort recovery; direct URL/manual verification stays authoritative.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    bet.termsHash,
    market.cluster,
    market.kind,
    market.program,
    market.market,
    market.payload,
    market.cid,
    userPayload,
    companionUrl,
    ipfsGatewayUrl,
    legacyMarketKey,
    rawUrlPayload,
  ]);

  const verifiedTermsOutcomes =
    termsVerification.envelope &&
    (termsVerification.status === "verified" || termsVerification.status === "uncommitted") &&
    termsVerification.envelope.outcomes
      ? termsVerification.envelope.outcomes
      : null;
  const outcomeLabels = useMemo(
    () =>
      buildSolanaOutcomeLabels({
        numOutcomes: 2,
        resolver: bet.resolver,
        termsOutcomes: bet.resolver.kind === "PythPrice" ? null : verifiedTermsOutcomes,
        dict,
      }),
    [bet.resolver, verifiedTermsOutcomes, dict],
  );

  const statusLabel = dict.solana.coreDetail.status[bet.status];
  const finalOutcomeLabel = dict.solana.coreDetail.outcomes[bet.finalOutcome];
  const resolverDisplayLabel =
    bet.resolver.kind === "SocialMultisigInline"
      ? dict.solana.witness.inlineTitle
      : bet.resolver.kind === "SocialMultisigSet"
        ? dict.solana.witness.setTitle
        : bet.resolver.kind === "OptimisticBond"
          ? dict.resolvers.optimisticBond.title
          : dict.solana.pyth.title;
  const optimisticResolver =
    bet.resolver.kind === "OptimisticBond" ? bet.resolver : null;
  const legacyProgram = isLegacyMarketProgram(market.program, marketDeployment);
  const isNativeMint = isNativeSolMint(bet.mint);

  const liveDecimals =
    !mintState.isLoading &&
    typeof mintState.decimals === "number" &&
    Number.isInteger(mintState.decimals) &&
    mintState.decimals >= 0 &&
    mintState.decimals <= 255 &&
    (mintState.mint === null ||
      mintState.mint === undefined ||
      mintState.mint === bet.mint)
      ? mintState.decimals
      : null;
  const formatStake = (amount: bigint): string => {
    if (liveDecimals !== null) {
      try {
        return formatTokenAmount(amount, liveDecimals);
      } catch {
        // Fall back to raw base units when metadata is malformed.
      }
    }
    return amount.toString();
  };
  const collateralSymbol = resolveSolanaCollateral(bet.mint, market.cluster)?.symbol ?? null;
  // Raw base units never carry a symbol, so they cannot pass for a token amount.
  const formatStakeWithSymbol = (amount: bigint): string =>
    liveDecimals !== null && collateralSymbol !== null
      ? `${formatStake(amount)} ${collateralSymbol}`
      : formatStake(amount);

  const isMaker = connected !== null && connected === bet.maker;
  const isOpen = bet.status === "Open";
  const isLocked = bet.status === "Locked";
  const isResolved = bet.status === "Resolved";
  const isCancelled = bet.status === "Cancelled";
  const optimisticClosed =
    bet.resolver.kind !== "OptimisticBond" ||
    (optimisticChecked && optimisticState === null);
  const showCloseBet =
    isMaker && isBetCloseSettled(bet) && optimisticClosed;
  const multisigResolver =
    bet.resolver.kind === "SocialMultisigInline" ||
    bet.resolver.kind === "SocialMultisigSet"
      ? bet.resolver
      : null;
  const acceptDeadlinePassed =
    clockNow !== null && clockNow > bet.acceptDeadline;
  const resolveDeadlinePassed =
    clockNow !== null && clockNow > bet.resolveDeadline;
  const designatedMismatch =
    bet.taker !== SYS_PROGRAM_ID && connected !== null && connected !== bet.taker;

  const derivedTakerAta = useMemo(() => {
    if (connected === null) return null;
    try {
      return deriveAssociatedTokenAddress(connected, bet.mint);
    } catch {
      return null;
    }
  }, [connected, bet.mint]);

  const takerFundingAccount = useMemo(() => {
    if (connected === null) return null;
    return selectSplFundingTokenAccount(
      mintState.accounts,
      derivedTakerAta,
      bet.takerStake,
    );
  }, [connected, mintState.accounts, derivedTakerAta, bet.takerStake]);

  const useNativeSolForAccept = isNativeMint && acceptNativeSol;
  const takerTokenAccount = useMemo(() => {
    if (connected === null) return null;
    if (useNativeSolForAccept) return derivedTakerAta;
    if (mintState.totalAmount !== null) return takerFundingAccount;
    return takerFundingAccount ?? derivedTakerAta;
  }, [
    connected,
    useNativeSolForAccept,
    mintState.totalAmount,
    takerFundingAccount,
    derivedTakerAta,
  ]);

  const takerFundingInsufficient =
    connected !== null &&
    !useNativeSolForAccept &&
    mintState.totalAmount !== null &&
    !mintState.isLoading &&
    mintState.error === null &&
    takerFundingAccount === null;

  const takerInsufficientBalanceMessage =
    takerFundingInsufficient && connected !== null
      ? formatTemplate(dict.errors.ERC20InsufficientBalance, {
          sender: connected,
          balance:
            liveDecimals !== null && mintState.totalAmount !== null
              ? formatTokenAmount(mintState.totalAmount, liveDecimals)
              : String(mintState.totalAmount ?? 0n),
          needed:
            liveDecimals !== null
              ? formatTokenAmount(bet.takerStake, liveDecimals)
              : bet.takerStake.toString(),
        })
      : null;

  const vaultAuthPda = useMemo(() => {
    try {
      return deriveBetAuthPda(market.program, market.market);
    } catch {
      return null;
    }
  }, [market.program, market.market]);

  const validateRecipient = (
    value: string,
    vault: string,
  ): { parsed: string | null; isVault: boolean; error: string | null } => {
    const trimmed = value.trim();
    const parsed = parseSolanaPubkey(trimmed);
    const isVault = trimmed === vault || parsed === vault;
    let error: string | null = null;
    if (trimmed !== "") {
      if (parsed === null) error = dict.solana.tx.invalidPubkey;
      else if (isVault) error = dict.errors.solana.InvalidTokenAccount;
    }
    return { parsed, isVault, error };
  };
  const cancelRecipientCheck = validateRecipient(
    cancelRecipient.recipientTokenAccount,
    bet.vault,
  );
  const claimRecipientCheck = validateRecipient(
    claimRecipient.recipientTokenAccount,
    bet.vault,
  );
  const cancelRecipientIsOwnWsolAta =
    isNativeMint &&
    cancelRecipientCheck.parsed !== null &&
    cancelRecipient.derivedAta !== null &&
    cancelRecipientCheck.parsed === cancelRecipient.derivedAta;
  const effectiveCancelUnwrap =
    isNativeMint && cancelUnwrapWsol && cancelRecipientIsOwnWsolAta;
  const claimRecipientIsOwnWsolAta =
    isNativeMint &&
    claimRecipientCheck.parsed !== null &&
    claimRecipient.derivedAta !== null &&
    claimRecipientCheck.parsed === claimRecipient.derivedAta;
  const effectiveClaimUnwrap =
    isNativeMint && claimUnwrapWsol && claimRecipientIsOwnWsolAta;
  const mutualMarketKey = (() => {
    try {
      return buildSolanaTicketMarketKey(
        market.cluster,
        market.program,
        market.market,
      );
    } catch {
      return null;
    }
  })();

  const claimRole: "maker" | "taker" | null =
    connected === null
      ? null
      : connected === bet.maker
        ? "maker"
        : connected === bet.taker && bet.taker !== SYS_PROGRAM_ID
          ? "taker"
          : null;
  const connectedAlreadyClaimed =
    claimRole === "maker"
      ? bet.makerClaimed
      : claimRole === "taker"
        ? bet.takerClaimed
        : false;
  let claimPayout: bigint | null = null;
  if (claimRole !== null) {
    const total = bet.makerStake + bet.takerStake;
    if (bet.finalOutcome === "Void") {
      claimPayout = claimRole === "maker" ? bet.makerStake : bet.takerStake;
    } else if (bet.finalOutcome === "MakerWins") {
      claimPayout = claimRole === "maker" ? total : 0n;
    } else if (bet.finalOutcome === "TakerWins") {
      claimPayout = claimRole === "taker" ? total : 0n;
    } else {
      claimPayout = 0n;
    }
  }

  const mutualDeadlineTs = parseDateTimeLocalToTimestamp(mutualDeadline);
  const mutualDeadlineExpired =
    clockNow !== null &&
    mutualDeadlineTs !== null &&
    clockNow > mutualDeadlineTs;
  const mutualMessage = useMemo(() => {
    if (mutualDeadlineTs === null) return null;
    try {
      return formatSolanaMutualResolveMessage({
        programId: market.program,
        betPda: market.market,
        createdSlot: bet.createdSlot,
        outcome: mutualOutcome,
        deadline: mutualDeadlineTs,
      });
    } catch {
      return null;
    }
  }, [market.program, market.market, bet.createdSlot, mutualOutcome, mutualDeadlineTs]);

  const ticketMatchesCurrent = (
    ticket: SolanaMutualSignatureTicket | null,
    expectedSigner: string,
  ): boolean => {
    if (!ticket || mutualDeadlineTs === null) return false;
    try {
      return (
        ticket.programId === market.program &&
        ticket.bet === market.market &&
        BigInt(ticket.createdSlot) === bet.createdSlot &&
        ticket.outcome === mutualOutcome &&
        BigInt(ticket.deadline) === mutualDeadlineTs &&
        ticket.signer === expectedSigner &&
        verifySolanaMutualSignatureTicket(ticket)
      );
    } catch {
      return false;
    }
  };
  const makerTicketValid = ticketMatchesCurrent(makerTicket, bet.maker);
  const takerTicketValid =
    bet.taker !== SYS_PROGRAM_ID && ticketMatchesCurrent(takerTicket, bet.taker);

  const formatMutualOutcome = (outcome: number): string => {
    const label =
      outcome === 0
        ? dict.solana.coreDetail.outcomes.Void
        : outcome === 1
          ? dict.solana.coreDetail.outcomes.MakerWins
          : outcome === 2
            ? dict.solana.coreDetail.outcomes.TakerWins
            : outcome === MUTUAL_OUTCOME_NONE
              ? dict.common.none
              : dict.common.unknown;
    return `${label} (${outcome})`;
  };

  const mutualParticipant =
    connected !== null &&
    (connected === bet.maker ||
      (connected === bet.taker && bet.taker !== SYS_PROGRAM_ID));
  const mutualDeadlineReady = mutualDeadlineTs !== null && !mutualDeadlineExpired;

  const acceptDisabled =
    !writeAllowed ||
    !connected ||
    pendingAction !== null ||
    isMaker ||
    acceptDeadlinePassed ||
    designatedMismatch ||
    takerTokenAccount === null;
  const cancelDisabled =
    !writeAllowed ||
    !connected ||
    !isMaker ||
    pendingAction !== null ||
    cancelRecipientCheck.parsed === null ||
    cancelRecipientCheck.isVault ||
    vaultAuthPda === null;
  const claimDisabled =
    !writeAllowed ||
    !connected ||
    claimRole === null ||
    pendingAction !== null ||
    connectedAlreadyClaimed ||
    claimPayout === null ||
    claimPayout <= 0n ||
    claimRecipientCheck.parsed === null ||
    claimRecipientCheck.isVault ||
    vaultAuthPda === null;
  const approveMutualDisabled =
    !writeAllowed ||
    !connected ||
    !mutualParticipant ||
    pendingAction !== null ||
    mutualSigning ||
    !mutualDeadlineReady;
  const signMutualDisabled =
    !writeAllowed ||
    !connected ||
    !mutualParticipant ||
    mutualSigning ||
    pendingAction !== null ||
    !mutualDeadlineReady;
  const submitMutualDisabled =
    !writeAllowed ||
    !connected ||
    pendingAction !== null ||
    mutualSigning ||
    !makerTicketValid ||
    !takerTicketValid ||
    !mutualDeadlineReady;
  const timeoutDisabled = !writeAllowed || !connected || pendingAction !== null;

  const handlePublishTerms = async () => {
    if (
      !companionUrl ||
      !effectivePayload ||
      termsVerification.status !== "verified"
    ) {
      return;
    }
    setTermsPublishBusy(true);
    setTermsPublishNotice(null);
    try {
      const ok = await publishTermsToCompanion({
        companionUrl,
        payload: effectivePayload,
        termsHash: bet.termsHash,
      });
      setTermsPublishNotice(
        ok ? dict.solana.tx.success : dict.common.rpcError,
      );
    } catch (error) {
      setTermsPublishNotice(
        error instanceof Error ? error.message : dict.common.rpcError,
      );
    } finally {
      setTermsPublishBusy(false);
    }
  };

  const handleAccept = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (acceptDisabled || connected === null || takerTokenAccount === null) return;
    setPendingAction("accept");
    try {
      let acceptTokenAccount: string | null = takerTokenAccount;
      let wsolPrefix: SolanaInstruction[] = [];
      if (useNativeSolForAccept) {
        const context = await readWsolFundingContext(rpc, connected, {
          existingAccounts: mintState.accounts,
        });
        if (context === null) {
          setActionError(dict.common.rpcError);
          return;
        }
        const plan = planWsolFundingInstructions({
          owner: connected,
          requiredAmount: bet.takerStake,
          existingAtaBalance: context.existingAtaBalance,
          nativeLamportsBalance: context.nativeLamportsBalance,
          ataExists: context.ataExists,
        });
        if (!plan.ok) {
          setActionError(
            formatTemplate(dict.errors.ERC20InsufficientBalance, {
              sender: connected,
              balance: formatTokenAmount(
                context.nativeLamportsBalance,
                WSOL_DECIMALS,
              ),
              needed: formatTokenAmount(plan.neededLamports, WSOL_DECIMALS),
            }),
          );
          return;
        }
        acceptTokenAccount = plan.ata;
        wsolPrefix = [...plan.instructions];
      }
      if (acceptTokenAccount === null) return;
      await submitInstructions(
        [
          ...wsolPrefix,
          buildAcceptBetInstruction({
            programId: market.program,
            taker: connected,
            betPda: market.market,
            vaultPda: bet.vault,
            mint: bet.mint,
            takerTokenAccount: acceptTokenAccount,
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.solana.coreDetail.acceptSuccess);
      refreshBet();
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleCancel = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      cancelDisabled ||
      connected === null ||
      cancelRecipientCheck.parsed === null ||
      vaultAuthPda === null
    ) {
      return;
    }
    setPendingAction("cancel");
    try {
      const cancelIx = buildCancelBetInstruction({
        programId: market.program,
        maker: connected,
        betPda: market.market,
        vaultAuthPda,
        vaultPda: bet.vault,
        mint: bet.mint,
        recipientTokenAccount: cancelRecipientCheck.parsed,
      });
      const instructions = isNativeMint
        ? planWsolClaimInstructions({
            claimant: connected,
            recipientTokenAccount: cancelRecipientCheck.parsed,
            unwrapToNativeSol: effectiveCancelUnwrap,
            claimInstruction: cancelIx,
          }).instructions
        : [cancelIx];
      await submitInstructions(instructions, { cluster: market.cluster });
      setActionSuccess(dict.solana.coreDetail.cancelSuccess);
      refreshBet();
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleClaim = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      claimDisabled ||
      connected === null ||
      claimRecipientCheck.parsed === null ||
      vaultAuthPda === null
    ) {
      return;
    }
    setPendingAction("claim");
    try {
      const claimIx = buildClaimBetInstruction({
        programId: market.program,
        claimant: connected,
        betPda: market.market,
        vaultAuthPda,
        vaultPda: bet.vault,
        mint: bet.mint,
        recipientTokenAccount: claimRecipientCheck.parsed,
      });
      const instructions = isNativeMint
        ? planWsolClaimInstructions({
            claimant: connected,
            recipientTokenAccount: claimRecipientCheck.parsed,
            unwrapToNativeSol: effectiveClaimUnwrap,
            claimInstruction: claimIx,
          }).instructions
        : [claimIx];
      await submitInstructions(instructions, { cluster: market.cluster });
      setActionSuccess(dict.solana.coreDetail.claimSuccess);
      refreshBet();
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleTimeoutVoid = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (timeoutDisabled || connected === null) return;
    setPendingAction("timeout");
    try {
      await submitInstructions(
        [
          buildTriggerTimeoutVoidBetInstruction({
            programId: market.program,
            betPda: market.market,
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.solana.coreDetail.timeoutVoidSuccess);
      refreshBet();
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleApproveMutual = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (approveMutualDisabled || connected === null || mutualDeadlineTs === null) return;
    setPendingAction("approve-mutual");
    try {
      await submitInstructions(
        [
          buildApproveMutualResolveBetInstruction({
            programId: market.program,
            participant: connected,
            betPda: market.market,
            args: { outcome: mutualOutcome, deadline: mutualDeadlineTs },
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.solana.coreDetail.mutualSuccess);
      refreshBet();
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleSignMutual = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (signMutualDisabled || connected === null || mutualDeadlineTs === null) return;
    if (mutualMessage === null) {
      setActionError(dict.common.invalidInput);
      return;
    }
    const role =
      connected === bet.maker
        ? "maker"
        : connected === bet.taker && bet.taker !== SYS_PROGRAM_ID
          ? "taker"
          : null;
    if (role === null) {
      setActionError(dict.errors.solana.UnauthorizedCaller);
      return;
    }
    if (!solanaWallet || typeof solanaWallet.signMessage !== "function") {
      setActionError(dict.solana.tx.notConnected);
      return;
    }
    setMutualSigning(true);
    try {
      const signed = await solanaWallet.signMessage(mutualMessage, "utf8");
      const signer = parseSolanaPubkey(signed.publicKey);
      const expectedSigner = role === "maker" ? bet.maker : bet.taker;
      if (signer !== expectedSigner) {
        setActionError(dict.errors.solana.InvalidSignature);
        return;
      }
      const signatureBase58 =
        signed.signatureBase58 ||
        (signed.signature instanceof Uint8Array ? encodeBase58(signed.signature) : "");
      if (!signatureBase58) {
        setActionError(dict.errors.solana.InvalidSignature);
        return;
      }
      const ticket: SolanaMutualSignatureTicket = {
        ticketKind: "mutual-resolve",
        programId: market.program,
        bet: market.market,
        createdSlot: bet.createdSlot.toString(),
        outcome: mutualOutcome,
        deadline: mutualDeadlineTs.toString(),
        signer: expectedSigner,
        signature: signatureBase58,
      };
      if (!verifySolanaMutualSignatureTicket(ticket)) {
        setActionError(dict.errors.solana.InvalidSignature);
        return;
      }
      const json = serializeSolanaMutualSignatureTicket(ticket);
      setSignedTicketJson(json);
      if (role === "maker") {
        setMakerTicket(ticket);
      } else {
        setTakerTicket(ticket);
      }
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setMutualSigning(false);
    }
  };

  const handleImportTickets = () => {
    setTicketError(null);
    try {
      const tickets = parseMutualTicketInput(mutualTicketText);
      if (tickets.length === 0 || mutualDeadlineTs === null) {
        throw new Error("invalid");
      }
      let nextMaker = makerTicket;
      let nextTaker = takerTicket;
      for (const ticket of tickets) {
        if (!verifySolanaMutualSignatureTicket(ticket)) throw new Error("invalid");
        if (ticket.programId !== market.program || ticket.bet !== market.market) {
          throw new Error("invalid");
        }
        if (BigInt(ticket.createdSlot) !== bet.createdSlot) throw new Error("invalid");
        if (ticket.outcome !== mutualOutcome) throw new Error("invalid");
        if (BigInt(ticket.deadline) !== mutualDeadlineTs) throw new Error("invalid");
        if (ticket.signer === bet.maker) {
          nextMaker = ticket;
        } else if (bet.taker !== SYS_PROGRAM_ID && ticket.signer === bet.taker) {
          nextTaker = ticket;
        } else {
          throw new Error("invalid");
        }
      }
      setMakerTicket(nextMaker);
      setTakerTicket(nextTaker);
      setMutualTicketText("");
    } catch {
      setTicketError(dict.errors.solana.InvalidSignature);
    }
  };

  const handlePublishMutualTicket = async () => {
    setRelayNotice(null);
    setRelayError(null);
    const rawTicket =
      signedTicketJson ??
      (makerTicket !== null
        ? serializeSolanaMutualSignatureTicket(makerTicket)
        : takerTicket !== null
          ? serializeSolanaMutualSignatureTicket(takerTicket)
          : null);
    if (!companionUrl || rawTicket === null || mutualMarketKey === null) return;
    setRelayBusy(true);
    try {
      const ok = await publishTicketToRelay({
        companionUrl,
        ticketKind: "solana-mutual-resolve",
        marketKey: mutualMarketKey,
        rawTicket,
      });
      setRelayNotice(ok ? dict.solana.tx.success : dict.common.rpcError);
    } catch (error) {
      setRelayError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleFetchMutualTickets = async () => {
    setRelayNotice(null);
    setRelayError(null);
    if (!companionUrl || mutualMarketKey === null) return;
    setRelayBusy(true);
    try {
      const rawTickets = await fetchTicketsFromRelay({
        companionUrl,
        ticketKind: "solana-mutual-resolve",
        marketKey: mutualMarketKey,
        verifyTicket: (rawTicket) => {
          try {
            const ticket = parseSolanaMutualSignatureTicket(rawTicket);
            if (!verifySolanaMutualSignatureTicket(ticket)) return false;
            if (
              ticket.programId !== market.program ||
              ticket.bet !== market.market ||
              BigInt(ticket.createdSlot) !== bet.createdSlot ||
              ticket.outcome !== mutualOutcome ||
              mutualDeadlineTs === null ||
              BigInt(ticket.deadline) !== mutualDeadlineTs
            ) {
              return false;
            }
            return (
              ticket.signer === bet.maker ||
              (bet.taker !== SYS_PROGRAM_ID && ticket.signer === bet.taker)
            );
          } catch {
            return false;
          }
        },
      });
      let nextMaker = makerTicket;
      let nextTaker = takerTicket;
      let count = 0;
      for (const rawTicket of rawTickets) {
        try {
          const ticket = parseSolanaMutualSignatureTicket(rawTicket);
          if (!verifySolanaMutualSignatureTicket(ticket)) continue;
          if (
            ticket.programId !== market.program ||
            ticket.bet !== market.market ||
            BigInt(ticket.createdSlot) !== bet.createdSlot ||
            ticket.outcome !== mutualOutcome ||
            mutualDeadlineTs === null ||
            BigInt(ticket.deadline) !== mutualDeadlineTs
          ) {
            continue;
          }
          if (ticket.signer === bet.maker) {
            nextMaker = ticket;
            count += 1;
          } else if (
            bet.taker !== SYS_PROGRAM_ID &&
            ticket.signer === bet.taker
          ) {
            nextTaker = ticket;
            count += 1;
          }
        } catch {
          // Ignore malformed relay entries after local verification.
        }
      }
      setMakerTicket(nextMaker);
      setTakerTicket(nextTaker);
      setRelayNotice(
        formatTemplate(dict.v11.relaySyncedCount, { count }),
      );
    } catch (error) {
      setRelayError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleMutualResolve = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      submitMutualDisabled ||
      connected === null ||
      mutualDeadlineTs === null ||
      mutualMessage === null ||
      makerTicket === null ||
      takerTicket === null ||
      !makerTicketValid ||
      !takerTicketValid
    ) {
      return;
    }
    const makerSignature = decodeSignature64(makerTicket.signature);
    const takerSignature = decodeSignature64(takerTicket.signature);
    if (makerSignature === null || takerSignature === null) {
      setActionError(dict.errors.solana.InvalidSignature);
      return;
    }
    setPendingAction("mutual");
    try {
      const ed25519Ix = buildEd25519VerifyInstruction(
        [
          { pubkey: makerTicket.signer, signature: makerSignature },
          { pubkey: takerTicket.signer, signature: takerSignature },
        ],
        mutualMessage,
      );
      const mutualIx = buildMutualResolveBetInstruction({
        programId: market.program,
        betPda: market.market,
        args: {
          outcome: mutualOutcome,
          deadline: mutualDeadlineTs,
          ed25519IxIndex: 0,
        },
      });
      await submitInstructions([ed25519Ix, mutualIx], { cluster: market.cluster });
      setActionSuccess(dict.solana.coreDetail.mutualSuccess);
      refreshBet();
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const winningOutcome = !isResolved
    ? null
    : bet.finalOutcome === "MakerWins"
      ? 1
      : bet.finalOutcome === "TakerWins"
        ? 2
        : 0;
  const potState = isOpen ? "open" : isCancelled ? "cancelled" : "funded";
  const potValue = formatCorePotLabel(
    bet,
    potState,
    formatStake,
    liveDecimals !== null ? (collateralSymbol ?? "") : "",
  );
  const potTitle = formatCorePotLabel(bet, potState, (amount) => amount.toString(), "");
  const connectedSide = claimRole === "maker" ? 1 : claimRole === "taker" ? 2 : null;
  const isWitnessOrArbiter =
    bet.resolver.kind === "SocialMultisigInline"
      ? isAddressInList(connected, bet.resolver.config.witnesses, true)
      : bet.resolver.kind === "OptimisticBond" &&
          bet.resolver.config.arbiters.kind === "Inline"
        ? isAddressInList(connected, bet.resolver.config.arbiters.arbiters, true)
        : false;
  const canTimeoutVoid = isLocked && resolveDeadlinePassed;
  const canResolveNow =
    isLocked &&
    clockNow !== null &&
    !resolveDeadlinePassed &&
    (bet.resolver.kind === "SocialMultisigInline" ||
    bet.resolver.kind === "SocialMultisigSet"
      ? bet.resolver.config.allowEarlyResolve || clockNow >= bet.expiry
      : bet.resolver.kind === "OptimisticBond"
        ? bet.resolver.config.allowEarlyPropose || clockNow >= bet.expiry
        : bet.resolver.kind === "PythPrice"
          ? bet.resolver.config.mode === "TouchGte" ||
            bet.resolver.config.mode === "TouchLte" ||
            clockNow >= bet.expiry
          : clockNow >= bet.expiry);
  const roleStatus = isOpen
    ? "open"
    : isLocked
      ? "locked"
      : isResolved
        ? "resolved"
        : "cancelled";

  const acceptTxSteps = buildFundingTxSteps({
    family: "solana",
    confirmActionLabel: dict.solana.coreDetail.acceptAction,
    tokenSymbol: collateralSymbol ?? "",
    requiredAmount: bet.takerStake,
    useNativeWrap: useNativeSolForAccept,
    dict,
  });
  const clusterMismatch = activeCluster !== market.cluster;
  const acceptDisabledReason: { reason: string; showSwitch?: boolean } | null =
    !acceptDisabled || pendingAction !== null
      ? null
      : !connected
        ? { reason: dict.txSteps.reasons.connectWallet }
        : clusterMismatch
          ? {
              reason: formatTemplate(dict.txSteps.reasons.wrongNetwork, {
                network: dict.solana.clusters[market.cluster],
              }),
              showSwitch: true,
            }
          : !writeAllowed
            ? { reason: dict.txSteps.reasons.securityAckRequired }
            : isMaker
              ? { reason: dict.txSteps.reasons.makerCannotTake }
              : acceptDeadlinePassed
                ? { reason: dict.txSteps.reasons.deadlinePassed }
                : designatedMismatch
                  ? { reason: dict.txSteps.reasons.designatedTakerOnly }
                  : takerFundingInsufficient && mintState.totalAmount !== null
                    ? {
                        reason: formatShortfallReason({
                          balance: mintState.totalAmount,
                          needed: bet.takerStake,
                          decimals: liveDecimals,
                          symbol: collateralSymbol ?? "",
                          dict,
                        }),
                      }
                    : { reason: dict.txSteps.reasons.loadingMetadata };
  const claimDisabledReason: { reason: string; showSwitch?: boolean } | null =
    !claimDisabled || pendingAction !== null
      ? null
      : !connected
        ? { reason: dict.txSteps.reasons.connectWallet }
        : clusterMismatch
          ? {
              reason: formatTemplate(dict.txSteps.reasons.wrongNetwork, {
                network: dict.solana.clusters[market.cluster],
              }),
              showSwitch: true,
            }
          : !writeAllowed
            ? { reason: dict.txSteps.reasons.securityAckRequired }
            : connectedAlreadyClaimed
              ? { reason: dict.txSteps.reasons.alreadyClaimed }
              : claimRole === null || claimPayout === null || claimPayout <= 0n
                ? { reason: dict.txSteps.reasons.nothingToClaim }
                : claimRecipientCheck.parsed === null || claimRecipientCheck.isVault
                  ? { reason: dict.txSteps.reasons.invalidRecipient }
                  : { reason: dict.txSteps.reasons.loadingMetadata };

  const hero = (
    <SolanaDetailHero
      title={dict.solana.coreDetail.title}
      market={market}
      liveStatus={liveSync.status}
      pills={
        <>
          <StatusPill tone={SOLANA_STATUS_TONES[bet.status]}>{statusLabel}</StatusPill>
          {unverifiedProgram ? (
            <StatusPill tone="no">{dict.solana.warnings.unverifiedProgramBadge}</StatusPill>
          ) : null}
          {showUpgradeableProgramGate ? (
            <StatusPill tone="warn">{dict.solana.warnings.upgradeableProgramBadge}</StatusPill>
          ) : null}
          {pythConfig && !pythFeedVerified ? (
            <StatusPill tone="warn">{dict.solana.warnings.unverifiedPythBadge}</StatusPill>
          ) : null}
          {pythConfig && pythFeedVerified && !unverifiedProgram ? (
            <StatusPill tone="yes">{dict.solana.pyth.verifiedFeedBadge}</StatusPill>
          ) : null}
          <NotifyBell market={market} />
        </>
      }
    >
      <SolanaChallengeBanners
        clockNow={clockNow}
        optimisticState={optimisticState}
        resolver={bet.resolver}
        expiry={bet.expiry}
        outcomeLabels={outcomeLabels}
      />
      <SolanaClusterMismatchAlert
        marketCluster={market.cluster}
        activeCluster={activeCluster}
        onSwitch={setActiveCluster}
      />
      <SolanaActionFeedback error={actionError} success={actionSuccess} />
      {unverifiedProgram ? (
        <SolanaRiskGateCard
          title={dict.solana.warnings.unverifiedProgramTitle}
          description={dict.solana.warnings.unverifiedProgramDescription}
          rows={[
            { label: dict.solana.program.programIdLabel, value: market.program },
            {
              label: dict.solana.warnings.unverifiedProgramCanonicalLabel,
              value:
                marketDeployment.programId ??
                dict.solana.warnings.unverifiedProgramNoCanonical,
            },
          ]}
          acknowledgement={{
            label: dict.solana.warnings.unverifiedProgramCheckbox,
            checked: unverifiedProgramAck,
            onChange: setUnverifiedProgramAck,
          }}
        />
      ) : null}
      {showUpgradeableProgramGate && immutability ? (
        <SolanaRiskGateCard
          title={dict.solana.warnings.upgradeableProgramTitle}
          description={dict.solana.warnings.upgradeableProgramDescription}
          rows={[
            {
              label: dict.solana.warnings.upgradeableProgramAuthorityLabel,
              value: immutability.upgradeAuthority,
            },
          ]}
          acknowledgement={{
            label: dict.solana.warnings.upgradeableProgramCheckbox,
            checked: upgradeableProgramAck,
            onChange: setUpgradeableProgramAck,
          }}
        />
      ) : null}
      {showUnverifiedPythGate && pythConfig ? (
        <SolanaRiskGateCard
          title={dict.solana.warnings.unverifiedPythTitle}
          description={dict.solana.warnings.unverifiedPythDescription}
          rows={[
            {
              label: dict.solana.warnings.unverifiedPythFeedIdLabel,
              value: pythConfig.feedId,
            },
          ]}
          acknowledgement={{
            label: dict.solana.warnings.unverifiedPythCheckbox,
            checked: unverifiedPythAck,
            onChange: setUnverifiedPythAck,
          }}
        />
      ) : null}
      <PostCreationCard
        marketKey={buildPostCreationSolanaKey(
          market.cluster,
          "core",
          market.program,
          market.market,
        )}
        shareQuery={
          buildSolanaDeepLinkQuery(market, {
            payload: shareablePayload,
            cid: market.cid ?? null,
          }) ?? ""
        }
      />
      <RoleContextBanner
        input={{
          kind: "core",
          status: roleStatus,
          connected: connected !== null,
          isMaker,
          isParticipant: claimRole === "taker",
          isDesignatedTaker:
            bet.taker !== SYS_PROGRAM_ID && connected !== null && connected === bet.taker,
          isDesignatedToOther:
            bet.taker !== SYS_PROGRAM_ID && (connected === null || connected !== bet.taker),
          isWitnessOrArbiter,
          isVoidOutcome: isResolved && bet.finalOutcome === "Void",
          alreadyClaimed: connectedAlreadyClaimed,
          claimablePayout: claimPayout,
          entryOpen: isOpen && !acceptDeadlinePassed,
          canResolveNow,
          canTimeoutVoid,
          stakeDisplay: formatStakeWithSymbol(bet.takerStake),
          payoutDisplay: isResolved
            ? claimPayout !== null
              ? formatStakeWithSymbol(claimPayout)
              : null
            : formatStakeWithSymbol(bet.makerStake + bet.takerStake),
        }}
        targetIds={{ resolve: SOLANA_RESOLUTION_ANCHOR }}
      />
    </SolanaDetailHero>
  );

  const activeSlip =
    isOpen || isLocked ? (
      <div id="market-slip" className="scroll-mt-24 space-y-6">
        <SolanaSlipCard
        title={dict.uiV2.betSlipTitle}
        badge={
          <StatusPill tone={SOLANA_STATUS_TONES[bet.status]}>{statusLabel}</StatusPill>
        }
      >
        <div className="space-y-4">
          <SolanaDuelTiles
            makerStake={bet.makerStake}
            takerStake={bet.takerStake}
            outcomeLabels={outcomeLabels}
            selected={isOpen && !isMaker ? 2 : connectedSide}
            formatStake={formatStakeWithSymbol}
          />
          <dl>
            <DataRow label={dict.uiV2.totalPotLabel}>
              <span title={potTitle}>{potValue}</span>
            </DataRow>
            {isOpen && !isMaker ? (
              <>
                <DataRow label={dict.solana.coreDetail.takerStakeLabel}>
                  <span title={bet.takerStake.toString()}>
                    {formatStakeWithSymbol(bet.takerStake)}
                  </span>
                </DataRow>
                <DataRow label={dict.v11.projectedNetProfitLabel}>
                  <span
                    title={bet.makerStake.toString()}
                    className="font-semibold text-[var(--yes-fg)]"
                  >
                    {`+${formatStakeWithSymbol(bet.makerStake)}`}
                  </span>
                </DataRow>
              </>
            ) : null}
          </dl>
        </div>

        {isOpen && !isMaker ? (
          <SolanaSlipSection
            title={dict.solana.coreDetail.acceptTitle}
            description={dict.solana.coreDetail.acceptDescription}
          >
            {!connected ? (
              <p className="text-sm text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
            ) : null}
            {acceptDeadlinePassed ? (
              <InlineAlert tone="warn">{dict.errors.solana.AcceptDeadlinePassed}</InlineAlert>
            ) : null}
            {designatedMismatch ? (
              <InlineAlert tone="warn">{dict.core.accept.designatedOnlyHint}</InlineAlert>
            ) : null}
            {takerInsufficientBalanceMessage ? (
              <InlineAlert tone="warn">{takerInsufficientBalanceMessage}</InlineAlert>
            ) : null}
            {isNativeMint ? (
              <SolanaToggleRow
                label={dict.v11.useNativeSolLabel}
                checked={acceptNativeSol}
                onChange={setAcceptNativeSol}
              />
            ) : null}
            <OutcomeReceiptPreview
              stake={bet.takerStake}
              totalPayoutOnWin={bet.makerStake + bet.takerStake}
              refundOnVoid={bet.takerStake}
              decimals={liveDecimals}
              symbol={collateralSymbol ?? ""}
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
              className={`${PRIMARY_BUTTON_CLASS} w-full py-3`}
            >
              {pendingAction === "accept" ? <Spinner /> : null}
              {dict.solana.coreDetail.acceptAction}
            </button>
            <ActionReasonHint
              reason={acceptDisabledReason?.reason}
              actionLabel={
                acceptDisabledReason?.showSwitch ? dict.wallet.switchNetwork : undefined
              }
              onAction={
                acceptDisabledReason?.showSwitch
                  ? () => setActiveCluster(market.cluster)
                  : undefined
              }
            />
          </SolanaSlipSection>
        ) : null}

        {isOpen && isMaker ? (
          <SolanaSlipSection
            title={dict.solana.coreDetail.cancelTitle}
            description={dict.solana.coreDetail.cancelDescription}
          >
            <SolanaRecipientField
              label={dict.solana.coreDetail.recipientLabel}
              hint={dict.solana.coreDetail.recipientHint}
              value={cancelRecipient.recipientTokenAccount}
              derivedAta={cancelRecipient.derivedAta}
              error={cancelRecipientCheck.error}
              onChange={cancelRecipient.setRecipientTokenAccount}
              onReset={cancelRecipient.resetRecipientToDerived}
            />
            {isNativeMint ? (
              <SolanaToggleRow
                label={dict.v11.unwrapWsolLabel}
                checked={effectiveCancelUnwrap}
                disabled={!cancelRecipientIsOwnWsolAta}
                onChange={setCancelUnwrapWsol}
              />
            ) : null}
            <button
              type="button"
              onClick={() => void handleCancel()}
              disabled={cancelDisabled}
              className={`${PRIMARY_BUTTON_CLASS} w-full py-3`}
            >
              {pendingAction === "cancel" ? <Spinner /> : null}
              {dict.solana.coreDetail.cancelAction}
            </button>
          </SolanaSlipSection>
        ) : null}

        {isLocked && resolveDeadlinePassed ? (
          <div id="market-timeout" className="scroll-mt-24">
            <SolanaSlipSection
              title={dict.solana.coreDetail.timeoutVoidTitle}
              description={dict.solana.coreDetail.timeoutVoidDescription}
            >
              {!connected ? (
                <p className="text-sm text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
              ) : null}
              <button
                type="button"
                onClick={() => void handleTimeoutVoid()}
                disabled={timeoutDisabled}
                className={`${PRIMARY_BUTTON_CLASS} w-full py-3`}
              >
                {pendingAction === "timeout" ? <Spinner /> : null}
                {dict.solana.coreDetail.timeoutVoidAction}
              </button>
            </SolanaSlipSection>
          </div>
        ) : null}
      </SolanaSlipCard>
      </div>
    ) : null;

  const main = (
    <>
      <SolanaMarketHeroCard
        kindLabel={dict.solana.program.kindCore}
        resolverLabel={resolverDisplayLabel}
        potLabel={dict.uiV2.totalPotLabel}
        potValue={potValue}
        potTitle={potTitle}
        odds={{
          sideAStake: bet.makerStake,
          sideBStake: bet.takerStake,
          sideALabel: outcomeLabels[0] ?? dict.solana.coreDetail.outcome1Label,
          sideBLabel: outcomeLabels[1] ?? dict.solana.coreDetail.outcome2Label,
          winningOutcome,
        }}
        lifecycle={{
          stage: isOpen ? 1 : isLocked ? 2 : 3,
          cancelledLabel: isCancelled ? statusLabel : null,
          createdDetail: formatUtcTimestamp(bet.createdAt),
          openDetail: isOpen
            ? acceptDeadlinePassed
              ? dict.uiV2.closedLabel
              : describeSolanaCountdown(dict.uiV2.closesIn, bet.acceptDeadline, clockNow)
            : null,
          lockedDetail: isLocked
            ? describeSolanaCountdown(dict.uiV2.expiresIn, bet.expiry, clockNow)
            : null,
          settledDetail: isResolved ? finalOutcomeLabel : null,
        }}
        stats={[
          {
            label: dict.solana.coreDetail.makerStakeLabel,
            value: formatStakeWithSymbol(bet.makerStake),
            title: bet.makerStake.toString(),
            detail: shortenAddress(bet.maker),
          },
          {
            label: dict.solana.coreDetail.takerStakeLabel,
            value: formatStakeWithSymbol(bet.takerStake),
            title: bet.takerStake.toString(),
            detail:
              bet.taker === SYS_PROGRAM_ID
                ? dict.core.openLinkLabel
                : shortenAddress(bet.taker),
          },
          {
            label: dict.solana.coreDetail.finalOutcomeLabel,
            value: isResolved ? finalOutcomeLabel : dict.common.none,
          },
          {
            label: dict.solana.coreDetail.acceptDeadlineLabel,
            value: formatUtcTimestamp(bet.acceptDeadline),
            title: bet.acceptDeadline.toString(),
          },
          {
            label: dict.solana.coreDetail.expiryLabel,
            value: formatUtcTimestamp(bet.expiry),
            title: bet.expiry.toString(),
          },
          {
            label: dict.solana.coreDetail.resolveDeadlineLabel,
            value: formatUtcTimestamp(bet.resolveDeadline),
            title: bet.resolveDeadline.toString(),
          },
        ]}
      />

      <TermsVerificationCard
        title={dict.solana.coreDetail.termsTitle}
        termsHash={bet.termsHash}
        status={termsVerification.status}
        envelope={termsVerification.envelope}
        recoverySource={recoverySource}
        hideOutcomes={bet.resolver.kind === "PythPrice"}
        showManualInput={showPayloadInput}
        manualPayload={userPayload}
        onManualPayloadChange={setUserPayload}
        onClearManualPayload={() => setUserPayload("")}
        payloadFieldLabel={dict.solana.coreDetail.manualPayloadLabel}
        companionUrl={companionUrl}
        canPublish={Boolean(effectivePayload) && termsVerification.status === "verified"}
        publishing={termsPublishBusy}
        publishMessage={termsPublishNotice}
        onPublish={handlePublishTerms}
      />

      <div id={SOLANA_RESOLUTION_ANCHOR} className="scroll-mt-28 space-y-6 empty:hidden">
        {optimisticResolver ? (
          <ResolutionRulesDisclosure collapsed={isOpen}>
            <SolanaOptimisticStudio
              cluster={market.cluster}
              programId={market.program}
              marketKind="Core"
              marketPda={market.market}
              marketVaultPda={bet.vault}
              maker={bet.maker}
              taker={bet.taker}
              createdSlot={bet.createdSlot}
              marketStatus={bet.status}
              mint={bet.mint}
              mintDecimals={liveDecimals}
              numOutcomes={2}
              outcomeLabels={outcomeLabels}
              observationStart={bet.lockedAt}
              expiry={bet.expiry}
              resolveDeadline={bet.resolveDeadline}
              config={optimisticResolver.config}
              writeAllowed={writeAllowed && !legacyProgram}
              onUpdated={refreshBet}
            />
          </ResolutionRulesDisclosure>
        ) : null}

        {isLocked &&
        (pythConfig !== null || multisigResolver !== null) &&
        clockNow !== null &&
        !resolveDeadlinePassed ? (
          <div className="space-y-3">
            <div>
              <h2 className="text-base font-semibold tracking-tight">
                {dict.solana.coreDetail.resolveTitle}
              </h2>
              <p className="mt-1 text-sm text-[var(--muted)]">
                {dict.solana.coreDetail.resolveDescription}
              </p>
            </div>
            {pythConfig !== null ? (
              <SolanaPythStudio
                programId={market.program}
                marketKind="Core"
                marketPda={market.market}
                observationStart={bet.lockedAt}
                expiry={bet.expiry}
                resolveDeadline={bet.resolveDeadline}
                config={pythConfig}
                outcomeLabels={{
                  outcome1: outcomeLabels[0] ?? dict.common.outcome,
                  outcome2: outcomeLabels[1] ?? dict.common.outcome,
                }}
                writeAllowed={writeAllowed}
                onResolved={refreshBet}
                cluster={market.cluster}
              />
            ) : multisigResolver !== null ? (
              <SolanaWitnessStudio
                programId={market.program}
                marketKind="Core"
                marketPda={market.market}
                createdSlot={bet.createdSlot}
                numOutcomes={2}
                expiry={bet.expiry}
                resolveDeadline={bet.resolveDeadline}
                resolver={multisigResolver}
                coreParticipants={{ maker: bet.maker, taker: bet.taker }}
                outcomeLabels={outcomeLabels}
                writeAllowed={writeAllowed}
                onResolved={refreshBet}
                cluster={market.cluster}
                marketStatus={bet.status}
              />
            ) : null}
          </div>
        ) : null}

        {(isResolved || isCancelled) && multisigResolver !== null ? (
          <SolanaWitnessStudio
            programId={market.program}
            marketKind="Core"
            marketPda={market.market}
            createdSlot={bet.createdSlot}
            numOutcomes={2}
            expiry={bet.expiry}
            resolveDeadline={bet.resolveDeadline}
            resolver={multisigResolver}
            coreParticipants={{ maker: bet.maker, taker: bet.taker }}
            outcomeLabels={outcomeLabels}
            writeAllowed={writeAllowed}
            onResolved={refreshBet}
            cluster={market.cluster}
            marketStatus={bet.status}
          />
        ) : null}

        {isLocked ? (
          <Card
            title={dict.solana.coreDetail.mutualTitle}
            description={dict.solana.coreDetail.mutualDescription}
          >
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={dict.solana.coreDetail.mutualOutcomeLabel}>
                  <select
                    value={mutualOutcome}
                    onChange={(event) => setMutualOutcome(Number(event.target.value))}
                    className={INPUT_CLASS}
                  >
                    <option value={0}>{dict.solana.coreDetail.outcomes.Void}</option>
                    <option value={1}>{dict.solana.coreDetail.outcomes.MakerWins}</option>
                    <option value={2}>{dict.solana.coreDetail.outcomes.TakerWins}</option>
                  </select>
                </Field>
                <DeadlineInput
                  label={dict.solana.coreDetail.mutualDeadlineLabel}
                  value={mutualDeadline}
                  onChange={setMutualDeadline}
                  error={
                    mutualDeadlineExpired ? dict.errors.solana.SignatureExpired : undefined
                  }
                />
              </div>

              <dl>
                <DataRow
                  label={`${dict.solana.coreDetail.makerLabel} · ${dict.solana.coreDetail.mutualOutcomeLabel}`}
                >
                  {formatMutualOutcome(bet.makerMutualOutcome)}
                </DataRow>
                <DataRow
                  label={`${dict.solana.coreDetail.takerLabel} · ${dict.solana.coreDetail.mutualOutcomeLabel}`}
                >
                  {formatMutualOutcome(bet.takerMutualOutcome)}
                </DataRow>
              </dl>

              <div className={SOLANA_PANEL_CLASS}>
                <p className="text-sm font-semibold">
                  {dict.solana.coreDetail.mutualApproveAction}
                </p>
                <p className="text-xs text-[var(--muted)]">
                  {dict.solana.coreDetail.mutualApproveHint}
                </p>
                <button
                  type="button"
                  onClick={() => void handleApproveMutual()}
                  disabled={approveMutualDisabled}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {pendingAction === "approve-mutual" ? <Spinner /> : null}
                  {dict.solana.coreDetail.mutualApproveAction}
                </button>
              </div>

              <div className={SOLANA_PANEL_CLASS}>
                <button
                  type="button"
                  onClick={() => void handleSignMutual()}
                  disabled={signMutualDisabled}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {mutualSigning ? <Spinner /> : null}
                  {dict.solana.coreDetail.mutualSignAction}
                </button>

                {mutualMessage ? (
                  <div className="space-y-1">
                    <p className="text-[13px] font-medium">
                      {dict.solana.coreDetail.mutualMessageLabel}
                    </p>
                    <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] p-3 font-mono-tabular text-[11px]">
                      {mutualMessage}
                    </pre>
                  </div>
                ) : null}

                {signedTicketJson ? (
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-[13px] font-medium">
                        {dict.solana.coreDetail.mutualTicketLabel}
                      </p>
                      <CopyButton
                        value={signedTicketJson}
                        className={SMALL_BUTTON_CLASS}
                      />
                    </div>
                    <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] p-3 font-mono-tabular text-[11px]">
                      {signedTicketJson}
                    </pre>
                  </div>
                ) : null}

                <Field label={dict.solana.coreDetail.mutualTicketLabel}>
                  <textarea
                    value={mutualTicketText}
                    onChange={(event) => setMutualTicketText(event.target.value)}
                    spellCheck={false}
                    rows={3}
                    className={`${INPUT_CLASS} font-mono-tabular`}
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleImportTickets}
                    disabled={mutualTicketText.trim() === ""}
                    className={SECONDARY_BUTTON_CLASS}
                  >
                    {dict.solana.coreDetail.mutualImportAction}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleMutualResolve()}
                    disabled={submitMutualDisabled}
                    className={PRIMARY_BUTTON_CLASS}
                  >
                    {pendingAction === "mutual" ? <Spinner /> : null}
                    {dict.solana.coreDetail.mutualSubmitAction}
                  </button>
                </div>
                {ticketError ? <InlineAlert tone="plain">{ticketError}</InlineAlert> : null}
                <div className="space-y-3 rounded-xl border border-dashed border-[var(--border)] p-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handlePublishMutualTicket()}
                      disabled={
                        relayBusy ||
                        companionUrl === null ||
                        (signedTicketJson === null &&
                          makerTicket === null &&
                          takerTicket === null)
                      }
                      className={SECONDARY_BUTTON_CLASS}
                    >
                      {relayBusy ? <Spinner /> : null}
                      {dict.v11.publishToRelayAction}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleFetchMutualTickets()}
                      disabled={relayBusy || companionUrl === null}
                      className={SECONDARY_BUTTON_CLASS}
                    >
                      {dict.v11.fetchFromRelayAction}
                    </button>
                  </div>
                  {relayNotice ? (
                    <InlineAlert tone="plain">{relayNotice}</InlineAlert>
                  ) : null}
                  {relayError ? (
                    <InlineAlert tone="plain">{relayError}</InlineAlert>
                  ) : null}
                </div>
                <dl>
                  <DataRow label={dict.solana.coreDetail.makerLabel}>
                    {makerTicketValid
                      ? makerTicket?.signer ?? dict.common.none
                      : dict.common.none}
                  </DataRow>
                  <DataRow label={dict.solana.coreDetail.takerLabel}>
                    {takerTicketValid
                      ? takerTicket?.signer ?? dict.common.none
                      : dict.common.none}
                  </DataRow>
                </dl>
              </div>
            </div>
          </Card>
        ) : null}
      </div>

      <div id="market-share" className="scroll-mt-24">
        <SolanaShareCard
          market={market}
          payload={shareablePayload}
          companionUrl={companionUrl}
          liveStatus={liveSync.status}
        />
      </div>

      <SolanaProvenanceCard
        market={market}
        vault={bet.vault}
        mint={bet.mint}
        createdSlot={bet.createdSlot}
        seed={bet.betSeed}
      >
        <DataRow label={dict.solana.coreDetail.makerLabel}>{bet.maker}</DataRow>
        <DataRow label={dict.solana.coreDetail.takerLabel}>
          {bet.taker === SYS_PROGRAM_ID ? dict.core.openLinkLabel : bet.taker}
        </DataRow>
        <DataRow label={dict.solana.coreDetail.resolverLabel}>
          {`${resolverDisplayLabel} (${bet.resolver.kind})`}
        </DataRow>
        <DataRow label={dict.solana.coreDetail.outcome1Label}>{outcomeLabels[0]}</DataRow>
        <DataRow label={dict.solana.coreDetail.outcome2Label}>{outcomeLabels[1]}</DataRow>
      </SolanaProvenanceCard>
    </>
  );

  const postResolutionSlip =
    isResolved || showCloseBet ? (
      <div id="market-claim" className="scroll-mt-24 space-y-6">
        <SolanaSlipCard
          title={dict.uiV2.settlementSlipTitle}
          badge={
            isResolved ? <StatusPill>{finalOutcomeLabel}</StatusPill> : null
          }
        >
        {isResolved ? (
          <SolanaSlipSection
            title={dict.solana.coreDetail.claimTitle}
            description={dict.solana.coreDetail.claimDescription}
          >
            <SolanaPayoutHighlight
              label={dict.core.claim.payoutLabel}
              value={
                claimPayout !== null && claimPayout > 0n
                  ? formatStakeWithSymbol(claimPayout)
                  : dict.common.none
              }
              title={claimPayout !== null ? claimPayout.toString() : undefined}
              positive={claimPayout !== null && claimPayout > 0n && !connectedAlreadyClaimed}
            />
            {connectedAlreadyClaimed ? (
              <InlineAlert tone="plain">{dict.errors.solana.AlreadyClaimed}</InlineAlert>
            ) : null}
            {connected !== null &&
            !connectedAlreadyClaimed &&
            (claimRole === null || claimPayout === 0n) ? (
              <InlineAlert tone="plain">{dict.errors.solana.NothingToClaim}</InlineAlert>
            ) : null}
            <SolanaRecipientField
              label={dict.solana.coreDetail.recipientLabel}
              hint={dict.solana.coreDetail.recipientHint}
              value={claimRecipient.recipientTokenAccount}
              derivedAta={claimRecipient.derivedAta}
              error={claimRecipientCheck.error}
              onChange={claimRecipient.setRecipientTokenAccount}
              onReset={claimRecipient.resetRecipientToDerived}
            />
            {isNativeMint ? (
              <SolanaToggleRow
                label={dict.v11.unwrapWsolLabel}
                checked={effectiveClaimUnwrap}
                disabled={!claimRecipientIsOwnWsolAta}
                onChange={setClaimUnwrapWsol}
              />
            ) : null}
            {!connected ? (
              <p className="text-sm text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
            ) : null}
            <button
              type="button"
              onClick={() => void handleClaim()}
              disabled={claimDisabled}
              className={`${PRIMARY_BUTTON_CLASS} w-full py-3`}
            >
              {pendingAction === "claim" ? <Spinner /> : null}
              {dict.solana.coreDetail.claimAction}
            </button>
            <ActionReasonHint
              reason={claimDisabledReason?.reason}
              actionLabel={
                claimDisabledReason?.showSwitch ? dict.wallet.switchNetwork : undefined
              }
              onAction={
                claimDisabledReason?.showSwitch
                  ? () => setActiveCluster(market.cluster)
                  : undefined
              }
            />
          </SolanaSlipSection>
        ) : null}

        {showCloseBet ? (
          <CoreCloseBetSection
            market={market}
            bet={bet}
            writeAllowed={writeAllowed}
            onClosed={refreshBet}
          />
        ) : null}
      </SolanaSlipCard>
      </div>
    ) : null;

  return (
    <StickyBetSlipLayout
      hero={hero}
      activeSlip={activeSlip}
      main={main}
      postResolutionSlip={postResolutionSlip}
    />
  );
}

function CoreCloseBetSection({
  market,
  bet,
  writeAllowed,
  onClosed,
}: {
  market: ParsedSolanaMarketQuery;
  bet: BetAccountData;
  writeAllowed: boolean;
  onClosed: () => void;
}) {
  const { dict } = useI18n();
  const { rpc, submitInstructions, solanaWallet } = useSolana();
  const connectedRaw =
    typeof solanaWallet?.publicKey === "string" ? solanaWallet.publicKey : null;
  const connected = connectedRaw !== null ? parseSolanaPubkey(connectedRaw) : null;

  const [destinationInput, setDestinationInput] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const destinationValue =
    destinationInput.trim() !== "" ? destinationInput.trim() : (connected ?? "");
  const parsedDestination = parseSolanaPubkey(destinationValue);
  const destinationError =
    destinationValue.trim() !== "" && parsedDestination === null
      ? dict.solana.tx.invalidPubkey
      : null;
  const destinationInvalid =
    parsedDestination === null ||
    parsedDestination === market.market ||
    parsedDestination === bet.vault;
  const disabled =
    !writeAllowed || connected === null || pending || destinationInvalid;

  const handleCloseBet = async () => {
    setError(null);
    setSuccess(null);
    if (disabled || connected === null || parsedDestination === null) return;
    setPending(true);
    try {
      if (typeof submitInstructions !== "function") {
        throw new Error(dict.solana.tx.notConnected);
      }
      const instructions = await buildMainMarketCloseInstructions({
        rpc,
        programId: market.program,
        kind: "core",
        marketPda: market.market,
        mint: bet.mint,
        signer: connected,
        destinationLamports: parsedDestination,
        optimisticStatePda:
          bet.resolver.kind === "OptimisticBond"
            ? deriveOptimisticStatePda(market.program, market.market)
            : undefined,
      });
      await submitInstructions(instructions, { cluster: market.cluster });
      setSuccess(dict.rentReclaim.success);
      onClosed();
    } catch (closeError) {
      setError(describeCoreError(closeError, dict, market.program));
    } finally {
      setPending(false);
    }
  };

  return (
    <SolanaSlipSection
      title={dict.rentReclaim.title}
      description={dict.rentReclaim.description}
    >
      <SolanaRentCallout lamports={estimateMarketCloseLamports(BET_ACCOUNT_LEN)} />
      <SolanaLamportDestinationField
        value={destinationValue}
        error={destinationError}
        onChange={setDestinationInput}
      />
      <button
        type="button"
        onClick={() => void handleCloseBet()}
        disabled={disabled}
        className={`${SECONDARY_BUTTON_CLASS} w-full`}
      >
        {pending ? <Spinner /> : null}
        {dict.rentReclaim.closeBet}
      </button>
      <SolanaActionFeedback error={error} success={success} />
    </SolanaSlipSection>
  );
}

function SolanaCoreTombstoneView({
  market,
  tombstone,
}: {
  market: ParsedSolanaMarketQuery;
  tombstone: SolanaMarketTombstone;
}) {
  const { dict } = useI18n();
  const { companionUrl } = useRuntimeEndpoints();
  const {
    rpc,
    submitInstructions,
    solanaWallet,
    activeCluster,
    resolvedSolanaDeployment,
    resolveDeploymentForCluster,
    programImmutability,
    programImmutabilityByKey,
  } = useSolana();
  const connectedRaw =
    typeof solanaWallet?.publicKey === "string" ? solanaWallet.publicKey : null;
  const connected = useMemo(
    () => (connectedRaw !== null ? parseSolanaPubkey(connectedRaw) : null),
    [connectedRaw],
  );
  const deployment =
    typeof resolveDeploymentForCluster === "function"
      ? resolveDeploymentForCluster(market.cluster)
      : resolvedSolanaDeployment ?? null;
  const writeAllowed = computeSolanaMarketWriteAllowed({
    cluster: market.cluster,
    program: market.program,
    activeCluster,
    deployment,
    immutability: programImmutability ?? null,
    immutabilityByKey: programImmutabilityByKey,
  });

  const [loadingTallies, setLoadingTallies] = useState(false);
  const [talliesError, setTalliesError] = useState<string | null>(null);
  const [voteTallies, setVoteTallies] = useState<
    Array<{ address: string; outcome: number }>
  >([]);
  const [optimisticTallies, setOptimisticTallies] = useState<
    Array<{ address: string; rulingOutcome: number; refundBothBonds: boolean }>
  >([]);
  const [closingKey, setClosingKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const marketKey = (() => {
    try {
      return buildSolanaTicketMarketKey(
        market.cluster,
        market.program,
        market.market,
      );
    } catch {
      return null;
    }
  })();
  const liveSync = useSolanaLiveSync({
    companionUrl,
    marketKey,
    cluster: market.cluster,
    onRefresh: () => setRefreshKey((value) => value + 1),
  });

  useEffect(() => {
    let cancelled = false;
    if (connected === null) {
      setVoteTallies([]);
      setOptimisticTallies([]);
      return () => {
        cancelled = true;
      };
    }
    if (typeof rpc.listUserPositionsAndDuties !== "function") {
      setVoteTallies([]);
      setOptimisticTallies([]);
      return () => {
        cancelled = true;
      };
    }
    setLoadingTallies(true);
    setTalliesError(null);
    void (async () => {
      try {
        const duties = await rpc.listUserPositionsAndDuties(
          market.program,
          connected,
        );
        if (cancelled) return;
        setVoteTallies(
          (duties.voteTallies ?? [])
            .filter(
              (entry) =>
                entry.account.market === market.market &&
                entry.account.payer === connected,
            )
            .map((entry) => ({
              address: entry.address,
              outcome: entry.account.outcome,
            })),
        );
        setOptimisticTallies(
          (duties.optimisticTallies ?? [])
            .filter(
              (entry) =>
                entry.account.market === market.market &&
                entry.account.payer === connected,
            )
            .map((entry) => ({
              address: entry.address,
              rulingOutcome: entry.account.rulingOutcome,
              refundBothBonds: entry.account.refundBothBonds,
            })),
        );
      } catch (error) {
        if (!cancelled) {
          setTalliesError(describeCoreError(error, dict, market.program));
        }
      } finally {
        if (!cancelled) setLoadingTallies(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connected, refreshKey, market.program, market.market, rpc, dict]);

  const handleCloseVoteTally = async (tallyAddress: string) => {
    if (!writeAllowed || connected === null) return;
    setActionError(null);
    setActionSuccess(null);
    setClosingKey(tallyAddress);
    try {
      if (typeof submitInstructions !== "function") {
        throw new Error(dict.solana.tx.notConnected);
      }
      await submitInstructions(
        [
          buildCloseVoteTallyInstruction({
            programId: market.program,
            payer: connected,
            marketPda: market.market,
            tallyPda: tallyAddress,
            destinationLamports: connected,
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.rentReclaim.success);
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setActionError(describeCoreError(error, dict, market.program));
    } finally {
      setClosingKey(null);
    }
  };

  const handleCloseOptimisticTally = async (
    tallyAddress: string,
    rulingOutcome: number,
    refundBothBonds: boolean,
  ) => {
    if (!writeAllowed || connected === null) return;
    setActionError(null);
    setActionSuccess(null);
    setClosingKey(tallyAddress);
    try {
      if (typeof submitInstructions !== "function") {
        throw new Error(dict.solana.tx.notConnected);
      }
      await submitInstructions(
        [
          buildCloseOptimisticTallyInstruction({
            programId: market.program,
            payer: connected,
            marketPda: market.market,
            optimisticTallyPda: tallyAddress,
            destinationLamports: connected,
            args: {
              marketKind: "Core",
              rulingOutcome,
              refundBothBonds,
            },
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.rentReclaim.success);
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setActionError(describeCoreError(error, dict, market.program));
    } finally {
      setClosingKey(null);
    }
  };

  return (
    <SolanaTombstoneShell
      title={dict.solana.coreDetail.title}
      market={market}
      kindLabel={
        tombstone.kindName === "core"
          ? dict.solana.program.kindCore
          : tombstone.kindName === "pool"
            ? dict.solana.program.kindPool
            : dict.nav.orderDesk
      }
      liveStatus={liveSync.status}
      companionUrl={companionUrl}
      connected={connected !== null}
      actionError={actionError}
      actionSuccess={actionSuccess}
    >
      <Card title={dict.rentReclaim.title}>
        <div className="space-y-3">
          {loadingTallies ? (
            <p className="flex items-center gap-2 text-sm text-[var(--muted)]">
              <Spinner />
              {dict.common.loading}
            </p>
          ) : null}
          {talliesError ? <InlineAlert tone="strong">{talliesError}</InlineAlert> : null}
          {!loadingTallies && voteTallies.length === 0 && optimisticTallies.length === 0 ? (
            <p className="text-sm text-[var(--muted)]">{dict.common.none}</p>
          ) : null}
          {voteTallies.map((tally) => (
            <SolanaTallyCloseRow
              key={tally.address}
              label={`${tally.address} · #${tally.outcome}`}
              actionLabel={dict.solana.witness.closeTallyAction}
              pending={closingKey === tally.address}
              disabled={!writeAllowed || closingKey !== null}
              onClose={() => void handleCloseVoteTally(tally.address)}
            />
          ))}
          {optimisticTallies.map((tally) => (
            <SolanaTallyCloseRow
              key={tally.address}
              label={`${tally.address} · ${tally.rulingOutcome} · ${
                tally.refundBothBonds ? "refund" : "winner"
              }`}
              actionLabel={dict.solana.witness.closeTallyAction}
              pending={closingKey === tally.address}
              disabled={!writeAllowed || closingKey !== null}
              onClose={() =>
                void handleCloseOptimisticTally(
                  tally.address,
                  tally.rulingOutcome,
                  tally.refundBothBonds,
                )
              }
            />
          ))}
        </div>
      </Card>
    </SolanaTombstoneShell>
  );
}
