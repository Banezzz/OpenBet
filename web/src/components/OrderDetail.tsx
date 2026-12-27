"use client";

import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { encodeFunctionData, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { useAccount, usePublicClient, useSwitchChain, useWalletClient } from "wagmi";

import { OpenBetOrderABI } from "../abi/OpenBetOrder";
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
  buildOrderInviteTypedData,
  computeOrderEffectiveMinFill,
  computeOrderFillerPayout,
  computeOrderMakerPayout,
  computeOrderMatchedMakerSlice,
  decodeChainlinkConfig,
  decodeMultisigConfig,
  decodeOptimisticConfig,
  deriveChainlinkOutcomeLabels,
  executeEvmBatchOrSequential,
  fetchTicketsFromRelay,
  formatTokenAmount,
  getCanonicalWeth9Address,
  inspectAndUnwrapSignature,
  marketStorageKey,
  parseOrderInviteTicket,
  parseTokenAmount,
  planEvmFundingCalls,
  PRICE_MODE,
  publishTicketToRelay,
  serializeOrderInviteTicket,
  verifyOrderInviteSignature,
  verifyTermsPayload,
  waitForEvmBatchConfirmation,
  type Eip1193RequestFn,
  type MultisigConfig,
  type OrderInviteTicketV1,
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
import { computeOrderOutcomeReceiptMath } from "../lib/fiat-reference";
import { isAddressInList } from "../lib/market-role";
import { buildPostCreationEvmKey } from "../lib/post-creation";
import { recordMarketAction } from "../lib/ux-metrics";
import { trackLocalEvmMarket, useRuntimeEndpoints } from "./runtime-settings";
import {
  useChainTimestamp,
  useDeploymentOverride,
  useI18n,
} from "./Providers";
import { UndeployedSmartWalletAlert } from "./shared/SmartWalletDeploymentAlert";
import {
  useChainlinkFeed,
  useContractSupportedEvmTokens,
  useOrderData,
  useTokenInfo,
} from "./hooks";
import {
  canWriteAgainstMarketContract,
  createClaimRecipientState,
  formatBpsPercent,
  formatChainlinkFeedSymbol,
  formatUtcTimestamp,
  parseAddressField,
  parseDateTimeLocalToTimestamp,
  parseIntegerBigInt,
  parseSignatureHex,
  reduceRecipientState,
  shouldShowManualPayloadInput,
  timestampToDateTimeLocal,
} from "./guards";
import { isContractDeployed, simulateAndWriteContract, waitForSuccessfulReceipt } from "./tx";
import {
  ActionReasonHint,
  ChallengeCountdownBanner,
  OutcomeReceiptPreview,
  PostCreationCard,
  ResolutionRulesDisclosure,
  RoleContextBanner,
  ShareLinkCard,
  SlippageSimulatorCard,
  StickyBetSlipLayout,
  TermsVerificationCard,
  TxStepProgress,
  buildEvmLiveMarketKey,
  buildFundingTxSteps,
  formatShortfallReason,
  useCompanionLiveSync,
} from "./shared";
import { formatOrderPotLabel } from "./shared/MarketSummaryCard";
import {
  checkNativeRouterBinding,
  getPermitDeadline,
  sendPlannedCall,
  signEip2612Permit,
  useNativeRouterBinding,
} from "./shared/native-router";
import { ChainlinkProofStudio } from "./ChainlinkProofStudio";
import {
  ActionFeedback,
  BinaryOutcomePreview,
  describeBinaryWinner,
  MarketDetailTopBar,
  MarketHeroCard,
  MarketNetworkAlert,
  PendingGateHints,
  PermitFundingNote,
  resolveBinarySideLabels,
  SecurityGateCard,
  SettlementSummary,
  SLIP_BUTTON_CLASS,
  SlipCard,
  type MarketLifecycleStage,
} from "./CoreBetDetail";
import { OptimisticBondStudio, ToggleCard } from "./OptimisticBondStudio";
import { NotifyBell } from "./NotifyBell";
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
  type StatusPillTone,
} from "./ui";

const ORDER_STATUS_KEYS = ["NONE", "OPEN", "CANCELLED", "RESOLVED"] as const;
const CHAINLINK_MODE_KEYS = ["EXPIRY_GTE", "EXPIRY_LTE", "TOUCH_GTE", "TOUCH_LTE"] as const;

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

function greatestCommonDivisor(a: bigint, b: bigint): bigint {
  let [x, y] = [a, b];
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}

/**
 * Quick-fill amount in base units, or `null` when `fillOrder` would revert with
 * `BelowMinFill` or `FillTooSmall`. Max is always the exact capacity, so it never
 * strands an unfillable remainder. Partial shares are snapped down to a whole
 * number of maker units when that still meets the minimum fill, so they lose no
 * fraction of the maker slice to the contract's floor division.
 */
export function computeQuickFillAmount(params: {
  fillCapacity: bigint;
  effectiveMinFill: bigint;
  totalMakerStake: bigint;
  totalTakerStake: bigint;
  percent: bigint;
}): bigint | null {
  const { fillCapacity, effectiveMinFill, totalMakerStake, totalTakerStake, percent } = params;
  if (fillCapacity <= 0n || totalMakerStake <= 0n || totalTakerStake <= 0n) return null;
  let amount = fillCapacity;
  if (percent < 100n) {
    const share = (fillCapacity * percent) / 100n;
    const step = totalTakerStake / greatestCommonDivisor(totalMakerStake, totalTakerStake);
    const snapped = (share / step) * step;
    amount = snapped > 0n && snapped >= effectiveMinFill ? snapped : share;
  }
  const matchedSlice = (amount * totalMakerStake) / totalTakerStake;
  return amount >= effectiveMinFill && matchedSlice > 0n ? amount : null;
}

