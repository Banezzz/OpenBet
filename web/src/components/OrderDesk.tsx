"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { encodeFunctionData, parseEventLogs, zeroAddress, type Address } from "viem";
import type { TransactionReceipt } from "viem";
import { useAccount, usePublicClient, useSwitchChain, useWalletClient } from "wagmi";

import { OpenBetOrderABI } from "../abi/OpenBetOrder";
import { getSupportedChain } from "../config/chains";
import { isSupportedEvmToken } from "../config/tokens";
import { formatTemplate } from "../i18n";
import {
  buildMarketQuery,
  buildNativeRouterEthDepositCall,
  buildNativeRouterPermitDepositCall,
  encodeTermsPayload,
  formatTokenAmount,
  marketStorageKey,
  parseTokenAmount,
  sanitizeDisplayText,
  type MarketRef,
} from "../lib";
import {
  EvmBatchPendingTimeoutError,
  executeEvmBatchOrSequential,
  getCanonicalWeth9Address,
  planEvmFundingCalls,
  waitForEvmBatchConfirmation,
  type Eip1193RequestFn,
  type PlannedEvmCall,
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
  SlippageSimulatorCard,
} from "./shared";
import { formatOrderPotLabel } from "./shared/MarketSummaryCard";
import {
  checkNativeRouterBinding,
  getPermitDeadline,
  sendPlannedCall,
  signEip2612Permit,
} from "./shared/native-router";
import {
  AdvancedSettingsDetails,
  CHECKBOX_CLASS,
  CompanionPublishRow,
  CreationReceipt,
  CreationTemplateBar,
  DeadlineTimeline,
  EvmCollateralField,
  ProvenanceDetails,
  ResolverConfigForm,
  StakeReadout,
  StudioGroup,
  StudioStep,
  TOGGLE_CLASS,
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

interface CreatedOrder {
  ref: MarketRef;
  query: string;
  payload: string;
  termsHash: string;
  cid: string;
  orderId: bigint;
}

export function OrderDesk() {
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
    isConnected && (walletChainId === null || !getSupportedChain(walletChainId));
  const orderAddress = resolvedDeployment.contracts?.order ?? null;
  const samples = resolvedDeployment.samples;

  const [tokenInput, setTokenInput] = useState("");
  const [totalMakerStakeInput, setTotalMakerStakeInput] = useState("");
  const [totalTakerStakeInput, setTotalTakerStakeInput] = useState("");
  const [minFillInput, setMinFillInput] = useState("0");
  const [maxFillPerUserInput, setMaxFillPerUserInput] = useState("0");
  const [gateSignerInput, setGateSignerInput] = useState("");
  const [fillCloseTime, setFillCloseTime] = useState("");
  const [expiry, setExpiry] = useState("");
  const [resolveDeadline, setResolveDeadline] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [outcome1, setOutcome1] = useState("");
  const [outcome2, setOutcome2] = useState("");
  const [resolverState, setResolverState] = useState<ResolverFormState>(() =>
    createInitialResolverFormState(samples),
  );
  const [resolverResolution, setResolverResolution] = useState<ResolverResolution | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);
  const [useNativeEth, setUseNativeEth] = useState(false);
  const [publishingTerms, setPublishingTerms] = useState(false);
  const [termsPublishMessage, setTermsPublishMessage] = useState<string | null>(null);
  const [termsPublishError, setTermsPublishError] = useState<string | null>(null);
  const deadlinesInitialized = useRef(false);
  /** Terms hash `termsPublishMessage` is about; edits to the draft change its hash. */
  const publishedTermsHashRef = useRef<string | null>(null);

  useEffect(() => {
    if (deadlinesInitialized.current || chainNow === null) return;
    deadlinesInitialized.current = true;
    const fillCloseDefault = timestampToDateTimeLocal(chainNow + 86_400n);
    const expiryDefault = timestampToDateTimeLocal(chainNow + 2n * 86_400n);
    const resolveDefault = timestampToDateTimeLocal(chainNow + 3n * 86_400n);
    setFillCloseTime((previous) => (previous === "" ? fillCloseDefault : previous));
    setExpiry((previous) => (previous === "" ? expiryDefault : previous));
    setResolveDeadline((previous) => (previous === "" ? resolveDefault : previous));
  }, [chainNow]);

  useEffect(() => {
    if (!samples?.ethUsdFeed) return;
    setResolverState((previous) =>
      previous.priceFeed === ""
        ? { ...previous, priceFeed: samples.ethUsdFeed as string }
        : previous,
    );
  }, [samples?.ethUsdFeed]);

  const tokenAddress = parseAddressField(tokenInput);
  const tokenInfo = useTokenInfo(
    tokenAddress,
    connected ?? undefined,
    orderAddress ?? undefined,
    activeChainId,
  );
  const tokenMatchesInput = Boolean(
    tokenAddress && tokenInfo.token?.toLowerCase() === tokenAddress.toLowerCase(),
  );
  const tokenReady = tokenMatchesInput && !tokenInfo.isLoading;
  const decimals = tokenReady ? tokenInfo.decimals : null;
  const supportedTokens = useContractSupportedEvmTokens(
    activeChainId,
    orderAddress,
    resolvedDeployment,
  );
  const weth9Address =
    supportedTokens.weth ?? getCanonicalWeth9Address(activeChainId, resolvedDeployment);
  const tokenSupported = tokenAddress
    ? isSupportedEvmToken(activeChainId, tokenAddress, resolvedDeployment, supportedTokens)
    : true;
  const tokenIsWeth9 = Boolean(
    tokenAddress && weth9Address && tokenAddress.toLowerCase() === weth9Address.toLowerCase(),
  );
  const useNativeWrap = useNativeEth && tokenIsWeth9;

  const totalMakerStake =
    decimals !== null && totalMakerStakeInput.trim() !== ""
      ? parseTokenAmount(totalMakerStakeInput, decimals)
      : null;
  const totalTakerStake =
    decimals !== null && totalTakerStakeInput.trim() !== ""
      ? parseTokenAmount(totalTakerStakeInput, decimals)
      : null;
  const minFillAmount =
    decimals !== null && minFillInput.trim() !== ""
      ? parseTokenAmount(minFillInput, decimals)
      : null;
  const maxFillPerUser =
    decimals !== null && maxFillPerUserInput.trim() !== ""
      ? parseTokenAmount(maxFillPerUserInput, decimals)
      : null;

  const gateSigner =
    gateSignerInput.trim() === ""
      ? zeroAddress
      : parseAddressField(gateSignerInput, { allowZero: true });

  const fillCloseTs = parseDateTimeLocalToTimestamp(fillCloseTime);
  const expiryTs = parseDateTimeLocalToTimestamp(expiry);
  const resolveDeadlineTs = parseDateTimeLocalToTimestamp(resolveDeadline);
  const timeline = validateMarketTimeline(chainNow, fillCloseTs, expiryTs, resolveDeadlineTs);

  const termsPayload = useMemo(() => {
    if (!title.trim() || !outcome1.trim() || !outcome2.trim()) return null;
    try {
      return encodeTermsPayload({
        v: 1,
        title,
        ...(description.trim() ? { description } : {}),
        outcomes: [outcome1.trim(), outcome2.trim()],
      });
    } catch {
      return null;
    }
  }, [title, description, outcome1, outcome2]);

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

  const makerStakeError =
    totalMakerStakeInput.trim() === ""
      ? null
      : totalMakerStake === null
        ? dict.common.invalidInput
        : totalMakerStake === 0n
          ? dict.errors.ZeroAmount
          : null;
  const takerStakeError =
    totalTakerStakeInput.trim() === ""
      ? null
      : totalTakerStake === null
        ? dict.common.invalidInput
        : totalTakerStake === 0n
          ? dict.errors.ZeroAmount
          : null;
  const minFillError =
    minFillInput.trim() === ""
      ? null
      : minFillAmount === null
        ? dict.common.invalidInput
        : null;
  const maxFillError =
    maxFillPerUserInput.trim() === ""
      ? null
      : maxFillPerUser === null
        ? dict.common.invalidInput
        : null;
  const gateSignerError =
    gateSignerInput.trim() !== "" && gateSigner === null ? dict.common.invalidInput : null;

  const timelineError =
    fillCloseTime !== "" || expiry !== "" || resolveDeadline !== ""
      ? !fillCloseTs || !expiryTs || !resolveDeadlineTs
        ? dict.common.invalidInput
        : timeline.error === "InvalidDeadlines"
          ? dict.errors.InvalidDeadlines
          : null
      : null;

  const fillLimitsValid =
    totalTakerStake !== null &&
    minFillAmount !== null &&
    maxFillPerUser !== null &&
    minFillAmount <= totalTakerStake &&
    (maxFillPerUser === 0n || minFillAmount <= maxFillPerUser);
  const fillLimitsError =
    minFillAmount !== null &&
    maxFillPerUser !== null &&
    totalTakerStake !== null &&
    !fillLimitsValid
      ? dict.errors.InvalidFillLimits
      : null;

  const insufficientBalance =
    connected &&
    !useNativeWrap &&
    tokenInfo.balance !== null &&
    totalMakerStake !== null &&
    totalMakerStake > 0n &&
    tokenInfo.balance < totalMakerStake;

  const insufficientAllowance =
    connected &&
    orderAddress &&
    tokenInfo.allowance !== null &&
    totalMakerStake !== null &&
    totalMakerStake > 0n &&
    tokenInfo.allowance < totalMakerStake;

  const canSubmit = Boolean(
    orderAddress &&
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
      totalMakerStake !== null &&
      totalMakerStake > 0n &&
      totalTakerStake !== null &&
      totalTakerStake > 0n &&
      minFillAmount !== null &&
      maxFillPerUser !== null &&
      fillLimitsValid &&
      gateSigner !== null &&
      timeline.valid &&
      termsPayload &&
      resolverResolution?.ok &&
      resolverResolution.resolverAddress &&
      resolverResolution.resolverData &&
      tokenInfo.balance !== null &&
      !insufficientBalance &&
      !pending,
  );

  const handleApplyTemplate = (id: CreationTemplateId) => {
    const draft = buildCreationTemplateDraft({
      id,
      desk: "order",
      family: "evm",
      nowSec: chainNow,
      dict,
      chainId: activeChainId,
      evmSamples: samples,
    });
    deadlinesInitialized.current = true;
    setTitle(draft.title);
    setDescription(draft.description);
    setOutcome1(draft.outcomes[0] ?? "");
    setOutcome2(draft.outcomes[1] ?? "");
    setFillCloseTime(timestampToDateTimeLocal(draft.deadlines.close));
    setExpiry(timestampToDateTimeLocal(draft.deadlines.expiry));
    setResolveDeadline(timestampToDateTimeLocal(draft.deadlines.resolve));
    setResolverState((previous) => ({ ...previous, ...draft.evmResolverPatch }));
  };

  const handleSwitchNetwork = async () => {
    setError(null);
    try {
      await switchChainAsync({ chainId: activeChainId });
    } catch (err) {
      setError(decodeOpenBetError(err, "order", dict));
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
      setTermsPublishError(decodeOpenBetError(err, "order", dict));
    } finally {
      setPublishingTerms(false);
    }
  };

  const handleSubmit = async () => {
    setError(null);
    setCreated(null);
    if (
      !canSubmit ||
      !orderAddress ||
      !connected ||
      !publicClient ||
      !walletClient ||
      !tokenAddress ||
      decimals === null ||
      totalMakerStake === null ||
      totalTakerStake === null ||
      minFillAmount === null ||
      maxFillPerUser === null ||
      gateSigner === null ||
      fillCloseTs === null ||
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
      const request = walletClient
        ? (walletClient as unknown as { request?: Eip1193RequestFn }).request
        : undefined;
      const createOrderParams = {
        token: tokenAddress,
        resolver: resolverResolution.resolverAddress,
        gateSigner,
        totalMakerStake,
        totalTakerStake,
        minFillAmount,
        maxFillPerUser,
        fillCloseTime: fillCloseTs,
        expiry: expiryTs,
        resolveDeadline: resolveDeadlineTs,
        termsHash: termsPayload.termsHash,
        resolverData: resolverResolution.resolverData,
      } as const;
      const createOrderData = encodeFunctionData({
        abi: OpenBetOrderABI,
        functionName: "createOrder",
        args: [createOrderParams],
      });

      // Local browser termsHash cache only (zero network call before wallet approval).
      cacheVerifiedTermsPayload(termsPayload.payload, termsPayload.termsHash);

      const extractOrderIdFromReceipts = async (
        receipts: ReadonlyArray<{ logs: unknown }>,
      ): Promise<bigint | null> => {
        for (const receipt of receipts) {
          const logs = parseEventLogs({
            abi: OpenBetOrderABI,
            eventName: "OrderCreated",
            logs: receipt.logs as TransactionReceipt["logs"],
          });
          const matching = logs.find(
            (log) => log.address.toLowerCase() === orderAddress.toLowerCase(),
          );
          if (matching) return matching.args.orderId;
        }
        try {
          const currentNext = await publicClient.readContract({
            address: orderAddress,
            abi: OpenBetOrderABI,
            functionName: "nextOrderId",
          });
          for (
            let candidate = currentNext - 1n;
            candidate >= 1n;
            candidate -= 1n
          ) {
            const onChainOrder = await publicClient.readContract({
              address: orderAddress,
              abi: OpenBetOrderABI,
              functionName: "getOrder",
              args: [candidate],
            });
            if (
              onChainOrder.maker.toLowerCase() === connected.toLowerCase() &&
              onChainOrder.termsHash.toLowerCase() === termsPayload.termsHash.toLowerCase() &&
              onChainOrder.gateSigner.toLowerCase() === gateSigner.toLowerCase()
            ) {
              return candidate;
            }
          }
        } catch {
          // Ignore fallback scan failure; caller reports missing event.
        }
        return null;
      };

      const nativeRouterAddress = resolvedDeployment.contracts?.nativeRouter ?? null;
      const routerBound = nativeRouterAddress
        ? await checkNativeRouterBinding({
            publicClient,
            routerAddress: nativeRouterAddress,
            weth9Address,
            targetKind: "order",
            targetAddress: orderAddress,
          })
        : false;

      let orderId: bigint | null = null;
      let routerReceipt: TransactionReceipt | null = null;
      let routerUsed = false;

      if (useNativeWrap && nativeRouterAddress && routerBound) {
        const call = buildNativeRouterEthDepositCall({
          routerAddress: nativeRouterAddress,
          entrypoint: "createOrderWithEth",
          params: createOrderParams,
          value: totalMakerStake,
        });
        routerReceipt = await sendPlannedCall({
          walletClient,
          publicClient,
          account: connected,
          call,
        });
        routerUsed = true;
      } else if (
        !useNativeWrap &&
        nativeRouterAddress &&
        routerBound &&
        tokenInfo.allowance !== null &&
        tokenInfo.allowance < totalMakerStake
      ) {
        const permit = await signEip2612Permit({
          publicClient,
          walletClient,
          chainId: activeChainId,
          tokenAddress,
          owner: connected,
          spender: nativeRouterAddress,
          value: totalMakerStake,
          deadline: getPermitDeadline(chainNow),
        });
        if (permit) {
          const call = buildNativeRouterPermitDepositCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "createOrderWithPermit",
            params: createOrderParams,
            permit,
          });
          routerReceipt = await sendPlannedCall({
            walletClient,
            publicClient,
            account: connected,
            call,
          });
          routerUsed = true;
        }
      }

      if (routerUsed && routerReceipt) {
        orderId = await extractOrderIdFromReceipts([routerReceipt]);
      } else {
        const fundingPlan = planEvmFundingCalls({
          requiredStake: totalMakerStake,
          currentAllowance: tokenInfo.allowance ?? 0n,
          spender: orderAddress,
          useNativeEth: useNativeWrap,
          currentWethBalance: tokenInfo.balance ?? 0n,
          tokenAddress,
          weth9Address: weth9Address ?? undefined,
          chainId: activeChainId,
          resolvedDeployment,
        });
        const fundingCalls: PlannedEvmCall[] = fundingPlan.map((call) => ({
          to: call.to,
          data: call.data,
          ...(call.value !== undefined ? { value: call.value } : {}),
        }));
        const receiptBox: { receipt: TransactionReceipt | null } = { receipt: null };
        const result = await executeEvmBatchOrSequential({
          chainId: activeChainId,
          calls: [...fundingCalls, { to: orderAddress, data: createOrderData }],
          request,
          address: connected,
          paymasterUrl: evmPaymasterUrl,
          sendSequentialCall: async (call) => {
            if (
              call.to.toLowerCase() === orderAddress.toLowerCase() &&
              call.data === createOrderData
            ) {
              const hash = await simulateAndWriteContract(publicClient, walletClient, {
                account: connected,
                address: orderAddress,
                abi: OpenBetOrderABI,
                functionName: "createOrder",
                args: [createOrderParams],
              });
              receiptBox.receipt = await waitForSuccessfulReceipt(publicClient, hash);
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
        if (receiptBox.receipt) {
          orderId = await extractOrderIdFromReceipts([receiptBox.receipt]);
        } else if (result.mode === "eip5792" && result.batchId) {
          const confirmed = await waitForEvmBatchConfirmation({
            request,
            batchId: result.batchId,
            publicClient,
            requireReceipts: true,
          });
          orderId = await extractOrderIdFromReceipts(confirmed.receipts);
          if (orderId === null) {
            throw new EvmBatchPendingTimeoutError(
              result.batchId,
              new Error("OrderCreated event not yet available in confirmed batch receipts"),
            );
          }
        }
      }

      if (orderId === null) {
        throw new Error("OrderCreated event not found in confirmed transaction receipts");
      }

      const ref: MarketRef = {
        chainId: activeChainId,
        kind: "order",
        contract: orderAddress,
        id: orderId,
      };
      const cid = computeIpfsRawCidV1(encodeCanonicalTermsBytes(termsPayload.envelope));
      cacheVerifiedTermsPayload(
        termsPayload.payload,
        termsPayload.termsHash,
        marketStorageKey(ref),
      );
      trackLocalEvmMarket({
        chainId: activeChainId,
        kind: "order",
        contract: orderAddress,
        id: orderId,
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
        kind: "order",
        contract: orderAddress,
        id: orderId,
        payload: termsPayload.payload,
        cid,
      });
      markMarketJustCreated(buildPostCreationEvmKey(activeChainId, "order", orderAddress, orderId));
      recordCreationComplete("order");
      setCreated({
        ref,
        query,
        payload: termsPayload.payload,
        termsHash: termsPayload.termsHash,
        cid,
        orderId,
      });
      tokenInfo.refresh();
      await refreshChainTimestamp();
    } catch (err) {
      setError(decodeOpenBetError(err, "order", dict));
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
  );
  const [side1Label, side2Label] =
    resolverPreview.outcomeLabels ??
    [outcome1, outcome2].map(
      (label, index) =>
        sanitizeDisplayText(label).trim() ||
        formatTemplate(dict.pool.outcomeLabel, { index: index + 1 }),
    );
  const stakesReady =
    totalMakerStake !== null &&
    totalTakerStake !== null &&
    totalMakerStake > 0n &&
    totalTakerStake > 0n;
  const formatStake = (amount: bigint | null): string =>
    amount !== null && decimals !== null
      ? `${formatTokenAmount(amount, decimals)} ${symbol}`.trim()
      : "—";
  // Nothing is matched before the order exists, so the draft pot is `0 / target`.
  const draftPotLabel =
    stakesReady && decimals !== null
      ? formatOrderPotLabel(
          {
            totalMakerStake,
            totalTakerStake,
            filledTakerStake: 0n,
            matchedMakerStake: 0n,
          },
          true,
          (amount) => formatTokenAmount(amount, decimals),
          symbol,
        )
      : null;
  const steps = buildCreationSteps(dict, [
    termsPayload !== null && gateSigner !== null,
    tokenReady &&
      tokenSupported &&
      !tokenInfo.isError &&
      stakesReady &&
      fillLimitsValid &&
      timeline.valid,
    resolverResolution?.ok === true,
  ]);

  const preview = (
    <>
      {created ? (
        <CreationReceipt
          title={dict.order.detailTitle}
          badge={<StatusPill tone="yes">{`#${created.orderId.toString()}`}</StatusPill>}
          rows={[
            { label: dict.order.orderIdLabel, value: created.orderId.toString() },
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
        kindLabel={dict.order.title}
        statusLabel={dict.order.status.OPEN}
        statusTone="yes"
        title={sanitizeDisplayText(title).trim() || dict.terms.titlePlaceholder}
        marketLabel={activeChainName}
        oracleCondition={resolverPreview.condition}
        badges={resolverPreview.badge ? [resolverPreview.badge] : []}
        closeTime={fillCloseTs}
        expiry={expiryTs}
        nowSec={chainNow !== null ? Number(chainNow) : null}
        odds={{
          sideAStake: stakesReady ? totalMakerStake : 0n,
          sideBStake: stakesReady ? totalTakerStake : 0n,
          sideALabel: side1Label,
          sideBLabel: side2Label,
          fillRatioBps: null,
        }}
        potLabel={draftPotLabel}
        primaryLabel={dict.order.makerLabel}
        primaryAddress={connected}
      />
      <StakeReadout
        rows={[
          {
            label: `${dict.uiV2.escrowedLiquidityLabel} · ${dict.order.makerLabel}`,
            value: formatStake(totalMakerStake),
            strong: true,
          },
          { label: dict.order.totalTakerStake, value: formatStake(totalTakerStake) },
          {
            label: dict.uiV2.totalPotLabel,
            value: draftPotLabel ?? "—",
          },
        ]}
      />
    </>
  );

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <DeskModeSwitcher family="evm" active="order" />
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">{dict.order.createTitle}</h1>
          <p className="mt-2 max-w-2xl text-base leading-relaxed text-[var(--muted)]">
            {dict.order.createDescription}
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

      {!orderAddress ? <InlineAlert tone="plain">{dict.common.notFound}</InlineAlert> : null}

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

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={formatTemplate(dict.pool.outcomeLabel, { index: 1 })}
              error={outcome1.trim() === "" ? dict.common.invalidInput : undefined}
            >
              <input
                type="text"
                value={outcome1}
                onChange={(event) => setOutcome1(event.target.value)}
                placeholder={dict.terms.outcomePlaceholder}
                maxLength={120}
                className={INPUT_CLASS}
              />
            </Field>
            <Field
              label={formatTemplate(dict.pool.outcomeLabel, { index: 2 })}
              error={outcome2.trim() === "" ? dict.common.invalidInput : undefined}
            >
              <input
                type="text"
                value={outcome2}
                onChange={(event) => setOutcome2(event.target.value)}
                placeholder={dict.terms.outcomePlaceholder}
                maxLength={120}
                className={INPUT_CLASS}
              />
            </Field>
          </div>

          <StudioGroup>
            <AdvancedSettingsDetails
              hint={dict.creationTemplates.advancedAccessHint}
              autoOpen={gateSignerInput.trim() !== "" || gateSignerError !== null}
            >
              <Field
                label={dict.order.gateSignerLabel}
                hint={dict.order.gateSignerHint}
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
            label={dict.order.tokenLabel}
            value={tokenInput}
            onChange={setTokenInput}
            onSelectPreset={(token, isWeth) => {
              setTokenInput(token);
              setUseNativeEth(isWeth);
            }}
            tokens={supportedTokens}
            tokenAddress={tokenAddress}
            tokenInfo={tokenInfo}
            tokenReady={tokenReady}
            error={tokenError}
            connected={connected !== null}
            showAllowance={orderAddress !== null}
          />
          {tokenIsWeth9 ? (
            <label className={TOGGLE_CLASS}>
              <input
                type="checkbox"
                checked={useNativeEth}
                onChange={(event) => setUseNativeEth(event.target.checked)}
                className={CHECKBOX_CLASS}
              />
              <span>{dict.v11.useNativeEthLabel}</span>
            </label>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={dict.order.totalMakerStake} hint={symbol} error={makerStakeError}>
              <input
                type="text"
                inputMode="decimal"
                value={totalMakerStakeInput}
                onChange={(event) => setTotalMakerStakeInput(event.target.value)}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field label={dict.order.totalTakerStake} hint={symbol} error={takerStakeError}>
              <input
                type="text"
                inputMode="decimal"
                value={totalTakerStakeInput}
                onChange={(event) => setTotalTakerStakeInput(event.target.value)}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field
              label={dict.order.minFillAmount}
              hint={`0 · ${dict.common.none}`}
              error={minFillError}
            >
              <input
                type="text"
                inputMode="decimal"
                value={minFillInput}
                onChange={(event) => setMinFillInput(event.target.value)}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field
              label={dict.order.maxFillPerUser}
              hint={`0 · ${dict.common.optional}`}
              error={maxFillError}
            >
              <input
                type="text"
                inputMode="decimal"
                value={maxFillPerUserInput}
                onChange={(event) => setMaxFillPerUserInput(event.target.value)}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
          </div>

          {fillLimitsError ? <InlineAlert tone="strong">{fillLimitsError}</InlineAlert> : null}
          {stakesReady ? (
            <SlippageSimulatorCard
              mode="order"
              decimals={decimals}
              symbol={symbol}
              fillAmount={totalTakerStake}
              totalMakerStake={totalMakerStake}
              totalTakerStake={totalTakerStake}
              title={dict.order.impliedOdds}
            />
          ) : null}

          <StudioGroup title={dict.common.deadline}>
            <DeadlineScheduleBuilder
              now={chainNow}
              closeValue={fillCloseTime}
              expiryValue={expiry}
              resolveValue={resolveDeadline}
              closeLabel={dict.order.fillCloseTime}
              expiryLabel={dict.order.expiryLabel}
              resolveLabel={dict.order.resolveDeadlineLabel}
              onApply={(next) => {
                deadlinesInitialized.current = true;
                setFillCloseTime(next.close);
                setExpiry(next.expiry);
                setResolveDeadline(next.resolve);
              }}
            />
            <DeadlineTimeline
              now={chainNow}
              deadlines={[
                {
                  label: dict.order.fillCloseTime,
                  value: fillCloseTime,
                  onChange: setFillCloseTime,
                },
                { label: dict.order.expiryLabel, value: expiry, onChange: setExpiry },
                {
                  label: dict.order.resolveDeadlineLabel,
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
            numOutcomes={2}
            expiry={expiryTs}
            resolveDeadline={resolveDeadlineTs}
            stakeTokenDecimals={decimals}
            stakeTokenSymbol={symbol || undefined}
            onResolutionChange={setResolverResolution}
          />

          <StudioGroup>
            {connected &&
            insufficientBalance &&
            decimals !== null &&
            tokenInfo.balance !== null &&
            totalMakerStake !== null ? (
              <InlineAlert tone="warn">
                {formatTemplate(dict.errors.ERC20InsufficientBalance, {
                  sender: connected,
                  balance: formatTokenAmount(tokenInfo.balance, decimals),
                  needed: formatTokenAmount(totalMakerStake, decimals),
                })}
              </InlineAlert>
            ) : null}
            {insufficientAllowance &&
            decimals !== null &&
            tokenInfo.allowance !== null &&
            totalMakerStake !== null &&
            orderAddress ? (
              <InlineAlert tone="plain">
                {formatTemplate(dict.errors.ERC20InsufficientAllowance, {
                  spender: orderAddress,
                  allowance: formatTokenAmount(tokenInfo.allowance, decimals),
                  needed: formatTokenAmount(totalMakerStake, decimals),
                })}
              </InlineAlert>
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
              {pending ? dict.common.loading : dict.order.createTitle}
            </button>
            {error ? <InlineAlert tone="strong">{error}</InlineAlert> : null}
          </StudioGroup>
        </StudioStep>
      </CreationStudioShell>
    </div>
  );
}
