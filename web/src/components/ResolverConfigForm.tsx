"use client";

import { useEffect, useMemo } from "react";
import { Plus, Trash2 } from "lucide-react";

import { classifyPriceFeed } from "../config/deployments";
import { formatTemplate } from "../i18n";
import {
  MAX_MULTISIG_WITNESSES,
  MIN_TOUCH_CHALLENGE_WINDOW,
  PRICE_MODE,
  formatTokenAmount,
  type PriceMode,
} from "../lib";
import { evaluateDeadlineBuffer, type DeadlineBufferStatus } from "../lib/math";
import { useDeploymentOverride, useI18n } from "./Providers";
import { useChainlinkFeed } from "./hooks";
import {
  formatUtcTimestamp,
  parseAddressField,
  parseIntegerBigInt,
  resolverErrorMessage,
  resolveResolverForm,
  type ResolverFormState,
  type ResolverResolution,
} from "./guards";
import {
  Card,
  Field,
  InlineAlert,
  INPUT_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
  StatusPill,
} from "./ui";

const PRICE_MODES: PriceMode[] = [
  PRICE_MODE.EXPIRY_GTE,
  PRICE_MODE.EXPIRY_LTE,
  PRICE_MODE.TOUCH_GTE,
  PRICE_MODE.TOUCH_LTE,
];

const PRICE_MODE_KEYS = ["EXPIRY_GTE", "EXPIRY_LTE", "TOUCH_GTE", "TOUCH_LTE"] as const;

