"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  PYTH_SOLANA_RECEIVER_PROGRAM_ID,
  classifyPythFeed,
  getSolanaRpcUrl,
  resolveSolanaDeployment,
  verifySolanaProgram,
  type SolanaCluster,
} from "../../config/solana";
import { formatTemplate, type TranslationDictionary } from "../../i18n";
import {
  buildSolanaMarketQuery,
  formatPythPrice,
  solanaMarketStorageKey,
  verifyTermsPayload,
  type ParsedSolanaMarketQuery,
} from "../../lib/links";
import { formatTokenAmount, parseTokenAmount } from "../../lib/math";
import { computeOrderOutcomeReceiptMath } from "../../lib/fiat-reference";
import { isAddressInList } from "../../lib/market-role";
import { buildPostCreationSolanaKey } from "../../lib/post-creation";
import {
  cacheVerifiedTermsPayload,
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
  ORDER_ACCOUNT_LEN,
  ORDER_FILL_ACCOUNT_LEN,
  SYS_PROGRAM_ID,
  SolanaBlockhashExpiredError,
  SolanaRpcClient,
  assembleTransactionWithOptionalEd25519,
  buildCancelOrderInstruction,
  buildClaimOrderInstruction,
  buildCloseOrderFillInstruction,
  buildCloseOptimisticTallyInstruction,
  buildCloseVoteTallyInstruction,
  buildEd25519VerifyInstruction,
  buildFillOrderInstruction,
  buildResolveOrderInstruction,
  buildTriggerTimeoutVoidOrderInstruction,
  buildVoidUnmatchedOrderInstruction,
  buildWithdrawUnmatchedOrderInstruction,
  computeSolanaOrderFillerPayout,
  computeSolanaOrderMakerPayout,
  decodePriceUpdateV2,
  decodeSolanaOpenBetError,
  deriveAssociatedTokenAddress,
  deriveOptimisticStatePda,
  deriveOrderAuthPda,
  deriveOrderFillPda,
  deriveOrderVaultPda,
  encodeBase58,
  formatSolanaOrderInviteMessage,
  isNativeSolMint,
  isValidExpiryCrossingAnchor,
  isTouchConditionMet,
  parseSolanaOrderInviteTicket,
  parseSolanaPubkey,
  planWsolClaimInstructions,
  planWsolFundingInstructions,
  priceUpdateVerificationTag,
  resolveExpiryOutcome,
  serializeSolanaOrderInviteTicket,
  verifySolanaOffchainSignature,
  verifySolanaOrderInviteTicket,
  type OptimisticStateAccountData,
  type OrderAccountData,
  type OrderFillAccountData,
  type PriceUpdateV2Data,
  type PythConfig,
  type ResolverSpec,
  type SolanaInstruction,
  type SolanaOrderInviteTicket,
} from "../../solana/index";
import {
  discoverOnChainPythPriceUpdates,
  selectBestPythAccountForMarket,
  type PythAccountSelectionCriteria,
} from "../../solana/hermes";
import type { SolanaMarketTombstone } from "../../solana/rpc";
import {
  formatUtcTimestamp,
  parseDateTimeLocalToTimestamp,
  shouldShowManualPayloadInput,
  timestampToDateTimeLocal,
} from "../guards";
import { useI18n } from "../Providers";
import { NotifyBell } from "../NotifyBell";
import { useRuntimeEndpoints } from "../runtime-settings";
import {
  ActionReasonHint,
  OutcomeReceiptPreview,
  PostCreationCard,
  ResolutionRulesDisclosure,
  RoleContextBanner,
  SlippageSimulatorCard,
  StickyBetSlipLayout,
  TermsVerificationCard,
  TxStepProgress,
  buildFundingTxSteps,
  formatShortfallReason,
} from "../shared";
import { formatOrderPotLabel } from "../shared/MarketSummaryCard";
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
  buildShareUrl,
} from "../ui";
import {
  SOLANA_RESOLUTION_ANCHOR,
  SOLANA_STATUS_TONES,
  SolanaActionFeedback,
  SolanaChallengeBanners,
  SolanaClusterMismatchAlert,
  SolanaDetailHero,
  SolanaDuelTiles,
  SolanaLamportDestinationField,
  SolanaMarketHeroCard,
  SolanaPayoutHighlight,
  SolanaProvenanceCard,
  SolanaRecipientField,
  SolanaRentCallout,
  SolanaRiskGateCard,
  SolanaShareCard,
  SolanaSlipCard,
  SolanaSlipSection,
  SolanaTallyCloseRow,
  SolanaTombstoneShell,
  describeSolanaCountdown,
  estimateMarketCloseLamports,
  rentExemptLamports,
  resolveSolanaCollateral,
} from "./SolanaCoreBetDetail";
import { SolanaOptimisticStudio } from "./SolanaOptimisticStudio";
import { isValidPythPriceUpdateForConfig } from "./SolanaPythStudio";
import * as SolanaProviderModule from "./SolanaProvider";
import { useSolana } from "./SolanaProvider";
import {
  SOLANA_PANEL_CLASS,
  SolanaToggleRow,
  SolanaWitnessStudio,
} from "./SolanaWitnessStudio";
import {
  buildMainMarketCloseInstructions,
  buildSolanaOutcomeLabels,
  canWriteAgainstSolanaMarket,
  computeOrderMatchedSlice,
  computeSolanaMarketWriteAllowed,
  createSolanaRecipientAtaState,
  isLegacyMarketProgram,
  isOrderCloseSettled,
  isOrderFillClosable,
  preValidateSolanaOrderInvite,
  readWsolFundingContext,
  reduceSolanaRecipientAtaState,
  selectSplFundingTokenAccount,
  useSolanaLiveSync,
  useSplMintState,
  type SolanaOrderInvitePrecheckFailureCode,
  type SolanaRecipientAtaState,
} from "./solana-view-helpers";

const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_INT64 = (1n << 63n) - 1n;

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

function describeError(
  error: unknown,
  dict: TranslationDictionary,
  programId?: string | null,
): string {
  if (error instanceof SolanaBlockhashExpiredError) {
    return dict.solana.tx.blockhashExpired;
  }
  return decodeSolanaOpenBetError(error, dict, programId ?? undefined);
}

function orderStatusLabel(status: OrderAccountData["status"], dict: TranslationDictionary): string {
  const key =
    status === "Open"
      ? "OPEN"
      : status === "Cancelled"
        ? "CANCELLED"
        : "RESOLVED";
  return dict.order.status[key] ?? dict.common.unknown;
}

function resolverDisplayLabel(
  resolver: ResolverSpec,
  dict: TranslationDictionary,
): string {
  if (resolver.kind === "SocialMultisigInline") return dict.solana.witness.inlineTitle;
  if (resolver.kind === "SocialMultisigSet") return dict.solana.witness.setTitle;
  if (resolver.kind === "OptimisticBond") return dict.resolvers.optimisticBond.title;
  return dict.solana.pyth.title;
}

function invitePrecheckMessage(
  code: SolanaOrderInvitePrecheckFailureCode,
  dict: TranslationDictionary,
): string | null {
  switch (code) {
    case "missing-wallet":
      return dict.solana.tx.notConnected;
    case "missing-invite":
      return dict.order.inviteRequiredNotice;
    case "wrong-filler":
    case "invalid-signature":
      return dict.order.inviteInvalid;
    case "invalid-deadline":
      return dict.common.invalidInput;
    case "loading-time":
      return dict.common.loading;
    case "expired":
      return dict.errors.solana.SignatureExpired;
    default:
      return null;
  }
}

interface OrderPythResolutionProps {
  programId: string;
  orderPda: string;
  observationStart: bigint;
  expiry: bigint;
  resolveDeadline: bigint;
  config: PythConfig;
  outcomeLabels: readonly string[];
  writeAllowed: boolean;
  onResolved: () => void | Promise<void>;
  cluster: SolanaCluster;
  clockNow: bigint | null;
}

type InspectedOrderPriceUpdate = PriceUpdateV2Data & {
  __inspectedAccount?: string;
};

