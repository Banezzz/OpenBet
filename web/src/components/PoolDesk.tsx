"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { parseEventLogs, zeroAddress } from "viem";
import { useAccount, usePublicClient, useSwitchChain, useWalletClient } from "wagmi";

import { OpenBetPoolABI } from "../abi/OpenBetPool";
import { getSupportedChain } from "../config/chains";
import { isSupportedEvmToken } from "../config/tokens";
import { formatTemplate } from "../i18n";
import {
  buildMarketQuery,
  encodeTermsPayload,
  formatTokenAmount,
  marketStorageKey,
  parseTokenAmount,
  type MarketRef,
} from "../lib";
import {
  detectEvmBatchCapabilities,
  type Eip1193RequestFn,
} from "../lib/evm-batch";
import {
  cacheVerifiedTermsPayload,
  computeIpfsRawCidV1,
  encodeCanonicalTermsBytes,
  publishTermsToCompanion,
} from "../lib/terms-store";
import { decodeOpenBetError } from "../lib/errors";
import { trackLocalEvmMarket, useRuntimeEndpoints } from "./runtime-settings";
import { useChainTimestamp, useDeploymentOverride, useI18n } from "./Providers";
import { useContractSupportedEvmTokens, useTokenInfo } from "./hooks";
import {
  createInitialResolverFormState,
  parseAddressField,
  parseDateTimeLocalToTimestamp,
  timestampToDateTimeLocal,
  validateMarketTimeline,
  type ResolverFormState,
  type ResolverResolution,
} from "./guards";
import { waitForSuccessfulReceipt } from "./tx";
import { ResolverConfigForm } from "./ResolverConfigForm";
import {
  buildShareUrl,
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
} from "./ui";

const MAX_OUTCOMES = 32;
const MIN_OUTCOMES = 2;

interface CreatedPool {
  ref: MarketRef;
  query: string;
  payload: string;
  termsHash: string;
  cid: string;
  poolId: bigint;
}

