"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { useAccount, usePublicClient, useSwitchChain, useWalletClient } from "wagmi";
import { zeroAddress } from "viem";

import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { getSupportedChain } from "../config/chains";
import {
  classifyResolver,
  resolveDeployment,
  type ResolverClassification,
} from "../config/deployments";
import { formatTemplate } from "../i18n";
import {
  buildMutualResolveTypedData,
  decodeChainlinkConfig,
  decodeMultisigConfig,
  deriveChainlinkOutcomeLabels,
  formatTokenAmount,
  inspectAndUnwrapSignature,
  marketStorageKey,
  verifyTermsPayload,
  type MultisigConfig,
  type ParsedMarketQuery,
} from "../lib";
import { decodeOpenBetError } from "../lib/errors";
import {
  useChainTimestamp,
  useDeploymentOverride,
  useI18n,
} from "./Providers";
import {
  useChainlinkFeed,
  useCoreBet,
  useCoreClaimed,
  useTokenInfo,
} from "./hooks";
import {
  formatUtcTimestamp,
  parseAddressField,
  parseDateTimeLocalToTimestamp,
  parseSignatureHex,
  timestampToDateTimeLocal,
} from "./guards";
import { ensureErc20Allowance, isContractDeployed, waitForSuccessfulReceipt } from "./tx";
import { ChainlinkProofStudio } from "./ChainlinkProofStudio";
import { WitnessVoteStudio } from "./WitnessVoteStudio";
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

const STATUS_KEYS = ["NONE", "OPEN", "LOCKED", "CANCELLED", "RESOLVED"] as const;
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
  return dict.resolvers.custom.warningBadge;
}

