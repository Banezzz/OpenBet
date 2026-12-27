"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { encodeFunctionData, parseEventLogs, zeroAddress } from "viem";
import type { Address, TransactionReceipt } from "viem";
import { useAccount, usePublicClient, useSwitchChain, useWalletClient } from "wagmi";

import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { getSupportedChain } from "../config/chains";
import { isSupportedEvmToken } from "../config/tokens";
import {
  buildMarketQuery,
  buildNativeRouterEthDepositCall,
  buildNativeRouterPermitDepositCall,
  computeCoreImpliedOdds,
  encodeTermsPayload,
  formatTokenAmount,
  marketStorageKey,
  parseTokenAmount,
  sanitizeDisplayText,
  type MarketRef,
} from "../lib";
import {
  EvmBatchPendingTimeoutError,
  detectEvmBatchCapabilities,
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
import {
  readStoredEndpointOverrides,
  trackLocalEvmMarket,
  useRuntimeEndpoints,
  writeRuntimeEndpoints,
} from "./runtime-settings";
import { formatTemplate } from "../i18n";
import {
  useChainTimestamp,
  useDeploymentOverride,
  useI18n,
} from "./Providers";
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
  FriendAddressQuickPick,
  formatPotLabel,
  MarketSummaryCard,
} from "./shared";
import {
  checkNativeRouterBinding,
  getPermitDeadline,
  sendPlannedCall,
  signEip2612Permit,
} from "./shared/native-router";
import {
  CHECKBOX_CLASS,
  CompanionPublishRow,
  CreationReceipt,
  CreationTemplateBar,
  DeadlineTimeline,
  EvmCollateralField,
  ProvenanceDetails,
  READOUT_CLASS,
  ResolverConfigForm,
  StakeReadout,
  StudioGroup,
  StudioStep,
  TOGGLE_CLASS,
  buildCreationSteps,
  describeEvmResolverPreview,
} from "./ResolverConfigForm";
import {
  DataRow,
  Field,
  InlineAlert,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  Spinner,
  StatusPill,
} from "./ui";

interface CreatedBet {
  ref: MarketRef;
  query: string;
  payload: string;
  termsHash: string;
  cid: string;
  betId: bigint;
}