export function PoolDesk() {
  const { dict } = useI18n();
  const { activeChainId, walletChainId, resolvedDeployment } = useDeploymentOverride();
  const { companionUrl, evmPaymasterUrl, autoPublishTerms } = useRuntimeEndpoints();
  const { refreshChainTimestamp, chainNow } = useChainTimestamp(activeChainId);
  const { address, isConnected } = useAccount();
  const { switchChainAsync, isPending: switchingChain } = useSwitchChain();
  const publicClient = usePublicClient({ chainId: activeChainId });
  const { data: walletClient } = useWalletClient();

  const connected = address ? parseAddressField(address) : null;
  const walletChainMismatch = isConnected && walletChainId !== activeChainId;
  const activeChainName = getSupportedChain(activeChainId)?.name ?? `#${activeChainId}`;
  const connectedChainName =
    walletChainId !== null
      ? (getSupportedChain(walletChainId)?.name ?? `#${walletChainId}`)
      : isConnected
        ? `#${walletChainId ?? "?"}`
        : activeChainName;
  const connectedChainUnsupported =
    isConnected &&
    (walletChainId === null || !getSupportedChain(walletChainId));
  const poolAddress = resolvedDeployment.contracts?.pool ?? null;
  const samples = resolvedDeployment.samples;

  const [outcomeLabels, setOutcomeLabels] = useState<string[]>(["", ""]);
  const [tokenInput, setTokenInput] = useState("");
  const [maxStakeInput, setMaxStakeInput] = useState("0");
  const [gateSignerInput, setGateSignerInput] = useState("");
  const [bettingCloseTime, setBettingCloseTime] = useState("");
  const [expiry, setExpiry] = useState("");
  const [resolveDeadline, setResolveDeadline] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [resolverState, setResolverState] = useState<ResolverFormState>(() =>
    createInitialResolverFormState(samples),
  );
  const [resolverResolution, setResolverResolution] = useState<ResolverResolution | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedPool | null>(null);
  const [publishingTerms, setPublishingTerms] = useState(false);
  const [termsPublishMessage, setTermsPublishMessage] = useState<string | null>(null);
  const [termsPublishError, setTermsPublishError] = useState<string | null>(null);
  const [batchCapabilities, setBatchCapabilities] = useState({
    atomic: false,
    paymaster: false,
  });
  const deadlinesInitialized = useRef(false);

  useEffect(() => {
    if (deadlinesInitialized.current || chainNow === null) return;
    deadlinesInitialized.current = true;
    const closeDefault = timestampToDateTimeLocal(chainNow + 86_400n);
    const expiryDefault = timestampToDateTimeLocal(chainNow + 2n * 86_400n);
    const resolveDefault = timestampToDateTimeLocal(chainNow + 3n * 86_400n);
    setBettingCloseTime((previous) => (previous === "" ? closeDefault : previous));
    setExpiry((previous) => (previous === "" ? expiryDefault : previous));
    setResolveDeadline((previous) => (previous === "" ? resolveDefault : previous));
  }, [chainNow]);

  useEffect(() => {
    if (!samples?.ethUsdFeed) return;
    setResolverState((previous) =>
      previous.priceFeed === "" ? { ...previous, priceFeed: samples.ethUsdFeed as string } : previous,
    );
  }, [samples?.ethUsdFeed]);

  useEffect(() => {
    let cancelled = false;
    const request = walletClient
      ? (walletClient as unknown as { request?: Eip1193RequestFn }).request
      : undefined;
    if (typeof request !== "function" || !connected) {
      setBatchCapabilities({ atomic: false, paymaster: false });
      return;
    }
    void detectEvmBatchCapabilities({
      request,
      chainId: activeChainId,
      address: connected,
    })
      .then((capabilities) => {
        if (cancelled) return;
        setBatchCapabilities({
          atomic: capabilities.atomicBatchSupported,
          paymaster: capabilities.paymasterServiceSupported && Boolean(evmPaymasterUrl),
        });
      })
      .catch(() => {
        if (!cancelled) setBatchCapabilities({ atomic: false, paymaster: false });
      });
    return () => {
      cancelled = true;
    };
  }, [walletClient, connected, activeChainId, evmPaymasterUrl]);

  const tokenAddress = parseAddressField(tokenInput);
  const tokenInfo = useTokenInfo(
    tokenAddress,
    connected ?? undefined,
    undefined,
    activeChainId,
  );
  const tokenMatchesInput = Boolean(
    tokenAddress && tokenInfo.token?.toLowerCase() === tokenAddress.toLowerCase(),
  );
  const tokenReady = tokenMatchesInput && !tokenInfo.isLoading;
  const decimals = tokenReady ? tokenInfo.decimals : null;
  const supportedTokens = useContractSupportedEvmTokens(
    activeChainId,
    poolAddress,
    resolvedDeployment,
  );
  const tokenSupported = tokenAddress
    ? isSupportedEvmToken(activeChainId, tokenAddress, resolvedDeployment, supportedTokens)
    : true;

  const maxStakePerUser =
    decimals !== null && maxStakeInput.trim() !== ""
      ? parseTokenAmount(maxStakeInput, decimals)
      : null;

  const gateSigner =
    gateSignerInput.trim() === ""
      ? zeroAddress
      : parseAddressField(gateSignerInput, { allowZero: true });

  const bettingCloseTs = parseDateTimeLocalToTimestamp(bettingCloseTime);
  const expiryTs = parseDateTimeLocalToTimestamp(expiry);
  const resolveDeadlineTs = parseDateTimeLocalToTimestamp(resolveDeadline);
  const timeline = validateMarketTimeline(
    chainNow,
    bettingCloseTs,
    expiryTs,
    resolveDeadlineTs,
  );

  const outcomesValid = outcomeLabels.every((label) => label.trim().length > 0);
  const outcomesTouched = outcomeLabels.some((label) => label.trim().length > 0);

  const termsPayload = useMemo(() => {
    if (!title.trim() || !outcomesValid) return null;
    try {
      return encodeTermsPayload({
        v: 1,
        title,
        ...(description.trim() ? { description } : {}),
        outcomes: outcomeLabels.map((label) => label.trim()),
      });
    } catch {
      return null;
    }
  }, [title, description, outcomeLabels, outcomesValid]);

  const termsCid = useMemo(() => {
    if (!termsPayload) return null;
    try {
      return computeIpfsRawCidV1(encodeCanonicalTermsBytes(termsPayload.envelope));
    } catch {
      return null;
    }
  }, [termsPayload]);

  const tokenError =
    tokenInput.trim() === ""
      ? null
      : !tokenAddress
        ? dict.common.invalidInput
        : !tokenSupported
          ? dict.errors.UnsupportedToken
          : tokenInfo.isError
            ? dict.common.invalidInput
            : null;
  const maxStakeError =
    maxStakeInput.trim() === ""
      ? dict.common.invalidInput
      : decimals !== null && maxStakePerUser === null
        ? dict.common.invalidInput
        : null;
  const gateSignerError =
    gateSignerInput.trim() !== "" && gateSigner === null ? dict.common.invalidInput : null;
  const timelineError =
    bettingCloseTime !== "" || expiry !== "" || resolveDeadline !== ""
      ? !bettingCloseTs || !expiryTs || !resolveDeadlineTs
        ? dict.common.invalidInput
        : timeline.error === "InvalidDeadlines"
          ? dict.errors.InvalidDeadlines
          : null
      : null;
  const outcomesError = outcomesTouched && !outcomesValid ? dict.common.invalidInput : null;

  const canSubmit = Boolean(
    poolAddress &&
      connected &&
      publicClient &&
      walletClient &&
      !walletChainMismatch &&
      tokenAddress &&
      tokenSupported &&
      decimals !== null &&
      tokenReady &&
      !tokenInfo.isLoading &&
      !tokenInfo.isError &&
      maxStakePerUser !== null &&
      gateSigner !== null &&
      timeline.valid &&
      termsPayload &&
      resolverResolution?.ok &&
      resolverResolution.resolverAddress &&
      resolverResolution.resolverData &&
      !pending,
  );

  const handleSwitchNetwork = async () => {
    setError(null);
    try {
      await switchChainAsync({ chainId: activeChainId });
    } catch (err) {
      setError(decodeOpenBetError(err, "pool", dict));
    }
  };

  const handlePublishTerms = async (payload: string, termsHash: string) => {
    if (!companionUrl) return;
    setPublishingTerms(true);
    setTermsPublishError(null);
    setTermsPublishMessage(null);
    try {
      const ok = await publishTermsToCompanion({ companionUrl, payload, termsHash });
      if (!ok) throw new Error("publish-rejected");
      setTermsPublishMessage(dict.terms.verificationStates.verified);
    } catch (err) {
      setTermsPublishError(decodeOpenBetError(err, "pool", dict));
    } finally {
      setPublishingTerms(false);
    }
  };

  const handleAddOutcome = () => {
    if (outcomeLabels.length >= MAX_OUTCOMES) return;
    const next = [...outcomeLabels, ""];
    setOutcomeLabels(next);
    if (next.length !== 2 && resolverState.kind === "chainlinkPrice") {
      setResolverState((previous) => ({ ...previous, kind: "socialMultisig" }));
    }
  };

  const handleRemoveOutcome = (index: number) => {
    if (outcomeLabels.length <= MIN_OUTCOMES) return;
    setOutcomeLabels((previous) => previous.filter((_, itemIndex) => itemIndex !== index));
  };

  const updateOutcome = (index: number, value: string) => {
    setOutcomeLabels((previous) => previous.map((label, itemIndex) => (itemIndex === index ? value : label)));
  };

  const handleSubmit = async () => {
    setError(null);
    setCreated(null);
    if (
      !canSubmit ||
      !poolAddress ||
      !connected ||
      !publicClient ||
      !walletClient ||
      !tokenAddress ||
      decimals === null ||
      maxStakePerUser === null ||
      gateSigner === null ||
      bettingCloseTs === null ||
      expiryTs === null ||
      resolveDeadlineTs === null ||
      !termsPayload ||
      !resolverResolution?.ok ||
      !resolverResolution.resolverAddress ||
      !resolverResolution.resolverData
    ) {
      return;
    }

    setPending(true);
    try {
      const hash = await walletClient.writeContract({
        account: connected,
        address: poolAddress,
        abi: OpenBetPoolABI,
        functionName: "createPool",
        args: [
          {
            token: tokenAddress,
            resolver: resolverResolution.resolverAddress,
            gateSigner,
            bettingCloseTime: bettingCloseTs,
            expiry: expiryTs,
            resolveDeadline: resolveDeadlineTs,
            numOutcomes: outcomeLabels.length,
            maxStakePerUser,
            termsHash: termsPayload.termsHash,
            resolverData: resolverResolution.resolverData,
          },
        ],
      });
      const receipt = await waitForSuccessfulReceipt(publicClient, hash);
      const logs = parseEventLogs({
        abi: OpenBetPoolABI,
        eventName: "PoolCreated",
        logs: receipt.logs,
      });
      const matching =
        logs.find((log) => log.address.toLowerCase() === poolAddress.toLowerCase()) ?? logs[0];
      if (!matching) {
        setError(dict.common.notFound);
        return;
      }
      const poolId = matching.args.poolId;
      const ref: MarketRef = {
        chainId: activeChainId,
        kind: "pool",
        contract: poolAddress,
        id: poolId,
      };
      const cid = computeIpfsRawCidV1(encodeCanonicalTermsBytes(termsPayload.envelope));
      cacheVerifiedTermsPayload(termsPayload.payload, termsPayload.termsHash, marketStorageKey(ref));
      trackLocalEvmMarket({
        chainId: activeChainId,
        kind: "pool",
        contract: poolAddress,
        id: poolId,
      });
      if (companionUrl && autoPublishTerms) {
        void publishTermsToCompanion({
          companionUrl,
          payload: termsPayload.payload,
          termsHash: termsPayload.termsHash,
        }).catch(() => {
          // Companion publishing is best-effort; the deep link remains authoritative.
        });
      }
      const query = buildMarketQuery({
        chainId: activeChainId,
        kind: "pool",
        contract: poolAddress,
        id: poolId,
        payload: termsPayload.payload,
        cid,
      });
      setCreated({
        ref,
        query,
        payload: termsPayload.payload,
        termsHash: termsPayload.termsHash,
        cid,
        poolId,
      });
      tokenInfo.refresh();
      await refreshChainTimestamp();
    } catch (err) {
      setError(decodeOpenBetError(err, "pool", dict));
    } finally {
      setPending(false);
    }
  };

  const shareUrl = created ? buildShareUrl(created.query) : null;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{dict.pool.createTitle}</h1>
        <p className="mt-1 text-sm text-[var(--muted)]">{dict.pool.createDescription}</p>
      </div>

      {isConnected && walletChainMismatch ? (
        <InlineAlert tone="strong" title={dict.wallet.switchNetwork}>
          <div className="space-y-2">
            <p>
              {connectedChainUnsupported
                ? dict.wallet.unsupportedChain
                : formatTemplate(dict.wallet.networkMismatchDescription, {
                    chain: activeChainName,
                  })}
            </p>
            <p className="font-mono-tabular text-xs">
              {`${dict.wallet.networkMismatchExpected}: ${activeChainName} (${activeChainId})`}
            </p>
            <p className="font-mono-tabular text-xs">
              {`${dict.wallet.networkMismatchConnected}: ${connectedChainName} (${walletChainId ?? "?"})`}
            </p>
            <button
              type="button"
              disabled={switchingChain}
              onClick={() => void handleSwitchNetwork()}
              className="border border-[var(--accent-fg)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--accent-fg)] hover:text-[var(--accent)] disabled:opacity-50"
            >
              {switchingChain ? dict.wallet.connecting : dict.wallet.networkMismatchAction}
            </button>
          </div>
        </InlineAlert>
      ) : null}

      {!poolAddress ? <InlineAlert tone="plain">{dict.common.notFound}</InlineAlert> : null}

      <Card
        title={dict.pool.numOutcomesLabel}
        description={dict.pool.numOutcomesHint}
        badge={
          <span className="font-mono-tabular text-xs">{outcomeLabels.length.toString()}</span>
        }
      >
        <div className="space-y-3">
          {outcomeLabels.map((label, index) => (
            <div key={index} className="flex items-end gap-2">
              <Field
                label={formatTemplate(dict.pool.outcomeLabel, { index: index + 1 })}
                className="flex-1"
              >
                <input
                  type="text"
                  value={label}
                  onChange={(event) => updateOutcome(index, event.target.value)}
                  placeholder={dict.terms.outcomePlaceholder}
                  maxLength={120}
                  className={INPUT_CLASS}
                />
              </Field>
              <button
                type="button"
                onClick={() => handleRemoveOutcome(index)}
                disabled={outcomeLabels.length <= MIN_OUTCOMES}
                aria-label={dict.terms.removeOutcome}
                title={dict.terms.removeOutcome}
                className={`${SMALL_BUTTON_CLASS} mb-1 px-2 py-2`}
              >
                <Trash2 aria-hidden className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          {outcomesError ? <p className="text-xs">{outcomesError}</p> : null}
          <button
            type="button"
            onClick={handleAddOutcome}
            disabled={outcomeLabels.length >= MAX_OUTCOMES}
            className={SMALL_BUTTON_CLASS}
          >
            <Plus aria-hidden className="h-3.5 w-3.5" />
            {dict.terms.addOutcome}
          </button>
        </div>
      </Card>

      <Card title={dict.terms.title} description={dict.terms.description}>
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={dict.common.token}
              hint={
                tokenReady && tokenInfo.symbol && decimals !== null
                  ? `${tokenInfo.symbol} · ${dict.resolvers.chainlinkPrice.decimalsLabel}: ${decimals}`
                  : undefined
              }
              error={tokenError}
            >
              <input
                type="text"
                value={tokenInput}
                onChange={(event) => setTokenInput(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <div className="space-y-2">
              {supportedTokens.weth || supportedTokens.usdc || supportedTokens.usdt ? (
                <div className="flex flex-wrap gap-2">
                  {supportedTokens.weth ? (
                    <button
                      type="button"
                      onClick={() => setTokenInput(supportedTokens.weth ?? "")}
                      className={SMALL_BUTTON_CLASS}
                    >
                      {`${supportedTokens.isLocalMocks ? "WETH9" : "ETH (WETH9)"} · ${supportedTokens.weth.slice(0, 6)}…${supportedTokens.weth.slice(-4)}`}
                    </button>
                  ) : null}
                  {supportedTokens.usdc ? (
                    <button
                      type="button"
                      onClick={() => setTokenInput(supportedTokens.usdc ?? "")}
                      className={SMALL_BUTTON_CLASS}
                    >
                      {`${supportedTokens.isLocalMocks ? "mUSDC" : "USDC"} · ${supportedTokens.usdc.slice(0, 6)}…${supportedTokens.usdc.slice(-4)}`}
                    </button>
                  ) : null}
                  {supportedTokens.usdt ? (
                    <button
                      type="button"
                      onClick={() => setTokenInput(supportedTokens.usdt ?? "")}
                      className={SMALL_BUTTON_CLASS}
                    >
                      {`${supportedTokens.isLocalMocks ? "mUSDT" : "USDT"} · ${supportedTokens.usdt.slice(0, 6)}…${supportedTokens.usdt.slice(-4)}`}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {tokenAddress && !tokenInfo.isError && (tokenInfo.isLoading || !tokenMatchesInput) ? (
                <p className="flex items-center gap-2 text-xs text-[var(--muted)]">
                  <Spinner />
                  {dict.common.loading}
                </p>
              ) : tokenAddress && tokenReady && decimals !== null && !tokenInfo.isError ? (
                <div className="space-y-1 border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs">
                  <p className="flex flex-wrap gap-3 font-mono-tabular">
                    <span>{tokenInfo.symbol ?? ""}</span>
                    <span>{`${dict.resolvers.chainlinkPrice.decimalsLabel}: ${decimals}`}</span>
                  </p>
                  {connected && tokenInfo.balance !== null ? (
                    <p className="font-mono-tabular">
                      {`balanceOf: ${formatTokenAmount(tokenInfo.balance, decimals)} ${tokenInfo.symbol ?? ""}`}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={dict.pool.maxStakePerUserLabel}
              hint={dict.pool.maxStakePerUserHint}
              error={maxStakeError}
            >
              <input
                type="text"
                inputMode="decimal"
                value={maxStakeInput}
                onChange={(event) => setMaxStakeInput(event.target.value)}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field
              label={dict.pool.gateSignerLabel}
              hint={dict.pool.gateSignerHint}
              error={gateSignerError}
            >
              <input
                type="text"
                value={gateSignerInput}
                onChange={(event) => setGateSignerInput(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
              {connected ? (
                <button
                  type="button"
                  onClick={() => setGateSignerInput(connected)}
                  className={`${SMALL_BUTTON_CLASS} mt-1`}
                >
                  {`${dict.wallet.account}: ${connected.slice(0, 6)}…${connected.slice(-4)}`}
                </button>
              ) : null}
            </Field>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <DeadlineInput
              label={dict.pool.bettingCloseTimeLabel}
              value={bettingCloseTime}
              onChange={setBettingCloseTime}
              error={timelineError}
            />
            <DeadlineInput label={dict.core.expiryLabel} value={expiry} onChange={setExpiry} />
            <DeadlineInput
              label={dict.core.resolveDeadlineLabel}
              value={resolveDeadline}
              onChange={setResolveDeadline}
            />
          </div>

          <Field
            label={dict.terms.titleLabel}
            error={title.trim() === "" ? dict.common.invalidInput : undefined}
          >
            <input
              type="text"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={dict.terms.titlePlaceholder}
              maxLength={200}
              className={INPUT_CLASS}
            />
          </Field>
          <Field label={dict.terms.descriptionLabel}>
            <textarea
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder={dict.terms.descriptionPlaceholder}
              rows={3}
              maxLength={2000}
              className={INPUT_CLASS}
            />
          </Field>

          {termsPayload ? (
            <div className="space-y-2 border border-[var(--border)] bg-[var(--surface)] p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium uppercase tracking-wide text-[var(--muted)]">
                  {dict.terms.hashLabel}
                </span>
                <CopyButton
                  value={termsPayload.termsHash}
                  label={dict.terms.copyHash}
                  className={SMALL_BUTTON_CLASS}
                />
              </div>
              <p className="break-all font-mono-tabular">{termsPayload.termsHash}</p>
              {termsCid ? (
                <div className="space-y-1 border-t border-[var(--border)] pt-2">
                  <p className="font-medium uppercase tracking-wide text-[var(--muted)]">
                    {dict.v11.cidLabel}
                  </p>
                  <p className="break-all font-mono-tabular">{termsCid}</p>
                </div>
              ) : null}
              {companionUrl ? (
                <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-2">
                  <button
                    type="button"
                    onClick={() =>
                      void handlePublishTerms(termsPayload.payload, termsPayload.termsHash)
                    }
                    disabled={publishingTerms}
                    className={SMALL_BUTTON_CLASS}
                  >
                    {publishingTerms ? <Spinner /> : null}
                    {dict.v11.publishTermsAction}
                  </button>
                  {termsPublishMessage ? (
                    <span className="text-[var(--muted)]">{termsPublishMessage}</span>
                  ) : null}
                  {termsPublishError ? (
                    <span className="text-[var(--muted)]">{termsPublishError}</span>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </Card>

      <ResolverConfigForm
        state={resolverState}
        onChange={setResolverState}
        numOutcomes={outcomeLabels.length}
        expiry={expiryTs}
        resolveDeadline={resolveDeadlineTs}
        stakeTokenDecimals={decimals}
        stakeTokenSymbol={tokenReady ? (tokenInfo.symbol ?? undefined) : undefined}
        onResolutionChange={setResolverResolution}
      />

      <Card
        title={dict.pool.createAction}
        badge={
          batchCapabilities.atomic || batchCapabilities.paymaster ? (
            <div className="flex flex-wrap items-center gap-2">
              {batchCapabilities.atomic ? (
                <StatusPill>{dict.v11.atomicBatchBadge}</StatusPill>
              ) : null}
              {batchCapabilities.paymaster ? (
                <StatusPill>{dict.v11.paymasterActiveBadge}</StatusPill>
              ) : null}
            </div>
          ) : null
        }
      >
        <div className="space-y-3">
          {!connected ? (
            <p className="text-sm text-[var(--muted)]">{dict.wallet.connect}</p>
          ) : null}
          <button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={!canSubmit}
            className={PRIMARY_BUTTON_CLASS}
          >
            {pending ? <Spinner /> : null}
            {pending ? dict.common.loading : dict.pool.createAction}
          </button>
          {error ? <InlineAlert tone="strong">{error}</InlineAlert> : null}
        </div>
      </Card>

      {created && shareUrl ? (
        <Card
          title={dict.pool.detailTitle}
          badge={<span className="font-mono-tabular text-xs">#{created.poolId.toString()}</span>}
        >
          <div className="space-y-3">
            <dl>
              <DataRow label={dict.pool.poolIdLabel}>{created.poolId.toString()}</DataRow>
              <DataRow label={dict.terms.hashLabel}>{created.termsHash}</DataRow>
              <DataRow label={dict.v11.cidLabel}>{created.cid}</DataRow>
            </dl>
            {companionUrl ? (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handlePublishTerms(created.payload, created.termsHash)}
                  disabled={publishingTerms}
                  className={SMALL_BUTTON_CLASS}
                >
                  {publishingTerms ? <Spinner /> : null}
                  {dict.v11.publishTermsAction}
                </button>
                {termsPublishMessage ? (
                  <span className="text-xs text-[var(--muted)]">{termsPublishMessage}</span>
                ) : null}
                {termsPublishError ? (
                  <span className="text-xs text-[var(--muted)]">{termsPublishError}</span>
                ) : null}
              </div>
            ) : null}
            <div className="space-y-1">
              <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                {dict.nav.joinByLink}
              </p>
              <p className="break-all border border-[var(--border)] bg-[var(--surface)] p-2 font-mono-tabular text-xs">
                {shareUrl}
              </p>
              <div className="flex flex-wrap gap-2">
                <CopyButton value={shareUrl} label={dict.common.copy} className={PRIMARY_BUTTON_CLASS} />
                <CopyButton
                  value={created.payload}
                  label={dict.terms.copyPayload}
                  className={SECONDARY_BUTTON_CLASS}
                />
              </div>
            </div>
          </div>
        </Card>
      ) : null}
    </div>
  );
}
