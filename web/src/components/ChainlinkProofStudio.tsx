"use client";

import { useRef, useState } from "react";
import { useAccount, usePublicClient, useSwitchChain, useWalletClient } from "wagmi";
import {
  BaseError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  type Address,
  type PublicClient,
} from "viem";

import { AggregatorV3InterfaceABI } from "../abi/AggregatorV3Interface";
import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { OpenBetOrderABI } from "../abi/OpenBetOrder";
import { OpenBetPoolABI } from "../abi/OpenBetPool";
import { getSupportedChain } from "../config/chains";
import { formatTemplate } from "../i18n";
import {
  PRICE_MODE,
  encodeChainlinkProof,
  findExpiryAnchorRound,
  formatTokenAmount,
  scanTouchRoundDetailed,
  type ChainlinkConfig,
  type ChainlinkRoundData,
} from "../lib";
import { decodeOpenBetError } from "../lib/errors";
import { useChainTimestamp, useDeploymentOverride, useI18n } from "./Providers";
import {
  formatUtcTimestamp,
  parseUint80Input,
} from "./guards";
import { simulateAndWriteContract, waitForSuccessfulReceipt } from "./tx";
import {
  Card,
  DataRow,
  Field,
  InlineAlert,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
} from "./ui";

const MODE_KEYS = ["EXPIRY_GTE", "EXPIRY_LTE", "TOUCH_GTE", "TOUCH_LTE"] as const;

export interface ChainlinkProofStudioProps {
  kind: "core" | "pool" | "order";
  chainId: number;
  coreAddress: Address;
  marketId: bigint;
  expiry: bigint;
  resolveDeadline: bigint;
  /** OpenBetCore: bet.lockedAt; OpenBetPool: pool.bettingCloseTime. */
  observationStart: bigint;
  chainNow: bigint | null;
  chainlinkConfig: ChainlinkConfig;
  feedDecimals: number | null;
  feedSymbol: string;
  writeDisabled?: boolean;
  onResolved: () => void | Promise<void>;
}