function OrderPythResolution({
  programId,
  orderPda,
  observationStart,
  expiry,
  resolveDeadline,
  config,
  outcomeLabels,
  writeAllowed,
  onResolved,
  cluster,
  clockNow,
}: OrderPythResolutionProps) {
  const { dict } = useI18n();
  const solana = useSolana();
  const { rpc, submitInstructions, solanaWallet, activeCluster } = solana;
  const clusterRpc =
    typeof solana.getRpcForCluster === "function"
      ? solana.getRpcForCluster(cluster)
      : cluster === activeCluster
        ? rpc
        : new SolanaRpcClient({ url: getSolanaRpcUrl(cluster) });
  const connectedRaw = solanaWallet?.publicKey ?? null;
  const connected = useMemo(
    () => (typeof connectedRaw === "string" ? parseSolanaPubkey(connectedRaw) : null),
    [connectedRaw],
  );

  const [priceUpdateAccount, setPriceUpdateAccount] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspected, setInspected] = useState<InspectedOrderPriceUpdate | null>(null);
  const [isTouchClaim, setIsTouchClaim] = useState(true);
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [txError, setTxError] = useState<string | null>(null);
  const [txSuccess, setTxSuccess] = useState(false);

  const parsedAccount = parseSolanaPubkey(priceUpdateAccount);
  const inspectedMatchesAccount =
    inspected !== null &&
    (inspected.__inspectedAccount === undefined ||
      (parsedAccount !== null && inspected.__inspectedAccount === parsedAccount));
  const activeInspected = inspected !== null && inspectedMatchesAccount ? inspected : null;
  const isTouchMode = config.mode === "TouchGte" || config.mode === "TouchLte";
  const isExpiryMode = !isTouchMode;
  const isNoTouchMode = isTouchMode && !isTouchClaim;
  const expiryStalenessValid =
    !isExpiryMode || expiry + config.maxStaleness <= MAX_INT64;
  const inspectedExpo = activeInspected?.expo ?? null;
  const inspectedValid =
    activeInspected !== null &&
    typeof inspectedExpo === "number" &&
    Number.isInteger(inspectedExpo) &&
    isValidPythPriceUpdateForConfig(activeInspected, config);
  const expiryNotReached =
    isExpiryMode && clockNow !== null && clockNow < expiry;
  const deadlinePassed = clockNow !== null && clockNow > resolveDeadline;
  const crossValid =
    activeInspected !== null && inspectedValid && isExpiryMode && expiryStalenessValid
      ? isValidExpiryCrossingAnchor({
          prevPublishTime: activeInspected.prevPublishTime,
          publishTime: activeInspected.publishTime,
          expiry,
          maxStaleness: config.maxStaleness,
        })
      : false;
  const touchWindowValid =
    activeInspected !== null &&
    inspectedValid &&
    isTouchMode &&
    activeInspected.publishTime >= observationStart &&
    activeInspected.publishTime <= expiry;
  const touchConditionMet =
    activeInspected !== null && inspectedValid && isTouchMode
      ? isTouchConditionMet(config.mode, activeInspected.price, config.targetPrice)
      : false;
  const touchWindowConfigValid =
    config.touchChallengeWindow >= 0n && config.touchChallengeWindow <= MAX_INT64;
  const challengeEnd = expiry + config.touchChallengeWindow;
  const noTouchReady =
    isNoTouchMode &&
    touchWindowConfigValid &&
    clockNow !== null &&
    clockNow >= observationStart &&
    clockNow >= expiry &&
    clockNow >= challengeEnd &&
    clockNow <= resolveDeadline;
  const proofValidForMode = isNoTouchMode
    ? true
    : activeInspected !== null &&
      inspectedValid &&
      parsedAccount !== null &&
      (isExpiryMode ? crossValid : touchWindowValid && touchConditionMet);
  const canSubmit =
    writeAllowed &&
    connected !== null &&
    !submitting &&
    clockNow !== null &&
    clockNow >= observationStart &&
    clockNow <= resolveDeadline &&
    (isNoTouchMode ? noTouchReady : proofValidForMode && !expiryNotReached && !deadlinePassed);

  const handleInspect = async () => {
    setInspectError(null);
    setTxError(null);
    setTxSuccess(false);
    const targetAccount = parseSolanaPubkey(priceUpdateAccount);
    if (targetAccount === null) {
      setInspected(null);
      setInspectError(dict.solana.tx.invalidPubkey);
      return;
    }
    setInspecting(true);
    try {
      const info = await clusterRpc.getAccountInfo(targetAccount);
      if (
        info === null ||
        info.owner !== PYTH_SOLANA_RECEIVER_PROGRAM_ID ||
        priceUpdateVerificationTag(info.data) !== "Full"
      ) {
        setInspected(null);
        setInspectError(dict.solana.pyth.preflightError);
        return;
      }
      const decoded = decodePriceUpdateV2(info.data);
      if (!isValidPythPriceUpdateForConfig(decoded, config)) {
        setInspected(null);
        setInspectError(dict.errors.solana.InvalidPythAccount);
        return;
      }
      setInspected({ ...decoded, __inspectedAccount: targetAccount });
    } catch {
      setInspected(null);
      setInspectError(dict.solana.pyth.preflightError);
    } finally {
      setInspecting(false);
    }
  };

  const handleDiscover = async () => {
    setDiscoverError(null);
    setInspectError(null);
    setTxError(null);
    setTxSuccess(false);
    setDiscovering(true);
    try {
      const hints = priceUpdateAccount.trim() ? [priceUpdateAccount] : [];
      const result = await discoverOnChainPythPriceUpdates(clusterRpc, config.feedId, {
        hints,
      });
      const criteria: PythAccountSelectionCriteria = isTouchMode
        ? {
            purpose: "touch",
            feedId: config.feedId,
            expectedExpo: config.expectedExpo,
            maxConf: config.maxConf,
            targetPrice: config.targetPrice,
            mode: config.mode,
            observationStart,
            expiry,
          }
        : {
            purpose: "expiry",
            feedId: config.feedId,
            expectedExpo: config.expectedExpo,
            maxConf: config.maxConf,
            expiry,
            maxStaleness: config.maxStaleness,
          };
      let best = selectBestPythAccountForMarket(result.accounts, criteria);
      if (best === null) {
        best = selectBestPythAccountForMarket(result.accounts, {
          purpose: "creation",
          feedId: config.feedId,
          expectedExpo: config.expectedExpo,
          maxConf: config.maxConf,
          ...(clockNow !== null
            ? { now: clockNow, maxStaleness: config.maxStaleness }
            : {}),
        });
      }
      if (best === null) {
        setDiscoverError(dict.v11.noMatchingOnChainPyth);
        return;
      }
      const decoded = best.decoded;
      if (!isValidPythPriceUpdateForConfig(decoded, config)) {
        setInspected(null);
        setInspectError(dict.errors.solana.InvalidPythAccount);
        return;
      }
      setPriceUpdateAccount(best.address);
      setInspected({ ...decoded, __inspectedAccount: best.address });
    } catch {
      setDiscoverError(dict.v11.noMatchingOnChainPyth);
    } finally {
      setDiscovering(false);
    }
  };

  const handleSubmit = async () => {
    setTxError(null);
    setTxSuccess(false);
    if (!canSubmit || connected === null || clockNow === null) return;
    const proofAccount = isNoTouchMode
      ? parseSolanaPubkey(priceUpdateAccount) ?? orderPda
      : parsedAccount;
    if (proofAccount === null) return;
    const outcomeOrFlag = isExpiryMode ? 0 : isTouchClaim ? 1 : 0;
    setSubmitting(true);
    try {
      await submitInstructions(
        [
          buildResolveOrderInstruction({
            programId,
            orderPda,
            proofAccount,
            args: { outcomeOrFlag },
          }),
        ],
        { cluster },
      );
      setTxSuccess(true);
      await onResolved();
    } catch (error) {
      setTxError(describeError(error, dict, programId));
    } finally {
      setSubmitting(false);
    }
  };

  const feedClassification = classifyPythFeed(config.feedId);
  const predictedOutcome =
    activeInspected !== null &&
    inspectedValid &&
    isExpiryMode &&
    expiryStalenessValid
      ? resolveExpiryOutcome(config.mode, activeInspected.price, config.targetPrice)
      : null;
  const predictedLabel =
    predictedOutcome === 1
      ? outcomeLabels[0] ?? dict.solana.coreDetail.outcome1Label
      : predictedOutcome === 2
        ? outcomeLabels[1] ?? dict.solana.coreDetail.outcome2Label
        : null;

  return (
    <Card
      title={dict.solana.pyth.title}
      description={dict.solana.pyth.description}
      badge={
        <StatusPill tone={feedClassification.verified ? "yes" : "warn"}>
          {feedClassification.verified
            ? dict.solana.pyth.verifiedFeedBadge
            : dict.solana.pyth.unverifiedFeedBadge}
        </StatusPill>
      }
    >
      <div className="space-y-4">
        <dl>
          <DataRow label={dict.solana.pyth.feedLabel}>
            {formatPythFeedSymbol(config.feedId)}
          </DataRow>
          <DataRow label={dict.solana.pyth.modeLabel}>
            {dict.solana.pyth.modes[config.mode]}
          </DataRow>
          <DataRow label={dict.solana.pyth.targetPriceLabel}>
            {formatPythPrice(config.targetPrice, config.expectedExpo)}
          </DataRow>
        </dl>

        {isTouchMode ? (
          <div className="space-y-2">
            <p className="text-[13px] font-medium text-[var(--fg)]">
              {dict.solana.pyth.touchClaimLabel}
            </p>
            <div className="grid gap-2 text-sm sm:grid-cols-2">
              <label className="flex cursor-pointer items-center gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] px-3.5 py-3 font-medium transition-colors hover:border-[var(--border-strong)] has-[:checked]:border-[var(--border-strong)] has-[:checked]:bg-[var(--surface)]">
                <input
                  type="radio"
                  name="order-pyth-touch-claim"
                  checked={isTouchClaim}
                  onChange={() => {
                    setIsTouchClaim(true);
                    setTxError(null);
                    setTxSuccess(false);
                  }}
                  className="h-4 w-4 shrink-0 accent-[var(--accent)]"
                />
                {dict.solana.pyth.touchClaimTrue}
              </label>
              <label className="flex cursor-pointer items-center gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] px-3.5 py-3 font-medium transition-colors hover:border-[var(--border-strong)] has-[:checked]:border-[var(--border-strong)] has-[:checked]:bg-[var(--surface)]">
                <input
                  type="radio"
                  name="order-pyth-touch-claim"
                  checked={!isTouchClaim}
                  onChange={() => {
                    setIsTouchClaim(false);
                    setTxError(null);
                    setTxSuccess(false);
                  }}
                  className="h-4 w-4 shrink-0 accent-[var(--accent)]"
                />
                {dict.solana.pyth.touchClaimFalse}
              </label>
            </div>
          </div>
        ) : null}

        <Field
          label={dict.solana.pyth.priceUpdateAccountLabel}
          hint={dict.solana.pyth.priceUpdateAccountHint}
        >
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={priceUpdateAccount}
              onChange={(event) => {
                setPriceUpdateAccount(event.target.value);
                setInspectError(null);
              }}
              spellCheck={false}
              autoComplete="off"
              className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
            />
            <button
              type="button"
              onClick={() => void handleInspect()}
              disabled={inspecting || priceUpdateAccount.trim() === ""}
              className={SECONDARY_BUTTON_CLASS}
            >
              {inspecting ? <Spinner /> : null}
              {inspecting
                ? dict.solana.pyth.inspecting
                : dict.solana.pyth.inspectAction}
            </button>
            <button
              type="button"
              onClick={() => void handleDiscover()}
              disabled={discovering}
              className={SECONDARY_BUTTON_CLASS}
            >
              {discovering ? <Spinner /> : null}
              {dict.v11.discoverPythAction}
            </button>
          </div>
        </Field>
        {inspectError ? <InlineAlert tone="plain">{inspectError}</InlineAlert> : null}
        {discoverError ? <InlineAlert tone="plain">{discoverError}</InlineAlert> : null}

        {activeInspected ? (
          <div className={SOLANA_PANEL_CLASS}>
            <dl>
              <DataRow label={dict.solana.pyth.observedPriceLabel}>
                {inspectedExpo !== null
                  ? formatPythPrice(activeInspected.price, inspectedExpo)
                  : activeInspected.price.toString()}
              </DataRow>
              <DataRow label={dict.solana.pyth.observedConfLabel}>
                {inspectedExpo !== null
                  ? `${formatPythPrice(activeInspected.conf, inspectedExpo)} (${activeInspected.conf.toString()})`
                  : activeInspected.conf.toString()}
              </DataRow>
              <DataRow label={dict.solana.pyth.publishTimeLabel}>
                {`${formatUtcTimestamp(activeInspected.publishTime)} (${activeInspected.publishTime.toString()})`}
              </DataRow>
              <DataRow label={dict.solana.pyth.prevPublishTimeLabel}>
                {`${formatUtcTimestamp(activeInspected.prevPublishTime)} (${activeInspected.prevPublishTime.toString()})`}
              </DataRow>
            </dl>
            {!inspectedValid ? (
              <InlineAlert tone="strong">
                {dict.errors.solana.InvalidPythAccount}
              </InlineAlert>
            ) : isExpiryMode ? (
              <div className="space-y-2">
                <InlineAlert tone={expiryStalenessValid && crossValid ? "success" : "warn"}>
                  {!expiryStalenessValid
                    ? dict.errors.solana.InvalidPythConfig
                    : crossValid
                      ? dict.solana.pyth.crossingAnchorValid
                      : dict.solana.pyth.crossingAnchorInvalid}
                </InlineAlert>
                {predictedLabel ? (
                  <DataRow label={dict.common.winner}>
                    {`${predictedOutcome} · ${predictedLabel}`}
                  </DataRow>
                ) : null}
              </div>
            ) : isTouchClaim ? (
              <div className="space-y-2">
                <InlineAlert tone={touchConditionMet ? "success" : "warn"}>
                  {touchConditionMet
                    ? dict.solana.pyth.touchConditionMet
                    : dict.solana.pyth.touchConditionNotMet}
                </InlineAlert>
                {!touchWindowValid ? (
                  <InlineAlert tone="plain">
                    {dict.errors.solana.PythPublishTimeInvalid}
                  </InlineAlert>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {expiryNotReached ? (
          <InlineAlert tone="plain">{dict.errors.solana.ExpiryNotReached}</InlineAlert>
        ) : null}
        {deadlinePassed ? (
          <InlineAlert tone="plain">
            {dict.errors.solana.ResolveDeadlinePassed}
          </InlineAlert>
        ) : null}

        <button
          type="button"
          onClick={() => void handleSubmit()}
          disabled={!canSubmit}
          className={`${PRIMARY_BUTTON_CLASS} w-full`}
        >
          {submitting ? <Spinner /> : null}
          {dict.solana.pyth.resolveAction}
        </button>
        {txError ? <InlineAlert tone="strong">{txError}</InlineAlert> : null}
        {txSuccess ? (
          <InlineAlert tone="success">{dict.order.resolveSuccess}</InlineAlert>
        ) : null}
      </div>
    </Card>
  );
}

function formatPythFeedSymbol(feedIdHex: string): string {
  const classification = classifyPythFeed(feedIdHex);
  if (classification.verified && classification.pair) return classification.pair;
  const body = feedIdHex.replace(/^0x/i, "").toLowerCase();
  return `0x${body.slice(0, 8)}…${body.slice(-6)}`;
}

/* -------------------------------------------------------------------------- */
/* Tombstoned parent view (OBCLOSED order + unclosed child rent actions)      */
/* -------------------------------------------------------------------------- */

function OrderTombstoneView({
  market,
  orderFill,
  onRefresh,
}: {
  market: ParsedSolanaMarketQuery;
  orderFill: OrderFillAccountData | null;
  onRefresh: () => void;
}) {
  const { dict } = useI18n();
  const { companionUrl } = useRuntimeEndpoints();
  const solana = useSolana();
  const {
    rpc,
    submitInstructions,
    solanaWallet,
    activeCluster,
    resolvedSolanaDeployment,
    resolveDeploymentForCluster,
    programImmutability,
    programImmutabilityByKey,
  } = solana;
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

  const [loadingChildren, setLoadingChildren] = useState(false);
  const [childrenError, setChildrenError] = useState<string | null>(null);
  const [voteTallies, setVoteTallies] = useState<Array<{ address: string; payer: string; outcome: number }>>([]);
  const [optimisticTallies, setOptimisticTallies] = useState<
    Array<{ address: string; payer: string; rulingOutcome: number; refundBothBonds: boolean }>
  >([]);
  const [closingKey, setClosingKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [childRefreshKey, setChildRefreshKey] = useState(0);

  const marketKey = (() => {
    try {
      return buildSolanaTicketMarketKey(market.cluster, market.program, market.market);
    } catch {
      return null;
    }
  })();
  const liveSync = useSolanaLiveSync({
    companionUrl,
    marketKey,
    cluster: market.cluster,
    onRefresh: () => setChildRefreshKey((value) => value + 1),
  });

  useEffect(() => {
    let cancelled = false;
    if (connected === null) {
      setVoteTallies([]);
      setOptimisticTallies([]);
      setLoadingChildren(false);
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
    setLoadingChildren(true);
    setChildrenError(null);
    void (async () => {
      try {
        const duties = await rpc.listUserPositionsAndDuties(market.program, connected);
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
              payer: entry.account.payer,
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
              payer: entry.account.payer,
              rulingOutcome: entry.account.rulingOutcome,
              refundBothBonds: entry.account.refundBothBonds,
            })),
        );
      } catch (error) {
        if (!cancelled) {
          setChildrenError(describeError(error, dict, market.program));
        }
      } finally {
        if (!cancelled) setLoadingChildren(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connected, childRefreshKey, market.program, market.market, rpc, dict]);

  const runClose = async (
    key: string,
    buildInstructions: () => SolanaInstruction[],
  ) => {
    setActionError(null);
    setActionSuccess(null);
    if (!writeAllowed || connected === null) return;
    setClosingKey(key);
    try {
      await submitInstructions(buildInstructions(), { cluster: market.cluster });
      setActionSuccess(dict.rentReclaim.success);
      setChildRefreshKey((value) => value + 1);
      onRefresh();
    } catch (error) {
      setActionError(describeError(error, dict, market.program));
    } finally {
      setClosingKey(null);
    }
  };

  const handleCloseOrderFill = async () => {
    if (
      connected === null ||
      orderFill === null ||
      orderFill.filler !== connected
    ) {
      return;
    }
    const orderFillPda = deriveOrderFillPda(
      market.program,
      market.market,
      connected,
    ).address;
    await runClose("order_fill", () => [
      buildCloseOrderFillInstruction({
        programId: market.program,
        filler: connected,
        orderPda: market.market,
        orderFillPda,
        destinationLamports: connected,
      }),
    ]);
  };

  const closableFill =
    connected !== null &&
    orderFill !== null &&
    orderFill.filler === connected &&
    isOrderFillClosable(null, orderFill, true)
      ? orderFill
      : null;

  return (
    <SolanaTombstoneShell
      title={dict.order.detailTitle}
      market={market}
      kindLabel={dict.nav.orderDesk}
      liveStatus={liveSync.status}
      companionUrl={companionUrl}
      connected={connected !== null}
      actionError={actionError}
      actionSuccess={actionSuccess}
    >
      {connected !== null ? (
        <Card title={dict.rentReclaim.title}>
          <div className="space-y-5">
            {closableFill !== null ? (
              <div className="space-y-4">
                <SolanaRentCallout lamports={rentExemptLamports(ORDER_FILL_ACCOUNT_LEN)} />
                <dl>
                  <DataRow label={dict.order.orderIdLabel}>
                    {deriveOrderFillPda(market.program, market.market, connected).address}
                  </DataRow>
                  <DataRow label={dict.order.totalTakerStake}>
                    {closableFill.takerStake.toString()}
                  </DataRow>
                </dl>
                <button
                  type="button"
                  onClick={() => void handleCloseOrderFill()}
                  disabled={!writeAllowed || closingKey !== null}
                  className={`${PRIMARY_BUTTON_CLASS} w-full`}
                >
                  {closingKey === "order_fill" ? <Spinner /> : null}
                  {dict.rentReclaim.closeOrderFill}
                </button>
              </div>
            ) : null}
            {loadingChildren ? (
              <p className="flex items-center gap-2 text-sm text-[var(--muted)]">
                <Spinner />
                {dict.common.loading}
              </p>
            ) : null}
            {childrenError ? <InlineAlert tone="strong">{childrenError}</InlineAlert> : null}
            {!loadingChildren &&
            voteTallies.length === 0 &&
            optimisticTallies.length === 0 &&
            closableFill === null ? (
              <p className="text-sm text-[var(--muted)]">{dict.common.none}</p>
            ) : null}
            {voteTallies.length > 0 ? (
              <div className="space-y-2">
                <p className="text-[13px] font-medium">{dict.solana.witness.tallyLabel}</p>
                {voteTallies.map((tally) => (
                  <SolanaTallyCloseRow
                    key={tally.address}
                    label={`${tally.address} · #${tally.outcome}`}
                    actionLabel={dict.solana.witness.closeTallyAction}
                    pending={closingKey === tally.address}
                    disabled={!writeAllowed || closingKey !== null}
                    onClose={() =>
                      void runClose(tally.address, () => [
                        buildCloseVoteTallyInstruction({
                          programId: market.program,
                          payer: connected,
                          marketPda: market.market,
                          tallyPda: tally.address,
                          destinationLamports: connected,
                        }),
                      ])
                    }
                  />
                ))}
              </div>
            ) : null}
            {optimisticTallies.length > 0 ? (
              <div className="space-y-2">
                <p className="text-[13px] font-medium">
                  {dict.resolvers.optimisticBond.ticketLabel}
                </p>
                {optimisticTallies.map((tally) => (
                  <SolanaTallyCloseRow
                    key={tally.address}
                    label={`${tally.address} · ${tally.rulingOutcome} · ${
                      tally.refundBothBonds ? "refund" : "winner"
                    }`}
                    actionLabel={dict.solana.rent.closeTallyAction}
                    pending={closingKey === tally.address}
                    disabled={!writeAllowed || closingKey !== null}
                    onClose={() =>
                      void runClose(tally.address, () => [
                        buildCloseOptimisticTallyInstruction({
                          programId: market.program,
                          payer: connected,
                          marketPda: market.market,
                          optimisticTallyPda: tally.address,
                          destinationLamports: connected,
                          args: {
                            marketKind: "Order",
                            rulingOutcome: tally.rulingOutcome,
                            refundBothBonds: tally.refundBothBonds,
                          },
                        }),
                      ])
                    }
                  />
                ))}
              </div>
            ) : null}
          </div>
        </Card>
      ) : null}
    </SolanaTombstoneShell>
  );
}

/* -------------------------------------------------------------------------- */
/* Full order detail                                                          */
/* -------------------------------------------------------------------------- */

function SolanaOrderDetailContent({
  market,
  order,
  orderFill,
  refreshAll,
}: {
  market: ParsedSolanaMarketQuery;
  order: OrderAccountData;
  orderFill: OrderFillAccountData | null;
  refreshAll: () => void;
}) {
  const { dict } = useI18n();
  const { companionUrl, ipfsGatewayUrl } = useRuntimeEndpoints();
  const solana = useSolana();
  const {
    activeCluster,
    rpc,
    programImmutability,
    programImmutabilityByKey,
    resolveDeploymentForCluster,
    resolvedSolanaDeployment,
    solanaWallet,
    submitInstructions,
  } = solana;
  const { clockNow } = useSolanaClockSafe(market.cluster);
  const connectedRaw =
    typeof solanaWallet?.publicKey === "string" ? solanaWallet.publicKey : null;
  const connected = useMemo(
    () => (connectedRaw !== null ? parseSolanaPubkey(connectedRaw) : null),
    [connectedRaw],
  );

  const [actionPending, setActionPending] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [fillAmountInput, setFillAmountInput] = useState("");
  const [fillNativeSol, setFillNativeSol] = useState(true);
  const [recipientState, setRecipientState] = useState<SolanaRecipientAtaState>(() =>
    createSolanaRecipientAtaState(connectedRaw, order.mint),
  );
  const [recipientInput, setRecipientInput] = useState<string | null>(null);
  const [unwrapWsol, setUnwrapWsol] = useState(true);
  const [closeDestinationInput, setCloseDestinationInput] = useState("");
  const [unverifiedProgramAck, setUnverifiedProgramAck] = useState(false);
  const [upgradeableProgramAck, setUpgradeableProgramAck] = useState(false);
  const [unverifiedPythAck, setUnverifiedPythAck] = useState(false);
  const [cachedPayload, setCachedPayload] = useState<string | null>(null);
  const [userPayload, setUserPayload] = useState("");
  const [recoveredTerms, setRecoveredTerms] = useState<{
    payload: string;
    source: "cache" | "companion" | "ipfs";
  } | null>(null);
  const [termsPublishBusy, setTermsPublishBusy] = useState(false);
  const [termsPublishNotice, setTermsPublishNotice] = useState<string | null>(
    null,
  );
  const [optimisticState, setOptimisticState] =
    useState<OptimisticStateAccountData | null>(null);
  const [optimisticChecked, setOptimisticChecked] = useState(false);
  const [inviteFillerInput, setInviteFillerInput] = useState(connectedRaw ?? "");
  const [inviteDeadlineLocal, setInviteDeadlineLocal] = useState("");
  const [inviteSignature, setInviteSignature] = useState("");
  const [inviteSignError, setInviteSignError] = useState<string | null>(null);
  const [inviteTicketInput, setInviteTicketInput] = useState("");
  const [inviteImportError, setInviteImportError] = useState<string | null>(null);
  const [fillerInviteFiller, setFillerInviteFiller] = useState(
    market.inviteBettor ?? "",
  );
  const [fillerInviteDeadline, setFillerInviteDeadline] = useState(
    market.inviteDeadline !== undefined ? market.inviteDeadline.toString() : "",
  );
  const [fillerInviteSig, setFillerInviteSig] = useState(market.inviteSig ?? "");
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayNotice, setRelayNotice] = useState<string | null>(null);
  const [relayError, setRelayError] = useState<string | null>(null);
  const inviteDeadlineInit = useRef(false);
  const autoInviteFetched = useRef<string | null>(null);

  const mintState = useSplMintState(order.mint, connectedRaw, market.cluster);
  const isNativeMint = isNativeSolMint(order.mint);
  const liveDecimals =
    !mintState.isLoading &&
    typeof mintState.decimals === "number" &&
    Number.isInteger(mintState.decimals) &&
    mintState.decimals >= 0 &&
    mintState.decimals <= 255 &&
    (mintState.mint === null ||
      mintState.mint === undefined ||
      mintState.mint === order.mint)
      ? mintState.decimals
      : null;

  const marketKey = (() => {
    try {
      return buildSolanaTicketMarketKey(market.cluster, market.program, market.market);
    } catch {
      return null;
    }
  })();
  const liveSync = useSolanaLiveSync({
    companionUrl,
    marketKey,
    termsHash: order.termsHash,
    cluster: market.cluster,
    onRefresh: refreshAll,
  });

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
  const legacyProgram = isLegacyMarketProgram(market.program, marketDeployment);
  const immutabilityKey = `${market.cluster}:${market.program}`;
  const immutability =
    (programImmutabilityByKey &&
    typeof programImmutabilityByKey === "object"
      ? programImmutabilityByKey[immutabilityKey] ?? null
      : null) ??
    (activeCluster === market.cluster && !unverifiedProgram
      ? programImmutability ?? null
      : null);

  const pythConfig = order.resolver.kind === "PythPrice" ? order.resolver.config : null;
  const pythFeedVerified = pythConfig
    ? classifyPythFeed(pythConfig.feedId).verified
    : true;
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

  const legacyMarketKey = solanaMarketStorageKey({
    family: "solana",
    cluster: market.cluster,
    kind: "order",
    program: market.program,
    market: market.market,
  });

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(
        `openbet.terms.${legacyMarketKey}`,
      );
      setCachedPayload(stored);
    } catch {
      setCachedPayload(null);
    }
  }, [legacyMarketKey]);

  useEffect(() => {
    setUserPayload("");
    setUnverifiedProgramAck(false);
    setUpgradeableProgramAck(false);
    setUnverifiedPythAck(false);
    setActionError(null);
    setActionSuccess(null);
    setInviteFillerInput(connectedRaw ?? "");
    setInviteDeadlineLocal("");
    setInviteSignature("");
    setInviteSignError(null);
    setInviteTicketInput("");
    setInviteImportError(null);
    setFillerInviteFiller(market.inviteBettor ?? "");
    setFillerInviteDeadline(
      market.inviteDeadline !== undefined ? market.inviteDeadline.toString() : "",
    );
    setFillerInviteSig(market.inviteSig ?? "");
    setRecoveredTerms(null);
    setTermsPublishNotice(null);
    setRelayNotice(null);
    setRelayError(null);
    setCloseDestinationInput("");
    setRecipientInput("");
    inviteDeadlineInit.current = false;
    autoInviteFetched.current = null;
  }, [
    market.cluster,
    market.program,
    market.market,
    market.inviteBettor,
    market.inviteDeadline,
    market.inviteSig,
    connectedRaw,
  ]);

  useEffect(() => {
    if (solanaClockNowIsReady(clockNow) && !inviteDeadlineInit.current) {
      inviteDeadlineInit.current = true;
      const defaultDeadline =
        order.fillCloseTime > clockNow ? order.fillCloseTime : clockNow + 86_400n;
      setInviteDeadlineLocal(timestampToDateTimeLocal(defaultDeadline));
    }
  }, [clockNow, order.fillCloseTime]);

  const rawUrlPayload = market.payload ?? null;
  const typedPayload = userPayload.trim() !== "" ? userPayload.trim() : null;
  const effectivePayload =
    typedPayload ?? rawUrlPayload ?? recoveredTerms?.payload ?? cachedPayload;
  const termsVerification = useMemo(
    () => verifyTermsPayload(effectivePayload, order.termsHash as `0x${string}`),
    [effectivePayload, order.termsHash],
  );
  const showPayloadInput = shouldShowManualPayloadInput({
    rawUrlPayload,
    status: termsVerification.status,
    userPayload,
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
    const expectedHash = order.termsHash;
    const cached = getCachedTermsPayload(expectedHash, legacyMarketKey);
    if (cached && !rawUrlPayload && typedPayload === null) {
      setRecoveredTerms({ payload: cached, source: "cache" });
    }
    void (async () => {
      try {
        const result = await resolveTermsForMarket({
          onchainTermsHash: expectedHash,
          urlPayload: rawUrlPayload,
          manualPayload: typedPayload,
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
          setRecoveredTerms({ payload: result.payload, source: result.source });
        }
      } catch {
        // Best-effort recovery; direct URL/manual verification stays authoritative.
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    order.termsHash,
    rawUrlPayload,
    typedPayload,
    legacyMarketKey,
    market.cid,
    companionUrl,
    ipfsGatewayUrl,
  ]);

  useEffect(() => {
    let cancelled = false;
    if (order.resolver.kind !== "OptimisticBond") {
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
    order.resolver,
    order.status,
    market.program,
    market.market,
    rpc,
    liveSync.refreshCount,
  ]);

  const verifiedTermsOutcomes =
    termsVerification.envelope &&
    (termsVerification.status === "verified" ||
      termsVerification.status === "uncommitted") &&
    termsVerification.envelope.outcomes
      ? termsVerification.envelope.outcomes
      : null;
  const outcomeLabels = useMemo(
    () =>
      buildSolanaOutcomeLabels({
        numOutcomes: 2,
        resolver: order.resolver,
        termsOutcomes: order.resolver.kind === "PythPrice" ? null : verifiedTermsOutcomes,
        dict,
      }),
    [order.resolver, verifiedTermsOutcomes, dict],
  );
  const outcomeLabelAt = (index: number): string =>
    outcomeLabels[index - 1] ?? formatTemplate(dict.solana.poolDetail.outcomeLabel, { index });

  const isMaker = connected !== null && connected === order.maker;
  const isOpen = order.status === "Open";
  const isCancelled = order.status === "Cancelled";
  const isResolved = order.status === "Resolved";
  const fillCloseTimePassed =
    clockNow !== null && clockNow >= order.fillCloseTime;
  const resolveDeadlinePassed =
    clockNow !== null && clockNow > order.resolveDeadline;
  const canResolveNow =
    isOpen &&
    order.filledTakerStake > 0n &&
    clockNow !== null &&
    clockNow >= order.fillCloseTime &&
    clockNow <= order.resolveDeadline;
  const multisigResolver =
    order.resolver.kind === "SocialMultisigInline" ||
    order.resolver.kind === "SocialMultisigSet"
      ? order.resolver
      : null;
  const optimisticResolver =
    order.resolver.kind === "OptimisticBond" ? order.resolver : null;
  const optimisticClosed =
    order.resolver.kind !== "OptimisticBond" ||
    (optimisticChecked && optimisticState === null);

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
  const collateralSymbol = resolveSolanaCollateral(order.mint, market.cluster)?.symbol ?? null;
  // Raw base units never carry a symbol, so they cannot pass for a token amount.
  const formatStakeWithSymbol = (amount: bigint): string =>
    liveDecimals !== null && collateralSymbol !== null
      ? `${formatStake(amount)} ${collateralSymbol}`
      : formatStake(amount);

  const filledBps =
    order.totalTakerStake > 0n
      ? (order.filledTakerStake * 10_000n) / order.totalTakerStake
      : 0n;
  const unmatchedMakerStake =
    order.totalMakerStake > order.matchedMakerStake
      ? order.totalMakerStake - order.matchedMakerStake
      : 0n;
  const remainingTakerStake =
    order.totalTakerStake > order.filledTakerStake
      ? order.totalTakerStake - order.filledTakerStake
      : 0n;
  const effectiveMinFill =
    order.minFillAmount < remainingTakerStake
      ? order.minFillAmount
      : remainingTakerStake;
  const vaultAuthPda = useMemo(() => {
    try {
      return deriveOrderAuthPda(market.program, market.market).address;
    } catch {
      return null;
    }
  }, [market.program, market.market]);

  const gateRequired = order.gateSigner !== SYS_PROGRAM_ID;
  const isGateSigner = connected !== null && connected === order.gateSigner;

  const inviteDeadlineTs = parseDateTimeLocalToTimestamp(inviteDeadlineLocal);
  const inviteFillerParsed = parseSolanaPubkey(inviteFillerInput);
  const inviteCheck =
    gateRequired
      ? preValidateSolanaOrderInvite({
          programId: market.program,
          orderPda: market.market,
          createdSlot: order.createdSlot,
          gateSigner: order.gateSigner,
          connectedWallet: connected,
          inviteFiller: isGateSigner ? inviteFillerInput : fillerInviteFiller,
          inviteDeadline: isGateSigner ? inviteDeadlineTs : fillerInviteDeadline,
          inviteSig: isGateSigner ? inviteSignature : fillerInviteSig,
          solanaClockNow: clockNow,
        })
      : ({ ok: true, mode: "public" } as const);
  const inviteCheckMessage =
    gateRequired && !inviteCheck.ok
      ? invitePrecheckMessage(inviteCheck.code, dict)
      : null;

  const inviteTicketJson = useMemo(() => {
    if (
      !isGateSigner ||
      gateRequired !== true ||
      inviteFillerParsed === null ||
      inviteDeadlineTs === null ||
      inviteSignature.trim() === ""
    ) {
      return null;
    }
    try {
      const ticket: SolanaOrderInviteTicket = {
        ticketKind: "order-invite",
        programId: market.program,
        order: market.market,
        createdSlot: order.createdSlot.toString(),
        filler: inviteFillerParsed,
        deadline: inviteDeadlineTs.toString(),
        signer: order.gateSigner,
        signature: inviteSignature.trim(),
      };
      return verifySolanaOrderInviteTicket(ticket)
        ? serializeSolanaOrderInviteTicket(ticket)
        : null;
    } catch {
      return null;
    }
  }, [
    isGateSigner,
    gateRequired,
    inviteFillerParsed,
    inviteDeadlineTs,
    inviteSignature,
    market.program,
    market.market,
    order.createdSlot,
    order.gateSigner,
  ]);

  const inviteLink = useMemo(() => {
    if (
      !isGateSigner ||
      inviteFillerParsed === null ||
      inviteDeadlineTs === null ||
      inviteSignature.trim() === "" ||
      inviteTicketJson === null
    ) {
      return null;
    }
    try {
      const query = buildSolanaMarketQuery({
        cluster: market.cluster,
        kind: "order",
        program: market.program,
        market: market.market,
        ...(effectivePayload ? { payload: effectivePayload } : {}),
        inviteBettor: inviteFillerParsed,
        inviteDeadline: inviteDeadlineTs,
        inviteSig: inviteSignature.trim(),
      });
      return buildShareUrl(query);
    } catch {
      return null;
    }
  }, [
    isGateSigner,
    inviteFillerParsed,
    inviteDeadlineTs,
    inviteSignature,
    inviteTicketJson,
    market.cluster,
    market.program,
    market.market,
    effectivePayload,
  ]);

  const handleSignOrderInvite = async () => {
    setInviteSignError(null);
    setRelayNotice(null);
    setRelayError(null);
    if (!isGateSigner || connected === null) return;
    if (inviteFillerParsed === null || inviteFillerParsed === order.maker) {
      setInviteSignError(dict.solana.tx.invalidPubkey);
      return;
    }
    if (inviteDeadlineTs === null) {
      setInviteSignError(dict.common.invalidInput);
      return;
    }
    if (inviteDeadlineTs <= (clockNow ?? 0n)) {
      setInviteSignError(dict.errors.solana.SignatureExpired);
      return;
    }
    if (!solanaWallet || typeof solanaWallet.signMessage !== "function") {
      setInviteSignError(dict.solana.tx.notConnected);
      return;
    }
    setActionPending("sign-invite");
    try {
      const message = formatSolanaOrderInviteMessage({
        programId: market.program,
        order: market.market,
        createdSlot: order.createdSlot,
        filler: inviteFillerParsed,
        deadline: inviteDeadlineTs,
      });
      const signed = await solanaWallet.signMessage(message, "utf8");
      const signer = parseSolanaPubkey(signed.publicKey);
      if (signer === null || signer !== order.gateSigner) {
        throw new Error(dict.errors.solana.InvalidSignature);
      }
      const signatureBase58 =
        signed.signatureBase58 ||
        (signed.signature instanceof Uint8Array
          ? encodeBase58(signed.signature)
          : "");
      if (
        !signatureBase58 ||
        !verifySolanaOffchainSignature(order.gateSigner, message, signatureBase58)
      ) {
        throw new Error(dict.errors.solana.InvalidSignature);
      }
      setInviteSignature(signatureBase58);
    } catch (error) {
      setInviteSignError(describeError(error, dict, market.program));
    } finally {
      setActionPending(null);
    }
  };

  const handleImportOrderInvite = () => {
    setInviteImportError(null);
    setRelayNotice(null);
    setRelayError(null);
    try {
      const ticket = parseSolanaOrderInviteTicket(inviteTicketInput.trim());
      if (!verifySolanaOrderInviteTicket(ticket)) {
        throw new Error("invalid");
      }
      if (
        ticket.programId !== market.program ||
        ticket.order !== market.market ||
        ticket.createdSlot !== order.createdSlot.toString() ||
        ticket.signer !== order.gateSigner
      ) {
        throw new Error("invalid");
      }
      if (connected !== null && ticket.filler !== connected) {
        throw new Error("invalid");
      }
      setFillerInviteFiller(ticket.filler);
      setFillerInviteDeadline(ticket.deadline);
      setFillerInviteSig(ticket.signature);
      setInviteTicketInput("");
    } catch {
      setInviteImportError(dict.order.inviteInvalid);
    }
  };

  const handlePublishOrderInvite = async () => {
    setRelayNotice(null);
    setRelayError(null);
    if (!companionUrl || inviteTicketJson === null || marketKey === null) return;
    setRelayBusy(true);
    try {
      const ok = await publishTicketToRelay({
        companionUrl,
        ticketKind: "solana-order-invite",
        marketKey,
        rawTicket: inviteTicketJson,
      });
      setRelayNotice(ok ? dict.solana.tx.success : dict.common.rpcError);
    } catch (error) {
      setRelayError(describeError(error, dict, market.program));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleFetchOrderInvites = async () => {
    setRelayNotice(null);
    setRelayError(null);
    if (!companionUrl || marketKey === null) return;
    setRelayBusy(true);
    try {
      const rawTickets = await fetchTicketsFromRelay({
        companionUrl,
        ticketKind: "solana-order-invite",
        marketKey,
        verifyTicket: (rawTicket) => {
          try {
            const ticket = parseSolanaOrderInviteTicket(rawTicket);
            if (!verifySolanaOrderInviteTicket(ticket)) return false;
            if (
              ticket.programId !== market.program ||
              ticket.order !== market.market ||
              ticket.createdSlot !== order.createdSlot.toString() ||
              ticket.signer !== order.gateSigner
            ) {
              return false;
            }
            if (connected !== null && ticket.filler !== connected) return false;
            return true;
          } catch {
            return false;
          }
        },
      });
      let count = 0;
      for (const rawTicket of rawTickets) {
        try {
          const ticket = parseSolanaOrderInviteTicket(rawTicket);
          if (!verifySolanaOrderInviteTicket(ticket)) continue;
          if (connected !== null && ticket.filler !== connected) continue;
          setFillerInviteFiller(ticket.filler);
          setFillerInviteDeadline(ticket.deadline);
          setFillerInviteSig(ticket.signature);
          count += 1;
          break;
        } catch {
          // Ignore malformed relay entries after local verification.
        }
      }
      setRelayNotice(formatTemplate(dict.v11.relaySyncedCount, { count }));
    } catch (error) {
      setRelayError(describeError(error, dict, market.program));
    } finally {
      setRelayBusy(false);
    }
  };

  useEffect(() => {
    if (
      !gateRequired ||
      isGateSigner ||
      connected === null ||
      companionUrl === null ||
      marketKey === null ||
      inviteCheck.ok
    ) {
      return;
    }
    const key = `${marketKey}:${connected}:${companionUrl}`;
    if (autoInviteFetched.current === key) return;
    autoInviteFetched.current = key;
    void handleFetchOrderInvites();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gateRequired, isGateSigner, connected, companionUrl, marketKey, inviteCheck.ok]);

  const handlePublishTerms = async () => {
    if (!companionUrl || !effectivePayload || termsVerification.status !== "verified") {
      return;
    }
    setTermsPublishBusy(true);
    setTermsPublishNotice(null);
    try {
      const ok = await publishTermsToCompanion({
        companionUrl,
        payload: effectivePayload,
        termsHash: order.termsHash,
      });
      setTermsPublishNotice(ok ? dict.solana.tx.success : dict.common.rpcError);
    } catch (error) {
      setTermsPublishNotice(
        error instanceof Error ? error.message : dict.common.rpcError,
      );
    } finally {
      setTermsPublishBusy(false);
    }
  };

  const requireSubmit = (): typeof solana.submitInstructions => {
    if (typeof submitInstructions !== "function") {
      throw new Error(dict.solana.tx.notConnected);
    }
    return submitInstructions;
  };

  const runAction = async (
    action: string,
    work: () => Promise<void>,
    successMessage: string,
  ) => {
    setActionError(null);
    setActionSuccess(null);
    setActionPending(action);
    try {
      await work();
      setActionSuccess(successMessage);
      refreshAll();
    } catch (error) {
      setActionError(describeError(error, dict, market.program));
    } finally {
      setActionPending(null);
    }
  };

  // Fill calculations and validation.
  const effectiveFillNativeSol = isNativeMint && fillNativeSol;
  const parsedFillAmount =
    liveDecimals !== null && fillAmountInput.trim() !== ""
      ? parseTokenAmount(fillAmountInput, liveDecimals)
      : null;
  const existingUserFillStake = orderFill?.takerStake ?? 0n;
  const maxUserRemaining =
    order.maxFillPerUser === 0n
      ? remainingTakerStake
      : existingUserFillStake >= order.maxFillPerUser
        ? 0n
        : order.maxFillPerUser - existingUserFillStake;
  const userRemainingCap =
    maxUserRemaining < remainingTakerStake
      ? maxUserRemaining
      : remainingTakerStake;
  const fillMatchedSlice =
    parsedFillAmount !== null && parsedFillAmount > 0n
      ? computeOrderMatchedSlice(
          parsedFillAmount,
          order.totalMakerStake,
          order.totalTakerStake,
        )
      : null;
  const derivedFillerAta = useMemo(() => {
    if (connected === null) return null;
    try {
      return deriveAssociatedTokenAddress(connected, order.mint);
    } catch {
      return null;
    }
  }, [connected, order.mint]);
  const selectedFillerFundingAccount =
    parsedFillAmount !== null && parsedFillAmount > 0n
      ? selectSplFundingTokenAccount(
          mintState.accounts,
          derivedFillerAta,
          parsedFillAmount,
        )
      : null;
  const fillAmountError = (() => {
    if (fillAmountInput.trim() === "") return undefined;
    if (mintState.isLoading) return undefined;
    if (liveDecimals === null) return dict.solana.tx.invalidAmount;
    if (parsedFillAmount === null || parsedFillAmount > MAX_UINT64) {
      return dict.common.invalidInput;
    }
    if (parsedFillAmount === 0n) return dict.errors.solana.ZeroAmount;
    if (connected !== null && connected === order.maker) {
      return dict.errors.solana.SelfBetForbidden;
    }
    if (clockNow !== null && clockNow >= order.fillCloseTime) {
      return dict.errors.FillingClosed;
    }
    if (remainingTakerStake <= 0n) return dict.errors.solana.OrderAlreadyFilled;
    if (parsedFillAmount > remainingTakerStake) {
      return dict.errors.solana.OrderCapacityExceeded;
    }
    if (parsedFillAmount < effectiveMinFill) {
      return dict.errors.solana.BelowMinFill;
    }
    if (
      order.maxFillPerUser !== 0n &&
      existingUserFillStake + parsedFillAmount > order.maxFillPerUser
    ) {
      return dict.errors.solana.OrderCapacityExceeded;
    }
    if (fillMatchedSlice === 0n) return dict.errors.solana.FillTooSmall;
    return undefined;
  })();
  const canFillNow =
    isOpen &&
    connected !== null &&
    connected !== order.maker &&
    clockNow !== null &&
    clockNow < order.fillCloseTime &&
    remainingTakerStake > 0n &&
    userRemainingCap > 0n &&
    (!gateRequired || inviteCheck.ok);
  const fillInsufficientBalance =
    !effectiveFillNativeSol &&
    connected !== null &&
    liveDecimals !== null &&
    parsedFillAmount !== null &&
    parsedFillAmount > 0n &&
    mintState.totalAmount !== null &&
    selectedFillerFundingAccount === null;
  const fillDisabled =
    !writeAllowed ||
    !canFillNow ||
    actionPending !== null ||
    fillAmountError !== undefined ||
    parsedFillAmount === null ||
    parsedFillAmount <= 0n ||
    mintState.isLoading ||
    mintState.decimals === null ||
    mintState.error !== null ||
    (gateRequired && inviteCheck.ok !== true) ||
    fillInsufficientBalance;

  const handleFillOrder = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      fillDisabled ||
      connected === null ||
      parsedFillAmount === null ||
      parsedFillAmount <= 0n
    ) {
      if (gateRequired && !inviteCheck.ok) {
        setActionError(inviteCheckMessage ?? dict.order.inviteRequiredNotice);
      } else if (fillAmountError) {
        setActionError(fillAmountError);
      }
      return;
    }
    setActionPending("fill");
    try {
      let fillerTokenAccount: string | null = null;
      let prefixInstructions: SolanaInstruction[] = [];
      if (effectiveFillNativeSol) {
        const context = await readWsolFundingContext(rpc, connected, {
          existingAccounts: mintState.accounts,
        });
        if (context === null) {
          setActionError(dict.common.rpcError);
          return;
        }
        const plan = planWsolFundingInstructions({
          owner: connected,
          requiredAmount: parsedFillAmount,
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
                9,
              ),
              needed: formatTokenAmount(plan.neededLamports, 9),
            }),
          );
          return;
        }
        fillerTokenAccount = plan.ata;
        prefixInstructions = [...plan.instructions];
      } else {
        fillerTokenAccount =
          mintState.totalAmount !== null
            ? selectedFillerFundingAccount
            : selectedFillerFundingAccount ?? derivedFillerAta;
        if (fillerTokenAccount === null) {
          setActionError(dict.solana.tx.invalidAmount);
          return;
        }
      }

      const orderFillPda = deriveOrderFillPda(
        market.program,
        market.market,
        connected,
      ).address;
      let ed25519Ix: SolanaInstruction | null = null;
      let gateDeadline = 0n;
      let ed25519IxIndex: number | null = null;
      let directGateSigner: string | undefined;
      if (gateRequired && inviteCheck.ok) {
        if (inviteCheck.mode === "ed25519") {
          ed25519Ix = buildEd25519VerifyInstruction(
            [{ pubkey: order.gateSigner, signature: inviteCheck.signatureBytes }],
            inviteCheck.messageUtf8,
          );
          gateDeadline = inviteCheck.deadline;
          ed25519IxIndex = 0;
        } else if (inviteCheck.mode === "direct-gate-signer") {
          directGateSigner = order.gateSigner;
        }
      }
      const fillIx = buildFillOrderInstruction({
        programId: market.program,
        filler: connected,
        orderPda: market.market,
        orderFillPda,
        vaultPda: order.vault,
        mint: order.mint,
        fillerTokenAccount,
        ...(directGateSigner ? { gateSigner: directGateSigner } : {}),
        args: {
          amount: parsedFillAmount,
          expectedUserFillBefore: existingUserFillStake,
          gateDeadline,
          ed25519IxIndex,
        },
      });
      const assembled = assembleTransactionWithOptionalEd25519({
        ed25519Instruction: ed25519Ix,
        prefixInstructions,
        mainInstructions: [fillIx],
        feePayer: connected,
      });
      const submit = requireSubmit();
      await submit(assembled.instructions, { cluster: market.cluster });
      setFillAmountInput("");
      setActionSuccess(dict.order.fillSuccess);
      refreshAll();
    } catch (error) {
      setActionError(describeError(error, dict, market.program));
    } finally {
      setActionPending(null);
    }
  };

  // Recipient / wSOL unwrap state for cancel, withdraw, and claim.
  const derivedRecipientAta = recipientState.derivedAta;
  const recipientTokenAccount =
    recipientInput !== null
      ? recipientInput
      : (recipientState.recipientTokenAccount || (derivedRecipientAta ?? ""));
  const parsedRecipient = parseSolanaPubkey(recipientTokenAccount.trim());
  const recipientIsVault = parsedRecipient !== null && parsedRecipient === order.vault;
  const recipientError =
    recipientTokenAccount.trim() === ""
      ? recipientInput !== null
        ? dict.solana.tx.invalidPubkey
        : null
      : parsedRecipient === null
        ? dict.solana.tx.invalidPubkey
        : recipientIsVault
          ? dict.errors.solana.InvalidTokenAccount
          : null;
  const recipientIsOwnWsolAta =
    isNativeMint &&
    parsedRecipient !== null &&
    derivedRecipientAta !== null &&
    parsedRecipient === derivedRecipientAta;
  const effectiveUnwrap = isNativeMint && unwrapWsol && recipientIsOwnWsolAta;
  const handleRecipientInput = (value: string) => {
    setRecipientInput(value);
  };
  const handleResetRecipient = () => {
    setRecipientInput(null);
    setRecipientState((previous) =>
      reduceSolanaRecipientAtaState(previous, {
        type: "reset-derived",
      }),
    );
  };

  useEffect(() => {
    setRecipientState((previous) => {
      if (
        previous.lastWallet === connectedRaw &&
        previous.lastMint === order.mint
      ) {
        return previous;
      }
      return reduceSolanaRecipientAtaState(previous, {
        type: "context-changed",
        connectedWallet: connectedRaw,
        mint: order.mint,
      });
    });
    setRecipientInput(null);
  }, [connectedRaw, order.mint]);

  const canCancel =
    isMaker &&
    isOpen &&
    order.filledTakerStake === 0n &&
    vaultAuthPda !== null &&
    parsedRecipient !== null &&
    !recipientIsVault;
  const cancelDisabled =
    !writeAllowed || actionPending !== null || !canCancel;

  const canVoidUnmatched =
    isOpen &&
    fillCloseTimePassed &&
    order.filledTakerStake === 0n;

  const canWithdrawUnmatched =
    isMaker &&
    (isOpen || isResolved) &&
    order.filledTakerStake > 0n &&
    !order.unmatchedWithdrawn &&
    unmatchedMakerStake > 0n &&
    clockNow !== null &&
    (clockNow >= order.fillCloseTime ||
      order.filledTakerStake === order.totalTakerStake) &&
    vaultAuthPda !== null;
  const withdrawDisabled =
    !writeAllowed ||
    actionPending !== null ||
    !canWithdrawUnmatched ||
    parsedRecipient === null ||
    recipientIsVault;

  const handleCancelOrder = async () => {
    if (
      cancelDisabled ||
      connected === null ||
      parsedRecipient === null ||
      vaultAuthPda === null
    ) {
      return;
    }
    await runAction(
      "cancel",
      async () => {
        const cancelIx = buildCancelOrderInstruction({
          programId: market.program,
          maker: connected,
          orderPda: market.market,
          vaultAuthPda,
          vaultPda: order.vault,
          mint: order.mint,
          recipientTokenAccount: parsedRecipient,
        });
        const instructions = isNativeMint
          ? planWsolClaimInstructions({
              claimant: connected,
              recipientTokenAccount: parsedRecipient,
              unwrapToNativeSol: effectiveUnwrap,
              claimInstruction: cancelIx,
            }).instructions
          : [cancelIx];
        const submit = requireSubmit();
        await submit(instructions, { cluster: market.cluster });
      },
      dict.order.cancelSuccess,
    );
  };

  const handleVoidUnmatchedOrder = async () => {
    if (
      !canVoidUnmatched ||
      !writeAllowed ||
      connected === null ||
      actionPending !== null
    ) {
      return;
    }
    await runAction(
      "void-unmatched",
      async () => {
        const submit = requireSubmit();
        await submit(
          [
            buildVoidUnmatchedOrderInstruction({
              programId: market.program,
              orderPda: market.market,
            }),
          ],
          { cluster: market.cluster },
        );
      },
      dict.order.voidUnmatchedSuccess,
    );
  };

  const handleWithdrawUnmatchedOrder = async () => {
    if (
      withdrawDisabled ||
      connected === null ||
      parsedRecipient === null ||
      vaultAuthPda === null
    ) {
      return;
    }
    await runAction(
      "withdraw-unmatched",
      async () => {
        const withdrawIx = buildWithdrawUnmatchedOrderInstruction({
          programId: market.program,
          maker: connected,
          orderPda: market.market,
          vaultAuthPda,
          vaultPda: order.vault,
          mint: order.mint,
          recipientTokenAccount: parsedRecipient,
        });
        const instructions = isNativeMint
          ? planWsolClaimInstructions({
              claimant: connected,
              recipientTokenAccount: parsedRecipient,
              unwrapToNativeSol: effectiveUnwrap,
              claimInstruction: withdrawIx,
            }).instructions
          : [withdrawIx];
        const submit = requireSubmit();
        await submit(instructions, { cluster: market.cluster });
      },
      dict.order.withdrawUnmatchedSuccess,
    );
  };

  const handleTriggerTimeoutVoidOrder = async () => {
    if (
      !resolveDeadlinePassed ||
      !isOpen ||
      !writeAllowed ||
      connected === null ||
      actionPending !== null
    ) {
      return;
    }
    await runAction(
      "timeout-void",
      async () => {
        const submit = requireSubmit();
        await submit(
          [
            buildTriggerTimeoutVoidOrderInstruction({
              programId: market.program,
              orderPda: market.market,
            }),
          ],
          { cluster: market.cluster },
        );
      },
      dict.order.timeoutVoidSuccess,
    );
  };

  // Claim calculations.
  let makerPayout = 0n;
  if (isResolved) {
    try {
      makerPayout = computeSolanaOrderMakerPayout(order);
    } catch {
      makerPayout = 0n;
    }
  }
  const fillerPayout =
    isResolved && orderFill !== null
      ? computeSolanaOrderFillerPayout(order, orderFill)
      : 0n;
  const claimRole: "maker" | "filler" | null =
    connected === null
      ? null
      : connected === order.maker
        ? "maker"
        : orderFill !== null && connected === orderFill.filler
          ? "filler"
          : null;
  const connectedClaimPayout =
    claimRole === "maker"
      ? order.makerClaimed
        ? 0n
        : makerPayout
      : claimRole === "filler" && orderFill !== null
        ? orderFill.claimed
          ? 0n
          : fillerPayout
        : 0n;
  const connectedAlreadyClaimed =
    claimRole === "maker"
      ? order.makerClaimed
      : claimRole === "filler" && orderFill !== null
        ? orderFill.claimed
        : false;
  const isFiller = claimRole === "filler";
  const claimDisabled =
    !writeAllowed ||
    !isResolved ||
    connected === null ||
    claimRole === null ||
    actionPending !== null ||
    connectedAlreadyClaimed ||
    connectedClaimPayout <= 0n ||
    parsedRecipient === null ||
    recipientIsVault ||
    vaultAuthPda === null ||
    (claimRole === "filler" && orderFill === null);

  const handleClaimOrder = async () => {
    if (
      claimDisabled ||
      connected === null ||
      parsedRecipient === null ||
      vaultAuthPda === null
    ) {
      return;
    }
    await runAction(
      "claim",
      async () => {
        const orderFillPda =
          connected !== order.maker
            ? deriveOrderFillPda(market.program, market.market, connected).address
            : undefined;
        const claimIx = buildClaimOrderInstruction({
          programId: market.program,
          claimant: connected,
          orderPda: market.market,
          vaultAuthPda,
          vaultPda: order.vault,
          mint: order.mint,
          recipientTokenAccount: parsedRecipient,
          ...(orderFillPda ? { orderFillPda } : {}),
        });
        const instructions = isNativeMint
          ? planWsolClaimInstructions({
              claimant: connected,
              recipientTokenAccount: parsedRecipient,
              unwrapToNativeSol: effectiveUnwrap,
              claimInstruction: claimIx,
            }).instructions
          : [claimIx];
        const submit = requireSubmit();
        await submit(instructions, { cluster: market.cluster });
      },
      dict.order.claimSuccess,
    );
  };

  // CloseOrder (Tag 37).
  const closeDestinationValue =
    closeDestinationInput.trim().length > 0
      ? closeDestinationInput.trim()
      : (connected ?? "");
  const parsedCloseDestination = parseSolanaPubkey(closeDestinationValue);
  const closeDestinationError =
    closeDestinationValue.trim() !== "" && parsedCloseDestination === null
      ? dict.solana.tx.invalidPubkey
      : null;
  const orderCloseSettled = isOrderCloseSettled(order);
  const canCloseOrder =
    isMaker &&
    orderCloseSettled &&
    optimisticClosed &&
    optimizedDestinationValid(parsedCloseDestination, market.market, order.vault);
  const closeOrderDisabled =
    !writeAllowed ||
    connected === null ||
    actionPending !== null ||
    !canCloseOrder;

  const handleCloseOrder = async () => {
    if (closeOrderDisabled || connected === null || parsedCloseDestination === null) {
      return;
    }
    await runAction(
      "close-order",
      async () => {
        const instructions = await buildMainMarketCloseInstructions({
          rpc,
          programId: market.program,
          kind: "order",
          marketPda: market.market,
          mint: order.mint,
          signer: connected,
          destinationLamports: parsedCloseDestination,
          optimisticStatePda:
            order.resolver.kind === "OptimisticBond"
              ? deriveOptimisticStatePda(market.program, market.market)
              : undefined,
        });
        const submit = requireSubmit();
        await submit(instructions, { cluster: market.cluster });
      },
      dict.rentReclaim.success,
    );
  };

  // CloseOrderFill (Tag 38).
  const canCloseOrderFill =
    isFiller && isOrderFillClosable(order, orderFill, false);
  const closeOrderFillDisabled =
    !writeAllowed ||
    connected === null ||
    actionPending !== null ||
    !canCloseOrderFill ||
    orderFill === null;

  const handleCloseOrderFill = async () => {
    if (closeOrderFillDisabled || connected === null || orderFill === null) {
      return;
    }
    await runAction(
      "close-order-fill",
      async () => {
        const orderFillPda = deriveOrderFillPda(
          market.program,
          market.market,
          connected,
        ).address;
        const submit = requireSubmit();
        await submit(
          [
            buildCloseOrderFillInstruction({
              programId: market.program,
              filler: connected,
              orderPda: market.market,
              orderFillPda,
              destinationLamports: connected,
            }),
          ],
          { cluster: market.cluster },
        );
      },
      dict.rentReclaim.success,
    );
  };

  const orderStatusText = orderStatusLabel(order.status, dict);
  const statusTone = SOLANA_STATUS_TONES[order.status];
  const finalOutcomeLabel = isResolved
    ? dict.solana.coreDetail.outcomes[order.finalOutcome]
    : dict.common.none;
  const winningOutcome = !isResolved
    ? null
    : order.finalOutcome === "MakerWins"
      ? 1
      : order.finalOutcome === "TakerWins"
        ? 2
        : 0;
  const orderLabels = [outcomeLabelAt(1), outcomeLabelAt(2)];
  const acceptsFills = isOpen && !fillCloseTimePassed;
  const canCancelOpenOrder = isMaker && isOpen && order.filledTakerStake === 0n;
  const showCloseOrder = isMaker && orderCloseSettled && optimisticClosed;

  // A share below the minimum fill is disabled instead of raised to it, so two
  // chips never stand for the same amount.
  const quickFillAmount = (percent: bigint): bigint | null => {
    const amount =
      percent === 100n ? userRemainingCap : (userRemainingCap * percent) / 100n;
    if (amount <= 0n || amount < effectiveMinFill || amount > userRemainingCap) return null;
    return computeOrderMatchedSlice(amount, order.totalMakerStake, order.totalTakerStake) > 0n
      ? amount
      : null;
  };
  const quickFills = [
    { label: dict.uiV2.quickFill25, amount: quickFillAmount(25n) },
    { label: dict.uiV2.quickFill50, amount: quickFillAmount(50n) },
    { label: dict.uiV2.quickFillMax, amount: quickFillAmount(100n) },
  ];

  const recipientFields = (
    <>
      <SolanaRecipientField
        label={dict.solana.coreDetail.recipientLabel}
        value={recipientTokenAccount}
        derivedAta={derivedRecipientAta}
        error={recipientError ?? null}
        onChange={handleRecipientInput}
        onReset={handleResetRecipient}
      />
      {isNativeMint ? (
        <SolanaToggleRow
          label={dict.v11.unwrapWsolLabel}
          checked={effectiveUnwrap}
          disabled={!recipientIsOwnWsolAta}
          onChange={setUnwrapWsol}
        />
      ) : null}
    </>
  );
  const withdrawUnmatchedAction = canWithdrawUnmatched ? (
    <div className="space-y-3">
      <SolanaPayoutHighlight
        label={dict.order.unmatchedMakerStake}
        value={formatStakeWithSymbol(unmatchedMakerStake)}
        title={unmatchedMakerStake.toString()}
        positive
      />
      <button
        type="button"
        onClick={() => void handleWithdrawUnmatchedOrder()}
        disabled={withdrawDisabled}
        className={`${SECONDARY_BUTTON_CLASS} w-full`}
      >
        {actionPending === "withdraw-unmatched" ? <Spinner /> : null}
        {dict.order.withdrawUnmatchedAction}
      </button>
    </div>
  ) : null;

  const inviteStudioCard = gateRequired ? (
    <Card
      title={dict.order.inviteTitle}
      description={dict.order.inviteDescription}
    >
      {isGateSigner ? (
        <div className="space-y-3">
          <Field label={dict.order.inviteFillerLabel}>
            <input
              type="text"
              value={inviteFillerInput}
              onChange={(event) => {
                setInviteFillerInput(event.target.value);
                setInviteSignature("");
                setInviteSignError(null);
              }}
              spellCheck={false}
              autoComplete="off"
              className={`${INPUT_CLASS} font-mono-tabular`}
            />
          </Field>
          <DeadlineInput
            label={dict.order.inviteDeadlineLabel}
            value={inviteDeadlineLocal}
            onChange={(value) => {
              setInviteDeadlineLocal(value);
              setInviteSignature("");
            }}
          />
          <button
            type="button"
            onClick={() => void handleSignOrderInvite()}
            disabled={
              !writeAllowed ||
              actionPending !== null ||
              inviteFillerInput.trim() === "" ||
              inviteDeadlineLocal.trim() === ""
            }
            className={PRIMARY_BUTTON_CLASS}
          >
            {actionPending === "sign-invite" ? <Spinner /> : null}
            {dict.order.inviteSignAction}
          </button>
          {inviteSignError ? (
            <InlineAlert tone="plain">{inviteSignError}</InlineAlert>
          ) : null}
          <Field label={dict.order.inviteSignatureLabel}>
            <textarea
              value={inviteSignature}
              readOnly
              rows={2}
              spellCheck={false}
              className={`${INPUT_CLASS} font-mono-tabular`}
            />
          </Field>
          {inviteSignature ? (
            <CopyButton
              value={inviteSignature}
              label={dict.common.copy}
              className={SECONDARY_BUTTON_CLASS}
            />
          ) : null}
          {inviteLink ? (
            <div className="space-y-1">
              <p className="text-[13px] font-medium">
                {dict.solana.desks.common.shareLinkLabel}
              </p>
              <p className="break-all rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 font-mono-tabular text-xs">
                {inviteLink}
              </p>
              <CopyButton
                value={inviteLink}
                label={dict.solana.desks.common.copyLinkAction}
                className={PRIMARY_BUTTON_CLASS}
              />
            </div>
          ) : null}
          {inviteTicketJson ? (
            <div className="space-y-1">
              <p className="text-[13px] font-medium">
                {dict.order.inviteTicketLabel}
              </p>
              <p className="break-all rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 font-mono-tabular text-xs">
                {inviteTicketJson}
              </p>
              <CopyButton
                value={inviteTicketJson}
                label={dict.common.copy}
                className={SECONDARY_BUTTON_CLASS}
              />
            </div>
          ) : null}
          <div className="space-y-3 rounded-xl border border-dashed border-[var(--border)] p-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handlePublishOrderInvite()}
                disabled={
                  relayBusy ||
                  companionUrl === null ||
                  inviteTicketJson === null ||
                  marketKey === null
                }
                className={SECONDARY_BUTTON_CLASS}
              >
                {relayBusy ? <Spinner /> : null}
                {dict.v11.publishToRelayAction}
              </button>
              <button
                type="button"
                onClick={() => void handleFetchOrderInvites()}
                disabled={relayBusy || companionUrl === null || marketKey === null}
                className={SECONDARY_BUTTON_CLASS}
              >
                {dict.v11.fetchFromRelayAction}
              </button>
            </div>
            {relayNotice ? <InlineAlert tone="plain">{relayNotice}</InlineAlert> : null}
            {relayError ? <InlineAlert tone="plain">{relayError}</InlineAlert> : null}
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <Field label={dict.order.inviteFillerLabel}>
            <input
              type="text"
              value={fillerInviteFiller}
              onChange={(event) => setFillerInviteFiller(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              className={`${INPUT_CLASS} font-mono-tabular`}
            />
          </Field>
          <Field label={dict.order.inviteDeadlineLabel}>
            <input
              type="text"
              inputMode="numeric"
              value={fillerInviteDeadline}
              onChange={(event) => setFillerInviteDeadline(event.target.value)}
              className={`${INPUT_CLASS} font-mono-tabular`}
            />
          </Field>
          <Field label={dict.order.inviteSignatureLabel}>
            <textarea
              value={fillerInviteSig}
              onChange={(event) => setFillerInviteSig(event.target.value)}
              rows={2}
              spellCheck={false}
              className={`${INPUT_CLASS} font-mono-tabular`}
            />
          </Field>
          <Field label={dict.order.inviteTicketLabel}>
            <textarea
              value={inviteTicketInput}
              onChange={(event) => setInviteTicketInput(event.target.value)}
              rows={2}
              spellCheck={false}
              className={`${INPUT_CLASS} font-mono-tabular`}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleImportOrderInvite}
              disabled={inviteTicketInput.trim() === ""}
              className={SECONDARY_BUTTON_CLASS}
            >
              {dict.order.inviteImportAction}
            </button>
            <button
              type="button"
              onClick={() => void handleFetchOrderInvites()}
              disabled={relayBusy || companionUrl === null || marketKey === null}
              className={SECONDARY_BUTTON_CLASS}
            >
              {relayBusy ? <Spinner /> : null}
              {dict.v11.fetchFromRelayAction}
            </button>
          </div>
          {inviteImportError ? (
            <InlineAlert tone="plain">{inviteImportError}</InlineAlert>
          ) : null}
          {inviteCheckMessage ? (
            <InlineAlert tone="plain">{inviteCheckMessage}</InlineAlert>
          ) : null}
          {relayNotice ? <InlineAlert tone="plain">{relayNotice}</InlineAlert> : null}
          {relayError ? <InlineAlert tone="plain">{relayError}</InlineAlert> : null}
        </div>
      )}
    </Card>
  ) : null;

  const witnessStudio =
    multisigResolver !== null ? (
      <SolanaWitnessStudio
        programId={market.program}
        marketKind="Order"
        marketPda={market.market}
        createdSlot={order.createdSlot}
        numOutcomes={2}
        expiry={order.expiry}
        resolveDeadline={order.resolveDeadline}
        resolver={multisigResolver}
        orderParticipants={{ maker: order.maker }}
        outcomeLabels={outcomeLabels}
        writeAllowed={writeAllowed}
        onResolved={refreshAll}
        cluster={market.cluster}
        marketStatus={order.status}
      />
    ) : null;

  const preCloseOpen = isOpen && clockNow !== null && clockNow < order.fillCloseTime;
  const isWitnessOrArbiter =
    order.resolver.kind === "SocialMultisigInline"
      ? isAddressInList(connected, order.resolver.config.witnesses, true)
      : optimisticResolver && optimisticResolver.config.arbiters.kind === "Inline"
        ? isAddressInList(connected, optimisticResolver.config.arbiters.arbiters, true)
        : false;
  const canResolveNowForBanner =
    canResolveNow &&
    (order.resolver.kind === "SocialMultisigInline" ||
    order.resolver.kind === "SocialMultisigSet"
      ? order.resolver.config.allowEarlyResolve ||
        (clockNow !== null && clockNow >= order.expiry)
      : optimisticResolver
        ? optimisticResolver.config.allowEarlyPropose ||
          (clockNow !== null && clockNow >= order.expiry)
        : pythConfig
          ? pythConfig.mode === "TouchGte" ||
            pythConfig.mode === "TouchLte" ||
            (clockNow !== null && clockNow >= order.expiry)
          : clockNow !== null && clockNow >= order.expiry);
  const roleStatus = isResolved
    ? "resolved"
    : !isOpen
      ? "cancelled"
      : fillCloseTimePassed || remainingTakerStake === 0n
        ? "locked"
        : "open";
  const clusterMismatch = activeCluster !== market.cluster;
  const fillTxSteps =
    parsedFillAmount !== null && parsedFillAmount > 0n
      ? buildFundingTxSteps({
          family: "solana",
          confirmActionLabel: dict.order.fillAction,
          tokenSymbol: collateralSymbol ?? "",
          requiredAmount: parsedFillAmount,
          useNativeWrap: effectiveFillNativeSol,
          dict,
        })
      : [];
  const fillDisabledReason: { reason: string; showSwitch?: boolean } | null =
    !fillDisabled || actionPending !== null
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
              : fillCloseTimePassed
                ? { reason: dict.txSteps.reasons.deadlinePassed }
                : remainingTakerStake <= 0n
                  ? { reason: dict.txSteps.reasons.orderFullyFilled }
                  : gateRequired && inviteCheck.ok !== true
                    ? { reason: inviteCheckMessage ?? dict.txSteps.reasons.inviteRequired }
                    : fillAmountError
                      ? { reason: fillAmountError }
                      : parsedFillAmount === null || parsedFillAmount <= 0n
                        ? { reason: dict.txSteps.reasons.enterValidAmount }
                        : fillInsufficientBalance && mintState.totalAmount !== null
                          ? {
                              reason: formatShortfallReason({
                                balance: mintState.totalAmount,
                                needed: parsedFillAmount,
                                decimals: liveDecimals,
                                symbol: collateralSymbol ?? "",
                                dict,
                              }),
                            }
                          : { reason: dict.txSteps.reasons.loadingMetadata };
  const claimDisabledReason: { reason: string; showSwitch?: boolean } | null =
    !claimDisabled || actionPending !== null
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
              : claimRole === null || connectedClaimPayout <= 0n
                ? { reason: dict.txSteps.reasons.nothingToClaim }
                : parsedRecipient === null || recipientIsVault
                  ? { reason: dict.txSteps.reasons.invalidRecipient }
                  : { reason: dict.txSteps.reasons.loadingMetadata };

  const hero = (
    <SolanaDetailHero
      title={dict.order.detailTitle}
      market={market}
      liveStatus={liveSync.status}
      pills={
        <>
          <StatusPill tone={statusTone}>{orderStatusText}</StatusPill>
          {unverifiedProgram ? (
            <StatusPill tone="no">{dict.solana.warnings.unverifiedProgramBadge}</StatusPill>
          ) : null}
          {pythConfig && pythFeedVerified && !unverifiedProgram ? (
            <StatusPill tone="yes">{dict.solana.pyth.verifiedFeedBadge}</StatusPill>
          ) : null}
          {pythConfig && !pythFeedVerified ? (
            <StatusPill tone="warn">{dict.solana.warnings.unverifiedPythBadge}</StatusPill>
          ) : null}
          {showUpgradeableProgramGate ? (
            <StatusPill tone="warn">{dict.solana.warnings.upgradeableProgramBadge}</StatusPill>
          ) : null}
          <NotifyBell market={market} />
        </>
      }
    >
      <SolanaChallengeBanners
        clockNow={clockNow}
        optimisticState={optimisticState}
        resolver={order.resolver}
        expiry={order.expiry}
        outcomeLabels={orderLabels}
      />
      <SolanaClusterMismatchAlert
        marketCluster={market.cluster}
        activeCluster={activeCluster}
        onSwitch={solana.setActiveCluster}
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
          "order",
          market.program,
          market.market,
        )}
        shareQuery={(() => {
          try {
            return buildSolanaMarketQuery({
              cluster: market.cluster,
              kind: market.kind,
              program: market.program,
              market: market.market,
              ...(shareablePayload ? { payload: shareablePayload } : {}),
              ...(market.cid ? { cid: market.cid } : {}),
            });
          } catch {
            return "";
          }
        })()}
      />
      <RoleContextBanner
        input={{
          kind: "order",
          status: roleStatus,
          connected: connected !== null,
          isMaker,
          isParticipant: existingUserFillStake > 0n,
          isInvitedBettor:
            gateRequired &&
            (inviteCheck.ok ||
              (connected !== null && connected === market.inviteBettor)),
          isWitnessOrArbiter,
          isVoidOutcome: isResolved && order.finalOutcome === "Void",
          alreadyClaimed: connectedAlreadyClaimed,
          claimablePayout: connectedClaimPayout,
          entryOpen: isOpen && !fillCloseTimePassed && remainingTakerStake > 0n,
          canResolveNow: canResolveNowForBanner,
          canTimeoutVoid: isOpen && resolveDeadlinePassed,
          payoutDisplay: isResolved ? formatStakeWithSymbol(connectedClaimPayout) : null,
        }}
        targetIds={{ resolve: SOLANA_RESOLUTION_ANCHOR }}
      />
    </SolanaDetailHero>
  );

  const activeSlip = isOpen ? (
    <div id="market-slip" className="scroll-mt-24 space-y-6">
      <SolanaSlipCard
        title={dict.uiV2.betSlipTitle}
        badge={
          <StatusPill tone={fillCloseTimePassed ? "warn" : statusTone}>
            {fillCloseTimePassed ? dict.uiV2.closedLabel : orderStatusText}
          </StatusPill>
        }
      >
        <SolanaDuelTiles
          makerStake={order.totalMakerStake}
          takerStake={order.totalTakerStake}
          outcomeLabels={orderLabels}
          selected={isMaker ? 1 : 2}
          formatStake={formatStakeWithSymbol}
        />

        <div className="space-y-4">
          {!connected ? (
            <p className="text-sm text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
          ) : null}
          {isMaker ? (
            <InlineAlert tone="plain">{dict.errors.solana.SelfBetForbidden}</InlineAlert>
          ) : null}
          {gateRequired && !inviteCheck.ok ? (
            <InlineAlert tone="warn">
              {inviteCheckMessage ?? dict.order.inviteRequiredNotice}
            </InlineAlert>
          ) : null}
          {fillCloseTimePassed ? (
            <InlineAlert tone="warn">{dict.errors.FillingClosed}</InlineAlert>
          ) : null}
          <Field
            label={dict.order.fillAmountLabel}
            hint={
              order.maxFillPerUser !== 0n
                ? `${dict.order.maxFillPerUser}: ${formatStakeWithSymbol(order.maxFillPerUser)}`
                : undefined
            }
            error={fillAmountError}
          >
            <input
              type="text"
              inputMode="decimal"
              value={fillAmountInput}
              onChange={(event) => setFillAmountInput(event.target.value)}
              placeholder="0"
              spellCheck={false}
              autoComplete="off"
              className={`${INPUT_CLASS} py-3 font-mono-tabular text-lg font-semibold`}
            />
          </Field>
          <div role="group" aria-label={dict.order.fillAmountLabel} className="grid grid-cols-3 gap-2">
            {quickFills.map(({ label, amount }) => (
              <button
                key={label}
                type="button"
                aria-pressed={amount !== null && amount === parsedFillAmount}
                disabled={amount === null || liveDecimals === null || !canFillNow}
                onClick={() => {
                  if (amount === null || liveDecimals === null) return;
                  setFillAmountInput(formatTokenAmount(amount, liveDecimals));
                }}
                className={`${SMALL_BUTTON_CLASS} py-2 aria-pressed:border-[var(--border-strong)] aria-pressed:bg-[var(--surface)]`}
              >
                {label}
              </button>
            ))}
          </div>
          {order.minFillAmount > 0n ? (
            <dl>
              <DataRow label={dict.order.minFillAmount}>
                <span title={order.minFillAmount.toString()}>
                  {formatStakeWithSymbol(order.minFillAmount)}
                </span>
              </DataRow>
            </dl>
          ) : null}
          {fillMatchedSlice !== null ? (
            <SlippageSimulatorCard
              mode="order"
              decimals={liveDecimals}
              symbol={collateralSymbol ?? ""}
              fillAmount={parsedFillAmount ?? 0n}
              totalMakerStake={order.totalMakerStake}
              totalTakerStake={order.totalTakerStake}
            />
          ) : (
            <p className="text-xs leading-relaxed text-[var(--muted)]">
              {dict.order.zeroDustNote}
            </p>
          )}
          {isNativeMint ? (
            <SolanaToggleRow
              label={dict.v11.useNativeSolLabel}
              checked={fillNativeSol}
              onChange={setFillNativeSol}
            />
          ) : null}
          {fillInsufficientBalance &&
          connected !== null &&
          liveDecimals !== null &&
          parsedFillAmount !== null &&
          mintState.totalAmount !== null ? (
            <InlineAlert tone="warn">
              {formatTemplate(dict.errors.ERC20InsufficientBalance, {
                sender: connected,
                balance: formatTokenAmount(mintState.totalAmount, liveDecimals),
                needed: formatTokenAmount(parsedFillAmount, liveDecimals),
              })}
            </InlineAlert>
          ) : null}
          {(() => {
            const orderReceipt =
              parsedFillAmount !== null &&
              parsedFillAmount > 0n &&
              parsedFillAmount <= order.totalTakerStake
                ? computeOrderOutcomeReceiptMath({
                    fillAmount: parsedFillAmount,
                    totalMakerStake: order.totalMakerStake,
                    totalTakerStake: order.totalTakerStake,
                  })
                : null;
            return orderReceipt ? (
              <OutcomeReceiptPreview
                stake={orderReceipt.stake}
                totalPayoutOnWin={orderReceipt.totalPayoutOnWin}
                refundOnVoid={orderReceipt.refundOnVoid}
                decimals={liveDecimals}
                symbol={collateralSymbol ?? ""}
                irreversibleNote={dict.outcomeReceipt.orderLockNote}
              />
            ) : null;
          })()}
          <TxStepProgress
            steps={fillTxSteps}
            activeIndex={actionPending === "fill" ? 0 : null}
          />
          <button
            type="button"
            onClick={() => void handleFillOrder()}
            disabled={fillDisabled}
            className={`${PRIMARY_BUTTON_CLASS} w-full py-3`}
          >
            {actionPending === "fill" ? <Spinner /> : null}
            {dict.order.fillAction}
          </button>
          <ActionReasonHint
            reason={fillDisabledReason?.reason}
            actionLabel={
              fillDisabledReason?.showSwitch ? dict.wallet.switchNetwork : undefined
            }
            onAction={
              fillDisabledReason?.showSwitch
                ? () => solana.setActiveCluster(market.cluster)
                : undefined
            }
          />
        </div>

        {canCancelOpenOrder || canVoidUnmatched || canWithdrawUnmatched ? (
          <SolanaSlipSection
            title={
              canWithdrawUnmatched
                ? dict.order.withdrawUnmatchedAction
                : canCancelOpenOrder
                  ? dict.order.cancelAction
                  : dict.order.voidUnmatchedAction
            }
          >
            {/* Voiding only settles the order as VOID; the maker claims the refund afterwards. */}
            {canCancelOpenOrder || canWithdrawUnmatched ? recipientFields : null}
            {canCancelOpenOrder ? (
              <button
                type="button"
                onClick={() => void handleCancelOrder()}
                disabled={cancelDisabled}
                className={`${SECONDARY_BUTTON_CLASS} w-full`}
              >
                {actionPending === "cancel" ? <Spinner /> : null}
                {dict.order.cancelAction}
              </button>
            ) : null}
            {canVoidUnmatched ? (
              <button
                type="button"
                onClick={() => void handleVoidUnmatchedOrder()}
                disabled={!writeAllowed || connected === null || actionPending !== null}
                className={`${SECONDARY_BUTTON_CLASS} w-full`}
              >
                {actionPending === "void-unmatched" ? <Spinner /> : null}
                {dict.order.voidUnmatchedAction}
              </button>
            ) : null}
            {withdrawUnmatchedAction}
          </SolanaSlipSection>
        ) : null}

        {resolveDeadlinePassed ? (
          <div id="market-timeout" className="scroll-mt-24">
            <SolanaSlipSection
              title={dict.solana.coreDetail.timeoutVoidTitle}
              description={dict.solana.poolDetail.timeoutVoidDescription}
            >
              <button
                type="button"
                onClick={() => void handleTriggerTimeoutVoidOrder()}
                disabled={!writeAllowed || connected === null || actionPending !== null}
                className={`${SECONDARY_BUTTON_CLASS} w-full`}
              >
                {actionPending === "timeout-void" ? <Spinner /> : null}
                {dict.order.timeoutVoidAction}
              </button>
            </SolanaSlipSection>
          </div>
        ) : null}
      </SolanaSlipCard>
      {isGateSigner ? null : inviteStudioCard}
    </div>
  ) : null;

  const main = (
    <>
      <SolanaMarketHeroCard
        kindLabel={dict.order.title}
        resolverLabel={resolverDisplayLabel(order.resolver, dict)}
        potLabel={dict.uiV2.totalPotLabel}
        potValue={formatOrderPotLabel(
          order,
          acceptsFills,
          formatStake,
          liveDecimals !== null ? (collateralSymbol ?? "") : "",
        )}
        potTitle={formatOrderPotLabel(order, acceptsFills, (amount) => amount.toString(), "")}
        odds={{
          sideAStake: order.totalMakerStake,
          sideBStake: order.totalTakerStake,
          sideALabel: orderLabels[0],
          sideBLabel: orderLabels[1],
          winningOutcome,
          fillRatioBps: Number(filledBps),
        }}
        lifecycle={{
          stage: !isOpen ? 3 : fillCloseTimePassed ? 2 : 1,
          cancelledLabel: isCancelled ? orderStatusText : null,
          createdDetail: formatUtcTimestamp(order.createdAt),
          openDetail:
            isOpen && !fillCloseTimePassed
              ? describeSolanaCountdown(dict.uiV2.closesIn, order.fillCloseTime, clockNow)
              : null,
          lockedDetail:
            isOpen && fillCloseTimePassed
              ? describeSolanaCountdown(dict.uiV2.expiresIn, order.expiry, clockNow)
              : null,
          settledDetail: isResolved ? finalOutcomeLabel : null,
        }}
        stats={[
          {
            label: dict.order.filledTakerStake,
            value: formatStakeWithSymbol(order.filledTakerStake),
            title: order.filledTakerStake.toString(),
          },
          {
            label: dict.order.matchedMakerStake,
            value: formatStakeWithSymbol(order.matchedMakerStake),
            title: order.matchedMakerStake.toString(),
          },
          {
            label: dict.order.unmatchedMakerStake,
            value: formatStakeWithSymbol(unmatchedMakerStake),
            title: unmatchedMakerStake.toString(),
          },
          {
            label: dict.order.fillCloseTime,
            value: formatUtcTimestamp(order.fillCloseTime),
            title: order.fillCloseTime.toString(),
          },
          {
            label: dict.order.expiryLabel,
            value: formatUtcTimestamp(order.expiry),
            title: order.expiry.toString(),
          },
          {
            label: dict.order.resolveDeadlineLabel,
            value: formatUtcTimestamp(order.resolveDeadline),
            title: order.resolveDeadline.toString(),
          },
        ]}
      />

      <TermsVerificationCard
        title={dict.terms.title}
        termsHash={order.termsHash}
        status={termsVerification.status}
        envelope={termsVerification.envelope}
        recoverySource={recoverySource}
        hideOutcomes={pythConfig !== null}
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
        {canResolveNow && pythConfig !== null ? (
          <OrderPythResolution
            programId={market.program}
            orderPda={market.market}
            observationStart={order.fillCloseTime}
            expiry={order.expiry}
            resolveDeadline={order.resolveDeadline}
            config={pythConfig}
            outcomeLabels={outcomeLabels}
            writeAllowed={writeAllowed}
            onResolved={refreshAll}
            cluster={market.cluster}
            clockNow={clockNow}
          />
        ) : null}

        {canResolveNow && witnessStudio !== null ? (
          <div className="space-y-3">
            <div>
              <h2 className="text-base font-semibold tracking-tight">
                {dict.order.resolveTitle}
              </h2>
              <p className="mt-1 text-sm text-[var(--muted)]">
                {dict.solana.poolDetail.resolveDescription}
              </p>
            </div>
            {witnessStudio}
          </div>
        ) : null}

        {optimisticResolver ? (
          <ResolutionRulesDisclosure collapsed={preCloseOpen}>
            <SolanaOptimisticStudio
              cluster={market.cluster}
              programId={market.program}
              marketKind="Order"
              marketPda={market.market}
              marketVaultPda={order.vault}
              maker={order.maker}
              orderFilledTakerStake={order.filledTakerStake}
              createdSlot={order.createdSlot}
              marketStatus={order.status}
              mint={order.mint}
              mintDecimals={liveDecimals}
              numOutcomes={2}
              outcomeLabels={outcomeLabels}
              observationStart={order.fillCloseTime}
              expiry={order.expiry}
              resolveDeadline={order.resolveDeadline}
              config={optimisticResolver.config}
              writeAllowed={writeAllowed && !legacyProgram}
              onUpdated={refreshAll}
            />
          </ResolutionRulesDisclosure>
        ) : null}

        {isResolved || isCancelled ? witnessStudio : null}
      </div>

      {isOpen && !isGateSigner ? null : inviteStudioCard}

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
        vault={order.vault}
        mint={order.mint}
        createdSlot={order.createdSlot}
        seed={order.orderSeed}
      >
        <DataRow label={dict.order.makerLabel}>{order.maker}</DataRow>
        <DataRow label={dict.order.gateSignerLabel}>
          {gateRequired ? order.gateSigner : dict.common.none}
        </DataRow>
        <DataRow label={dict.order.resolverLabel}>
          {`${resolverDisplayLabel(order.resolver, dict)} (${order.resolver.kind})`}
        </DataRow>
        <DataRow label={dict.order.minFillAmount}>
          <span title={order.minFillAmount.toString()}>
            {formatStakeWithSymbol(order.minFillAmount)}
          </span>
        </DataRow>
        <DataRow label={dict.order.maxFillPerUser}>
          <span title={order.maxFillPerUser.toString()}>
            {order.maxFillPerUser === 0n
              ? dict.common.none
              : formatStakeWithSymbol(order.maxFillPerUser)}
          </span>
        </DataRow>
      </SolanaProvenanceCard>
    </>
  );

  const postResolutionSlip =
    isResolved || showCloseOrder ? (
      <div id="market-claim" className="scroll-mt-24 space-y-6">
        <SolanaSlipCard
          title={dict.uiV2.settlementSlipTitle}
          badge={
            <StatusPill tone={isResolved ? "neutral" : statusTone}>
              {isResolved ? finalOutcomeLabel : orderStatusText}
            </StatusPill>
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
                connectedClaimPayout > 0n
                  ? formatStakeWithSymbol(connectedClaimPayout)
                  : dict.common.none
              }
              title={connectedClaimPayout.toString()}
              positive={connectedClaimPayout > 0n}
            />
            {connectedAlreadyClaimed ? (
              <InlineAlert tone="plain">{dict.errors.solana.AlreadyClaimed}</InlineAlert>
            ) : null}
            {connected !== null && !connectedAlreadyClaimed && connectedClaimPayout === 0n ? (
              <InlineAlert tone="plain">{dict.errors.solana.NothingToClaim}</InlineAlert>
            ) : null}
            {recipientFields}
            {!connected ? (
              <p className="text-sm text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
            ) : null}
            <button
              type="button"
              onClick={() => void handleClaimOrder()}
              disabled={claimDisabled}
              className={`${PRIMARY_BUTTON_CLASS} w-full py-3`}
            >
              {actionPending === "claim" ? <Spinner /> : null}
              {dict.order.claimAction}
            </button>
            <ActionReasonHint
              reason={claimDisabledReason?.reason}
              actionLabel={
                claimDisabledReason?.showSwitch ? dict.wallet.switchNetwork : undefined
              }
              onAction={
                claimDisabledReason?.showSwitch
                  ? () => solana.setActiveCluster(market.cluster)
                  : undefined
              }
            />
            {withdrawUnmatchedAction}
          </SolanaSlipSection>
        ) : null}

        {showCloseOrder ? (
          <SolanaSlipSection
            title={dict.rentReclaim.title}
            description={dict.rentReclaim.description}
          >
            <SolanaRentCallout lamports={estimateMarketCloseLamports(ORDER_ACCOUNT_LEN)} />
            <SolanaLamportDestinationField
              value={closeDestinationValue}
              error={closeDestinationError}
              onChange={setCloseDestinationInput}
            />
            <button
              type="button"
              onClick={() => void handleCloseOrder()}
              disabled={closeOrderDisabled}
              className={`${SECONDARY_BUTTON_CLASS} w-full`}
            >
              {actionPending === "close-order" ? <Spinner /> : null}
              {dict.rentReclaim.closeOrder}
            </button>
          </SolanaSlipSection>
        ) : null}

        {canCloseOrderFill ? (
          <SolanaSlipSection
            title={dict.rentReclaim.title}
            description={dict.solana.rent.destinationHint}
          >
            <SolanaRentCallout lamports={rentExemptLamports(ORDER_FILL_ACCOUNT_LEN)} />
            <button
              type="button"
              onClick={() => void handleCloseOrderFill()}
              disabled={closeOrderFillDisabled}
              className={`${SECONDARY_BUTTON_CLASS} w-full`}
            >
              {actionPending === "close-order-fill" ? <Spinner /> : null}
              {dict.rentReclaim.closeOrderFill}
            </button>
          </SolanaSlipSection>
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

function solanaClockNowIsReady(clockNow: bigint | null): clockNow is bigint {
  return clockNow !== null;
}

function optimizedDestinationValid(
  destination: string | null,
  marketPda: string,
  vaultPda: string,
): boolean {
  if (destination === null) return false;
  return destination !== marketPda && destination !== vaultPda;
}

/* -------------------------------------------------------------------------- */
/* Data-loading shell                                                         */
/* -------------------------------------------------------------------------- */

export function SolanaOrderDetail({
  market,
  initialOrder = null,
  initialFill = null,
}: {
  market: ParsedSolanaMarketQuery;
  initialOrder?: OrderAccountData | null;
  initialFill?: OrderFillAccountData | null;
}) {
  const { dict } = useI18n();
  const solana = useSolana();
  const { solanaWallet, inspectProgram, refreshSolanaClock } = solana;
  const connectedRaw =
    typeof solanaWallet?.publicKey === "string" ? solanaWallet.publicKey : null;
  const connected = useMemo(
    () => (connectedRaw !== null ? parseSolanaPubkey(connectedRaw) : null),
    [connectedRaw],
  );

  const [order, setOrder] = useState<OrderAccountData | null>(initialOrder);
  const [orderFill, setOrderFill] = useState<OrderFillAccountData | null>(
    initialFill,
  );
  const [tombstone, setTombstone] = useState<SolanaMarketTombstone | null>(null);
  const [isLoading, setIsLoading] = useState(initialOrder === null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const refreshAll = useCallback(() => {
    setRefreshNonce((value) => value + 1);
    if (typeof refreshSolanaClock === "function") {
      void refreshSolanaClock();
    }
  }, [refreshSolanaClock]);

  useEffect(() => {
    if (initialOrder !== null && refreshNonce === 0) {
      setOrder(initialOrder);
      setTombstone(null);
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    setIsLoading(true);
    setFetchError(null);
    if (typeof inspectProgram === "function") {
      void Promise.resolve(inspectProgram(market.cluster, market.program)).catch(
        () => {},
      );
    }
    void (async () => {
      try {
        const clusterRpc = new SolanaRpcClient({
          url: getSolanaRpcUrl(market.cluster),
        });
        const fetchedOrder = await clusterRpc.fetchOrderAccount(
          market.market,
          market.program,
        );
        if (cancelled) return;
        if (fetchedOrder !== null) {
          setOrder(fetchedOrder);
          setTombstone(null);
          setIsLoading(false);
          return;
        }
        const fetchedTombstone = await clusterRpc.fetchMarketTombstone(
          market.market,
        );
        if (cancelled) return;
        if (fetchedTombstone !== null && fetchedTombstone.marketKind === 3) {
          setTombstone(fetchedTombstone);
          setOrder(null);
        } else {
          setTombstone(null);
          setOrder(null);
          setFetchError(dict.common.notFound);
        }
        setIsLoading(false);
      } catch (error) {
        if (cancelled) return;
        setFetchError(describeError(error, dict, market.program));
        setIsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialOrder, refreshNonce, market.cluster, market.program, market.market]);

  useEffect(() => {
    let cancelled = false;
    if (connected === null) {
      setOrderFill(null);
      return () => {
        cancelled = true;
      };
    }
    if (initialFill !== null && refreshNonce === 0) {
      setOrderFill(initialFill);
      return () => {
        cancelled = true;
      };
    }
    void (async () => {
      try {
        const clusterRpc = new SolanaRpcClient({
          url: getSolanaRpcUrl(market.cluster),
        });
        const fillPda = deriveOrderFillPda(
          market.program,
          market.market,
          connected,
        ).address;
        const fetchedFill = await clusterRpc.fetchOrderFillAccount(
          fillPda,
          market.program,
        );
        if (!cancelled) setOrderFill(fetchedFill);
      } catch {
        if (!cancelled) setOrderFill(null);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, market.cluster, market.program, market.market, refreshNonce, initialFill]);

  if (isLoading && order === null && tombstone === null) {
    return (
      <div className="flex items-center gap-2 text-sm text-[var(--muted)]">
        <Spinner />
        {dict.common.loading}
      </div>
    );
  }

  if (tombstone !== null && order === null) {
    return (
      <OrderTombstoneView
        market={market}
        orderFill={orderFill}
        onRefresh={refreshAll}
      />
    );
  }

  if (order === null) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight">
          {dict.order.detailTitle}
        </h1>
        <InlineAlert tone="plain">
          {fetchError ?? dict.common.notFound}
        </InlineAlert>
      </div>
    );
  }

  return (
    <SolanaOrderDetailContent
      market={market}
      order={order}
      orderFill={orderFill}
      refreshAll={refreshAll}
    />
  );
}
