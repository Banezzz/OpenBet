"use client";

import { useState } from "react";
import { Search } from "lucide-react";

import {
  PYTH_SOLANA_RECEIVER_PROGRAM_ID,
  classifyPythFeed,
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
import { formatUtcTimestamp } from "../guards";
import { useI18n } from "../Providers";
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
import { useSolana } from "./SolanaProvider";
import { formatPythFeedSymbol } from "./solana-view-helpers";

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
}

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
}: SolanaPythStudioProps) {
  const { dict } = useI18n();
  const { rpc, submitInstructions, solanaClockNow, solanaWallet } = useSolana();

  const [priceUpdateAccount, setPriceUpdateAccount] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspected, setInspected] = useState<PriceUpdateV2Data | null>(null);
  const [isTouchClaim, setIsTouchClaim] = useState(true);
  const [txError, setTxError] = useState<string | null>(null);
  const [txSuccess, setTxSuccess] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const parsedAccount = parseSolanaPubkey(priceUpdateAccount);
  const isTouchMode = config.mode === "TouchGte" || config.mode === "TouchLte";
  const isExpiryMode = !isTouchMode;
  const expiryNotReached =
    isExpiryMode && solanaClockNow !== null && solanaClockNow < expiry;
  const deadlinePassed =
    solanaClockNow !== null && solanaClockNow > resolveDeadline;
  const feedClassification = classifyPythFeed(config.feedId);
  const feedSymbol = formatPythFeedSymbol(config.feedId).label;

  const crossingAnchorValid =
    inspected !== null && isExpiryMode
      ? isValidExpiryCrossingAnchor({
          prevPublishTime: inspected.prevPublishTime,
          publishTime: inspected.publishTime,
          expiry,
          maxStaleness: config.maxStaleness,
        })
      : false;
  const predictedOutcome =
    inspected !== null && isExpiryMode
      ? resolveExpiryPrediction(config, inspected.price)
      : null;
  const touchWindowValid =
    inspected !== null && isTouchMode
      ? inspected.publishTime >= observationStart &&
        inspected.publishTime <= expiry
      : false;
  const touchConditionMet =
    inspected !== null && isTouchMode
      ? formatTouchCondition(config, inspected.price)
      : false;
  const noTouchReady =
    isTouchMode &&
    !isTouchClaim &&
    solanaClockNow !== null &&
    solanaClockNow >= expiry + config.touchChallengeWindow;

  const handleInspect = async () => {
    setInspectError(null);
    setTxError(null);
    setTxSuccess(false);
    const parsed = parseSolanaPubkey(priceUpdateAccount);
    if (parsed === null) {
      setInspected(null);
      setInspectError(dict.solana.tx.invalidPubkey);
      return;
    }
    setInspecting(true);
    try {
      const info = await rpc.getAccountInfo(parsed);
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
      setInspected(decoded);
    } catch {
      setInspected(null);
      setInspectError(dict.solana.pyth.preflightError);
    } finally {
      setInspecting(false);
    }
  };

  const proofValidForMode =
    inspected !== null &&
    parsedAccount !== null &&
    (isExpiryMode
      ? crossingAnchorValid
      : isTouchClaim
        ? touchWindowValid && touchConditionMet
        : true);

  const canSubmit =
    writeAllowed &&
    !submitting &&
    proofValidForMode &&
    solanaClockNow !== null &&
    !deadlinePassed &&
    !expiryNotReached &&
    (isTouchMode && !isTouchClaim ? noTouchReady : true);

  const handleSubmit = async () => {
    setTxError(null);
    setTxSuccess(false);
    if (!canSubmit || parsedAccount === null) return;
    if (!solanaWallet?.publicKey) {
      setTxError(dict.solana.tx.notConnected);
      return;
    }
    const outcomeOrFlag = isExpiryMode ? 0 : isTouchClaim ? 1 : 0;
    setSubmitting(true);
    try {
      const instruction =
        marketKind === "Core"
          ? buildResolveBetInstruction({
              programId,
              betPda: marketPda,
              proofAccount: parsedAccount,
              args: { outcomeOrFlag },
            })
          : buildResolvePoolInstruction({
              programId,
              poolPda: marketPda,
              proofAccount: parsedAccount,
              args: { outcomeOrFlag },
            });
      await submitInstructions([instruction]);
      setTxSuccess(true);
      await onResolved?.();
    } catch (error) {
      setTxError(decodeSolanaOpenBetError(error, dict));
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
        <StatusPill>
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
            <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
              {dict.solana.pyth.touchClaimLabel}
            </p>
            <div className="flex flex-wrap gap-3 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="pyth-touch-claim"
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
                  name="pyth-touch-claim"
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
            {!isTouchClaim && !noTouchReady ? (
              <InlineAlert tone="plain">
                {dict.errors.solana.TouchChallengeWindowActive}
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
                setPriceUpdateAccount(event.target.value);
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
          </div>
        </Field>

        {inspectError ? <InlineAlert tone="plain">{inspectError}</InlineAlert> : null}

        {inspected ? (
          <div className="space-y-3 border border-[var(--border)] bg-[var(--surface)] p-3">
            <dl>
              <DataRow label={dict.solana.pyth.observedPriceLabel}>
                {formatPythPrice(inspected.price, inspected.expo)}
              </DataRow>
              <DataRow label={dict.solana.pyth.observedConfLabel}>
                {`${formatPythPrice(inspected.conf, inspected.expo)} (${inspected.conf.toString()})`}
              </DataRow>
              <DataRow label={dict.solana.pyth.observedExpoLabel}>
                {String(inspected.expo)}
              </DataRow>
              <DataRow label={dict.solana.pyth.publishTimeLabel}>
                {`${formatUtcTimestamp(inspected.publishTime)} (${inspected.publishTime.toString()})`}
              </DataRow>
              <DataRow label={dict.solana.pyth.prevPublishTimeLabel}>
                {`${formatUtcTimestamp(inspected.prevPublishTime)} (${inspected.prevPublishTime.toString()})`}
              </DataRow>
            </dl>

            {isExpiryMode ? (
              <div className="space-y-2">
                <InlineAlert tone="plain">
                  {crossingAnchorValid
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
          className={PRIMARY_BUTTON_CLASS}
        >
          {submitting ? <Spinner /> : null}
          {dict.solana.pyth.resolveAction}
        </button>
        {txError ? <InlineAlert tone="plain">{txError}</InlineAlert> : null}
        {txSuccess ? (
          <InlineAlert tone="plain">
            {dict.solana.pyth.resolveSuccess}
          </InlineAlert>
        ) : null}
      </div>
    </Card>
  );
}