export function OrderDetail({ market }: { market: ParsedMarketQuery }) {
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
    isConnected && (walletChainId === null || !getSupportedChain(walletChainId));
  const connectedChainName =
    walletChainId !== null
      ? (getSupportedChain(walletChainId)?.name ?? `#${walletChainId}`)
      : isConnected
        ? `#${walletChainId ?? "?"}`
        : (getSupportedChain(activeChainId)?.name ?? `#${activeChainId}`);
  const connected = address ? parseAddressField(address) : null;
  const contractVerification = verifyMarketContract(
    "order",
    market.contract,
    marketDeployment,
  );
  const unverifiedMarketContract = contractVerification === "unverified-contract";

  const {
    order,
    userFill,
    userMatchedMaker,
    claimed,
    isLoading: orderLoading,
    isError: orderError,
    refresh: refreshOrder,
  } = useOrderData(
    supportedChain ? market.contract : null,
    market.id,
    connected,
    market.chainId,
  );

  const tokenInfo = useTokenInfo(
    order?.token ?? null,
    connected ?? undefined,
    market.contract,
    market.chainId,
  );
  const supportedTokens = useContractSupportedEvmTokens(
    market.chainId,
    supportedChain ? market.contract : null,
    marketDeployment,
  );
  const weth9Address =
    supportedTokens.weth ?? getCanonicalWeth9Address(market.chainId, marketDeployment);
  const nativeRouterAddress = marketDeployment.contracts?.nativeRouter ?? null;

  const [cachedPayload, setCachedPayload] = useState<string | null>(null);
  const [userPayload, setUserPayload] = useState("");
  const [unverifiedContractAck, setUnverifiedContractAck] = useState(false);
  const [customResolverAck, setCustomResolverAck] = useState(false);
  const [unverifiedFeedAck, setUnverifiedFeedAck] = useState(false);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [fillAmountInput, setFillAmountInput] = useState("");
  const [useNativeEth, setUseNativeEth] = useState(false);
  const [unwrapNativeEth, setUnwrapNativeEth] = useState(false);
  const [cancelRecipientState, dispatchCancelRecipient] = useReducer(
    reduceRecipientState,
    connected,
    createClaimRecipientState,
  );
  const [withdrawRecipientState, dispatchWithdrawRecipient] = useReducer(
    reduceRecipientState,
    connected,
    createClaimRecipientState,
  );
  const [claimRecipientState, dispatchClaimRecipient] = useReducer(
    reduceRecipientState,
    connected,
    createClaimRecipientState,
  );
  const cancelRecipient = cancelRecipientState.recipient;
  const withdrawRecipient = withdrawRecipientState.recipient;
  const claimRecipient = claimRecipientState.recipient;

  const [inviteFillerInput, setInviteFillerInput] = useState("");
  const [inviteDeadlineLocal, setInviteDeadlineLocal] = useState("");
  const [inviteSignature, setInviteSignature] = useState("");
  const [inviteSigning, setInviteSigning] = useState(false);
  const [inviteErc6492, setInviteErc6492] = useState(false);
  const [inviteTicketInput, setInviteTicketInput] = useState("");
  const [inviteImportError, setInviteImportError] = useState<string | null>(null);
  const [bettorInviteBettor, setBettorInviteBettor] = useState(market.inviteBettor ?? "");
  const [bettorInviteDeadline, setBettorInviteDeadline] = useState(
    market.inviteDeadline !== undefined ? market.inviteDeadline.toString() : "",
  );
  const [bettorInviteSig, setBettorInviteSig] = useState(market.inviteSig ?? "");
  const [relayBusy, setRelayBusy] = useState<string | null>(null);
  const [relayMessage, setRelayMessage] = useState<string | null>(null);
  const [termsRecoverySource, setTermsRecoverySource] = useState<
    "cache" | "companion" | "ipfs" | null
  >(null);
  const [termsPublishing, setTermsPublishing] = useState(false);
  const [termsPublishMessage, setTermsPublishMessage] = useState<string | null>(null);
  const [termsPublishError, setTermsPublishError] = useState<string | null>(null);
  const inviteDeadlineInit = useRef(false);

  const classification: ResolverClassification = order
    ? classifyResolver(order.resolver, marketDeployment)
    : "custom-unknown";

  const multisigConfig: MultisigConfig | null = useMemo(() => {
    if (!order || classification !== "social-multisig") return null;
    try {
      return decodeMultisigConfig(order.resolverData);
    } catch {
      return null;
    }
  }, [order, classification]);

  const chainlinkConfig = useMemo(() => {
    if (!order || classification !== "chainlink-price") return null;
    try {
      return decodeChainlinkConfig(order.resolverData);
    } catch {
      return null;
    }
  }, [order, classification]);

  const optimisticConfig = useMemo(() => {
    if (!order || classification !== "optimistic-bond") return null;
    try {
      return decodeOptimisticConfig(order.resolverData);
    } catch {
      return null;
    }
  }, [order, classification]);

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
    chainlinkConfig && feedMatchesConfig && !feed.isLoading && !feed.isError && feed.decimals !== null,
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
  const chainlinkDerivedLabels = useMemo(() => {
    if (!chainlinkConfig || feedDecimals === null) return null;
    try {
      return deriveChainlinkOutcomeLabels(chainlinkConfig, feedDecimals, feedSymbol, dict);
    } catch {
      return null;
    }
  }, [chainlinkConfig, feedDecimals, feedSymbol, dict]);

  const writeBlocked =
    mismatch || !supportedChain || chainNow === null || !unverifiedContractConfirmed;

  const nativeRouterVerified = useNativeRouterBinding({
    publicClient,
    routerAddress: nativeRouterAddress,
    weth9Address,
    targetKind: "order",
    targetAddress: market.contract,
  });
  const { syncStatus } = useCompanionLiveSync({
    companionUrl,
    marketKey: buildEvmLiveMarketKey({
      chainId: market.chainId,
      kind: "order",
      contract: market.contract,
      id: market.id,
    }),
    termsHash: order?.termsHash,
    family: "evm",
    chainId: market.chainId,
    onUpdate: () => {
      refreshOrder();
      tokenInfo.refresh();
      void refreshChainTimestamp();
    },
  });

  useEffect(() => {
    setCachedPayload(null);
    setUserPayload("");
    setUnverifiedContractAck(false);
    setCustomResolverAck(false);
    setUnverifiedFeedAck(false);
    setActionError(null);
    setActionSuccess(null);
    setFillAmountInput("");
    setUseNativeEth(false);
    setUnwrapNativeEth(false);
    dispatchCancelRecipient({ type: "account-changed", connected });
    dispatchWithdrawRecipient({ type: "account-changed", connected });
    dispatchClaimRecipient({ type: "account-changed", connected });
    setInviteFillerInput("");
    setInviteSignature("");
    setInviteErc6492(false);
    setInviteTicketInput("");
    setInviteImportError(null);
    inviteDeadlineInit.current = false;
    setInviteDeadlineLocal("");
    setBettorInviteBettor(market.inviteBettor ?? "");
    setBettorInviteDeadline(
      market.inviteDeadline !== undefined ? market.inviteDeadline.toString() : "",
    );
    setBettorInviteSig(market.inviteSig ?? "");
    setRelayBusy(null);
    setRelayMessage(null);
    setTermsRecoverySource(null);
    setTermsPublishing(false);
    setTermsPublishMessage(null);
    setTermsPublishError(null);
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
    dispatchCancelRecipient({ type: "account-changed", connected });
    dispatchWithdrawRecipient({ type: "account-changed", connected });
    dispatchClaimRecipient({ type: "account-changed", connected });
  }, [connected]);

  useEffect(() => {
    if (chainNow === null || inviteDeadlineInit.current) return;
    inviteDeadlineInit.current = true;
    setInviteDeadlineLocal(timestampToDateTimeLocal(chainNow + 86_400n));
  }, [chainNow, market.chainId, market.kind, market.contract, market.id]);

  useEffect(() => {
    if (!order || order.maker === zeroAddress) return;
    trackLocalEvmMarket({
      chainId: market.chainId,
      kind: "order",
      contract: market.contract,
      id: market.id,
    });
  }, [order, market.chainId, market.contract, market.id]);

  useEffect(() => {
    if (!order) return;
    if (order.termsHash === zeroHash) {
      setCachedPayload(null);
      return;
    }
    try {
      const cached = getCachedTermsPayload(order.termsHash, marketStorageKey(market));
      setCachedPayload(cached);
    } catch {
      // Cache lookups are best-effort; deep links and remote tiers remain available.
    }
  }, [order, market.chainId, market.kind, market.contract, market.id]);

  const rawUrlPayload = market.payload ?? null;
  const typedPayload = userPayload.trim() !== "" ? userPayload.trim() : null;
  const effectivePayload = typedPayload ?? rawUrlPayload ?? cachedPayload;
  const termsVerification = useMemo(
    () =>
      order
        ? verifyTermsPayload(effectivePayload, order.termsHash)
        : { status: "missing-payload" as const, envelope: null },
    [order, effectivePayload],
  );

  useEffect(() => {
    if (!order || order.termsHash === zeroHash) return;
    if (termsVerification.status !== "verified" || !effectivePayload) return;
    try {
      cacheVerifiedTermsPayload(effectivePayload, order.termsHash, marketStorageKey(market));
    } catch {
      // Browser cache persistence is best-effort.
    }
  }, [order, termsVerification.status, effectivePayload, market]);

  useEffect(() => {
    if (!order || order.termsHash === zeroHash) return;
    if (typedPayload || rawUrlPayload) return;
    let cancelled = false;
    void resolveTermsForMarket({
      onchainTermsHash: order.termsHash,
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
    order,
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

  const refreshAfterTx = async () => {
    refreshOrder();
    tokenInfo.refresh();
    await refreshChainTimestamp();
  };

  const handleSwitchNetwork = async () => {
    if (!marketChain) return;
    setActionError(null);
    try {
      await switchChainAsync({ chainId: marketChain.id });
    } catch (error) {
      setActionError(decodeOpenBetError(error, "order", dict));
    }
  };

  const marketLabel = `${dict.order.orderIdLabel} #${market.id.toString()}`;
  const plainHero = (
    <MarketDetailTopBar
      title={dict.order.detailTitle}
      marketLabel={marketLabel}
      syncStatus={syncStatus}
    />
  );
  const networkAlert = (
    <MarketNetworkAlert
      unsupported={connectedChainUnsupported}
      expected={{ name: marketChainName, chainId: market.chainId }}
      connected={{ name: connectedChainName, chainId: effectiveConnectedChainId }}
      switching={switchingChain}
      canSwitch={Boolean(marketChain)}
      onSwitch={() => void handleSwitchNetwork()}
    />
  );

  if (!supportedChain) {
    return (
      <div className="space-y-6">
        {plainHero}
        <InlineAlert tone="strong">{dict.wallet.unsupportedChain}</InlineAlert>
      </div>
    );
  }

  if (orderLoading && !order) {
    return (
      <div className="flex items-center gap-2 text-sm text-[var(--muted)]">
        <Spinner />
        {dict.common.loading}
      </div>
    );
  }

  if (orderError || !order || order.maker === zeroAddress) {
    return (
      <div className="space-y-6">
        {plainHero}
        <InlineAlert tone="plain">{dict.common.notFound}</InlineAlert>
        {mismatch ? networkAlert : null}
        <ActionFeedback error={actionError} success={null} />
      </div>
    );
  }

  const statusKey = ORDER_STATUS_KEYS[order.status] ?? "NONE";
  const statusLabel = dict.order.status[statusKey] ?? dict.common.unknown;
  const finalOutcomeLabel =
    order.finalOutcome === 0
      ? dict.core.outcomeLabels.VOID
      : order.finalOutcome === 1
        ? dict.core.outcomeLabels.MAKER_WINS
        : order.finalOutcome === 2
          ? dict.core.outcomeLabels.TAKER_WINS
          : dict.common.none;

  const tokenMatchesOrder = Boolean(
    order && tokenInfo.token?.toLowerCase() === order.token.toLowerCase(),
  );
  const tokenReady = tokenMatchesOrder && !tokenInfo.isLoading;
  const decimals = tokenReady ? tokenInfo.decimals : null;
  const tokenSymbol = tokenReady ? (tokenInfo.symbol ?? "") : "";
  const formatAmount = (amount: bigint): string =>
    decimals !== null
      ? `${formatTokenAmount(amount, decimals)} ${tokenSymbol}`.trim()
      : amount.toString();

  const isMaker = sameAddress(connected, order.maker);
  const isGateSigner = sameAddress(connected, order.gateSigner);
  const isOpen = order.status === 1;
  const isResolved = order.status === 3;
  const gateRequired = order.gateSigner.toLowerCase() !== zeroAddress.toLowerCase();
  const orderTokenIsWeth9 = Boolean(
    weth9Address && order.token.toLowerCase() === weth9Address.toLowerCase(),
  );
  const useNativeWrap = useNativeEth && orderTokenIsWeth9;

  const unmatchedMakerStake =
    order.totalMakerStake > order.matchedMakerStake
      ? order.totalMakerStake - order.matchedMakerStake
      : 0n;
  const remainingTakerStake =
    order.totalTakerStake > order.filledTakerStake
      ? order.totalTakerStake - order.filledTakerStake
      : 0n;
  let effectiveMinFill = 0n;
  try {
    effectiveMinFill = computeOrderEffectiveMinFill(
      order.minFillAmount,
      remainingTakerStake,
    );
  } catch {
    effectiveMinFill = 0n;
  }

  const parsedFillAmount =
    decimals !== null && fillAmountInput.trim() !== ""
      ? parseTokenAmount(fillAmountInput, decimals)
      : null;
  let fillMatchedSlice = 0n;
  if (parsedFillAmount !== null && parsedFillAmount > 0n) {
    try {
      fillMatchedSlice = computeOrderMatchedMakerSlice(
        parsedFillAmount,
        order.totalMakerStake,
        order.totalTakerStake,
      );
    } catch {
      fillMatchedSlice = 0n;
    }
  }

  const maxFillRemaining =
    order.maxFillPerUser !== 0n
      ? userFill >= order.maxFillPerUser
        ? 0n
        : order.maxFillPerUser - userFill
      : null;

  let fillAmountError: string | null = null;
  if (fillAmountInput.trim() !== "") {
    if (parsedFillAmount === null) {
      fillAmountError = dict.common.invalidInput;
    } else if (parsedFillAmount === 0n) {
      fillAmountError = dict.errors.ZeroAmount;
    } else if (parsedFillAmount > remainingTakerStake) {
      fillAmountError = dict.errors.OrderCapacityExceeded;
    } else if (effectiveMinFill > 0n && parsedFillAmount < effectiveMinFill) {
      fillAmountError = dict.errors.BelowMinFill;
    } else if (
      order.maxFillPerUser !== 0n &&
      (parsedFillAmount > order.maxFillPerUser ||
        userFill > order.maxFillPerUser - parsedFillAmount)
    ) {
      fillAmountError = dict.errors.MaxStakeExceeded;
    } else if (fillMatchedSlice === 0n) {
      fillAmountError = dict.errors.FillTooSmall;
    }
  }

  const customResolverConfirmed = classification !== "custom-unknown" || customResolverAck;
  const fillClosePassed = chainNow !== null && chainNow >= order.fillCloseTime;

  const parsedInviteBettor = parseAddressField(bettorInviteBettor);
  const inviteDeadlineTs = parseIntegerBigInt(bettorInviteDeadline);
  const parsedBettorInviteSig = parseSignatureHex(bettorInviteSig);
  let invitePrecheckError: string | null = null;
  if (gateRequired) {
    if (!connected) {
      invitePrecheckError = dict.wallet.connect;
    } else if (!bettorInviteBettor.trim() || !bettorInviteDeadline.trim() || !bettorInviteSig.trim()) {
      invitePrecheckError = dict.order.inviteRequiredNotice;
    } else if (!parsedInviteBettor || inviteDeadlineTs === null || !parsedBettorInviteSig) {
      invitePrecheckError = dict.order.inviteInvalid;
    } else if (parsedInviteBettor.toLowerCase() !== connected.toLowerCase()) {
      invitePrecheckError = dict.errors.UnauthorizedCaller;
    } else if (chainNow !== null && chainNow > inviteDeadlineTs) {
      invitePrecheckError = dict.errors.InviteExpired;
    }
  }

  const canFill = Boolean(
    isOpen &&
      !fillClosePassed &&
      connected &&
      publicClient &&
      walletClient &&
      !isMaker &&
      remainingTakerStake > 0n &&
      !writeBlocked &&
      customResolverConfirmed &&
      unverifiedFeedConfirmed &&
      chainlinkMetadataReady &&
      tokenReady &&
      !tokenInfo.isLoading &&
      !tokenInfo.isError &&
      parsedFillAmount !== null &&
      parsedFillAmount > 0n &&
      fillAmountError === null &&
      !pendingAction &&
      (!gateRequired || invitePrecheckError === null) &&
      (useNativeWrap ||
        tokenInfo.balance === null ||
        tokenInfo.balance >= parsedFillAmount),
  );

  const cancelRecipientAddress = parseAddressField(cancelRecipient);
  const cancelRecipientError =
    cancelRecipient.trim() !== "" && !cancelRecipientAddress ? dict.common.invalidInput : null;
  const withdrawRecipientAddress = parseAddressField(withdrawRecipient);
  const withdrawRecipientError =
    withdrawRecipient.trim() !== "" && !withdrawRecipientAddress ? dict.common.invalidInput : null;
  const claimRecipientAddress = parseAddressField(claimRecipient);
  const claimRecipientError =
    claimRecipient.trim() !== "" && !claimRecipientAddress ? dict.common.invalidInput : null;

  const canCancel = isOpen && isMaker && order.filledTakerStake === 0n;
  const canVoidUnmatched =
    isOpen &&
    chainNow !== null &&
    chainNow >= order.fillCloseTime &&
    order.filledTakerStake === 0n;
  const canWithdrawUnmatched =
    (isOpen || isResolved) &&
    isMaker &&
    !order.unmatchedWithdrawn &&
    order.filledTakerStake > 0n &&
    unmatchedMakerStake > 0n &&
    chainNow !== null &&
    (chainNow >= order.fillCloseTime || order.filledTakerStake === order.totalTakerStake);
  const canTimeoutVoid =
    isOpen && chainNow !== null && chainNow > order.resolveDeadline;
  const canResolveNow =
    isOpen &&
    !mismatch &&
    chainNow !== null &&
    chainNow >= order.fillCloseTime &&
    chainNow <= order.resolveDeadline &&
    order.filledTakerStake > 0n;

  let claimPayout = 0n;
  let makerPayout: ReturnType<typeof computeOrderMakerPayout> | null = null;
  if (connected && isResolved) {
    try {
      if (isMaker) {
        makerPayout = computeOrderMakerPayout({
          totalMakerStake: order.totalMakerStake,
          matchedMakerStake: order.matchedMakerStake,
          filledTakerStake: order.filledTakerStake,
          finalOutcome: order.finalOutcome,
          unmatchedWithdrawn: order.unmatchedWithdrawn,
        });
        claimPayout = makerPayout.totalPayout;
      } else {
        claimPayout = computeOrderFillerPayout({
          userFill,
          userMatchedMaker,
          finalOutcome: order.finalOutcome,
        });
      }
    } catch {
      claimPayout = 0n;
    }
  }

  const handlePublishTerms = async () => {
    if (!companionUrl || !order || !effectivePayload) return;
    setTermsPublishing(true);
    setTermsPublishMessage(null);
    setTermsPublishError(null);
    try {
      const ok = await publishTermsToCompanion({
        companionUrl,
        payload: effectivePayload,
        termsHash: order.termsHash,
      });
      if (!ok) throw new Error("publish-rejected");
      setTermsPublishMessage(dict.terms.verificationStates.verified);
    } catch (error) {
      setTermsPublishError(decodeOpenBetError(error, "order", dict));
    } finally {
      setTermsPublishing(false);
    }
  };

  const inviteDeadlineTsForSign = parseDateTimeLocalToTimestamp(inviteDeadlineLocal);
  const parsedInviteFiller = parseAddressField(inviteFillerInput);
  const parsedInviteSignature = parseSignatureHex(inviteSignature);
  let inviteLink: string | null = null;
  if (parsedInviteFiller && inviteDeadlineTsForSign !== null && parsedInviteSignature) {
    try {
      inviteLink = buildShareUrl(
        buildMarketQuery({
          chainId: market.chainId,
          kind: "order",
          contract: market.contract,
          id: market.id,
          ...(effectivePayload ? { payload: effectivePayload } : {}),
          ...(market.cid ? { cid: market.cid } : {}),
          inviteBettor: parsedInviteFiller,
          inviteDeadline: inviteDeadlineTsForSign,
          inviteSig: parsedInviteSignature,
        }),
      );
    } catch {
      inviteLink = null;
    }
  }

  const signedTicketJson =
    order && parsedInviteFiller && inviteDeadlineTsForSign !== null && parsedInviteSignature
      ? serializeOrderInviteTicket({
          type: "openbet-evm-order-invite-v1",
          chainId: market.chainId,
          orderAddress: market.contract,
          orderId: market.id.toString(),
          filler: parsedInviteFiller,
          deadline: inviteDeadlineTsForSign.toString(),
          gateSigner: order.gateSigner,
          signature: parsedInviteSignature,
        })
      : null;

  const handleSignInvite = async () => {
    setActionError(null);
    setInviteErc6492(false);
    if (!connected || !walletClient || !publicClient || !order) {
      setActionError(dict.wallet.connect);
      return;
    }
    if (!isGateSigner) {
      setActionError(dict.errors.UnauthorizedCaller);
      return;
    }
    if (!parsedInviteFiller || inviteDeadlineTsForSign === null) {
      setActionError(dict.common.invalidInput);
      return;
    }
    if (chainNow !== null && inviteDeadlineTsForSign <= chainNow) {
      setActionError(dict.errors.InviteExpired);
      return;
    }
    setInviteSigning(true);
    try {
      const typed = buildOrderInviteTypedData({
        chainId: market.chainId,
        orderAddress: market.contract,
        orderId: market.id,
        filler: parsedInviteFiller,
        deadline: inviteDeadlineTsForSign,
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
      setActionError(decodeOpenBetError(error, "order", dict));
    } finally {
      setInviteSigning(false);
    }
  };

  const handlePublishInviteRelay = async () => {
    setActionError(null);
    setRelayMessage(null);
    if (!companionUrl || !connected || !order) return;
    if (!isGateSigner) {
      setActionError(dict.errors.UnauthorizedCaller);
      return;
    }
    if (
      !parsedInviteFiller ||
      inviteDeadlineTsForSign === null ||
      !parsedInviteSignature
    ) {
      setActionError(dict.common.invalidInput);
      return;
    }
    setRelayBusy("publish");
    try {
      const rawTicket = serializeOrderInviteTicket({
        type: "openbet-evm-order-invite-v1",
        chainId: market.chainId,
        orderAddress: market.contract,
        orderId: market.id.toString(),
        filler: parsedInviteFiller,
        deadline: inviteDeadlineTsForSign.toString(),
        gateSigner: order.gateSigner,
        signature: parsedInviteSignature,
      });
      const ok = await publishTicketToRelay({
        companionUrl,
        ticketKind: "evm-order-invite",
        marketKey: buildEvmTicketMarketKey(market.chainId, market.contract, market.id),
        rawTicket,
      });
      if (!ok) throw new Error("relay-rejected");
      setRelayMessage(formatTemplate(dict.v11.relaySyncedCount, { count: 1 }));
    } catch (error) {
      setActionError(decodeOpenBetError(error, "order", dict));
    } finally {
      setRelayBusy(null);
    }
  };

  const validateInviteTicketForMarket = (
    ticket: OrderInviteTicketV1,
  ): boolean => {
    if (!order) return false;
    if (ticket.chainId !== market.chainId) return false;
    if (ticket.orderAddress.toLowerCase() !== market.contract.toLowerCase()) return false;
    if (ticket.orderId !== market.id.toString()) return false;
    if (ticket.gateSigner.toLowerCase() !== order.gateSigner.toLowerCase()) return false;
    if (connected && ticket.filler.toLowerCase() !== connected.toLowerCase()) return false;
    return true;
  };

  const handleImportInviteTicket = async () => {
    setInviteImportError(null);
    if (!publicClient) {
      setInviteImportError(dict.common.loading);
      return;
    }
    try {
      const ticket = parseOrderInviteTicket(inviteTicketInput.trim());
      if (!validateInviteTicketForMarket(ticket)) {
        setInviteImportError(dict.order.inviteInvalid);
        return;
      }
      const verification = await verifyOrderInviteSignature({ publicClient, ticket });
      if (!verification.valid || verification.undeployedErc6492) {
        setInviteImportError(dict.order.inviteInvalid);
        return;
      }
      setBettorInviteBettor(ticket.filler);
      setBettorInviteDeadline(ticket.deadline);
      setBettorInviteSig(verification.unwrappedSignature);
      setInviteTicketInput("");
    } catch {
      setInviteImportError(dict.order.inviteInvalid);
    }
  };

  const handleFetchInvites = async () => {
    setActionError(null);
    setRelayMessage(null);
    if (!companionUrl || !publicClient || !order || !connected) return;
    setRelayBusy("fetch");
    try {
      const verifiedByRaw = new Map<string, OrderInviteTicketV1>();
      const raws = await fetchTicketsFromRelay({
        companionUrl,
        ticketKind: "evm-order-invite",
        marketKey: buildEvmTicketMarketKey(market.chainId, market.contract, market.id),
        verifyTicket: async (rawTicket) => {
          try {
            const ticket = parseOrderInviteTicket(rawTicket);
            if (!validateInviteTicketForMarket(ticket)) return false;
            const verification = await verifyOrderInviteSignature({ publicClient, ticket });
            if (!verification.valid || verification.undeployedErc6492) return false;
            verifiedByRaw.set(rawTicket, {
              ...ticket,
              signature: verification.unwrappedSignature,
            });
            return true;
          } catch {
            return false;
          }
        },
      });
      const tickets = raws
        .map((rawTicket) => verifiedByRaw.get(rawTicket))
        .filter((ticket): ticket is OrderInviteTicketV1 => Boolean(ticket));
      if (tickets.length === 0) {
        setRelayMessage(formatTemplate(dict.v11.relaySyncedCount, { count: 0 }));
        return;
      }
      const usable = tickets.filter((ticket) => {
        if (chainNow === null) return true;
        try {
          return BigInt(ticket.deadline) >= chainNow;
        } catch {
          return false;
        }
      });
      const pool = usable.length > 0 ? usable : tickets;
      const chosen = pool[pool.length - 1];
      setBettorInviteBettor(chosen.filler);
      setBettorInviteDeadline(chosen.deadline);
      setBettorInviteSig(chosen.signature);
      setRelayMessage(formatTemplate(dict.v11.relaySyncedCount, { count: tickets.length }));
    } catch (error) {
      setActionError(decodeOpenBetError(error, "order", dict));
    } finally {
      setRelayBusy(null);
    }
  };

  const handleFill = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      !canFill ||
      !connected ||
      !publicClient ||
      !walletClient ||
      parsedFillAmount === null ||
      parsedFillAmount <= 0n
    ) {
      return;
    }
    let gateDeadline = 0n;
    let gateSig: Hex = "0x";
    if (gateRequired) {
      if (
        !parsedInviteBettor ||
        inviteDeadlineTs === null ||
        !parsedBettorInviteSig ||
        invitePrecheckError !== null
      ) {
        setActionError(invitePrecheckError ?? dict.order.inviteRequiredNotice);
        return;
      }
      const verification = await verifyOrderInviteSignature({
        publicClient,
        ticket: {
          type: "openbet-evm-order-invite-v1",
          chainId: market.chainId,
          orderAddress: market.contract,
          orderId: market.id.toString(),
          filler: connected,
          deadline: inviteDeadlineTs.toString(),
          gateSigner: order.gateSigner,
          signature: parsedBettorInviteSig,
        },
      }).catch(() => null);
      if (!verification || !verification.valid || verification.undeployedErc6492) {
        setActionError(dict.errors.InvalidInviteSignature);
        return;
      }
      gateDeadline = inviteDeadlineTs;
      gateSig = parsedBettorInviteSig;
    }

    setPendingAction("fill");
    const fillOrderData = encodeFunctionData({
      abi: OpenBetOrderABI,
      functionName: "fillOrder",
      args: [market.id, parsedFillAmount, gateDeadline, gateSig],
    });
    try {
      const request = walletClient
        ? (walletClient as unknown as { request?: Eip1193RequestFn }).request
        : undefined;
      const routerBound = nativeRouterAddress
        ? await checkNativeRouterBinding({
            publicClient,
            routerAddress: nativeRouterAddress,
            weth9Address,
            targetKind: "order",
            targetAddress: market.contract,
          })
        : false;
      let routed = false;
      if (useNativeWrap && nativeRouterAddress && routerBound) {
        const call = buildNativeRouterEthDepositCall({
          routerAddress: nativeRouterAddress,
          entrypoint: "fillOrderWithEth",
          orderId: market.id,
          gateDeadline,
          gateSig,
          fillAmount: parsedFillAmount,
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
        (tokenInfo.allowance ?? 0n) < parsedFillAmount
      ) {
        const permit = await signEip2612Permit({
          publicClient,
          walletClient,
          chainId: market.chainId,
          tokenAddress: order.token,
          owner: connected,
          spender: nativeRouterAddress,
          value: parsedFillAmount,
          deadline: getPermitDeadline(chainNow),
        });
        if (permit) {
          const call = buildNativeRouterPermitDepositCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "fillOrderWithPermit",
            orderId: market.id,
            fillAmount: parsedFillAmount,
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
          requiredStake: parsedFillAmount,
          currentAllowance: tokenInfo.allowance ?? 0n,
          spender: market.contract,
          useNativeEth: useNativeWrap,
          currentWethBalance: tokenInfo.balance ?? 0n,
          tokenAddress: order.token,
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
          calls: [...fundingCalls, { to: market.contract, data: fillOrderData }],
          request,
          address: connected,
          paymasterUrl: evmPaymasterUrl,
          sendSequentialCall: async (call) => {
            if (
              call.to.toLowerCase() === market.contract.toLowerCase() &&
              call.data === fillOrderData
            ) {
              const hash = await simulateAndWriteContract(publicClient, walletClient, {
                account: connected,
                address: market.contract,
                abi: OpenBetOrderABI,
                functionName: "fillOrder",
                args: [market.id, parsedFillAmount, gateDeadline, gateSig],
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
          await waitForEvmBatchConfirmation({
            request,
            batchId: result.batchId,
            publicClient,
            requireReceipts: true,
          });
        }
      }
      await refreshAfterTx();
      setFillAmountInput("");
      recordMarketAction("fill");
      setActionSuccess(dict.order.fillSuccess);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "order", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleCancel = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || !cancelRecipientAddress) return;
    if (writeBlocked || !canCancel) return;
    setPendingAction("cancel");
    try {
      let routed = false;
      if (unwrapNativeEth && orderTokenIsWeth9 && nativeRouterAddress) {
        const routerBound = await checkNativeRouterBinding({
          publicClient,
          routerAddress: nativeRouterAddress,
          weth9Address,
          targetKind: "order",
          targetAddress: market.contract,
        });
        if (routerBound) {
          const call = buildNativeRouterEthUnwrapCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "cancelOrderWithEth",
            orderId: market.id,
            recipient: cancelRecipientAddress,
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
        const hash = await simulateAndWriteContract(publicClient, walletClient, {
          account: connected,
          address: market.contract,
          abi: OpenBetOrderABI,
          functionName: "cancelOrder",
          args: [market.id, cancelRecipientAddress],
        });
        await waitForSuccessfulReceipt(publicClient, hash);
      }
      await refreshAfterTx();
      setActionSuccess(dict.order.cancelSuccess);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "order", dict));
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
      const hash = await simulateAndWriteContract(publicClient, walletClient, {
        account: connected,
        address: market.contract,
        abi: OpenBetOrderABI,
        functionName: "voidUnmatchedOrder",
        args: [market.id],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshAfterTx();
      setActionSuccess(dict.order.voidUnmatchedSuccess);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "order", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleWithdrawUnmatched = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      !connected ||
      !walletClient ||
      !publicClient ||
      !withdrawRecipientAddress ||
      !canWithdrawUnmatched ||
      writeBlocked
    ) {
      return;
    }
    setPendingAction("withdraw-unmatched");
    try {
      let routed = false;
      if (unwrapNativeEth && orderTokenIsWeth9 && nativeRouterAddress) {
        const routerBound = await checkNativeRouterBinding({
          publicClient,
          routerAddress: nativeRouterAddress,
          weth9Address,
          targetKind: "order",
          targetAddress: market.contract,
        });
        if (routerBound) {
          const call = buildNativeRouterEthUnwrapCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "withdrawUnmatchedOrderWithEth",
            orderId: market.id,
            recipient: withdrawRecipientAddress,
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
        const hash = await simulateAndWriteContract(publicClient, walletClient, {
          account: connected,
          address: market.contract,
          abi: OpenBetOrderABI,
          functionName: "withdrawUnmatched",
          args: [market.id, withdrawRecipientAddress],
        });
        await waitForSuccessfulReceipt(publicClient, hash);
      }
      await refreshAfterTx();
      setActionSuccess(dict.order.withdrawUnmatchedSuccess);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "order", dict));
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
      const hash = await simulateAndWriteContract(publicClient, walletClient, {
        account: connected,
        address: market.contract,
        abi: OpenBetOrderABI,
        functionName: "triggerTimeoutVoid",
        args: [market.id],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshAfterTx();
      setActionSuccess(dict.order.timeoutVoidSuccess);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "order", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleClaim = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || !claimRecipientAddress) return;
    if (writeBlocked || claimed || claimPayout <= 0n) return;
    setPendingAction("claim");
    try {
      let routed = false;
      if (unwrapNativeEth && orderTokenIsWeth9 && nativeRouterAddress) {
        const routerBound = await checkNativeRouterBinding({
          publicClient,
          routerAddress: nativeRouterAddress,
          weth9Address,
          targetKind: "order",
          targetAddress: market.contract,
        });
        if (routerBound) {
          const call = buildNativeRouterEthUnwrapCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "claimOrderWithEth",
            orderId: market.id,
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
        const hash = await simulateAndWriteContract(publicClient, walletClient, {
          account: connected,
          address: market.contract,
          abi: OpenBetOrderABI,
          functionName: "claim",
          args: [market.id, claimRecipientAddress],
        });
        await waitForSuccessfulReceipt(publicClient, hash);
      }
      await refreshAfterTx();
      recordMarketAction("claim");
      setActionSuccess(dict.order.claimSuccess);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "order", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const activeOutcomeLabels = [
    dict.core.outcomeLabels.VOID,
    dict.core.outcomeLabels.MAKER_WINS,
    dict.core.outcomeLabels.TAKER_WINS,
  ];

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
      chainNow >= order.expiry &&
      chainNow < order.expiry + chainlinkConfig.touchChallengeWindow,
  );

  const filledProgressBps =
    order.totalTakerStake > 0n
      ? (order.filledTakerStake * 10_000n) / order.totalTakerStake
      : 0n;

  const fillDisabled =
    !canFill ||
    !connected ||
    pendingAction !== null ||
    (fillAmountError !== null && parsedFillAmount !== null);

  const claimDisabled =
    !connected ||
    !walletClient ||
    !publicClient ||
    writeBlocked ||
    pendingAction !== null ||
    claimed ||
    claimPayout <= 0n ||
    !claimRecipientAddress;

  // The contract has no locked status: fills freeze at the close time or once full.
  const stage: MarketLifecycleStage = isResolved
    ? "resolved"
    : !isOpen
      ? "cancelled"
      : fillClosePassed || remainingTakerStake === 0n
        ? "locked"
        : "open";
  const statusTone: StatusPillTone = isResolved
    ? "neutral"
    : !isOpen
      ? "no"
      : stage === "locked"
        ? "warn"
        : "yes";
  const sideLabels = resolveBinarySideLabels({
    classification,
    chainlinkConfig,
    feedDecimals,
    feedSymbol,
    terms: termsVerification,
    dict,
  });
  const fillCapacity =
    maxFillRemaining !== null && maxFillRemaining < remainingTakerStake
      ? maxFillRemaining
      : remainingTakerStake;
  const quickFills = [
    { label: dict.uiV2.quickFill25, percent: 25n },
    { label: dict.uiV2.quickFill50, percent: 50n },
    { label: dict.uiV2.quickFillMax, percent: 100n },
  ].map(({ label, percent }) => ({
    label,
    amount: computeQuickFillAmount({
      fillCapacity,
      effectiveMinFill,
      totalMakerStake: order.totalMakerStake,
      totalTakerStake: order.totalTakerStake,
      percent,
    }),
  }));

  const fillTxSteps =
    parsedFillAmount !== null && parsedFillAmount > 0n
      ? buildFundingTxSteps({
          family: "evm",
          confirmActionLabel: dict.order.fillAction,
          tokenSymbol,
          requiredAmount: parsedFillAmount,
          currentAllowance: tokenInfo.allowance,
          currentWrappedBalance: tokenInfo.balance,
          useNativeWrap,
          nativeRouterVerified,
          dict,
        })
      : [];

  const fillDisabledReason: {
    reason: string;
    showSwitch?: boolean;
  } | null = !fillDisabled || pendingAction !== null
    ? null
    : !connected
      ? { reason: dict.txSteps.reasons.connectWallet }
      : mismatch
        ? {
            reason: formatTemplate(dict.txSteps.reasons.wrongNetwork, {
              network: marketChainName,
            }),
            showSwitch: true,
          }
        : !unverifiedContractConfirmed || !customResolverConfirmed || !unverifiedFeedConfirmed
          ? { reason: dict.txSteps.reasons.securityAckRequired }
          : fillClosePassed
            ? { reason: dict.txSteps.reasons.deadlinePassed }
            : isMaker
              ? { reason: dict.txSteps.reasons.makerCannotTake }
              : remainingTakerStake <= 0n
                ? { reason: dict.txSteps.reasons.orderFullyFilled }
                : gateRequired && invitePrecheckError
                  ? { reason: invitePrecheckError }
                  : fillAmountError
                    ? { reason: fillAmountError }
                    : parsedFillAmount === null || parsedFillAmount <= 0n
                      ? { reason: dict.txSteps.reasons.enterValidAmount }
                      : !useNativeWrap &&
                          tokenInfo.balance !== null &&
                          tokenInfo.balance < parsedFillAmount
                        ? {
                            reason: formatShortfallReason({
                              balance: tokenInfo.balance,
                              needed: parsedFillAmount,
                              decimals,
                              symbol: tokenSymbol,
                              dict,
                            }),
                          }
                        : { reason: dict.txSteps.reasons.loadingMetadata };

  const claimDisabledReason: {
    reason: string;
    showSwitch?: boolean;
  } | null = !claimDisabled || pendingAction !== null
    ? null
    : !connected
      ? { reason: dict.txSteps.reasons.connectWallet }
      : mismatch
        ? {
            reason: formatTemplate(dict.txSteps.reasons.wrongNetwork, {
              network: marketChainName,
            }),
            showSwitch: true,
          }
        : !unverifiedContractConfirmed
          ? { reason: dict.txSteps.reasons.securityAckRequired }
          : claimed
            ? { reason: dict.txSteps.reasons.alreadyClaimed }
            : claimPayout <= 0n
              ? { reason: dict.txSteps.reasons.nothingToClaim }
              : !claimRecipientAddress
                ? { reason: dict.txSteps.reasons.invalidRecipient }
                : { reason: dict.txSteps.reasons.loadingMetadata };

  const feedback = <ActionFeedback error={actionError} success={actionSuccess} />;

  const unwrapToggle =
    orderTokenIsWeth9 && nativeRouterAddress ? (
      <ToggleCard
        label={dict.nativeRouter.ethUnwrapLabel}
        checked={unwrapNativeEth}
        onChange={setUnwrapNativeEth}
      />
    ) : null;

  const withdrawCard = canWithdrawUnmatched ? (
    <Card title={dict.order.withdrawUnmatchedAction}>
      <div className="space-y-4">
        <dl className="rounded-xl bg-[var(--surface)] px-4 py-1">
          <DataRow label={dict.order.unmatchedMakerStake}>
            {formatAmount(unmatchedMakerStake)}
          </DataRow>
        </dl>
        <Field
          label={dict.core.claim.recipientLabel}
          hint={dict.core.claim.recipientHint}
          error={withdrawRecipientError}
        >
          <input
            type="text"
            value={withdrawRecipient}
            onChange={(event) =>
              dispatchWithdrawRecipient({ type: "user-input", value: event.target.value })
            }
            spellCheck={false}
            autoComplete="off"
            className={`${INPUT_CLASS} font-mono-tabular`}
          />
        </Field>
        {unwrapToggle}
        <button
          type="button"
          onClick={() => void handleWithdrawUnmatched()}
          disabled={
            writeBlocked || pendingAction !== null || !connected || !withdrawRecipientAddress
          }
          className={SLIP_BUTTON_CLASS}
        >
          {pendingAction === "withdraw-unmatched" ? <Spinner /> : null}
          {dict.order.withdrawUnmatchedAction}
        </button>
      </div>
    </Card>
  ) : null;

  // The CTA precedes the simulator so it stays in view while the slip is sticky.
  const fillSlip = (
    <SlipCard title={dict.uiV2.betSlipTitle}>
      <BinaryOutcomePreview
        labels={sideLabels}
        makerStake={order.totalMakerStake}
        takerStake={order.totalTakerStake}
        formatAmount={formatAmount}
        highlighted={isMaker ? 1 : 2}
      />
      {fillClosePassed ? (
        <InlineAlert tone="warn">{dict.errors.FillingClosed}</InlineAlert>
      ) : null}
      {isMaker ? <InlineAlert tone="plain">{dict.errors.SelfBetForbidden}</InlineAlert> : null}
      <Field
        label={dict.order.fillAmountLabel}
        hint={`${dict.order.minFillAmount}: ${formatAmount(effectiveMinFill)}`}
        error={fillAmountError}
      >
        <input
          type="text"
          inputMode="decimal"
          value={fillAmountInput}
          onChange={(event) => setFillAmountInput(event.target.value)}
          className={`${INPUT_CLASS} py-3! font-mono-tabular text-lg! font-semibold`}
        />
      </Field>
      <div className="grid grid-cols-3 gap-2">
        {quickFills.map(({ label, amount }) => (
          <button
            key={label}
            type="button"
            disabled={
              amount === null || decimals === null || fillClosePassed || pendingAction !== null
            }
            onClick={() => {
              if (amount === null || decimals === null) return;
              setFillAmountInput(formatTokenAmount(amount, decimals));
            }}
            className={SMALL_BUTTON_CLASS}
          >
            {label}
          </button>
        ))}
      </div>
      {orderTokenIsWeth9 ? (
        <ToggleCard
          label={dict.v11.useNativeEthLabel}
          checked={useNativeEth}
          onChange={setUseNativeEth}
          badge={
            nativeRouterVerified ? (
              <StatusPill tone="yes">{dict.nativeRouter.oneTxBadge}</StatusPill>
            ) : null
          }
        />
      ) : nativeRouterVerified &&
        parsedFillAmount !== null &&
        (tokenInfo.allowance ?? 0n) < parsedFillAmount ? (
        <PermitFundingNote />
      ) : null}
      {!useNativeWrap &&
      connected &&
      tokenInfo.balance !== null &&
      parsedFillAmount !== null &&
      tokenInfo.balance < parsedFillAmount &&
      decimals !== null ? (
        <InlineAlert tone="warn">
          {formatTemplate(dict.errors.ERC20InsufficientBalance, {
            sender: connected,
            balance: formatTokenAmount(tokenInfo.balance, decimals),
            needed: formatTokenAmount(parsedFillAmount, decimals),
          })}
        </InlineAlert>
      ) : null}
      {gateRequired && invitePrecheckError ? (
        <InlineAlert tone="warn">{invitePrecheckError}</InlineAlert>
      ) : null}
      <PendingGateHints
        hints={[
          customResolverConfirmed ? null : dict.resolvers.custom.confirmCheckbox,
          unverifiedFeedConfirmed ? null : dict.resolvers.chainlinkPrice.unverifiedFeedCheckbox,
          unverifiedContractConfirmed ? null : dict.wallet.unverifiedContractCheckbox,
        ]}
      />
      {!connected ? (
        <p className="text-sm text-[var(--muted)]">{dict.wallet.connect}</p>
      ) : null}
      {(() => {
        const orderReceipt =
          parsedFillAmount !== null &&
          parsedFillAmount > 0n &&
          parsedFillAmount <= order.totalTakerStake
            ? computeOrderOutcomeReceiptMath({
                fillAmount: parsedFillAmount,
                totalMakerStake: order.totalMakerStake,
                totalTakerStake: order.totalTakerStake,
              })
            : null;
        return orderReceipt ? (
          <OutcomeReceiptPreview
            stake={orderReceipt.stake}
            totalPayoutOnWin={orderReceipt.totalPayoutOnWin}
            refundOnVoid={orderReceipt.refundOnVoid}
            decimals={decimals}
            symbol={tokenSymbol}
            irreversibleNote={dict.outcomeReceipt.orderLockNote}
          />
        ) : null;
      })()}
      <TxStepProgress
        steps={fillTxSteps}
        activeIndex={pendingAction === "fill" ? 0 : null}
      />
      <button
        type="button"
        onClick={() => void handleFill()}
        disabled={fillDisabled}
        className={SLIP_BUTTON_CLASS}
      >
        {pendingAction === "fill" ? <Spinner /> : null}
        {pendingAction === "fill" ? dict.common.loading : dict.order.fillAction}
      </button>
      <ActionReasonHint
        reason={fillDisabledReason?.reason}
        actionLabel={
          fillDisabledReason?.showSwitch && marketChain
            ? dict.wallet.networkMismatchAction
            : undefined
        }
        onAction={
          fillDisabledReason?.showSwitch && marketChain
            ? () => void handleSwitchNetwork()
            : undefined
        }
        actionDisabled={switchingChain}
      />
      {parsedFillAmount !== null &&
      parsedFillAmount > 0n &&
      parsedFillAmount <= order.totalTakerStake ? (
        <SlippageSimulatorCard
          mode="order"
          decimals={decimals}
          symbol={tokenSymbol}
          fillAmount={parsedFillAmount}
          totalMakerStake={order.totalMakerStake}
          totalTakerStake={order.totalTakerStake}
          title={dict.order.impliedOdds}
        />
      ) : (
        <p className="text-xs leading-relaxed text-[var(--muted)]">{dict.order.zeroDustNote}</p>
      )}
    </SlipCard>
  );

  const activeSlip = isOpen ? (
    <div id="market-slip" className="scroll-mt-24 space-y-6">
      {feedback}

      {/* Makers cannot fill their own order, so their actions come first. */}
      {canCancel ? (
        <Card title={dict.order.cancelAction}>
          <div className="space-y-4">
            <Field
              label={dict.core.cancel.recipientLabel}
              hint={dict.core.cancel.recipientHint}
              error={cancelRecipientError}
            >
              <input
                type="text"
                value={cancelRecipient}
                onChange={(event) =>
                  dispatchCancelRecipient({ type: "user-input", value: event.target.value })
                }
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            {unwrapToggle}
            <button
              type="button"
              onClick={() => void handleCancel()}
              disabled={
                writeBlocked || pendingAction !== null || !connected || !cancelRecipientAddress
              }
              className={SLIP_BUTTON_CLASS}
            >
              {pendingAction === "cancel" ? <Spinner /> : null}
              {dict.order.cancelAction}
            </button>
          </div>
        </Card>
      ) : null}

      {withdrawCard}

      {fillSlip}

      {connected && userFill > 0n ? (
        <Card title={dict.portfolio.activePositions}>
          <dl>
            <DataRow label={dict.order.fillAmountLabel}>{formatAmount(userFill)}</DataRow>
            <DataRow label={dict.order.matchedMakerStake}>
              {formatAmount(userMatchedMaker)}
            </DataRow>
          </dl>
        </Card>
      ) : null}
    </div>
  ) : null;

  const payoutRows = [
    ...(makerPayout && makerPayout.unmatchedComponent > 0n
      ? [
          {
            label: dict.order.unmatchedMakerStake,
            value: formatAmount(makerPayout.unmatchedComponent),
          },
        ]
      : []),
    ...(userFill > 0n
      ? [
          { label: dict.order.fillAmountLabel, value: formatAmount(userFill) },
          { label: dict.order.matchedMakerStake, value: formatAmount(userMatchedMaker) },
        ]
      : []),
  ];

  const postResolutionSlip = isResolved ? (
    <div id="market-claim" className="scroll-mt-24 space-y-6">
      <SlipCard title={dict.uiV2.settlementSlipTitle}>
      {feedback}
      <SettlementSummary
        outcome={describeBinaryWinner(order.finalOutcome, finalOutcomeLabel, sideLabels, dict)}
        isVoid={order.finalOutcome === 0}
        payoutLabel={dict.pool.claim.payoutLabel}
        payout={connected ? formatAmount(claimPayout) : null}
        rows={payoutRows}
      />
      {claimed ? <InlineAlert tone="plain">{dict.errors.AlreadyClaimed}</InlineAlert> : null}
      {connected && !claimed && claimPayout === 0n ? (
        <InlineAlert tone="plain">{dict.errors.NothingToClaim}</InlineAlert>
      ) : null}
      <Field
        label={dict.core.claim.recipientLabel}
        hint={dict.core.claim.recipientHint}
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
      {unwrapToggle}
      {!connected ? (
        <p className="text-sm text-[var(--muted)]">{dict.wallet.connect}</p>
      ) : null}
        <button
          type="button"
          onClick={() => void handleClaim()}
          disabled={claimDisabled}
          className={SLIP_BUTTON_CLASS}
        >
          {pendingAction === "claim" ? <Spinner /> : null}
          {dict.order.claimAction}
        </button>
        <ActionReasonHint
          reason={claimDisabledReason?.reason}
          actionLabel={
            claimDisabledReason?.showSwitch && marketChain
              ? dict.wallet.networkMismatchAction
              : undefined
          }
          onAction={
            claimDisabledReason?.showSwitch && marketChain
              ? () => void handleSwitchNetwork()
              : undefined
          }
          actionDisabled={switchingChain}
        />
      </SlipCard>
    </div>
  ) : null;

  const preCloseOpen = isOpen && chainNow !== null && chainNow < order.fillCloseTime;
  const isWitnessOrArbiter =
    isAddressInList(connected, multisigConfig?.witnesses) ||
    isAddressInList(connected, optimisticConfig?.arbiters);
  const canResolveNowForBanner =
    canResolveNow &&
    (multisigConfig
      ? multisigConfig.allowEarlyResolve || (chainNow !== null && chainNow >= order.expiry)
      : optimisticConfig
        ? optimisticConfig.allowEarlyPropose || (chainNow !== null && chainNow >= order.expiry)
        : chainlinkConfig
          ? chainlinkConfig.mode === PRICE_MODE.TOUCH_GTE ||
            chainlinkConfig.mode === PRICE_MODE.TOUCH_LTE ||
            (chainNow !== null && chainNow >= order.expiry)
          : chainNow !== null && chainNow >= order.expiry);

  const proofStudio =
    canResolveNow && classification !== "optimistic-bond" ? (
      classification === "social-multisig" && multisigConfig ? (
        <WitnessVoteStudio
          kind="order"
          chainId={market.chainId}
          coreAddress={market.contract}
          resolverAddress={order.resolver}
          marketId={market.id}
          numOutcomes={2}
          outcomeLabels={activeOutcomeLabels}
          expiry={order.expiry}
          resolveDeadline={order.resolveDeadline}
          chainNow={chainNow}
          multisigConfig={multisigConfig}
          writeDisabled={!unverifiedContractConfirmed || mismatch}
          onResolved={refreshAfterTx}
        />
      ) : classification === "chainlink-price" && chainlinkConfig ? (
        <ChainlinkProofStudio
          kind="order"
          chainId={market.chainId}
          coreAddress={market.contract}
          marketId={market.id}
          expiry={order.expiry}
          resolveDeadline={order.resolveDeadline}
          observationStart={order.fillCloseTime}
          chainNow={chainNow}
          chainlinkConfig={chainlinkConfig}
          feedDecimals={feedDecimals}
          feedSymbol={feedSymbol}
          writeDisabled={!unverifiedContractConfirmed || mismatch}
          onResolved={refreshAfterTx}
        />
      ) : classification === "custom-unknown" ? (
        <InlineAlert tone="warn">
          {formatTemplate(dict.resolvers.custom.unverifiedDescription, {
            address: order.resolver,
          })}
        </InlineAlert>
      ) : (
        <InlineAlert tone="strong">{dict.common.invalidInput}</InlineAlert>
      )
    ) : null;

  // Stays mounted after RESOLVED so bonds can still be claimed and unwrapped.
  const bondStudio =
    classification === "optimistic-bond" && optimisticConfig && (isOpen || isResolved) ? (
      <OptimisticBondStudio
        kind="order"
        chainId={market.chainId}
        coreAddress={market.contract}
        resolverAddress={order.resolver}
        marketId={market.id}
        marketStatus={isResolved ? "RESOLVED" : "OPEN"}
        tokenAddress={order.token}
        tokenDecimals={decimals}
        tokenSymbol={tokenSymbol}
        numOutcomes={2}
        outcomeLabels={activeOutcomeLabels}
        observationStart={order.fillCloseTime}
        expiry={order.expiry}
        resolveDeadline={order.resolveDeadline}
        chainNow={chainNow}
        optimisticConfig={optimisticConfig}
        marketReadyForProposal={isOpen ? order.filledTakerStake > 0n : true}
        writeDisabled={!unverifiedContractConfirmed || mismatch}
        onUpdated={refreshAfterTx}
      />
    ) : null;

  const hero = (
    <>
      <MarketDetailTopBar
        title={dict.order.detailTitle}
        marketLabel={marketLabel}
        syncStatus={syncStatus}
      >
        <StatusPill tone={statusTone}>{statusLabel}</StatusPill>
        <StatusPill tone={unverifiedMarketContract ? "no" : "neutral"}>
          {unverifiedMarketContract
            ? dict.wallet.unverifiedContractBadge
            : classificationLabel(classification, dict)}
        </StatusPill>
        <NotifyBell market={market} />
      </MarketDetailTopBar>

      {mismatch ? networkAlert : null}
      {activeSlip || postResolutionSlip ? null : feedback}

      {unverifiedMarketContract ? (
        <SecurityGateCard
          tone="no"
          title={dict.wallet.unverifiedContractTitle}
          description={dict.wallet.unverifiedContractDescription}
          acknowledged={unverifiedContractAck}
          onAcknowledge={setUnverifiedContractAck}
          acknowledgeLabel={dict.wallet.unverifiedContractCheckbox}
        >
          <DataRow label={dict.common.contractAddress}>{market.contract}</DataRow>
          <DataRow label={dict.wallet.unverifiedContractCanonicalLabel}>
            {marketDeployment.contracts?.order ?? dict.wallet.unverifiedContractNoCanonical}
          </DataRow>
        </SecurityGateCard>
      ) : null}

      {classification === "custom-unknown" ? (
        <SecurityGateCard
          tone="warn"
          title={dict.resolvers.custom.unverifiedTitle}
          description={formatTemplate(dict.resolvers.custom.unverifiedDescription, {
            address: order.resolver,
          })}
          acknowledged={customResolverAck}
          onAcknowledge={setCustomResolverAck}
          acknowledgeLabel={dict.resolvers.custom.confirmCheckbox}
        />
      ) : null}

      {chainlinkConfig && feedUnverified ? (
        <SecurityGateCard
          tone="warn"
          title={dict.resolvers.chainlinkPrice.unverifiedFeedTitle}
          description={dict.resolvers.chainlinkPrice.unverifiedFeedDescription}
          acknowledged={unverifiedFeedAck}
          onAcknowledge={setUnverifiedFeedAck}
          acknowledgeLabel={dict.resolvers.chainlinkPrice.unverifiedFeedCheckbox}
        >
          <DataRow label={dict.resolvers.chainlinkPrice.feedAddressLabel}>
            {chainlinkConfig.priceFeed}
          </DataRow>
        </SecurityGateCard>
      ) : null}

      {touchWindowActive && chainlinkConfig && chainNow !== null ? (
        <ChallengeCountdownBanner
          variant="touch"
          now={chainNow}
          expiry={order.expiry}
          touchChallengeWindow={chainlinkConfig.touchChallengeWindow}
          actionHref="#resolve"
        />
      ) : null}

      <PostCreationCard
        marketKey={buildPostCreationEvmKey(market.chainId, "order", market.contract, market.id)}
        shareQuery={canonicalQuery}
      />

      <RoleContextBanner
        input={{
          kind: "order",
          status: stage,
          connected: connected !== null,
          isMaker,
          isParticipant: userFill > 0n,
          isInvitedBettor:
            gateRequired &&
            (invitePrecheckError === null || sameAddress(connected, market.inviteBettor)),
          isWitnessOrArbiter,
          isVoidOutcome: isResolved && order.finalOutcome === 0,
          alreadyClaimed: claimed,
          claimablePayout: claimPayout,
          entryOpen: isOpen && !fillClosePassed && remainingTakerStake > 0n,
          canResolveNow: canResolveNowForBanner,
          canTimeoutVoid,
          payoutDisplay: isResolved ? formatAmount(claimPayout) : null,
        }}
      />
    </>
  );

  const main = (
    <>
      <MarketHeroCard
        potLabel={dict.uiV2.totalPotLabel}
        pot={formatOrderPotLabel(
          order,
          isOpen && !fillClosePassed,
          (amount) => (decimals !== null ? formatTokenAmount(amount, decimals) : amount.toString()),
          tokenSymbol,
        )}
        stage={stage}
        chainNow={chainNow}
        closeTime={order.fillCloseTime}
        expiry={order.expiry}
        odds={{
          sideAStake: order.totalMakerStake,
          sideBStake: order.totalTakerStake,
          sideALabel: sideLabels[0],
          sideBLabel: sideLabels[1],
          winningOutcome: isResolved ? order.finalOutcome : null,
          fillRatioBps: Number(filledProgressBps),
        }}
        tiles={[
          {
            label: dict.order.matchedMakerStake,
            value: `${formatAmount(order.matchedMakerStake)} / ${formatAmount(order.totalMakerStake)}`,
          },
          {
            label: dict.order.filledTakerStake,
            value: `${formatAmount(order.filledTakerStake)} / ${formatAmount(order.totalTakerStake)}`,
          },
          { label: dict.order.fillCloseTime, value: formatUtcTimestamp(order.fillCloseTime) },
          { label: dict.order.expiryLabel, value: formatUtcTimestamp(order.expiry) },
        ]}
      />

      <TermsVerificationCard
        termsHash={order.termsHash}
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

      {proofStudio || bondStudio ? (
        <div id="resolve" className="scroll-mt-28">
          <ResolutionRulesDisclosure collapsed={preCloseOpen}>
            {proofStudio}
            {bondStudio}
          </ResolutionRulesDisclosure>
        </div>
      ) : null}

      {/* After the studio: its unwrap toggle must stay the first one in the DOM. */}
      {isResolved ? withdrawCard : null}

      {canVoidUnmatched ? (
        <Card title={dict.order.voidUnmatchedAction}>
          <button
            type="button"
            onClick={() => void handleVoidUnmatched()}
            disabled={writeBlocked || pendingAction !== null || !connected}
            className={PRIMARY_BUTTON_CLASS}
          >
            {pendingAction === "void-unmatched" ? <Spinner /> : null}
            {dict.order.voidUnmatchedAction}
          </button>
        </Card>
      ) : null}

      {canTimeoutVoid ? (
        <div id="market-timeout" className="scroll-mt-24">
          <Card title={dict.order.timeoutVoidAction}>
            <button
              type="button"
              onClick={() => void handleTimeoutVoid()}
              disabled={writeBlocked || pendingAction !== null || !connected}
              className={PRIMARY_BUTTON_CLASS}
            >
              {pendingAction === "timeout-void" ? <Spinner /> : null}
              {dict.order.timeoutVoidAction}
            </button>
          </Card>
        </div>
      ) : null}

      {isOpen && gateRequired ? (
        <Card title={dict.order.inviteTitle} description={dict.order.inviteDescription}>
          <div className="space-y-4">
            {isGateSigner ? (
              <div className="space-y-4">
                <p className="text-sm">{dict.order.inviteRequiredNotice}</p>
                <DataRow label={dict.order.gateSignerLabel}>{order.gateSigner}</DataRow>
                <Field label={dict.order.inviteFillerLabel}>
                  <input
                    type="text"
                    value={inviteFillerInput}
                    onChange={(event) => setInviteFillerInput(event.target.value)}
                    spellCheck={false}
                    autoComplete="off"
                    className={`${INPUT_CLASS} font-mono-tabular`}
                  />
                </Field>
                <DeadlineInput
                  label={dict.order.inviteDeadlineLabel}
                  value={inviteDeadlineLocal}
                  onChange={setInviteDeadlineLocal}
                />
                <UndeployedSmartWalletAlert chainId={market.chainId} />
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
                    {dict.order.inviteSignAction}
                  </button>
                </div>
                <Field label={dict.order.inviteSignatureLabel}>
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
                      label={dict.common.copy}
                      className={SECONDARY_BUTTON_CLASS}
                    />
                  ) : null}
                  {signedTicketJson ? (
                    <CopyButton
                      value={signedTicketJson}
                      label={dict.order.inviteTicketLabel}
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
                        !parsedInviteFiller ||
                        inviteDeadlineTsForSign === null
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
                  <div className="space-y-4">
                    <p className="text-xs font-medium text-[var(--muted)]">
                      {dict.nav.joinByLink}
                    </p>
                    <p className="break-all rounded-xl border border-dashed border-[var(--border)] bg-[var(--surface)] px-3.5 py-3 font-mono-tabular text-xs">
                      {inviteLink}
                    </p>
                    <CopyButton
                      value={inviteLink}
                      label={dict.common.copy}
                      className={PRIMARY_BUTTON_CLASS}
                    />
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="space-y-4">
                <p className="text-sm">{dict.order.inviteRequiredNotice}</p>
                <Field label={dict.order.inviteFillerLabel}>
                  <input
                    type="text"
                    value={bettorInviteBettor}
                    onChange={(event) => setBettorInviteBettor(event.target.value)}
                    spellCheck={false}
                    autoComplete="off"
                    className={`${INPUT_CLASS} font-mono-tabular`}
                  />
                </Field>
                <Field label={dict.order.inviteDeadlineLabel}>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={bettorInviteDeadline}
                    onChange={(event) => setBettorInviteDeadline(event.target.value)}
                    className={`${INPUT_CLASS} font-mono-tabular`}
                  />
                </Field>
                <Field label={dict.order.inviteSignatureLabel}>
                  <textarea
                    value={bettorInviteSig}
                    onChange={(event) => setBettorInviteSig(event.target.value)}
                    rows={2}
                    spellCheck={false}
                    className={`${INPUT_CLASS} font-mono-tabular`}
                  />
                </Field>
                <Field
                  label={dict.order.inviteTicketLabel}
                  error={inviteImportError ?? undefined}
                >
                  <textarea
                    value={inviteTicketInput}
                    onChange={(event) => setInviteTicketInput(event.target.value)}
                    rows={3}
                    spellCheck={false}
                    className={`${INPUT_CLASS} font-mono-tabular`}
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleImportInviteTicket()}
                    disabled={!inviteTicketInput.trim() || !publicClient}
                    className={SECONDARY_BUTTON_CLASS}
                  >
                    {dict.order.inviteImportAction}
                  </button>
                  {companionUrl ? (
                    <button
                      type="button"
                      onClick={() => void handleFetchInvites()}
                      disabled={relayBusy !== null || !connected || !publicClient}
                      className={SECONDARY_BUTTON_CLASS}
                    >
                      {relayBusy === "fetch" ? <Spinner /> : null}
                      {dict.v11.fetchFromRelayAction}
                    </button>
                  ) : null}
                </div>
                {relayMessage ? (
                  <InlineAlert tone="plain">{relayMessage}</InlineAlert>
                ) : null}
                {invitePrecheckError ? (
                  <InlineAlert tone="plain">{invitePrecheckError}</InlineAlert>
                ) : null}
              </div>
            )}
          </div>
        </Card>
      ) : null}

      {chainlinkConfig ? (
        <ResolutionRulesDisclosure collapsed={preCloseOpen}>
          <Card
            title={dict.resolvers.chainlinkPrice.title}
            badge={
              feedClassification ? (
                <StatusPill tone={feedClassification.verified ? "yes" : "warn"}>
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
                {chainlinkConfig.priceFeed}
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
              {chainlinkDerivedLabels ? (
                <>
                  <DataRow label={dict.core.outcomeLabels.MAKER_WINS}>
                    {chainlinkDerivedLabels.outcome1}
                  </DataRow>
                  <DataRow label={dict.core.outcomeLabels.TAKER_WINS}>
                    {chainlinkDerivedLabels.outcome2}
                  </DataRow>
                </>
              ) : null}
            </dl>
          </Card>
        </ResolutionRulesDisclosure>
      ) : null}

      <div id="market-share" className="scroll-mt-24">
        <ShareLinkCard query={canonicalQuery} companionUrl={companionUrl} syncStatus={syncStatus} />
      </div>

      <Card title={dict.uiV2.technicalProvenanceTitle}>
        <dl>
          <DataRow label={dict.common.contractAddress}>{market.contract}</DataRow>
          <DataRow label={dict.order.makerLabel}>{order.maker}</DataRow>
          <DataRow label={dict.order.tokenLabel}>
            {tokenSymbol && decimals !== null ? `${tokenSymbol} · ${order.token}` : order.token}
          </DataRow>
          <DataRow label={dict.common.resolver}>
            <span className="block">{order.resolver}</span>
            <span className="block font-sans text-xs text-[var(--muted)]">
              {unverifiedMarketContract
                ? dict.wallet.unverifiedContractBadge
                : classificationLabel(classification, dict)}
            </span>
          </DataRow>
          <DataRow label={dict.order.gateSignerLabel}>
            {gateRequired ? order.gateSigner : dict.common.none}
          </DataRow>
          <DataRow label={dict.order.totalMakerStake}>
            {formatAmount(order.totalMakerStake)}
          </DataRow>
          <DataRow label={dict.order.totalTakerStake}>
            {formatAmount(order.totalTakerStake)}
          </DataRow>
          <DataRow label={dict.order.filledProgress}>
            {`${formatAmount(order.filledTakerStake)} / ${formatAmount(order.totalTakerStake)} · ${formatBpsPercent(filledProgressBps)}`}
          </DataRow>
          <DataRow label={dict.order.matchedMakerStake}>
            {formatAmount(order.matchedMakerStake)}
          </DataRow>
          <DataRow label={dict.order.unmatchedMakerStake}>
            {formatAmount(unmatchedMakerStake)}
          </DataRow>
          <DataRow label="unmatchedWithdrawn">
            {order.unmatchedWithdrawn ? "true" : "false"}
          </DataRow>
          <DataRow label="fillerCount">{order.fillerCount.toString()}</DataRow>
          <DataRow label={dict.order.minFillAmount}>{formatAmount(order.minFillAmount)}</DataRow>
          <DataRow label={dict.order.maxFillPerUser}>
            {order.maxFillPerUser === 0n ? dict.common.none : formatAmount(order.maxFillPerUser)}
          </DataRow>
          <DataRow label={dict.order.fillCloseTime}>
            {`${formatUtcTimestamp(order.fillCloseTime)} · ${order.fillCloseTime.toString()}`}
          </DataRow>
          <DataRow label={dict.order.expiryLabel}>
            {`${formatUtcTimestamp(order.expiry)} · ${order.expiry.toString()}`}
          </DataRow>
          <DataRow label={dict.order.resolveDeadlineLabel}>
            {`${formatUtcTimestamp(order.resolveDeadline)} · ${order.resolveDeadline.toString()}`}
          </DataRow>
        </dl>
      </Card>
    </>
  );

  return (
    <StickyBetSlipLayout
      hero={hero}
      activeSlip={activeSlip}
      main={main}
      postResolutionSlip={postResolutionSlip}
    />
  );
}