export function CoreBetDetail({ market }: { market: ParsedMarketQuery }) {
  const { dict } = useI18n();
  const {
    activeChainId,
    resolvedDeployment,
    overrides,
  } = useDeploymentOverride();
  const { chainNow, refreshChainTimestamp } = useChainTimestamp(activeChainId);
  const { address } = useAccount();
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
  const mismatch = market.chainId !== activeChainId;
  const connected = address ? parseAddressField(address) : null;

  const { bet, isLoading: betLoading, isError: betError, refresh: refreshBet } = useCoreBet(
    market.chainId,
    supportedChain ? market.contract : null,
    market.id,
  );

  const {
    claimed,
    refresh: refreshClaimed,
  } = useCoreClaimed(
    market.chainId,
    supportedChain ? market.contract : null,
    market.id,
    connected,
  );

  const tokenInfo = useTokenInfo(
    bet?.token ?? null,
    connected ?? undefined,
    market.contract,
    market.chainId,
  );

  const [cachedPayload, setCachedPayload] = useState<string | null>(null);
  const [userPayload, setUserPayload] = useState("");
  const [customResolverAck, setCustomResolverAck] = useState(false);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [cancelRecipient, setCancelRecipient] = useState("");
  const [claimRecipient, setClaimRecipient] = useState("");

  const [mutualOutcome, setMutualOutcome] = useState(1);
  const [mutualDeadline, setMutualDeadline] = useState("");
  const [makerSig, setMakerSig] = useState("");
  const [takerSig, setTakerSig] = useState("");
  const [mutualSigning, setMutualSigning] = useState<"maker" | "taker" | null>(null);
  const [mutualErc6492, setMutualErc6492] = useState(false);
  const mutualDeadlineInit = useRef(false);

  useEffect(() => {
    setCachedPayload(null);
    setUserPayload("");
    setCustomResolverAck(false);
    setActionError(null);
    setActionSuccess(null);
    setCancelRecipient(connected ?? "");
    setClaimRecipient(connected ?? "");
    setMakerSig("");
    setTakerSig("");
    setMutualErc6492(false);
    try {
      const stored = window.localStorage.getItem(marketStorageKey(market));
      if (stored) setCachedPayload(stored);
    } catch {
      setCachedPayload(null);
    }
    // Reset only when the identity of the market changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [market.chainId, market.kind, market.contract, market.id]);

  useEffect(() => {
    setCancelRecipient(connected ?? "");
    setClaimRecipient(connected ?? "");
  }, [connected]);

  useEffect(() => {
    if (chainNow === null || mutualDeadlineInit.current) return;
    mutualDeadlineInit.current = true;
    const defaultDeadline = timestampToDateTimeLocal(chainNow + 3600n);
    setMutualDeadline((previous) => (previous === "" ? defaultDeadline : previous));
  }, [chainNow]);

  const rawUrlPayload = market.payload ?? null;
  const typedPayload = userPayload.trim() !== "" ? userPayload.trim() : null;
  const effectivePayload = rawUrlPayload ?? typedPayload ?? cachedPayload;
  const termsVerification = useMemo(
    () =>
      bet
        ? verifyTermsPayload(effectivePayload, bet.termsHash)
        : { status: "missing-payload" as const, envelope: null },
    [bet, effectivePayload],
  );

  const termsStatusLabel =
    termsVerification.status === "verified"
      ? dict.terms.verificationStates.verified
      : termsVerification.status === "mismatch"
        ? dict.terms.verificationStates.mismatch
        : termsVerification.status === "uncommitted"
          ? dict.terms.verificationStates.uncommitted
          : dict.terms.verificationStates.missingPayload;
  const termsStatusDescription =
    termsVerification.status === "verified"
      ? dict.terms.verificationDescriptions.verified
      : termsVerification.status === "mismatch"
        ? dict.terms.verificationDescriptions.mismatch
        : termsVerification.status === "uncommitted"
          ? dict.terms.verificationDescriptions.uncommitted
          : dict.terms.verificationDescriptions.missingPayload;

  const classification: ResolverClassification = bet
    ? classifyResolver(bet.resolver, marketDeployment)
    : "custom-unknown";

  const multisigConfig: MultisigConfig | null = useMemo(() => {
    if (!bet || classification !== "social-multisig") return null;
    try {
      return decodeMultisigConfig(bet.resolverData);
    } catch {
      return null;
    }
  }, [bet, classification]);

  const chainlinkConfig = useMemo(() => {
    if (!bet || classification !== "chainlink-price") return null;
    try {
      return decodeChainlinkConfig(bet.resolverData);
    } catch {
      return null;
    }
  }, [bet, classification]);

  const feed = useChainlinkFeed(chainlinkConfig?.priceFeed ?? null, market.chainId);

  const chainlinkDerivedLabels = useMemo(() => {
    if (!chainlinkConfig || feed.decimals === null) return null;
    try {
      return deriveChainlinkOutcomeLabels(
        chainlinkConfig,
        feed.decimals,
        feed.symbol || feed.description,
        dict,
      );
    } catch {
      return null;
    }
  }, [chainlinkConfig, feed.decimals, feed.symbol, feed.description, dict]);

  const writeBlocked = mismatch || !supportedChain || chainNow === null;

  const refreshAfterTx = async () => {
    refreshBet();
    refreshClaimed();
    tokenInfo.refresh();
    await refreshChainTimestamp();
  };

  const handleSwitchNetwork = async () => {
    if (!marketChain) return;
    setActionError(null);
    try {
      await switchChainAsync({ chainId: marketChain.id });
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    }
  };

  if (!supportedChain) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight">{dict.core.detailTitle}</h1>
        <InlineAlert tone="strong">{dict.wallet.unsupportedChain}</InlineAlert>
      </div>
    );
  }

  if (betLoading && !bet) {
    return (
      <div className="flex items-center gap-2 text-sm text-[var(--muted)]">
        <Spinner />
        {dict.common.loading}
      </div>
    );
  }

  if (betError || !bet || bet.maker === zeroAddress) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight">{dict.core.detailTitle}</h1>
        <InlineAlert tone="plain">{dict.common.notFound}</InlineAlert>
        {mismatch ? (
          <InlineAlert tone="strong" title={dict.wallet.switchNetwork}>
            <p>
              {formatTemplate(dict.wallet.networkMismatchDescription, {
                chain: marketChain?.name ?? `#${market.chainId}`,
              })}
            </p>
            <button
              type="button"
              disabled={switchingChain}
              onClick={() => void handleSwitchNetwork()}
              className="mt-2 border border-[var(--accent-fg)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--accent-fg)] hover:text-[var(--accent)]"
            >
              {dict.wallet.networkMismatchAction}
            </button>
          </InlineAlert>
        ) : null}
      </div>
    );
  }

  const statusKey = STATUS_KEYS[bet.status] ?? "NONE";
  const statusLabel = dict.core.status[statusKey] ?? dict.common.unknown;
  const finalOutcomeLabel =
    bet.finalOutcome === 0
      ? dict.core.outcomeLabels.VOID
      : bet.finalOutcome === 1
        ? dict.core.outcomeLabels.MAKER_WINS
        : bet.finalOutcome === 2
          ? dict.core.outcomeLabels.TAKER_WINS
          : dict.common.none;

  const decimals = tokenInfo.decimals;
  const tokenSymbol = tokenInfo.symbol ?? "";
  const formatStake = (amount: bigint): string =>
    decimals !== null
      ? `${formatTokenAmount(amount, decimals)} ${tokenSymbol}`.trim()
      : amount.toString();

  const isMaker = sameAddress(connected, bet.maker);
  const isTaker = sameAddress(connected, bet.taker);
  const isOpen = bet.status === 1;
  const isLocked = bet.status === 2;
  const isResolved = bet.status === 4;

  const acceptDeadlinePassed = chainNow !== null && chainNow > bet.acceptDeadline;
  const designatedMismatch =
    bet.taker !== zeroAddress && connected !== null && !sameAddress(connected, bet.taker);
  const customResolverConfirmed =
    classification !== "custom-unknown" || customResolverAck;

  const cancelRecipientAddress = parseAddressField(cancelRecipient);
  const cancelRecipientError =
    cancelRecipient.trim() !== "" && !cancelRecipientAddress ? dict.common.invalidInput : null;

  const claimRecipientAddress = parseAddressField(claimRecipient);
  const claimRecipientError =
    claimRecipient.trim() !== "" && !claimRecipientAddress ? dict.common.invalidInput : null;

  let claimPayout: bigint | null = null;
  if (connected) {
    if (bet.finalOutcome === 0) {
      if (sameAddress(connected, bet.maker)) claimPayout = bet.makerStake;
      else if (sameAddress(connected, bet.taker)) claimPayout = bet.takerStake;
      else claimPayout = 0n;
    } else if (bet.finalOutcome === 1) {
      claimPayout = sameAddress(connected, bet.maker) ? bet.makerStake + bet.takerStake : 0n;
    } else if (bet.finalOutcome === 2) {
      claimPayout = sameAddress(connected, bet.taker) ? bet.makerStake + bet.takerStake : 0n;
    }
  }

  const handleCancel = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || !cancelRecipientAddress) return;
    if (writeBlocked) return;
    setPendingAction("cancel");
    try {
      const hash = await walletClient.writeContract({
        account: connected,
        address: market.contract,
        abi: OpenBetCoreABI,
        functionName: "cancelBet",
        args: [market.id, cancelRecipientAddress],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshAfterTx();
      setActionSuccess(dict.core.cancel.success);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleAccept = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient) return;
    if (writeBlocked) return;
    if (customResolverConfirmed === false) return;
    setPendingAction("accept");
    try {
      await ensureErc20Allowance({
        walletClient,
        publicClient,
        token: bet.token,
        spender: market.contract,
        owner: connected,
        currentAllowance: tokenInfo.allowance ?? 0n,
        needed: bet.takerStake,
      });
      const hash = await walletClient.writeContract({
        account: connected,
        address: market.contract,
        abi: OpenBetCoreABI,
        functionName: "acceptBet",
        args: [market.id],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshAfterTx();
      setActionSuccess(dict.core.accept.success);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const mutualDeadlineTs = parseDateTimeLocalToTimestamp(mutualDeadline);
  const mutualDeadlineExpired =
    chainNow !== null && mutualDeadlineTs !== null && chainNow > mutualDeadlineTs;
  const makerSigValid = parseSignatureHex(makerSig) !== null;
  const takerSigValid = parseSignatureHex(takerSig) !== null;
  const canSubmitMutual =
    connected !== null &&
    walletClient !== undefined &&
    publicClient !== undefined &&
    !writeBlocked &&
    !pendingAction &&
    mutualDeadlineTs !== null &&
    !mutualDeadlineExpired &&
    makerSigValid &&
    takerSigValid &&
    chainNow !== null;

  const handleSignMutual = async (role: "maker" | "taker") => {
    setActionError(null);
    setMutualErc6492(false);
    if (!connected || !walletClient || !publicClient) {
      setActionError(dict.wallet.connect);
      return;
    }
    if (mutualDeadlineTs === null) {
      setActionError(dict.common.invalidInput);
      return;
    }
    if (role === "maker" && !isMaker) {
      setActionError(dict.errors.UnauthorizedCaller);
      return;
    }
    if (role === "taker" && !isTaker) {
      setActionError(dict.errors.UnauthorizedCaller);
      return;
    }
    setMutualSigning(role);
    try {
      const typed = buildMutualResolveTypedData({
        chainId: market.chainId,
        coreAddress: market.contract,
        betId: market.id,
        outcome: mutualOutcome,
        deadline: mutualDeadlineTs,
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
        setMutualErc6492(true);
        return;
      }
      if (role === "maker") setMakerSig(inspected.unwrappedSignature);
      else setTakerSig(inspected.unwrappedSignature);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setMutualSigning(null);
    }
  };

  const handleMutualSubmit = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!canSubmitMutual || !connected || !walletClient || !publicClient) return;
    const makerSignature = parseSignatureHex(makerSig);
    const takerSignature = parseSignatureHex(takerSig);
    if (!makerSignature || !takerSignature || mutualDeadlineTs === null) return;
    setPendingAction("mutual");
    try {
      const hash = await walletClient.writeContract({
        account: connected,
        address: market.contract,
        abi: OpenBetCoreABI,
        functionName: "mutualResolve",
        args: [market.id, mutualOutcome, mutualDeadlineTs, makerSignature, takerSignature],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshAfterTx();
      setActionSuccess(dict.core.mutualResolve.success);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleTimeoutVoid = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || writeBlocked) return;
    setPendingAction("timeout");
    try {
      const hash = await walletClient.writeContract({
        account: connected,
        address: market.contract,
        abi: OpenBetCoreABI,
        functionName: "triggerTimeoutVoid",
        args: [market.id],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshAfterTx();
      setActionSuccess(dict.core.timeoutVoid.success);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleClaim = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || !claimRecipientAddress) return;
    if (writeBlocked) return;
    setPendingAction("claim");
    try {
      const hash = await walletClient.writeContract({
        account: connected,
        address: market.contract,
        abi: OpenBetCoreABI,
        functionName: "claim",
        args: [market.id, claimRecipientAddress],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshAfterTx();
      setActionSuccess(dict.core.claim.success);
    } catch (error) {
      setActionError(decodeOpenBetError(error, "core", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const acceptDisabled =
    !connected ||
    !walletClient ||
    !publicClient ||
    writeBlocked ||
    pendingAction !== null ||
    acceptDeadlinePassed ||
    isMaker ||
    designatedMismatch ||
    !customResolverConfirmed ||
    tokenInfo.balance === null ||
    tokenInfo.balance < bet.takerStake ||
    tokenInfo.isError;

  const cancelDisabled =
    !connected ||
    !walletClient ||
    !publicClient ||
    writeBlocked ||
    pendingAction !== null ||
    !cancelRecipientAddress;

  const claimDisabled =
    !connected ||
    !walletClient ||
    !publicClient ||
    writeBlocked ||
    pendingAction !== null ||
    claimed ||
    claimPayout === null ||
    claimPayout <= 0n ||
    !claimRecipientAddress;

  const activeOutcomeLabels = [
    dict.core.outcomeLabels.VOID,
    dict.core.outcomeLabels.MAKER_WINS,
    dict.core.outcomeLabels.TAKER_WINS,
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{dict.core.detailTitle}</h1>
          <p className="mt-1 font-mono-tabular text-xs text-[var(--muted)]">
            {`${dict.core.betIdLabel} #${market.id.toString()}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill>{statusLabel}</StatusPill>
          <StatusPill>{classificationLabel(classification, dict)}</StatusPill>
        </div>
      </div>

      {mismatch ? (
        <InlineAlert tone="strong" title={dict.wallet.switchNetwork}>
          <div className="space-y-2">
            <p>
              {formatTemplate(dict.wallet.networkMismatchDescription, {
                chain: marketChain?.name ?? `#${market.chainId}`,
              })}
            </p>
            <p className="font-mono-tabular text-xs">
              {`${dict.wallet.networkMismatchExpected}: ${marketChain?.name ?? `#${market.chainId}`} (${market.chainId})`}
            </p>
            <p className="font-mono-tabular text-xs">
              {`${dict.wallet.networkMismatchConnected}: ${getSupportedChain(activeChainId)?.name ?? `#${activeChainId}`} (${activeChainId})`}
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
                address: bet.resolver,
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

      <Card
        title={dict.terms.title}
        badge={<StatusPill>{termsStatusLabel}</StatusPill>}
      >
        <div className="space-y-3">
          <p className="text-sm text-[var(--muted)]">{termsStatusDescription}</p>
          {termsVerification.status === "missing-payload" ? (
            <Field label={dict.terms.payloadLabel}>
              <input
                type="text"
                value={userPayload}
                onChange={(event) => setUserPayload(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
          ) : null}
          {termsVerification.envelope &&
          (termsVerification.status === "verified" || termsVerification.status === "uncommitted") ? (
            <div className="space-y-2 border border-[var(--border)] bg-[var(--surface)] p-3">
              <p className="text-sm font-semibold">{termsVerification.envelope.title}</p>
              {termsVerification.envelope.description ? (
                <p className="whitespace-pre-wrap text-sm text-[var(--muted)]">
                  {termsVerification.envelope.description}
                </p>
              ) : null}
              {termsVerification.envelope.outcomes &&
              termsVerification.envelope.outcomes.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {termsVerification.envelope.outcomes.map((outcome, index) => (
                    <span
                      key={index}
                      className="border border-[var(--border)] px-2 py-0.5 text-xs"
                    >
                      {outcome}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          <dl>
            <DataRow label={dict.terms.hashLabel}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>{bet.termsHash}</span>
                <CopyButton
                  value={bet.termsHash}
                  label={dict.terms.copyHash}
                  className={SMALL_BUTTON_CLASS}
                />
              </div>
            </DataRow>
          </dl>
        </div>
      </Card>

      <Card title={dict.core.detailTitle}>
        <dl>
          <DataRow label={dict.core.betIdLabel}>{market.id.toString()}</DataRow>
          <DataRow label={dict.core.makerLabel}>{bet.maker}</DataRow>
          <DataRow label={dict.core.takerLabel}>
            {bet.taker === zeroAddress ? dict.core.openLinkLabel : bet.taker}
          </DataRow>
          <DataRow label={dict.common.token}>
            {tokenInfo.symbol && tokenInfo.decimals !== null
              ? `${tokenInfo.symbol} · ${bet.token}`
              : bet.token}
          </DataRow>
          <DataRow label={dict.core.makerStakeLabel}>{formatStake(bet.makerStake)}</DataRow>
          <DataRow label={dict.core.takerStakeLabel}>{formatStake(bet.takerStake)}</DataRow>
          <DataRow label={dict.core.acceptDeadlineLabel}>
            {`${formatUtcTimestamp(bet.acceptDeadline)} · ${bet.acceptDeadline.toString()}`}
          </DataRow>
          <DataRow label={dict.core.expiryLabel}>
            {`${formatUtcTimestamp(bet.expiry)} · ${bet.expiry.toString()}`}
          </DataRow>
          <DataRow label={dict.core.resolveDeadlineLabel}>
            {`${formatUtcTimestamp(bet.resolveDeadline)} · ${bet.resolveDeadline.toString()}`}
          </DataRow>
          <DataRow label={dict.common.resolver}>
            <div className="space-y-1">
              <span className="break-all">{bet.resolver}</span>
              <span className="block text-xs text-[var(--muted)]">
                {classificationLabel(classification, dict)}
              </span>
            </div>
          </DataRow>
          {isResolved ? (
            <DataRow label={dict.common.winner}>{finalOutcomeLabel}</DataRow>
          ) : null}
          {multisigConfig ? (
            <DataRow label={dict.resolvers.socialMultisig.thresholdLabel}>
              {`${multisigConfig.threshold} / ${multisigConfig.witnesses.length}`}
            </DataRow>
          ) : null}
        </dl>
      </Card>

      {chainlinkConfig ? (
        <Card
          title={dict.resolvers.chainlinkPrice.title}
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
            {feed.decimals !== null ? (
              <DataRow label={dict.resolvers.chainlinkPrice.decimalsLabel}>
                {`${feed.symbol} · ${feed.decimals}`}
              </DataRow>
            ) : null}
            <DataRow label={dict.resolvers.chainlinkPrice.targetPriceLabel}>
              {feed.decimals !== null
                ? formatTokenAmount(chainlinkConfig.targetPrice, feed.decimals)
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
      ) : null}

      {isOpen ? (
        <div className="space-y-6">
          {connected && isMaker ? (
            <Card title={dict.core.cancel.title} description={dict.core.cancel.description}>
              <div className="space-y-3">
                <Field
                  label={dict.core.cancel.recipientLabel}
                  hint={dict.core.cancel.recipientHint}
                  error={cancelRecipientError}
                >
                  <input
                    type="text"
                    value={cancelRecipient}
                    onChange={(event) => setCancelRecipient(event.target.value)}
                    spellCheck={false}
                    autoComplete="off"
                    className={`${INPUT_CLASS} font-mono-tabular`}
                  />
                </Field>
                <button
                  type="button"
                  onClick={() => void handleCancel()}
                  disabled={cancelDisabled}
                  className={PRIMARY_BUTTON_CLASS}
                >
                  {pendingAction === "cancel" ? <Spinner /> : null}
                  {dict.core.cancel.action}
                </button>
              </div>
            </Card>
          ) : null}

          {!isMaker ? (
            <Card title={dict.core.accept.title} description={dict.core.accept.description}>
              <div className="space-y-3">
                {!connected ? (
                  <p className="text-sm text-[var(--muted)]">{dict.wallet.connect}</p>
                ) : null}
                {bet.taker !== zeroAddress && connected && designatedMismatch ? (
                  <InlineAlert tone="plain">{dict.core.accept.designatedOnlyHint}</InlineAlert>
                ) : null}
                {acceptDeadlinePassed ? (
                  <InlineAlert tone="plain">{dict.errors.AcceptDeadlinePassed}</InlineAlert>
                ) : null}
                {connected && tokenInfo.balance !== null && tokenInfo.balance < bet.takerStake && decimals !== null ? (
                  <InlineAlert tone="plain">
                    {formatTemplate(dict.errors.ERC20InsufficientBalance, {
                      sender: connected,
                      balance: formatTokenAmount(tokenInfo.balance, decimals),
                      needed: formatTokenAmount(bet.takerStake, decimals),
                    })}
                  </InlineAlert>
                ) : null}
                {classification === "custom-unknown" && !customResolverAck ? (
                  <p className="text-xs text-[var(--muted)]">
                    {dict.resolvers.custom.confirmCheckbox}
                  </p>
                ) : null}
                <button
                  type="button"
                  onClick={() => void handleAccept()}
                  disabled={acceptDisabled}
                  className={PRIMARY_BUTTON_CLASS}
                >
                  {pendingAction === "accept" ? <Spinner /> : null}
                  {pendingAction === "accept" ? dict.core.accept.accepting : dict.core.accept.action}
                </button>
              </div>
            </Card>
          ) : null}
        </div>
      ) : null}

      {isLocked ? (
        <div className="space-y-6">
          <Card title={dict.core.mutualResolve.title} description={dict.core.mutualResolve.description}>
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={dict.core.mutualResolve.outcomeLabel}>
                  <select
                    value={mutualOutcome}
                    onChange={(event) => setMutualOutcome(Number(event.target.value))}
                    className={INPUT_CLASS}
                  >
                    <option value={0}>{dict.core.mutualResolve.outcomeVoid}</option>
                    <option value={1}>{dict.core.mutualResolve.outcomeMakerWins}</option>
                    <option value={2}>{dict.core.mutualResolve.outcomeTakerWins}</option>
                  </select>
                </Field>
                <DeadlineInput
                  label={dict.core.mutualResolve.deadlineLabel}
                  value={mutualDeadline}
                  onChange={setMutualDeadline}
                  error={mutualDeadlineExpired ? dict.errors.SignatureExpired : undefined}
                />
              </div>

              {mutualErc6492 ? (
                <InlineAlert tone="strong" title={dict.resolvers.socialMultisig.erc6492WarningTitle}>
                  {dict.resolvers.socialMultisig.erc6492WarningDescription}
                </InlineAlert>
              ) : null}

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleSignMutual("maker")}
                      disabled={!connected || !isMaker || mutualSigning !== null || mutualDeadlineTs === null}
                      className={SECONDARY_BUTTON_CLASS}
                    >
                      {mutualSigning === "maker" ? <Spinner /> : null}
                      {mutualSigning === "maker"
                        ? dict.core.mutualResolve.signing
                        : dict.core.mutualResolve.signMakerAction}
                    </button>
                    {makerSig ? (
                      <CopyButton value={makerSig} label={dict.common.copy} className={SMALL_BUTTON_CLASS} />
                    ) : null}
                  </div>
                  <Field label={dict.core.mutualResolve.makerSignatureLabel}>
                    <textarea
                      value={makerSig}
                      onChange={(event) => setMakerSig(event.target.value)}
                      rows={2}
                      spellCheck={false}
                      className={`${INPUT_CLASS} font-mono-tabular`}
                    />
                  </Field>
                </div>
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleSignMutual("taker")}
                      disabled={!connected || !isTaker || mutualSigning !== null || mutualDeadlineTs === null}
                      className={SECONDARY_BUTTON_CLASS}
                    >
                      {mutualSigning === "taker" ? <Spinner /> : null}
                      {mutualSigning === "taker"
                        ? dict.core.mutualResolve.signing
                        : dict.core.mutualResolve.signTakerAction}
                    </button>
                    {takerSig ? (
                      <CopyButton value={takerSig} label={dict.common.copy} className={SMALL_BUTTON_CLASS} />
                    ) : null}
                  </div>
                  <Field label={dict.core.mutualResolve.takerSignatureLabel}>
                    <textarea
                      value={takerSig}
                      onChange={(event) => setTakerSig(event.target.value)}
                      rows={2}
                      spellCheck={false}
                      className={`${INPUT_CLASS} font-mono-tabular`}
                    />
                  </Field>
                </div>
              </div>

              {!connected ? (
                <p className="text-sm text-[var(--muted)]">{dict.wallet.connect}</p>
              ) : null}

              <button
                type="button"
                onClick={() => void handleMutualSubmit()}
                disabled={!canSubmitMutual}
                className={PRIMARY_BUTTON_CLASS}
              >
                {pendingAction === "mutual" ? <Spinner /> : null}
                {dict.core.mutualResolve.submitAction}
              </button>
            </div>
          </Card>

          {!mismatch && chainNow !== null && chainNow <= bet.resolveDeadline ? (
            classification === "social-multisig" && multisigConfig ? (
              <WitnessVoteStudio
                kind="core"
                coreAddress={market.contract}
                resolverAddress={bet.resolver}
                marketId={market.id}
                numOutcomes={2}
                outcomeLabels={activeOutcomeLabels}
                expiry={bet.expiry}
                resolveDeadline={bet.resolveDeadline}
                chainNow={chainNow}
                multisigConfig={multisigConfig}
                onResolved={refreshAfterTx}
              />
            ) : classification === "chainlink-price" && chainlinkConfig ? (
              <ChainlinkProofStudio
                kind="core"
                coreAddress={market.contract}
                marketId={market.id}
                expiry={bet.expiry}
                resolveDeadline={bet.resolveDeadline}
                observationStart={bet.lockedAt}
                chainNow={chainNow}
                chainlinkConfig={chainlinkConfig}
                feedDecimals={feed.decimals}
                feedSymbol={feed.symbol || feed.description}
                onResolved={refreshAfterTx}
              />
            ) : classification === "custom-unknown" ? (
              <InlineAlert tone="plain">
                {formatTemplate(dict.resolvers.custom.unverifiedDescription, {
                  address: bet.resolver,
                })}
              </InlineAlert>
            ) : (
              <InlineAlert tone="plain">{dict.common.invalidInput}</InlineAlert>
            )
          ) : null}

          {isLocked && chainNow !== null && chainNow > bet.resolveDeadline ? (
            <Card title={dict.core.timeoutVoid.title} description={dict.core.timeoutVoid.description}>
              <div className="space-y-3">
                <button
                  type="button"
                  onClick={() => void handleTimeoutVoid()}
                  disabled={writeBlocked || pendingAction !== null || !connected}
                  className={PRIMARY_BUTTON_CLASS}
                >
                  {pendingAction === "timeout" ? <Spinner /> : null}
                  {dict.core.timeoutVoid.action}
                </button>
                {!connected ? (
                  <p className="text-xs text-[var(--muted)]">{dict.wallet.connect}</p>
                ) : null}
              </div>
            </Card>
          ) : null}
        </div>
      ) : null}

      {isResolved ? (
        <Card title={dict.core.claim.title} description={dict.core.claim.description}>
          <div className="space-y-3">
            <dl>
              <DataRow label={dict.common.winner}>{finalOutcomeLabel}</DataRow>
              <DataRow label={dict.core.claim.payoutLabel}>
                {connected && claimPayout !== null
                  ? formatStake(claimPayout)
                  : dict.common.none}
              </DataRow>
            </dl>
            {claimed ? (
              <InlineAlert tone="plain">{dict.errors.AlreadyClaimed}</InlineAlert>
            ) : null}
            {connected && !claimed && claimPayout !== null && claimPayout === 0n ? (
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
                onChange={(event) => setClaimRecipient(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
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
              {dict.core.claim.action}
            </button>
          </div>
        </Card>
      ) : null}
    </div>
  );
}
