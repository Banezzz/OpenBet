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
  sanitizeDisplayText,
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
import {
  buildCreationTemplateDraft,
  type CreationTemplateId,
} from "../lib/creation-templates";
import { buildPostCreationEvmKey, markMarketJustCreated } from "../lib/post-creation";
import { recordCreationComplete } from "../lib/ux-metrics";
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
import { DeskModeSwitcher } from "./CreateMarketHub";
import { simulateAndWriteContract, waitForSuccessfulReceipt } from "./tx";
import {
  CreationStepRail,
  CreationStudioShell,
  DeadlineScheduleBuilder,
  MarketSummaryCard,
} from "./shared";
import {
  AdvancedSettingsDetails,
  CompanionPublishRow,
  CreationReceipt,
  CreationTemplateBar,
  DeadlineTimeline,
  EvmCollateralField,
  OutcomeBadges,
  ProvenanceDetails,
  ResolverConfigForm,
  StakeReadout,
  StudioGroup,
  StudioStep,
  buildCreationSteps,
  describeEvmResolverPreview,
} from "./ResolverConfigForm";
import {
  Field,
  InlineAlert,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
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
  /** Terms hash `termsPublishMessage` is about; edits to the draft change its hash. */
  const publishedTermsHashRef = useRef<string | null>(null);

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

  const handleApplyTemplate = (id: CreationTemplateId) => {
    const draft = buildCreationTemplateDraft({
      id,
      desk: "pool",
      family: "evm",
      nowSec: chainNow,
      dict,
      chainId: activeChainId,
      evmSamples: samples,
    });
    deadlinesInitialized.current = true;
    setTitle(draft.title);
    setDescription(draft.description);
    setOutcomeLabels(draft.outcomes);
    setBettingCloseTime(timestampToDateTimeLocal(draft.deadlines.close));
    setExpiry(timestampToDateTimeLocal(draft.deadlines.expiry));
    setResolveDeadline(timestampToDateTimeLocal(draft.deadlines.resolve));
    setResolverState((previous) => ({ ...previous, ...draft.evmResolverPatch }));
  };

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
      publishedTermsHashRef.current = termsHash;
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
      const hash = await simulateAndWriteContract(publicClient, walletClient, {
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
      markMarketJustCreated(buildPostCreationEvmKey(activeChainId, "pool", poolAddress, poolId));
      recordCreationComplete("pool");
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

  const symbol = tokenReady ? (tokenInfo.symbol ?? "") : "";
  const resolverPreview = describeEvmResolverPreview(
    resolverState,
    resolverResolution,
    activeChainId,
    resolvedDeployment,
    dict,
    outcomeLabels.length,
  );
  const previewOutcomes =
    resolverPreview.outcomeLabels ??
    outcomeLabels.map(
      (label, index) =>
        sanitizeDisplayText(label).trim() ||
        formatTemplate(dict.pool.outcomeLabel, { index: index + 1 }),
    );
  const steps = buildCreationSteps(dict, [
    termsPayload !== null && gateSigner !== null,
    tokenReady &&
      tokenSupported &&
      !tokenInfo.isError &&
      maxStakePerUser !== null &&
      timeline.valid,
    resolverResolution?.ok === true,
  ]);

  const preview = (
    <>
      {created ? (
        <CreationReceipt
          title={dict.pool.detailTitle}
          badge={<StatusPill tone="yes">{`#${created.poolId.toString()}`}</StatusPill>}
          rows={[
            { label: dict.pool.poolIdLabel, value: created.poolId.toString() },
            { label: dict.terms.hashLabel, value: created.termsHash },
            { label: dict.v11.cidLabel, value: created.cid },
          ]}
          query={created.query}
          payload={created.payload}
          companionUrl={companionUrl}
          publish={{
            onPublish: () => void handlePublishTerms(created.payload, created.termsHash),
            publishing: publishingTerms,
            message:
              publishedTermsHashRef.current === created.termsHash ? termsPublishMessage : null,
            error: termsPublishError,
          }}
        />
      ) : null}
      <MarketSummaryCard
        kindLabel={dict.nav.pool}
        statusLabel={dict.pool.status.OPEN}
        statusTone="yes"
        title={sanitizeDisplayText(title).trim() || dict.terms.titlePlaceholder}
        marketLabel={activeChainName}
        oracleCondition={resolverPreview.condition}
        badges={resolverPreview.badge ? [resolverPreview.badge] : []}
        closeTime={bettingCloseTs}
        expiry={expiryTs}
        nowSec={chainNow !== null ? Number(chainNow) : null}
        odds={{ numOutcomes: previewOutcomes.length, totalPoolLabel: dict.uiV2.noStakesYet }}
        potLabel={symbol ? `0 ${symbol}` : null}
        primaryLabel={dict.pool.creatorLabel}
        primaryAddress={connected}
      />
      <StakeReadout
        rows={[
          {
            label: dict.uiV2.escrowedLiquidityLabel,
            value: `0 ${symbol}`.trim(),
            strong: true,
          },
          {
            label: dict.pool.maxStakePerUserLabel,
            value:
              maxStakePerUser === null || decimals === null
                ? "—"
                : maxStakePerUser === 0n
                  ? "∞"
                  : `${formatTokenAmount(maxStakePerUser, decimals)} ${symbol}`.trim(),
          },
        ]}
      >
        <OutcomeBadges labels={previewOutcomes} />
      </StakeReadout>
    </>
  );

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <DeskModeSwitcher family="evm" active="pool" />
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">{dict.pool.createTitle}</h1>
          <p className="mt-2 max-w-2xl text-base leading-relaxed text-[var(--muted)]">
            {dict.pool.createDescription}
          </p>
        </div>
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
              className="rounded-lg border border-[var(--accent-fg)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--accent-fg)] hover:text-[var(--accent)] disabled:opacity-50"
            >
              {switchingChain ? dict.wallet.connecting : dict.wallet.networkMismatchAction}
            </button>
          </div>
        </InlineAlert>
      ) : null}

      {!poolAddress ? <InlineAlert tone="plain">{dict.common.notFound}</InlineAlert> : null}

      <CreationStudioShell rail={<CreationStepRail steps={steps} />} preview={preview}>
        <StudioStep step={steps[0]}>
          <CreationTemplateBar onSelect={handleApplyTemplate} />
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

          <StudioGroup
            title={
              <span className="flex items-center gap-2">
                {dict.pool.numOutcomesLabel}
                <StatusPill>{outcomeLabels.length.toString()}</StatusPill>
              </span>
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
                    className={`${SMALL_BUTTON_CLASS} h-[42px] w-[42px] shrink-0 px-0`}
                  >
                    <Trash2 aria-hidden className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
            {outcomesError ? (
              <p className="text-xs font-medium text-[var(--no-fg)]">{outcomesError}</p>
            ) : null}
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={handleAddOutcome}
                disabled={outcomeLabels.length >= MAX_OUTCOMES}
                className={SMALL_BUTTON_CLASS}
              >
                <Plus aria-hidden className="h-3.5 w-3.5" />
                {dict.terms.addOutcome}
              </button>
              <span className="text-xs text-[var(--muted)]">{dict.pool.numOutcomesHint}</span>
            </div>
          </StudioGroup>

          <StudioGroup>
            <AdvancedSettingsDetails
              hint={dict.creationTemplates.advancedAccessHint}
              autoOpen={gateSignerInput.trim() !== "" || gateSignerError !== null}
            >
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
            </AdvancedSettingsDetails>
          </StudioGroup>

          {termsPayload ? (
            <StudioGroup>
              <ProvenanceDetails
                entries={[
                  {
                    label: dict.terms.hashLabel,
                    value: termsPayload.termsHash,
                    copyLabel: dict.terms.copyHash,
                  },
                  ...(termsCid ? [{ label: dict.v11.cidLabel, value: termsCid }] : []),
                ]}
              />
              {companionUrl ? (
                <CompanionPublishRow
                  onPublish={() =>
                    void handlePublishTerms(termsPayload.payload, termsPayload.termsHash)
                  }
                  publishing={publishingTerms}
                  message={
                    publishedTermsHashRef.current === termsPayload.termsHash
                      ? termsPublishMessage
                      : null
                  }
                  error={termsPublishError}
                />
              ) : null}
            </StudioGroup>
          ) : null}
        </StudioStep>

        <StudioStep step={steps[1]}>
          <EvmCollateralField
            label={dict.common.token}
            value={tokenInput}
            onChange={setTokenInput}
            onSelectPreset={(token) => setTokenInput(token)}
            tokens={supportedTokens}
            tokenAddress={tokenAddress}
            tokenInfo={tokenInfo}
            tokenReady={tokenReady}
            error={tokenError}
            connected={connected !== null}
          />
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

          <StudioGroup title={dict.common.deadline}>
            <DeadlineScheduleBuilder
              now={chainNow}
              closeValue={bettingCloseTime}
              expiryValue={expiry}
              resolveValue={resolveDeadline}
              closeLabel={dict.pool.bettingCloseTimeLabel}
              expiryLabel={dict.core.expiryLabel}
              resolveLabel={dict.core.resolveDeadlineLabel}
              onApply={(next) => {
                deadlinesInitialized.current = true;
                setBettingCloseTime(next.close);
                setExpiry(next.expiry);
                setResolveDeadline(next.resolve);
              }}
            />
            <DeadlineTimeline
              now={chainNow}
              deadlines={[
                {
                  label: dict.pool.bettingCloseTimeLabel,
                  value: bettingCloseTime,
                  onChange: setBettingCloseTime,
                },
                { label: dict.core.expiryLabel, value: expiry, onChange: setExpiry },
                {
                  label: dict.core.resolveDeadlineLabel,
                  value: resolveDeadline,
                  onChange: setResolveDeadline,
                },
              ]}
              error={timelineError}
            />
          </StudioGroup>
        </StudioStep>

        <StudioStep step={steps[2]}>
          <ResolverConfigForm
            state={resolverState}
            onChange={setResolverState}
            numOutcomes={outcomeLabels.length}
            expiry={expiryTs}
            resolveDeadline={resolveDeadlineTs}
            stakeTokenDecimals={decimals}
            stakeTokenSymbol={symbol || undefined}
            onResolutionChange={setResolverResolution}
          />

          <StudioGroup>
            {batchCapabilities.atomic || batchCapabilities.paymaster ? (
              <div className="flex flex-wrap items-center gap-2">
                {batchCapabilities.atomic ? (
                  <StatusPill tone="yes">{dict.v11.atomicBatchBadge}</StatusPill>
                ) : null}
                {batchCapabilities.paymaster ? (
                  <StatusPill tone="yes">{dict.v11.paymasterActiveBadge}</StatusPill>
                ) : null}
              </div>
            ) : null}
            {!connected ? (
              <p className="text-sm text-[var(--muted)]">{dict.wallet.connect}</p>
            ) : null}
            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={!canSubmit}
              className={`${PRIMARY_BUTTON_CLASS} w-full py-3 text-base`}
            >
              {pending ? <Spinner /> : null}
              {pending ? dict.common.loading : dict.pool.createAction}
            </button>
            {error ? <InlineAlert tone="strong">{error}</InlineAlert> : null}
          </StudioGroup>
        </StudioStep>
      </CreationStudioShell>
    </div>
  );
}
