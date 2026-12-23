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
  formatBpsDecimal,
  formatBpsPercent,
  formatUtcTimestamp,
  parseDateTimeLocalToTimestamp,
  shouldShowManualPayloadInput,
  timestampToDateTimeLocal,
} from "../guards";
import { useI18n } from "../Providers";
import { useRuntimeEndpoints } from "../runtime-settings";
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
import { SolanaOptimisticStudio } from "./SolanaOptimisticStudio";
import { isValidPythPriceUpdateForConfig } from "./SolanaPythStudio";
import * as SolanaProviderModule from "./SolanaProvider";
import { useSolana } from "./SolanaProvider";
import { SolanaWitnessStudio } from "./SolanaWitnessStudio";
import {
  buildMainMarketCloseInstructions,
  buildSolanaSocialShareUrlForMarket,
  buildSolanaOutcomeLabels,
  canWriteAgainstSolanaMarket,
  computeOptimisticChallengeCountdown,
  computeOrderMatchedSlice,
  computePythTouchChallengeCountdown,
  computeSolanaMarketWriteAllowed,
  createSolanaRecipientAtaState,
  formatCountdownRemaining,
  formatSolanaLiveSyncLabel,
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
        <StatusPill>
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
            <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
              {dict.solana.pyth.touchClaimLabel}
            </p>
            <div className="flex flex-wrap gap-3 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="order-pyth-touch-claim"
                  checked={isTouchClaim}
                  onChange={() => {
                    setIsTouchClaim(true);
                    setTxError(null);
                    setTxSuccess(false);
                  }}
                  className="accent-[var(--accent)]"
                />
                {dict.solana.pyth.touchClaimTrue}
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="order-pyth-touch-claim"
                  checked={!isTouchClaim}
                  onChange={() => {
                    setIsTouchClaim(false);
                    setTxError(null);
                    setTxSuccess(false);
                  }}
                  className="accent-[var(--accent)]"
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
          <div className="space-y-3 border border-[var(--border)] bg-[var(--surface)] p-3">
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
                <InlineAlert tone="plain">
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
                <InlineAlert tone="plain">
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
          className={PRIMARY_BUTTON_CLASS}
        >
          {submitting ? <Spinner /> : null}
          {dict.solana.pyth.resolveAction}
        </button>
        {txError ? <InlineAlert tone="plain">{txError}</InlineAlert> : null}
        {txSuccess ? (
          <InlineAlert tone="plain">{dict.order.resolveSuccess}</InlineAlert>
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

  const shareUrl = buildSolanaSocialShareUrlForMarket(
    companionUrl,
    market,
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {dict.order.detailTitle}
          </h1>
          <p className="mt-1 break-all font-mono-tabular text-xs text-[var(--muted)]">
            {market.market}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill>{dict.rentReclaim.tombstonedBadge}</StatusPill>
          <StatusPill>{`${dict.liveSync.label}: ${formatSolanaLiveSyncLabel(
            liveSync.status,
            dict,
          )}`}</StatusPill>
        </div>
      </div>

      <Card
        title={dict.rentReclaim.tombstonedBadge}
        description={dict.rentReclaim.description}
      >
        <dl>
          <DataRow label={dict.solana.program.programIdLabel}>
            <span className="break-all font-mono-tabular">{market.program}</span>
          </DataRow>
          <DataRow label={dict.solana.program.marketPdaLabel}>
            <span className="break-all font-mono-tabular">{market.market}</span>
          </DataRow>
          <DataRow label={dict.solana.program.marketKindLabel}>
            {dict.nav.orderDesk}
          </DataRow>
        </dl>
        <p className="mt-3 text-xs text-[var(--muted)]">
          {dict.rentReclaim.description}
        </p>
      </Card>

      {!connected ? (
        <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm text-[var(--muted)]">
          {dict.solana.tx.notConnected}
        </p>
      ) : (
        <div className="space-y-6">
          {orderFill !== null &&
          connected !== null &&
          orderFill.filler === connected &&
          isOrderFillClosable(null, orderFill, true) ? (
            <Card
              title={dict.rentReclaim.closeOrderFill}
              description={dict.rentReclaim.description}
            >
              <div className="space-y-3">
                <dl>
                  <DataRow label={dict.order.orderIdLabel}>
                    <span className="break-all font-mono-tabular">
                      {deriveOrderFillPda(market.program, market.market, connected).address}
                    </span>
                  </DataRow>
                  <DataRow label={dict.order.totalTakerStake}>
                    {orderFill.takerStake.toString()}
                  </DataRow>
                </dl>
                <button
                  type="button"
                  onClick={() => void handleCloseOrderFill()}
                  disabled={!writeAllowed || closingKey !== null}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {closingKey === "order_fill" ? <Spinner /> : null}
                  {dict.rentReclaim.closeOrderFill}
                </button>
              </div>
            </Card>
          ) : null}

          <Card title={dict.rentReclaim.title}>
            <div className="space-y-3">
              {loadingChildren ? (
                <p className="flex items-center gap-2 text-sm text-[var(--muted)]">
                  <Spinner />
                  {dict.common.loading}
                </p>
              ) : null}
              {childrenError ? (
                <InlineAlert tone="plain">{childrenError}</InlineAlert>
              ) : null}
              {!loadingChildren &&
              voteTallies.length === 0 &&
              optimisticTallies.length === 0 &&
              (orderFill === null ||
                connected === null ||
                orderFill.filler !== connected ||
                !isOrderFillClosable(null, orderFill, true)) ? (
                <p className="text-sm text-[var(--muted)]">{dict.common.none}</p>
              ) : null}
              {voteTallies.length > 0 ? (
                <div className="space-y-2">
                  <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                    {dict.solana.witness.tallyLabel}
                  </p>
                  {voteTallies.map((tally) => (
                    <div
                      key={tally.address}
                      className="flex flex-wrap items-center justify-between gap-2 border border-[var(--border)] px-3 py-2"
                    >
                      <span className="break-all font-mono-tabular text-xs">
                        {`${tally.address} · #${tally.outcome}`}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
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
                        disabled={!writeAllowed || closingKey !== null}
                        className={SMALL_BUTTON_CLASS}
                      >
                        {closingKey === tally.address ? <Spinner /> : null}
                        {dict.solana.witness.closeTallyAction}
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
              {optimisticTallies.length > 0 ? (
                <div className="space-y-2">
                  <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                    {dict.resolvers.optimisticBond.ticketLabel}
                  </p>
                  {optimisticTallies.map((tally) => (
                    <div
                      key={tally.address}
                      className="flex flex-wrap items-center justify-between gap-2 border border-[var(--border)] px-3 py-2"
                    >
                      <span className="break-all font-mono-tabular text-xs">
                        {`${tally.address} · ${tally.rulingOutcome} · ${
                          tally.refundBothBonds ? "refund" : "winner"
                        }`}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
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
                        disabled={!writeAllowed || closingKey !== null}
                        className={SMALL_BUTTON_CLASS}
                      >
                        {closingKey === tally.address ? <Spinner /> : null}
                        {dict.solana.rent.closeTallyAction}
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </Card>
        </div>
      )}

      {actionError ? <InlineAlert tone="strong">{actionError}</InlineAlert> : null}
      {actionSuccess ? (
        <InlineAlert tone="plain">{actionSuccess}</InlineAlert>
      ) : null}

      {shareUrl ? (
        <Card title={dict.socialShare.title}>
          <div className="space-y-2">
            <p className="break-all border border-[var(--border)] bg-[var(--surface)] p-2 font-mono-tabular text-xs">
              {shareUrl}
            </p>
            <CopyButton
              value={shareUrl}
              label={dict.socialShare.copyPreviewLink}
              className={SECONDARY_BUTTON_CLASS}
            />
            <p className="text-xs text-[var(--muted)]">
              {dict.socialShare.privacyNote}
            </p>
          </div>
        </Card>
      ) : null}
    </div>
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
  const recoveryNotice =
    recoveredTerms !== null && effectivePayload === recoveredTerms.payload
      ? recoveredTerms.source === "cache"
        ? dict.v11.termsRecoveredFromCache
        : recoveredTerms.source === "companion"
          ? dict.v11.termsRecoveredFromCompanion
          : dict.v11.termsRecoveredFromIpfs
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

  const termsStatusLabel =
    termsVerification.status === "verified"
      ? dict.terms.verificationStates.verified
      : termsVerification.status === "mismatch"
        ? dict.terms.verificationStates.mismatch
        : termsVerification.status === "uncommitted"
          ? dict.terms.verificationStates.uncommitted
          : dict.terms.verificationStates.missingPayload;
  const termsStatusDescription =
    termsVerification.status === "verified"
      ? dict.terms.verificationDescriptions.verified
      : termsVerification.status === "mismatch"
        ? dict.terms.verificationDescriptions.mismatch
        : termsVerification.status === "uncommitted"
          ? dict.terms.verificationDescriptions.uncommitted
          : dict.terms.verificationDescriptions.missingPayload;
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
  const makerMultiplierBps =
    order.totalMakerStake > 0n
      ? ((order.totalMakerStake + order.totalTakerStake) * 10_000n) /
        order.totalMakerStake
      : 0n;
  const takerMultiplierBps =
    order.totalTakerStake > 0n
      ? ((order.totalMakerStake + order.totalTakerStake) * 10_000n) /
        order.totalTakerStake
      : 0n;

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

  const optimisticChallenge = computeOptimisticChallengeCountdown(
    optimisticState,
    clockNow,
  );
  const touchChallenge = computePythTouchChallengeCountdown(
    order.resolver,
    order.expiry,
    clockNow,
  );

  const shareUrl = buildSolanaSocialShareUrlForMarket(
    companionUrl,
    market,
    effectivePayload,
  );
  const orderStatusText = orderStatusLabel(order.status, dict);
  const finalOutcomeLabel = isResolved
    ? dict.solana.coreDetail.outcomes[order.finalOutcome]
    : dict.common.none;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {dict.order.detailTitle}
          </h1>
          <p className="mt-1 break-all font-mono-tabular text-xs text-[var(--muted)]">
            {market.market}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill>{orderStatusText}</StatusPill>
          <StatusPill>{dict.nav.orderDesk}</StatusPill>
          <StatusPill>{`${dict.liveSync.label}: ${formatSolanaLiveSyncLabel(
            liveSync.status,
            dict,
          )}`}</StatusPill>
          {unverifiedProgram ? (
            <StatusPill>{dict.solana.warnings.unverifiedProgramBadge}</StatusPill>
          ) : null}
          {pythConfig && pythFeedVerified && !unverifiedProgram ? (
            <StatusPill>{dict.solana.pyth.verifiedFeedBadge}</StatusPill>
          ) : null}
          {pythConfig && !pythFeedVerified ? (
            <StatusPill>{dict.solana.warnings.unverifiedPythBadge}</StatusPill>
          ) : null}
          {showUpgradeableProgramGate ? (
            <StatusPill>{dict.solana.warnings.upgradeableProgramBadge}</StatusPill>
          ) : null}
        </div>
      </div>

      {optimisticChallenge ? (
        <InlineAlert
          tone="strong"
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              <StatusPill>{dict.challengeAlert.urgentBadge}</StatusPill>
              {dict.challengeAlert.optimisticTitle}
            </span>
          }
        >
          {formatTemplate(dict.challengeAlert.optimisticDescription, {
            remaining: formatCountdownRemaining(optimisticChallenge.remainingSeconds),
          })}
        </InlineAlert>
      ) : null}
      {touchChallenge ? (
        <InlineAlert
          tone="strong"
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              <StatusPill>{dict.challengeAlert.urgentBadge}</StatusPill>
              {dict.challengeAlert.touchTitle}
            </span>
          }
        >
          {formatTemplate(dict.challengeAlert.touchDescription, {
            remaining: formatCountdownRemaining(touchChallenge.remainingSeconds),
          })}
        </InlineAlert>
      ) : null}

      <Card
        title={dict.order.title}
        description={dict.order.subtitle}
      >
        <dl>
          <DataRow label={dict.solana.program.programIdLabel}>
            <span className="break-all font-mono-tabular">{market.program}</span>
          </DataRow>
          <DataRow label={dict.solana.program.marketPdaLabel}>
            <span className="break-all font-mono-tabular">{market.market}</span>
          </DataRow>
          <DataRow label={dict.solana.program.vaultPdaLabel}>
            <span className="break-all font-mono-tabular">{order.vault}</span>
          </DataRow>
          <DataRow label={dict.solana.program.splMintLabel}>
            <span className="break-all font-mono-tabular">{order.mint}</span>
          </DataRow>
          <DataRow label={dict.solana.program.createdSlotLabel}>
            {order.createdSlot.toString()}
          </DataRow>
          <DataRow label={dict.order.makerLabel}>
            <span className="break-all font-mono-tabular">{order.maker}</span>
          </DataRow>
          <DataRow label={dict.order.gateSignerLabel}>
            <span className="break-all font-mono-tabular">
              {order.gateSigner === SYS_PROGRAM_ID
                ? dict.common.none
                : order.gateSigner}
            </span>
          </DataRow>
          <DataRow label={dict.order.resolverLabel}>
            {`${resolverDisplayLabel(order.resolver, dict)} (${order.resolver.kind})`}
          </DataRow>
          <DataRow label={dict.solana.coreDetail.statusLabel}>
            {orderStatusText}
          </DataRow>
        </dl>
      </Card>

      <Card title={dict.order.createTitle}>
        <dl>
          <DataRow label={dict.order.totalMakerStake}>
            <span title={order.totalMakerStake.toString()}>
              {formatStake(order.totalMakerStake)}
            </span>
          </DataRow>
          <DataRow label={dict.order.totalTakerStake}>
            <span title={order.totalTakerStake.toString()}>
              {formatStake(order.totalTakerStake)}
            </span>
          </DataRow>
          <DataRow label={dict.order.minFillAmount}>
            <span title={order.minFillAmount.toString()}>
              {formatStake(order.minFillAmount)}
            </span>
          </DataRow>
          <DataRow label={dict.order.maxFillPerUser}>
            <span title={order.maxFillPerUser.toString()}>
              {order.maxFillPerUser === 0n
                ? dict.common.none
                : formatStake(order.maxFillPerUser)}
            </span>
          </DataRow>
          <DataRow label={dict.order.fillCloseTime}>
            {`${formatUtcTimestamp(order.fillCloseTime)} · ${order.fillCloseTime.toString()}`}
          </DataRow>
          <DataRow label={dict.order.expiryLabel}>
            {`${formatUtcTimestamp(order.expiry)} · ${order.expiry.toString()}`}
          </DataRow>
          <DataRow label={dict.order.resolveDeadlineLabel}>
            {`${formatUtcTimestamp(order.resolveDeadline)} · ${order.resolveDeadline.toString()}`}
          </DataRow>
          <DataRow label={dict.order.filledProgress}>
            {formatBpsPercent(filledBps)}
          </DataRow>
          <DataRow label={dict.order.filledTakerStake}>
            <span title={order.filledTakerStake.toString()}>
              {formatStake(order.filledTakerStake)}
            </span>
          </DataRow>
          <DataRow label={dict.order.matchedMakerStake}>
            <span title={order.matchedMakerStake.toString()}>
              {formatStake(order.matchedMakerStake)}
            </span>
          </DataRow>
          <DataRow label={dict.order.unmatchedMakerStake}>
            <span title={unmatchedMakerStake.toString()}>
              {formatStake(unmatchedMakerStake)}
            </span>
          </DataRow>
          <DataRow label={dict.order.impliedOdds}>
            {`${formatBpsDecimal(makerMultiplierBps)} / ${formatBpsDecimal(
              takerMultiplierBps,
            )}`}
          </DataRow>
          <DataRow label={dict.solana.coreDetail.finalOutcomeLabel}>
            {finalOutcomeLabel}
          </DataRow>
        </dl>
        <p className="mt-3 text-xs text-[var(--muted)]">
          {dict.order.zeroDustNote}
        </p>
      </Card>

      <Card
        title={dict.solana.coreDetail.outcomeLabelsLabel}
        description={dict.solana.coreDetail.derivedOutcomesLabel}
      >
        <dl>
          <DataRow label={dict.solana.coreDetail.outcome1Label}>
            {outcomeLabelAt(1)}
          </DataRow>
          <DataRow label={dict.solana.coreDetail.outcome2Label}>
            {outcomeLabelAt(2)}
          </DataRow>
        </dl>
      </Card>

      <Card title={dict.terms.title} description={dict.terms.description}>
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <StatusPill>{termsStatusLabel}</StatusPill>
            <CopyButton
              value={order.termsHash}
              label={dict.terms.copyHash}
              className={SMALL_BUTTON_CLASS}
            />
          </div>
          <p className="break-all font-mono-tabular text-xs">{order.termsHash}</p>
          <p className="text-xs text-[var(--muted)]">{termsStatusDescription}</p>
          {recoveryNotice ? (
            <InlineAlert tone="plain">{recoveryNotice}</InlineAlert>
          ) : null}
          {termsVerification.envelope &&
          (termsVerification.status === "verified" ||
            termsVerification.status === "uncommitted") ? (
            <div className="space-y-2 border border-[var(--border)] bg-[var(--surface)] p-3">
              <p className="text-sm font-semibold">
                {termsVerification.envelope.title}
              </p>
              {termsVerification.envelope.description ? (
                <p className="text-sm text-[var(--muted)]">
                  {termsVerification.envelope.description}
                </p>
              ) : null}
              {termsVerification.envelope.outcomes &&
              termsVerification.envelope.outcomes.length > 0 ? (
                <ul className="space-y-1 text-sm">
                  {termsVerification.envelope.outcomes.map((outcome, index) => (
                    <li key={`${outcome}:${index}`}>{`${index + 1}. ${outcome}`}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
          {showPayloadInput ? (
            <div className="space-y-2">
              <Field
                label={dict.solana.coreDetail.manualPayloadLabel}
                hint={dict.solana.coreDetail.manualPayloadPlaceholder}
              >
                <input
                  type="text"
                  value={userPayload}
                  onChange={(event) => setUserPayload(event.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <button
                type="button"
                onClick={() => setUserPayload("")}
                disabled={userPayload.trim() === ""}
                className={SMALL_BUTTON_CLASS}
              >
                {dict.solana.coreDetail.clearPayload}
              </button>
            </div>
          ) : null}
          {effectivePayload && termsVerification.status === "verified" ? (
            <div className="space-y-2">
              <p className="break-all border border-[var(--border)] bg-[var(--surface)] p-2 font-mono-tabular text-xs">
                {effectivePayload}
              </p>
              {companionUrl ? (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handlePublishTerms()}
                    disabled={termsPublishBusy}
                    className={SECONDARY_BUTTON_CLASS}
                  >
                    {termsPublishBusy ? <Spinner /> : null}
                    {dict.v11.publishTermsAction}
                  </button>
                  {termsPublishNotice ? (
                    <span className="text-xs">{termsPublishNotice}</span>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </Card>

      {shareUrl ? (
        <Card title={dict.socialShare.title}>
          <div className="space-y-2">
            <p className="break-all border border-[var(--border)] bg-[var(--surface)] p-2 font-mono-tabular text-xs">
              {shareUrl}
            </p>
            <CopyButton
              value={shareUrl}
              label={dict.socialShare.copyPreviewLink}
              className={SECONDARY_BUTTON_CLASS}
            />
            <p className="text-xs text-[var(--muted)]">
              {dict.socialShare.privacyNote}
            </p>
          </div>
        </Card>
      ) : null}

      {showUpgradeableProgramGate && immutability ? (
        <Card
          className="border-2 border-[var(--border-strong)]"
          title={dict.solana.warnings.upgradeableProgramTitle}
        >
          <div className="space-y-3 text-sm">
            <p>{dict.solana.warnings.upgradeableProgramDescription}</p>
            <dl>
              <DataRow label={dict.solana.warnings.upgradeableProgramAuthorityLabel}>
                <span className="break-all font-mono-tabular">
                  {immutability.upgradeAuthority}
                </span>
              </DataRow>
            </dl>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={upgradeableProgramAck}
                onChange={(event) => setUpgradeableProgramAck(event.target.checked)}
                className="mt-0.5 accent-[var(--accent)]"
              />
              <span>{dict.solana.warnings.upgradeableProgramCheckbox}</span>
            </label>
          </div>
        </Card>
      ) : null}

      {showUnverifiedPythGate && pythConfig ? (
        <Card
          className="border-2 border-[var(--border-strong)]"
          title={dict.solana.warnings.unverifiedPythTitle}
        >
          <div className="space-y-3 text-sm">
            <p>{dict.solana.warnings.unverifiedPythDescription}</p>
            <dl>
              <DataRow label={dict.solana.warnings.unverifiedPythFeedIdLabel}>
                <span className="break-all font-mono-tabular">{pythConfig.feedId}</span>
              </DataRow>
            </dl>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={unverifiedPythAck}
                onChange={(event) => setUnverifiedPythAck(event.target.checked)}
                className="mt-0.5 accent-[var(--accent)]"
              />
              <span>{dict.solana.warnings.unverifiedPythCheckbox}</span>
            </label>
          </div>
        </Card>
      ) : null}

      {unverifiedProgram ? (
        <Card
          className="border-2 border-[var(--border-strong)]"
          title={dict.solana.warnings.unverifiedProgramTitle}
        >
          <div className="space-y-3 text-sm">
            <p>{dict.solana.warnings.unverifiedProgramDescription}</p>
            <dl>
              <DataRow label={dict.solana.warnings.unverifiedProgramCanonicalLabel}>
                {marketDeployment.programId ?? dict.solana.warnings.unverifiedProgramNoCanonical}
              </DataRow>
            </dl>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={unverifiedProgramAck}
                onChange={(event) => setUnverifiedProgramAck(event.target.checked)}
                className="mt-0.5 accent-[var(--accent)]"
              />
              <span>{dict.solana.warnings.unverifiedProgramCheckbox}</span>
            </label>
          </div>
        </Card>
      ) : null}

      {gateRequired ? (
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
                  <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                    {dict.solana.desks.common.shareLinkLabel}
                  </p>
                  <p className="break-all border border-[var(--border)] bg-[var(--surface)] p-2 font-mono-tabular text-xs">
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
                  <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                    {dict.order.inviteTicketLabel}
                  </p>
                  <p className="break-all border border-[var(--border)] bg-[var(--surface)] p-2 font-mono-tabular text-xs">
                    {inviteTicketJson}
                  </p>
                  <CopyButton
                    value={inviteTicketJson}
                    label={dict.common.copy}
                    className={SECONDARY_BUTTON_CLASS}
                  />
                </div>
              ) : null}
              <div className="space-y-2 border border-[var(--border)] p-2">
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
      ) : null}

      {isOpen ? (
        <Card
          title={dict.order.fillAction}
          description={dict.order.zeroDustNote}
        >
          <div className="space-y-3">
            {!connected ? (
              <p className="text-sm text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
            ) : null}
            {isMaker ? (
              <InlineAlert tone="plain">{dict.errors.solana.SelfBetForbidden}</InlineAlert>
            ) : null}
            {gateRequired && !inviteCheck.ok ? (
              <InlineAlert tone="plain">
                {inviteCheckMessage ?? dict.order.inviteRequiredNotice}
              </InlineAlert>
            ) : null}
            {clockNow !== null && clockNow >= order.fillCloseTime ? (
              <InlineAlert tone="plain">{dict.errors.FillingClosed}</InlineAlert>
            ) : null}
            <Field
              label={dict.order.fillAmountLabel}
              hint={
                order.maxFillPerUser !== 0n
                  ? `${dict.order.maxFillPerUser}: ${formatStake(
                      order.maxFillPerUser,
                    )}`
                  : undefined
              }
              error={fillAmountError}
            >
              <input
                type="text"
                inputMode="decimal"
                value={fillAmountInput}
                onChange={(event) => setFillAmountInput(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <dl>
              <DataRow label={dict.order.matchedMakerStake}>
                {fillMatchedSlice !== null ? formatStake(fillMatchedSlice) : dict.common.none}
              </DataRow>
            </dl>
            {isNativeMint ? (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={fillNativeSol}
                  onChange={(event) => setFillNativeSol(event.target.checked)}
                  className="mt-0.5 accent-[var(--accent)]"
                />
                <span>{dict.v11.useNativeSolLabel}</span>
              </label>
            ) : null}
            {fillInsufficientBalance &&
            connected !== null &&
            liveDecimals !== null &&
            parsedFillAmount !== null &&
            mintState.totalAmount !== null ? (
              <InlineAlert tone="plain">
                {formatTemplate(dict.errors.ERC20InsufficientBalance, {
                  sender: connected,
                  balance: formatTokenAmount(mintState.totalAmount, liveDecimals),
                  needed: formatTokenAmount(parsedFillAmount, liveDecimals),
                })}
              </InlineAlert>
            ) : null}
            <button
              type="button"
              onClick={() => void handleFillOrder()}
              disabled={fillDisabled}
              className={PRIMARY_BUTTON_CLASS}
            >
              {actionPending === "fill" ? <Spinner /> : null}
              {dict.order.fillAction}
            </button>
          </div>
        </Card>
      ) : null}

      {(isMaker && isOpen && order.filledTakerStake === 0n) ||
      (isOpen && canVoidUnmatched) ||
      canWithdrawUnmatched ? (
        <Card
          title={dict.solana.coreDetail.recipientLabel}
          description={dict.solana.coreDetail.recipientHint}
        >
          <div className="space-y-3">
            <Field
              label={dict.solana.coreDetail.recipientLabel}
              hint={`${dict.solana.wallet.derivedAta}: ${
                derivedRecipientAta ?? dict.common.none
              }`}
              error={recipientError ?? undefined}
            >
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={recipientTokenAccount}
                  onChange={(event) => handleRecipientInput(event.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
                />
                <button
                  type="button"
                  onClick={handleResetRecipient}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {dict.solana.coreDetail.resetDerivedAta}
                </button>
              </div>
            </Field>
            {isNativeMint ? (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={effectiveUnwrap}
                  disabled={!recipientIsOwnWsolAta}
                  onChange={(event) => setUnwrapWsol(event.target.checked)}
                  className="mt-0.5 accent-[var(--accent)]"
                />
                <span>{dict.v11.unwrapWsolLabel}</span>
              </label>
            ) : null}

            {isMaker && isOpen && order.filledTakerStake === 0n ? (
              <div className="space-y-2 border-t border-[var(--border)] pt-3">
                <p className="text-sm font-semibold">
                  {dict.order.cancelAction}
                </p>
                <button
                  type="button"
                  onClick={() => void handleCancelOrder()}
                  disabled={cancelDisabled}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {actionPending === "cancel" ? <Spinner /> : null}
                  {dict.order.cancelAction}
                </button>
              </div>
            ) : null}

            {isOpen && canVoidUnmatched ? (
              <div className="space-y-2 border-t border-[var(--border)] pt-3">
                <p className="text-sm font-semibold">
                  {dict.order.voidUnmatchedAction}
                </p>
                <button
                  type="button"
                  onClick={() => void handleVoidUnmatchedOrder()}
                  disabled={
                    !writeAllowed ||
                    connected === null ||
                    actionPending !== null
                  }
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {actionPending === "void-unmatched" ? <Spinner /> : null}
                  {dict.order.voidUnmatchedAction}
                </button>
              </div>
            ) : null}

            {canWithdrawUnmatched ? (
              <div className="space-y-2 border-t border-[var(--border)] pt-3">
                <p className="text-sm font-semibold">
                  {dict.order.withdrawUnmatchedAction}
                </p>
                <dl>
                  <DataRow label={dict.order.unmatchedMakerStake}>
                    {formatStake(unmatchedMakerStake)}
                  </DataRow>
                </dl>
                <button
                  type="button"
                  onClick={() => void handleWithdrawUnmatchedOrder()}
                  disabled={withdrawDisabled}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {actionPending === "withdraw-unmatched" ? <Spinner /> : null}
                  {dict.order.withdrawUnmatchedAction}
                </button>
              </div>
            ) : null}
          </div>
        </Card>
      ) : null}

      {isOpen && canResolveNow && order.resolver.kind === "PythPrice" ? (
        <OrderPythResolution
          programId={market.program}
          orderPda={market.market}
          observationStart={order.fillCloseTime}
          expiry={order.expiry}
          resolveDeadline={order.resolveDeadline}
          config={order.resolver.config}
          outcomeLabels={outcomeLabels}
          writeAllowed={writeAllowed}
          onResolved={refreshAll}
          cluster={market.cluster}
          clockNow={clockNow}
        />
      ) : null}

      {isOpen && canResolveNow && multisigResolver !== null ? (
        <div className="space-y-3">
          <div>
            <h2 className="text-base font-semibold tracking-tight">
              {dict.order.resolveTitle}
            </h2>
            <p className="mt-1 text-sm text-[var(--muted)]">
              {dict.solana.poolDetail.resolveDescription}
            </p>
          </div>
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
        </div>
      ) : null}

      {optimisticResolver ? (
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
      ) : null}

      {isOpen && resolveDeadlinePassed ? (
        <Card
          title={dict.order.timeoutVoidAction}
          description={dict.order.timeoutVoidSuccess}
        >
          <button
            type="button"
            onClick={() => void handleTriggerTimeoutVoidOrder()}
            disabled={
              !writeAllowed ||
              connected === null ||
              actionPending !== null ||
              !isOpen
            }
            className={PRIMARY_BUTTON_CLASS}
          >
            {actionPending === "timeout-void" ? <Spinner /> : null}
            {dict.order.timeoutVoidAction}
          </button>
        </Card>
      ) : null}

      {isResolved ? (
        <Card
          title={dict.order.claimAction}
          description={dict.order.claimSuccess}
        >
          <div className="space-y-3">
            <dl>
              <DataRow label={dict.solana.coreDetail.finalOutcomeLabel}>
                {finalOutcomeLabel}
              </DataRow>
              <DataRow label={dict.core.claim.payoutLabel}>
                {connected !== null && connectedClaimPayout > 0n
                  ? formatStake(connectedClaimPayout)
                  : dict.common.none}
              </DataRow>
            </dl>
            {connected !== null && connectedAlreadyClaimed ? (
              <InlineAlert tone="plain">{dict.errors.solana.AlreadyClaimed}</InlineAlert>
            ) : null}
            {connected !== null &&
            !connectedAlreadyClaimed &&
            claimRole !== null &&
            connectedClaimPayout === 0n ? (
              <InlineAlert tone="plain">{dict.errors.solana.NothingToClaim}</InlineAlert>
            ) : null}
            {connected !== null && claimRole === null ? (
              <InlineAlert tone="plain">{dict.errors.solana.NothingToClaim}</InlineAlert>
            ) : null}
            <Field
              label={dict.solana.coreDetail.recipientLabel}
              hint={`${dict.solana.wallet.derivedAta}: ${
                derivedRecipientAta ?? dict.common.none
              }`}
              error={recipientError ?? undefined}
            >
              <input
                type="text"
                value={recipientTokenAccount}
                onChange={(event) => handleRecipientInput(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            {isNativeMint ? (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={effectiveUnwrap}
                  disabled={!recipientIsOwnWsolAta}
                  onChange={(event) => setUnwrapWsol(event.target.checked)}
                  className="mt-0.5 accent-[var(--accent)]"
                />
                <span>{dict.v11.unwrapWsolLabel}</span>
              </label>
            ) : null}
            {!connected ? (
              <p className="text-sm text-[var(--muted)]">
                {dict.solana.tx.notConnected}
              </p>
            ) : null}
            <button
              type="button"
              onClick={() => void handleClaimOrder()}
              disabled={claimDisabled}
              className={PRIMARY_BUTTON_CLASS}
            >
              {actionPending === "claim" ? <Spinner /> : null}
              {dict.order.claimAction}
            </button>
          </div>
        </Card>
      ) : null}

      {isMaker && orderCloseSettled && optimisticClosed ? (
        <Card
          title={dict.rentReclaim.closeOrder}
          description={dict.rentReclaim.description}
        >
          <div className="space-y-3">
            <Field
              label={dict.solana.rent.destinationLabel}
              hint={dict.solana.rent.destinationHint}
              error={closeDestinationError ?? undefined}
            >
              <input
                type="text"
                value={closeDestinationValue}
                onChange={(event) => setCloseDestinationInput(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <button
              type="button"
              onClick={() => void handleCloseOrder()}
              disabled={closeOrderDisabled}
              className={SECONDARY_BUTTON_CLASS}
            >
              {actionPending === "close-order" ? <Spinner /> : null}
              {dict.rentReclaim.closeOrder}
            </button>
          </div>
        </Card>
      ) : null}

      {isFiller && canCloseOrderFill ? (
        <Card
          title={dict.rentReclaim.closeOrderFill}
          description={dict.rentReclaim.description}
        >
          <button
            type="button"
            onClick={() => void handleCloseOrderFill()}
            disabled={closeOrderFillDisabled}
            className={SECONDARY_BUTTON_CLASS}
          >
            {actionPending === "close-order-fill" ? <Spinner /> : null}
            {dict.rentReclaim.closeOrderFill}
          </button>
        </Card>
      ) : null}

      {(isResolved || isCancelled) && multisigResolver !== null ? (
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
      ) : null}

      {actionError ? <InlineAlert tone="strong">{actionError}</InlineAlert> : null}
      {actionSuccess ? (
        <InlineAlert tone="plain">{actionSuccess}</InlineAlert>
      ) : null}
    </div>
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
