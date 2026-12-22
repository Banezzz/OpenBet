"use client";

import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { encodeFunctionData, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { useAccount, usePublicClient, useSwitchChain, useWalletClient } from "wagmi";

import { OpenBetPoolABI } from "../abi/OpenBetPool";
import { getSupportedChain } from "../config/chains";
import {
  classifyPriceFeed,
  classifyResolver,
  resolveDeployment,
  verifyMarketContract,
  type ResolverClassification,
} from "../config/deployments";
import { formatTemplate } from "../i18n";
import {
  buildEvmTicketMarketKey,
  buildMarketQuery,
  buildNativeRouterEthDepositCall,
  buildNativeRouterEthUnwrapCall,
  buildNativeRouterPermitDepositCall,
  buildPoolInviteTypedData,
  canUnwrapWethClaim,
  computePoolProjectedPayout,
  decodeChainlinkConfig,
  decodeMultisigConfig,
  decodeOptimisticConfig,
  executeEvmBatchOrSequential,
  fetchTicketsFromRelay,
  formatTokenAmount,
  getCanonicalWeth9Address,
  hashPoolInviteTypedData,
  inspectAndUnwrapSignature,
  marketStorageKey,
  parseTokenAmount,
  PRICE_MODE,
  EvmBatchPendingTimeoutError,
  planEvmFundingCalls,
  publishTicketToRelay,
  simulatePariMutuelSlippage,
  verifyOnChainCompatibleTypedSignature,
  verifyTermsPayload,
  waitForEvmBatchConfirmation,
  type Eip1193RequestFn,
  type MultisigConfig,
  type ParsedMarketQuery,
  type PlannedEvmCall,
} from "../lib";
import {
  cacheVerifiedTermsPayload,
  getCachedTermsPayload,
  publishTermsToCompanion,
  resolveTermsForMarket,
} from "../lib/terms-store";
import { decodeOpenBetError } from "../lib/errors";
import { trackLocalEvmMarket, useRuntimeEndpoints } from "./runtime-settings";
import {
  useChainTimestamp,
  useDeploymentOverride,
  useI18n,
} from "./Providers";
import {
  useChainlinkFeed,
  useContractSupportedEvmTokens,
  usePoolData,
  useTokenInfo,
} from "./hooks";
import {
  buildPoolOutcomeLabels,
  canWriteAgainstMarketContract,
  createClaimRecipientState,
  formatBpsDecimal,
  formatBpsPercent,
  formatChainlinkFeedSymbol,
  formatUtcTimestamp,
  parseAddressField,
  parseDateTimeLocalToTimestamp,
  parseSignatureHex,
  preValidatePoolInvite,
  reduceRecipientState,
  shouldShowManualPayloadInput,
  timestampToDateTimeLocal,
} from "./guards";
import { isContractDeployed, waitForSuccessfulReceipt } from "./tx";
import {
  ChallengeCountdownBanner,
  ShareLinkCard,
  TermsVerificationCard,
  buildEvmLiveMarketKey,
  useCompanionLiveSync,
} from "./shared";
import {
  checkNativeRouterBinding,
  getPermitDeadline,
  sendPlannedCall,
  signEip2612Permit,
  useNativeRouterBinding,
} from "./shared/native-router";
import { ChainlinkProofStudio } from "./ChainlinkProofStudio";
import { OptimisticBondStudio } from "./OptimisticBondStudio";
import { WitnessVoteStudio } from "./WitnessVoteStudio";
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

const POOL_STATUS_KEYS = ["NONE", "OPEN", "RESOLVED"] as const;
const CHAINLINK_MODE_KEYS = ["EXPIRY_GTE", "EXPIRY_LTE", "TOUCH_GTE", "TOUCH_LTE"] as const;

const WETH9_WITHDRAW_ABI = [
  {
    type: "function",
    name: "withdraw",
    stateMutability: "nonpayable",
    inputs: [{ name: "amount", type: "uint256" }],
    outputs: [],
  },
] as const;

interface PoolInviteRelayTicket {
  chainId: number;
  pool: Address;
  poolId: string;
  bettor: Address;
  deadline: string;
  signer: Address;
  signature: Hex;
}

function parsePoolInviteRelayTicket(raw: string): PoolInviteRelayTicket | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const chainId = Number(record.chainId);
    if (!Number.isInteger(chainId) || chainId <= 0) return null;
    const poolRaw = record.pool ?? record.poolAddress ?? record.verifyingContract;
    if (typeof poolRaw !== "string") return null;
    const pool = parseAddressField(poolRaw);
    if (!pool) return null;
    const poolIdRaw = record.poolId ?? record.marketId;
    let poolId: string | null = null;
    if (typeof poolIdRaw === "string" && /^\d+$/.test(poolIdRaw.trim())) {
      poolId = BigInt(poolIdRaw.trim()).toString();
    } else if (
      typeof poolIdRaw === "number" &&
      Number.isSafeInteger(poolIdRaw) &&
      poolIdRaw >= 0
    ) {
      poolId = BigInt(poolIdRaw).toString();
    }
    if (poolId === null) return null;
    if (typeof record.bettor !== "string") return null;
    const bettor = parseAddressField(record.bettor);
    if (!bettor) return null;
    const deadlineRaw = record.deadline;
    let deadline: string | null = null;
    if (typeof deadlineRaw === "string" && /^\d+$/.test(deadlineRaw.trim())) {
      deadline = BigInt(deadlineRaw.trim()).toString();
    } else if (
      typeof deadlineRaw === "number" &&
      Number.isSafeInteger(deadlineRaw) &&
      deadlineRaw >= 0
    ) {
      deadline = BigInt(deadlineRaw).toString();
    }
    if (deadline === null) return null;
    if (typeof record.signer !== "string") return null;
    const signer = parseAddressField(record.signer);
    if (!signer) return null;
    if (typeof record.signature !== "string") return null;
    const signature = parseSignatureHex(record.signature);
    if (!signature) return null;
    return { chainId, pool, poolId, bettor, deadline, signer, signature };
  } catch {
    return null;
  }
}

function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

function classificationLabel(
  classification: ResolverClassification,
  dict: ReturnType<typeof useI18n>["dict"],
): string {
  if (classification === "social-multisig") return dict.resolvers.socialMultisig.title;
  if (classification === "chainlink-price") return dict.resolvers.chainlinkPrice.title;
  if (classification === "optimistic-bond") return dict.resolvers.optimisticBond.title;
  return dict.resolvers.custom.warningBadge;
}

function invitePrecheckMessage(
  code: ReturnType<typeof preValidatePoolInvite>["code"],
  dict: ReturnType<typeof useI18n>["dict"],
): string | null {
  switch (code) {
    case "invalid-bettor":
    case "invalid-deadline":
      return dict.common.invalidInput;
    case "invalid-signature":
      return dict.errors.InvalidInviteSignature;
    case "wrong-bettor":
      return dict.errors.UnauthorizedCaller;
    case "expired":
      return dict.errors.InviteExpired;
    case "missing-wallet":
      return dict.wallet.connect;
    case "loading-time":
      return dict.common.loading;
    default:
      return null;
  }
}

