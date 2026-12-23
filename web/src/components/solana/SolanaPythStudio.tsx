"use client";

import { useRef, useState } from "react";
import { Search } from "lucide-react";

import {
  PYTH_SOLANA_RECEIVER_PROGRAM_ID,
  classifyPythFeed,
  getSolanaRpcUrl,
  type SolanaCluster,
} from "../../config/solana";
import { formatPythPrice } from "../../lib/links";
import { parseSolanaPubkey } from "../../solana/base58";
import {
  buildResolveBetInstruction,
  buildResolvePoolInstruction,
  decodePriceUpdateV2,
  isTouchConditionMet,
  isValidExpiryCrossingAnchor,
  priceUpdateVerificationTag,
  resolveExpiryOutcome,
  type PriceUpdateV2Data,
  type PythConfig,
} from "../../solana/codecs";
import { decodeSolanaOpenBetError } from "../../solana/errors";
import {
  discoverOnChainPythPriceUpdates,
  fetchHermesLatestPriceUpdate,
  fetchHermesTimestampPriceUpdate,
  selectBestPythAccountForMarket,
} from "../../solana/hermes";
import { SolanaRpcClient } from "../../solana/rpc";
import { formatUtcTimestamp } from "../guards";
import { useI18n } from "../Providers";
import { useRuntimeEndpoints } from "../runtime-settings";
import {
  Card,
  DataRow,
  Field,
  InlineAlert,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  Spinner,
  StatusPill,
} from "../ui";
import * as SolanaProviderModule from "./SolanaProvider";
import { useSolana } from "./SolanaProvider";
import { formatPythFeedSymbol } from "./solana-view-helpers";
import { SOLANA_PANEL_CLASS } from "./SolanaWitnessStudio";

const MAX_INT64 = (1n << 63n) - 1n;

export interface SolanaPythStudioProps {
  programId: string;
  marketKind: "Core" | "Pool";
  marketPda: string;
  observationStart: bigint;
  expiry: bigint;
  resolveDeadline: bigint;
  config: PythConfig;
  outcomeLabels: { outcome1: string; outcome2: string };
  writeAllowed: boolean;
  onResolved?: () => void;
  cluster?: SolanaCluster;
}

type InspectedPriceUpdate = PriceUpdateV2Data & {
  __inspectedAccount?: string;
};

function normalizePythFeedId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const body =
    trimmed.startsWith("0x") || trimmed.startsWith("0X")
      ? trimmed.slice(2)
      : trimmed;
  if (!/^[0-9a-fA-F]{64}$/.test(body)) return null;
  return `0x${body.toLowerCase()}`;
}

/**
 * Validates every invariant enforced by the on-chain `parse_price_update_v2`
 * helper. Any failure must fail closed: no crossing-anchor claim, no touch
 * claim, and no submit.
 */
