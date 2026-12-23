"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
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
  simulatePariMutuelSlippage,
} from "../../lib/math";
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
import { SolanaOptimisticStudio } from "./SolanaOptimisticStudio";
import { SolanaPythStudio } from "./SolanaPythStudio";
import * as SolanaProviderModule from "./SolanaProvider";
import { useSolana } from "./SolanaProvider";
import { SolanaWitnessStudio } from "./SolanaWitnessStudio";
import {
  buildMainMarketCloseInstructions,
  buildSolanaOutcomeLabels,
  buildSolanaSocialShareUrlForMarket,
  canWriteAgainstSolanaMarket,
  computeOptimisticChallengeCountdown,
  computePythTouchChallengeCountdown,
  computeSolanaMarketWriteAllowed,
  createSolanaRecipientAtaState,
  formatCountdownRemaining,
  formatSolanaLiveSyncLabel,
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
  const optimisticChallenge = computeOptimisticChallengeCountdown(
    optimisticState,
    solanaClockNow,
  );
  const touchChallenge =
    pool !== null
      ? computePythTouchChallengeCountdown(
          pool.resolver,
          pool.expiry,
          solanaClockNow,
        )
      : null;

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
  const recoveryNotice =
    recoveredTerms !== null && effectivePayload === recoveredTerms.payload
      ? recoveredTerms.source === "cache"
        ? dict.v11.termsRecoveredFromCache
        : recoveredTerms.source === "companion"
          ? dict.v11.termsRecoveredFromCompanion
          : dict.v11.termsRecoveredFromIpfs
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
  const socialShareUrl = buildSolanaSocialShareUrlForMarket(
    companionUrl,
    market,
    effectivePayload,
  );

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
  const formatSignedAmount = (amount: bigint): string =>
    amount < 0n ? `-${formatAmount(-amount)}` : formatAmount(amount);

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
  const slippage =
    pool !== null && parsedBetAmount !== null && parsedBetAmount > 0n
      ? simulatePariMutuelSlippage({
          additionalStake: parsedBetAmount,
          existingUserOutcomeStake: currentUserOutcomeStake,
          existingUserTotalStake: position?.totalStake ?? 0n,
          existingOutcomePool: currentOutcomePool,
          existingTotalPool: pool.totalPool,
        })
      : null;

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
                <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                  {dict.solana.desks.common.shareLinkLabel}
                </p>
                <p className="break-all border border-[var(--border)] bg-[var(--surface)] p-2 font-mono-tabular text-xs">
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
                <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                  {dict.solana.poolDetail.inviteTicketLabel}
                </p>
                <p className="break-all border border-[var(--border)] bg-[var(--surface)] p-2 font-mono-tabular text-xs">
                  {inviteTicketJson}
                </p>
                <CopyButton
                  value={inviteTicketJson}
                  label={dict.common.copy}
                  className={SECONDARY_BUTTON_CLASS}
                />
              </div>
            ) : null}
            <div className="space-y-2 border border-[var(--border)] p-2">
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

  const outcomeCount = Math.min(Math.max(pool.numOutcomes, 0), MAX_OUTCOMES);
  const outcomes = Array.from({ length: outcomeCount }, (_, index) => index);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {dict.solana.poolDetail.title}
          </h1>
          <p className="mt-1 break-all font-mono-tabular text-xs text-[var(--muted)]">
            {market.market}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill>{statusLabel}</StatusPill>
          <StatusPill>{`${dict.liveSync.label}: ${formatSolanaLiveSyncLabel(
            liveSync.status,
            dict,
          )}`}</StatusPill>
          {programUnverified ? (
            <StatusPill>{dict.solana.warnings.unverifiedProgramBadge}</StatusPill>
          ) : null}
          {pythConfig && pythFeedVerified && !programUnverified ? (
            <StatusPill>{dict.solana.pyth.verifiedFeedBadge}</StatusPill>
          ) : null}
          {pythConfig && !pythFeedVerified ? (
            <StatusPill>{dict.solana.warnings.unverifiedPythBadge}</StatusPill>
          ) : null}
          {showUpgradeableProgramWarning ? (
            <StatusPill>{dict.solana.warnings.upgradeableProgramBadge}</StatusPill>
          ) : null}
        </div>
      </div>

      {optimisticChallenge ? (
        <InlineAlert
          tone="strong"
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              <StatusPill>{dict.challengeAlert.urgentBadge}</StatusPill>
              {dict.challengeAlert.optimisticTitle}
            </span>
          }
        >
          {formatTemplate(dict.challengeAlert.optimisticDescription, {
            remaining: formatCountdownRemaining(optimisticChallenge.remainingSeconds),
          })}
        </InlineAlert>
      ) : null}
      {touchChallenge ? (
        <InlineAlert
          tone="strong"
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              <StatusPill>{dict.challengeAlert.urgentBadge}</StatusPill>
              {dict.challengeAlert.touchTitle}
            </span>
          }
        >
          {formatTemplate(dict.challengeAlert.touchDescription, {
            remaining: formatCountdownRemaining(touchChallenge.remainingSeconds),
          })}
        </InlineAlert>
      ) : null}

      {activeCluster !== market.cluster ? (
        <InlineAlert tone="strong" title={dict.wallet.switchNetwork}>
          <div className="space-y-2">
            <p>
              {formatTemplate(dict.wallet.networkMismatchDescription, {
                chain: dict.solana.clusters[market.cluster],
              })}
            </p>
            <p className="font-mono-tabular text-xs">
              {`${dict.wallet.networkMismatchExpected}: ${dict.solana.clusters[market.cluster]}`}
            </p>
            <p className="font-mono-tabular text-xs">
              {`${dict.wallet.networkMismatchConnected}: ${dict.solana.clusters[activeCluster]}`}
            </p>
            <button
              type="button"
              onClick={() => setActiveCluster(market.cluster)}
              className="border border-[var(--accent-fg)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--accent-fg)] hover:text-[var(--accent)]"
            >
              {dict.wallet.switchNetwork}
            </button>
          </div>
        </InlineAlert>
      ) : null}

      {actionError ? <InlineAlert tone="strong">{actionError}</InlineAlert> : null}
      {actionSuccess ? <InlineAlert tone="plain">{actionSuccess}</InlineAlert> : null}

      {programUnverified ? (
        <Card
          className="border-2 border-[var(--border-strong)]"
          title={
            <span className="inline-flex items-center gap-2">
              <AlertTriangle aria-hidden className="h-4 w-4" />
              {dict.solana.warnings.unverifiedProgramTitle}
            </span>
          }
        >
          <div className="space-y-3 text-sm">
            <p>{dict.solana.warnings.unverifiedProgramDescription}</p>
            <dl>
              <DataRow label={dict.solana.program.programIdLabel}>
                <span className="break-all font-mono-tabular">{market.program}</span>
              </DataRow>
              <DataRow label={dict.solana.warnings.unverifiedProgramCanonicalLabel}>
                {resolvedForMarket.programId ?? dict.solana.warnings.unverifiedProgramNoCanonical}
              </DataRow>
            </dl>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={unverifiedProgramAck}
                onChange={(event) => setUnverifiedProgramAck(event.target.checked)}
                className="mt-0.5 accent-[var(--accent)]"
              />
              <span>{dict.solana.warnings.unverifiedProgramCheckbox}</span>
            </label>
          </div>
        </Card>
      ) : null}

      {showMissingProgramWarning && immutability ? (
        <Card
          className="border-2 border-[var(--border-strong)]"
          title={
            <span className="inline-flex items-center gap-2">
              <AlertTriangle aria-hidden className="h-4 w-4" />
              {immutability.exists
                ? dict.solana.warnings.programNonExecutableTitle
                : dict.solana.warnings.programMissingTitle}
            </span>
          }
        >
          <p className="text-sm">
            {immutability.exists
              ? dict.solana.warnings.programNonExecutableDescription
              : dict.solana.warnings.programMissingDescription}
          </p>
        </Card>
      ) : null}

      {showUpgradeableProgramWarning && immutability ? (
        <Card
          className="border-2 border-[var(--border-strong)]"
          title={
            <span className="inline-flex items-center gap-2">
              <AlertTriangle aria-hidden className="h-4 w-4" />
              {dict.solana.warnings.upgradeableProgramTitle}
            </span>
          }
        >
          <div className="space-y-3 text-sm">
            <p>{dict.solana.warnings.upgradeableProgramDescription}</p>
            <dl>
              <DataRow label={dict.solana.warnings.upgradeableProgramAuthorityLabel}>
                <span className="break-all font-mono-tabular">
                  {immutability.upgradeAuthority}
                </span>
              </DataRow>
              <DataRow label={dict.solana.program.programIdLabel}>
                <span className="break-all font-mono-tabular">{market.program}</span>
              </DataRow>
            </dl>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={upgradeableProgramAck}
                onChange={(event) => setUpgradeableProgramAck(event.target.checked)}
                className="mt-0.5 accent-[var(--accent)]"
              />
              <span>{dict.solana.warnings.upgradeableProgramCheckbox}</span>
            </label>
          </div>
        </Card>
      ) : null}

      {showUnverifiedPythWarning && pythConfig ? (
        <Card
          className="border-2 border-[var(--border-strong)]"
          title={
            <span className="inline-flex items-center gap-2">
              <AlertTriangle aria-hidden className="h-4 w-4" />
              {dict.solana.warnings.unverifiedPythTitle}
            </span>
          }
        >
          <div className="space-y-3 text-sm">
            <p>{dict.solana.warnings.unverifiedPythDescription}</p>
            <dl>
              <DataRow label={dict.solana.warnings.unverifiedPythFeedIdLabel}>
                <span className="break-all font-mono-tabular">{pythConfig.feedId}</span>
              </DataRow>
            </dl>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={unverifiedPythAck}
                onChange={(event) => setUnverifiedPythAck(event.target.checked)}
                className="mt-0.5 accent-[var(--accent)]"
              />
              <span>{dict.solana.warnings.unverifiedPythCheckbox}</span>
            </label>
          </div>
        </Card>
      ) : null}

      <Card
        title={dict.terms.title}
        badge={
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill>{termsStatusLabel}</StatusPill>
            {recoveryNotice ? <StatusPill>{recoveryNotice}</StatusPill> : null}
          </div>
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-[var(--muted)]">{termsStatusDescription}</p>
          {companionUrl &&
          effectivePayload &&
          termsVerification.status === "verified" ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handlePublishTerms()}
                disabled={termsPublishBusy}
                className={SECONDARY_BUTTON_CLASS}
              >
                {termsPublishBusy ? <Spinner /> : null}
                {dict.v11.publishTermsAction}
              </button>
              {termsPublishNotice ? (
                <span className="text-xs">{termsPublishNotice}</span>
              ) : null}
            </div>
          ) : null}
          {showPayloadInput ? (
            <Field label={dict.terms.payloadLabel}>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={userPayload}
                  onChange={(event) => setUserPayload(event.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
                {userPayload.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => setUserPayload("")}
                    className={`${SMALL_BUTTON_CLASS} shrink-0`}
                  >
                    {dict.terms.clearPayload}
                  </button>
                ) : null}
              </div>
            </Field>
          ) : null}
          {termsVerification.envelope &&
          (termsVerification.status === "verified" ||
            termsVerification.status === "uncommitted") ? (
            <div className="space-y-2 border border-[var(--border)] bg-[var(--surface)] p-3">
              <p className="text-sm font-semibold">{termsVerification.envelope.title}</p>
              {termsVerification.envelope.description ? (
                <p className="whitespace-pre-wrap text-sm text-[var(--muted)]">
                  {termsVerification.envelope.description}
                </p>
              ) : null}
              {pool.resolver.kind !== "PythPrice" &&
              termsVerification.envelope.outcomes &&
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
                <span className="break-all">{pool.termsHash}</span>
                <CopyButton
                  value={pool.termsHash}
                  label={dict.terms.copyHash}
                  className={SMALL_BUTTON_CLASS}
                />
              </div>
            </DataRow>
          </dl>
        </div>
      </Card>

      {socialShareUrl ? (
        <Card title={dict.socialShare.title}>
          <div className="space-y-2">
            <p className="break-all border border-[var(--border)] bg-[var(--surface)] p-2 font-mono-tabular text-xs">
              {socialShareUrl}
            </p>
            <CopyButton
              value={socialShareUrl}
              label={dict.socialShare.copyPreviewLink}
              className={SECONDARY_BUTTON_CLASS}
            />
            <p className="text-xs text-[var(--muted)]">
              {dict.socialShare.privacyNote}
            </p>
          </div>
        </Card>
      ) : null}

      <Card
        title={dict.solana.poolDetail.title}
        badge={<StatusPill>{statusLabel}</StatusPill>}
      >
        <dl>
          <DataRow label={dict.solana.program.clusterLabel}>{market.cluster}</DataRow>
          <DataRow label={dict.solana.program.programIdLabel}>
            <span className="break-all font-mono-tabular">{market.program}</span>
          </DataRow>
          <DataRow label={dict.solana.program.marketPdaLabel}>
            <span className="break-all font-mono-tabular">{market.market}</span>
          </DataRow>
          <DataRow label={dict.solana.program.vaultPdaLabel}>
            <span className="break-all font-mono-tabular">{pool.vault}</span>
          </DataRow>
          <DataRow label={dict.solana.program.splMintLabel}>
            <span className="break-all font-mono-tabular">{pool.mint}</span>
          </DataRow>
          <DataRow label={dict.solana.program.marketSeedLabel}>
            {pool.poolSeed.toString()}
          </DataRow>
          <DataRow label={dict.solana.program.createdSlotLabel}>
            {pool.createdSlot.toString()}
          </DataRow>
          <DataRow label={dict.solana.poolDetail.creatorLabel}>
            <span className="break-all font-mono-tabular">{pool.creator}</span>
          </DataRow>
          <DataRow label={dict.solana.desks.pool.gateSignerLabel}>
            <span className="break-all font-mono-tabular">
              {pool.gateSigner === SYS_PROGRAM_ID
                ? dict.common.none
                : pool.gateSigner}
            </span>
          </DataRow>
          <DataRow label={dict.solana.poolDetail.totalPoolLabel}>
            <span title={pool.totalPool.toString()}>{formatAmount(pool.totalPool)}</span>
          </DataRow>
          <DataRow label={dict.solana.poolDetail.activeOutcomesLabel}>
            {`${pool.activeOutcomesCount} / ${pool.numOutcomes}`}
          </DataRow>
          <DataRow label={dict.solana.poolDetail.numOutcomesLabel}>
            {pool.numOutcomes.toString()}
          </DataRow>
          <DataRow label={dict.solana.desks.pool.maxStakePerUserLabel}>
            {pool.maxStakePerUser === 0n ? (
              "0"
            ) : (
              <span title={pool.maxStakePerUser.toString()}>
                {formatAmount(pool.maxStakePerUser)}
              </span>
            )}
          </DataRow>
          <DataRow label={dict.solana.desks.pool.bettingCloseTimeLabel}>
            {`${formatUtcTimestamp(pool.bettingCloseTime)} · ${pool.bettingCloseTime.toString()}`}
          </DataRow>
          <DataRow label={dict.solana.desks.pool.expiryLabel}>
            {`${formatUtcTimestamp(pool.expiry)} · ${pool.expiry.toString()}`}
          </DataRow>
          <DataRow label={dict.solana.desks.pool.resolveDeadlineLabel}>
            {`${formatUtcTimestamp(pool.resolveDeadline)} · ${pool.resolveDeadline.toString()}`}
          </DataRow>
          <DataRow label={dict.solana.poolDetail.statusLabel}>{statusLabel}</DataRow>
          <DataRow label={dict.solana.coreDetail.finalOutcomeLabel}>
            {finalOutcomeLabel}
          </DataRow>
        </dl>
      </Card>

      <Card
        title={dict.common.resolver}
        badge={
          pythConfig && !programUnverified ? (
            <StatusPill>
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

      {optimisticResolver ? (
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
      ) : null}

      <Card
        title={dict.solana.poolDetail.oddsTitle}
        description={dict.solana.poolDetail.oddsDescription}
      >
        <div className="space-y-4">
          <dl>
            <DataRow label={dict.solana.poolDetail.totalPoolLabel}>
              <span title={pool.totalPool.toString()}>{formatAmount(pool.totalPool)}</span>
            </DataRow>
            <DataRow label={dict.solana.poolDetail.activeOutcomesLabel}>
              {`${pool.activeOutcomesCount} / ${pool.numOutcomes}`}
            </DataRow>
            <DataRow label={dict.solana.poolDetail.yourTotalStakeLabel}>
              <span title={userTotalStake.toString()}>{formatAmount(userTotalStake)}</span>
            </DataRow>
          </dl>
          <div className="space-y-3">
            {outcomes.map((index) => {
              const outcomeId = index + 1;
              const outcomePool = pool.outcomePools[index] ?? 0n;
              const userStake = position?.outcomeStakes[index] ?? 0n;
              const odds = computeImpliedOdds(pool.totalPool, outcomePool);
              const widthPercent = Number(odds.probabilityBps) / 100;
              const isWinner = pool.status === "Resolved" && pool.finalOutcome === outcomeId;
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
                      <span className="text-[var(--muted)]">{`${dict.solana.poolDetail.outcomePoolLabel}: `}</span>
                      <span className="font-mono-tabular" title={outcomePool.toString()}>
                        {formatAmount(outcomePool)}
                      </span>
                    </p>
                    <p>
                      <span className="text-[var(--muted)]">{`${dict.solana.poolDetail.yourStakeLabel}: `}</span>
                      <span className="font-mono-tabular" title={userStake.toString()}>
                        {formatAmount(userStake)}
                      </span>
                    </p>
                    <p>
                      <span className="text-[var(--muted)]">{`${dict.solana.poolDetail.shareLabel}: `}</span>
                      <span className="font-mono-tabular">
                        {formatBpsPercent(odds.probabilityBps)}
                      </span>
                    </p>
                    <p>
                      <span className="text-[var(--muted)]">{`${dict.solana.poolDetail.multiplierLabel}: `}</span>
                      <span className="font-mono-tabular">
                        {formatBpsDecimal(odds.multiplierBps)}
                      </span>
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </Card>

      {isOpen ? (
        <div className="space-y-6">
          <Card
            title={dict.solana.poolDetail.placeBetTitle}
            description={dict.solana.poolDetail.placeBetDescription}
          >
            <div className="space-y-4">
              {bettingClosed ? (
                <InlineAlert tone="plain">{dict.errors.solana.BettingClosed}</InlineAlert>
              ) : null}
              {!connected ? (
                <p className="text-sm text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
              ) : null}
              {gateRequired && inviteCheck?.ok !== true ? (
                <InlineAlert tone="plain">
                  {inviteCheckText ?? dict.solana.poolDetail.inviteRequiredNotice}
                </InlineAlert>
              ) : null}
              {!writeAllowed && writeBlockedNotice ? (
                <p className="text-xs text-[var(--muted)]">{writeBlockedNotice}</p>
              ) : null}
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={dict.common.outcome}>
                  <select
                    value={selectedOutcome}
                    onChange={(event) => setSelectedOutcome(Number(event.target.value))}
                    className={INPUT_CLASS}
                  >
                    {outcomes.map((index) => {
                      const outcomeId = index + 1;
                      return (
                        <option key={outcomeId} value={outcomeId}>
                          {`${outcomeId} · ${outcomeLabelAt(outcomeId)}`}
                        </option>
                      );
                    })}
                  </select>
                </Field>
                <Field
                  label={dict.solana.poolDetail.betAmountLabel}
                  hint={
                    maxStakeRemaining !== null
                      ? `${dict.solana.desks.pool.maxStakePerUserLabel}: ${formatAmount(
                          pool.maxStakePerUser,
                        )}`
                      : dict.solana.desks.pool.maxStakePerUserHint
                  }
                  error={betAmountError}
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
              <dl className="border border-[var(--border)] px-3 py-2">
                <DataRow label={dict.solana.poolDetail.casLabel}>
                  <span title={userTotalStake.toString()}>{formatAmount(userTotalStake)}</span>
                </DataRow>
              </dl>
              {isNativeMint ? (
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={placeNativeSol}
                    onChange={(event) => setPlaceNativeSol(event.target.checked)}
                    className="mt-0.5 accent-[var(--accent)]"
                  />
                  <span>{dict.v11.useNativeSolLabel}</span>
                </label>
              ) : null}
              {slippage ? (
                <>
                  <dl className="border border-[var(--border)] px-3 py-2">
                    <DataRow label={dict.v11.preBetMultiplierLabel}>
                      {slippage.preBetMultiplierBps !== null
                        ? formatBpsDecimal(slippage.preBetMultiplierBps)
                        : dict.common.none}
                    </DataRow>
                    <DataRow label={dict.v11.postBetMultiplierLabel}>
                      {slippage.postBetMultiplierBps !== null
                        ? formatBpsDecimal(slippage.postBetMultiplierBps)
                        : dict.common.none}
                    </DataRow>
                    <DataRow label={dict.v11.dilutionImpactLabel}>
                      {slippage.dilutionImpactBps !== null
                        ? formatBpsPercent(slippage.dilutionImpactBps)
                        : dict.common.none}
                    </DataRow>
                    <DataRow label={dict.v11.projectedNetProfitLabel}>
                      <span title={slippage.projectedNetProfit.toString()}>
                        {formatSignedAmount(slippage.projectedNetProfit)}
                      </span>
                    </DataRow>
                  </dl>
                  {!slippage.hasCounterLiquidity ? (
                    <InlineAlert tone="plain">
                      {dict.v11.noCounterLiquidityWarning}
                    </InlineAlert>
                  ) : null}
                </>
              ) : null}
              {connected &&
              !placeUseNativeSol &&
              mintState.totalAmount !== null &&
              parsedBetAmount !== null &&
              parsedBetAmount > 0n &&
              selectedBettorFundingAccount === null ? (
                <InlineAlert tone="plain">
                  {formatTemplate(dict.errors.ERC20InsufficientBalance, {
                    sender: connected,
                    balance:
                      decimals !== null
                        ? formatTokenAmount(mintState.totalAmount, decimals)
                        : mintState.totalAmount.toString(),
                    needed:
                      decimals !== null
                        ? formatTokenAmount(parsedBetAmount, decimals)
                        : parsedBetAmount.toString(),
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
                {dict.solana.poolDetail.placeBetAction}
              </button>
            </div>
          </Card>

          {canVoidUnmatched ? (
            <Card
              title={dict.solana.poolDetail.voidUnmatchedTitle}
              description={dict.solana.poolDetail.voidUnmatchedDescription}
            >
              <button
                type="button"
                onClick={() => void handleVoidUnmatched()}
                disabled={!writeAllowed || pendingAction !== null || !connected}
                className={PRIMARY_BUTTON_CLASS}
              >
                {pendingAction === "void-unmatched" ? <Spinner /> : null}
                {dict.solana.poolDetail.voidUnmatchedAction}
              </button>
            </Card>
          ) : null}

          {canResolveNow && pool.resolver.kind !== "OptimisticBond" ? (
            <Card
              title={dict.solana.poolDetail.resolveTitle}
              description={dict.solana.poolDetail.resolveDescription}
            >
              {pool.resolver.kind === "PythPrice" ? (
                <SolanaPythStudio
                  programId={market.program}
                  marketKind="Pool"
                  marketPda={market.market}
                  observationStart={pool.bettingCloseTime}
                  expiry={pool.expiry}
                  resolveDeadline={pool.resolveDeadline}
                  config={pool.resolver.config}
                  outcomeLabels={{
                    outcome1: outcomeLabelAt(1),
                    outcome2: outcomeLabelAt(2),
                  }}
                  writeAllowed={writeAllowed}
                  onResolved={refreshAfterTx}
                  cluster={market.cluster}
                />
              ) : pool.resolver.kind === "SocialMultisigInline" ||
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
              ) : null}
            </Card>
          ) : null}

          {canTimeoutVoid ? (
            <Card
              title={dict.solana.poolDetail.timeoutVoidTitle}
              description={dict.solana.poolDetail.timeoutVoidDescription}
            >
              <div className="space-y-3">
                <button
                  type="button"
                  onClick={() => void handleTimeoutVoid()}
                  disabled={!writeAllowed || pendingAction !== null || !connected}
                  className={PRIMARY_BUTTON_CLASS}
                >
                  {pendingAction === "timeout-void" ? <Spinner /> : null}
                  {dict.solana.poolDetail.timeoutVoidAction}
                </button>
                {!connected ? (
                  <p className="text-xs text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
                ) : null}
              </div>
            </Card>
          ) : null}
        </div>
      ) : null}

      {inviteStudioCard}

      {isResolved ? (
        <div className="space-y-6">
          <Card
            title={dict.solana.poolDetail.claimTitle}
            description={dict.solana.poolDetail.claimDescription}
          >
            <div className="space-y-4">
              <dl>
                <DataRow label={dict.solana.coreDetail.finalOutcomeLabel}>
                  {finalOutcomeLabel}
                </DataRow>
                <DataRow label={dict.pool.claim.payoutLabel}>
                  {connected ? (
                    <span title={claimPayout.toString()}>{formatAmount(claimPayout)}</span>
                  ) : (
                    dict.common.none
                  )}
                </DataRow>
              </dl>
              {position?.claimed === true ? (
                <InlineAlert tone="plain">{dict.errors.solana.AlreadyClaimed}</InlineAlert>
              ) : null}
              {connected && position !== null && !position.claimed && claimPayout === 0n ? (
                <InlineAlert tone="plain">{dict.errors.solana.NothingToClaim}</InlineAlert>
              ) : null}
              <Field
                label={dict.solana.wallet.recipientTokenAccount}
                hint={`${dict.solana.wallet.derivedAta}: ${
                  derivedRecipientAta ?? dict.common.none
                }`}
                error={recipientError}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={recipientTokenAccount}
                    onChange={(event) => handleRecipientInput(event.target.value)}
                    spellCheck={false}
                    autoComplete="off"
                    className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
                  />
                  <button
                    type="button"
                    onClick={handleResetRecipient}
                    className={`${SMALL_BUTTON_CLASS} shrink-0`}
                  >
                    {dict.solana.coreDetail.resetDerivedAta}
                  </button>
                </div>
              </Field>
              {isNativeMint ? (
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={effectiveClaimUnwrap}
                    disabled={!parsedRecipientIsOwnWsolAta}
                    onChange={(event) =>
                      setClaimUnwrapWsol(event.target.checked)
                    }
                    className="mt-0.5 accent-[var(--accent)]"
                  />
                  <span>{dict.v11.unwrapWsolLabel}</span>
                </label>
              ) : null}
              {!connected ? (
                <p className="text-sm text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
              ) : null}
              <button
                type="button"
                onClick={() => void handleClaim()}
                disabled={claimDisabled}
                className={PRIMARY_BUTTON_CLASS}
              >
                {pendingAction === "claim" ? <Spinner /> : null}
                {dict.solana.poolDetail.claimAction}
              </button>
            </div>
          </Card>

          <Card
            title={dict.solana.poolDetail.closePositionTitle}
            description={dict.solana.poolDetail.closePositionDescription}
          >
            <div className="space-y-3">
              <Field
                label={dict.solana.rent.destinationLabel}
                hint={dict.solana.rent.destinationHint}
                error={closeDestinationError}
              >
                <input
                  type="text"
                  value={closeDestinationValue}
                  onChange={(event) => setCloseDestinationInput(event.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <button
                type="button"
                onClick={() => void handleClosePosition()}
                disabled={closeDisabled}
                className={SECONDARY_BUTTON_CLASS}
              >
                {pendingAction === "close-position" ? <Spinner /> : null}
                {dict.solana.poolDetail.closePositionAction}
              </button>
            </div>
          </Card>
        </div>
      ) : null}

      {showClosePool ? (
        <PoolClosePoolCard
          market={market}
          pool={pool}
          writeAllowed={writeAllowed}
          onClosed={refreshAfterTx}
        />
      ) : null}

      {isResolved &&
      (pool.resolver.kind === "SocialMultisigInline" ||
        pool.resolver.kind === "SocialMultisigSet") ? (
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
      ) : null}
    </div>
  );
}

function PoolClosePoolCard({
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
    <Card
      title={dict.rentReclaim.closePool}
      description={dict.rentReclaim.description}
    >
      <div className="space-y-3">
        <Field
          label={dict.solana.rent.destinationLabel}
          hint={dict.solana.rent.destinationHint}
          error={destinationError ?? undefined}
        >
          <input
            type="text"
            value={destinationValue}
            onChange={(event) => setDestinationInput(event.target.value)}
            spellCheck={false}
            autoComplete="off"
            className={`${INPUT_CLASS} font-mono-tabular`}
          />
        </Field>
        <button
          type="button"
          onClick={() => void handleClosePool()}
          disabled={disabled}
          className={SECONDARY_BUTTON_CLASS}
        >
          {pending ? <Spinner /> : null}
          {dict.rentReclaim.closePool}
        </button>
        {error ? <InlineAlert tone="plain">{error}</InlineAlert> : null}
        {success ? <InlineAlert tone="plain">{success}</InlineAlert> : null}
      </div>
    </Card>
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

  const shareUrl = buildSolanaSocialShareUrlForMarket(companionUrl, market);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {dict.solana.poolDetail.title}
          </h1>
          <p className="mt-1 break-all font-mono-tabular text-xs text-[var(--muted)]">
            {market.market}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill>{dict.rentReclaim.tombstonedBadge}</StatusPill>
          <StatusPill>{`${dict.liveSync.label}: ${formatSolanaLiveSyncLabel(
            liveSync.status,
            dict,
          )}`}</StatusPill>
        </div>
      </div>

      <Card
        title={dict.rentReclaim.tombstonedBadge}
        description={dict.rentReclaim.description}
      >
        <dl>
          <DataRow label={dict.solana.program.programIdLabel}>
            <span className="break-all font-mono-tabular">{market.program}</span>
          </DataRow>
          <DataRow label={dict.solana.program.marketPdaLabel}>
            <span className="break-all font-mono-tabular">{market.market}</span>
          </DataRow>
          <DataRow label={dict.solana.program.marketKindLabel}>
            {tombstone.kindName === "pool"
              ? dict.solana.program.kindPool
              : tombstone.kindName === "core"
                ? dict.solana.program.kindCore
                : dict.nav.orderDesk}
          </DataRow>
        </dl>
      </Card>

      {!connected ? (
        <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm text-[var(--muted)]">
          {dict.solana.tx.notConnected}
        </p>
      ) : loadingPosition ? (
        <p className="flex items-center gap-2 text-sm text-[var(--muted)]">
          <Spinner />
          {dict.common.loading}
        </p>
      ) : positionError ? (
        <InlineAlert tone="plain">{positionError}</InlineAlert>
      ) : position === null ? (
        <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm text-[var(--muted)]">
          {dict.common.none}
        </p>
      ) : (
        <Card
          title={dict.solana.poolDetail.closePositionTitle}
          description={dict.solana.poolDetail.closePositionDescription}
        >
          <div className="space-y-3">
            <Field
              label={dict.solana.rent.destinationLabel}
              hint={dict.solana.rent.destinationHint}
              error={destinationError ?? undefined}
            >
              <input
                type="text"
                value={destinationValue}
                onChange={(event) => setDestinationInput(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <button
              type="button"
              onClick={() => void handleClosePosition()}
              disabled={closeDisabled}
              className={SECONDARY_BUTTON_CLASS}
            >
              {pending ? <Spinner /> : null}
              {dict.solana.poolDetail.closePositionAction}
            </button>
          </div>
        </Card>
      )}

      {actionError ? <InlineAlert tone="strong">{actionError}</InlineAlert> : null}
      {actionSuccess ? (
        <InlineAlert tone="plain">{actionSuccess}</InlineAlert>
      ) : null}

      {shareUrl ? (
        <Card title={dict.socialShare.title}>
          <div className="space-y-2">
            <p className="break-all border border-[var(--border)] bg-[var(--surface)] p-2 font-mono-tabular text-xs">
              {shareUrl}
            </p>
            <CopyButton
              value={shareUrl}
              label={dict.socialShare.copyPreviewLink}
              className={SECONDARY_BUTTON_CLASS}
            />
            <p className="text-xs text-[var(--muted)]">
              {dict.socialShare.privacyNote}
            </p>
          </div>
        </Card>
      ) : null}
    </div>
  );
}
