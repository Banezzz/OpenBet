"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Hex } from "viem";

import {
  classifyPythFeed,
  getSolanaRpcUrl,
  verifySolanaProgram,
  type ResolvedSolanaDeployment,
  type SolanaCluster,
} from "../../config/solana";
import { formatTemplate, type TranslationDictionary } from "../../i18n";
import {
  buildSolanaMarketQuery,
  formatPythPrice,
  solanaMarketStorageKey,
  verifyTermsPayload,
  type ParsedSolanaMarketQuery,
  type SolanaMarketRef,
} from "../../lib/links";
import {
  formatTokenAmount,
  parseTokenAmount,
} from "../../lib/math";
import { computePoolOutcomeReceiptMath } from "../../lib/fiat-reference";
import { isAddressInList } from "../../lib/market-role";
import { buildPostCreationSolanaKey } from "../../lib/post-creation";
import {
  getCachedTermsPayload,
  publishTermsToCompanion,
  resolveTermsForMarket,
} from "../../lib/terms-store";
import {
  buildSolanaTicketMarketKey,
  fetchTicketsFromRelay,
  publishTicketToRelay,
} from "../../lib/ticket-relay";
import {
  MAX_OUTCOMES,
  POOL_ACCOUNT_LEN,
  POOL_POSITION_ACCOUNT_LEN,
  SYS_PROGRAM_ID,
  WSOL_DECIMALS,
  SolanaBlockhashExpiredError,
  SolanaRpcClient,
  assembleTransactionWithOptionalEd25519,
  buildClaimPoolInstruction,
  buildCloseClaimedPositionInstruction,
  buildCloseOptimisticTallyInstruction,
  buildCloseVoteTallyInstruction,
  buildEd25519VerifyInstruction,
  buildPlaceBetInstruction,
  buildTriggerTimeoutVoidPoolInstruction,
  buildVoidUnmatchedPoolInstruction,
  bytesToHex,
  decodeSolanaOpenBetError,
  deriveAssociatedTokenAddress,
  deriveOptimisticStatePda,
  derivePoolAuthPda,
  derivePositionPda,
  formatSolanaPoolInviteMessage,
  isNativeSolMint,
  parseSolanaPoolInviteTicket,
  parseSolanaPubkey,
  planWsolClaimInstructions,
  planWsolFundingInstructions,
  serializeSolanaPoolInviteTicket,
  verifySolanaPoolInviteTicket,
  type OptimisticStateAccountData,
  type PoolAccountData,
  type PoolPositionAccountData,
  type SolanaInstruction,
  type SolanaMarketTombstone,
  type SolanaPoolInviteTicket,
} from "../../solana";
import { useI18n } from "../Providers";
import { useRuntimeEndpoints } from "../runtime-settings";
import {
  ActionReasonHint,
  OutcomeReceiptPreview,
  PostCreationCard,
  ResolutionRulesDisclosure,
  RoleContextBanner,
  SlippageSimulatorCard,
  StickyBetSlipLayout,
  TermsVerificationCard,
  TxStepProgress,
  buildFundingTxSteps,
  formatShortfallReason,
} from "../shared";
import { computePoolStakeBudget } from "../shared/MarketSummaryCard";
import { NotifyBell } from "../NotifyBell";
import {
  formatBpsDecimal,
  formatBpsPercent,
  formatUtcTimestamp,
  parseDateTimeLocalToTimestamp,
  shouldShowManualPayloadInput,
  timestampToDateTimeLocal,
} from "../guards";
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
  buildShareUrl,
} from "../ui";
import {
  SOLANA_RESOLUTION_ANCHOR,
  SOLANA_STATUS_TONES,
  SolanaActionFeedback,
  SolanaChallengeBanners,
  SolanaClusterMismatchAlert,
  SolanaDetailHero,
  SolanaLamportDestinationField,
  SolanaMarketHeroCard,
  SolanaOutcomeTile,
  SolanaPayoutHighlight,
  SolanaProvenanceCard,
  SolanaRecipientField,
  SolanaRentCallout,
  SolanaRiskGateCard,
  SolanaShareCard,
  SolanaSlipCard,
  SolanaSlipSection,
  SolanaTombstoneShell,
  describeSolanaCountdown,
  estimateMarketCloseLamports,
  rentExemptLamports,
  resolveSolanaCollateral,
} from "./SolanaCoreBetDetail";
import { SolanaOptimisticStudio } from "./SolanaOptimisticStudio";
import { SolanaPythStudio } from "./SolanaPythStudio";
import * as SolanaProviderModule from "./SolanaProvider";
import { useSolana } from "./SolanaProvider";
import { SolanaToggleRow, SolanaWitnessStudio } from "./SolanaWitnessStudio";
import {
  buildMainMarketCloseInstructions,
  buildSolanaOutcomeLabels,
  canWriteAgainstSolanaMarket,
  computeSolanaMarketWriteAllowed,
  createSolanaRecipientAtaState,
  isLegacyMarketProgram,
  isPoolCloseSettled,
  preValidateSolanaPoolInvite,
  readWsolFundingContext,
  reduceSolanaRecipientAtaState,
  selectSplFundingTokenAccount,
  useSolanaLiveSync,
  useSplMintState,
  type SolanaPoolInvitePrecheckFailureCode,
  type SolanaRecipientAtaState,
} from "./solana-view-helpers";

const MAX_UINT64 = (1n << 64n) - 1n;

interface PoolImpliedOdds {
  probabilityBps: bigint;
  multiplierBps: bigint;
}

/**
 * Exact pari-mutuel payout matching the on-chain `ClaimPool` floor division:
 * VOID refunds `position.totalStake`; a winner receives
 * `floor(winStake * totalPool / winPool)`.
 */
function computePoolPayout(
  pool: PoolAccountData,
  position: PoolPositionAccountData | null,
): bigint {
  if (position === null) return 0n;
  if (pool.finalOutcome === 0) return position.totalStake;
  if (pool.finalOutcome > pool.numOutcomes) return 0n;
  const index = pool.finalOutcome - 1;
  const winStake = position.outcomeStakes[index] ?? 0n;
  const winPool = pool.outcomePools[index] ?? 0n;
  if (winStake <= 0n || winPool <= 0n) return 0n;
  return (winStake * pool.totalPool) / winPool;
}

/** Basis-point implied probability and payout multiplier for one outcome pool. */
function computeImpliedOdds(totalPool: bigint, outcomePool: bigint): PoolImpliedOdds {
  if (totalPool <= 0n) return { probabilityBps: 0n, multiplierBps: 0n };
  const probabilityBps = (outcomePool * 10_000n) / totalPool;
  const multiplierBps = outcomePool > 0n ? (totalPool * 10_000n) / outcomePool : 0n;
  return { probabilityBps, multiplierBps };
}

function invitePrecheckMessage(
  code: SolanaPoolInvitePrecheckFailureCode,
  dict: TranslationDictionary,
): string | null {
  switch (code) {
    case "missing-wallet":
      return dict.solana.tx.notConnected;
    case "missing-invite":
      return dict.solana.poolDetail.inviteRequiredNotice;
    case "wrong-bettor":
    case "invalid-signature":
      return dict.solana.poolDetail.inviteInvalid;
    case "invalid-deadline":
      return dict.common.invalidInput;
    case "loading-time":
      return dict.common.loading;
    case "expired":
      return dict.errors.solana.SignatureExpired;
    default:
      return null;
  }
}

function describeError(
  error: unknown,
  dict: TranslationDictionary,
  programId?: string | null,
): string {
  if (error instanceof SolanaBlockhashExpiredError) return dict.solana.tx.blockhashExpired;
  return decodeSolanaOpenBetError(error, dict, programId ?? undefined);
}

type SolanaClockHook = (targetCluster?: SolanaCluster) => {
  clockNow: bigint | null;
  refreshClock: () => Promise<void>;
};

const useSolanaClockSafe: SolanaClockHook = (() => {
  let actual: SolanaClockHook | null = null;
  try {
    const candidate = (SolanaProviderModule as unknown as Record<string, unknown>)
      .useSolanaClock;
    if (typeof candidate === "function") {
      actual = candidate as SolanaClockHook;
    }
  } catch {
    actual = null;
  }
  return (targetCluster?: SolanaCluster) => {
    if (actual !== null) {
      try {
        return actual(targetCluster);
      } catch {
        // Partial provider mocks can expose the real hook without a provider.
      }
    }
    const ctx = useSolana();
    return {
      clockNow: ctx.solanaClockNow ?? null,
      refreshClock:
        typeof ctx.refreshSolanaClock === "function"
          ? ctx.refreshSolanaClock
          : async () => {},
    };
  };
})();

