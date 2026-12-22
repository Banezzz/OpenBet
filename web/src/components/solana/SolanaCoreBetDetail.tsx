"use client";

import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import { AlertTriangle } from "lucide-react";

import {
  classifyPythFeed,
  getSolanaRpcUrl,
  resolveSolanaDeployment,
  verifySolanaProgram,
  type SolanaCluster,
} from "../../config/solana";
import { formatTemplate, type TranslationDictionary } from "../../i18n";
import {
  solanaMarketStorageKey,
  verifyTermsPayload,
  type ParsedSolanaMarketQuery,
} from "../../lib/links";
import { formatTokenAmount } from "../../lib/math";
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
  MUTUAL_OUTCOME_NONE,
  SYS_PROGRAM_ID,
  WSOL_DECIMALS,
  buildAcceptBetInstruction,
  buildApproveMutualResolveBetInstruction,
  buildCancelBetInstruction,
  buildClaimBetInstruction,
  buildCloseOptimisticTallyInstruction,
  buildCloseVoteTallyInstruction,
  buildEd25519VerifyInstruction,
  buildMutualResolveBetInstruction,
  buildTriggerTimeoutVoidBetInstruction,
  decodeBase58,
  decodeSolanaOpenBetError,
  deriveAssociatedTokenAddress,
  deriveBetAuthPda,
  deriveOptimisticStatePda,
  encodeBase58,
  formatSolanaMutualResolveMessage,
  hexToBytes,
  isNativeSolMint,
  parseSolanaMutualSignatureTicket,
  parseSolanaPubkey,
  planWsolClaimInstructions,
  planWsolFundingInstructions,
  serializeSolanaMutualSignatureTicket,
  verifySolanaMutualSignatureTicket,
  SolanaBlockhashExpiredError,
  SolanaRpcClient,
  type BetAccountData,
  type OptimisticStateAccountData,
  type SolanaInstruction,
  type SolanaMarketTombstone,
  type SolanaMutualSignatureTicket,
} from "../../solana/index";
import {
  formatUtcTimestamp,
  parseDateTimeLocalToTimestamp,
  shouldShowManualPayloadInput,
  timestampToDateTimeLocal,
} from "../guards";
import { useI18n } from "../Providers";
import { useRuntimeEndpoints } from "../runtime-settings";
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
} from "../ui";
import * as SolanaProviderModule from "./SolanaProvider";
import { programImmutabilityKey, useSolana } from "./SolanaProvider";
import { SolanaOptimisticStudio } from "./SolanaOptimisticStudio";
import { SolanaPythStudio } from "./SolanaPythStudio";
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
  isBetCloseSettled,
  isLegacyMarketProgram,
  readWsolFundingContext,
  reduceSolanaRecipientAtaState,
  selectSplFundingTokenAccount,
  useSolanaLiveSync,
  useSplMintState,
} from "./solana-view-helpers";
import { SolanaWitnessStudio } from "./SolanaWitnessStudio";

interface LoadedBetState {
  status: "loading" | "ready" | "error" | "tombstone";
  bet: BetAccountData | null;
  tombstone: SolanaMarketTombstone | null;
}

function describeCoreError(
  error: unknown,
  dict: TranslationDictionary,
  programId?: string | null,
): string {
  if (error instanceof SolanaBlockhashExpiredError) {
    return dict.solana.tx.blockhashExpired;
  }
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

function decodeSignature64(value: string): Uint8Array | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^(0x)?[0-9a-fA-F]{128}$/.test(trimmed)) {
    try {
      const bytes = hexToBytes(trimmed);
      return bytes.length === 64 ? bytes : null;
    } catch {
      return null;
    }
  }
  try {
    const bytes = decodeBase58(trimmed);
    return bytes.length === 64 ? bytes : null;
  } catch {
    return null;
  }
}

function parseMutualTicketInput(text: string): SolanaMutualSignatureTicket[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error("empty");
  const candidates: string[] = [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      for (const item of parsed) candidates.push(JSON.stringify(item));
    } else {
      candidates.push(JSON.stringify(parsed));
    }
  } catch {
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0) throw new Error("empty");
    for (const line of lines) candidates.push(line);
  }
  return candidates.map((json) => parseSolanaMutualSignatureTicket(json));
}

function termsStorageKey(market: ParsedSolanaMarketQuery): string {
  return `openbet.terms.${solanaMarketStorageKey({
    family: "solana",
    cluster: market.cluster,
    kind: market.kind,
    program: market.program,
    market: market.market,
  })}`;
}

function readStoredPayload(
  market: ParsedSolanaMarketQuery,
  termsHash?: string | null,
): string | null {
  const storageKey = solanaMarketStorageKey({
    family: "solana",
    cluster: market.cluster,
    kind: market.kind,
    program: market.program,
    market: market.market,
  });
  if (termsHash) {
    const cached = getCachedTermsPayload(termsHash, storageKey);
    if (cached) return cached;
  }
  if (market.payload) return null;
  try {
    const storage =
      typeof window !== "undefined" && window.localStorage
        ? window.localStorage
        : (globalThis as { localStorage?: Storage }).localStorage;
    if (!storage) return null;
    const stored = storage.getItem(termsStorageKey(market));
    return stored && stored.length > 0 ? stored : null;
  } catch {
    return null;
  }
}

function useRecipientAtaState(connectedWallet: string | null, mint: string | null) {
  const [state, dispatch] = useReducer(
    reduceSolanaRecipientAtaState,
    null,
    () => createSolanaRecipientAtaState(connectedWallet, mint),
  );
  const rawState =
    state && typeof state === "object"
      ? state
      : createSolanaRecipientAtaState(connectedWallet, mint);
  const current = reduceSolanaRecipientAtaState(rawState, {
    type: "context-changed",
    connectedWallet,
    mint,
  });

  useEffect(() => {
    dispatch({ type: "context-changed", connectedWallet, mint });
  }, [connectedWallet, mint]);

  const setRecipientTokenAccount = useCallback(
    (value: string) => {
      dispatch({ type: "context-changed", connectedWallet, mint });
      dispatch({ type: "user-input", value });
    },
    [connectedWallet, mint],
  );

  const resetRecipientToDerived = useCallback(() => {
    dispatch({ type: "context-changed", connectedWallet, mint });
    dispatch({ type: "reset-derived" });
  }, [connectedWallet, mint]);

  return {
    recipientTokenAccount: current.recipientTokenAccount,
    derivedAta: current.derivedAta,
    setRecipientTokenAccount,
    resetRecipientToDerived,
  };
}

export function SolanaCoreBetDetail({
  market,
  initialBet = null,
}: {
  market: ParsedSolanaMarketQuery;
  initialBet?: BetAccountData | null;
}) {
  const { dict } = useI18n();
  const { inspectProgram } = useSolana();
  const [loadedBetState, setLoadedBetState] = useState<LoadedBetState>(() => ({
    status: initialBet === null ? "loading" : "ready",
    bet: initialBet,
    tombstone: null,
  }));

  const fetchBet = useCallback(
    async (preserveExisting = false): Promise<void> => {
      setLoadedBetState((prev) => ({
        status: "loading",
        bet: preserveExisting ? prev.bet : null,
        tombstone: null,
      }));
      try {
        const clusterRpc = new SolanaRpcClient({ url: getSolanaRpcUrl(market.cluster) });
        const account = await clusterRpc.getBetAccount(market.market, market.program);
        if (account === null) {
          let tombstone: SolanaMarketTombstone | null = null;
          try {
            tombstone = await clusterRpc.fetchMarketTombstone(market.market);
          } catch {
            tombstone = null;
          }
          if (tombstone !== null && tombstone.marketKind === 1) {
            setLoadedBetState({ status: "tombstone", bet: null, tombstone });
            return;
          }
          setLoadedBetState({ status: "error", bet: null, tombstone: null });
          return;
        }
        setLoadedBetState({ status: "ready", bet: account, tombstone: null });
      } catch {
        setLoadedBetState({ status: "error", bet: null, tombstone: null });
      }
    },
    [market.cluster, market.market, market.program],
  );

  useEffect(() => {
    if (initialBet !== null) {
      setLoadedBetState({ status: "ready", bet: initialBet, tombstone: null });
      return;
    }
    void fetchBet(false);
  }, [initialBet, fetchBet]);

  useEffect(() => {
    if (initialBet !== null) return;
    void Promise.resolve(inspectProgram(market.cluster, market.program)).catch(() => {});
  }, [initialBet, market.cluster, market.program, inspectProgram]);

  const refreshBet = useCallback(() => {
    if (initialBet === null) void fetchBet(true);
  }, [initialBet, fetchBet]);

  const bet = initialBet ?? loadedBetState.bet;

  if (!bet) {
    if (loadedBetState.status === "tombstone" && loadedBetState.tombstone !== null) {
      return (
        <SolanaCoreTombstoneView
          market={market}
          tombstone={loadedBetState.tombstone}
        />
      );
    }
    if (loadedBetState.status === "error") {
      return (
        <div className="space-y-6">
          <h1 className="text-2xl font-semibold tracking-tight">
            {dict.solana.coreDetail.title}
          </h1>
          <InlineAlert tone="plain">{dict.common.notFound}</InlineAlert>
        </div>
      );
    }
    return (
      <div className="flex items-center gap-2 text-sm text-[var(--muted)]">
        <Spinner />
        {dict.common.loading}
      </div>
    );
  }

  return <SolanaCoreBetDetailContent market={market} bet={bet} refreshBet={refreshBet} />;
}