export function ResolverConfigForm({
  state,
  onChange,
  numOutcomes,
  expiry,
  resolveDeadline,
  stakeTokenDecimals,
  stakeTokenSymbol,
  onResolutionChange,
}: {
  state: ResolverFormState;
  onChange: (next: ResolverFormState) => void;
  numOutcomes: number;
  expiry: bigint | null;
  resolveDeadline: bigint | null;
  stakeTokenDecimals?: number | null;
  stakeTokenSymbol?: string;
  onResolutionChange: (resolution: ResolverResolution) => void;
}) {
  const { dict } = useI18n();
  const { activeChainId, resolvedDeployment } = useDeploymentOverride();
  const feedAddress =
    state.kind === "chainlinkPrice" ? parseAddressField(state.priceFeed) : null;
  const feed = useChainlinkFeed(feedAddress, activeChainId);
  const feedMatchesInput = Boolean(
    feedAddress && feed.feedAddress?.toLowerCase() === feedAddress.toLowerCase(),
  );
  const feedReady = Boolean(feedAddress && feedMatchesInput && !feed.isLoading);
  const feedDecimals = feedReady ? feed.decimals : null;
  const feedClassification = feedAddress
    ? classifyPriceFeed(activeChainId, feedAddress, resolvedDeployment)
    : null;

  const resolution = useMemo(
    () =>
      resolveResolverForm(state, {
        numOutcomes,
        expiry,
        resolveDeadline,
        resolvedDeployment,
        feedDecimals,
        stakeTokenDecimals,
      }),
    [
      state,
      numOutcomes,
      expiry,
      resolveDeadline,
      resolvedDeployment,
      feedDecimals,
      stakeTokenDecimals,
    ],
  );

  const resolutionKey = useMemo(
    () =>
      JSON.stringify([
        resolution.ok,
        resolution.resolverAddress,
        resolution.resolverData,
        resolution.errorCode,
        resolution.errorDetail,
        resolution.deadlineBuffer,
      ]),
    [resolution],
  );

  useEffect(() => {
    onResolutionChange(resolution);
    // The serialized key captures every parent-visible change without depending on object identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolutionKey]);

  const update = (patch: Partial<ResolverFormState>) => {
    onChange({ ...state, ...patch });
  };

  const updateWitness = (index: number, value: string) => {
    const next = state.witnesses.slice();
    next[index] = value;
    update({ witnesses: next });
  };

  const addWitness = () => {
    if (state.witnesses.length >= MAX_MULTISIG_WITNESSES) return;
    update({ witnesses: [...state.witnesses, ""] });
  };

  const removeWitness = (index: number) => {
    if (state.witnesses.length <= 1) return;
    const next = state.witnesses.filter((_, itemIndex) => itemIndex !== index);
    update({
      witnesses: next,
      threshold: Math.min(state.threshold, Math.max(1, next.length)),
    });
  };

  const updateArbiter = (index: number, value: string) => {
    const next = state.arbiters.slice();
    next[index] = value;
    update({ arbiters: next });
  };

  const addArbiter = () => {
    if (state.arbiters.length >= MAX_MULTISIG_WITNESSES) return;
    update({ arbiters: [...state.arbiters, ""] });
  };

  const removeArbiter = (index: number) => {
    if (state.arbiters.length <= 1) return;
    const next = state.arbiters.filter((_, itemIndex) => itemIndex !== index);
    update({
      arbiters: next,
      arbiterThreshold: Math.min(state.arbiterThreshold, Math.max(1, next.length)),
    });
  };

  const isExpiryMode = state.mode === PRICE_MODE.EXPIRY_GTE || state.mode === PRICE_MODE.EXPIRY_LTE;
  const isTouchMode = state.kind === "chainlinkPrice" && !isExpiryMode;

  let bufferStatus: DeadlineBufferStatus | null = null;
  if (state.kind === "chainlinkPrice" && expiry !== null && resolveDeadline !== null) {
    if (isExpiryMode) {
      bufferStatus = evaluateDeadlineBuffer("expiry", expiry, 0n, resolveDeadline);
    } else {
      const parsedWindow = parseIntegerBigInt(state.touchChallengeWindow);
      bufferStatus =
        parsedWindow === null
          ? "invalid"
          : evaluateDeadlineBuffer("touch", expiry, parsedWindow, resolveDeadline);
    }
  }

  const bufferMessage =
    bufferStatus === "invalid"
      ? dict.resolvers.chainlinkPrice.deadlineBuffer.invalid
      : bufferStatus === "zero-buffer"
        ? dict.resolvers.chainlinkPrice.deadlineBuffer.zeroBuffer
        : bufferStatus === "tight-buffer"
          ? dict.resolvers.chainlinkPrice.deadlineBuffer.tightBuffer
          : bufferStatus === "healthy"
            ? dict.resolvers.chainlinkPrice.deadlineBuffer.healthy
            : null;

  const errorText =
    resolution.errorCode === "feedUnavailable" &&
    (feed.isLoading || (feedAddress !== null && !feedMatchesInput))
      ? dict.common.loading
      : resolverErrorMessage(resolution.errorCode, resolution.errorDetail, dict);

  const thresholdMax = Math.max(1, state.witnesses.length);
  const thresholdValue = Math.min(Math.max(1, state.threshold), thresholdMax);
  const arbiterThresholdMax = Math.max(1, state.arbiters.length);
  const arbiterThresholdValue = Math.min(
    Math.max(1, state.arbiterThreshold),
    arbiterThresholdMax,
  );
  const chainlinkDisabled = numOutcomes !== 2;
  const optimisticDisabled = !resolvedDeployment.contracts?.optimisticBondResolver;

  return (
    <Card title={dict.common.resolver}>
      <div className="space-y-4">
        <div className="grid gap-2 sm:grid-cols-3">
          <button
            type="button"
            onClick={() => update({ kind: "socialMultisig" })}
            className={`border p-3 text-left transition-colors ${
              state.kind === "socialMultisig"
                ? "border-[var(--border-strong)] bg-[var(--surface)]"
                : "border-[var(--border)] hover:border-[var(--border-strong)]"
            }`}
          >
            <p className="text-sm font-semibold">{dict.resolvers.socialMultisig.title}</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              {dict.resolvers.socialMultisig.description}
            </p>
          </button>
          <button
            type="button"
            disabled={chainlinkDisabled}
            onClick={() => update({ kind: "chainlinkPrice" })}
            className={`border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              state.kind === "chainlinkPrice"
                ? "border-[var(--border-strong)] bg-[var(--surface)]"
                : "border-[var(--border)] hover:border-[var(--border-strong)]"
            }`}
          >
            <p className="text-sm font-semibold">{dict.resolvers.chainlinkPrice.title}</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              {chainlinkDisabled
                ? dict.errors.UnsupportedOutcomeCount
                : dict.resolvers.chainlinkPrice.description}
            </p>
          </button>
          <button
            type="button"
            disabled={optimisticDisabled}
            onClick={() => update({ kind: "optimisticBond" })}
            className={`border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              state.kind === "optimisticBond"
                ? "border-[var(--border-strong)] bg-[var(--surface)]"
                : "border-[var(--border)] hover:border-[var(--border-strong)]"
            }`}
          >
            <p className="text-sm font-semibold">{dict.resolvers.optimisticBond.title}</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              {dict.resolvers.optimisticBond.description}
            </p>
          </button>
        </div>

        {state.kind === "optimisticBond" ? (
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-3">
              <Field
                label={dict.resolvers.optimisticBond.bondAmount}
                hint={stakeTokenSymbol ? `${stakeTokenSymbol}` : undefined}
              >
                <input
                  type="text"
                  inputMode="decimal"
                  value={state.bondAmount}
                  onChange={(event) => update({ bondAmount: event.target.value })}
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <Field label={dict.resolvers.optimisticBond.challengeWindow}>
                <input
                  type="text"
                  inputMode="numeric"
                  value={state.optimisticChallengeWindow}
                  onChange={(event) =>
                    update({ optimisticChallengeWindow: event.target.value })
                  }
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <Field label={dict.resolvers.optimisticBond.settlementBuffer}>
                <input
                  type="text"
                  inputMode="numeric"
                  value={state.settlementBuffer}
                  onChange={(event) => update({ settlementBuffer: event.target.value })}
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
            </div>

            <div className="space-y-2">
              <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                {dict.resolvers.optimisticBond.arbiters}
              </p>
              <div className="space-y-2">
                {state.arbiters.map((arbiter, index) => (
                  <div key={index} className="flex items-center gap-2">
                    <input
                      type="text"
                      value={arbiter}
                      onChange={(event) => updateArbiter(index, event.target.value)}
                      placeholder={dict.resolvers.optimisticBond.arbiterPlaceholder}
                      spellCheck={false}
                      autoComplete="off"
                      className={`${INPUT_CLASS} font-mono-tabular`}
                    />
                    <button
                      type="button"
                      onClick={() => removeArbiter(index)}
                      disabled={state.arbiters.length <= 1}
                      aria-label={dict.resolvers.optimisticBond.removeArbiter}
                      title={dict.resolvers.optimisticBond.removeArbiter}
                      className={`${SMALL_BUTTON_CLASS} shrink-0 px-2 py-2`}
                    >
                      <Trash2 aria-hidden className="h-3.5 w-3.5" />
                      <span>{dict.resolvers.optimisticBond.removeArbiter}</span>
                    </button>
                  </div>
                ))}
              </div>
              <button
                type="button"
                onClick={addArbiter}
                disabled={state.arbiters.length >= MAX_MULTISIG_WITNESSES}
                className={SMALL_BUTTON_CLASS}
              >
                <Plus aria-hidden className="h-3.5 w-3.5" />
                {dict.resolvers.optimisticBond.addArbiter}
              </button>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={dict.resolvers.optimisticBond.arbiterThreshold}>
                <select
                  value={arbiterThresholdValue}
                  onChange={(event) =>
                    update({ arbiterThreshold: Number(event.target.value) })
                  }
                  className={`${INPUT_CLASS} font-mono-tabular`}
                >
                  {Array.from({ length: arbiterThresholdMax }, (_, index) => index + 1).map(
                    (value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ),
                  )}
                </select>
              </Field>
              <div className="space-y-3 pt-1">
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={state.allowEarlyPropose}
                    onChange={(event) => update({ allowEarlyPropose: event.target.checked })}
                    className="mt-0.5 accent-[var(--accent)]"
                  />
                  <span>{dict.resolvers.optimisticBond.allowEarlyPropose}</span>
                </label>
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={state.forbidStakedArbiter}
                    onChange={(event) => update({ forbidStakedArbiter: event.target.checked })}
                    className="mt-0.5 accent-[var(--accent)]"
                  />
                  <span>{dict.resolvers.optimisticBond.forbidStakedArbiter}</span>
                </label>
              </div>
            </div>
          </div>
        ) : state.kind === "socialMultisig" ? (
          <div className="space-y-4">
            <div className="space-y-2">
              <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                {dict.resolvers.socialMultisig.witnessListLabel}
              </p>
              <div className="space-y-2">
                {state.witnesses.map((witness, index) => (
                  <div key={index} className="flex items-center gap-2">
                    <input
                      type="text"
                      value={witness}
                      onChange={(event) => updateWitness(index, event.target.value)}
                      placeholder={dict.resolvers.socialMultisig.witnessPlaceholder}
                      spellCheck={false}
                      autoComplete="off"
                      className={`${INPUT_CLASS} font-mono-tabular`}
                    />
                    <button
                      type="button"
                      onClick={() => removeWitness(index)}
                      disabled={state.witnesses.length <= 1}
                      aria-label={dict.resolvers.socialMultisig.removeWitness}
                      title={dict.resolvers.socialMultisig.removeWitness}
                      className={`${SMALL_BUTTON_CLASS} shrink-0 px-2 py-2`}
                    >
                      <Trash2 aria-hidden className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
              <button
                type="button"
                onClick={addWitness}
                disabled={state.witnesses.length >= MAX_MULTISIG_WITNESSES}
                className={SMALL_BUTTON_CLASS}
              >
                <Plus aria-hidden className="h-3.5 w-3.5" />
                {dict.resolvers.socialMultisig.addWitness}
              </button>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={dict.resolvers.socialMultisig.thresholdLabel}
                hint={dict.resolvers.socialMultisig.thresholdHint}
              >
                <select
                  value={thresholdValue}
                  onChange={(event) => update({ threshold: Number(event.target.value) })}
                  className={`${INPUT_CLASS} font-mono-tabular`}
                >
                  {Array.from({ length: thresholdMax }, (_, index) => index + 1).map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </Field>
              <div className="space-y-3 pt-1">
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={state.allowEarlyResolve}
                    onChange={(event) => update({ allowEarlyResolve: event.target.checked })}
                    className="mt-0.5 accent-[var(--accent)]"
                  />
                  <span>
                    <span className="block font-medium">
                      {dict.resolvers.socialMultisig.allowEarlyResolveLabel}
                    </span>
                    <span className="block text-xs text-[var(--muted)]">
                      {dict.resolvers.socialMultisig.allowEarlyResolveHint}
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={state.forbidStakedWitness}
                    onChange={(event) => update({ forbidStakedWitness: event.target.checked })}
                    className="mt-0.5 accent-[var(--accent)]"
                  />
                  <span>
                    <span className="block font-medium">
                      {dict.resolvers.socialMultisig.forbidStakedWitnessLabel}
                    </span>
                    <span className="block text-xs text-[var(--muted)]">
                      {dict.resolvers.socialMultisig.forbidStakedWitnessHint}
                    </span>
                  </span>
                </label>
              </div>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {chainlinkDisabled ? (
              <InlineAlert tone="plain">{dict.errors.UnsupportedOutcomeCount}</InlineAlert>
            ) : null}
            <Field label={dict.resolvers.chainlinkPrice.feedAddressLabel}>
              <input
                type="text"
                value={state.priceFeed}
                onChange={(event) => update({ priceFeed: event.target.value })}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>

            <div className="space-y-1 border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs">
              {feedAddress && feedClassification ? (
                <p className="flex flex-wrap items-center gap-2">
                  <span className="text-[var(--muted)]">
                    {dict.resolvers.chainlinkPrice.feedAddressLabel}:{" "}
                  </span>
                  <StatusPill>
                    {feedClassification.verified
                      ? dict.resolvers.chainlinkPrice.verifiedFeedBadge
                      : dict.resolvers.chainlinkPrice.unverifiedFeedBadge}
                  </StatusPill>
                </p>
              ) : null}
              {feedAddress && (feed.isLoading || !feedMatchesInput) ? (
                <p className="flex items-center gap-2 text-[var(--muted)]">
                  <Spinner />
                  {dict.common.loading}
                </p>
              ) : null}
              {!feed.isLoading && feedMatchesInput && feed.isError ? (
                <p className="text-[var(--muted)]">{dict.common.invalidInput}</p>
              ) : null}
              {feedReady && !feed.isError && feedDecimals !== null ? (
                <>
                  <p>
                    <span className="text-[var(--muted)]">
                      {dict.resolvers.chainlinkPrice.feedSymbolLabel}:{" "}
                    </span>
                    <span className="font-mono-tabular">{feed.symbol}</span>
                  </p>
                  <p>
                    <span className="text-[var(--muted)]">
                      {dict.resolvers.chainlinkPrice.decimalsLabel}:{" "}
                    </span>
                    <span className="font-mono-tabular">{feedDecimals}</span>
                  </p>
                  {feed.latestRound ? (
                    <p className="font-mono-tabular text-[var(--muted)]">
                      {formatTemplate(dict.resolvers.chainlinkPrice.foundRound, {
                        roundId: feed.latestRound.roundId.toString(),
                        answer: formatTokenAmount(feed.latestRound.answer, feedDecimals),
                        updatedAt: formatUtcTimestamp(feed.latestRound.updatedAt),
                      })}
                    </p>
                  ) : null}
                </>
              ) : null}
              {feedAddress && feedClassification && !feedClassification.verified ? (
                <p className="text-[var(--muted)]">
                  {dict.resolvers.chainlinkPrice.unverifiedFeedDescription}
                </p>
              ) : null}
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={dict.resolvers.chainlinkPrice.targetPriceLabel}>
                <input
                  type="text"
                  inputMode="decimal"
                  value={state.targetPrice}
                  onChange={(event) => update({ targetPrice: event.target.value })}
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <Field label={dict.resolvers.chainlinkPrice.modeLabel}>
                <select
                  value={state.mode}
                  onChange={(event) => {
                    const nextMode = Number(event.target.value) as PriceMode;
                    const nextIsExpiry =
                      nextMode === PRICE_MODE.EXPIRY_GTE || nextMode === PRICE_MODE.EXPIRY_LTE;
                    update({
                      mode: nextMode,
                      ...(nextIsExpiry
                        ? { touchChallengeWindow: "0" }
                        : {
                            touchChallengeWindow:
                              state.touchChallengeWindow.trim() === "" ||
                              state.touchChallengeWindow === "0"
                                ? "3600"
                                : state.touchChallengeWindow,
                          }),
                    });
                  }}
                  className={INPUT_CLASS}
                >
                  {PRICE_MODES.map((mode, index) => (
                    <option key={mode} value={mode}>
                      {dict.resolvers.chainlinkPrice.modes[PRICE_MODE_KEYS[index]]}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <p className="text-xs text-[var(--muted)]">
              {
                dict.resolvers.chainlinkPrice.modeDescriptions[
                  PRICE_MODE_KEYS[PRICE_MODES.indexOf(state.mode)]
                ]
              }
            </p>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={dict.resolvers.chainlinkPrice.maxStalenessLabel}
                hint={dict.resolvers.chainlinkPrice.maxStalenessHint}
              >
                <input
                  type="text"
                  inputMode="numeric"
                  value={state.maxStaleness}
                  onChange={(event) => update({ maxStaleness: event.target.value })}
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <Field
                label={dict.resolvers.chainlinkPrice.touchChallengeWindowLabel}
                hint={dict.resolvers.chainlinkPrice.touchChallengeWindowHint}
              >
                <input
                  type="text"
                  inputMode="numeric"
                  value={isExpiryMode ? "0" : state.touchChallengeWindow}
                  disabled={isExpiryMode}
                  onChange={(event) => update({ touchChallengeWindow: event.target.value })}
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
            </div>

            {isTouchMode ? (
              <p className="text-xs text-[var(--muted)]">
                {`${dict.resolvers.chainlinkPrice.touchChallengeWindowLabel}: >= ${MIN_TOUCH_CHALLENGE_WINDOW.toString()}`}
              </p>
            ) : null}

            {bufferMessage ? (
              <InlineAlert tone={bufferStatus === "invalid" ? "strong" : "plain"}>
                {bufferMessage}
              </InlineAlert>
            ) : null}
          </div>
        )}

        {errorText ? (
          <p className="border border-[var(--border-strong)] px-3 py-2 text-xs" role="alert">
            {errorText}
          </p>
        ) : null}
      </div>
    </Card>
  );
}