export function isValidPythPriceUpdateForConfig(
  decoded: PriceUpdateV2Data,
  config: PythConfig,
): boolean {
  if (decoded === null || decoded === undefined || typeof decoded !== "object") {
    return false;
  }
  const expectedFeed = normalizePythFeedId(config.feedId);
  const actualFeed = normalizePythFeedId(decoded.feedId);
  if (
    expectedFeed === null ||
    actualFeed === null ||
    expectedFeed !== actualFeed
  ) {
    return false;
  }
  const decodedExpo =
    (decoded as { exponent?: number }).exponent ??
    (decoded as { expo?: number }).expo;
  if (typeof decodedExpo !== "number" || decodedExpo !== config.expectedExpo) {
    return false;
  }
  if (!(decoded.conf <= config.maxConf)) return false;
  if (!(decoded.price > 0n)) return false;
  if (!(decoded.prevPublishTime > 0n)) return false;
  if (
    config.maxStaleness < 0n ||
    config.maxStaleness > MAX_INT64 ||
    config.touchChallengeWindow < 0n ||
    config.touchChallengeWindow > MAX_INT64
  ) {
    return false;
  }
  return true;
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

function resolveExpiryPrediction(
  config: PythConfig,
  price: bigint,
): 1 | 2 | null {
  if (config.mode === "ExpiryGte" || config.mode === "ExpiryLte") {
    return resolveExpiryOutcome(config.mode, price, config.targetPrice);
  }
  return null;
}

function formatTouchCondition(
  config: PythConfig,
  price: bigint,
): boolean {
  if (config.mode === "TouchGte" || config.mode === "TouchLte") {
    return isTouchConditionMet(config.mode, price, config.targetPrice);
  }
  return false;
}

export function SolanaPythStudio({
  programId,
  marketKind,
  marketPda,
  observationStart,
  expiry,
  resolveDeadline,
  config,
  outcomeLabels,
  writeAllowed,
  onResolved,
  cluster,
}: SolanaPythStudioProps) {
  const { dict } = useI18n();
  const { pythHermesUrl } = useRuntimeEndpoints();
  const solana = useSolana();
  const { rpc, submitInstructions, solanaWallet, activeCluster } = solana;
  const targetCluster = cluster ?? activeCluster;
  const clusterRpc =
    typeof solana.getRpcForCluster === "function"
      ? solana.getRpcForCluster(targetCluster)
      : targetCluster === activeCluster
        ? rpc
        : new SolanaRpcClient({ url: getSolanaRpcUrl(targetCluster) });
  const { clockNow: solanaClockNow } = useSolanaClockSafe(cluster);

  const [priceUpdateAccount, setPriceUpdateAccount] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspected, setInspected] = useState<PriceUpdateV2Data | null>(null);
  const [isTouchClaim, setIsTouchClaim] = useState(true);
  const [txError, setTxError] = useState<string | null>(null);
  const [txSuccess, setTxSuccess] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [hermesChecking, setHermesChecking] = useState(false);
  const [hermesError, setHermesError] = useState<string | null>(null);
  const [hermesNotice, setHermesNotice] = useState<string | null>(null);
  const inspectSeqRef = useRef(0);
  const latestInputPubkeyRef = useRef<string | null>(null);

  const parsedAccount = parseSolanaPubkey(priceUpdateAccount);
  latestInputPubkeyRef.current = parsedAccount;
  const inspectedRecord = inspected as InspectedPriceUpdate | null;
  const inspectedAccount = inspectedRecord?.__inspectedAccount;
  const inspectedMatchesAccount =
    inspected !== null &&
    (inspectedAccount === undefined ||
      (parsedAccount !== null && inspectedAccount === parsedAccount));
  const activeInspected =
    inspected !== null && inspectedMatchesAccount ? inspected : null;
  const isTouchMode = config.mode === "TouchGte" || config.mode === "TouchLte";
  const isExpiryMode = !isTouchMode;
  const isNoTouchMode = isTouchMode && !isTouchClaim;
  const expiryStalenessValid =
    !isExpiryMode || expiry + config.maxStaleness <= MAX_INT64;
  const inspectedValid =
    activeInspected !== null &&
    isValidPythPriceUpdateForConfig(activeInspected, config);
  const inspectedExpo =
    activeInspected !== null
      ? (activeInspected as { exponent?: number }).exponent ??
        activeInspected.expo
      : null;
  const inspectedDisplayExpo = inspectedExpo ?? activeInspected?.expo;
  const canFormatInspected =
    activeInspected !== null &&
    typeof activeInspected.price === "bigint" &&
    typeof activeInspected.conf === "bigint" &&
    typeof inspectedDisplayExpo === "number" &&
    Number.isInteger(inspectedDisplayExpo);
  const expiryNotReached =
    isExpiryMode && solanaClockNow !== null && solanaClockNow < expiry;
  const deadlinePassed =
    solanaClockNow !== null && solanaClockNow > resolveDeadline;
  const feedClassification = classifyPythFeed(config.feedId);
  const feedSymbol = formatPythFeedSymbol(config.feedId).label;

  const crossingAnchorValid =
    activeInspected !== null &&
    inspectedValid &&
    isExpiryMode &&
    expiryStalenessValid
      ? isValidExpiryCrossingAnchor({
          prevPublishTime: activeInspected.prevPublishTime,
          publishTime: activeInspected.publishTime,
          expiry,
          maxStaleness: config.maxStaleness,
        })
      : false;
  const predictedOutcome =
    activeInspected !== null &&
    inspectedValid &&
    isExpiryMode &&
    expiryStalenessValid
      ? resolveExpiryPrediction(config, activeInspected.price)
      : null;
  const touchWindowValid =
    activeInspected !== null && inspectedValid && isTouchMode
      ? activeInspected.publishTime >= observationStart &&
        activeInspected.publishTime <= expiry
      : false;
  const touchConditionMet =
    activeInspected !== null && inspectedValid && isTouchMode
      ? formatTouchCondition(config, activeInspected.price)
      : false;
  const touchChallengeWindowValid =
    config.touchChallengeWindow >= 0n &&
    config.touchChallengeWindow <= MAX_INT64;
  const challengeEnd = expiry + config.touchChallengeWindow;
  const noTouchReady =
    isNoTouchMode &&
    touchChallengeWindowValid &&
    solanaClockNow !== null &&
    solanaClockNow >= expiry &&
    solanaClockNow >= challengeEnd &&
    solanaClockNow <= resolveDeadline;

  const handleInspect = async () => {
    setInspectError(null);
    setTxError(null);
    setTxSuccess(false);
    const seq = (inspectSeqRef.current += 1);
    const targetAccount = parseSolanaPubkey(priceUpdateAccount);
    latestInputPubkeyRef.current = targetAccount;
    if (targetAccount === null) {
      setInspected(null);
      setInspectError(dict.solana.tx.invalidPubkey);
      setInspecting(false);
      return;
    }
    setInspecting(true);
    try {
      const info = await clusterRpc.getAccountInfo(targetAccount);
      if (
        seq !== inspectSeqRef.current ||
        latestInputPubkeyRef.current !== targetAccount
      ) {
        return;
      }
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
      const boundDecoded: InspectedPriceUpdate = {
        ...decoded,
        __inspectedAccount: targetAccount,
      };
      setInspected(boundDecoded);
    } catch {
      if (
        seq !== inspectSeqRef.current ||
        latestInputPubkeyRef.current !== targetAccount
      ) {
        return;
      }
      setInspected(null);
      setInspectError(dict.solana.pyth.preflightError);
    } finally {
      if (seq === inspectSeqRef.current) {
        setInspecting(false);
      }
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
      const result = await discoverOnChainPythPriceUpdates(
        clusterRpc,
        config.feedId,
        { hints },
      );
      const criteria = isTouchMode
        ? {
            purpose: "touch" as const,
            feedId: config.feedId,
            expectedExpo: config.expectedExpo,
            maxConf: config.maxConf,
            targetPrice: config.targetPrice,
            mode: config.mode,
            observationStart,
            expiry,
          }
        : {
            purpose: "expiry" as const,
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
          ...(solanaClockNow !== null
            ? { now: solanaClockNow, maxStaleness: config.maxStaleness }
            : {}),
        });
      }
      if (best === null) {
        setDiscoverError(dict.v11.noMatchingOnChainPyth);
        return;
      }
      const seq = (inspectSeqRef.current += 1);
      setPriceUpdateAccount(best.address);
      latestInputPubkeyRef.current = best.address;
      let decoded = best.decoded;
      if (typeof clusterRpc.getAccountInfo === "function") {
        try {
          const info = await clusterRpc.getAccountInfo(best.address);
          if (
            info !== null &&
            info.owner === PYTH_SOLANA_RECEIVER_PROGRAM_ID &&
            priceUpdateVerificationTag(info.data) === "Full"
          ) {
            decoded = decodePriceUpdateV2(info.data);
          }
        } catch {
          // Fall back to the already-decoded discovery payload.
        }
      }
      if (
        seq !== inspectSeqRef.current ||
        latestInputPubkeyRef.current !== best.address
      ) {
        return;
      }
      if (!isValidPythPriceUpdateForConfig(decoded, config)) {
        setInspected(null);
        setInspectError(dict.errors.solana.InvalidPythAccount);
        return;
      }
      const boundDecoded: InspectedPriceUpdate = {
        ...decoded,
        __inspectedAccount: best.address,
      };
      setInspected(boundDecoded);
    } catch {
      setDiscoverError(dict.v11.noMatchingOnChainPyth);
    } finally {
      setDiscovering(false);
    }
  };

  const handleCheckHermes = async () => {
    setHermesError(null);
    setHermesNotice(null);
    setHermesChecking(true);
    try {
      const useTimestamp =
        isExpiryMode &&
        solanaClockNow !== null &&
        solanaClockNow >= expiry;
      const update = useTimestamp
        ? await fetchHermesTimestampPriceUpdate(config.feedId, expiry, {
            baseUrl: pythHermesUrl,
          })
        : await fetchHermesLatestPriceUpdate(config.feedId, {
            baseUrl: pythHermesUrl,
          });
      const price = formatPythPrice(update.price.price, update.price.expo);
      const conf = formatPythPrice(update.price.conf, update.price.expo);
      const prevPublishTime =
        update.prevPublishTime ?? update.prev_publish_time;
      setHermesNotice(
        `${dict.v11.hermesLatestLabel}: ${price} · conf ${conf} · expo ${
          update.price.expo
        } · ${dict.solana.pyth.publishTimeLabel} ${formatUtcTimestamp(
          update.price.publishTime,
        )}${
          prevPublishTime !== null
            ? ` · ${dict.solana.pyth.prevPublishTimeLabel} ${formatUtcTimestamp(
                prevPublishTime,
              )}`
            : ""
        }`,
      );
    } catch (error) {
      setHermesError(
        error instanceof Error ? error.message : dict.common.rpcError,
      );
    } finally {
      setHermesChecking(false);
    }
  };

  const walletPublicKey =
    typeof solanaWallet?.publicKey === "string" &&
    solanaWallet.publicKey.length > 0
      ? solanaWallet.publicKey
      : null;
  const proofValidForMode = isNoTouchMode
    ? true
    : activeInspected !== null &&
      inspectedValid &&
      parsedAccount !== null &&
      (isExpiryMode
        ? crossingAnchorValid
        : touchWindowValid && touchConditionMet);

  const canSubmit = isNoTouchMode
    ? writeAllowed &&
      !submitting &&
      walletPublicKey !== null &&
      solanaClockNow !== null &&
      solanaClockNow >= expiry &&
      solanaClockNow >= challengeEnd &&
      solanaClockNow <= resolveDeadline &&
      noTouchReady
    : writeAllowed &&
      !submitting &&
      proofValidForMode &&
      solanaClockNow !== null &&
      !deadlinePassed &&
      !expiryNotReached;

  const handleSubmit = async () => {
    setTxError(null);
    setTxSuccess(false);
    if (!canSubmit) return;
    if (walletPublicKey === null) {
      setTxError(dict.solana.tx.notConnected);
      return;
    }
    const proofAccount = isNoTouchMode
      ? parseSolanaPubkey(priceUpdateAccount) ?? marketPda
      : parsedAccount;
    if (proofAccount === null) return;
    const outcomeOrFlag = isExpiryMode ? 0 : isTouchClaim ? 1 : 0;
    setSubmitting(true);
    try {
      const instruction =
        marketKind === "Core"
          ? buildResolveBetInstruction({
              programId,
              betPda: marketPda,
              proofAccount,
              args: { outcomeOrFlag },
            })
          : buildResolvePoolInstruction({
              programId,
              poolPda: marketPda,
              proofAccount,
              args: { outcomeOrFlag },
            });
      await submitInstructions([instruction], cluster ? { cluster } : undefined);
      setTxSuccess(true);
      await onResolved?.();
    } catch (error) {
      setTxError(decodeSolanaOpenBetError(error, dict, programId));
    } finally {
      setSubmitting(false);
    }
  };

  const predictedLabel =
    predictedOutcome === 1
      ? outcomeLabels.outcome1
      : predictedOutcome === 2
        ? outcomeLabels.outcome2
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
          <DataRow label={dict.solana.pyth.feedLabel}>{feedSymbol}</DataRow>
          <DataRow label={dict.solana.pyth.modeLabel}>
            {dict.solana.pyth.modes[config.mode]}
          </DataRow>
          <DataRow label={dict.solana.pyth.targetPriceLabel}>
            {formatPythPrice(config.targetPrice, config.expectedExpo)}
          </DataRow>
          <DataRow label={dict.solana.coreDetail.outcome1Label}>
            {outcomeLabels.outcome1}
          </DataRow>
          <DataRow label={dict.solana.coreDetail.outcome2Label}>
            {outcomeLabels.outcome2}
          </DataRow>
        </dl>

        <p className="text-xs text-[var(--muted)]">
          {dict.solana.pyth.modeDescriptions[config.mode]}
        </p>

        {isTouchMode ? (
          <div className="space-y-2">
            <p className="text-[13px] font-medium text-[var(--fg)]">
              {dict.solana.pyth.touchClaimLabel}
            </p>
            <div className="grid gap-2 text-sm sm:grid-cols-2">
              <label className="flex cursor-pointer items-center gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] px-3.5 py-3 font-medium transition-colors hover:border-[var(--border-strong)] has-[:checked]:border-[var(--border-strong)] has-[:checked]:bg-[var(--surface)]">
                <input
                  type="radio"
                  name="pyth-touch-claim"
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
                  name="pyth-touch-claim"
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
            {!isTouchClaim && !noTouchReady ? (
              <InlineAlert tone="plain">
                {touchChallengeWindowValid
                  ? dict.errors.solana.TouchChallengeWindowActive
                  : dict.errors.solana.InvalidPythConfig}
              </InlineAlert>
            ) : null}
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
                const nextValue = event.target.value;
                inspectSeqRef.current += 1;
                latestInputPubkeyRef.current = parseSolanaPubkey(nextValue);
                setPriceUpdateAccount(nextValue);
                setInspecting(false);
                setInspected(null);
                setInspectError(null);
                setTxError(null);
                setTxSuccess(false);
              }}
              spellCheck={false}
              autoComplete="off"
              className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
            />
            <button
              type="button"
              onClick={() => void handleInspect()}
              disabled={inspecting}
              className={SECONDARY_BUTTON_CLASS}
            >
              {inspecting ? <Spinner /> : <Search aria-hidden className="h-4 w-4" />}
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
              {discovering ? <Spinner /> : <Search aria-hidden className="h-4 w-4" />}
              {dict.v11.discoverPythAction}
            </button>
            <button
              type="button"
              onClick={() => void handleCheckHermes()}
              disabled={hermesChecking}
              className={SECONDARY_BUTTON_CLASS}
            >
              {hermesChecking ? <Spinner /> : null}
              {dict.v11.checkHermesAction}
            </button>
          </div>
        </Field>

        {inspectError ? <InlineAlert tone="plain">{inspectError}</InlineAlert> : null}
        {discoverError ? (
          <InlineAlert tone="plain">{discoverError}</InlineAlert>
        ) : null}
        {hermesError ? <InlineAlert tone="plain">{hermesError}</InlineAlert> : null}
        {hermesNotice ? (
          <InlineAlert tone="plain">{hermesNotice}</InlineAlert>
        ) : null}

        {activeInspected ? (
          <div className={SOLANA_PANEL_CLASS}>
            <dl>
              <DataRow label={dict.solana.pyth.observedPriceLabel}>
                {canFormatInspected
                  ? formatPythPrice(
                      activeInspected.price,
                      inspectedDisplayExpo as number,
                    )
                  : String(activeInspected.price ?? "")}
              </DataRow>
              <DataRow label={dict.solana.pyth.observedConfLabel}>
                {canFormatInspected
                  ? `${formatPythPrice(activeInspected.conf, inspectedDisplayExpo as number)} (${String(activeInspected.conf)})`
                  : String(activeInspected.conf ?? "")}
              </DataRow>
              <DataRow label={dict.solana.pyth.observedExpoLabel}>
                {String(inspectedDisplayExpo ?? "")}
              </DataRow>
              <DataRow label={dict.solana.pyth.publishTimeLabel}>
                {activeInspected.publishTime !== null &&
                activeInspected.publishTime !== undefined
                  ? `${formatUtcTimestamp(activeInspected.publishTime)} (${String(activeInspected.publishTime)})`
                  : ""}
              </DataRow>
              <DataRow label={dict.solana.pyth.prevPublishTimeLabel}>
                {activeInspected.prevPublishTime !== null &&
                activeInspected.prevPublishTime !== undefined
                  ? `${formatUtcTimestamp(activeInspected.prevPublishTime)} (${String(activeInspected.prevPublishTime)})`
                  : ""}
              </DataRow>
            </dl>

            {!inspectedValid ? (
              <InlineAlert tone="strong">
                {dict.errors.solana.InvalidPythAccount}
              </InlineAlert>
            ) : isExpiryMode ? (
              <div className="space-y-2">
                <InlineAlert tone={expiryStalenessValid && crossingAnchorValid ? "success" : "warn"}>
                  {!expiryStalenessValid
                    ? dict.errors.solana.InvalidPythConfig
                    : crossingAnchorValid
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
          <InlineAlert tone="plain">
            {dict.errors.solana.ExpiryNotReached}
          </InlineAlert>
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
          <InlineAlert tone="success">
            {dict.solana.pyth.resolveSuccess}
          </InlineAlert>
        ) : null}
      </div>
    </Card>
  );
}