function SolanaCoreBetDetailContent({
  market,
  bet,
  refreshBet,
}: {
  market: ParsedSolanaMarketQuery;
  bet: BetAccountData;
  refreshBet: () => void;
}) {
  const { dict } = useI18n();
  const {
    activeCluster,
    rpc,
    programImmutability,
    programImmutabilityByKey,
    resolveDeploymentForCluster,
    resolvedSolanaDeployment,
    setActiveCluster,
    solanaWallet,
    submitInstructions,
  } = useSolana();
  const { companionUrl, ipfsGatewayUrl } = useRuntimeEndpoints();

  const { clockNow } = useSolanaClockSafe(market.cluster);
  const solanaPublicKey = solanaWallet?.publicKey ?? null;
  const connected = solanaPublicKey ? parseSolanaPubkey(solanaPublicKey) : null;

  const [unverifiedProgramAck, setUnverifiedProgramAck] = useState(false);
  const [upgradeableProgramAck, setUpgradeableProgramAck] = useState(false);
  const [unverifiedPythAck, setUnverifiedPythAck] = useState(false);
  const [userPayload, setUserPayload] = useState("");
  const [savedPayload, setSavedPayload] = useState<string | null>(() =>
    readStoredPayload(market, bet.termsHash),
  );
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [mutualOutcome, setMutualOutcome] = useState(1);
  const [mutualDeadline, setMutualDeadline] = useState<string>(() =>
    timestampToDateTimeLocal(
      clockNow !== null ? clockNow + 3600n : bet.resolveDeadline,
    ),
  );
  const [mutualTicketText, setMutualTicketText] = useState("");
  const [makerTicket, setMakerTicket] = useState<SolanaMutualSignatureTicket | null>(null);
  const [takerTicket, setTakerTicket] = useState<SolanaMutualSignatureTicket | null>(null);
  const [signedTicketJson, setSignedTicketJson] = useState<string | null>(null);
  const [mutualSigning, setMutualSigning] = useState(false);
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [acceptNativeSol, setAcceptNativeSol] = useState(true);
  const [cancelUnwrapWsol, setCancelUnwrapWsol] = useState(true);
  const [claimUnwrapWsol, setClaimUnwrapWsol] = useState(true);
  const [recoveredTerms, setRecoveredTerms] = useState<{
    payload: string;
    source: "cache" | "companion" | "ipfs";
  } | null>(() => {
    if (market.payload) return null;
    const cached = getCachedTermsPayload(
      bet.termsHash,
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

  const cancelRecipient = useRecipientAtaState(solanaPublicKey, bet.mint);
  const claimRecipient = useRecipientAtaState(solanaPublicKey, bet.mint);
  const mintState = useSplMintState(bet.mint, solanaPublicKey, market.cluster);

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
    termsHash: bet.termsHash,
    cluster: market.cluster,
    onRefresh: refreshBet,
  });
  const [optimisticState, setOptimisticState] =
    useState<OptimisticStateAccountData | null>(null);
  const [optimisticChecked, setOptimisticChecked] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (bet.resolver.kind !== "OptimisticBond") {
      setOptimisticState(null);
      setOptimisticChecked(true);
      return () => {
        cancelled = true;
      };
    }
    if (typeof rpc?.fetchOptimisticState !== "function") {
      setOptimisticState(null);
      setOptimisticChecked(true);
      return () => {
        cancelled = true;
      };
    }
    setOptimisticChecked(false);
    void (async () => {
      try {
        const state = await rpc.fetchOptimisticState(market.program, market.market);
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
  }, [
    bet.resolver,
    bet.status,
    market.program,
    market.market,
    rpc,
    liveSync.refreshCount,
  ]);

  useEffect(() => {
    setUnverifiedProgramAck(false);
    setUpgradeableProgramAck(false);
    setUnverifiedPythAck(false);
    setUserPayload("");
    setSavedPayload(readStoredPayload(market, bet.termsHash));
    setRecoveredTerms(null);
    setTermsPublishNotice(null);
    setMakerTicket(null);
    setTakerTicket(null);
    setMutualTicketText("");
    setSignedTicketJson(null);
    setTicketError(null);
    setRelayNotice(null);
    setRelayError(null);
    setActionError(null);
    setActionSuccess(null);
    // Reset only when the market identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [market.cluster, market.kind, market.program, market.market, market.payload]);

  useEffect(() => {
    if (typeof mutualDeadline === "string" && mutualDeadline.trim() !== "") return;
    setMutualDeadline(
      timestampToDateTimeLocal(
        clockNow !== null ? clockNow + 3600n : bet.resolveDeadline,
      ),
    );
  }, [mutualDeadline, clockNow, bet.resolveDeadline]);

  const marketDeployment =
    typeof resolveDeploymentForCluster === "function"
      ? resolveDeploymentForCluster(market.cluster)
      : resolvedSolanaDeployment && resolvedSolanaDeployment.cluster === market.cluster
        ? resolvedSolanaDeployment
        : resolveSolanaDeployment(market.cluster);
  const programVerification = verifySolanaProgram(
    market.cluster,
    market.program,
    marketDeployment,
  );
  const unverifiedProgram = programVerification === "unverified-program";
  const immutabilityKey =
    typeof programImmutabilityKey === "function"
      ? programImmutabilityKey(market.cluster, market.program)
      : `${market.cluster}:${market.program}`;
  const keyedImmutability =
    programImmutabilityByKey &&
    typeof programImmutabilityByKey === "object"
      ? programImmutabilityByKey[immutabilityKey] ?? null
      : null;
  const activeClusterFallback =
    activeCluster === market.cluster && !unverifiedProgram
      ? programImmutability ?? null
      : null;
  const immutability = keyedImmutability ?? activeClusterFallback;

  const pythConfig = bet.resolver.kind === "PythPrice" ? bet.resolver.config : null;
  const pythFeedClassification = pythConfig ? classifyPythFeed(pythConfig.feedId) : null;
  const pythFeedVerified = pythConfig ? pythFeedClassification?.verified === true : true;

  const writeAllowed = canWriteAgainstSolanaMarket({
    cluster: market.cluster,
    activeCluster,
    programVerification,
    unverifiedProgramAck,
    programImmutability: immutability,
    upgradeableProgramAck,
    isPythResolver: pythConfig !== null,
    pythFeedVerified,
    unverifiedPythAck,
  });

  const showUpgradeableProgramGate =
    market.cluster === "mainnet-beta" &&
    immutability !== null &&
    immutability.exists &&
    immutability.executable &&
    immutability.upgradeAuthority !== null;
  const showUnverifiedPythGate = pythConfig !== null && !pythFeedVerified;

  const rawUrlPayload = market.payload ?? null;
  const effectivePayload =
    userPayload.trim() !== ""
      ? userPayload.trim()
      : rawUrlPayload ?? recoveredTerms?.payload ?? savedPayload;
  const termsVerification = useMemo(
    () => verifyTermsPayload(effectivePayload, bet.termsHash as `0x${string}`),
    [effectivePayload, bet.termsHash],
  );
  const showPayloadInput = shouldShowManualPayloadInput({
    rawUrlPayload,
    status: termsVerification.status,
    userPayload,
  });
  const legacyMarketKey = solanaMarketStorageKey({
    family: "solana",
    cluster: market.cluster,
    kind: market.kind,
    program: market.program,
    market: market.market,
  });
  const recoveryNotice =
    recoveredTerms !== null && effectivePayload === recoveredTerms.payload
      ? recoveredTerms.source === "cache"
        ? dict.v11.termsRecoveredFromCache
        : recoveredTerms.source === "companion"
          ? dict.v11.termsRecoveredFromCompanion
          : dict.v11.termsRecoveredFromIpfs
      : null;

  useEffect(() => {
    let cancelled = false;
    const expectedHash = bet.termsHash;
    const cached = getCachedTermsPayload(expectedHash, legacyMarketKey);
    if (cached && !rawUrlPayload && userPayload.trim() === "") {
      setRecoveredTerms({ payload: cached, source: "cache" });
    }
    void (async () => {
      try {
        const result = await resolveTermsForMarket({
          onchainTermsHash: expectedHash,
          urlPayload: rawUrlPayload,
          manualPayload: userPayload.trim() !== "" ? userPayload : null,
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
  }, [
    bet.termsHash,
    market.cluster,
    market.kind,
    market.program,
    market.market,
    market.payload,
    market.cid,
    userPayload,
    companionUrl,
    ipfsGatewayUrl,
    legacyMarketKey,
    rawUrlPayload,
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

  const verifiedTermsOutcomes =
    termsVerification.envelope &&
    (termsVerification.status === "verified" || termsVerification.status === "uncommitted") &&
    termsVerification.envelope.outcomes
      ? termsVerification.envelope.outcomes
      : null;
  const outcomeLabels = useMemo(
    () =>
      buildSolanaOutcomeLabels({
        numOutcomes: 2,
        resolver: bet.resolver,
        termsOutcomes: bet.resolver.kind === "PythPrice" ? null : verifiedTermsOutcomes,
        dict,
      }),
    [bet.resolver, verifiedTermsOutcomes, dict],
  );

  const statusLabel = dict.solana.coreDetail.status[bet.status];
  const finalOutcomeLabel = dict.solana.coreDetail.outcomes[bet.finalOutcome];
  const resolverDisplayLabel =
    bet.resolver.kind === "SocialMultisigInline"
      ? dict.solana.witness.inlineTitle
      : bet.resolver.kind === "SocialMultisigSet"
        ? dict.solana.witness.setTitle
        : bet.resolver.kind === "OptimisticBond"
          ? dict.resolvers.optimisticBond.title
          : dict.solana.pyth.title;
  const optimisticResolver =
    bet.resolver.kind === "OptimisticBond" ? bet.resolver : null;
  const legacyProgram = isLegacyMarketProgram(market.program, marketDeployment);
  const isNativeMint = isNativeSolMint(bet.mint);

  const liveDecimals =
    !mintState.isLoading &&
    typeof mintState.decimals === "number" &&
    Number.isInteger(mintState.decimals) &&
    mintState.decimals >= 0 &&
    mintState.decimals <= 255 &&
    (mintState.mint === null ||
      mintState.mint === undefined ||
      mintState.mint === bet.mint)
      ? mintState.decimals
      : null;
  const formatStake = (amount: bigint): string => {
    if (liveDecimals !== null) {
      try {
        return formatTokenAmount(amount, liveDecimals);
      } catch {
        // Fall back to raw base units when metadata is malformed.
      }
    }
    return amount.toString();
  };

  const isMaker = connected !== null && connected === bet.maker;
  const isOpen = bet.status === "Open";
  const isLocked = bet.status === "Locked";
  const isResolved = bet.status === "Resolved";
  const isCancelled = bet.status === "Cancelled";
  const optimisticClosed =
    bet.resolver.kind !== "OptimisticBond" ||
    (optimisticChecked && optimisticState === null);
  const showCloseBet =
    isMaker && isBetCloseSettled(bet) && optimisticClosed;
  const optimisticChallenge = computeOptimisticChallengeCountdown(
    optimisticState,
    clockNow,
  );
  const touchChallenge = computePythTouchChallengeCountdown(
    bet.resolver,
    bet.expiry,
    clockNow,
  );
  const socialShareUrl = buildSolanaSocialShareUrlForMarket(
    companionUrl,
    market,
    effectivePayload,
  );
  const multisigResolver =
    bet.resolver.kind === "SocialMultisigInline" ||
    bet.resolver.kind === "SocialMultisigSet"
      ? bet.resolver
      : null;
  const acceptDeadlinePassed =
    clockNow !== null && clockNow > bet.acceptDeadline;
  const resolveDeadlinePassed =
    clockNow !== null && clockNow > bet.resolveDeadline;
  const designatedMismatch =
    bet.taker !== SYS_PROGRAM_ID && connected !== null && connected !== bet.taker;

  const derivedTakerAta = useMemo(() => {
    if (connected === null) return null;
    try {
      return deriveAssociatedTokenAddress(connected, bet.mint);
    } catch {
      return null;
    }
  }, [connected, bet.mint]);

  const takerFundingAccount = useMemo(() => {
    if (connected === null) return null;
    return selectSplFundingTokenAccount(
      mintState.accounts,
      derivedTakerAta,
      bet.takerStake,
    );
  }, [connected, mintState.accounts, derivedTakerAta, bet.takerStake]);

  const useNativeSolForAccept = isNativeMint && acceptNativeSol;
  const takerTokenAccount = useMemo(() => {
    if (connected === null) return null;
    if (useNativeSolForAccept) return derivedTakerAta;
    if (mintState.totalAmount !== null) return takerFundingAccount;
    return takerFundingAccount ?? derivedTakerAta;
  }, [
    connected,
    useNativeSolForAccept,
    mintState.totalAmount,
    takerFundingAccount,
    derivedTakerAta,
  ]);

  const takerFundingInsufficient =
    connected !== null &&
    !useNativeSolForAccept &&
    mintState.totalAmount !== null &&
    !mintState.isLoading &&
    mintState.error === null &&
    takerFundingAccount === null;

  const takerInsufficientBalanceMessage =
    takerFundingInsufficient && connected !== null
      ? formatTemplate(dict.errors.ERC20InsufficientBalance, {
          sender: connected,
          balance:
            liveDecimals !== null && mintState.totalAmount !== null
              ? formatTokenAmount(mintState.totalAmount, liveDecimals)
              : String(mintState.totalAmount ?? 0n),
          needed:
            liveDecimals !== null
              ? formatTokenAmount(bet.takerStake, liveDecimals)
              : bet.takerStake.toString(),
        })
      : null;

  const vaultAuthPda = useMemo(() => {
    try {
      return deriveBetAuthPda(market.program, market.market);
    } catch {
      return null;
    }
  }, [market.program, market.market]);

  const validateRecipient = (
    value: string,
    vault: string,
  ): { parsed: string | null; isVault: boolean; error: string | null } => {
    const trimmed = value.trim();
    const parsed = parseSolanaPubkey(trimmed);
    const isVault = trimmed === vault || parsed === vault;
    let error: string | null = null;
    if (trimmed !== "") {
      if (parsed === null) error = dict.solana.tx.invalidPubkey;
      else if (isVault) error = dict.errors.solana.InvalidTokenAccount;
    }
    return { parsed, isVault, error };
  };
  const cancelRecipientCheck = validateRecipient(
    cancelRecipient.recipientTokenAccount,
    bet.vault,
  );
  const claimRecipientCheck = validateRecipient(
    claimRecipient.recipientTokenAccount,
    bet.vault,
  );
  const cancelRecipientIsOwnWsolAta =
    isNativeMint &&
    cancelRecipientCheck.parsed !== null &&
    cancelRecipient.derivedAta !== null &&
    cancelRecipientCheck.parsed === cancelRecipient.derivedAta;
  const effectiveCancelUnwrap =
    isNativeMint && cancelUnwrapWsol && cancelRecipientIsOwnWsolAta;
  const claimRecipientIsOwnWsolAta =
    isNativeMint &&
    claimRecipientCheck.parsed !== null &&
    claimRecipient.derivedAta !== null &&
    claimRecipientCheck.parsed === claimRecipient.derivedAta;
  const effectiveClaimUnwrap =
    isNativeMint && claimUnwrapWsol && claimRecipientIsOwnWsolAta;
  const mutualMarketKey = (() => {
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

  const claimRole: "maker" | "taker" | null =
    connected === null
      ? null
      : connected === bet.maker
        ? "maker"
        : connected === bet.taker && bet.taker !== SYS_PROGRAM_ID
          ? "taker"
          : null;
  const connectedAlreadyClaimed =
    claimRole === "maker"
      ? bet.makerClaimed
      : claimRole === "taker"
        ? bet.takerClaimed
        : false;
  let claimPayout: bigint | null = null;
  if (claimRole !== null) {
    const total = bet.makerStake + bet.takerStake;
    if (bet.finalOutcome === "Void") {
      claimPayout = claimRole === "maker" ? bet.makerStake : bet.takerStake;
    } else if (bet.finalOutcome === "MakerWins") {
      claimPayout = claimRole === "maker" ? total : 0n;
    } else if (bet.finalOutcome === "TakerWins") {
      claimPayout = claimRole === "taker" ? total : 0n;
    } else {
      claimPayout = 0n;
    }
  }

  const mutualDeadlineTs = parseDateTimeLocalToTimestamp(mutualDeadline);
  const mutualDeadlineExpired =
    clockNow !== null &&
    mutualDeadlineTs !== null &&
    clockNow > mutualDeadlineTs;
  const mutualMessage = useMemo(() => {
    if (mutualDeadlineTs === null) return null;
    try {
      return formatSolanaMutualResolveMessage({
        programId: market.program,
        betPda: market.market,
        createdSlot: bet.createdSlot,
        outcome: mutualOutcome,
        deadline: mutualDeadlineTs,
      });
    } catch {
      return null;
    }
  }, [market.program, market.market, bet.createdSlot, mutualOutcome, mutualDeadlineTs]);

  const ticketMatchesCurrent = (
    ticket: SolanaMutualSignatureTicket | null,
    expectedSigner: string,
  ): boolean => {
    if (!ticket || mutualDeadlineTs === null) return false;
    try {
      return (
        ticket.programId === market.program &&
        ticket.bet === market.market &&
        BigInt(ticket.createdSlot) === bet.createdSlot &&
        ticket.outcome === mutualOutcome &&
        BigInt(ticket.deadline) === mutualDeadlineTs &&
        ticket.signer === expectedSigner &&
        verifySolanaMutualSignatureTicket(ticket)
      );
    } catch {
      return false;
    }
  };
  const makerTicketValid = ticketMatchesCurrent(makerTicket, bet.maker);
  const takerTicketValid =
    bet.taker !== SYS_PROGRAM_ID && ticketMatchesCurrent(takerTicket, bet.taker);

  const formatMutualOutcome = (outcome: number): string => {
    const label =
      outcome === 0
        ? dict.solana.coreDetail.outcomes.Void
        : outcome === 1
          ? dict.solana.coreDetail.outcomes.MakerWins
          : outcome === 2
            ? dict.solana.coreDetail.outcomes.TakerWins
            : outcome === MUTUAL_OUTCOME_NONE
              ? dict.common.none
              : dict.common.unknown;
    return `${label} (${outcome})`;
  };

  const mutualParticipant =
    connected !== null &&
    (connected === bet.maker ||
      (connected === bet.taker && bet.taker !== SYS_PROGRAM_ID));
  const mutualDeadlineReady = mutualDeadlineTs !== null && !mutualDeadlineExpired;

  const acceptDisabled =
    !writeAllowed ||
    !connected ||
    pendingAction !== null ||
    isMaker ||
    acceptDeadlinePassed ||
    designatedMismatch ||
    takerTokenAccount === null;
  const cancelDisabled =
    !writeAllowed ||
    !connected ||
    !isMaker ||
    pendingAction !== null ||
    cancelRecipientCheck.parsed === null ||
    cancelRecipientCheck.isVault ||
    vaultAuthPda === null;
  const claimDisabled =
    !writeAllowed ||
    !connected ||
    claimRole === null ||
    pendingAction !== null ||
    connectedAlreadyClaimed ||
    claimPayout === null ||
    claimPayout <= 0n ||
    claimRecipientCheck.parsed === null ||
    claimRecipientCheck.isVault ||
    vaultAuthPda === null;
  const approveMutualDisabled =
    !writeAllowed ||
    !connected ||
    !mutualParticipant ||
    pendingAction !== null ||
    mutualSigning ||
    !mutualDeadlineReady;
  const signMutualDisabled =
    !writeAllowed ||
    !connected ||
    !mutualParticipant ||
    mutualSigning ||
    pendingAction !== null ||
    !mutualDeadlineReady;
  const submitMutualDisabled =
    !writeAllowed ||
    !connected ||
    pendingAction !== null ||
    mutualSigning ||
    !makerTicketValid ||
    !takerTicketValid ||
    !mutualDeadlineReady;
  const timeoutDisabled = !writeAllowed || !connected || pendingAction !== null;

  const handlePublishTerms = async () => {
    if (
      !companionUrl ||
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
        termsHash: bet.termsHash,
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

  const handleAccept = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (acceptDisabled || connected === null || takerTokenAccount === null) return;
    setPendingAction("accept");
    try {
      let acceptTokenAccount: string | null = takerTokenAccount;
      let wsolPrefix: SolanaInstruction[] = [];
      if (useNativeSolForAccept) {
        const context = await readWsolFundingContext(rpc, connected, {
          existingAccounts: mintState.accounts,
        });
        if (context === null) {
          setActionError(dict.common.rpcError);
          return;
        }
        const plan = planWsolFundingInstructions({
          owner: connected,
          requiredAmount: bet.takerStake,
          existingAtaBalance: context.existingAtaBalance,
          nativeLamportsBalance: context.nativeLamportsBalance,
          ataExists: context.ataExists,
        });
        if (!plan.ok) {
          setActionError(
            formatTemplate(dict.errors.ERC20InsufficientBalance, {
              sender: connected,
              balance: formatTokenAmount(
                context.nativeLamportsBalance,
                WSOL_DECIMALS,
              ),
              needed: formatTokenAmount(plan.neededLamports, WSOL_DECIMALS),
            }),
          );
          return;
        }
        acceptTokenAccount = plan.ata;
        wsolPrefix = [...plan.instructions];
      }
      if (acceptTokenAccount === null) return;
      await submitInstructions(
        [
          ...wsolPrefix,
          buildAcceptBetInstruction({
            programId: market.program,
            taker: connected,
            betPda: market.market,
            vaultPda: bet.vault,
            mint: bet.mint,
            takerTokenAccount: acceptTokenAccount,
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.solana.coreDetail.acceptSuccess);
      refreshBet();
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleCancel = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      cancelDisabled ||
      connected === null ||
      cancelRecipientCheck.parsed === null ||
      vaultAuthPda === null
    ) {
      return;
    }
    setPendingAction("cancel");
    try {
      const cancelIx = buildCancelBetInstruction({
        programId: market.program,
        maker: connected,
        betPda: market.market,
        vaultAuthPda,
        vaultPda: bet.vault,
        mint: bet.mint,
        recipientTokenAccount: cancelRecipientCheck.parsed,
      });
      const instructions = isNativeMint
        ? planWsolClaimInstructions({
            claimant: connected,
            recipientTokenAccount: cancelRecipientCheck.parsed,
            unwrapToNativeSol: effectiveCancelUnwrap,
            claimInstruction: cancelIx,
          }).instructions
        : [cancelIx];
      await submitInstructions(instructions, { cluster: market.cluster });
      setActionSuccess(dict.solana.coreDetail.cancelSuccess);
      refreshBet();
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleClaim = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      claimDisabled ||
      connected === null ||
      claimRecipientCheck.parsed === null ||
      vaultAuthPda === null
    ) {
      return;
    }
    setPendingAction("claim");
    try {
      const claimIx = buildClaimBetInstruction({
        programId: market.program,
        claimant: connected,
        betPda: market.market,
        vaultAuthPda,
        vaultPda: bet.vault,
        mint: bet.mint,
        recipientTokenAccount: claimRecipientCheck.parsed,
      });
      const instructions = isNativeMint
        ? planWsolClaimInstructions({
            claimant: connected,
            recipientTokenAccount: claimRecipientCheck.parsed,
            unwrapToNativeSol: effectiveClaimUnwrap,
            claimInstruction: claimIx,
          }).instructions
        : [claimIx];
      await submitInstructions(instructions, { cluster: market.cluster });
      setActionSuccess(dict.solana.coreDetail.claimSuccess);
      refreshBet();
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleTimeoutVoid = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (timeoutDisabled || connected === null) return;
    setPendingAction("timeout");
    try {
      await submitInstructions(
        [
          buildTriggerTimeoutVoidBetInstruction({
            programId: market.program,
            betPda: market.market,
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.solana.coreDetail.timeoutVoidSuccess);
      refreshBet();
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleApproveMutual = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (approveMutualDisabled || connected === null || mutualDeadlineTs === null) return;
    setPendingAction("approve-mutual");
    try {
      await submitInstructions(
        [
          buildApproveMutualResolveBetInstruction({
            programId: market.program,
            participant: connected,
            betPda: market.market,
            args: { outcome: mutualOutcome, deadline: mutualDeadlineTs },
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.solana.coreDetail.mutualSuccess);
      refreshBet();
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  const handleSignMutual = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (signMutualDisabled || connected === null || mutualDeadlineTs === null) return;
    if (mutualMessage === null) {
      setActionError(dict.common.invalidInput);
      return;
    }
    const role =
      connected === bet.maker
        ? "maker"
        : connected === bet.taker && bet.taker !== SYS_PROGRAM_ID
          ? "taker"
          : null;
    if (role === null) {
      setActionError(dict.errors.solana.UnauthorizedCaller);
      return;
    }
    if (!solanaWallet || typeof solanaWallet.signMessage !== "function") {
      setActionError(dict.solana.tx.notConnected);
      return;
    }
    setMutualSigning(true);
    try {
      const signed = await solanaWallet.signMessage(mutualMessage, "utf8");
      const signer = parseSolanaPubkey(signed.publicKey);
      const expectedSigner = role === "maker" ? bet.maker : bet.taker;
      if (signer !== expectedSigner) {
        setActionError(dict.errors.solana.InvalidSignature);
        return;
      }
      const signatureBase58 =
        signed.signatureBase58 ||
        (signed.signature instanceof Uint8Array ? encodeBase58(signed.signature) : "");
      if (!signatureBase58) {
        setActionError(dict.errors.solana.InvalidSignature);
        return;
      }
      const ticket: SolanaMutualSignatureTicket = {
        ticketKind: "mutual-resolve",
        programId: market.program,
        bet: market.market,
        createdSlot: bet.createdSlot.toString(),
        outcome: mutualOutcome,
        deadline: mutualDeadlineTs.toString(),
        signer: expectedSigner,
        signature: signatureBase58,
      };
      if (!verifySolanaMutualSignatureTicket(ticket)) {
        setActionError(dict.errors.solana.InvalidSignature);
        return;
      }
      const json = serializeSolanaMutualSignatureTicket(ticket);
      setSignedTicketJson(json);
      if (role === "maker") {
        setMakerTicket(ticket);
      } else {
        setTakerTicket(ticket);
      }
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setMutualSigning(false);
    }
  };

  const handleImportTickets = () => {
    setTicketError(null);
    try {
      const tickets = parseMutualTicketInput(mutualTicketText);
      if (tickets.length === 0 || mutualDeadlineTs === null) {
        throw new Error("invalid");
      }
      let nextMaker = makerTicket;
      let nextTaker = takerTicket;
      for (const ticket of tickets) {
        if (!verifySolanaMutualSignatureTicket(ticket)) throw new Error("invalid");
        if (ticket.programId !== market.program || ticket.bet !== market.market) {
          throw new Error("invalid");
        }
        if (BigInt(ticket.createdSlot) !== bet.createdSlot) throw new Error("invalid");
        if (ticket.outcome !== mutualOutcome) throw new Error("invalid");
        if (BigInt(ticket.deadline) !== mutualDeadlineTs) throw new Error("invalid");
        if (ticket.signer === bet.maker) {
          nextMaker = ticket;
        } else if (bet.taker !== SYS_PROGRAM_ID && ticket.signer === bet.taker) {
          nextTaker = ticket;
        } else {
          throw new Error("invalid");
        }
      }
      setMakerTicket(nextMaker);
      setTakerTicket(nextTaker);
      setMutualTicketText("");
    } catch {
      setTicketError(dict.errors.solana.InvalidSignature);
    }
  };

  const handlePublishMutualTicket = async () => {
    setRelayNotice(null);
    setRelayError(null);
    const rawTicket =
      signedTicketJson ??
      (makerTicket !== null
        ? serializeSolanaMutualSignatureTicket(makerTicket)
        : takerTicket !== null
          ? serializeSolanaMutualSignatureTicket(takerTicket)
          : null);
    if (!companionUrl || rawTicket === null || mutualMarketKey === null) return;
    setRelayBusy(true);
    try {
      const ok = await publishTicketToRelay({
        companionUrl,
        ticketKind: "solana-mutual-resolve",
        marketKey: mutualMarketKey,
        rawTicket,
      });
      setRelayNotice(ok ? dict.solana.tx.success : dict.common.rpcError);
    } catch (error) {
      setRelayError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleFetchMutualTickets = async () => {
    setRelayNotice(null);
    setRelayError(null);
    if (!companionUrl || mutualMarketKey === null) return;
    setRelayBusy(true);
    try {
      const rawTickets = await fetchTicketsFromRelay({
        companionUrl,
        ticketKind: "solana-mutual-resolve",
        marketKey: mutualMarketKey,
        verifyTicket: (rawTicket) => {
          try {
            const ticket = parseSolanaMutualSignatureTicket(rawTicket);
            if (!verifySolanaMutualSignatureTicket(ticket)) return false;
            if (
              ticket.programId !== market.program ||
              ticket.bet !== market.market ||
              BigInt(ticket.createdSlot) !== bet.createdSlot ||
              ticket.outcome !== mutualOutcome ||
              mutualDeadlineTs === null ||
              BigInt(ticket.deadline) !== mutualDeadlineTs
            ) {
              return false;
            }
            return (
              ticket.signer === bet.maker ||
              (bet.taker !== SYS_PROGRAM_ID && ticket.signer === bet.taker)
            );
          } catch {
            return false;
          }
        },
      });
      let nextMaker = makerTicket;
      let nextTaker = takerTicket;
      let count = 0;
      for (const rawTicket of rawTickets) {
        try {
          const ticket = parseSolanaMutualSignatureTicket(rawTicket);
          if (!verifySolanaMutualSignatureTicket(ticket)) continue;
          if (
            ticket.programId !== market.program ||
            ticket.bet !== market.market ||
            BigInt(ticket.createdSlot) !== bet.createdSlot ||
            ticket.outcome !== mutualOutcome ||
            mutualDeadlineTs === null ||
            BigInt(ticket.deadline) !== mutualDeadlineTs
          ) {
            continue;
          }
          if (ticket.signer === bet.maker) {
            nextMaker = ticket;
            count += 1;
          } else if (
            bet.taker !== SYS_PROGRAM_ID &&
            ticket.signer === bet.taker
          ) {
            nextTaker = ticket;
            count += 1;
          }
        } catch {
          // Ignore malformed relay entries after local verification.
        }
      }
      setMakerTicket(nextMaker);
      setTakerTicket(nextTaker);
      setRelayNotice(
        formatTemplate(dict.v11.relaySyncedCount, { count }),
      );
    } catch (error) {
      setRelayError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleMutualResolve = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      submitMutualDisabled ||
      connected === null ||
      mutualDeadlineTs === null ||
      mutualMessage === null ||
      makerTicket === null ||
      takerTicket === null ||
      !makerTicketValid ||
      !takerTicketValid
    ) {
      return;
    }
    const makerSignature = decodeSignature64(makerTicket.signature);
    const takerSignature = decodeSignature64(takerTicket.signature);
    if (makerSignature === null || takerSignature === null) {
      setActionError(dict.errors.solana.InvalidSignature);
      return;
    }
    setPendingAction("mutual");
    try {
      const ed25519Ix = buildEd25519VerifyInstruction(
        [
          { pubkey: makerTicket.signer, signature: makerSignature },
          { pubkey: takerTicket.signer, signature: takerSignature },
        ],
        mutualMessage,
      );
      const mutualIx = buildMutualResolveBetInstruction({
        programId: market.program,
        betPda: market.market,
        args: {
          outcome: mutualOutcome,
          deadline: mutualDeadlineTs,
          ed25519IxIndex: 0,
        },
      });
      await submitInstructions([ed25519Ix, mutualIx], { cluster: market.cluster });
      setActionSuccess(dict.solana.coreDetail.mutualSuccess);
      refreshBet();
    } catch (error) {
      setActionError(decodeSolanaOpenBetError(error, dict, market.program));
    } finally {
      setPendingAction(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {dict.solana.coreDetail.title}
          </h1>
          <p className="mt-1 break-all font-mono-tabular text-xs text-[var(--muted)]">
            {market.program}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill>{statusLabel}</StatusPill>
          <StatusPill>{`${dict.liveSync.label}: ${formatSolanaLiveSyncLabel(
            liveSync.status,
            dict,
          )}`}</StatusPill>
          {unverifiedProgram ? (
            <StatusPill>{dict.solana.warnings.unverifiedProgramBadge}</StatusPill>
          ) : null}
          {showUpgradeableProgramGate ? (
            <StatusPill>{dict.solana.warnings.upgradeableProgramBadge}</StatusPill>
          ) : null}
          {pythConfig && !pythFeedVerified ? (
            <StatusPill>{dict.solana.warnings.unverifiedPythBadge}</StatusPill>
          ) : null}
          {pythConfig && pythFeedVerified && !unverifiedProgram ? (
            <StatusPill>{dict.solana.pyth.verifiedFeedBadge}</StatusPill>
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

      {unverifiedProgram ? (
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
                <span className="break-all font-mono-tabular">
                  {marketDeployment.programId ??
                    dict.solana.warnings.unverifiedProgramNoCanonical}
                </span>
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

      {showUpgradeableProgramGate && immutability ? (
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

      {showUnverifiedPythGate && pythConfig ? (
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
        title={dict.solana.coreDetail.termsTitle}
        description={dict.solana.coreDetail.termsDescription}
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
            <Field label={dict.solana.coreDetail.manualPayloadLabel}>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={userPayload}
                  onChange={(event) => setUserPayload(event.target.value)}
                  placeholder={dict.solana.coreDetail.manualPayloadPlaceholder}
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
                <button
                  type="button"
                  onClick={() => setUserPayload("")}
                  className={`${SMALL_BUTTON_CLASS} shrink-0`}
                >
                  {dict.solana.coreDetail.clearPayload}
                </button>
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
              {bet.resolver.kind !== "PythPrice" &&
              termsVerification.envelope.outcomes &&
              termsVerification.envelope.outcomes.length > 0 ? (
                <div className="space-y-1">
                  <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                    {dict.solana.coreDetail.externalOutcomesLabel}
                  </p>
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

      <Card title={dict.solana.coreDetail.title}>
        <dl>
          <DataRow label={dict.solana.program.clusterLabel}>{market.cluster}</DataRow>
          <DataRow label={dict.solana.program.programIdLabel}>
            <span className="break-all font-mono-tabular">{market.program}</span>
          </DataRow>
          <DataRow label={dict.solana.program.marketPdaLabel}>
            <span className="break-all font-mono-tabular">{market.market}</span>
          </DataRow>
          <DataRow label={dict.solana.program.vaultPdaLabel}>
            <span className="break-all font-mono-tabular">{bet.vault}</span>
          </DataRow>
          <DataRow label={dict.solana.program.splMintLabel}>
            <span className="break-all font-mono-tabular">{bet.mint}</span>
          </DataRow>
          <DataRow label={dict.solana.program.createdSlotLabel}>
            {bet.createdSlot.toString()}
          </DataRow>
          <DataRow label={dict.solana.program.marketSeedLabel}>
            {bet.betSeed.toString()}
          </DataRow>
          <DataRow label={dict.solana.coreDetail.makerLabel}>
            <span className="break-all font-mono-tabular">{bet.maker}</span>
          </DataRow>
          <DataRow label={dict.solana.coreDetail.takerLabel}>
            <span className="break-all font-mono-tabular">
              {bet.taker === SYS_PROGRAM_ID ? dict.core.openLinkLabel : bet.taker}
            </span>
          </DataRow>
          <DataRow label={dict.solana.coreDetail.makerStakeLabel}>
            {formatStake(bet.makerStake)}
          </DataRow>
          <DataRow label={dict.solana.coreDetail.takerStakeLabel}>
            {formatStake(bet.takerStake)}
          </DataRow>
          <DataRow label={dict.solana.coreDetail.statusLabel}>{statusLabel}</DataRow>
          <DataRow label={dict.solana.coreDetail.acceptDeadlineLabel}>
            {`${formatUtcTimestamp(bet.acceptDeadline)} · ${bet.acceptDeadline.toString()}`}
          </DataRow>
          <DataRow label={dict.solana.coreDetail.expiryLabel}>
            {`${formatUtcTimestamp(bet.expiry)} · ${bet.expiry.toString()}`}
          </DataRow>
          <DataRow label={dict.solana.coreDetail.resolveDeadlineLabel}>
            {`${formatUtcTimestamp(bet.resolveDeadline)} · ${bet.resolveDeadline.toString()}`}
          </DataRow>
          <DataRow label={dict.solana.coreDetail.finalOutcomeLabel}>
            {finalOutcomeLabel}
          </DataRow>
          <DataRow label={dict.solana.coreDetail.resolverLabel}>
            {`${resolverDisplayLabel} (${bet.resolver.kind})`}
          </DataRow>
        </dl>
      </Card>

      <Card
        title={dict.solana.coreDetail.outcomeLabelsLabel}
        description={dict.solana.coreDetail.derivedOutcomesLabel}
      >
        <dl>
          <DataRow label={dict.solana.coreDetail.outcome1Label}>
            {outcomeLabels[0]}
          </DataRow>
          <DataRow label={dict.solana.coreDetail.outcome2Label}>
            {outcomeLabels[1]}
          </DataRow>
        </dl>
      </Card>

      {optimisticResolver ? (
        <SolanaOptimisticStudio
          cluster={market.cluster}
          programId={market.program}
          marketKind="Core"
          marketPda={market.market}
          marketVaultPda={bet.vault}
          maker={bet.maker}
          taker={bet.taker}
          createdSlot={bet.createdSlot}
          marketStatus={bet.status}
          mint={bet.mint}
          mintDecimals={liveDecimals}
          numOutcomes={2}
          outcomeLabels={outcomeLabels}
          observationStart={bet.lockedAt}
          expiry={bet.expiry}
          resolveDeadline={bet.resolveDeadline}
          config={optimisticResolver.config}
          writeAllowed={writeAllowed && !legacyProgram}
          onUpdated={refreshBet}
        />
      ) : null}

      {isOpen && isMaker ? (
        <Card
          title={dict.solana.coreDetail.cancelTitle}
          description={dict.solana.coreDetail.cancelDescription}
        >
          <div className="space-y-3">
            <Field
              label={dict.solana.coreDetail.recipientLabel}
              hint={dict.solana.coreDetail.recipientHint}
              error={cancelRecipientCheck.error ?? undefined}
            >
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={cancelRecipient.recipientTokenAccount}
                  onChange={(event) =>
                    cancelRecipient.setRecipientTokenAccount(event.target.value)
                  }
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
                />
                <button
                  type="button"
                  onClick={() => cancelRecipient.resetRecipientToDerived()}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {dict.solana.coreDetail.resetDerivedAta}
                </button>
              </div>
            </Field>
            <p className="break-all font-mono-tabular text-xs text-[var(--muted)]">
              {`${dict.solana.wallet.derivedAta}: ${
                cancelRecipient.derivedAta ?? dict.common.none
              }`}
            </p>
            {isNativeMint ? (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={effectiveCancelUnwrap}
                  disabled={!cancelRecipientIsOwnWsolAta}
                  onChange={(event) =>
                    setCancelUnwrapWsol(event.target.checked)
                  }
                  className="mt-0.5 accent-[var(--accent)]"
                />
                <span>{dict.v11.unwrapWsolLabel}</span>
              </label>
            ) : null}
            <button
              type="button"
              onClick={() => void handleCancel()}
              disabled={cancelDisabled}
              className={PRIMARY_BUTTON_CLASS}
            >
              {pendingAction === "cancel" ? <Spinner /> : null}
              {dict.solana.coreDetail.cancelAction}
            </button>
          </div>
        </Card>
      ) : null}

      {isOpen && !isMaker ? (
        <Card
          title={dict.solana.coreDetail.acceptTitle}
          description={dict.solana.coreDetail.acceptDescription}
        >
          <div className="space-y-3">
            {!connected ? (
              <p className="text-sm text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
            ) : null}
            {acceptDeadlinePassed ? (
              <InlineAlert tone="plain">{dict.errors.solana.AcceptDeadlinePassed}</InlineAlert>
            ) : null}
            {designatedMismatch ? (
              <InlineAlert tone="plain">{dict.core.accept.designatedOnlyHint}</InlineAlert>
            ) : null}
            {takerInsufficientBalanceMessage ? (
              <InlineAlert tone="plain">{takerInsufficientBalanceMessage}</InlineAlert>
            ) : null}
            {isNativeMint ? (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={acceptNativeSol}
                  onChange={(event) => setAcceptNativeSol(event.target.checked)}
                  className="mt-0.5 accent-[var(--accent)]"
                />
                <span>{dict.v11.useNativeSolLabel}</span>
              </label>
            ) : null}
            <button
              type="button"
              onClick={() => void handleAccept()}
              disabled={acceptDisabled}
              className={PRIMARY_BUTTON_CLASS}
            >
              {pendingAction === "accept" ? <Spinner /> : null}
              {dict.solana.coreDetail.acceptAction}
            </button>
          </div>
        </Card>
      ) : null}

      {isLocked ? (
        <div className="space-y-6">
          <Card
            title={dict.solana.coreDetail.mutualTitle}
            description={dict.solana.coreDetail.mutualDescription}
          >
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={dict.solana.coreDetail.mutualOutcomeLabel}>
                  <select
                    value={mutualOutcome}
                    onChange={(event) => setMutualOutcome(Number(event.target.value))}
                    className={INPUT_CLASS}
                  >
                    <option value={0}>{dict.solana.coreDetail.outcomes.Void}</option>
                    <option value={1}>{dict.solana.coreDetail.outcomes.MakerWins}</option>
                    <option value={2}>{dict.solana.coreDetail.outcomes.TakerWins}</option>
                  </select>
                </Field>
                <DeadlineInput
                  label={dict.solana.coreDetail.mutualDeadlineLabel}
                  value={mutualDeadline}
                  onChange={setMutualDeadline}
                  error={
                    mutualDeadlineExpired ? dict.errors.solana.SignatureExpired : undefined
                  }
                />
              </div>

              <dl>
                <DataRow
                  label={`${dict.solana.coreDetail.makerLabel} · ${dict.solana.coreDetail.mutualOutcomeLabel}`}
                >
                  {formatMutualOutcome(bet.makerMutualOutcome)}
                </DataRow>
                <DataRow
                  label={`${dict.solana.coreDetail.takerLabel} · ${dict.solana.coreDetail.mutualOutcomeLabel}`}
                >
                  {formatMutualOutcome(bet.takerMutualOutcome)}
                </DataRow>
              </dl>

              <div className="space-y-2 border border-[var(--border)] bg-[var(--surface)] p-3">
                <p className="text-sm font-semibold">
                  {dict.solana.coreDetail.mutualApproveAction}
                </p>
                <p className="text-xs text-[var(--muted)]">
                  {dict.solana.coreDetail.mutualApproveHint}
                </p>
                <button
                  type="button"
                  onClick={() => void handleApproveMutual()}
                  disabled={approveMutualDisabled}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {pendingAction === "approve-mutual" ? <Spinner /> : null}
                  {dict.solana.coreDetail.mutualApproveAction}
                </button>
              </div>

              <div className="space-y-3 border border-[var(--border)] bg-[var(--surface)] p-3">
                <button
                  type="button"
                  onClick={() => void handleSignMutual()}
                  disabled={signMutualDisabled}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {mutualSigning ? <Spinner /> : null}
                  {dict.solana.coreDetail.mutualSignAction}
                </button>

                {mutualMessage ? (
                  <div className="space-y-1">
                    <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                      {dict.solana.coreDetail.mutualMessageLabel}
                    </p>
                    <pre className="overflow-x-auto whitespace-pre-wrap break-all border border-[var(--border)] bg-[var(--bg)] p-2 font-mono-tabular text-[11px]">
                      {mutualMessage}
                    </pre>
                  </div>
                ) : null}

                {signedTicketJson ? (
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                        {dict.solana.coreDetail.mutualTicketLabel}
                      </p>
                      <CopyButton
                        value={signedTicketJson}
                        className={SMALL_BUTTON_CLASS}
                      />
                    </div>
                    <pre className="overflow-x-auto whitespace-pre-wrap break-all border border-[var(--border)] bg-[var(--bg)] p-2 font-mono-tabular text-[11px]">
                      {signedTicketJson}
                    </pre>
                  </div>
                ) : null}

                <Field label={dict.solana.coreDetail.mutualTicketLabel}>
                  <textarea
                    value={mutualTicketText}
                    onChange={(event) => setMutualTicketText(event.target.value)}
                    spellCheck={false}
                    rows={3}
                    className={`${INPUT_CLASS} font-mono-tabular`}
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleImportTickets}
                    disabled={mutualTicketText.trim() === ""}
                    className={SECONDARY_BUTTON_CLASS}
                  >
                    {dict.solana.coreDetail.mutualImportAction}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleMutualResolve()}
                    disabled={submitMutualDisabled}
                    className={PRIMARY_BUTTON_CLASS}
                  >
                    {pendingAction === "mutual" ? <Spinner /> : null}
                    {dict.solana.coreDetail.mutualSubmitAction}
                  </button>
                </div>
                {ticketError ? <InlineAlert tone="plain">{ticketError}</InlineAlert> : null}
                <div className="space-y-2 border border-[var(--border)] p-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handlePublishMutualTicket()}
                      disabled={
                        relayBusy ||
                        companionUrl === null ||
                        (signedTicketJson === null &&
                          makerTicket === null &&
                          takerTicket === null)
                      }
                      className={SECONDARY_BUTTON_CLASS}
                    >
                      {relayBusy ? <Spinner /> : null}
                      {dict.v11.publishToRelayAction}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleFetchMutualTickets()}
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
                <dl>
                  <DataRow label={dict.solana.coreDetail.makerLabel}>
                    {makerTicketValid
                      ? makerTicket?.signer ?? dict.common.none
                      : dict.common.none}
                  </DataRow>
                  <DataRow label={dict.solana.coreDetail.takerLabel}>
                    {takerTicketValid
                      ? takerTicket?.signer ?? dict.common.none
                      : dict.common.none}
                  </DataRow>
                </dl>
              </div>
            </div>
          </Card>

          {(bet.resolver.kind === "PythPrice" ||
            bet.resolver.kind === "SocialMultisigInline" ||
            bet.resolver.kind === "SocialMultisigSet") &&
          clockNow !== null &&
          clockNow <= bet.resolveDeadline ? (
            <div className="space-y-3">
              <div>
                <h2 className="text-base font-semibold tracking-tight">
                  {dict.solana.coreDetail.resolveTitle}
                </h2>
                <p className="mt-1 text-sm text-[var(--muted)]">
                  {dict.solana.coreDetail.resolveDescription}
                </p>
              </div>
              {bet.resolver.kind === "PythPrice" ? (
                <SolanaPythStudio
                  programId={market.program}
                  marketKind="Core"
                  marketPda={market.market}
                  observationStart={bet.lockedAt}
                  expiry={bet.expiry}
                  resolveDeadline={bet.resolveDeadline}
                  config={bet.resolver.config}
                  outcomeLabels={{
                    outcome1: outcomeLabels[0] ?? dict.common.outcome,
                    outcome2: outcomeLabels[1] ?? dict.common.outcome,
                  }}
                  writeAllowed={writeAllowed}
                  onResolved={refreshBet}
                  cluster={market.cluster}
                />
              ) : bet.resolver.kind === "SocialMultisigInline" ||
                bet.resolver.kind === "SocialMultisigSet" ? (
                <SolanaWitnessStudio
                  programId={market.program}
                  marketKind="Core"
                  marketPda={market.market}
                  createdSlot={bet.createdSlot}
                  numOutcomes={2}
                  expiry={bet.expiry}
                  resolveDeadline={bet.resolveDeadline}
                  resolver={bet.resolver}
                  coreParticipants={{ maker: bet.maker, taker: bet.taker }}
                  outcomeLabels={outcomeLabels}
                  writeAllowed={writeAllowed}
                  onResolved={refreshBet}
                  cluster={market.cluster}
                  marketStatus={bet.status}
                />
              ) : null}
            </div>
          ) : null}

          {resolveDeadlinePassed ? (
            <Card
              title={dict.solana.coreDetail.timeoutVoidTitle}
              description={dict.solana.coreDetail.timeoutVoidDescription}
            >
              <div className="space-y-3">
                <button
                  type="button"
                  onClick={() => void handleTimeoutVoid()}
                  disabled={timeoutDisabled}
                  className={PRIMARY_BUTTON_CLASS}
                >
                  {pendingAction === "timeout" ? <Spinner /> : null}
                  {dict.solana.coreDetail.timeoutVoidAction}
                </button>
                {!connected ? (
                  <p className="text-sm text-[var(--muted)]">
                    {dict.solana.tx.notConnected}
                  </p>
                ) : null}
              </div>
            </Card>
          ) : null}
        </div>
      ) : null}

      {isResolved ? (
        <Card
          title={dict.solana.coreDetail.claimTitle}
          description={dict.solana.coreDetail.claimDescription}
        >
          <div className="space-y-3">
            <dl>
              <DataRow label={dict.solana.coreDetail.finalOutcomeLabel}>
                {finalOutcomeLabel}
              </DataRow>
              <DataRow label={dict.core.claim.payoutLabel}>
                {claimPayout !== null && claimPayout > 0n
                  ? formatStake(claimPayout)
                  : dict.common.none}
              </DataRow>
            </dl>
            {connectedAlreadyClaimed ? (
              <InlineAlert tone="plain">{dict.errors.solana.AlreadyClaimed}</InlineAlert>
            ) : null}
            {connected !== null &&
            !connectedAlreadyClaimed &&
            claimRole !== null &&
            claimPayout !== null &&
            claimPayout === 0n ? (
              <InlineAlert tone="plain">{dict.errors.solana.NothingToClaim}</InlineAlert>
            ) : null}
            {connected !== null && claimRole === null ? (
              <InlineAlert tone="plain">{dict.errors.solana.NothingToClaim}</InlineAlert>
            ) : null}
            <Field
              label={dict.solana.coreDetail.recipientLabel}
              hint={dict.solana.coreDetail.recipientHint}
              error={claimRecipientCheck.error ?? undefined}
            >
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={claimRecipient.recipientTokenAccount}
                  onChange={(event) =>
                    claimRecipient.setRecipientTokenAccount(event.target.value)
                  }
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
                />
                <button
                  type="button"
                  onClick={() => claimRecipient.resetRecipientToDerived()}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {dict.solana.coreDetail.resetDerivedAta}
                </button>
              </div>
            </Field>
            <p className="break-all font-mono-tabular text-xs text-[var(--muted)]">
              {`${dict.solana.wallet.derivedAta}: ${
                claimRecipient.derivedAta ?? dict.common.none
              }`}
            </p>
            {isNativeMint ? (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={effectiveClaimUnwrap}
                  disabled={!claimRecipientIsOwnWsolAta}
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
              {dict.solana.coreDetail.claimAction}
            </button>
          </div>
        </Card>
      ) : null}

      {showCloseBet ? (
        <CoreCloseBetCard
          market={market}
          bet={bet}
          writeAllowed={writeAllowed}
          onClosed={refreshBet}
        />
      ) : null}

      {(isResolved || isCancelled) && multisigResolver !== null ? (
        <SolanaWitnessStudio
          programId={market.program}
          marketKind="Core"
          marketPda={market.market}
          createdSlot={bet.createdSlot}
          numOutcomes={2}
          expiry={bet.expiry}
          resolveDeadline={bet.resolveDeadline}
          resolver={multisigResolver}
          coreParticipants={{ maker: bet.maker, taker: bet.taker }}
          outcomeLabels={outcomeLabels}
          writeAllowed={writeAllowed}
          onResolved={refreshBet}
          cluster={market.cluster}
          marketStatus={bet.status}
        />
      ) : null}
    </div>
  );
}

function CoreCloseBetCard({
  market,
  bet,
  writeAllowed,
  onClosed,
}: {
  market: ParsedSolanaMarketQuery;
  bet: BetAccountData;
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
    parsedDestination === bet.vault;
  const disabled =
    !writeAllowed || connected === null || pending || destinationInvalid;

  const handleCloseBet = async () => {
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
        kind: "core",
        marketPda: market.market,
        mint: bet.mint,
        signer: connected,
        destinationLamports: parsedDestination,
        optimisticStatePda:
          bet.resolver.kind === "OptimisticBond"
            ? deriveOptimisticStatePda(market.program, market.market)
            : undefined,
      });
      await submitInstructions(instructions, { cluster: market.cluster });
      setSuccess(dict.rentReclaim.success);
      onClosed();
    } catch (closeError) {
      setError(describeCoreError(closeError, dict, market.program));
    } finally {
      setPending(false);
    }
  };

  return (
    <Card
      title={dict.rentReclaim.closeBet}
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
          onClick={() => void handleCloseBet()}
          disabled={disabled}
          className={SECONDARY_BUTTON_CLASS}
        >
          {pending ? <Spinner /> : null}
          {dict.rentReclaim.closeBet}
        </button>
        {error ? <InlineAlert tone="plain">{error}</InlineAlert> : null}
        {success ? <InlineAlert tone="plain">{success}</InlineAlert> : null}
      </div>
    </Card>
  );
}

function SolanaCoreTombstoneView({
  market,
  tombstone,
}: {
  market: ParsedSolanaMarketQuery;
  tombstone: SolanaMarketTombstone;
}) {
  const { dict } = useI18n();
  const { companionUrl } = useRuntimeEndpoints();
  const {
    rpc,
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

  const [loadingTallies, setLoadingTallies] = useState(false);
  const [talliesError, setTalliesError] = useState<string | null>(null);
  const [voteTallies, setVoteTallies] = useState<
    Array<{ address: string; outcome: number }>
  >([]);
  const [optimisticTallies, setOptimisticTallies] = useState<
    Array<{ address: string; rulingOutcome: number; refundBothBonds: boolean }>
  >([]);
  const [closingKey, setClosingKey] = useState<string | null>(null);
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
      setVoteTallies([]);
      setOptimisticTallies([]);
      return () => {
        cancelled = true;
      };
    }
    if (typeof rpc.listUserPositionsAndDuties !== "function") {
      setVoteTallies([]);
      setOptimisticTallies([]);
      return () => {
        cancelled = true;
      };
    }
    setLoadingTallies(true);
    setTalliesError(null);
    void (async () => {
      try {
        const duties = await rpc.listUserPositionsAndDuties(
          market.program,
          connected,
        );
        if (cancelled) return;
        setVoteTallies(
          (duties.voteTallies ?? [])
            .filter(
              (entry) =>
                entry.account.market === market.market &&
                entry.account.payer === connected,
            )
            .map((entry) => ({
              address: entry.address,
              outcome: entry.account.outcome,
            })),
        );
        setOptimisticTallies(
          (duties.optimisticTallies ?? [])
            .filter(
              (entry) =>
                entry.account.market === market.market &&
                entry.account.payer === connected,
            )
            .map((entry) => ({
              address: entry.address,
              rulingOutcome: entry.account.rulingOutcome,
              refundBothBonds: entry.account.refundBothBonds,
            })),
        );
      } catch (error) {
        if (!cancelled) {
          setTalliesError(describeCoreError(error, dict, market.program));
        }
      } finally {
        if (!cancelled) setLoadingTallies(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connected, refreshKey, market.program, market.market, rpc, dict]);

  const handleCloseVoteTally = async (tallyAddress: string) => {
    if (!writeAllowed || connected === null) return;
    setActionError(null);
    setActionSuccess(null);
    setClosingKey(tallyAddress);
    try {
      if (typeof submitInstructions !== "function") {
        throw new Error(dict.solana.tx.notConnected);
      }
      await submitInstructions(
        [
          buildCloseVoteTallyInstruction({
            programId: market.program,
            payer: connected,
            marketPda: market.market,
            tallyPda: tallyAddress,
            destinationLamports: connected,
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.rentReclaim.success);
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setActionError(describeCoreError(error, dict, market.program));
    } finally {
      setClosingKey(null);
    }
  };

  const handleCloseOptimisticTally = async (
    tallyAddress: string,
    rulingOutcome: number,
    refundBothBonds: boolean,
  ) => {
    if (!writeAllowed || connected === null) return;
    setActionError(null);
    setActionSuccess(null);
    setClosingKey(tallyAddress);
    try {
      if (typeof submitInstructions !== "function") {
        throw new Error(dict.solana.tx.notConnected);
      }
      await submitInstructions(
        [
          buildCloseOptimisticTallyInstruction({
            programId: market.program,
            payer: connected,
            marketPda: market.market,
            optimisticTallyPda: tallyAddress,
            destinationLamports: connected,
            args: {
              marketKind: "Core",
              rulingOutcome,
              refundBothBonds,
            },
          }),
        ],
        { cluster: market.cluster },
      );
      setActionSuccess(dict.rentReclaim.success);
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setActionError(describeCoreError(error, dict, market.program));
    } finally {
      setClosingKey(null);
    }
  };

  const shareUrl = buildSolanaSocialShareUrlForMarket(companionUrl, market);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {dict.solana.coreDetail.title}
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
            {tombstone.kindName === "core"
              ? dict.solana.program.kindCore
              : tombstone.kindName === "pool"
                ? dict.solana.program.kindPool
                : dict.nav.orderDesk}
          </DataRow>
        </dl>
      </Card>

      {!connected ? (
        <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm text-[var(--muted)]">
          {dict.solana.tx.notConnected}
        </p>
      ) : (
        <Card title={dict.rentReclaim.title}>
          <div className="space-y-3">
            {loadingTallies ? (
              <p className="flex items-center gap-2 text-sm text-[var(--muted)]">
                <Spinner />
                {dict.common.loading}
              </p>
            ) : null}
            {talliesError ? (
              <InlineAlert tone="plain">{talliesError}</InlineAlert>
            ) : null}
            {!loadingTallies &&
            voteTallies.length === 0 &&
            optimisticTallies.length === 0 ? (
              <p className="text-sm text-[var(--muted)]">{dict.common.none}</p>
            ) : null}
            {voteTallies.map((tally) => (
              <div
                key={tally.address}
                className="flex flex-wrap items-center justify-between gap-2 border border-[var(--border)] px-3 py-2"
              >
                <span className="break-all font-mono-tabular text-xs">
                  {`${tally.address} · #${tally.outcome}`}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCloseVoteTally(tally.address)}
                  disabled={!writeAllowed || closingKey !== null}
                  className={SMALL_BUTTON_CLASS}
                >
                  {closingKey === tally.address ? <Spinner /> : null}
                  {dict.solana.witness.closeTallyAction}
                </button>
              </div>
            ))}
            {optimisticTallies.map((tally) => (
              <div
                key={tally.address}
                className="flex flex-wrap items-center justify-between gap-2 border border-[var(--border)] px-3 py-2"
              >
                <span className="break-all font-mono-tabular text-xs">
                  {`${tally.address} · ${tally.rulingOutcome} · ${
                    tally.refundBothBonds ? "refund" : "winner"
                  }`}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void handleCloseOptimisticTally(
                      tally.address,
                      tally.rulingOutcome,
                      tally.refundBothBonds,
                    )
                  }
                  disabled={!writeAllowed || closingKey !== null}
                  className={SMALL_BUTTON_CLASS}
                >
                  {closingKey === tally.address ? <Spinner /> : null}
                  {dict.solana.witness.closeTallyAction}
                </button>
              </div>
            ))}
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
