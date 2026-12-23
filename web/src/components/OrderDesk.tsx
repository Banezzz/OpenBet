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
import {
  SlippageSimulatorCard,
  ShareLinkCard,
} from "./shared";
import {
  checkNativeRouterBinding,
  getPermitDeadline,
  sendPlannedCall,
  signEip2612Permit,
} from "./shared/native-router";
import { ResolverConfigForm } from "./ResolverConfigForm";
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
              const hash = await walletClient.writeContract({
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

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{dict.order.createTitle}</h1>
        <p className="mt-1 text-sm text-[var(--muted)]">{dict.order.createDescription}</p>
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

      {!orderAddress ? <InlineAlert tone="plain">{dict.common.notFound}</InlineAlert> : null}

      <Card title={dict.terms.title} description={dict.terms.description}>
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={dict.order.tokenLabel}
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
                      onClick={() => {
                        setTokenInput(supportedTokens.weth ?? "");
                        setUseNativeEth(true);
                      }}
                      className={SMALL_BUTTON_CLASS}
                    >
                      {`${supportedTokens.isLocalMocks ? "WETH9" : "ETH (WETH9)"} · ${supportedTokens.weth.slice(0, 6)}…${supportedTokens.weth.slice(-4)}`}
                    </button>
                  ) : null}
                  {supportedTokens.usdc ? (
                    <button
                      type="button"
                      onClick={() => {
                        setTokenInput(supportedTokens.usdc ?? "");
                        setUseNativeEth(false);
                      }}
                      className={SMALL_BUTTON_CLASS}
                    >
                      {`${supportedTokens.isLocalMocks ? "mUSDC" : "USDC"} · ${supportedTokens.usdc.slice(0, 6)}…${supportedTokens.usdc.slice(-4)}`}
                    </button>
                  ) : null}
                  {supportedTokens.usdt ? (
                    <button
                      type="button"
                      onClick={() => {
                        setTokenInput(supportedTokens.usdt ?? "");
                        setUseNativeEth(false);
                      }}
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
                  {connected && orderAddress && tokenInfo.allowance !== null ? (
                    <p className="font-mono-tabular">
                      {`allowance: ${formatTokenAmount(tokenInfo.allowance, decimals)} ${tokenInfo.symbol ?? ""}`}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          {tokenIsWeth9 ? (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={useNativeEth}
                onChange={(event) => setUseNativeEth(event.target.checked)}
                className="mt-0.5 accent-[var(--accent)]"
              />
              <span>{dict.v11.useNativeEthLabel}</span>
            </label>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={dict.order.totalMakerStake} error={makerStakeError}>
              <input
                type="text"
                inputMode="decimal"
                value={totalMakerStakeInput}
                onChange={(event) => setTotalMakerStakeInput(event.target.value)}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field label={dict.order.totalTakerStake} error={takerStakeError}>
              <input
                type="text"
                inputMode="decimal"
                value={totalTakerStakeInput}
                onChange={(event) => setTotalTakerStakeInput(event.target.value)}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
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

          {fillLimitsError ? <InlineAlert tone="plain">{fillLimitsError}</InlineAlert> : null}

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

          <div className="grid gap-4 sm:grid-cols-3">
            <DeadlineInput
              label={dict.order.fillCloseTime}
              value={fillCloseTime}
              onChange={setFillCloseTime}
              error={timelineError}
            />
            <DeadlineInput
              label={dict.order.expiryLabel}
              value={expiry}
              onChange={setExpiry}
            />
            <DeadlineInput
              label={dict.order.resolveDeadlineLabel}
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

      {totalMakerStake !== null &&
      totalTakerStake !== null &&
      totalMakerStake > 0n &&
      totalTakerStake > 0n ? (
        <SlippageSimulatorCard
          mode="order"
          decimals={decimals}
          symbol={tokenReady ? (tokenInfo.symbol ?? "") : ""}
          fillAmount={totalTakerStake}
          totalMakerStake={totalMakerStake}
          totalTakerStake={totalTakerStake}
          title={dict.order.impliedOdds}
        />
      ) : null}

      <ResolverConfigForm
        state={resolverState}
        onChange={setResolverState}
        numOutcomes={2}
        expiry={expiryTs}
        resolveDeadline={resolveDeadlineTs}
        stakeTokenDecimals={decimals}
        stakeTokenSymbol={tokenReady ? (tokenInfo.symbol ?? undefined) : undefined}
        onResolutionChange={setResolverResolution}
      />

      <Card title={dict.order.createTitle}>
        <div className="space-y-3">
          {connected &&
          insufficientBalance &&
          decimals !== null &&
          tokenInfo.balance !== null &&
          totalMakerStake !== null ? (
            <InlineAlert tone="plain">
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
            className={PRIMARY_BUTTON_CLASS}
          >
            {pending ? <Spinner /> : null}
            {pending ? dict.common.loading : dict.order.createTitle}
          </button>
          {error ? <InlineAlert tone="strong">{error}</InlineAlert> : null}
        </div>
      </Card>

      {created ? (
        <Card
          title={dict.order.detailTitle}
          badge={
            <span className="font-mono-tabular text-xs">
              #{created.orderId.toString()}
            </span>
          }
        >
          <div className="space-y-3">
            <dl>
              <DataRow label={dict.order.orderIdLabel}>{created.orderId.toString()}</DataRow>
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
            <ShareLinkCard
              query={created.query}
              companionUrl={companionUrl}
              syncStatus="disabled"
            />
            <div className="flex flex-wrap gap-2">
              <CopyButton
                value={created.payload}
                label={dict.terms.copyPayload}
                className={SECONDARY_BUTTON_CLASS}
              />
              <StatusPill>{dict.order.title}</StatusPill>
            </div>
          </div>
        </Card>
      ) : null}
    </div>
  );
}