export function PoolDetail({ market }: { market: ParsedMarketQuery }) {
  const { dict } = useI18n();
  const { activeChainId, walletChainId, resolvedDeployment, overrides } = useDeploymentOverride();
  const { companionUrl, ipfsGatewayUrl, evmPaymasterUrl } = useRuntimeEndpoints();
  const { chainNow, refreshChainTimestamp } = useChainTimestamp(market.chainId);
  const { address, isConnected } = useAccount();
  const { switchChainAsync, isPending: switchingChain } = useSwitchChain();
  const publicClient = usePublicClient({ chainId: market.chainId });
  const { data: walletClient } = useWalletClient();

  const marketDeployment = useMemo(
    () =>
      market.chainId === activeChainId
        ? resolvedDeployment
        : resolveDeployment(market.chainId, overrides),
    [market.chainId, activeChainId, resolvedDeployment, overrides],
  );

  const marketChain = getSupportedChain(market.chainId);
  const supportedChain = Boolean(marketChain);
  const marketChainName = marketChain?.name ?? `#${market.chainId}`;
  const effectiveConnectedChainId = walletChainId ?? activeChainId;
  const mismatch = isConnected
    ? walletChainId !== market.chainId
    : market.chainId !== activeChainId;
  const connectedChainUnsupported =
    isConnected &&
    (walletChainId === null || !getSupportedChain(walletChainId));
  const connectedChainName =
    walletChainId !== null
      ? (getSupportedChain(walletChainId)?.name ?? `#${walletChainId}`)
      : isConnected
        ? `#${walletChainId ?? "?"}`
        : (getSupportedChain(activeChainId)?.name ?? `#${activeChainId}`);
  const connected = address ? parseAddressField(address) : null;
  const contractVerification = verifyMarketContract(
    "pool",
    market.contract,
    marketDeployment,
  );
  const unverifiedMarketContract = contractVerification === "unverified-contract";

  const {
    pool,
    outcomePools,
    userStakes,
    userTotalStake,
    claimed,
    isLoading,
    isError,
    refresh: refreshPool,
  } = usePoolData(
    market.chainId,
    supportedChain ? market.contract : null,
    market.id,
    connected,
  );

  const tokenInfo = useTokenInfo(
    pool?.token ?? null,
    connected ?? undefined,
    market.contract,
    market.chainId,
  );
  const supportedTokens = useContractSupportedEvmTokens(
    market.chainId,
    supportedChain ? market.contract : null,
    marketDeployment,
  );

  const [cachedPayload, setCachedPayload] = useState<string | null>(null);
  const [userPayload, setUserPayload] = useState("");
  const [customResolverAck, setCustomResolverAck] = useState(false);
  const [unverifiedContractAck, setUnverifiedContractAck] = useState(false);
  const [unverifiedFeedAck, setUnverifiedFeedAck] = useState(false);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [selectedOutcome, setSelectedOutcome] = useState(1);
  const [betAmountInput, setBetAmountInput] = useState("");
  const [claimRecipientState, dispatchClaimRecipient] = useReducer(
    reduceRecipientState,
    connected,
    createClaimRecipientState,
  );
  const claimRecipient = claimRecipientState.recipient;

  const [inviteBettorInput, setInviteBettorInput] = useState("");
  const [inviteDeadlineLocal, setInviteDeadlineLocal] = useState("");
  const [inviteSignature, setInviteSignature] = useState("");
  const [inviteErc6492, setInviteErc6492] = useState(false);
  const [inviteSigning, setInviteSigning] = useState(false);

  const [bettorInviteBettor, setBettorInviteBettor] = useState(market.inviteBettor ?? "");
  const [bettorInviteDeadline, setBettorInviteDeadline] = useState(
    market.inviteDeadline !== undefined ? market.inviteDeadline.toString() : "",
  );
  const [bettorInviteSig, setBettorInviteSig] = useState(market.inviteSig ?? "");
  const [termsRecoverySource, setTermsRecoverySource] = useState<
    "cache" | "companion" | "ipfs" | null
  >(null);
  const [termsPublishing, setTermsPublishing] = useState(false);
  const [termsPublishMessage, setTermsPublishMessage] = useState<string | null>(null);
  const [termsPublishError, setTermsPublishError] = useState<string | null>(null);
  const [useNativeEth, setUseNativeEth] = useState(false);
  const [relayBusy, setRelayBusy] = useState<string | null>(null);
  const [relayMessage, setRelayMessage] = useState<string | null>(null);
  const [unwrapNativeEth, setUnwrapNativeEth] = useState(false);
  const weth9Address =
    supportedTokens.weth ?? getCanonicalWeth9Address(market.chainId, marketDeployment);
  const nativeRouterAddress = marketDeployment.contracts?.nativeRouter ?? null;
  const nativeRouterVerified = useNativeRouterBinding({
    publicClient,
    routerAddress: nativeRouterAddress,
    weth9Address,
    targetKind: "pool",
    targetAddress: market.contract,
  });
  const { syncStatus } = useCompanionLiveSync({
    companionUrl,
    marketKey: buildEvmLiveMarketKey({
      chainId: market.chainId,
      kind: "pool",
      contract: market.contract,
      id: market.id,
    }),
    termsHash: pool?.termsHash,
    family: "evm",
    chainId: market.chainId,
    onUpdate: () => {
      refreshPool();
      tokenInfo.refresh();
      void refreshChainTimestamp();
    },
  });

  const inviteDeadlineInit = useRef(false);
  const placeBetPendingBatchRef = useRef<{
    batchId: string;
    account: string;
    callData: `0x${string}`;
    submittedInput: string;
  } | null>(null);

  useEffect(() => {
    placeBetPendingBatchRef.current = null;
    setCachedPayload(null);
    setUserPayload("");
    setCustomResolverAck(false);
    setUnverifiedContractAck(false);
    setUnverifiedFeedAck(false);
    setActionError(null);
    setActionSuccess(null);
    setSelectedOutcome(1);
    setBetAmountInput("");
    dispatchClaimRecipient({ type: "account-changed", connected });
    setInviteBettorInput("");
    setInviteSignature("");
    setInviteErc6492(false);
    inviteDeadlineInit.current = false;
    setInviteDeadlineLocal("");
    setBettorInviteBettor(market.inviteBettor ?? "");
    setBettorInviteDeadline(
      market.inviteDeadline !== undefined ? market.inviteDeadline.toString() : "",
    );
    setBettorInviteSig(market.inviteSig ?? "");
    setTermsRecoverySource(null);
    setTermsPublishing(false);
    setTermsPublishMessage(null);
    setTermsPublishError(null);
    setUseNativeEth(false);
    setRelayBusy(null);
    setRelayMessage(null);
    setCachedPayload(null);
    // Reset only when the identity of the market changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    market.chainId,
    market.kind,
    market.contract,
    market.id,
    market.inviteBettor,
    market.inviteDeadline,
    market.inviteSig,
  ]);

  useEffect(() => {
    dispatchClaimRecipient({ type: "account-changed", connected });
  }, [connected]);

  useEffect(() => {
    if (chainNow === null || inviteDeadlineInit.current) return;
    inviteDeadlineInit.current = true;
    const defaultDeadline = timestampToDateTimeLocal(chainNow + 86_400n);
    setInviteDeadlineLocal(defaultDeadline);
  }, [chainNow, market.chainId, market.kind, market.contract, market.id]);

  useEffect(() => {
    if (!pool || pool.creator === zeroAddress) return;
    trackLocalEvmMarket({
      chainId: market.chainId,
      kind: "pool",
      contract: market.contract,
      id: market.id,
    });
  }, [pool, market.chainId, market.contract, market.id]);

  useEffect(() => {
    if (!pool) return;
    if (pool.termsHash === zeroHash) {
      setCachedPayload(null);
      return;
    }
    try {
      const cached = getCachedTermsPayload(pool.termsHash, marketStorageKey(market));
      setCachedPayload(cached);
    } catch {
      // Cache lookups are best-effort; the deep link or remote tiers remain available.
    }
  }, [pool, market.chainId, market.kind, market.contract, market.id]);

  const rawUrlPayload = market.payload ?? null;
  const typedPayload = userPayload.trim() !== "" ? userPayload.trim() : null;
  const effectivePayload = typedPayload ?? rawUrlPayload ?? cachedPayload;
  const termsVerification = useMemo(
    () =>
      pool
        ? verifyTermsPayload(effectivePayload, pool.termsHash)
        : { status: "missing-payload" as const, envelope: null },
    [pool, effectivePayload],
  );

  useEffect(() => {
    if (!pool || pool.termsHash === zeroHash) return;
    if (termsVerification.status !== "verified" || !effectivePayload) return;
    try {
      cacheVerifiedTermsPayload(effectivePayload, pool.termsHash, marketStorageKey(market));
    } catch {
      // Browser cache persistence is best-effort.
    }
  }, [pool, termsVerification.status, effectivePayload, market]);

  useEffect(() => {
    if (!pool || pool.termsHash === zeroHash) return;
    if (typedPayload || rawUrlPayload) return;
    let cancelled = false;
    void resolveTermsForMarket({
      onchainTermsHash: pool.termsHash,
      urlPayload: rawUrlPayload,
      manualPayload: typedPayload,
      legacyMarketKey: marketStorageKey(market),
      cidHint: market.cid ?? null,
      companionUrl,
      ipfsGatewayUrl,
    })
      .then((resolved) => {
        if (cancelled) return;
        if (
          resolved.status === "verified" &&
          resolved.payload &&
          (resolved.source === "cache" ||
            resolved.source === "companion" ||
            resolved.source === "ipfs")
        ) {
          setCachedPayload(resolved.payload);
          setTermsRecoverySource(resolved.source);
        }
      })
      .catch(() => {
        // Remote recovery is best-effort and always verified before display.
      });
    return () => {
      cancelled = true;
    };
  }, [
    pool,
    typedPayload,
    rawUrlPayload,
    market.chainId,
    market.kind,
    market.contract,
    market.id,
    market.cid,
    companionUrl,
    ipfsGatewayUrl,
  ]);
  const showPayloadInput = shouldShowManualPayloadInput({
    rawUrlPayload,
    status: termsVerification.status,
    userPayload,
  });

  const termsStatusDescription =
    termsVerification.status === "verified"
      ? dict.terms.verificationDescriptions.verified
      : termsVerification.status === "mismatch"
        ? dict.terms.verificationDescriptions.mismatch
        : termsVerification.status === "uncommitted"
          ? dict.terms.verificationDescriptions.uncommitted
          : dict.terms.verificationDescriptions.missingPayload;

  const classification: ResolverClassification = pool
    ? classifyResolver(pool.resolver, marketDeployment)
    : "custom-unknown";

  const multisigConfig: MultisigConfig | null = useMemo(() => {
    if (!pool || classification !== "social-multisig") return null;
    try {
      return decodeMultisigConfig(pool.resolverData);
    } catch {
      return null;
    }
  }, [pool, classification]);

  const chainlinkConfig = useMemo(() => {
    if (!pool || classification !== "chainlink-price") return null;
    try {
      return decodeChainlinkConfig(pool.resolverData);
    } catch {
      return null;
    }
  }, [pool, classification]);

  const optimisticConfig = useMemo(() => {
    if (!pool || classification !== "optimistic-bond") return null;
    try {
      return decodeOptimisticConfig(pool.resolverData);
    } catch {
      return null;
    }
  }, [pool, classification]);

  const feed = useChainlinkFeed(chainlinkConfig?.priceFeed ?? null, market.chainId);
  const feedClassification = useMemo(
    () =>
      chainlinkConfig
        ? classifyPriceFeed(market.chainId, chainlinkConfig.priceFeed, marketDeployment)
        : null,
    [chainlinkConfig, market.chainId, marketDeployment],
  );
  const feedMatchesConfig = Boolean(
    chainlinkConfig &&
      feed.feedAddress?.toLowerCase() === chainlinkConfig.priceFeed.toLowerCase(),
  );
  const feedReady = Boolean(
    chainlinkConfig &&
      feedMatchesConfig &&
      !feed.isLoading &&
      !feed.isError &&
      feed.decimals !== null,
  );
  const feedDecimals = feedReady ? feed.decimals : null;
  const feedUnverified = Boolean(
    chainlinkConfig && feedClassification && !feedClassification.verified,
  );
  const feedSymbol = chainlinkConfig
    ? formatChainlinkFeedSymbol({
        classification:
          feedClassification ?? { verified: false, pair: null, source: "unverified" },
        feedAddress: chainlinkConfig.priceFeed,
        feedSymbol: feedReady ? feed.symbol : "",
        feedDescription: feedReady ? feed.description : "",
      })
    : "";
  const unverifiedFeedConfirmed = !feedUnverified || unverifiedFeedAck;
  const unverifiedContractConfirmed = canWriteAgainstMarketContract(
    contractVerification,
    unverifiedContractAck,
  );
  const chainlinkMetadataReady =
    classification !== "chainlink-price" || (chainlinkConfig !== null && feedReady);

  const termsOutcomes =
    classification !== "chainlink-price" &&
    termsVerification.status !== "mismatch" &&
    termsVerification.envelope?.outcomes &&
    termsVerification.envelope.outcomes.length === (pool?.numOutcomes ?? -1)
      ? termsVerification.envelope.outcomes
      : null;

  const outcomeLabels = useMemo(() => {
    if (!pool) return [];
    return buildPoolOutcomeLabels({
      numOutcomes: pool.numOutcomes,
      resolverClass: classification,
      chainlinkConfig,
      feedDecimals,
      feedSymbol,
      termsOutcomes,
      dict,
    });
  }, [
    pool,
    classification,
    chainlinkConfig,
    feedDecimals,
    feedSymbol,
    termsOutcomes,
    dict,
  ]);

  const outcomeLabelAt = (outcome: number): string => {
    if (outcome === 0) return dict.core.outcomeLabels.VOID;
    return outcomeLabels[outcome - 1] ?? formatTemplate(dict.pool.outcomeLabel, { index: outcome });
  };

  const writeBlocked =
    mismatch ||
    !supportedChain ||
    chainNow === null ||
    !unverifiedContractConfirmed;

  const refreshAfterTx = async () => {
    refreshPool();
    tokenInfo.refresh();
    await refreshChainTimestamp();
  };

  const handleSwitchNetwork = async () => {
    if (!marketChain) return;
    setActionError(null);
    try {
      await switchChainAsync({ chainId: marketChain.id });
    } catch (error) {
      setActionError(decodeOpenBetError(error, "pool", dict));
    }
  };

  const handlePublishTerms = async () => {
    if (!companionUrl || !pool || !effectivePayload) return;
    setTermsPublishing(true);
    setTermsPublishMessage(null);
    setTermsPublishError(null);
    try {
      const ok = await publishTermsToCompanion({
        companionUrl,
        payload: effectivePayload,
        termsHash: pool.termsHash,
      });
      if (!ok) throw new Error("publish-rejected");
      setTermsPublishMessage(dict.terms.verificationStates.verified);
    } catch (error) {
      setTermsPublishError(decodeOpenBetError(error, "pool", dict));
    } finally {
      setTermsPublishing(false);
    }
  };

  const tokenMatchesPool = Boolean(
    pool && tokenInfo.token?.toLowerCase() === pool.token.toLowerCase(),
  );
  const tokenReady = tokenMatchesPool && !tokenInfo.isLoading;
  const tokenDecimals = tokenReady ? tokenInfo.decimals : null;
  const poolTokenIsWeth9 = Boolean(
    pool && weth9Address && pool.token.toLowerCase() === weth9Address.toLowerCase(),
  );
  const useNativeWrap = useNativeEth && poolTokenIsWeth9;
  const parsedBetAmount =
    pool && tokenDecimals !== null && betAmountInput.trim() !== ""
      ? parseTokenAmount(betAmountInput, tokenDecimals)
      : null;

  const currentOutcomeIndex = selectedOutcome - 1;
  const existingOutcomePool = outcomePools[currentOutcomeIndex] ?? 0n;
  const existingUserStake = userStakes[currentOutcomeIndex] ?? 0n;

  const projected =
    pool && parsedBetAmount !== null && parsedBetAmount > 0n
      ? computePoolProjectedPayout(
          parsedBetAmount,
          existingUserStake,
          existingOutcomePool,
          pool.totalPool,
        )
      : null;

  const slippage =
    pool && parsedBetAmount !== null && parsedBetAmount > 0n
      ? simulatePariMutuelSlippage({
          additionalStake: parsedBetAmount,
          existingUserOutcomeStake: existingUserStake,
          existingUserTotalStake: userTotalStake,
          existingOutcomePool,
          existingTotalPool: pool.totalPool,
        })
      : null;

  const gateRequired = pool ? pool.gateSigner.toLowerCase() !== zeroAddress.toLowerCase() : false;
  const isGateSigner = pool ? sameAddress(connected, pool.gateSigner) : false;

  const parsedInviteBettor = parseAddressField(inviteBettorInput);
  const inviteDeadlineTs = parseDateTimeLocalToTimestamp(inviteDeadlineLocal);
  const parsedInviteSignature = parseSignatureHex(inviteSignature);

  const invitePrecheck = useMemo(
    () =>
      pool
        ? preValidatePoolInvite({
            gateSigner: pool.gateSigner,
            connectedAddress: connected,
            inviteBettor: isGateSigner ? inviteBettorInput : bettorInviteBettor,
            inviteDeadline: isGateSigner ? inviteDeadlineTs : bettorInviteDeadline,
            inviteSig: isGateSigner ? inviteSignature : bettorInviteSig,
            chainNow,
          })
        : null,
    [
      pool,
      connected,
      isGateSigner,
      inviteBettorInput,
      inviteDeadlineTs,
      inviteSignature,
      bettorInviteBettor,
      bettorInviteDeadline,
      bettorInviteSig,
      chainNow,
    ],
  );

  const invitePrecheckText = invitePrecheck ? invitePrecheckMessage(invitePrecheck.code, dict) : null;
  const customResolverConfirmed =
    classification !== "custom-unknown" || customResolverAck;

  const maxStakeRemaining =
    pool && pool.maxStakePerUser !== 0n
      ? userTotalStake >= pool.maxStakePerUser
        ? 0n
        : pool.maxStakePerUser - userTotalStake
      : null;

  const maxStakeExceeded =
    pool !== null &&
    maxStakeRemaining !== null &&
    parsedBetAmount !== null &&
    (parsedBetAmount > maxStakeRemaining || parsedBetAmount > pool.maxStakePerUser);

  const canPlaceBet = Boolean(
    pool &&
      pool.status === 1 &&
      !writeBlocked &&
      connected &&
      publicClient &&
      walletClient &&
      tokenDecimals !== null &&
      tokenReady &&
      !tokenInfo.isLoading &&
      !tokenInfo.isError &&
      parsedBetAmount !== null &&
      parsedBetAmount > 0n &&
      !maxStakeExceeded &&
      customResolverConfirmed &&
      unverifiedFeedConfirmed &&
      chainlinkMetadataReady &&
      (!gateRequired || invitePrecheck?.ok === true) &&
      (chainNow !== null && chainNow < pool.bettingCloseTime) &&
      (useNativeWrap ||
        tokenInfo.balance === null ||
        tokenInfo.balance >= parsedBetAmount) &&
      selectedOutcome >= 1 &&
      selectedOutcome <= pool.numOutcomes &&
      pendingAction === null,
  );

  let inviteLink: string | null = null;
  if (parsedInviteBettor && inviteDeadlineTs !== null && parsedInviteSignature) {
    try {
      inviteLink = buildShareUrl(
        buildMarketQuery({
          chainId: market.chainId,
          kind: "pool",
          contract: market.contract,
          id: market.id,
          ...(effectivePayload ? { payload: effectivePayload } : {}),
          inviteBettor: parsedInviteBettor,
          inviteDeadline: inviteDeadlineTs,
          inviteSig: parsedInviteSignature,
        }),
      );
    } catch {
      inviteLink = null;
    }
  }

  const handleSignInvite = async () => {
    setActionError(null);
    setInviteErc6492(false);
    if (!connected || !walletClient || !publicClient) {
      setActionError(dict.wallet.connect);
      return;
    }
    if (!isGateSigner) {
      setActionError(dict.errors.UnauthorizedCaller);
      return;
    }
    if (!parsedInviteBettor || inviteDeadlineTs === null) {
      setActionError(dict.common.invalidInput);
      return;
    }
    if (chainNow !== null && inviteDeadlineTs <= chainNow) {
      setActionError(dict.errors.InviteExpired);
      return;
    }
    setInviteSigning(true);
    try {
      const typed = buildPoolInviteTypedData({
        chainId: market.chainId,
        poolAddress: market.contract,
        poolId: market.id,
        bettor: parsedInviteBettor,
        deadline: inviteDeadlineTs,
      });
      const signature = await walletClient.signTypedData({
        account: connected,
        domain: typed.domain,
        types: typed.types,
        primaryType: typed.primaryType,
        message: typed.message,
      });
      const deployed = await isContractDeployed(publicClient, connected);
      const inspected = inspectAndUnwrapSignature(signature, deployed);
      if (inspected.status === "undeployed-erc6492") {
        setInviteErc6492(true);
        return;
      }
      setInviteSignature(inspected.unwrappedSignature);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "pool", dict));
    } finally {
      setInviteSigning(false);
    }
  };

  const handlePublishInviteRelay = async () => {
    setActionError(null);
    setRelayMessage(null);
    if (!companionUrl || !connected) return;
    if (!isGateSigner) {
      setActionError(dict.errors.UnauthorizedCaller);
      return;
    }
    if (
      !parsedInviteBettor ||
      inviteDeadlineTs === null ||
      !parsedInviteSignature
    ) {
      setActionError(dict.common.invalidInput);
      return;
    }
    setRelayBusy("publish");
    try {
      const rawTicket = JSON.stringify({
        chainId: market.chainId,
        pool: market.contract,
        poolId: market.id.toString(),
        bettor: parsedInviteBettor,
        deadline: inviteDeadlineTs.toString(),
        signer: connected,
        signature: parsedInviteSignature,
      });
      const ok = await publishTicketToRelay({
        companionUrl,
        ticketKind: "evm-pool-invite",
        marketKey: buildEvmTicketMarketKey(market.chainId, market.contract, market.id),
        rawTicket,
      });
      if (!ok) throw new Error("relay-rejected");
      setRelayMessage(formatTemplate(dict.v11.relaySyncedCount, { count: 1 }));
    } catch (error) {
      setActionError(decodeOpenBetError(error, "pool", dict));
    } finally {
      setRelayBusy(null);
    }
  };

  const handleFetchInviteRelay = async () => {
    setActionError(null);
    setRelayMessage(null);
    if (!companionUrl || !publicClient || !pool || !connected) return;
    setRelayBusy("fetch");
    try {
      const verifiedByRaw = new Map<
        string,
        { ticket: PoolInviteRelayTicket; signature: Hex }
      >();
      const raws = await fetchTicketsFromRelay({
        companionUrl,
        ticketKind: "evm-pool-invite",
        marketKey: buildEvmTicketMarketKey(market.chainId, market.contract, market.id),
        verifyTicket: async (rawTicket) => {
          try {
            const ticket = parsePoolInviteRelayTicket(rawTicket);
            if (!ticket) return false;
            if (ticket.chainId !== market.chainId) return false;
            if (ticket.pool.toLowerCase() !== market.contract.toLowerCase()) return false;
            if (ticket.poolId !== market.id.toString()) return false;
            if (ticket.bettor.toLowerCase() !== connected.toLowerCase()) return false;
            if (!sameAddress(ticket.signer, pool.gateSigner)) return false;
            const verification = await verifyOnChainCompatibleTypedSignature({
              publicClient,
              signer: pool.gateSigner,
              digest: hashPoolInviteTypedData({
                chainId: ticket.chainId,
                poolAddress: ticket.pool,
                poolId: BigInt(ticket.poolId),
                bettor: ticket.bettor,
                deadline: BigInt(ticket.deadline),
              }),
              signature: ticket.signature,
            });
            if (!verification.valid) return false;
            verifiedByRaw.set(rawTicket, {
              ticket,
              signature: verification.unwrappedSignature,
            });
            return true;
          } catch {
            return false;
          }
        },
      });
      const entries = raws
        .map((rawTicket) => verifiedByRaw.get(rawTicket))
        .filter((entry): entry is { ticket: PoolInviteRelayTicket; signature: Hex } =>
          Boolean(entry),
        );
      if (entries.length === 0) {
        setRelayMessage(formatTemplate(dict.v11.relaySyncedCount, { count: 0 }));
        return;
      }
      const usable = entries.filter(
        (entry) => chainNow === null || BigInt(entry.ticket.deadline) >= chainNow,
      );
      const poolForSelection = usable.length > 0 ? usable : entries;
      const chosen = poolForSelection[poolForSelection.length - 1];
      setBettorInviteBettor(chosen.ticket.bettor);
      setBettorInviteDeadline(chosen.ticket.deadline);
      setBettorInviteSig(chosen.signature);
      setRelayMessage(
        formatTemplate(dict.v11.relaySyncedCount, { count: entries.length }),
      );
    } catch (error) {
      setActionError(decodeOpenBetError(error, "pool", dict));
    } finally {
      setRelayBusy(null);
    }
  };

  const handlePlaceBet = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      !canPlaceBet ||
      !pool ||
      !connected ||
      !publicClient ||
      !walletClient ||
      parsedBetAmount === null
    ) {
      return;
    }
    if (gateRequired && !invitePrecheck?.ok) {
      return;
    }
    const gateDeadline = gateRequired ? (invitePrecheck?.deadline ?? 0n) : 0n;
    const gateSig: Hex = gateRequired ? (invitePrecheck?.signature ?? "0x") : "0x";
    setPendingAction("place-bet");
    const placeBetData = encodeFunctionData({
      abi: OpenBetPoolABI,
      functionName: "placeBet",
      args: [market.id, selectedOutcome, parsedBetAmount, gateDeadline, gateSig],
    });
    const submittedInputSnapshot = betAmountInput;
    const existingPending = placeBetPendingBatchRef.current;
    let activeBatchId =
      existingPending &&
      existingPending.account === connected.toLowerCase() &&
      existingPending.callData === placeBetData
        ? existingPending.batchId
        : null;
    try {
      const request = walletClient
        ? (walletClient as unknown as { request?: Eip1193RequestFn }).request
        : undefined;
      if (activeBatchId) {
        await waitForEvmBatchConfirmation({
          request,
          batchId: activeBatchId,
          publicClient,
          requireReceipts: true,
        });
      } else {
        const routerBound = nativeRouterAddress
          ? await checkNativeRouterBinding({
              publicClient,
              routerAddress: nativeRouterAddress,
              weth9Address,
              targetKind: "pool",
              targetAddress: market.contract,
            })
          : false;
        let routed = false;
        if (useNativeWrap && nativeRouterAddress && routerBound) {
          const call = buildNativeRouterEthDepositCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "placeBetWithEth",
            poolId: market.id,
            outcomeId: selectedOutcome,
            gateDeadline,
            gateSig,
            amount: parsedBetAmount,
          });
          await sendPlannedCall({
            walletClient,
            publicClient,
            account: connected,
            call,
          });
          routed = true;
        } else if (
          !useNativeWrap &&
          nativeRouterAddress &&
          routerBound &&
          (tokenInfo.allowance ?? 0n) < parsedBetAmount
        ) {
          const permit = await signEip2612Permit({
            publicClient,
            walletClient,
            chainId: market.chainId,
            tokenAddress: pool.token,
            owner: connected,
            spender: nativeRouterAddress,
            value: parsedBetAmount,
            deadline: getPermitDeadline(chainNow),
          });
          if (permit) {
            const call = buildNativeRouterPermitDepositCall({
              routerAddress: nativeRouterAddress,
              entrypoint: "placeBetWithPermit",
              poolId: market.id,
              outcomeId: selectedOutcome,
              amount: parsedBetAmount,
              gateDeadline,
              gateSig,
              permit,
            });
            await sendPlannedCall({
              walletClient,
              publicClient,
              account: connected,
              call,
            });
            routed = true;
          }
        }
        if (!routed) {
          const fundingPlan = planEvmFundingCalls({
            requiredStake: parsedBetAmount,
            currentAllowance: tokenInfo.allowance ?? 0n,
            spender: market.contract,
            useNativeEth: useNativeWrap,
            currentWethBalance: tokenInfo.balance ?? 0n,
            tokenAddress: pool.token,
            weth9Address: weth9Address ?? undefined,
            chainId: market.chainId,
            resolvedDeployment: marketDeployment,
          });
          const fundingCalls: PlannedEvmCall[] = fundingPlan.map((call) => ({
            to: call.to,
            data: call.data,
            ...(call.value !== undefined ? { value: call.value } : {}),
          }));
          const result = await executeEvmBatchOrSequential({
            chainId: market.chainId,
            calls: [...fundingCalls, { to: market.contract, data: placeBetData }],
            request,
            address: connected,
            paymasterUrl: evmPaymasterUrl,
            sendSequentialCall: async (call) => {
              if (
                call.to.toLowerCase() === market.contract.toLowerCase() &&
                call.data === placeBetData
              ) {
                const hash = await walletClient.writeContract({
                  account: connected,
                  address: market.contract,
                  abi: OpenBetPoolABI,
                  functionName: "placeBet",
                  args: [market.id, selectedOutcome, parsedBetAmount, gateDeadline, gateSig],
                });
                await waitForSuccessfulReceipt(publicClient, hash);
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
          if (result.mode === "eip5792") {
            activeBatchId = result.batchId;
            await waitForEvmBatchConfirmation({
              request,
              batchId: result.batchId,
              publicClient,
              requireReceipts: true,
            });
          }
        }
      }
      placeBetPendingBatchRef.current = null;
      await refreshAfterTx();
      setBetAmountInput((prev) => (prev === submittedInputSnapshot ? "" : prev));
      setActionSuccess(dict.pool.betPlacedSuccess);
    } catch (error) {
      if (error instanceof EvmBatchPendingTimeoutError && activeBatchId) {
        placeBetPendingBatchRef.current = {
          batchId: activeBatchId,
          account: connected.toLowerCase(),
          callData: placeBetData,
          submittedInput: submittedInputSnapshot,
        };
      } else {
        placeBetPendingBatchRef.current = null;
      }
      setActionError(decodeOpenBetError(error, "pool", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleVoidUnmatched = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || writeBlocked) return;
    setPendingAction("void-unmatched");
    try {
      const hash = await walletClient.writeContract({
        account: connected,
        address: market.contract,
        abi: OpenBetPoolABI,
        functionName: "voidUnmatchedPool",
        args: [market.id],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshAfterTx();
      setActionSuccess(dict.pool.voidUnmatched.success);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "pool", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleTimeoutVoid = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || writeBlocked) return;
    setPendingAction("timeout-void");
    try {
      const hash = await walletClient.writeContract({
        account: connected,
        address: market.contract,
        abi: OpenBetPoolABI,
        functionName: "triggerTimeoutVoid",
        args: [market.id],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshAfterTx();
      setActionSuccess(dict.pool.timeoutVoid.success);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "pool", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const claimRecipientAddress = parseAddressField(claimRecipient);
  const claimRecipientError =
    claimRecipient.trim() !== "" && !claimRecipientAddress ? dict.common.invalidInput : null;

  let claimPayout = 0n;
  if (pool && connected) {
    if (pool.finalOutcome === 0) {
      claimPayout = userTotalStake;
    } else {
      const winStake = userStakes[pool.finalOutcome - 1] ?? 0n;
      const winningOutcomePool = outcomePools[pool.finalOutcome - 1] ?? 0n;
      if (winStake > 0n && winningOutcomePool > 0n) {
        claimPayout = (winStake * pool.totalPool) / winningOutcomePool;
      }
    }
  }

  const handleClaim = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || !claimRecipientAddress) return;
    if (writeBlocked) return;
    setPendingAction("claim");
    try {
      let routed = false;
      if (unwrapNativeEth && poolTokenIsWeth9 && nativeRouterAddress) {
        const routerBound = await checkNativeRouterBinding({
          publicClient,
          routerAddress: nativeRouterAddress,
          weth9Address,
          targetKind: "pool",
          targetAddress: market.contract,
        });
        if (routerBound) {
          const call = buildNativeRouterEthUnwrapCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "claimPoolWithEth",
            poolId: market.id,
            recipient: claimRecipientAddress,
          });
          await sendPlannedCall({
            walletClient,
            publicClient,
            account: connected,
            call,
          });
          routed = true;
        }
      }
      if (!routed) {
        const hash = await walletClient.writeContract({
          account: connected,
          address: market.contract,
          abi: OpenBetPoolABI,
          functionName: "claim",
          args: [market.id, claimRecipientAddress],
        });
        await waitForSuccessfulReceipt(publicClient, hash);
      }
      await refreshAfterTx();
      setActionSuccess(dict.pool.claim.success);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "pool", dict));
    } finally {
      setPendingAction(null);
    }
  };

  if (!supportedChain) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight">{dict.pool.detailTitle}</h1>
        <InlineAlert tone="strong">{dict.wallet.unsupportedChain}</InlineAlert>
      </div>
    );
  }

  if (isLoading && !pool) {
    return (
      <div className="flex items-center gap-2 text-sm text-[var(--muted)]">
        <Spinner />
        {dict.common.loading}
      </div>
    );
  }

  if (isError || !pool || pool.creator === zeroAddress) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight">{dict.pool.detailTitle}</h1>
        <InlineAlert tone="plain">{dict.common.notFound}</InlineAlert>
        {mismatch ? (
          <InlineAlert tone="strong" title={dict.wallet.switchNetwork}>
            <div className="space-y-2">
              <p>
                {connectedChainUnsupported
                  ? dict.wallet.unsupportedChain
                  : formatTemplate(dict.wallet.networkMismatchDescription, {
                      chain: marketChainName,
                    })}
              </p>
              <p className="font-mono-tabular text-xs">
                {`${dict.wallet.networkMismatchExpected}: ${marketChainName} (${market.chainId})`}
              </p>
              <p className="font-mono-tabular text-xs">
                {`${dict.wallet.networkMismatchConnected}: ${connectedChainName} (${effectiveConnectedChainId})`}
              </p>
              <button
                type="button"
                disabled={switchingChain}
                onClick={() => void handleSwitchNetwork()}
                className="border border-[var(--accent-fg)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--accent-fg)] hover:text-[var(--accent)]"
              >
                {dict.wallet.networkMismatchAction}
              </button>
            </div>
          </InlineAlert>
        ) : null}
      </div>
    );
  }

  const statusKey = POOL_STATUS_KEYS[pool.status] ?? "NONE";
  const statusLabel = dict.pool.status[statusKey] ?? dict.common.unknown;
  const finalOutcomeLabel =
    pool.finalOutcome === 0 ? dict.core.outcomeLabels.VOID : outcomeLabelAt(pool.finalOutcome);

  const decimals = tokenDecimals;
  const tokenSymbol = tokenReady ? (tokenInfo.symbol ?? "") : "";
  const formatAmount = (amount: bigint): string =>
    decimals !== null
      ? `${formatTokenAmount(amount, decimals)} ${tokenSymbol}`.trim()
      : amount.toString();
  const formatSignedProfit = (amount: bigint): string => {
    if (amount > 0n) return `+${formatAmount(amount)}`;
    if (amount < 0n) return `-${formatAmount(-amount)}`;
    return formatAmount(0n);
  };

  const isOpen = pool.status === 1;
  const isResolved = pool.status === 2;

  const bettingClosed = chainNow !== null && chainNow >= pool.bettingCloseTime;
  const canVoidUnmatched = isOpen && bettingClosed && pool.activeOutcomesCount < 2;
  const canResolveNow =
    isOpen &&
    !mismatch &&
    chainNow !== null &&
    chainNow >= pool.bettingCloseTime &&
    chainNow <= pool.resolveDeadline;
  const canTimeoutVoid = isOpen && chainNow !== null && chainNow > pool.resolveDeadline;

  const placeBetDisabled =
    !canPlaceBet ||
    (!useNativeWrap &&
      (tokenInfo.balance === null ||
        (parsedBetAmount !== null && tokenInfo.balance < parsedBetAmount))) ||
    (gateRequired && invitePrecheck?.ok !== true);

  const claimDisabled =
    !connected ||
    !walletClient ||
    !publicClient ||
    writeBlocked ||
    pendingAction !== null ||
    claimed ||
    claimPayout <= 0n ||
    !claimRecipientAddress;

  const canUnwrapClaim = canUnwrapWethClaim({
    chainId: market.chainId,
    tokenAddress: pool.token,
    connectedAddress: connected,
    recipientAddress: claimRecipientAddress,
    weth9Address,
    resolvedDeployment: marketDeployment,
  });
  const unwrapClaimAmount =
    tokenInfo.balance !== null && tokenInfo.balance > 0n
      ? tokenInfo.balance
      : claimed && claimPayout > 0n
        ? claimPayout
        : 0n;
  const showUnwrapClaim =
    canUnwrapClaim &&
    unwrapClaimAmount > 0n &&
    (claimed || (tokenInfo.balance !== null && tokenInfo.balance > 0n));

  const handleUnwrapWethClaim = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || !weth9Address) return;
    if (!showUnwrapClaim || writeBlocked || pendingAction !== null) return;
    setPendingAction("unwrap");
    try {
      const hash = await walletClient.writeContract({
        account: connected,
        address: weth9Address,
        abi: WETH9_WITHDRAW_ABI,
        functionName: "withdraw",
        args: [unwrapClaimAmount],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshAfterTx();
    } catch (error) {
      setActionError(decodeOpenBetError(error, "pool", dict));
    } finally {
      setPendingAction(null);
    }
  };

  let canonicalQuery = "";
  try {
    canonicalQuery = buildMarketQuery({
      chainId: market.chainId,
      kind: market.kind,
      contract: market.contract,
      id: market.id,
      ...(effectivePayload ? { payload: effectivePayload } : {}),
      ...(market.cid ? { cid: market.cid } : {}),
      ...(market.inviteBettor ? { inviteBettor: market.inviteBettor } : {}),
      ...(market.inviteDeadline !== undefined
        ? { inviteDeadline: market.inviteDeadline }
        : {}),
      ...(market.inviteSig ? { inviteSig: market.inviteSig } : {}),
    });
  } catch {
    try {
      canonicalQuery = buildMarketQuery({
        chainId: market.chainId,
        kind: market.kind,
        contract: market.contract,
        id: market.id,
      });
    } catch {
      canonicalQuery = "";
    }
  }

  const touchWindowActive = Boolean(
    chainlinkConfig &&
      (chainlinkConfig.mode === PRICE_MODE.TOUCH_GTE ||
        chainlinkConfig.mode === PRICE_MODE.TOUCH_LTE) &&
      chainNow !== null &&
      chainNow >= pool.expiry &&
      chainNow < pool.expiry + chainlinkConfig.touchChallengeWindow,
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{dict.pool.detailTitle}</h1>
          <p className="mt-1 font-mono-tabular text-xs text-[var(--muted)]">
            {`${dict.pool.poolIdLabel} #${market.id.toString()}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill>{statusLabel}</StatusPill>
          <StatusPill>
            {unverifiedMarketContract
              ? dict.wallet.unverifiedContractBadge
              : classificationLabel(classification, dict)}
          </StatusPill>
        </div>
      </div>

      {mismatch ? (
        <InlineAlert tone="strong" title={dict.wallet.switchNetwork}>
          <div className="space-y-2">
            <p>
              {connectedChainUnsupported
                ? dict.wallet.unsupportedChain
                : formatTemplate(dict.wallet.networkMismatchDescription, {
                    chain: marketChainName,
                  })}
            </p>
            <p className="font-mono-tabular text-xs">
              {`${dict.wallet.networkMismatchExpected}: ${marketChainName} (${market.chainId})`}
            </p>
            <p className="font-mono-tabular text-xs">
              {`${dict.wallet.networkMismatchConnected}: ${connectedChainName} (${effectiveConnectedChainId})`}
            </p>
            <button
              type="button"
              disabled={switchingChain || !marketChain}
              onClick={() => void handleSwitchNetwork()}
              className="border border-[var(--accent-fg)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--accent-fg)] hover:text-[var(--accent)] disabled:opacity-50"
            >
              {switchingChain ? dict.wallet.connecting : dict.wallet.networkMismatchAction}
            </button>
          </div>
        </InlineAlert>
      ) : null}

      {actionError ? <InlineAlert tone="strong">{actionError}</InlineAlert> : null}
      {actionSuccess ? <InlineAlert tone="plain">{actionSuccess}</InlineAlert> : null}

      {unverifiedMarketContract ? (
        <Card
          className="border-2 border-[var(--border-strong)]"
          title={
            <span className="inline-flex items-center gap-2">
              <AlertTriangle aria-hidden className="h-4 w-4" />
              {dict.wallet.unverifiedContractTitle}
            </span>
          }
        >
          <div className="space-y-3 text-sm">
            <p>{dict.wallet.unverifiedContractDescription}</p>
            <dl>
              <DataRow label={dict.common.contractAddress}>
                <span className="break-all font-mono-tabular">{market.contract}</span>
              </DataRow>
              <DataRow label={dict.wallet.unverifiedContractCanonicalLabel}>
                {marketDeployment.contracts?.pool ?? dict.wallet.unverifiedContractNoCanonical}
              </DataRow>
            </dl>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={unverifiedContractAck}
                onChange={(event) => setUnverifiedContractAck(event.target.checked)}
                className="mt-0.5 accent-[var(--accent)]"
              />
              <span>{dict.wallet.unverifiedContractCheckbox}</span>
            </label>
          </div>
        </Card>
      ) : null}

      {classification === "custom-unknown" ? (
        <Card
          className="border-2 border-[var(--border-strong)]"
          title={
            <span className="inline-flex items-center gap-2">
              <AlertTriangle aria-hidden className="h-4 w-4" />
              {dict.resolvers.custom.unverifiedTitle}
            </span>
          }
        >
          <div className="space-y-2 text-sm">
            <p>
              {formatTemplate(dict.resolvers.custom.unverifiedDescription, {
                address: pool.resolver,
              })}
            </p>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={customResolverAck}
                onChange={(event) => setCustomResolverAck(event.target.checked)}
                className="mt-0.5 accent-[var(--accent)]"
              />
              <span>{dict.resolvers.custom.confirmCheckbox}</span>
            </label>
          </div>
        </Card>
      ) : null}

      {touchWindowActive && chainlinkConfig && chainNow !== null ? (
        <ChallengeCountdownBanner
          variant="touch"
          now={chainNow}
          expiry={pool.expiry}
          touchChallengeWindow={chainlinkConfig.touchChallengeWindow}
          actionHref="#resolve"
        />
      ) : null}

      <ShareLinkCard
        query={canonicalQuery}
        companionUrl={companionUrl}
        syncStatus={syncStatus}
      />

      <TermsVerificationCard
        termsHash={pool.termsHash}
        status={termsVerification.status}
        envelope={termsVerification.envelope}
        description={termsStatusDescription}
        recoverySource={termsRecoverySource}
        cid={market.cid ?? null}
        hideOutcomes={classification === "chainlink-price"}
        showManualInput={showPayloadInput}
        manualPayload={userPayload}
        onManualPayloadChange={setUserPayload}
        onClearManualPayload={() => setUserPayload("")}
        companionUrl={companionUrl}
        canPublish={termsVerification.status === "verified" && Boolean(effectivePayload)}
        publishing={termsPublishing}
        publishMessage={termsPublishMessage}
        publishError={termsPublishError}
        onPublish={handlePublishTerms}
      />

      <Card title={dict.pool.detailTitle}>
        <dl>
          <DataRow label={dict.pool.poolIdLabel}>{market.id.toString()}</DataRow>
          <DataRow label={dict.common.contractAddress}>
            <span className="break-all">{market.contract}</span>
          </DataRow>
          <DataRow label={dict.pool.creatorLabel}>{pool.creator}</DataRow>
          <DataRow label={dict.common.token}>
            {tokenSymbol && decimals !== null
              ? `${tokenSymbol} · ${pool.token}`
              : pool.token}
          </DataRow>
          <DataRow label={dict.common.resolver}>
            <div className="space-y-1">
              <span className="break-all">{pool.resolver}</span>
              <span className="block text-xs text-[var(--muted)]">
                {unverifiedMarketContract
                  ? dict.wallet.unverifiedContractBadge
                  : classificationLabel(classification, dict)}
              </span>
            </div>
          </DataRow>
          <DataRow label={dict.pool.gateSignerLabel}>
            {pool.gateSigner.toLowerCase() === zeroAddress.toLowerCase()
              ? dict.common.none
              : pool.gateSigner}
          </DataRow>
          <DataRow label={dict.pool.bettingCloseTimeLabel}>
            {`${formatUtcTimestamp(pool.bettingCloseTime)} · ${pool.bettingCloseTime.toString()}`}
          </DataRow>
          <DataRow label={dict.core.expiryLabel}>
            {`${formatUtcTimestamp(pool.expiry)} · ${pool.expiry.toString()}`}
          </DataRow>
          <DataRow label={dict.core.resolveDeadlineLabel}>
            {`${formatUtcTimestamp(pool.resolveDeadline)} · ${pool.resolveDeadline.toString()}`}
          </DataRow>
          <DataRow label={dict.pool.numOutcomesLabel}>{pool.numOutcomes.toString()}</DataRow>
          <DataRow label={dict.pool.activeOutcomesLabel}>
            {pool.activeOutcomesCount.toString()}
          </DataRow>
          <DataRow label={dict.pool.maxStakePerUserLabel}>
            {pool.maxStakePerUser === 0n ? "0" : formatAmount(pool.maxStakePerUser)}
          </DataRow>
          {isResolved ? (
            <DataRow label={dict.common.winner}>{finalOutcomeLabel}</DataRow>
          ) : null}
          {multisigConfig ? (
            <DataRow label={dict.resolvers.socialMultisig.thresholdLabel}>
              {`${multisigConfig.threshold} / ${multisigConfig.witnesses.length}`}
            </DataRow>
          ) : null}
          {optimisticConfig ? (
            <DataRow label={dict.resolvers.optimisticBond.arbiterThreshold}>
              {`${optimisticConfig.arbiterThreshold} / ${optimisticConfig.arbiters.length}`}
            </DataRow>
          ) : null}
        </dl>
      </Card>

      {chainlinkConfig ? (
        <Card
          title={dict.resolvers.chainlinkPrice.title}
          badge={
            feedClassification ? (
              <StatusPill>
                {feedClassification.verified
                  ? dict.resolvers.chainlinkPrice.verifiedFeedBadge
                  : dict.resolvers.chainlinkPrice.unverifiedFeedBadge}
              </StatusPill>
            ) : null
          }
          description={
            dict.resolvers.chainlinkPrice.modeDescriptions[
              CHAINLINK_MODE_KEYS[chainlinkConfig.mode]
            ]
          }
        >
          <dl>
            <DataRow label={dict.resolvers.chainlinkPrice.modeLabel}>
              {dict.resolvers.chainlinkPrice.modes[CHAINLINK_MODE_KEYS[chainlinkConfig.mode]]}
            </DataRow>
            <DataRow label={dict.resolvers.chainlinkPrice.feedAddressLabel}>
              <span className="break-all font-mono-tabular">{chainlinkConfig.priceFeed}</span>
            </DataRow>
            {feedDecimals !== null ? (
              <DataRow label={dict.resolvers.chainlinkPrice.decimalsLabel}>
                {`${feedSymbol} · ${feedDecimals}`}
              </DataRow>
            ) : null}
            <DataRow label={dict.resolvers.chainlinkPrice.targetPriceLabel}>
              {feedDecimals !== null
                ? formatTokenAmount(chainlinkConfig.targetPrice, feedDecimals)
                : chainlinkConfig.targetPrice.toString()}
            </DataRow>
            <DataRow label={formatTemplate(dict.pool.outcomeLabel, { index: 1 })}>
              {outcomeLabelAt(1)}
            </DataRow>
            <DataRow label={formatTemplate(dict.pool.outcomeLabel, { index: 2 })}>
              {outcomeLabelAt(2)}
            </DataRow>
          </dl>
        </Card>
      ) : null}

      {chainlinkConfig && feedUnverified ? (
        <Card
          className="border-2 border-[var(--border-strong)]"
          title={
            <span className="inline-flex items-center gap-2">
              <AlertTriangle aria-hidden className="h-4 w-4" />
              {dict.resolvers.chainlinkPrice.unverifiedFeedTitle}
            </span>
          }
        >
          <div className="space-y-3 text-sm">
            <p>{dict.resolvers.chainlinkPrice.unverifiedFeedDescription}</p>
            <dl>
              <DataRow label={dict.resolvers.chainlinkPrice.feedAddressLabel}>
                <span className="break-all font-mono-tabular">
                  {chainlinkConfig.priceFeed}
                </span>
              </DataRow>
            </dl>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={unverifiedFeedAck}
                onChange={(event) => setUnverifiedFeedAck(event.target.checked)}
                className="mt-0.5 accent-[var(--accent)]"
              />
              <span>{dict.resolvers.chainlinkPrice.unverifiedFeedCheckbox}</span>
            </label>
          </div>
        </Card>
      ) : null}

      <Card
        title={dict.pool.oddsBoardTitle}
        description={dict.pool.oddsBoardDescription}
      >
        <div className="space-y-4">
          <dl>
            <DataRow label={dict.pool.totalPoolLabel}>{formatAmount(pool.totalPool)}</DataRow>
            <DataRow label={dict.pool.activeOutcomesLabel}>
              {`${pool.activeOutcomesCount} / ${pool.numOutcomes}`}
            </DataRow>
          </dl>
          <div className="space-y-3">
            {Array.from({ length: pool.numOutcomes }, (_, index) => index).map((index) => {
              const outcomeId = index + 1;
              const outcomePool = outcomePools[index] ?? 0n;
              const userStake = userStakes[index] ?? 0n;
              const shareBps =
                pool.totalPool > 0n ? (outcomePool * 10_000n) / pool.totalPool : 0n;
              const multiplierBps =
                outcomePool > 0n ? (pool.totalPool * 10_000n) / outcomePool : 0n;
              const widthPercent = Number(shareBps) / 100;
              const isWinner = isResolved && pool.finalOutcome === outcomeId;
              return (
                <div
                  key={outcomeId}
                  className={`space-y-1.5 border p-3 ${
                    isWinner
                      ? "border-[var(--border-strong)] bg-[var(--surface)]"
                      : "border-[var(--border)]"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-medium">
                      {`${outcomeId} · ${outcomeLabelAt(outcomeId)}`}
                    </p>
                    {isWinner ? <StatusPill>{dict.common.winner}</StatusPill> : null}
                  </div>
                  <div className="h-2 w-full bg-[var(--surface)]">
                    <div
                      className="h-2 bg-[var(--accent)]"
                      style={{ width: `${Math.min(100, Math.max(0, widthPercent))}%` }}
                    />
                  </div>
                  <div className="grid gap-1 text-xs sm:grid-cols-2">
                    <p>
                      <span className="text-[var(--muted)]">{`${dict.pool.outcomePoolLabel}: `}</span>
                      <span className="font-mono-tabular">{formatAmount(outcomePool)}</span>
                    </p>
                    <p>
                      <span className="text-[var(--muted)]">{`${dict.pool.shareLabel}: `}</span>
                      <span className="font-mono-tabular">{formatBpsPercent(shareBps)}</span>
                    </p>
                    <p>
                      <span className="text-[var(--muted)]">{`${dict.pool.multiplierLabel}: `}</span>
                      <span className="font-mono-tabular">{formatBpsDecimal(multiplierBps)}</span>
                    </p>
                    {connected && userStake > 0n ? (
                      <p>
                        <span className="text-[var(--muted)]">{`${dict.pool.betAmountLabel}: `}</span>
                        <span className="font-mono-tabular">{formatAmount(userStake)}</span>
                      </p>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </Card>

      {isOpen ? (
        <div className="space-y-6">
          <Card title={dict.pool.placeBetAction}>
            <div className="space-y-4">
              {bettingClosed ? (
                <InlineAlert tone="plain">{dict.errors.BettingClosed}</InlineAlert>
              ) : null}
              {!connected ? (
                <p className="text-sm text-[var(--muted)]">{dict.wallet.connect}</p>
              ) : null}
              {gateRequired && !invitePrecheck?.ok ? (
                <InlineAlert tone="plain">
                  {invitePrecheckText ?? dict.pool.inviteRequiredNotice}
                </InlineAlert>
              ) : null}
              {classification === "custom-unknown" && !customResolverAck ? (
                <p className="text-xs text-[var(--muted)]">
                  {dict.resolvers.custom.confirmCheckbox}
                </p>
              ) : null}
              {chainlinkConfig && !unverifiedFeedConfirmed ? (
                <p className="text-xs text-[var(--muted)]">
                  {dict.resolvers.chainlinkPrice.unverifiedFeedCheckbox}
                </p>
              ) : null}
              {!unverifiedContractConfirmed ? (
                <p className="text-xs text-[var(--muted)]">
                  {dict.wallet.unverifiedContractCheckbox}
                </p>
              ) : null}
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={dict.common.outcome}>
                  <select
                    value={selectedOutcome}
                    onChange={(event) => setSelectedOutcome(Number(event.target.value))}
                    className={INPUT_CLASS}
                  >
                    {Array.from({ length: pool.numOutcomes }, (_, index) => index + 1).map(
                      (outcomeId) => (
                        <option key={outcomeId} value={outcomeId}>
                          {`${outcomeId} · ${outcomeLabelAt(outcomeId)}`}
                        </option>
                      ),
                    )}
                  </select>
                </Field>
                <Field
                  label={dict.pool.betAmountLabel}
                  hint={
                    maxStakeRemaining !== null
                      ? `${dict.pool.maxStakePerUserLabel}: ${formatAmount(pool.maxStakePerUser)}`
                      : dict.pool.maxStakePerUserHint
                  }
                  error={
                    maxStakeExceeded
                      ? dict.errors.MaxStakeExceeded
                      : betAmountInput.trim() !== "" &&
                          (parsedBetAmount === null || parsedBetAmount === 0n)
                        ? parsedBetAmount === 0n
                          ? dict.errors.ZeroAmount
                          : dict.common.invalidInput
                        : undefined
                  }
                >
                  <input
                    type="text"
                    inputMode="decimal"
                    value={betAmountInput}
                    onChange={(event) => setBetAmountInput(event.target.value)}
                    className={`${INPUT_CLASS} font-mono-tabular`}
                  />
                </Field>
              </div>

              {poolTokenIsWeth9 ? (
                <div className="space-y-1">
                  <label className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={useNativeEth}
                      onChange={(event) => setUseNativeEth(event.target.checked)}
                      className="mt-0.5 accent-[var(--accent)]"
                    />
                    <span>{dict.v11.useNativeEthLabel}</span>
                  </label>
                  {nativeRouterVerified ? (
                    <StatusPill>{dict.nativeRouter.oneTxBadge}</StatusPill>
                  ) : null}
                </div>
              ) : null}

              {projected && decimals !== null ? (
                <dl className="border border-[var(--border)] px-3 py-2">
                  <DataRow label={dict.pool.projectedPayoutLabel}>
                    {formatAmount(projected.payout)}
                  </DataRow>
                  <DataRow label={dict.pool.projectedMultiplierLabel}>
                    {formatBpsDecimal(projected.multiplierBps)}
                  </DataRow>
                </dl>
              ) : null}

              {slippage && decimals !== null ? (
                <dl className="border border-[var(--border)] px-3 py-2">
                  <DataRow label={dict.v11.preBetMultiplierLabel}>
                    {slippage.preBetMultiplierBps !== null
                      ? formatBpsDecimal(slippage.preBetMultiplierBps)
                      : "—"}
                  </DataRow>
                  <DataRow label={dict.v11.postBetMultiplierLabel}>
                    {slippage.postBetMultiplierBps !== null
                      ? formatBpsDecimal(slippage.postBetMultiplierBps)
                      : "—"}
                  </DataRow>
                  <DataRow label={dict.v11.dilutionImpactLabel}>
                    {slippage.dilutionImpactBps !== null
                      ? formatBpsPercent(slippage.dilutionImpactBps)
                      : "0.00%"}
                  </DataRow>
                  <DataRow label={dict.v11.projectedNetProfitLabel}>
                    {formatSignedProfit(slippage.projectedNetProfit)}
                  </DataRow>
                </dl>
              ) : null}
              {slippage && !slippage.hasCounterLiquidity ? (
                <InlineAlert tone="plain">
                  {dict.v11.noCounterLiquidityWarning}
                </InlineAlert>
              ) : null}

              {!useNativeWrap &&
              connected &&
              tokenInfo.balance !== null &&
              parsedBetAmount !== null &&
              tokenInfo.balance < parsedBetAmount &&
              decimals !== null ? (
                <InlineAlert tone="plain">
                  {formatTemplate(dict.errors.ERC20InsufficientBalance, {
                    sender: connected,
                    balance: formatTokenAmount(tokenInfo.balance, decimals),
                    needed: formatTokenAmount(parsedBetAmount, decimals),
                  })}
                </InlineAlert>
              ) : null}

              <button
                type="button"
                onClick={() => void handlePlaceBet()}
                disabled={placeBetDisabled}
                className={PRIMARY_BUTTON_CLASS}
              >
                {pendingAction === "place-bet" ? <Spinner /> : null}
                {dict.pool.placeBetAction}
              </button>
            </div>
          </Card>

          {gateRequired ? (
            <Card title={dict.pool.inviteStudio.title} description={dict.pool.inviteRequiredNotice}>
              <div className="space-y-4">
                {isGateSigner ? (
                  <div className="space-y-3">
                    <p className="text-sm">{dict.pool.inviteStudio.description}</p>
                    <DataRow label={dict.pool.inviteStudio.signerLabel}>
                      {pool.gateSigner}
                    </DataRow>
                    <Field
                      label={dict.pool.inviteStudio.bettorLabel}
                      hint={dict.pool.inviteStudio.bettorHint}
                    >
                      <input
                        type="text"
                        value={inviteBettorInput}
                        onChange={(event) => setInviteBettorInput(event.target.value)}
                        spellCheck={false}
                        autoComplete="off"
                        className={`${INPUT_CLASS} font-mono-tabular`}
                      />
                    </Field>
                    <DeadlineInput
                      label={dict.pool.inviteStudio.deadlineLabel}
                      hint={dict.pool.inviteStudio.deadlineHint}
                      value={inviteDeadlineLocal}
                      onChange={setInviteDeadlineLocal}
                    />
                    {inviteErc6492 ? (
                      <InlineAlert
                        tone="strong"
                        title={dict.resolvers.socialMultisig.erc6492WarningTitle}
                      >
                        {dict.resolvers.socialMultisig.erc6492WarningDescription}
                      </InlineAlert>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleSignInvite()}
                        disabled={inviteSigning}
                        className={PRIMARY_BUTTON_CLASS}
                      >
                        {inviteSigning ? <Spinner /> : null}
                        {dict.pool.inviteStudio.signAction}
                      </button>
                    </div>
                    <Field label={dict.pool.inviteStudio.signatureLabel}>
                      <textarea
                        value={inviteSignature}
                        readOnly
                        rows={2}
                        spellCheck={false}
                        className={`${INPUT_CLASS} font-mono-tabular`}
                      />
                    </Field>
                    <div className="flex flex-wrap items-center gap-2">
                      {inviteSignature ? (
                        <CopyButton
                          value={inviteSignature}
                          label={dict.pool.inviteStudio.copySignatureAction}
                          className={SECONDARY_BUTTON_CLASS}
                        />
                      ) : null}
                      {companionUrl ? (
                        <button
                          type="button"
                          onClick={() => void handlePublishInviteRelay()}
                          disabled={
                            relayBusy !== null ||
                            !inviteSignature ||
                            !parsedInviteBettor ||
                            inviteDeadlineTs === null
                          }
                          className={SECONDARY_BUTTON_CLASS}
                        >
                          {relayBusy === "publish" ? <Spinner /> : null}
                          {dict.v11.publishToRelayAction}
                        </button>
                      ) : null}
                    </div>
                    {relayMessage ? (
                      <InlineAlert tone="plain">{relayMessage}</InlineAlert>
                    ) : null}
                    {inviteLink ? (
                      <div className="space-y-1">
                        <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                          {dict.pool.inviteStudio.inviteLinkLabel}
                        </p>
                        <p className="break-all border border-[var(--border)] bg-[var(--surface)] p-2 font-mono-tabular text-xs">
                          {inviteLink}
                        </p>
                        <CopyButton
                          value={inviteLink}
                          label={dict.pool.inviteStudio.copyInviteLinkAction}
                          className={PRIMARY_BUTTON_CLASS}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="space-y-3">
                    <Field
                      label={dict.pool.inviteStudio.bettorLabel}
                      hint={dict.pool.inviteStudio.bettorHint}
                    >
                      <input
                        type="text"
                        value={bettorInviteBettor}
                        onChange={(event) => setBettorInviteBettor(event.target.value)}
                        spellCheck={false}
                        autoComplete="off"
                        className={`${INPUT_CLASS} font-mono-tabular`}
                      />
                    </Field>
                    <Field
                      label={dict.pool.inviteStudio.deadlineLabel}
                      hint={dict.pool.inviteStudio.deadlineHint}
                    >
                      <input
                        type="text"
                        inputMode="numeric"
                        value={bettorInviteDeadline}
                        onChange={(event) => setBettorInviteDeadline(event.target.value)}
                        className={`${INPUT_CLASS} font-mono-tabular`}
                      />
                    </Field>
                    <Field label={dict.pool.inviteStudio.signatureLabel}>
                      <textarea
                        value={bettorInviteSig}
                        onChange={(event) => setBettorInviteSig(event.target.value)}
                        rows={2}
                        spellCheck={false}
                        className={`${INPUT_CLASS} font-mono-tabular`}
                      />
                    </Field>
                    {companionUrl ? (
                      <button
                        type="button"
                        onClick={() => void handleFetchInviteRelay()}
                        disabled={relayBusy !== null || !connected || !publicClient}
                        className={SECONDARY_BUTTON_CLASS}
                      >
                        {relayBusy === "fetch" ? <Spinner /> : null}
                        {dict.v11.fetchFromRelayAction}
                      </button>
                    ) : null}
                    {relayMessage ? (
                      <InlineAlert tone="plain">{relayMessage}</InlineAlert>
                    ) : null}
                    {invitePrecheckText ? (
                      <InlineAlert tone="plain">{invitePrecheckText}</InlineAlert>
                    ) : null}
                  </div>
                )}
              </div>
            </Card>
          ) : null}

          {canVoidUnmatched ? (
            <Card title={dict.pool.voidUnmatched.title} description={dict.pool.voidUnmatched.description}>
              <button
                type="button"
                onClick={() => void handleVoidUnmatched()}
                disabled={writeBlocked || pendingAction !== null || !connected}
                className={PRIMARY_BUTTON_CLASS}
              >
                {pendingAction === "void-unmatched" ? <Spinner /> : null}
                {dict.pool.voidUnmatched.action}
              </button>
            </Card>
          ) : null}

          {canResolveNow && classification !== "optimistic-bond" ? (
            classification === "social-multisig" && multisigConfig ? (
              <WitnessVoteStudio
                kind="pool"
                chainId={market.chainId}
                coreAddress={market.contract}
                resolverAddress={pool.resolver}
                marketId={market.id}
                numOutcomes={pool.numOutcomes}
                outcomeLabels={[dict.core.outcomeLabels.VOID, ...outcomeLabels]}
                expiry={pool.expiry}
                resolveDeadline={pool.resolveDeadline}
                chainNow={chainNow}
                multisigConfig={multisigConfig}
                writeDisabled={!unverifiedContractConfirmed}
                onResolved={refreshAfterTx}
              />
            ) : classification === "chainlink-price" && chainlinkConfig ? (
              <ChainlinkProofStudio
                kind="pool"
                chainId={market.chainId}
                coreAddress={market.contract}
                marketId={market.id}
                expiry={pool.expiry}
                resolveDeadline={pool.resolveDeadline}
                observationStart={pool.bettingCloseTime}
                chainNow={chainNow}
                chainlinkConfig={chainlinkConfig}
                feedDecimals={feedDecimals}
                feedSymbol={feedSymbol}
                writeDisabled={!unverifiedContractConfirmed}
                onResolved={refreshAfterTx}
              />
            ) : classification === "custom-unknown" ? (
              <InlineAlert tone="plain">
                {formatTemplate(dict.resolvers.custom.unverifiedDescription, {
                  address: pool.resolver,
                })}
              </InlineAlert>
            ) : (
              <InlineAlert tone="plain">{dict.common.invalidInput}</InlineAlert>
            )
          ) : null}

          {canTimeoutVoid ? (
            <Card title={dict.pool.timeoutVoid.title} description={dict.pool.timeoutVoid.description}>
              <div className="space-y-3">
                <button
                  type="button"
                  onClick={() => void handleTimeoutVoid()}
                  disabled={writeBlocked || pendingAction !== null || !connected}
                  className={PRIMARY_BUTTON_CLASS}
                >
                  {pendingAction === "timeout-void" ? <Spinner /> : null}
                  {dict.pool.timeoutVoid.action}
                </button>
                {!connected ? (
                  <p className="text-xs text-[var(--muted)]">{dict.wallet.connect}</p>
                ) : null}
              </div>
            </Card>
          ) : null}
        </div>
      ) : null}

      {classification === "optimistic-bond" && optimisticConfig && (isOpen || isResolved) ? (
        <OptimisticBondStudio
          kind="pool"
          chainId={market.chainId}
          coreAddress={market.contract}
          resolverAddress={pool.resolver}
          marketId={market.id}
          marketStatus={isResolved ? "RESOLVED" : "OPEN"}
          tokenAddress={pool.token}
          tokenDecimals={decimals}
          tokenSymbol={tokenSymbol}
          numOutcomes={pool.numOutcomes}
          outcomeLabels={[dict.core.outcomeLabels.VOID, ...outcomeLabels]}
          observationStart={pool.bettingCloseTime}
          expiry={pool.expiry}
          resolveDeadline={pool.resolveDeadline}
          chainNow={chainNow}
          optimisticConfig={optimisticConfig}
          writeDisabled={!unverifiedContractConfirmed || mismatch}
          onUpdated={refreshAfterTx}
        />
      ) : null}

      {isResolved ? (
        <Card title={dict.pool.claim.title} description={dict.pool.claim.description}>
          <div className="space-y-3">
            <dl>
              <DataRow label={dict.common.winner}>{finalOutcomeLabel}</DataRow>
              <DataRow label={dict.pool.claim.payoutLabel}>
                {connected ? formatAmount(claimPayout) : dict.common.none}
              </DataRow>
            </dl>
            {claimed ? <InlineAlert tone="plain">{dict.errors.AlreadyClaimed}</InlineAlert> : null}
            {connected && !claimed && claimPayout === 0n ? (
              <InlineAlert tone="plain">{dict.errors.NothingToClaim}</InlineAlert>
            ) : null}
            <Field
              label={dict.pool.claim.recipientLabel}
              hint={dict.pool.claim.recipientHint}
              error={claimRecipientError}
            >
              <input
                type="text"
                value={claimRecipient}
                onChange={(event) =>
                  dispatchClaimRecipient({ type: "user-input", value: event.target.value })
                }
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            {poolTokenIsWeth9 && nativeRouterAddress ? (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={unwrapNativeEth}
                  onChange={(event) => setUnwrapNativeEth(event.target.checked)}
                  className="mt-0.5 accent-[var(--accent)]"
                />
                <span>{dict.nativeRouter.ethUnwrapLabel}</span>
              </label>
            ) : null}
            {!connected ? (
              <p className="text-sm text-[var(--muted)]">{dict.wallet.connect}</p>
            ) : null}
            <button
              type="button"
              onClick={() => void handleClaim()}
              disabled={claimDisabled}
              className={PRIMARY_BUTTON_CLASS}
            >
              {pendingAction === "claim" ? <Spinner /> : null}
              {dict.pool.claim.action}
            </button>
            {showUnwrapClaim ? (
              <button
                type="button"
                onClick={() => void handleUnwrapWethClaim()}
                disabled={pendingAction !== null || !connected || writeBlocked}
                className={SECONDARY_BUTTON_CLASS}
              >
                {pendingAction === "unwrap" ? <Spinner /> : null}
                {dict.v11.unwrapWethAction}
              </button>
            ) : null}
          </div>
        </Card>
      ) : null}
    </div>
  );
}