function collectErrorText(error: unknown): string {
  const parts: string[] = [];
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  for (let index = 0; index < queue.length && index < 16; index += 1) {
    const current = queue[index];
    if (!current) continue;
    if (typeof current === "string") {
      parts.push(current);
      continue;
    }
    if (typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const record = current as Record<string, unknown>;
    for (const key of ["name", "shortMessage", "details", "reason", "message"]) {
      if (typeof record[key] === "string") parts.push(record[key] as string);
    }
    for (const key of ["cause", "error", "originalError"]) {
      if (record[key]) queue.push(record[key]);
    }
  }
  return parts.join(" | ");
}

function isOnChainRevertError(error: unknown): boolean {
  if (error instanceof BaseError) {
    const matched = error.walk(
      (err) =>
        err instanceof ContractFunctionRevertedError ||
        err instanceof ExecutionRevertedError,
    );
    if (matched) return true;
  }
  return /revert|no data present/i.test(`${String(error)} ${collectErrorText(error)}`);
}

async function readRound(
  publicClient: PublicClient,
  feedAddress: Address,
  roundId: bigint,
): Promise<ChainlinkRoundData | null> {
  try {
    const result = await publicClient.readContract({
      address: feedAddress,
      abi: AggregatorV3InterfaceABI,
      functionName: "getRoundData",
      args: [roundId],
    });
    if (result[3] === 0n) return null;
    return {
      roundId: result[0],
      answer: result[1],
      startedAt: result[2],
      updatedAt: result[3],
      answeredInRound: result[4],
    };
  } catch (error) {
    // A missing/zero round reverts on-chain. Transport and RPC outages must
    // propagate so the UI reports the real error instead of "no round found".
    if (isOnChainRevertError(error)) return null;
    throw error;
  }
}

async function readLatestRound(
  publicClient: PublicClient,
  feedAddress: Address,
): Promise<ChainlinkRoundData | null> {
  const result = await publicClient.readContract({
    address: feedAddress,
    abi: AggregatorV3InterfaceABI,
    functionName: "latestRoundData",
  });
  if (result[3] === 0n) return null;
  return {
    roundId: result[0],
    answer: result[1],
    startedAt: result[2],
    updatedAt: result[3],
    answeredInRound: result[4],
  };
}

export function ChainlinkProofStudio({
  kind,
  chainId,
  coreAddress,
  marketId,
  expiry,
  resolveDeadline,
  observationStart,
  chainNow,
  chainlinkConfig,
  feedDecimals,
  feedSymbol,
  writeDisabled = false,
  onResolved,
}: ChainlinkProofStudioProps) {
  const { dict } = useI18n();
  const { walletChainId } = useDeploymentOverride();
  const { refreshChainTimestamp } = useChainTimestamp(chainId);
  const { address, isConnected } = useAccount();
  const { switchChainAsync, isPending: switchingChain } = useSwitchChain();
  const publicClient = usePublicClient({ chainId });
  const { data: walletClient } = useWalletClient();
  const expectedChain = getSupportedChain(chainId);
  const expectedChainName = expectedChain?.name ?? `#${chainId}`;
  const walletChainMismatch = isConnected && walletChainId !== chainId;
  const connectedChainUnsupported =
    isConnected &&
    (walletChainId === null || !getSupportedChain(walletChainId));
  const connectedChainLabel =
    walletChainId !== null
      ? (getSupportedChain(walletChainId)?.name ?? `#${walletChainId}`)
      : isConnected
        ? `#${walletChainId ?? "?"}`
        : `#${chainId}`;

  const isTouchMode =
    chainlinkConfig.mode === PRICE_MODE.TOUCH_GTE ||
    chainlinkConfig.mode === PRICE_MODE.TOUCH_LTE;
  const modeKey = MODE_KEYS[chainlinkConfig.mode];

  const [isTouchClaim, setIsTouchClaim] = useState(true);
  const [roundIdInput, setRoundIdInput] = useState("");
  const [nextRoundIdInput, setNextRoundIdInput] = useState("0");
  const [searching, setSearching] = useState(false);
  const [foundMessage, setFoundMessage] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [txError, setTxError] = useState<string | null>(null);
  const [txSuccess, setTxSuccess] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const searchIdRef = useRef(0);

  const noTouchReady =
    isTouchMode &&
    chainNow !== null &&
    chainNow >= expiry + chainlinkConfig.touchChallengeWindow;

  const parsedRoundId = roundIdInput.trim() === "" ? null : parseUint80Input(roundIdInput);
  const parsedNextRoundId =
    nextRoundIdInput.trim() === "" ? 0n : parseUint80Input(nextRoundIdInput);
  const noTouchClaim = isTouchMode && !isTouchClaim;
  const roundInputError =
    roundIdInput.trim() !== "" &&
    (parsedRoundId === null || (parsedRoundId === 0n && !noTouchClaim))
      ? dict.common.invalidInput
      : null;
  const nextInputError =
    nextRoundIdInput.trim() !== "" && parsedNextRoundId === null ? dict.common.invalidInput : null;

  const proofIsTouch = isTouchMode ? isTouchClaim : false;
  const noTouchBlocked = isTouchMode && !proofIsTouch && !noTouchReady;
  const deadlinePassed = chainNow !== null && chainNow > resolveDeadline;
  const expiryNotReached = !isTouchMode && chainNow !== null && chainNow < expiry;
  const expiryCaseAWaiting =
    !isTouchMode &&
    parsedNextRoundId === 0n &&
    chainNow !== null &&
    chainNow <= expiry;

  const canSubmit =
    parsedRoundId !== null &&
    (parsedRoundId !== 0n || noTouchClaim) &&
    parsedNextRoundId !== null &&
    !noTouchBlocked &&
    !expiryNotReached &&
    !expiryCaseAWaiting &&
    !deadlinePassed &&
    chainNow !== null &&
    !submitting &&
    !searching &&
    !writeDisabled &&
    !walletChainMismatch;

  const targetDisplay =
    feedDecimals !== null
      ? `${formatTokenAmount(chainlinkConfig.targetPrice, feedDecimals)} ${feedSymbol}`.trim()
      : chainlinkConfig.targetPrice.toString();

  const formatAnswer = (answer: bigint): string =>
    feedDecimals !== null ? formatTokenAmount(answer, feedDecimals) : answer.toString();

  const handleFindRound = async () => {
    setSearchError(null);
    setFoundMessage(null);
    if (!publicClient) {
      setSearchError(dict.common.invalidInput);
      return;
    }
    if (chainNow === null) {
      setSearchError(dict.common.loading);
      return;
    }

    setSearching(true);
    const runId = ++searchIdRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    const isCurrent = () =>
      !controller.signal.aborted && searchIdRef.current === runId;
    try {
      const latest = await readLatestRound(publicClient, chainlinkConfig.priceFeed);
      if (!isCurrent()) return;
      if (!latest) {
        setSearchError(dict.resolvers.chainlinkPrice.noRoundFound);
        return;
      }
      const reader = (roundId: bigint) =>
        readRound(publicClient, chainlinkConfig.priceFeed, roundId);

      if (!isTouchMode) {
        const anchor = await findExpiryAnchorRound(
          reader,
          latest,
          expiry,
          chainlinkConfig.maxStaleness,
          chainNow,
          controller.signal,
        );
        if (!isCurrent()) return;
        if (!anchor) {
          setSearchError(dict.resolvers.chainlinkPrice.noRoundFound);
          return;
        }
        setRoundIdInput(anchor.roundId.toString());
        setNextRoundIdInput(anchor.nextRoundId.toString());
        setFoundMessage(
          formatTemplate(dict.resolvers.chainlinkPrice.foundRound, {
            roundId: anchor.roundId.toString(),
            answer: formatAnswer(anchor.anchor.answer),
            updatedAt: formatUtcTimestamp(anchor.anchor.updatedAt),
          }),
        );
      } else {
        const result = await scanTouchRoundDetailed(
          reader,
          latest,
          observationStart,
          expiry,
          chainlinkConfig.targetPrice,
          chainlinkConfig.mode as 2 | 3,
          undefined,
          controller.signal,
        );
        if (!isCurrent()) return;
        if (result.status === "found") {
          setRoundIdInput(result.round.roundId.toString());
          setNextRoundIdInput("0");
          setIsTouchClaim(true);
          setFoundMessage(
            formatTemplate(dict.resolvers.chainlinkPrice.foundRound, {
              roundId: result.round.roundId.toString(),
              answer: formatAnswer(result.round.answer),
              updatedAt: formatUtcTimestamp(result.round.updatedAt),
            }),
          );
        } else if (result.status === "truncated") {
          setSearchError(
            formatTemplate(dict.resolvers.chainlinkPrice.touchScanTruncated, {
              count: result.inspected,
              roundId: result.stoppedAtRoundId.toString(),
            }),
          );
        } else {
          setSearchError(dict.resolvers.chainlinkPrice.noRoundFound);
        }
      }
    } catch (error) {
      if (isCurrent()) {
        setSearchError(decodeOpenBetError(error, kind, dict));
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        if (searchIdRef.current === runId) setSearching(false);
      }
    }
  };

  const cancelActiveSearch = () => {
    searchIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setSearching(false);
  };

  const handleRoundIdInputChange = (value: string) => {
    cancelActiveSearch();
    setRoundIdInput(value);
  };

  const handleNextRoundIdInputChange = (value: string) => {
    cancelActiveSearch();
    setNextRoundIdInput(value);
  };

  const handleSwitchNetwork = async () => {
    try {
      await switchChainAsync({ chainId });
    } catch {
      // Keep the studio gated; the wallet surfaces any chain-switch rejection.
    }
  };

  const handleSelectNoTouch = () => {
    cancelActiveSearch();
    if (!noTouchReady) return;
    setIsTouchClaim(false);
    setRoundIdInput("0");
    setNextRoundIdInput("0");
    setFoundMessage(null);
    setSearchError(null);
  };

  const handleSubmit = async () => {
    setTxError(null);
    setTxSuccess(false);
    if (!canSubmit || writeDisabled || walletChainMismatch || parsedRoundId === null || parsedNextRoundId === null) {
      return;
    }
    if (!address || !walletClient || !publicClient) {
      setTxError(dict.wallet.connect);
      return;
    }
    setSubmitting(true);
    try {
      const encodedProof = encodeChainlinkProof({
        isTouchClaim: proofIsTouch,
        roundId: parsedRoundId,
        nextRoundId: parsedNextRoundId,
      });
      const hash =
        kind === "core"
          ? await simulateAndWriteContract(publicClient, walletClient, {
              account: address,
              address: coreAddress,
              abi: OpenBetCoreABI,
              functionName: "resolve",
              args: [marketId, encodedProof],
            })
          : kind === "pool"
            ? await simulateAndWriteContract(publicClient, walletClient, {
                account: address,
                address: coreAddress,
                abi: OpenBetPoolABI,
                functionName: "resolve",
                args: [marketId, encodedProof],
              })
            : await simulateAndWriteContract(publicClient, walletClient, {
                account: address,
                address: coreAddress,
                abi: OpenBetOrderABI,
                functionName: "resolve",
                args: [marketId, encodedProof],
              });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshChainTimestamp();
      setTxSuccess(true);
      await onResolved();
    } catch (error) {
      setTxError(decodeOpenBetError(error, kind, dict));
    } finally {
      setSubmitting(false);
    }
  };

  const proofTypeLabel = proofIsTouch
    ? dict.resolvers.chainlinkPrice.touchClaimTrueLabel
    : dict.resolvers.chainlinkPrice.touchClaimFalseLabel;

  return (
    <Card
      title={dict.resolvers.chainlinkPrice.proofHelperTitle}
      description={dict.resolvers.chainlinkPrice.proofHelperDescription}
    >
      <div className="space-y-5">
        {isConnected && walletChainMismatch ? (
          <InlineAlert tone="strong" title={dict.wallet.switchNetwork}>
            <div className="space-y-2">
              <p>
                {connectedChainUnsupported
                  ? dict.wallet.unsupportedChain
                  : formatTemplate(dict.wallet.networkMismatchDescription, {
                      chain: expectedChainName,
                    })}
              </p>
              <p className="font-mono-tabular text-xs">
                {`${dict.wallet.networkMismatchExpected}: ${expectedChainName} (${chainId})`}
              </p>
              <p className="font-mono-tabular text-xs">
                {`${dict.wallet.networkMismatchConnected}: ${connectedChainLabel} (${walletChainId ?? "?"})`}
              </p>
              <button
                type="button"
                disabled={switchingChain}
                onClick={() => void handleSwitchNetwork()}
                className="rounded-lg border border-[var(--accent-fg)] px-3 py-1.5 text-xs font-semibold transition hover:bg-[var(--accent-fg)] hover:text-[var(--accent)] disabled:opacity-50"
              >
                {switchingChain ? dict.wallet.connecting : dict.wallet.networkMismatchAction}
              </button>
            </div>
          </InlineAlert>
        ) : null}
        <dl className="rounded-xl bg-[var(--surface)] px-4 py-1">
          <DataRow label={dict.resolvers.chainlinkPrice.modeLabel}>
            {dict.resolvers.chainlinkPrice.modes[modeKey]}
          </DataRow>
          <DataRow label={dict.resolvers.chainlinkPrice.targetPriceLabel}>
            {targetDisplay}
          </DataRow>
          {isTouchMode ? (
            <DataRow label={dict.resolvers.chainlinkPrice.isTouchClaimLabel}>
              {proofTypeLabel}
            </DataRow>
          ) : null}
        </dl>

        <p className="text-sm leading-relaxed text-[var(--muted)]">
          {dict.resolvers.chainlinkPrice.modeDescriptions[modeKey]}
        </p>

        {isTouchMode ? (
          <div className="space-y-2">
            <p className="text-xs font-medium text-[var(--muted)]">
              {dict.resolvers.chainlinkPrice.isTouchClaimLabel}
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => {
                  cancelActiveSearch();
                  setIsTouchClaim(true);
                }}
                aria-pressed={isTouchClaim}
                className={isTouchClaim ? PRIMARY_BUTTON_CLASS : SECONDARY_BUTTON_CLASS}
              >
                {dict.resolvers.chainlinkPrice.touchClaimTrueLabel}
              </button>
              <button
                type="button"
                disabled={!noTouchReady}
                onClick={handleSelectNoTouch}
                aria-pressed={!isTouchClaim}
                className={!isTouchClaim ? PRIMARY_BUTTON_CLASS : SECONDARY_BUTTON_CLASS}
              >
                {dict.resolvers.chainlinkPrice.touchClaimFalseLabel}
              </button>
            </div>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleFindRound()}
            disabled={searching || chainNow === null || submitting}
            className={SECONDARY_BUTTON_CLASS}
          >
            {searching ? <Spinner /> : null}
            {searching
              ? dict.resolvers.chainlinkPrice.searchingRound
              : dict.resolvers.chainlinkPrice.findRoundAction}
          </button>
          {searching ? (
            <button type="button" onClick={cancelActiveSearch} className={SMALL_BUTTON_CLASS}>
              {dict.common.cancel}
            </button>
          ) : null}
        </div>

        {foundMessage ? <InlineAlert tone="success">{foundMessage}</InlineAlert> : null}
        {searchError ? <InlineAlert tone="warn">{searchError}</InlineAlert> : null}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={dict.resolvers.chainlinkPrice.roundIdLabel} error={roundInputError}>
            <input
              type="text"
              inputMode="numeric"
              value={roundIdInput}
              onChange={(event) => handleRoundIdInputChange(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              className={`${INPUT_CLASS} font-mono-tabular`}
            />
          </Field>
          <Field
            label={dict.resolvers.chainlinkPrice.nextRoundIdLabel}
            hint={dict.resolvers.chainlinkPrice.nextRoundIdHint}
            error={nextInputError}
          >
            <input
              type="text"
              inputMode="numeric"
              value={nextRoundIdInput}
              onChange={(event) => handleNextRoundIdInputChange(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              className={`${INPUT_CLASS} font-mono-tabular`}
            />
          </Field>
        </div>

        {noTouchBlocked ? (
          <InlineAlert tone="warn">{dict.errors.TouchChallengeWindowActive}</InlineAlert>
        ) : null}
        {expiryNotReached || expiryCaseAWaiting ? (
          <InlineAlert tone="warn">{dict.errors.ExpiryNotReached}</InlineAlert>
        ) : null}
        {deadlinePassed ? (
          <InlineAlert tone="warn">{dict.errors.ResolveDeadlinePassed}</InlineAlert>
        ) : null}

        <p className="text-xs text-[var(--muted)]">
          {dict.resolvers.chainlinkPrice.sequencerUptimeNote}
        </p>

        <button
          type="button"
          onClick={() => void handleSubmit()}
          disabled={!canSubmit}
          className={PRIMARY_BUTTON_CLASS}
        >
          {submitting ? <Spinner /> : null}
          {dict.resolvers.chainlinkPrice.submitProofAction}
        </button>
        {txError ? <InlineAlert tone="strong">{txError}</InlineAlert> : null}
        {txSuccess ? (
          <InlineAlert tone="success">
            {kind === "core" ? dict.core.resolve.success : kind === "pool" ? dict.pool.resolve.success : dict.order.resolveSuccess}
          </InlineAlert>
        ) : null}
      </div>
    </Card>
  );
}