export function SolanaPoolDetail({
  market,
  initialPool = null,
  initialPosition = null,
}: {
  market: ParsedSolanaMarketQuery;
  initialPool?: PoolAccountData | null;
  initialPosition?: PoolPositionAccountData | null;
}) {
  const { dict } = useI18n();
  const { companionUrl, ipfsGatewayUrl } = useRuntimeEndpoints();
  const solana = useSolana();
  const activeCluster = solana.activeCluster;
  const setActiveCluster = solana.setActiveCluster;

  const solanaWallet = solana.solanaWallet;
  const rawWalletPublicKey =
    typeof solanaWallet?.publicKey === "string" ? solanaWallet.publicKey : null;
  const connected = parseSolanaPubkey(rawWalletPublicKey);
  const { clockNow: solanaClockNow } = useSolanaClockSafe(market.cluster);

  const [pool, setPool] = useState<PoolAccountData | null>(initialPool);
  const [position, setPosition] = useState<PoolPositionAccountData | null>(initialPosition);
  const [isLoading, setIsLoading] = useState(initialPool === null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const [unverifiedProgramAck, setUnverifiedProgramAck] = useState(false);
  const [upgradeableProgramAck, setUpgradeableProgramAck] = useState(false);
  const [unverifiedPythAck, setUnverifiedPythAck] = useState(false);

  const [cachedPayload, setCachedPayload] = useState<string | null>(null);
  const [userPayload, setUserPayload] = useState("");

  const [selectedOutcome, setSelectedOutcome] = useState(1);
  const [betAmountInput, setBetAmountInput] = useState("");
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const [recipientState, setRecipientState] = useState<SolanaRecipientAtaState>(() =>
    createSolanaRecipientAtaState(rawWalletPublicKey, initialPool?.mint ?? null),
  );
  const [closeDestinationInput, setCloseDestinationInput] = useState("");

  const [inviteBettorInput, setInviteBettorInput] = useState("");
  const [inviteDeadlineLocal, setInviteDeadlineLocal] = useState("");
  const [inviteSignature, setInviteSignature] = useState("");
  const [inviteTicketInput, setInviteTicketInput] = useState("");
  const [inviteImportError, setInviteImportError] = useState<string | null>(null);
  const [bettorInviteBettor, setBettorInviteBettor] = useState(market.inviteBettor ?? "");
  const [bettorInviteDeadline, setBettorInviteDeadline] = useState(
    market.inviteDeadline !== undefined ? market.inviteDeadline.toString() : "",
  );
  const [bettorInviteSig, setBettorInviteSig] = useState(market.inviteSig ?? "");
  const [placeNativeSol, setPlaceNativeSol] = useState(true);
  const [claimUnwrapWsol, setClaimUnwrapWsol] = useState(true);
  const [recoveredTerms, setRecoveredTerms] = useState<{
    payload: string;
    source: "cache" | "companion" | "ipfs";
  } | null>(() => {
    if (market.payload || !pool?.termsHash) return null;
    const cached = getCachedTermsPayload(
      pool.termsHash,
      solanaMarketStorageKey({
        family: "solana",
        cluster: market.cluster,
        kind: market.kind,
        program: market.program,
        market: market.market,
      }),
    );
    return cached ? { payload: cached, source: "cache" } : null;
  });
  const [termsPublishBusy, setTermsPublishBusy] = useState(false);
  const [termsPublishNotice, setTermsPublishNotice] = useState<string | null>(
    null,
  );
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayNotice, setRelayNotice] = useState<string | null>(null);
  const [relayError, setRelayError] = useState<string | null>(null);
  const inviteDeadlineInit = useRef(false);

  const mintState = useSplMintState(pool?.mint ?? "", rawWalletPublicKey, market.cluster);
  const [tombstone, setTombstone] = useState<SolanaMarketTombstone | null>(null);
  const liveMarketKey = (() => {
    try {
      return buildSolanaTicketMarketKey(
        market.cluster,
        market.program,
        market.market,
      );
    } catch {
      return null;
    }
  })();
  const liveSync = useSolanaLiveSync({
    companionUrl,
    marketKey: liveMarketKey,
    termsHash: pool?.termsHash ?? null,
    cluster: market.cluster,
    onRefresh: () => setRefreshNonce((value) => value + 1),
  });
  const [optimisticState, setOptimisticState] =
    useState<OptimisticStateAccountData | null>(null);
  const [optimisticChecked, setOptimisticChecked] = useState(false);
  const poolMint = pool?.mint ?? null;
  const isNativeMint = isNativeSolMint(pool?.mint ?? null);
  const mintMatchesPool =
    pool !== null && (mintState.mint == null || mintState.mint === pool.mint);
  const rawDecimals = mintMatchesPool ? mintState.decimals : null;
  const decimals =
    typeof rawDecimals === "number" &&
    Number.isInteger(rawDecimals) &&
    rawDecimals >= 0 &&
    rawDecimals <= 255
      ? rawDecimals
      : null;

  const storageRef: SolanaMarketRef = {
    family: "solana",
    cluster: market.cluster,
    kind: market.kind,
    program: market.program,
    market: market.market,
  };

  // Load a locally cached terms payload; deep links and manual input take precedence.
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(
        `openbet.terms.${solanaMarketStorageKey(storageRef)}`,
      );
      setCachedPayload(stored);
    } catch {
      setCachedPayload(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [market.cluster, market.kind, market.program, market.market]);

  // Reset per-market UI state when navigating between markets.
  useEffect(() => {
    setUserPayload("");
    setUnverifiedProgramAck(false);
    setUpgradeableProgramAck(false);
    setUnverifiedPythAck(false);
    setSelectedOutcome(1);
    setBetAmountInput("");
    setActionError(null);
    setActionSuccess(null);
    setInviteBettorInput("");
    setInviteDeadlineLocal("");
    setInviteSignature("");
    setInviteTicketInput("");
    setInviteImportError(null);
    setBettorInviteBettor(market.inviteBettor ?? "");
    setBettorInviteDeadline(
      market.inviteDeadline !== undefined ? market.inviteDeadline.toString() : "",
    );
    setBettorInviteSig(market.inviteSig ?? "");
    setCloseDestinationInput("");
    setRecoveredTerms(null);
    setTermsPublishNotice(null);
    setRelayNotice(null);
    setRelayError(null);
    inviteDeadlineInit.current = false;
  }, [
    market.cluster,
    market.kind,
    market.program,
    market.market,
    market.inviteBettor,
    market.inviteDeadline,
    market.inviteSig,
  ]);

  useEffect(() => {
    if (solanaClockNow === null || inviteDeadlineInit.current) return;
    inviteDeadlineInit.current = true;
    setInviteDeadlineLocal(timestampToDateTimeLocal(solanaClockNow + 86_400n));
  }, [solanaClockNow]);

  // Fetch on-chain state with a cluster-scoped RPC client when not seeded by props.
  useEffect(() => {
    if (initialPool !== null && refreshNonce === 0) return;
    let cancelled = false;
    setIsLoading(true);
    setFetchError(null);
    if (typeof solana.inspectProgram === "function") {
      void solana.inspectProgram(market.cluster, market.program);
    }
    void (async () => {
      try {
        const clusterRpc = new SolanaRpcClient({ url: getSolanaRpcUrl(market.cluster) });
        const fetchedPool = await clusterRpc.getPoolAccount(
          market.market,
          market.program,
        );
        if (cancelled) return;
        setPool(fetchedPool);
        if (fetchedPool === null) {
          let fetchedTombstone: SolanaMarketTombstone | null = null;
          try {
            fetchedTombstone = await clusterRpc.fetchMarketTombstone(
              market.market,
            );
          } catch {
            fetchedTombstone = null;
          }
          if (cancelled) return;
          setTombstone(
            fetchedTombstone !== null && fetchedTombstone.marketKind === 2
              ? fetchedTombstone
              : null,
          );
          setPosition(null);
          setIsLoading(false);
          return;
        }
        setTombstone(null);
        if (connected !== null) {
          const fetchedPosition = await clusterRpc.getPoolPositionAccount(
            market.program,
            market.market,
            connected,
          );
          if (!cancelled) setPosition(fetchedPosition);
        } else if (!cancelled) {
          setPosition(null);
        }
        if (!cancelled) setIsLoading(false);
      } catch (error) {
        if (cancelled) return;
        setFetchError(describeError(error, dict, market.program));
        setIsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    initialPool,
    refreshNonce,
    market.cluster,
    market.program,
    market.market,
    connected,
  ]);

  // Synchronous render-time ATA reconciliation: wallet or mint switches always
  // reset the recipient to the newly derived ATA, even before effects run.
  const needsRecipientReconcile =
    poolMint !== null &&
    (recipientState.lastWallet !== rawWalletPublicKey ||
      recipientState.lastMint !== poolMint);
  const effectiveRecipientState = needsRecipientReconcile
    ? reduceSolanaRecipientAtaState(recipientState, {
        type: "context-changed",
        connectedWallet: rawWalletPublicKey,
        mint: poolMint,
      })
    : recipientState;

  useEffect(() => {
    if (poolMint === null) return;
    setRecipientState((previous) => {
      if (previous.lastWallet === rawWalletPublicKey && previous.lastMint === poolMint) {
        return previous;
      }
      return reduceSolanaRecipientAtaState(previous, {
        type: "context-changed",
        connectedWallet: rawWalletPublicKey,
        mint: poolMint,
      });
    });
  }, [rawWalletPublicKey, poolMint]);

  const reconcileRecipientBase = (previous: SolanaRecipientAtaState): SolanaRecipientAtaState => {
    if (
      poolMint !== null &&
      (previous.lastWallet !== rawWalletPublicKey || previous.lastMint !== poolMint)
    ) {
      return reduceSolanaRecipientAtaState(previous, {
        type: "context-changed",
        connectedWallet: rawWalletPublicKey,
        mint: poolMint,
      });
    }
    return previous;
  };

  const handleRecipientInput = (value: string) => {
    setRecipientState((previous) =>
      reduceSolanaRecipientAtaState(reconcileRecipientBase(previous), {
        type: "user-input",
        value,
      }),
    );
  };

  const handleResetRecipient = () => {
    setRecipientState((previous) =>
      reduceSolanaRecipientAtaState(reconcileRecipientBase(previous), {
        type: "reset-derived",
      }),
    );
  };

  const resolvedForMarket: ResolvedSolanaDeployment =
    (typeof solana.resolveDeploymentForCluster === "function"
      ? solana.resolveDeploymentForCluster(market.cluster)
      : null) ??
    solana.resolvedSolanaDeployment ?? {
      cluster: market.cluster,
      programId: null,
      upgradeAuthority: null,
      source: "unconfigured",
      isCustomOverride: false,
    };
  const programVerification = verifySolanaProgram(
    market.cluster,
    market.program,
    resolvedForMarket,
  );
  const solanaWithImmutabilityKey = solana as typeof solana & {
    programImmutabilityKey?: (cluster: string, programId: string) => string;
  };
  const immutabilityKey =
    typeof solanaWithImmutabilityKey.programImmutabilityKey === "function"
      ? solanaWithImmutabilityKey.programImmutabilityKey(market.cluster, market.program)
      : `${market.cluster}:${market.program}`;
  const activeClusterMatches = activeCluster === market.cluster;
  const immutability =
    solana.programImmutabilityByKey?.[immutabilityKey] ??
    (activeClusterMatches &&
    solana.programImmutability &&
    (solana.programImmutability.programId === market.program ||
      !solana.programImmutability.programId)
      ? solana.programImmutability
      : null);

  const isOpen = pool?.status === "Open";
  const isResolved = pool?.status === "Resolved";
  const statusLabel =
    pool !== null
      ? (dict.solana.poolDetail.status[pool.status] ?? dict.common.unknown)
      : dict.common.unknown;
  const optimisticClosed =
    pool === null ||
    pool.resolver.kind !== "OptimisticBond" ||
    (optimisticChecked && optimisticState === null);
  const showClosePool =
    pool !== null &&
    isResolved &&
    connected !== null &&
    connected === pool.creator &&
    isPoolCloseSettled(pool) &&
    optimisticClosed;
  const rawUrlPayload = market.payload ?? null;
  const typedPayload = userPayload.trim() !== "" ? userPayload.trim() : null;
  const effectivePayload =
    typedPayload ?? rawUrlPayload ?? recoveredTerms?.payload ?? cachedPayload;
  const termsVerification = useMemo(
    () =>
      pool !== null
        ? verifyTermsPayload(effectivePayload, pool.termsHash as Hex)
        : { status: "missing-payload" as const, envelope: null },
    [pool, effectivePayload],
  );
  const showPayloadInput = shouldShowManualPayloadInput({
    rawUrlPayload,
    status: termsVerification.status,
    userPayload,
  });
  const legacyMarketKey = solanaMarketStorageKey(storageRef);
  const recoverySource =
    recoveredTerms !== null && effectivePayload === recoveredTerms.payload
      ? recoveredTerms.source
      : null;
  // A payload that fails the on-chain commitment must not travel further.
  const shareablePayload =
    termsVerification.status === "verified" || termsVerification.status === "uncommitted"
      ? effectivePayload
      : null;

  useEffect(() => {
    if (pool === null) return;
    let cancelled = false;
    const expectedHash = pool.termsHash;
    const cached = getCachedTermsPayload(expectedHash, legacyMarketKey);
    if (cached && !rawUrlPayload && typedPayload === null) {
      setRecoveredTerms({ payload: cached, source: "cache" });
    }
    void (async () => {
      try {
        const result = await resolveTermsForMarket({
          onchainTermsHash: expectedHash,
          urlPayload: rawUrlPayload,
          manualPayload: typedPayload,
          legacyMarketKey,
          cidHint: market.cid ?? null,
          companionUrl,
          ipfsGatewayUrl,
        });
        if (cancelled) return;
        if (
          result.status === "verified" &&
          result.payload &&
          (result.source === "cache" ||
            result.source === "companion" ||
            result.source === "ipfs")
        ) {
          setRecoveredTerms({
            payload: result.payload,
            source: result.source,
          });
        }
      } catch {
        // Best-effort recovery; direct URL/manual verification stays authoritative.
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    pool?.termsHash,
    rawUrlPayload,
    typedPayload,
    legacyMarketKey,
    market.cid,
    companionUrl,
    ipfsGatewayUrl,
  ]);
  const termsOutcomes =
    pool !== null &&
    pool.resolver.kind !== "PythPrice" &&
    termsVerification.status !== "mismatch" &&
    termsVerification.envelope?.outcomes &&
    termsVerification.envelope.outcomes.length === pool.numOutcomes
      ? termsVerification.envelope.outcomes
      : null;
  const outcomeLabels = pool
    ? buildSolanaOutcomeLabels({
        numOutcomes: pool.numOutcomes,
        resolver: pool.resolver,
        termsOutcomes,
        dict,
      })
    : [];

  const outcomeLabelAt = (outcome: number): string =>
    outcomeLabels[outcome - 1] ??
    formatTemplate(dict.solana.poolDetail.outcomeLabel, { index: outcome });
  useEffect(() => {
    let cancelled = false;
    if (pool === null || pool.resolver.kind !== "OptimisticBond") {
      setOptimisticState(null);
      setOptimisticChecked(true);
      return () => {
        cancelled = true;
      };
    }
    if (typeof solana.rpc?.fetchOptimisticState !== "function") {
      setOptimisticState(null);
      setOptimisticChecked(true);
      return () => {
        cancelled = true;
      };
    }
    setOptimisticChecked(false);
    void (async () => {
      try {
        const state = await solana.rpc.fetchOptimisticState(
          market.program,
          market.market,
        );
        if (!cancelled) {
          setOptimisticState(state);
          setOptimisticChecked(true);
        }
      } catch {
        if (!cancelled) {
          setOptimisticState(null);
          setOptimisticChecked(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pool, market.program, market.market, solana.rpc, liveSync.refreshCount]);

  const pythConfig =
    pool !== null && pool.resolver.kind === "PythPrice" ? pool.resolver.config : null;
  const isPythResolver = pythConfig !== null;
  const pythFeedClassification = pythConfig ? classifyPythFeed(pythConfig.feedId) : null;
  const pythFeedVerified = pythFeedClassification?.verified === true;

  const writeAllowed = canWriteAgainstSolanaMarket({
    cluster: market.cluster,
    activeCluster,
    programVerification,
    unverifiedProgramAck,
    programImmutability: immutability,
    upgradeableProgramAck,
    isPythResolver,
    pythFeedVerified,
    unverifiedPythAck,
  });

  const finalOutcomeLabel =
    pool === null
      ? dict.common.none
      : pool.status === "Resolved"
        ? pool.finalOutcome === 0
          ? dict.solana.coreDetail.outcomes.Void
          : outcomeLabelAt(pool.finalOutcome)
        : dict.common.none;

  const gateRequired = pool !== null && pool.gateSigner !== SYS_PROGRAM_ID;
  const isGateSigner = connected !== null && pool !== null && pool.gateSigner === connected;

  const inlineResolver =
    pool !== null && pool.resolver.kind === "SocialMultisigInline" ? pool.resolver : null;
  const setResolver =
    pool !== null && pool.resolver.kind === "SocialMultisigSet" ? pool.resolver : null;

  const recipientTokenAccount = effectiveRecipientState.recipientTokenAccount;
  const derivedRecipientAta = effectiveRecipientState.derivedAta;
  const parsedRecipient = parseSolanaPubkey(recipientTokenAccount);
  const recipientIsVault = Boolean(
    pool !== null && parsedRecipient !== null && parsedRecipient === pool.vault,
  );
  const recipientError =
    recipientTokenAccount.trim() === ""
      ? null
      : parsedRecipient === null
        ? dict.solana.tx.invalidPubkey
        : recipientIsVault
          ? dict.errors.solana.InvalidTokenAccount
          : null;
  const parsedRecipientIsOwnWsolAta =
    isNativeMint &&
    parsedRecipient !== null &&
    derivedRecipientAta !== null &&
    parsedRecipient === derivedRecipientAta;
  const effectiveClaimUnwrap =
    isNativeMint && claimUnwrapWsol && parsedRecipientIsOwnWsolAta;
  const inviteMarketKey = (() => {
    try {
      return buildSolanaTicketMarketKey(
        market.cluster,
        market.program,
        market.market,
      );
    } catch {
      return null;
    }
  })();

  const closeDestinationValue =
    closeDestinationInput.trim().length > 0 ? closeDestinationInput : (connected ?? "");
  const parsedCloseDestination = parseSolanaPubkey(closeDestinationValue);
  const closeDestinationError =
    closeDestinationValue.trim() !== "" && parsedCloseDestination === null
      ? dict.solana.tx.invalidPubkey
      : null;

  const inviteBettorParsed = parseSolanaPubkey(inviteBettorInput);
  const inviteDeadlineTs = parseDateTimeLocalToTimestamp(inviteDeadlineLocal);
  const inviteCheck =
    pool !== null
      ? preValidateSolanaPoolInvite({
          programId: market.program,
          poolPda: market.market,
          createdSlot: pool.createdSlot,
          gateSigner: pool.gateSigner,
          connectedWallet: connected,
          inviteBettor: isGateSigner ? inviteBettorInput : bettorInviteBettor,
          inviteDeadline: isGateSigner ? inviteDeadlineTs : bettorInviteDeadline,
          inviteSig: isGateSigner ? inviteSignature : bettorInviteSig,
          solanaClockNow,
        })
      : null;
  const inviteCheckText =
    inviteCheck !== null && !inviteCheck.ok
      ? invitePrecheckMessage(inviteCheck.code, dict)
      : null;

  const inviteTicketJson = useMemo(() => {
    if (
      pool === null ||
      !isGateSigner ||
      inviteBettorParsed === null ||
      inviteDeadlineTs === null ||
      inviteSignature.trim() === ""
    ) {
      return null;
    }
    try {
      const ticket: SolanaPoolInviteTicket = {
        ticketKind: "pool-invite",
        programId: market.program,
        pool: market.market,
        createdSlot: pool.createdSlot.toString(),
        bettor: inviteBettorParsed,
        deadline: inviteDeadlineTs.toString(),
        signer: pool.gateSigner,
        signature: inviteSignature.trim(),
      };
      return serializeSolanaPoolInviteTicket(ticket);
    } catch {
      return null;
    }
  }, [
    pool,
    isGateSigner,
    inviteBettorParsed,
    inviteDeadlineTs,
    inviteSignature,
    market.program,
    market.market,
  ]);

  const inviteLink = useMemo(() => {
    if (
      !isGateSigner ||
      inviteBettorParsed === null ||
      inviteDeadlineTs === null ||
      inviteSignature.trim() === "" ||
      inviteTicketJson === null
    ) {
      return null;
    }
    try {
      return buildShareUrl(
        buildSolanaMarketQuery({
          cluster: market.cluster,
          kind: "pool",
          program: market.program,
          market: market.market,
          ...(effectivePayload ? { payload: effectivePayload } : {}),
          inviteBettor: inviteBettorParsed,
          inviteDeadline: inviteDeadlineTs,
          inviteSig: inviteSignature.trim(),
        }),
      );
    } catch {
      return null;
    }
  }, [
    isGateSigner,
    inviteBettorParsed,
    inviteDeadlineTs,
    inviteSignature,
    inviteTicketJson,
    market.cluster,
    market.program,
    market.market,
    effectivePayload,
  ]);

  const formatAmount = (amount: bigint): string =>
    decimals !== null ? formatTokenAmount(amount, decimals) : amount.toString();
  const collateralSymbol = resolveSolanaCollateral(poolMint, market.cluster)?.symbol ?? null;
  // Raw base units never carry a symbol, so they cannot pass for a token amount.
  const formatAmountWithSymbol = (amount: bigint): string =>
    decimals !== null && collateralSymbol !== null
      ? `${formatAmount(amount)} ${collateralSymbol}`
      : formatAmount(amount);

  const mintDecimals = mintState.decimals;
  const parsedBetAmount =
    mintDecimals !== null &&
    Number.isInteger(mintDecimals) &&
    mintDecimals >= 0 &&
    mintDecimals <= 255 &&
    !mintState.isLoading &&
    mintState.error === null &&
    mintMatchesPool
      ? parseTokenAmount(betAmountInput.trim(), mintDecimals)
      : null;

  const derivedBettorAta = useMemo(() => {
    if (connected === null || poolMint === null) return null;
    try {
      return deriveAssociatedTokenAddress(connected, poolMint);
    } catch {
      return null;
    }
  }, [connected, poolMint]);

  const placeUseNativeSol = isNativeMint && placeNativeSol;

  const selectedBettorFundingAccount =
    parsedBetAmount !== null && parsedBetAmount > 0n
      ? selectSplFundingTokenAccount(
          mintState.accounts,
          derivedBettorAta,
          parsedBetAmount,
        )
      : null;

  const selectedOutcomeIndex = selectedOutcome > 0 ? selectedOutcome - 1 : 0;
  const currentOutcomePool =
    pool !== null ? pool.outcomePools[selectedOutcomeIndex] ?? 0n : 0n;
  const currentUserOutcomeStake =
    position?.outcomeStakes[selectedOutcomeIndex] ?? 0n;
  const userTotalStake = position?.totalStake ?? 0n;
  const maxStakeRemaining =
    pool !== null && pool.maxStakePerUser !== 0n
      ? userTotalStake >= pool.maxStakePerUser
        ? 0n
        : pool.maxStakePerUser - userTotalStake
      : null;
  const maxStakeExceeded =
    pool !== null &&
    maxStakeRemaining !== null &&
    parsedBetAmount !== null &&
    (parsedBetAmount > maxStakeRemaining || parsedBetAmount > pool.maxStakePerUser);
  // One token account funds the whole stake, so split balances do not add up.
  // Native SOL is only read when the transaction is built, so it is unknown here.
  const spendableBalance =
    placeUseNativeSol || !mintMatchesPool || mintState.totalAmount === null
      ? null
      : mintState.accounts.length === 0
        ? mintState.totalAmount
        : mintState.accounts.reduce(
            (highest, account) => (account.amount > highest ? account.amount : highest),
            0n,
          );
  const stakeBudget =
    pool !== null
      ? computePoolStakeBudget({
          balance: spendableBalance,
          maxStakePerUser: pool.maxStakePerUser,
          userTotalStake,
        })
      : 0n;
  const quickStakes = [
    { label: dict.uiV2.quickFill25, amount: (stakeBudget * 25n) / 100n },
    { label: dict.uiV2.quickFill50, amount: (stakeBudget * 50n) / 100n },
    { label: dict.uiV2.quickFillMax, amount: stakeBudget },
  ];
  const betAmountError =
    betAmountInput.trim() === ""
      ? undefined
      : mintState.isLoading
        ? undefined
        : parsedBetAmount === null || parsedBetAmount > MAX_UINT64
          ? dict.common.invalidInput
          : parsedBetAmount === 0n
            ? dict.errors.solana.ZeroAmount
            : maxStakeExceeded
              ? dict.errors.solana.MaxStakeExceeded
              : undefined;

  const bettingClosed =
    pool !== null && solanaClockNow !== null && solanaClockNow >= pool.bettingCloseTime;
  const canPlaceBetNow =
    isOpen && pool !== null && solanaClockNow !== null && solanaClockNow < pool.bettingCloseTime;
  const canVoidUnmatched =
    isOpen && pool !== null && bettingClosed && pool.activeOutcomesCount < 2;
  const canResolveNow =
    isOpen &&
    pool !== null &&
    solanaClockNow !== null &&
    solanaClockNow >= pool.bettingCloseTime &&
    solanaClockNow <= pool.resolveDeadline;
  const canTimeoutVoid =
    isOpen && pool !== null && solanaClockNow !== null && solanaClockNow > pool.resolveDeadline;

  const placeBetDisabled =
    !writeAllowed ||
    !connected ||
    pool === null ||
    pendingAction !== null ||
    !canPlaceBetNow ||
    mintState.isLoading ||
    mintState.decimals === null ||
    mintState.error !== null ||
    !mintMatchesPool ||
    parsedBetAmount === null ||
    parsedBetAmount <= 0n ||
    parsedBetAmount > MAX_UINT64 ||
    maxStakeExceeded ||
    selectedOutcome < 1 ||
    selectedOutcome > pool.numOutcomes ||
    (!placeUseNativeSol &&
      mintState.totalAmount !== null &&
      selectedBettorFundingAccount === null) ||
    (gateRequired && inviteCheck?.ok !== true);

  const claimPayout = pool !== null ? computePoolPayout(pool, position) : 0n;
  const canClosePosition =
    isResolved &&
    position !== null &&
    (position.claimed === true || claimPayout === 0n);

  const claimDisabled =
    !writeAllowed ||
    !connected ||
    pool === null ||
    pendingAction !== null ||
    pool.status !== "Resolved" ||
    position === null ||
    position.claimed ||
    claimPayout <= 0n ||
    parsedRecipient === null ||
    parsedRecipient === pool.vault;

  const closeDisabled =
    !writeAllowed ||
    !connected ||
    pool === null ||
    pendingAction !== null ||
    !canClosePosition ||
    parsedCloseDestination === null;

  const refreshAfterTx = async () => {
    setRefreshNonce((value) => value + 1);
    if (typeof solana.refreshSolanaClock === "function") {
      await solana.refreshSolanaClock();
    }
  };

  const handlePublishTerms = async () => {
    if (
      !companionUrl ||
      pool === null ||
      !effectivePayload ||
      termsVerification.status !== "verified"
    ) {
      return;
    }
    setTermsPublishBusy(true);
    setTermsPublishNotice(null);
    try {
      const ok = await publishTermsToCompanion({
        companionUrl,
        payload: effectivePayload,
        termsHash: pool.termsHash,
      });
      setTermsPublishNotice(
        ok ? dict.solana.tx.success : dict.common.rpcError,
      );
    } catch (error) {
      setTermsPublishNotice(
        error instanceof Error ? error.message : dict.common.rpcError,
      );
    } finally {
      setTermsPublishBusy(false);
    }
  };

  const requireSubmit = (): typeof solana.submitInstructions => {
    if (typeof solana.submitInstructions !== "function") {
      throw new Error(dict.solana.tx.notConnected);
    }
    return solana.submitInstructions;
  };

  const handleSignInvite = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (pool === null || connected === null) {
      setActionError(dict.solana.tx.notConnected);
      return;
    }
    if (!isGateSigner) {
      setActionError(dict.errors.solana.UnauthorizedCaller);
      return;
    }
    if (!writeAllowed) return;
    if (inviteBettorParsed === null || inviteDeadlineTs === null) {
      setActionError(dict.common.invalidInput);
      return;
    }
    if (solanaClockNow !== null && inviteDeadlineTs <= solanaClockNow) {
      setActionError(dict.errors.solana.SignatureExpired);
      return;
    }
    if (typeof solanaWallet?.signMessage !== "function") {
      setActionError(dict.solana.tx.notConnected);
      return;
    }
    setPendingAction("sign-invite");
    try {
      const message = formatSolanaPoolInviteMessage({
        programId: market.program,
        poolPda: market.market,
        createdSlot: pool.createdSlot,
        bettor: inviteBettorParsed,
        deadline: inviteDeadlineTs,
      });
      const signed = await solanaWallet.signMessage(message, "utf8");
      const signer = parseSolanaPubkey(signed.publicKey);
      if (signer !== connected || signer !== pool.gateSigner) {
        throw new Error(dict.errors.solana.InvalidSignature);
      }
      const signatureHex = `0x${bytesToHex(signed.signature)}`;
      const ticket: SolanaPoolInviteTicket = {
        ticketKind: "pool-invite",
        programId: market.program,
        pool: market.market,
        createdSlot: pool.createdSlot.toString(),
        bettor: inviteBettorParsed,
        deadline: inviteDeadlineTs.toString(),
        signer: pool.gateSigner,
        signature: signatureHex,
      };
      if (!verifySolanaPoolInviteTicket(ticket)) {
        throw new Error(dict.errors.solana.InvalidSignature);
      }
      setInviteSignature(signatureHex);
    } catch (error) {
      setActionError(describeError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handlePublishInviteTicket = async () => {
    setRelayNotice(null);
    setRelayError(null);
    if (!companionUrl || !inviteTicketJson || inviteMarketKey === null) return;
    setRelayBusy(true);
    try {
      const ok = await publishTicketToRelay({
        companionUrl,
        ticketKind: "solana-pool-invite",
        marketKey: inviteMarketKey,
        rawTicket: inviteTicketJson,
      });
      setRelayNotice(ok ? dict.solana.tx.success : dict.common.rpcError);
    } catch (error) {
      setRelayError(describeError(error, dict, market.program));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleFetchInviteTickets = async () => {
    setRelayNotice(null);
    setRelayError(null);
    if (!companionUrl || inviteMarketKey === null || pool === null) return;
    setRelayBusy(true);
    try {
      const rawTickets = await fetchTicketsFromRelay({
        companionUrl,
        ticketKind: "solana-pool-invite",
        marketKey: inviteMarketKey,
        verifyTicket: (rawTicket) => {
          try {
            const ticket = parseSolanaPoolInviteTicket(rawTicket);
            if (!verifySolanaPoolInviteTicket(ticket)) return false;
            return (
              ticket.programId === market.program &&
              ticket.pool === market.market &&
              ticket.createdSlot === pool.createdSlot.toString() &&
              ticket.signer === pool.gateSigner
            );
          } catch {
            return false;
          }
        },
      });
      let chosen: SolanaPoolInviteTicket | null = null;
      let count = 0;
      for (const rawTicket of rawTickets) {
        try {
          const ticket = parseSolanaPoolInviteTicket(rawTicket);
          if (!verifySolanaPoolInviteTicket(ticket)) continue;
          if (
            ticket.programId !== market.program ||
            ticket.pool !== market.market ||
            ticket.createdSlot !== pool.createdSlot.toString() ||
            ticket.signer !== pool.gateSigner
          ) {
            continue;
          }
          count += 1;
          if (chosen === null || (connected !== null && ticket.bettor === connected)) {
            chosen = ticket;
          }
        } catch {
          // Ignore malformed relay entries after local verification.
        }
      }
      if (chosen !== null) {
        setBettorInviteBettor(chosen.bettor);
        setBettorInviteDeadline(chosen.deadline);
        setBettorInviteSig(chosen.signature);
      }
      setRelayNotice(
        formatTemplate(dict.v11.relaySyncedCount, { count }),
      );
    } catch (error) {
      setRelayError(describeError(error, dict, market.program));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleImportInvite = () => {
    setActionError(null);
    setActionSuccess(null);
    setInviteImportError(null);
    if (pool === null || !writeAllowed) return;
    try {
      const ticket = parseSolanaPoolInviteTicket(inviteTicketInput);
      if (
        ticket.programId !== market.program ||
        ticket.pool !== market.market ||
        ticket.createdSlot !== pool.createdSlot.toString() ||
        ticket.signer !== pool.gateSigner ||
        !verifySolanaPoolInviteTicket(ticket)
      ) {
        throw new Error(dict.solana.poolDetail.inviteInvalid);
      }
      setBettorInviteBettor(ticket.bettor);
      setBettorInviteDeadline(ticket.deadline);
      setBettorInviteSig(ticket.signature);
      setInviteTicketInput("");
    } catch {
      setInviteImportError(dict.solana.poolDetail.inviteInvalid);
    }
  };

  const handlePlaceBet = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      pool === null ||
      connected === null ||
      parsedBetAmount === null ||
      parsedBetAmount <= 0n ||
      parsedBetAmount > MAX_UINT64 ||
      (!placeUseNativeSol &&
        mintState.totalAmount !== null &&
        selectedBettorFundingAccount === null)
    ) {
      return;
    }
    if (!canPlaceBetNow) {
      setActionError(dict.errors.solana.BettingClosed);
      return;
    }
    if (!writeAllowed) return;
    const gateCheck = gateRequired ? inviteCheck : ({ ok: true, mode: "public" } as const);
    if (gateCheck === null || !gateCheck.ok) {
      setActionError(inviteCheckText ?? dict.solana.poolDetail.inviteRequiredNotice);
      return;
    }
    const bettor = connected;
    const amount = parsedBetAmount;
    setPendingAction("place-bet");
    try {
      const clusterRpc = new SolanaRpcClient({ url: getSolanaRpcUrl(market.cluster) });
      const latestUserTotal = await clusterRpc.getPoolPositionTotalStake(
        market.program,
        market.market,
        bettor,
      );
      if (
        pool.maxStakePerUser !== 0n &&
        latestUserTotal + amount > pool.maxStakePerUser
      ) {
        setActionError(dict.errors.solana.MaxStakeExceeded);
        return;
      }

      let gateSignerAccount: string | undefined;
      let ed25519Ix: SolanaInstruction | null = null;
      let gateDeadline = 0n;
      if (gateRequired && gateCheck.mode === "ed25519") {
        ed25519Ix = buildEd25519VerifyInstruction(
          [{ pubkey: pool.gateSigner, signature: gateCheck.signatureBytes }],
          gateCheck.messageUtf8,
        );
        gateDeadline = gateCheck.deadline;
      } else if (gateRequired && gateCheck.mode === "direct-gate-signer") {
        gateSignerAccount = pool.gateSigner;
        gateDeadline = 0n;
      } else {
        gateDeadline = 0n;
      }

      const positionPda = derivePositionPda(market.program, market.market, bettor);
      let bettorTokenAccount: string | null = null;
      let wsolPrefix: SolanaInstruction[] = [];
      if (placeUseNativeSol) {
        const context = await readWsolFundingContext(clusterRpc, bettor, {
          existingAccounts: mintState.accounts,
        });
        if (context === null) {
          setActionError(dict.common.rpcError);
          return;
        }
        const plan = planWsolFundingInstructions({
          owner: bettor,
          requiredAmount: amount,
          existingAtaBalance: context.existingAtaBalance,
          nativeLamportsBalance: context.nativeLamportsBalance,
          ataExists: context.ataExists,
        });
        if (!plan.ok) {
          setActionError(
            formatTemplate(dict.errors.ERC20InsufficientBalance, {
              sender: bettor,
              balance: formatTokenAmount(
                context.nativeLamportsBalance,
                WSOL_DECIMALS,
              ),
              needed: formatTokenAmount(plan.neededLamports, WSOL_DECIMALS),
            }),
          );
          return;
        }
        bettorTokenAccount = plan.ata;
        wsolPrefix = [...plan.instructions];
      } else {
        bettorTokenAccount =
          mintState.totalAmount !== null
            ? selectedBettorFundingAccount
            : selectedBettorFundingAccount ?? derivedBettorAta;
        if (bettorTokenAccount === null) {
          setActionError(dict.solana.tx.invalidAmount);
          return;
        }
      }
      const placeBetIx = buildPlaceBetInstruction({
        programId: market.program,
        bettor,
        poolPda: market.market,
        positionPda,
        vaultPda: pool.vault,
        mint: pool.mint,
        bettorTokenAccount,
        ...(gateSignerAccount !== undefined ? { gateSignerAccount } : {}),
        args: {
          outcomeId: selectedOutcome,
          amount,
          expectedUserTotalBefore: latestUserTotal,
          gateDeadline,
          ed25519IxIndex: ed25519Ix !== null ? 0 : null,
        },
      });
      const assembled = assembleTransactionWithOptionalEd25519({
        ed25519Instruction: ed25519Ix,
        prefixInstructions: wsolPrefix,
        mainInstructions: [placeBetIx],
        feePayer: bettor,
      });
      const submit = requireSubmit();
      await submit(assembled.instructions, { cluster: market.cluster });
      setBetAmountInput("");
      setActionSuccess(dict.solana.poolDetail.placeBetSuccess);
      await refreshAfterTx();
    } catch (error) {
      setActionError(describeError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleVoidUnmatched = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (pool === null || connected === null || !writeAllowed) return;
    setPendingAction("void-unmatched");
    try {
      const submit = requireSubmit();
      await submit(
        [
          buildVoidUnmatchedPoolInstruction({
            programId: market.program,
            poolPda: market.market,
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.solana.tx.success);
      await refreshAfterTx();
    } catch (error) {
      setActionError(describeError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleTimeoutVoid = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (pool === null || connected === null || !writeAllowed) return;
    setPendingAction("timeout-void");
    try {
      const submit = requireSubmit();
      await submit(
        [
          buildTriggerTimeoutVoidPoolInstruction({
            programId: market.program,
            poolPda: market.market,
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.solana.tx.success);
      await refreshAfterTx();
    } catch (error) {
      setActionError(describeError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleClaim = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      pool === null ||
      connected === null ||
      parsedRecipient === null ||
      parsedRecipient === pool.vault ||
      !writeAllowed
    ) {
      return;
    }
    setPendingAction("claim");
    try {
      const submit = requireSubmit();
      const claimIx = buildClaimPoolInstruction({
        programId: market.program,
        bettor: connected,
        poolPda: market.market,
        positionPda: derivePositionPda(market.program, market.market, connected),
        vaultAuthPda: derivePoolAuthPda(market.program, market.market),
        vaultPda: pool.vault,
        mint: pool.mint,
        recipientTokenAccount: parsedRecipient,
      });
      const instructions = isNativeMint
        ? planWsolClaimInstructions({
            claimant: connected,
            recipientTokenAccount: parsedRecipient,
            unwrapToNativeSol: effectiveClaimUnwrap,
            claimInstruction: claimIx,
          }).instructions
        : [claimIx];
      await submit(instructions, { cluster: market.cluster });
      setActionSuccess(dict.solana.poolDetail.claimSuccess);
      await refreshAfterTx();
    } catch (error) {
      setActionError(describeError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleClosePosition = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (pool === null || connected === null || !canClosePosition || !writeAllowed) return;
    if (parsedCloseDestination === null) {
      setActionError(dict.solana.tx.invalidPubkey);
      return;
    }
    setPendingAction("close-position");
    try {
      const submit = requireSubmit();
      await submit(
        [
          buildCloseClaimedPositionInstruction({
            programId: market.program,
            bettor: connected,
            poolPda: market.market,
            positionPda: derivePositionPda(market.program, market.market, connected),
            destinationLamports: parsedCloseDestination,
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.solana.poolDetail.closePositionSuccess);
      setPosition(null);
      await refreshAfterTx();
    } catch (error) {
      setActionError(describeError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  if (pool === null && tombstone !== null) {
    return <SolanaPoolTombstoneView market={market} tombstone={tombstone} />;
  }

  if (isLoading && pool === null) {
    return (
      <div className="flex items-center gap-2 text-sm text-[var(--muted)]">
        <Spinner />
        {dict.common.loading}
      </div>
    );
  }

  if (pool === null) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight">
          {dict.solana.poolDetail.title}
        </h1>
        <InlineAlert tone="plain" title={dict.common.notFound}>
          {fetchError ?? dict.common.rpcError}
        </InlineAlert>
      </div>
    );
  }

  const optimisticResolver =
    pool.resolver.kind === "OptimisticBond" ? pool.resolver : null;
  const legacyProgram = isLegacyMarketProgram(market.program, resolvedForMarket);
  const programUnverified = programVerification === "unverified-program";
  const showUpgradeableProgramWarning =
    market.cluster === "mainnet-beta" &&
    immutability !== null &&
    immutability.upgradeAuthority !== null;
  const showMissingProgramWarning =
    immutability !== null &&
    !immutability.checking &&
    immutability.rpcError === null &&
    (!immutability.exists || !immutability.executable);
  const showUnverifiedPythWarning = isPythResolver && !pythFeedVerified;
  const writeBlockedNotice =
    programUnverified && !unverifiedProgramAck
      ? dict.solana.warnings.unverifiedProgramCheckbox
      : showUpgradeableProgramWarning && !upgradeableProgramAck
        ? dict.solana.warnings.upgradeableProgramCheckbox
        : showUnverifiedPythWarning && !unverifiedPythAck
          ? dict.solana.warnings.unverifiedPythCheckbox
          : market.cluster === "mainnet-beta"
            ? dict.solana.program.notChecked
            : null;
  const inviteStudioCard = gateRequired ? (
    <Card
      title={dict.solana.poolDetail.inviteTitle}
      description={dict.solana.poolDetail.inviteDescription}
    >
      <div className="space-y-4">
        {gateRequired && inviteCheck?.ok !== true ? (
          <div className="space-y-2">
            <InlineAlert tone="plain">
              {dict.solana.poolDetail.inviteRequiredNotice}
            </InlineAlert>
            {inviteCheckText &&
            inviteCheckText !== dict.solana.poolDetail.inviteRequiredNotice ? (
              <InlineAlert tone="plain">{inviteCheckText}</InlineAlert>
            ) : null}
          </div>
        ) : null}
        {isGateSigner ? (
          <div className="space-y-3">
            <dl>
              <DataRow label={dict.solana.desks.pool.gateSignerLabel}>
                <span className="break-all font-mono-tabular">{pool.gateSigner}</span>
              </DataRow>
            </dl>
            <Field label={dict.solana.poolDetail.inviteBettorLabel}>
              <input
                type="text"
                value={inviteBettorInput}
                onChange={(event) => {
                  setInviteBettorInput(event.target.value);
                  setInviteSignature("");
                }}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <DeadlineInput
              label={dict.solana.poolDetail.inviteDeadlineLabel}
              value={inviteDeadlineLocal}
              onChange={(value) => {
                setInviteDeadlineLocal(value);
                setInviteSignature("");
              }}
            />
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleSignInvite()}
                disabled={!writeAllowed || pendingAction !== null}
                className={PRIMARY_BUTTON_CLASS}
              >
                {pendingAction === "sign-invite" ? <Spinner /> : null}
                {dict.solana.poolDetail.inviteSignAction}
              </button>
            </div>
            <Field label={dict.solana.poolDetail.inviteSignatureLabel}>
              <textarea
                value={inviteSignature}
                readOnly
                rows={2}
                spellCheck={false}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            {inviteSignature ? (
              <CopyButton
                value={inviteSignature}
                label={dict.common.copy}
                className={SECONDARY_BUTTON_CLASS}
              />
            ) : null}
            {inviteLink ? (
              <div className="space-y-1">
                <p className="text-[13px] font-medium">
                  {dict.solana.desks.common.shareLinkLabel}
                </p>
                <p className="break-all rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 font-mono-tabular text-xs">
                  {inviteLink}
                </p>
                <CopyButton
                  value={inviteLink}
                  label={dict.solana.desks.common.copyLinkAction}
                  className={PRIMARY_BUTTON_CLASS}
                />
              </div>
            ) : null}
            {inviteTicketJson ? (
              <div className="space-y-1">
                <p className="text-[13px] font-medium">
                  {dict.solana.poolDetail.inviteTicketLabel}
                </p>
                <p className="break-all rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 font-mono-tabular text-xs">
                  {inviteTicketJson}
                </p>
                <CopyButton
                  value={inviteTicketJson}
                  label={dict.common.copy}
                  className={SECONDARY_BUTTON_CLASS}
                />
              </div>
            ) : null}
            <div className="space-y-3 rounded-xl border border-dashed border-[var(--border)] p-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handlePublishInviteTicket()}
                  disabled={
                    relayBusy ||
                    companionUrl === null ||
                    inviteTicketJson === null
                  }
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {relayBusy ? <Spinner /> : null}
                  {dict.v11.publishToRelayAction}
                </button>
                <button
                  type="button"
                  onClick={() => void handleFetchInviteTickets()}
                  disabled={relayBusy || companionUrl === null}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {dict.v11.fetchFromRelayAction}
                </button>
              </div>
              {relayNotice ? (
                <InlineAlert tone="plain">{relayNotice}</InlineAlert>
              ) : null}
              {relayError ? (
                <InlineAlert tone="plain">{relayError}</InlineAlert>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <Field label={dict.solana.poolDetail.inviteBettorLabel}>
              <input
                type="text"
                value={bettorInviteBettor}
                onChange={(event) => setBettorInviteBettor(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field label={dict.solana.poolDetail.inviteDeadlineLabel}>
              <input
                type="text"
                inputMode="numeric"
                value={bettorInviteDeadline}
                onChange={(event) => setBettorInviteDeadline(event.target.value)}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field label={dict.solana.poolDetail.inviteSignatureLabel}>
              <textarea
                value={bettorInviteSig}
                onChange={(event) => setBettorInviteSig(event.target.value)}
                rows={2}
                spellCheck={false}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field label={dict.solana.poolDetail.inviteTicketLabel}>
              <textarea
                value={inviteTicketInput}
                onChange={(event) => setInviteTicketInput(event.target.value)}
                rows={2}
                spellCheck={false}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <button
              type="button"
              onClick={handleImportInvite}
              disabled={!writeAllowed || pendingAction !== null}
              className={SECONDARY_BUTTON_CLASS}
            >
              {dict.solana.poolDetail.inviteImportAction}
            </button>
            {inviteImportError ? (
              <InlineAlert tone="plain">{inviteImportError}</InlineAlert>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleFetchInviteTickets()}
                disabled={relayBusy || companionUrl === null}
                className={SECONDARY_BUTTON_CLASS}
              >
                {relayBusy ? <Spinner /> : null}
                {dict.v11.fetchFromRelayAction}
              </button>
            </div>
            {relayNotice ? (
              <InlineAlert tone="plain">{relayNotice}</InlineAlert>
            ) : null}
            {relayError ? (
              <InlineAlert tone="plain">{relayError}</InlineAlert>
            ) : null}
          </div>
        )}
      </div>
    </Card>
  ) : null;

  const witnessStudio =
    pool.resolver.kind === "SocialMultisigInline" ||
    pool.resolver.kind === "SocialMultisigSet" ? (
      <SolanaWitnessStudio
        programId={market.program}
        marketKind="Pool"
        marketPda={market.market}
        createdSlot={pool.createdSlot}
        numOutcomes={pool.numOutcomes}
        expiry={pool.expiry}
        resolveDeadline={pool.resolveDeadline}
        resolver={pool.resolver}
        outcomeLabels={outcomeLabels}
        writeAllowed={writeAllowed}
        onResolved={refreshAfterTx}
        cluster={market.cluster}
        marketStatus={pool.status}
      />
    ) : null;

  const outcomeCount = Math.min(Math.max(pool.numOutcomes, 0), MAX_OUTCOMES);
  const outcomes = Array.from({ length: outcomeCount }, (_, index) => {
    const outcome = index + 1;
    const amount = pool.outcomePools[index] ?? 0n;
    return {
      index: outcome,
      label: outcomeLabelAt(outcome),
      amount,
      userStake: position?.outcomeStakes[index] ?? 0n,
      ...computeImpliedOdds(pool.totalPool, amount),
    };
  });
  const resolverLabel = pythConfig
    ? dict.solana.pyth.title
    : inlineResolver
      ? dict.solana.witness.inlineTitle
      : setResolver
        ? dict.solana.witness.setTitle
        : dict.resolvers.optimisticBond.title;
  const statusTone = SOLANA_STATUS_TONES[pool.status];
  const preCloseOpen =
    isOpen && solanaClockNow !== null && solanaClockNow < pool.bettingCloseTime;
  const isWitnessOrArbiter =
    inlineResolver
      ? isAddressInList(connected, inlineResolver.config.witnesses, true)
      : optimisticResolver && optimisticResolver.config.arbiters.kind === "Inline"
        ? isAddressInList(connected, optimisticResolver.config.arbiters.arbiters, true)
        : false;
  const canResolveNowForBanner =
    canResolveNow &&
    pool.activeOutcomesCount >= 2 &&
    (inlineResolver
      ? inlineResolver.config.allowEarlyResolve ||
        (solanaClockNow !== null && solanaClockNow >= pool.expiry)
      : setResolver
        ? setResolver.config.allowEarlyResolve ||
          (solanaClockNow !== null && solanaClockNow >= pool.expiry)
        : optimisticResolver
          ? optimisticResolver.config.allowEarlyPropose ||
            (solanaClockNow !== null && solanaClockNow >= pool.expiry)
          : pythConfig
            ? pythConfig.mode === "TouchGte" ||
              pythConfig.mode === "TouchLte" ||
              (solanaClockNow !== null && solanaClockNow >= pool.expiry)
            : solanaClockNow !== null && solanaClockNow >= pool.expiry);
  const roleStatus = isResolved ? "resolved" : bettingClosed ? "locked" : "open";
  const clusterMismatch = activeCluster !== market.cluster;
  const betTxSteps =
    parsedBetAmount !== null && parsedBetAmount > 0n
      ? buildFundingTxSteps({
          family: "solana",
          confirmActionLabel: dict.solana.poolDetail.placeBetAction,
          tokenSymbol: collateralSymbol ?? "",
          requiredAmount: parsedBetAmount,
          useNativeWrap: placeUseNativeSol,
          dict,
        })
      : [];
  const placeBetDisabledReason: { reason: string; showSwitch?: boolean } | null =
    !placeBetDisabled || pendingAction !== null
      ? null
      : !connected
        ? { reason: dict.txSteps.reasons.connectWallet }
        : clusterMismatch
          ? {
              reason: formatTemplate(dict.txSteps.reasons.wrongNetwork, {
                network: dict.solana.clusters[market.cluster],
              }),
              showSwitch: true,
            }
          : !writeAllowed
            ? { reason: dict.txSteps.reasons.securityAckRequired }
            : bettingClosed
              ? { reason: dict.txSteps.reasons.deadlinePassed }
              : gateRequired && inviteCheck?.ok !== true
                ? { reason: inviteCheckText ?? dict.txSteps.reasons.inviteRequired }
                : betAmountError
                  ? { reason: betAmountError }
                  : parsedBetAmount === null || parsedBetAmount <= 0n
                    ? { reason: dict.txSteps.reasons.enterValidAmount }
                    : !placeUseNativeSol &&
                        mintState.totalAmount !== null &&
                        selectedBettorFundingAccount === null
                      ? {
                          reason: formatShortfallReason({
                            balance: mintState.totalAmount,
                            needed: parsedBetAmount,
                            decimals,
                            symbol: collateralSymbol ?? "",
                            dict,
                          }),
                        }
                      : { reason: dict.txSteps.reasons.loadingMetadata };
  const claimDisabledReason: { reason: string; showSwitch?: boolean } | null =
    !claimDisabled || pendingAction !== null
      ? null
      : !connected
        ? { reason: dict.txSteps.reasons.connectWallet }
        : clusterMismatch
          ? {
              reason: formatTemplate(dict.txSteps.reasons.wrongNetwork, {
                network: dict.solana.clusters[market.cluster],
              }),
              showSwitch: true,
            }
          : !writeAllowed
            ? { reason: dict.txSteps.reasons.securityAckRequired }
            : position?.claimed === true
              ? { reason: dict.txSteps.reasons.alreadyClaimed }
              : claimPayout <= 0n
                ? { reason: dict.txSteps.reasons.nothingToClaim }
                : parsedRecipient === null || parsedRecipient === pool.vault
                  ? { reason: dict.txSteps.reasons.invalidRecipient }
                  : { reason: dict.txSteps.reasons.loadingMetadata };

  const hero = (
    <SolanaDetailHero
      title={dict.solana.poolDetail.title}
      market={market}
      liveStatus={liveSync.status}
      pills={
        <>
          <StatusPill tone={statusTone}>{statusLabel}</StatusPill>
          {programUnverified ? (
            <StatusPill tone="no">{dict.solana.warnings.unverifiedProgramBadge}</StatusPill>
          ) : null}
          {pythConfig && pythFeedVerified && !programUnverified ? (
            <StatusPill tone="yes">{dict.solana.pyth.verifiedFeedBadge}</StatusPill>
          ) : null}
          {pythConfig && !pythFeedVerified ? (
            <StatusPill tone="warn">{dict.solana.warnings.unverifiedPythBadge}</StatusPill>
          ) : null}
          {showUpgradeableProgramWarning ? (
            <StatusPill tone="warn">{dict.solana.warnings.upgradeableProgramBadge}</StatusPill>
          ) : null}
          <NotifyBell market={market} />
        </>
      }
    >
      <SolanaChallengeBanners
        clockNow={solanaClockNow}
        optimisticState={optimisticState}
        resolver={pool.resolver}
        expiry={pool.expiry}
        outcomeLabels={outcomeLabels}
      />
      <SolanaClusterMismatchAlert
        marketCluster={market.cluster}
        activeCluster={activeCluster}
        onSwitch={setActiveCluster}
      />
      <SolanaActionFeedback error={actionError} success={actionSuccess} />
      {programUnverified ? (
        <SolanaRiskGateCard
          title={dict.solana.warnings.unverifiedProgramTitle}
          description={dict.solana.warnings.unverifiedProgramDescription}
          rows={[
            { label: dict.solana.program.programIdLabel, value: market.program },
            {
              label: dict.solana.warnings.unverifiedProgramCanonicalLabel,
              value:
                resolvedForMarket.programId ??
                dict.solana.warnings.unverifiedProgramNoCanonical,
            },
          ]}
          acknowledgement={{
            label: dict.solana.warnings.unverifiedProgramCheckbox,
            checked: unverifiedProgramAck,
            onChange: setUnverifiedProgramAck,
          }}
        />
      ) : null}
      {showMissingProgramWarning && immutability ? (
        <SolanaRiskGateCard
          title={
            immutability.exists
              ? dict.solana.warnings.programNonExecutableTitle
              : dict.solana.warnings.programMissingTitle
          }
          description={
            immutability.exists
              ? dict.solana.warnings.programNonExecutableDescription
              : dict.solana.warnings.programMissingDescription
          }
        />
      ) : null}
      {showUpgradeableProgramWarning && immutability ? (
        <SolanaRiskGateCard
          title={dict.solana.warnings.upgradeableProgramTitle}
          description={dict.solana.warnings.upgradeableProgramDescription}
          rows={[
            {
              label: dict.solana.warnings.upgradeableProgramAuthorityLabel,
              value: immutability.upgradeAuthority,
            },
            { label: dict.solana.program.programIdLabel, value: market.program },
          ]}
          acknowledgement={{
            label: dict.solana.warnings.upgradeableProgramCheckbox,
            checked: upgradeableProgramAck,
            onChange: setUpgradeableProgramAck,
          }}
        />
      ) : null}
      {showUnverifiedPythWarning && pythConfig ? (
        <SolanaRiskGateCard
          title={dict.solana.warnings.unverifiedPythTitle}
          description={dict.solana.warnings.unverifiedPythDescription}
          rows={[
            {
              label: dict.solana.warnings.unverifiedPythFeedIdLabel,
              value: pythConfig.feedId,
            },
          ]}
          acknowledgement={{
            label: dict.solana.warnings.unverifiedPythCheckbox,
            checked: unverifiedPythAck,
            onChange: setUnverifiedPythAck,
          }}
        />
      ) : null}
      <PostCreationCard
        marketKey={buildPostCreationSolanaKey(
          market.cluster,
          "pool",
          market.program,
          market.market,
        )}
        shareQuery={(() => {
          try {
            return buildSolanaMarketQuery({
              cluster: market.cluster,
              kind: market.kind,
              program: market.program,
              market: market.market,
              ...(shareablePayload ? { payload: shareablePayload } : {}),
              ...(market.cid ? { cid: market.cid } : {}),
            });
          } catch {
            return "";
          }
        })()}
      />
      <RoleContextBanner
        input={{
          kind: "pool",
          status: roleStatus,
          connected: connected !== null,
          isMaker: connected !== null && connected === pool.creator,
          isParticipant: userTotalStake > 0n,
          isInvitedBettor:
            gateRequired &&
            (inviteCheck?.ok === true ||
              (connected !== null && connected === market.inviteBettor)),
          isWitnessOrArbiter,
          isVoidOutcome: isResolved && pool.finalOutcome === 0,
          alreadyClaimed: position?.claimed === true,
          claimablePayout: claimPayout,
          entryOpen: isOpen && !bettingClosed,
          canResolveNow: canResolveNowForBanner,
          canTimeoutVoid,
          payoutDisplay: isResolved ? formatAmountWithSymbol(claimPayout) : null,
        }}
        targetIds={{ resolve: SOLANA_RESOLUTION_ANCHOR }}
      />
    </SolanaDetailHero>
  );

  const activeSlip = isOpen ? (
    <div id="market-slip" className="scroll-mt-24 space-y-6">
      <SolanaSlipCard
        title={dict.uiV2.betSlipTitle}
        badge={
          <StatusPill tone={bettingClosed ? "warn" : statusTone}>
            {bettingClosed ? dict.uiV2.closedLabel : statusLabel}
          </StatusPill>
        }
      >
        <SolanaSlipSection
          title={dict.solana.poolDetail.placeBetTitle}
          description={dict.solana.poolDetail.placeBetDescription}
        >
          {bettingClosed ? (
            <InlineAlert tone="warn">{dict.errors.solana.BettingClosed}</InlineAlert>
          ) : null}
          {!connected ? (
            <p className="text-sm text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
          ) : null}
          {gateRequired && inviteCheck?.ok !== true ? (
            <InlineAlert tone="warn">
              {inviteCheckText ?? dict.solana.poolDetail.inviteRequiredNotice}
            </InlineAlert>
          ) : null}
          {!writeAllowed && writeBlockedNotice ? (
            <p className="text-xs font-medium text-[var(--warn-fg)]">{writeBlockedNotice}</p>
          ) : null}

          <div className="space-y-2">
            <p className="text-[13px] font-medium">{dict.uiV2.selectOutcomeLabel}</p>
            <div
              role="group"
              aria-label={dict.uiV2.selectOutcomeLabel}
              className={`grid gap-2.5 ${
                outcomes.length === 2
                  ? "grid-cols-2"
                  : "max-h-96 grid-cols-1 overflow-y-auto pr-1 sm:grid-cols-2"
              }`}
            >
              {outcomes.map((outcome) => (
                <SolanaOutcomeTile
                  key={outcome.index}
                  outcome={outcome.index}
                  label={outcome.label}
                  probability={formatBpsPercent(outcome.probabilityBps)}
                  multiplier={
                    outcome.amount > 0n ? formatBpsDecimal(outcome.multiplierBps, "×") : "—"
                  }
                  caption={
                    outcome.userStake > 0n
                      ? `${dict.solana.poolDetail.yourStakeLabel}: ${formatAmountWithSymbol(
                          outcome.userStake,
                        )}`
                      : undefined
                  }
                  selected={selectedOutcome === outcome.index}
                  onSelect={() => setSelectedOutcome(outcome.index)}
                />
              ))}
            </div>
          </div>

          <Field
            label={dict.solana.poolDetail.betAmountLabel}
            hint={
              maxStakeRemaining !== null
                ? `${dict.solana.desks.pool.maxStakePerUserLabel}: ${formatAmountWithSymbol(
                    pool.maxStakePerUser,
                  )}`
                : undefined
            }
            error={betAmountError}
          >
            <input
              type="text"
              inputMode="decimal"
              value={betAmountInput}
              onChange={(event) => setBetAmountInput(event.target.value)}
              placeholder="0"
              spellCheck={false}
              autoComplete="off"
              className={`${INPUT_CLASS} py-3 font-mono-tabular text-lg font-semibold`}
            />
          </Field>
          <div
            role="group"
            aria-label={dict.solana.poolDetail.betAmountLabel}
            className="grid grid-cols-3 gap-2"
          >
            {quickStakes.map(({ label, amount }) => (
              <button
                key={label}
                type="button"
                disabled={
                  amount <= 0n || decimals === null || !canPlaceBetNow || pendingAction !== null
                }
                onClick={() => {
                  if (decimals === null) return;
                  setBetAmountInput(formatTokenAmount(amount, decimals));
                }}
                className={`${SMALL_BUTTON_CLASS} py-2`}
              >
                {label}
              </button>
            ))}
          </div>
          <dl>
            <DataRow label={dict.solana.poolDetail.yourTotalStakeLabel}>
              <span title={userTotalStake.toString()}>
                {formatAmountWithSymbol(userTotalStake)}
              </span>
            </DataRow>
          </dl>
          {isNativeMint ? (
            <SolanaToggleRow
              label={dict.v11.useNativeSolLabel}
              checked={placeNativeSol}
              onChange={setPlaceNativeSol}
            />
          ) : null}
          <SlippageSimulatorCard
            decimals={decimals}
            symbol={collateralSymbol ?? ""}
            additionalStake={parsedBetAmount ?? 0n}
            existingUserOutcomeStake={currentUserOutcomeStake}
            existingUserTotalStake={userTotalStake}
            existingOutcomePool={currentOutcomePool}
            existingTotalPool={pool.totalPool}
          />
          {connected &&
          !placeUseNativeSol &&
          mintState.totalAmount !== null &&
          parsedBetAmount !== null &&
          parsedBetAmount > 0n &&
          selectedBettorFundingAccount === null ? (
            <InlineAlert tone="warn">
              {formatTemplate(dict.errors.ERC20InsufficientBalance, {
                sender: connected,
                balance: formatAmount(mintState.totalAmount),
                needed: formatAmount(parsedBetAmount),
              })}
            </InlineAlert>
          ) : null}
          {(() => {
            const poolReceipt =
              parsedBetAmount !== null && parsedBetAmount > 0n
                ? computePoolOutcomeReceiptMath({
                    additionalStake: parsedBetAmount,
                    existingUserOutcomeStake: currentUserOutcomeStake,
                    existingUserTotalStake: userTotalStake,
                    existingOutcomePool: currentOutcomePool,
                    existingTotalPool: pool.totalPool,
                  })
                : null;
            return poolReceipt ? (
              <OutcomeReceiptPreview
                stake={poolReceipt.stake}
                totalPayoutOnWin={poolReceipt.totalPayoutOnWin}
                refundOnVoid={poolReceipt.refundOnVoid}
                decimals={decimals}
                symbol={collateralSymbol ?? ""}
                irreversibleNote={dict.outcomeReceipt.poolIrreversibleNote}
              />
            ) : null;
          })()}
          <TxStepProgress
            steps={betTxSteps}
            activeIndex={pendingAction === "place-bet" ? 0 : null}
          />
          <button
            type="button"
            onClick={() => void handlePlaceBet()}
            disabled={placeBetDisabled}
            className={`${PRIMARY_BUTTON_CLASS} w-full py-3`}
          >
            {pendingAction === "place-bet" ? <Spinner /> : null}
            {dict.solana.poolDetail.placeBetAction}
          </button>
          <ActionReasonHint
            reason={placeBetDisabledReason?.reason}
            actionLabel={
              placeBetDisabledReason?.showSwitch ? dict.wallet.switchNetwork : undefined
            }
            onAction={
              placeBetDisabledReason?.showSwitch
                ? () => setActiveCluster(market.cluster)
                : undefined
            }
          />
        </SolanaSlipSection>

        {canVoidUnmatched ? (
          <SolanaSlipSection
            title={dict.solana.poolDetail.voidUnmatchedTitle}
            description={dict.solana.poolDetail.voidUnmatchedDescription}
          >
            <button
              type="button"
              onClick={() => void handleVoidUnmatched()}
              disabled={!writeAllowed || pendingAction !== null || !connected}
              className={`${SECONDARY_BUTTON_CLASS} w-full`}
            >
              {pendingAction === "void-unmatched" ? <Spinner /> : null}
              {dict.solana.poolDetail.voidUnmatchedAction}
            </button>
          </SolanaSlipSection>
        ) : null}

        {canTimeoutVoid ? (
          <div id="market-timeout" className="scroll-mt-24">
            <SolanaSlipSection
              title={dict.solana.poolDetail.timeoutVoidTitle}
              description={dict.solana.poolDetail.timeoutVoidDescription}
            >
              <button
                type="button"
                onClick={() => void handleTimeoutVoid()}
                disabled={!writeAllowed || pendingAction !== null || !connected}
                className={`${SECONDARY_BUTTON_CLASS} w-full`}
              >
                {pendingAction === "timeout-void" ? <Spinner /> : null}
                {dict.solana.poolDetail.timeoutVoidAction}
              </button>
            </SolanaSlipSection>
          </div>
        ) : null}
      </SolanaSlipCard>
      {isGateSigner ? null : inviteStudioCard}
    </div>
  ) : null;

  const main = (
    <>
      <SolanaMarketHeroCard
        kindLabel={dict.solana.program.kindPool}
        resolverLabel={resolverLabel}
        potLabel={dict.solana.poolDetail.totalPoolLabel}
        potValue={formatAmountWithSymbol(pool.totalPool)}
        potTitle={pool.totalPool.toString()}
        odds={{
          outcomes,
          totalPool: pool.totalPool,
          winningOutcome: isResolved ? pool.finalOutcome : null,
        }}
        lifecycle={{
          stage: isResolved ? 3 : bettingClosed ? 2 : 1,
          createdDetail: formatUtcTimestamp(pool.createdAt),
          openDetail:
            isOpen && !bettingClosed
              ? describeSolanaCountdown(
                  dict.uiV2.closesIn,
                  pool.bettingCloseTime,
                  solanaClockNow,
                )
              : null,
          lockedDetail:
            isOpen && bettingClosed
              ? describeSolanaCountdown(dict.uiV2.expiresIn, pool.expiry, solanaClockNow)
              : null,
          settledDetail: isResolved ? finalOutcomeLabel : null,
        }}
        stats={[
          {
            label: dict.solana.poolDetail.activeOutcomesLabel,
            value: `${pool.activeOutcomesCount} / ${pool.numOutcomes}`,
          },
          {
            label: dict.solana.poolDetail.yourTotalStakeLabel,
            value: formatAmountWithSymbol(userTotalStake),
            title: userTotalStake.toString(),
          },
          {
            label: dict.solana.desks.pool.maxStakePerUserLabel,
            value:
              pool.maxStakePerUser === 0n
                ? dict.common.none
                : formatAmountWithSymbol(pool.maxStakePerUser),
            title: pool.maxStakePerUser.toString(),
          },
          {
            label: dict.solana.desks.pool.bettingCloseTimeLabel,
            value: formatUtcTimestamp(pool.bettingCloseTime),
            title: pool.bettingCloseTime.toString(),
          },
          {
            label: dict.solana.desks.pool.expiryLabel,
            value: formatUtcTimestamp(pool.expiry),
            title: pool.expiry.toString(),
          },
          {
            label: dict.solana.desks.pool.resolveDeadlineLabel,
            value: formatUtcTimestamp(pool.resolveDeadline),
            title: pool.resolveDeadline.toString(),
          },
        ]}
      />

      <TermsVerificationCard
        title={dict.terms.title}
        termsHash={pool.termsHash}
        status={termsVerification.status}
        envelope={termsVerification.envelope}
        recoverySource={recoverySource}
        hideOutcomes={isPythResolver}
        showManualInput={showPayloadInput}
        manualPayload={userPayload}
        onManualPayloadChange={setUserPayload}
        onClearManualPayload={() => setUserPayload("")}
        companionUrl={companionUrl}
        canPublish={Boolean(effectivePayload) && termsVerification.status === "verified"}
        publishing={termsPublishBusy}
        publishMessage={termsPublishNotice}
        onPublish={handlePublishTerms}
      />

      <Card
        title={dict.solana.poolDetail.oddsTitle}
        description={dict.solana.poolDetail.oddsDescription}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          {outcomes.map((outcome) => {
            const isWinner = isResolved && pool.finalOutcome === outcome.index;
            return (
              <div
                key={outcome.index}
                className={`space-y-3 rounded-xl border p-4 ${
                  isWinner
                    ? "border-[var(--yes-border)] bg-[var(--yes-soft)]"
                    : "border-[var(--border)] bg-[var(--surface)]"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 break-words text-sm font-semibold">
                    {`${outcome.index} · ${outcome.label}`}
                  </p>
                  {isWinner ? (
                    <StatusPill tone="yes">{dict.common.winner}</StatusPill>
                  ) : null}
                </div>
                <div
                  className="h-2 w-full overflow-hidden rounded-full bg-[var(--border)]"
                  aria-hidden
                >
                  <div
                    className={`h-full rounded-full ${
                      outcome.index === 1
                        ? "bg-[var(--yes)]"
                        : outcome.index === 2
                          ? "bg-[var(--no)]"
                          : "bg-[var(--fg)]"
                    }`}
                    style={{ width: `${Math.min(100, Number(outcome.probabilityBps) / 100)}%` }}
                  />
                </div>
                <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                  {[
                    {
                      label: dict.solana.poolDetail.shareLabel,
                      value: formatBpsPercent(outcome.probabilityBps),
                    },
                    {
                      label: dict.solana.poolDetail.multiplierLabel,
                      value: outcome.amount > 0n ? formatBpsDecimal(outcome.multiplierBps) : "—",
                    },
                    {
                      label: dict.solana.poolDetail.outcomePoolLabel,
                      value: formatAmountWithSymbol(outcome.amount),
                      title: outcome.amount.toString(),
                    },
                    {
                      label: dict.solana.poolDetail.yourStakeLabel,
                      value: formatAmountWithSymbol(outcome.userStake),
                      title: outcome.userStake.toString(),
                    },
                  ].map((row) => (
                    <div key={row.label} className="min-w-0">
                      <dt className="text-[var(--muted)]">{row.label}</dt>
                      <dd title={row.title} className="break-words font-mono-tabular font-medium">
                        {row.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            );
          })}
        </div>
      </Card>

      <div id={SOLANA_RESOLUTION_ANCHOR} className="scroll-mt-28 space-y-6 empty:hidden">
        {optimisticResolver ? (
          <ResolutionRulesDisclosure collapsed={preCloseOpen}>
            <SolanaOptimisticStudio
              cluster={market.cluster}
              programId={market.program}
              marketKind="Pool"
              marketPda={market.market}
              marketVaultPda={pool.vault}
              createdSlot={pool.createdSlot}
              marketStatus={pool.status}
              mint={pool.mint}
              mintDecimals={decimals}
              numOutcomes={pool.numOutcomes}
              outcomeLabels={outcomeLabels}
              observationStart={pool.bettingCloseTime}
              expiry={pool.expiry}
              resolveDeadline={pool.resolveDeadline}
              config={optimisticResolver.config}
              writeAllowed={writeAllowed && !legacyProgram}
              onUpdated={refreshAfterTx}
            />
          </ResolutionRulesDisclosure>
        ) : null}

        {canResolveNow && optimisticResolver === null ? (
          <div className="space-y-3">
            <div>
              <h2 className="text-base font-semibold tracking-tight">
                {dict.solana.poolDetail.resolveTitle}
              </h2>
              <p className="mt-1 text-sm text-[var(--muted)]">
                {dict.solana.poolDetail.resolveDescription}
              </p>
            </div>
            {pythConfig ? (
              <SolanaPythStudio
                programId={market.program}
                marketKind="Pool"
                marketPda={market.market}
                observationStart={pool.bettingCloseTime}
                expiry={pool.expiry}
                resolveDeadline={pool.resolveDeadline}
                config={pythConfig}
                outcomeLabels={{
                  outcome1: outcomeLabelAt(1),
                  outcome2: outcomeLabelAt(2),
                }}
                writeAllowed={writeAllowed}
                onResolved={refreshAfterTx}
                cluster={market.cluster}
              />
            ) : (
              witnessStudio
            )}
          </div>
        ) : null}

        {isResolved ? witnessStudio : null}
      </div>

      {isOpen && !isGateSigner ? null : inviteStudioCard}

      <ResolutionRulesDisclosure collapsed={preCloseOpen}>
        <Card
          title={dict.common.resolver}
          badge={
            pythConfig && !programUnverified ? (
              <StatusPill tone={pythFeedVerified ? "yes" : "warn"}>
                {pythFeedVerified
                  ? dict.solana.pyth.verifiedFeedBadge
                  : dict.solana.warnings.unverifiedPythBadge}
              </StatusPill>
            ) : null
          }
        >
          {pythConfig ? (
            <dl>
              <DataRow label={dict.solana.pyth.feedLabel}>
                <span className="break-all font-mono-tabular">{pythConfig.feedId}</span>
              </DataRow>
              <DataRow label={dict.solana.pyth.modeLabel}>
                {dict.solana.pyth.modes[pythConfig.mode]}
              </DataRow>
              <DataRow label={dict.solana.pyth.targetPriceLabel}>
                {formatPythPrice(pythConfig.targetPrice, pythConfig.expectedExpo)}
              </DataRow>
              <DataRow label={dict.solana.pyth.expectedExpoLabel}>
                {pythConfig.expectedExpo.toString()}
              </DataRow>
              <DataRow label={dict.solana.pyth.maxConfLabel}>
                {pythConfig.maxConf.toString()}
              </DataRow>
              <DataRow label={dict.solana.pyth.maxStalenessLabel}>
                {pythConfig.maxStaleness.toString()}
              </DataRow>
              <DataRow label={dict.solana.pyth.touchChallengeWindowLabel}>
                {pythConfig.touchChallengeWindow.toString()}
              </DataRow>
            </dl>
          ) : inlineResolver ? (
            <dl>
              <DataRow label={dict.solana.witness.inlineTitle}>{inlineResolver.kind}</DataRow>
              <DataRow label={dict.solana.witness.thresholdLabel}>
                {`${inlineResolver.config.threshold} / ${inlineResolver.config.witnesses.length}`}
              </DataRow>
              <DataRow label={dict.solana.witness.witnessListLabel}>
                {formatTemplate(dict.solana.witness.witnessesCountLabel, {
                  count: inlineResolver.config.witnesses.length,
                })}
              </DataRow>
            </dl>
          ) : setResolver ? (
            <dl>
              <DataRow label={dict.solana.witness.setTitle}>{setResolver.kind}</DataRow>
              <DataRow label={dict.solana.witness.thresholdLabel}>
                {`${setResolver.config.threshold} / ${setResolver.config.witnessCount}`}
              </DataRow>
              <DataRow label={dict.solana.witness.witnessSetPdaLabel}>
                <span className="break-all font-mono-tabular">
                  {setResolver.config.witnessSet}
                </span>
              </DataRow>
            </dl>
          ) : optimisticResolver ? (
            <dl>
              <DataRow label={dict.resolvers.optimisticBond.title}>
                {optimisticResolver.kind}
              </DataRow>
              <DataRow label={dict.resolvers.optimisticBond.bondAmount}>
                <span title={optimisticResolver.config.bondAmount.toString()}>
                  {formatAmount(optimisticResolver.config.bondAmount)}
                </span>
              </DataRow>
              <DataRow label={dict.resolvers.optimisticBond.arbiterThreshold}>
                {optimisticResolver.config.arbiterThreshold.toString()}
              </DataRow>
              <DataRow label={dict.resolvers.optimisticBond.arbiters}>
                {optimisticResolver.config.arbiters.kind === "Inline"
                  ? optimisticResolver.config.arbiters.arbiters.length.toString()
                  : optimisticResolver.config.arbiters.witnessCount.toString()}
              </DataRow>
            </dl>
          ) : null}
        </Card>
      </ResolutionRulesDisclosure>

      <div id="market-share" className="scroll-mt-24">
        <SolanaShareCard
          market={market}
          payload={shareablePayload}
          companionUrl={companionUrl}
          liveStatus={liveSync.status}
        />
      </div>

      <SolanaProvenanceCard
        market={market}
        vault={pool.vault}
        mint={pool.mint}
        createdSlot={pool.createdSlot}
        seed={pool.poolSeed}
      >
        <DataRow label={dict.solana.poolDetail.creatorLabel}>{pool.creator}</DataRow>
        <DataRow label={dict.solana.desks.pool.gateSignerLabel}>
          {gateRequired ? pool.gateSigner : dict.common.none}
        </DataRow>
        <DataRow label={dict.solana.poolDetail.numOutcomesLabel}>
          {pool.numOutcomes.toString()}
        </DataRow>
      </SolanaProvenanceCard>
    </>
  );

  const postResolutionSlip = isResolved ? (
    <div id="market-claim" className="scroll-mt-24 space-y-6">
      <SolanaSlipCard
        title={dict.uiV2.settlementSlipTitle}
        badge={<StatusPill>{finalOutcomeLabel}</StatusPill>}
      >
      <SolanaSlipSection
        title={dict.solana.poolDetail.claimTitle}
        description={dict.solana.poolDetail.claimDescription}
      >
        <SolanaPayoutHighlight
          label={dict.pool.claim.payoutLabel}
          value={connected ? formatAmountWithSymbol(claimPayout) : dict.common.none}
          title={claimPayout.toString()}
          positive={Boolean(connected) && claimPayout > 0n && position?.claimed !== true}
        />
        {position?.claimed === true ? (
          <InlineAlert tone="plain">{dict.errors.solana.AlreadyClaimed}</InlineAlert>
        ) : null}
        {connected && position !== null && !position.claimed && claimPayout === 0n ? (
          <InlineAlert tone="plain">{dict.errors.solana.NothingToClaim}</InlineAlert>
        ) : null}
        <SolanaRecipientField
          label={dict.solana.wallet.recipientTokenAccount}
          value={recipientTokenAccount}
          derivedAta={derivedRecipientAta}
          error={recipientError ?? null}
          onChange={handleRecipientInput}
          onReset={handleResetRecipient}
        />
        {isNativeMint ? (
          <SolanaToggleRow
            label={dict.v11.unwrapWsolLabel}
            checked={effectiveClaimUnwrap}
            disabled={!parsedRecipientIsOwnWsolAta}
            onChange={setClaimUnwrapWsol}
          />
        ) : null}
        {!connected ? (
          <p className="text-sm text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
        ) : null}
        <button
          type="button"
          onClick={() => void handleClaim()}
          disabled={claimDisabled}
          className={`${PRIMARY_BUTTON_CLASS} w-full py-3`}
        >
          {pendingAction === "claim" ? <Spinner /> : null}
          {dict.solana.poolDetail.claimAction}
        </button>
        <ActionReasonHint
          reason={claimDisabledReason?.reason}
          actionLabel={
            claimDisabledReason?.showSwitch ? dict.wallet.switchNetwork : undefined
          }
          onAction={
            claimDisabledReason?.showSwitch
              ? () => setActiveCluster(market.cluster)
              : undefined
          }
        />
      </SolanaSlipSection>

      <SolanaSlipSection
        title={dict.solana.poolDetail.closePositionTitle}
        description={dict.solana.poolDetail.closePositionDescription}
      >
        {canClosePosition ? (
          <SolanaRentCallout lamports={rentExemptLamports(POOL_POSITION_ACCOUNT_LEN)} />
        ) : null}
        <SolanaLamportDestinationField
          value={closeDestinationValue}
          error={closeDestinationError ?? null}
          onChange={setCloseDestinationInput}
        />
        <button
          type="button"
          onClick={() => void handleClosePosition()}
          disabled={closeDisabled}
          className={`${SECONDARY_BUTTON_CLASS} w-full`}
        >
          {pendingAction === "close-position" ? <Spinner /> : null}
          {dict.solana.poolDetail.closePositionAction}
        </button>
      </SolanaSlipSection>

      {showClosePool ? (
        <PoolClosePoolSection
          market={market}
          pool={pool}
          writeAllowed={writeAllowed}
          onClosed={refreshAfterTx}
        />
      ) : null}
    </SolanaSlipCard>
    </div>
  ) : null;

  return (
    <StickyBetSlipLayout
      hero={hero}
      activeSlip={activeSlip}
      main={main}
      postResolutionSlip={postResolutionSlip}
    />
  );
}

function PoolClosePoolSection({
  market,
  pool,
  writeAllowed,
  onClosed,
}: {
  market: ParsedSolanaMarketQuery;
  pool: PoolAccountData;
  writeAllowed: boolean;
  onClosed: () => void;
}) {
  const { dict } = useI18n();
  const { rpc, submitInstructions, solanaWallet } = useSolana();
  const connectedRaw =
    typeof solanaWallet?.publicKey === "string" ? solanaWallet.publicKey : null;
  const connected = connectedRaw !== null ? parseSolanaPubkey(connectedRaw) : null;

  const [destinationInput, setDestinationInput] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const destinationValue =
    destinationInput.trim() !== "" ? destinationInput.trim() : (connected ?? "");
  const parsedDestination = parseSolanaPubkey(destinationValue);
  const destinationError =
    destinationValue.trim() !== "" && parsedDestination === null
      ? dict.solana.tx.invalidPubkey
      : null;
  const destinationInvalid =
    parsedDestination === null ||
    parsedDestination === market.market ||
    parsedDestination === pool.vault;
  const disabled =
    !writeAllowed || connected === null || pending || destinationInvalid;

  const handleClosePool = async () => {
    setError(null);
    setSuccess(null);
    if (disabled || connected === null || parsedDestination === null) return;
    setPending(true);
    try {
      if (typeof submitInstructions !== "function") {
        throw new Error(dict.solana.tx.notConnected);
      }
      const instructions = await buildMainMarketCloseInstructions({
        rpc,
        programId: market.program,
        kind: "pool",
        marketPda: market.market,
        mint: pool.mint,
        signer: connected,
        destinationLamports: parsedDestination,
        optimisticStatePda:
          pool.resolver.kind === "OptimisticBond"
            ? deriveOptimisticStatePda(market.program, market.market)
            : undefined,
      });
      await submitInstructions(instructions, { cluster: market.cluster });
      setSuccess(dict.rentReclaim.success);
      onClosed();
    } catch (closeError) {
      setError(describeError(closeError, dict, market.program));
    } finally {
      setPending(false);
    }
  };

  return (
    <SolanaSlipSection
      title={dict.rentReclaim.title}
      description={dict.rentReclaim.description}
    >
      <SolanaRentCallout lamports={estimateMarketCloseLamports(POOL_ACCOUNT_LEN)} />
      <SolanaLamportDestinationField
        value={destinationValue}
        error={destinationError}
        onChange={setDestinationInput}
      />
      <button
        type="button"
        onClick={() => void handleClosePool()}
        disabled={disabled}
        className={`${SECONDARY_BUTTON_CLASS} w-full`}
      >
        {pending ? <Spinner /> : null}
        {dict.rentReclaim.closePool}
      </button>
      <SolanaActionFeedback error={error} success={success} />
    </SolanaSlipSection>
  );
}

function SolanaPoolTombstoneView({
  market,
  tombstone,
}: {
  market: ParsedSolanaMarketQuery;
  tombstone: SolanaMarketTombstone;
}) {
  const { dict } = useI18n();
  const { companionUrl } = useRuntimeEndpoints();
  const {
    submitInstructions,
    solanaWallet,
    activeCluster,
    resolvedSolanaDeployment,
    resolveDeploymentForCluster,
    programImmutability,
    programImmutabilityByKey,
  } = useSolana();
  const connectedRaw =
    typeof solanaWallet?.publicKey === "string" ? solanaWallet.publicKey : null;
  const connected = useMemo(
    () => (connectedRaw !== null ? parseSolanaPubkey(connectedRaw) : null),
    [connectedRaw],
  );
  const deployment =
    typeof resolveDeploymentForCluster === "function"
      ? resolveDeploymentForCluster(market.cluster)
      : resolvedSolanaDeployment ?? null;
  const writeAllowed = computeSolanaMarketWriteAllowed({
    cluster: market.cluster,
    program: market.program,
    activeCluster,
    deployment,
    immutability: programImmutability ?? null,
    immutabilityByKey: programImmutabilityByKey,
  });

  const [position, setPosition] = useState<PoolPositionAccountData | null>(null);
  const [loadingPosition, setLoadingPosition] = useState(false);
  const [positionError, setPositionError] = useState<string | null>(null);
  const [destinationInput, setDestinationInput] = useState("");
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const marketKey = (() => {
    try {
      return buildSolanaTicketMarketKey(
        market.cluster,
        market.program,
        market.market,
      );
    } catch {
      return null;
    }
  })();
  const liveSync = useSolanaLiveSync({
    companionUrl,
    marketKey,
    cluster: market.cluster,
    onRefresh: () => setRefreshKey((value) => value + 1),
  });

  useEffect(() => {
    let cancelled = false;
    if (connected === null) {
      setPosition(null);
      setLoadingPosition(false);
      return () => {
        cancelled = true;
      };
    }
    setLoadingPosition(true);
    setPositionError(null);
    void (async () => {
      try {
        const clusterRpc = new SolanaRpcClient({
          url: getSolanaRpcUrl(market.cluster),
        });
        const fetched = await clusterRpc.getPoolPositionAccount(
          market.program,
          market.market,
          connected,
        );
        if (!cancelled) setPosition(fetched);
      } catch (error) {
        if (!cancelled) {
          setPositionError(describeError(error, dict, market.program));
        }
      } finally {
        if (!cancelled) setLoadingPosition(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connected, refreshKey, market.cluster, market.program, market.market, dict]);

  const destinationValue =
    destinationInput.trim() !== "" ? destinationInput.trim() : (connected ?? "");
  const parsedDestination = parseSolanaPubkey(destinationValue);
  const destinationError =
    destinationValue.trim() !== "" && parsedDestination === null
      ? dict.solana.tx.invalidPubkey
      : null;
  const closeDisabled =
    !writeAllowed ||
    connected === null ||
    position === null ||
    pending ||
    parsedDestination === null ||
    typeof submitInstructions !== "function";

  const handleClosePosition = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      !writeAllowed ||
      closeDisabled ||
      connected === null ||
      parsedDestination === null
    ) {
      return;
    }
    setPending(true);
    try {
      await submitInstructions(
        [
          buildCloseClaimedPositionInstruction({
            programId: market.program,
            bettor: connected,
            poolPda: market.market,
            positionPda: derivePositionPda(
              market.program,
              market.market,
              connected,
            ),
            destinationLamports: parsedDestination,
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.solana.poolDetail.closePositionSuccess);
      setPosition(null);
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setActionError(describeError(error, dict, market.program));
    } finally {
      setPending(false);
    }
  };

  return (
    <SolanaTombstoneShell
      title={dict.solana.poolDetail.title}
      market={market}
      kindLabel={
        tombstone.kindName === "pool"
          ? dict.solana.program.kindPool
          : tombstone.kindName === "core"
            ? dict.solana.program.kindCore
            : dict.nav.orderDesk
      }
      liveStatus={liveSync.status}
      companionUrl={companionUrl}
      connected={connected !== null}
      actionError={actionError}
      actionSuccess={actionSuccess}
    >
      {loadingPosition ? (
        <p className="flex items-center gap-2 text-sm text-[var(--muted)]">
          <Spinner />
          {dict.common.loading}
        </p>
      ) : positionError ? (
        <InlineAlert tone="strong">{positionError}</InlineAlert>
      ) : position === null ? (
        <InlineAlert tone="plain">{dict.common.none}</InlineAlert>
      ) : (
        <Card
          title={dict.solana.poolDetail.closePositionTitle}
          description={dict.solana.poolDetail.closePositionDescription}
        >
          <div className="space-y-4">
            <SolanaRentCallout lamports={rentExemptLamports(POOL_POSITION_ACCOUNT_LEN)} />
            <SolanaLamportDestinationField
              value={destinationValue}
              error={destinationError}
              onChange={setDestinationInput}
            />
            <button
              type="button"
              onClick={() => void handleClosePosition()}
              disabled={closeDisabled}
              className={`${PRIMARY_BUTTON_CLASS} w-full`}
            >
              {pending ? <Spinner /> : null}
              {dict.solana.poolDetail.closePositionAction}
            </button>
          </div>
        </Card>
      )}
    </SolanaTombstoneShell>
  );
}