export function CoreDesk() {
  const { dict } = useI18n();
  const {
    activeChainId,
    walletChainId,
    resolvedDeployment,
  } = useDeploymentOverride();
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
  const coreAddress = resolvedDeployment.contracts?.core ?? null;
  const samples = resolvedDeployment.samples;

  const [tokenInput, setTokenInput] = useState("");
  const [makerStakeInput, setMakerStakeInput] = useState("");
  const [takerStakeInput, setTakerStakeInput] = useState("");
  const [openLink, setOpenLink] = useState(true);
  const [designatedTakerInput, setDesignatedTakerInput] = useState("");
  const [acceptDeadline, setAcceptDeadline] = useState("");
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
  const [created, setCreated] = useState<CreatedBet | null>(null);
  const [useNativeEth, setUseNativeEth] = useState(false);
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
    const acceptDefault = timestampToDateTimeLocal(chainNow + 86_400n);
    const expiryDefault = timestampToDateTimeLocal(chainNow + 2n * 86_400n);
    const resolveDefault = timestampToDateTimeLocal(chainNow + 3n * 86_400n);
    setAcceptDeadline((previous) => (previous === "" ? acceptDefault : previous));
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
    coreAddress ?? undefined,
    activeChainId,
  );
  const tokenMatchesInput = Boolean(
    tokenAddress && tokenInfo.token?.toLowerCase() === tokenAddress.toLowerCase(),
  );
  const tokenReady = tokenMatchesInput && !tokenInfo.isLoading;
  const decimals = tokenReady ? tokenInfo.decimals : null;
  const supportedTokens = useContractSupportedEvmTokens(
    activeChainId,
    coreAddress,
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

  const makerStake =
    decimals !== null && makerStakeInput.trim() !== ""
      ? parseTokenAmount(makerStakeInput, decimals)
      : null;
  const takerStake =
    decimals !== null && takerStakeInput.trim() !== ""
      ? parseTokenAmount(takerStakeInput, decimals)
      : null;

  const designatedTaker = openLink ? null : parseAddressField(designatedTakerInput);

  const acceptDeadlineTs = parseDateTimeLocalToTimestamp(acceptDeadline);
  const expiryTs = parseDateTimeLocalToTimestamp(expiry);
  const resolveDeadlineTs = parseDateTimeLocalToTimestamp(resolveDeadline);
  const timeline = validateMarketTimeline(chainNow, acceptDeadlineTs, expiryTs, resolveDeadlineTs);

  const termsPayload = useMemo(() => {
    if (!title.trim()) return null;
    try {
      return encodeTermsPayload({
        v: 1,
        title,
        ...(description.trim() ? { description } : {}),
      });
    } catch {
      return null;
    }
  }, [title, description]);

  const termsCid = useMemo(() => {
    if (!termsPayload) return null;
    try {
      return computeIpfsRawCidV1(encodeCanonicalTermsBytes(termsPayload.envelope));
    } catch {
      return null;
    }
  }, [termsPayload]);

  const impliedOdds = useMemo(() => {
    if (makerStake === null || takerStake === null || makerStake <= 0n || takerStake <= 0n) {
      return null;
    }
    try {
      return computeCoreImpliedOdds(makerStake, takerStake);
    } catch {
      return null;
    }
  }, [makerStake, takerStake]);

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
    makerStakeInput.trim() === ""
      ? null
      : makerStake === null
        ? dict.common.invalidInput
        : makerStake === 0n
          ? dict.errors.ZeroAmount
          : null;
  const takerStakeError =
    takerStakeInput.trim() === ""
      ? null
      : takerStake === null
        ? dict.common.invalidInput
        : takerStake === 0n
          ? dict.errors.ZeroAmount
          : null;
  const designatedTakerError =
    !openLink && designatedTakerInput.trim() !== "" && !designatedTaker
      ? dict.common.invalidInput
      : null;

  const timelineError =
    acceptDeadline !== "" || expiry !== "" || resolveDeadline !== ""
      ? !acceptDeadlineTs || !expiryTs || !resolveDeadlineTs
        ? dict.common.invalidInput
        : timeline.error === "InvalidDeadlines"
          ? dict.errors.InvalidDeadlines
          : null
      : null;

  const insufficientBalance =
    connected &&
    !useNativeWrap &&
    tokenInfo.balance !== null &&
    makerStake !== null &&
    makerStake > 0n &&
    tokenInfo.balance < makerStake;

  const insufficientAllowance =
    connected &&
    coreAddress &&
    tokenInfo.allowance !== null &&
    makerStake !== null &&
    makerStake > 0n &&
    tokenInfo.allowance < makerStake;

  const canSubmit = Boolean(
    coreAddress &&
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
      makerStake !== null &&
      makerStake > 0n &&
      takerStake !== null &&
      takerStake > 0n &&
      (openLink || designatedTaker !== null) &&
      timeline.valid &&
      termsPayload &&
      resolverResolution?.ok &&
      resolverResolution.resolverAddress &&
      resolverResolution.resolverData &&
      tokenInfo.balance !== null &&
      tokenInfo.allowance !== null &&
      !insufficientBalance &&
      !pending,
  );
  const pendingBatchRef = useRef<{
    batchId: string;
    chainId: number;
    account: string;
    coreAddress: Address;
    createBetData: `0x${string}`;
    preNextBetId: bigint;
    termsPayload: NonNullable<typeof termsPayload>;
  } | null>(null);

  const handleApplyTemplate = (id: CreationTemplateId) => {
    const draft = buildCreationTemplateDraft({
      id,
      desk: "core",
      family: "evm",
      nowSec: chainNow,
      dict,
      chainId: activeChainId,
      evmSamples: samples,
    });
    deadlinesInitialized.current = true;
    setTitle(draft.title);
    setDescription(draft.description);
    setAcceptDeadline(timestampToDateTimeLocal(draft.deadlines.close));
    setExpiry(timestampToDateTimeLocal(draft.deadlines.expiry));
    setResolveDeadline(timestampToDateTimeLocal(draft.deadlines.resolve));
    setResolverState((previous) => ({ ...previous, ...draft.evmResolverPatch }));
  };

  const handleSwitchNetwork = async () => {
    setError(null);
    try {
      await switchChainAsync({ chainId: activeChainId });
    } catch (err) {
      setError(decodeOpenBetError(err, "core", dict));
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
      setTermsPublishError(decodeOpenBetError(err, "core", dict));
    } finally {
      setPublishingTerms(false);
    }
  };

  const handleSubmit = async () => {
    setError(null);
    setCreated(null);
    if (
      !canSubmit ||
      !coreAddress ||
      !connected ||
      !publicClient ||
      !walletClient ||
      !tokenAddress ||
      decimals === null ||
      makerStake === null ||
      takerStake === null ||
      acceptDeadlineTs === null ||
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
    let activeBatchId: string | null = null;
    let activeTerms = termsPayload;
    let activeCreateBetData: `0x${string}` | null = null;
    let preNextBetId = 1n;
    try {
      const request = walletClient
        ? (walletClient as unknown as { request?: Eip1193RequestFn }).request
        : undefined;
      const createBetParams = {
        taker: openLink ? zeroAddress : (designatedTaker as Address),
        token: tokenAddress,
        resolver: resolverResolution.resolverAddress,
        makerStake,
        takerStake,
        acceptDeadline: acceptDeadlineTs,
        expiry: expiryTs,
        resolveDeadline: resolveDeadlineTs,
        termsHash: termsPayload.termsHash,
        resolverData: resolverResolution.resolverData,
      } as const;
      const createBetData = encodeFunctionData({
        abi: OpenBetCoreABI,
        functionName: "createBet",
        args: [createBetParams],
      });
      activeCreateBetData = createBetData;

      const existingPending = pendingBatchRef.current;
      let betId: bigint | null = null;
      let batchMode: "eip5792" | "sequential" = "sequential";
      let paymasterUsed = false;

      const extractBetIdFromReceipts = async (
        receipts: ReadonlyArray<{ logs: unknown }>,
        minBetId: bigint,
      ): Promise<bigint | null> => {
        for (const receipt of receipts) {
          const logs = parseEventLogs({
            abi: OpenBetCoreABI,
            eventName: "BetCreated",
            logs: receipt.logs as TransactionReceipt["logs"],
          });
          const matching = logs.find(
            (log) => log.address.toLowerCase() === coreAddress.toLowerCase(),
          );
          if (matching) {
            return matching.args.betId;
          }
        }
        // Fallback when an EIP-5792 wallet omits logs and transactionHash on a confirmed batch:
        // scan newly created bet IDs >= minBetId and verify maker + termsHash match on-chain.
        try {
          const currentNext = await publicClient.readContract({
            address: coreAddress,
            abi: OpenBetCoreABI,
            functionName: "nextBetId",
          });
          const startId = minBetId > 0n ? minBetId : 1n;
          for (let candidate = currentNext - 1n; candidate >= startId && candidate > 0n; candidate -= 1n) {
            const onChainBet = await publicClient.readContract({
              address: coreAddress,
              abi: OpenBetCoreABI,
              functionName: "getBet",
              args: [candidate],
            });
            if (
              onChainBet.maker.toLowerCase() === connected.toLowerCase() &&
              onChainBet.termsHash.toLowerCase() === activeTerms.termsHash.toLowerCase()
            ) {
              return candidate;
            }
          }
        } catch {
          // Ignore fallback read failure; caller retains pending batchId below.
        }
        return null;
      };

      if (
        existingPending &&
        existingPending.chainId === activeChainId &&
        existingPending.account === connected.toLowerCase() &&
        existingPending.coreAddress.toLowerCase() === coreAddress.toLowerCase() &&
        existingPending.createBetData === createBetData
      ) {
        activeBatchId = existingPending.batchId;
        activeTerms = existingPending.termsPayload;
        preNextBetId = existingPending.preNextBetId;
        batchMode = "eip5792";
        const confirmed = await waitForEvmBatchConfirmation({
          request,
          batchId: existingPending.batchId,
          publicClient,
          requireReceipts: true,
        });
        betId = await extractBetIdFromReceipts(confirmed.receipts, preNextBetId);
        if (betId === null) {
          throw new EvmBatchPendingTimeoutError(
            existingPending.batchId,
            new Error("BetCreated event not yet available in confirmed batch receipts"),
          );
        }
        pendingBatchRef.current = null;
      } else {
        // Local browser termsHash cache only (zero network call before wallet approval).
        cacheVerifiedTermsPayload(termsPayload.payload, termsPayload.termsHash);
        try {
          preNextBetId = await publicClient.readContract({
            address: coreAddress,
            abi: OpenBetCoreABI,
            functionName: "nextBetId",
          });
        } catch {
          preNextBetId = 1n;
        }

        const nativeRouterAddress = resolvedDeployment.contracts?.nativeRouter ?? null;
        const routerBound = nativeRouterAddress
          ? await checkNativeRouterBinding({
              publicClient,
              routerAddress: nativeRouterAddress,
              weth9Address,
              targetKind: "core",
              targetAddress: coreAddress,
            })
          : false;
        let routerReceipt: TransactionReceipt | null = null;
        let routerUsed = false;
        if (useNativeWrap && nativeRouterAddress && routerBound) {
          const call = buildNativeRouterEthDepositCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "createBetWithEth",
            params: createBetParams,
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
          tokenInfo.allowance < makerStake
        ) {
          const permit = await signEip2612Permit({
            publicClient,
            walletClient,
            chainId: activeChainId,
            tokenAddress,
            owner: connected,
            spender: nativeRouterAddress,
            value: makerStake,
            deadline: getPermitDeadline(chainNow),
          });
          if (permit) {
            const call = buildNativeRouterPermitDepositCall({
              routerAddress: nativeRouterAddress,
              entrypoint: "createBetWithPermit",
              params: createBetParams,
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
          if (companionUrl && autoPublishTerms) {
            void publishTermsToCompanion({
              companionUrl,
              payload: activeTerms.payload,
              termsHash: activeTerms.termsHash,
            }).catch(() => {
              // Companion publishing is best-effort; the deep link remains authoritative.
            });
          }
          const logs = parseEventLogs({
            abi: OpenBetCoreABI,
            eventName: "BetCreated",
            logs: routerReceipt.logs,
          });
          const matching =
            logs.find((log) => log.address.toLowerCase() === coreAddress.toLowerCase()) ?? logs[0];
          if (matching) betId = matching.args.betId;
        } else {
          const fundingPlan = planEvmFundingCalls({
            requiredStake: makerStake,
            currentAllowance: tokenInfo.allowance ?? 0n,
            spender: coreAddress,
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
            calls: [...fundingCalls, { to: coreAddress, data: createBetData }],
            request,
            address: connected,
            paymasterUrl: evmPaymasterUrl,
            sendSequentialCall: async (call) => {
              if (
                call.to.toLowerCase() === coreAddress.toLowerCase() &&
                call.data === createBetData
              ) {
                const hash = await simulateAndWriteContract(publicClient, walletClient, {
                  account: connected,
                  address: coreAddress,
                  abi: OpenBetCoreABI,
                  functionName: "createBet",
                  args: [createBetParams],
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
          batchMode = result.mode;
          paymasterUsed = result.paymasterUsed;

          // Publish to Companion only AFTER wallet acceptance and only when autoPublishTerms is enabled.
          if (companionUrl && autoPublishTerms) {
            void publishTermsToCompanion({
              companionUrl,
              payload: activeTerms.payload,
              termsHash: activeTerms.termsHash,
            }).catch(() => {
              // Companion publishing is best-effort; the deep link remains authoritative.
            });
          }

          if (receiptBox.receipt) {
            const logs = parseEventLogs({
              abi: OpenBetCoreABI,
              eventName: "BetCreated",
              logs: receiptBox.receipt.logs,
            });
            const matching =
              logs.find((log) => log.address.toLowerCase() === coreAddress.toLowerCase()) ?? logs[0];
            if (matching) betId = matching.args.betId;
          } else if (result.mode === "eip5792" && result.batchId) {
            activeBatchId = result.batchId;
            const confirmed = await waitForEvmBatchConfirmation({
              request,
              batchId: result.batchId,
              publicClient,
              requireReceipts: true,
            });
            betId = await extractBetIdFromReceipts(confirmed.receipts, preNextBetId);
            if (betId === null) {
              throw new EvmBatchPendingTimeoutError(
                result.batchId,
                new Error("BetCreated event not yet available in confirmed batch receipts"),
              );
            }
          }
        }
      }

      if (betId === null) {
        throw new Error("BetCreated event not found in confirmed transaction receipts");
      }
      pendingBatchRef.current = null;
      const ref: MarketRef = {
        chainId: activeChainId,
        kind: "core",
        contract: coreAddress,
        id: betId,
      };
      const cid = computeIpfsRawCidV1(encodeCanonicalTermsBytes(activeTerms.envelope));
      cacheVerifiedTermsPayload(activeTerms.payload, activeTerms.termsHash, marketStorageKey(ref));
      trackLocalEvmMarket({
        chainId: activeChainId,
        kind: "core",
        contract: coreAddress,
        id: betId,
      });
      const query = buildMarketQuery({
        chainId: activeChainId,
        kind: "core",
        contract: coreAddress,
        id: betId,
        payload: activeTerms.payload,
        cid,
      });
      markMarketJustCreated(buildPostCreationEvmKey(activeChainId, "core", coreAddress, betId));
      recordCreationComplete("core");
      setCreated({
        ref,
        query,
        payload: activeTerms.payload,
        termsHash: activeTerms.termsHash,
        cid,
        betId,
      });
      setBatchCapabilities((previous) => ({
        atomic: batchMode === "eip5792" ? true : previous.atomic,
        paymaster: previous.paymaster || paymasterUsed,
      }));
      tokenInfo.refresh();
      await refreshChainTimestamp();
    } catch (err) {
      if (err instanceof EvmBatchPendingTimeoutError && activeBatchId && activeCreateBetData) {
        pendingBatchRef.current = {
          batchId: activeBatchId,
          chainId: activeChainId,
          account: connected.toLowerCase(),
          coreAddress,
          createBetData: activeCreateBetData,
          preNextBetId,
          termsPayload: activeTerms,
        };
      } else {
        pendingBatchRef.current = null;
      }
      setError(decodeOpenBetError(err, "core", dict));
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
  const [side1Label, side2Label] = resolverPreview.outcomeLabels ?? [
    dict.core.makerLabel,
    dict.core.takerLabel,
  ];
  const outcomeMeanings = resolverPreview.outcomeLabels ?? [
    dict.core.outcomeLabels.MAKER_WINS,
    dict.core.outcomeLabels.TAKER_WINS,
  ];
  const stakesReady =
    makerStake !== null && takerStake !== null && makerStake > 0n && takerStake > 0n;
  const formatStake = (amount: bigint | null): string =>
    amount !== null && decimals !== null
      ? `${formatTokenAmount(amount, decimals)} ${symbol}`.trim()
      : "—";
  const steps = buildCreationSteps(dict, [
    termsPayload !== null && (openLink || designatedTaker !== null),
    tokenReady && tokenSupported && !tokenInfo.isError && stakesReady && timeline.valid,
    resolverResolution?.ok === true,
  ]);

  const preview = (
    <>
      {created ? (
        <CreationReceipt
          title={dict.core.detailTitle}
          badge={<StatusPill tone="yes">{`#${created.betId.toString()}`}</StatusPill>}
          rows={[
            { label: dict.core.betIdLabel, value: created.betId.toString() },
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
        kindLabel={dict.nav.core}
        statusLabel={dict.core.status.OPEN}
        statusTone="yes"
        title={sanitizeDisplayText(title).trim() || dict.terms.titlePlaceholder}
        marketLabel={activeChainName}
        oracleCondition={resolverPreview.condition}
        badges={resolverPreview.badge ? [resolverPreview.badge] : []}
        closeTime={acceptDeadlineTs}
        expiry={expiryTs}
        nowSec={chainNow !== null ? Number(chainNow) : null}
        odds={{
          sideAStake: stakesReady ? makerStake : 0n,
          sideBStake: stakesReady ? takerStake : 0n,
          sideALabel: side1Label,
          sideBLabel: side2Label,
        }}
        potLabel={
          stakesReady && decimals !== null
            ? formatPotLabel(makerStake + takerStake, decimals, symbol)
            : null
        }
        primaryLabel={dict.core.makerLabel}
        primaryAddress={connected}
      />
      <StakeReadout
        rows={[
          {
            label: `${dict.uiV2.escrowedLiquidityLabel} · ${dict.core.makerStakeLabel}`,
            value: formatStake(makerStake),
            strong: true,
          },
          { label: dict.core.takerStakeLabel, value: formatStake(takerStake) },
          {
            label: `${dict.uiV2.totalPotLabel} · ${dict.core.status.LOCKED}`,
            value: formatStake(stakesReady ? makerStake + takerStake : null),
          },
        ]}
      />
    </>
  );

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <DeskModeSwitcher family="evm" active="core" />
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">{dict.core.createTitle}</h1>
          <p className="mt-2 max-w-2xl text-base leading-relaxed text-[var(--muted)]">
            {dict.core.createDescription}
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

      {!coreAddress ? (
        <InlineAlert tone="plain">{dict.common.notFound}</InlineAlert>
      ) : null}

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

          <dl className="grid gap-2.5 sm:grid-cols-2">
            {outcomeMeanings.map((meaning, index) => (
              <div
                key={index}
                className={`rounded-xl border px-3.5 py-3 ${
                  index === 0
                    ? "border-[var(--yes-border)] bg-[var(--yes-soft)]"
                    : "border-[var(--no-border)] bg-[var(--no-soft)]"
                }`}
              >
                <dt className="text-xs text-[var(--muted)]">
                  {formatTemplate(dict.pool.outcomeLabel, { index: index + 1 })}
                </dt>
                <dd
                  className={`mt-0.5 break-words text-sm font-semibold ${
                    index === 0 ? "text-[var(--yes-fg)]" : "text-[var(--no-fg)]"
                  }`}
                >
                  {meaning}
                </dd>
              </div>
            ))}
          </dl>

          <StudioGroup>
            <label className={TOGGLE_CLASS}>
              <input
                type="checkbox"
                checked={openLink}
                onChange={(event) => setOpenLink(event.target.checked)}
                className={CHECKBOX_CLASS}
              />
              <span>
                <span className="block font-medium">{dict.core.openLinkLabel}</span>
                <span className="block text-xs text-[var(--muted)]">
                  {dict.core.designatedTakerHint}
                </span>
              </span>
            </label>
            {!openLink ? (
              <Field
                label={dict.core.designatedTakerLabel}
                hint={dict.core.designatedTakerHint}
                error={designatedTakerError}
              >
                <input
                  type="text"
                  value={designatedTakerInput}
                  onChange={(event) => setDesignatedTakerInput(event.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
                <FriendAddressQuickPick
                  family="evm"
                  value={designatedTakerInput}
                  onSelect={setDesignatedTakerInput}
                />
              </Field>
            ) : null}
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
                >
                  <label className="flex items-center gap-2 text-[var(--muted)]">
                    <input
                      type="checkbox"
                      checked={autoPublishTerms}
                      onChange={(event) => {
                        writeRuntimeEndpoints({
                          ...readStoredEndpointOverrides(),
                          autoPublishTerms: event.target.checked,
                        });
                      }}
                      className="h-4 w-4 accent-[var(--accent)]"
                    />
                    <span>{dict.v11.publishTermsAction}</span>
                  </label>
                </CompanionPublishRow>
              ) : null}
            </StudioGroup>
          ) : null}
        </StudioStep>

        <StudioStep step={steps[1]}>
          <EvmCollateralField
            label={dict.common.token}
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
            showAllowance={coreAddress !== null}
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
            <Field label={dict.core.makerStakeLabel} hint={symbol} error={makerStakeError}>
              <input
                type="text"
                inputMode="decimal"
                value={makerStakeInput}
                onChange={(event) => setMakerStakeInput(event.target.value)}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field label={dict.core.takerStakeLabel} hint={symbol} error={takerStakeError}>
              <input
                type="text"
                inputMode="decimal"
                value={takerStakeInput}
                onChange={(event) => setTakerStakeInput(event.target.value)}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
          </div>

          {impliedOdds ? (
            <dl className={READOUT_CLASS}>
              <DataRow label={dict.core.impliedOdds.makerMultiplierLabel}>
                {impliedOdds.makerMultiplier}
              </DataRow>
              <DataRow label={dict.core.impliedOdds.takerMultiplierLabel}>
                {impliedOdds.takerMultiplier}
              </DataRow>
              <DataRow label={dict.core.impliedOdds.makerProbabilityLabel}>
                {impliedOdds.makerWinProbability}
              </DataRow>
              <DataRow label={dict.core.impliedOdds.takerProbabilityLabel}>
                {impliedOdds.takerWinProbability}
              </DataRow>
            </dl>
          ) : null}

          <StudioGroup title={dict.common.deadline}>
            <DeadlineScheduleBuilder
              now={chainNow}
              closeValue={acceptDeadline}
              expiryValue={expiry}
              resolveValue={resolveDeadline}
              closeLabel={dict.core.acceptDeadlineLabel}
              expiryLabel={dict.core.expiryLabel}
              resolveLabel={dict.core.resolveDeadlineLabel}
              onApply={(next) => {
                deadlinesInitialized.current = true;
                setAcceptDeadline(next.close);
                setExpiry(next.expiry);
                setResolveDeadline(next.resolve);
              }}
            />
            <DeadlineTimeline
              now={chainNow}
              deadlines={[
                {
                  label: dict.core.acceptDeadlineLabel,
                  value: acceptDeadline,
                  onChange: setAcceptDeadline,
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
            numOutcomes={2}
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
            {connected && insufficientBalance && decimals !== null && tokenInfo.balance !== null && makerStake !== null ? (
              <InlineAlert tone="warn">
                {formatTemplate(dict.errors.ERC20InsufficientBalance, {
                  sender: connected,
                  balance: formatTokenAmount(tokenInfo.balance, decimals),
                  needed: formatTokenAmount(makerStake, decimals),
                })}
              </InlineAlert>
            ) : null}
            {insufficientAllowance && decimals !== null && tokenInfo.allowance !== null && makerStake !== null && coreAddress ? (
              <InlineAlert tone="plain">
                {formatTemplate(dict.errors.ERC20InsufficientAllowance, {
                  spender: coreAddress,
                  allowance: formatTokenAmount(tokenInfo.allowance, decimals),
                  needed: formatTokenAmount(makerStake, decimals),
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
              {pending ? dict.common.loading : dict.core.createAction}
            </button>
            {error ? <InlineAlert tone="strong">{error}</InlineAlert> : null}
          </StudioGroup>
        </StudioStep>
      </CreationStudioShell>
    </div>
  );
}
