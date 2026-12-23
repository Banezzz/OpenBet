"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useState,
} from "react";
import { Trash2 } from "lucide-react";

import { getSolanaRpcUrl, type SolanaCluster } from "../../config/solana";
import { formatTemplate, type TranslationDictionary } from "../../i18n";
import { formatTokenAmount } from "../../lib/math";
import {
  buildSolanaTicketMarketKey,
  fetchTicketsFromRelay,
  publishTicketToRelay,
} from "../../lib/ticket-relay";
import {
  decodeBase58,
  encodeBase58,
  parseSolanaPubkey,
  SYS_PROGRAM_ID,
} from "../../solana/base58";
import { hexToBytes } from "../../solana/bytes";
import {
  buildArbitrateOptimisticOutcomeInstruction,
  buildChallengeOptimisticOutcomeInstruction,
  buildClaimOptimisticBondInstruction,
  buildCloseOptimisticStateInstruction,
  buildCloseOptimisticTallyInstruction,
  buildProposeOptimisticOutcomeInstruction,
  buildRecordArbitrateVotesInstruction,
  buildResolveBetInstruction,
  buildResolveOrderInstruction,
  buildResolvePoolInstruction,
  decodeOptimisticTallyAccount,
  formatSolanaArbitrateVoteMessage,
  parseSolanaArbitrateVoteTicket,
  serializeSolanaArbitrateVoteTicket,
  verifySolanaArbitrateVoteTicket,
  verifySolanaOffchainSignature,
  type OptimisticConfig,
  type OptimisticStateAccountData,
  type OptimisticTallyAccountData,
  type SolanaArbitrateVoteTicket,
  type WitnessSetAccountData,
} from "../../solana/codecs";
import {
  decodeSolanaOpenBetError,
  extractSolanaOpenBetErrorCode,
} from "../../solana/errors";
import {
  deriveAssociatedTokenAddress,
  deriveOptimisticAuthPda,
  deriveOptimisticStatePda,
  deriveOptimisticTallyPda,
  deriveOptimisticVaultPda,
  deriveOrderFillPda,
  derivePositionPda,
} from "../../solana/pda";
import { SolanaRpcClient } from "../../solana/rpc";
import {
  buildEd25519VerifyInstruction,
  type SolanaInstruction,
} from "../../solana/tx";
import {
  buildCreateAssociatedTokenAccountIdempotentInstruction,
  isNativeSolMint,
  planWsolClaimInstructions,
  planWsolFundingInstructions,
  WSOL_DECIMALS,
} from "../../solana/wsol";
import { useI18n } from "../Providers";
import { useRuntimeEndpoints } from "../runtime-settings";
import {
  Card,
  CopyButton,
  DataRow,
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
import { useSolana } from "./SolanaProvider";
import {
  createSolanaRecipientAtaState,
  readWsolFundingContext,
  reduceSolanaRecipientAtaState,
  selectSplFundingTokenAccount,
} from "./solana-view-helpers";

const ARBITRATE_VOTES_PER_BATCH = 2;

export interface SolanaOptimisticStudioProps {
  cluster: SolanaCluster;
  programId: string;
  marketKind: "Core" | "Pool" | "Order";
  marketPda: string;
  marketVaultPda: string;
  marketAuthPda?: string;
  maker?: string;
  taker?: string;
  createdSlot: bigint;
  marketStatus: "Open" | "Locked" | "Cancelled" | "Resolved";
  mint: string;
  mintDecimals: number | null;
  numOutcomes: number;
  outcomeLabels: readonly string[];
  observationStart: bigint;
  expiry: bigint;
  resolveDeadline: bigint;
  config: OptimisticConfig;
  writeAllowed: boolean;
  onUpdated?: () => void | Promise<void>;
  /** Filled taker stake for `MARKET_KIND_ORDER = 3` optimistic proposals. */
  orderFilledTakerStake?: bigint | null;
  /** True when the parent market PDA is already a 9-byte OBCLOSED tombstone. */
  parentTombstoned?: boolean;
}

interface BondEntitlements {
  readonly proposer: bigint;
  readonly challenger: bigint;
}

function popcount32(mask: number): number {
  let count = 0;
  for (let bit = 0; bit < 32; bit += 1) {
    if (((mask >>> bit) & 1) === 1) count += 1;
  }
  return count;
}

function bitSet32(mask: number, index: number): boolean {
  if (!Number.isInteger(index) || index < 0 || index > 31) return false;
  return ((mask >>> index) & 1) === 1;
}

function decodeSignatureBytes(value: string): Uint8Array | null {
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

function parseArbitrateTicketInput(text: string): SolanaArbitrateVoteTicket[] {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("empty");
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
  return candidates.map((json) => parseSolanaArbitrateVoteTicket(json));
}

function computeBondEntitlements(
  state: OptimisticStateAccountData,
  marketUnresolved: boolean,
  clockNow: bigint | null,
  resolveDeadline: bigint,
): BondEntitlements | null {
  if (clockNow === null) return null;
  const bond = state.bondAmount;
  if (state.status === "Proposed") {
    if (clockNow > state.challengeDeadline || !marketUnresolved) {
      return { proposer: bond, challenger: 0n };
    }
    return null;
  }
  if (state.status === "Challenged") {
    if (clockNow > resolveDeadline || !marketUnresolved) {
      return { proposer: bond, challenger: bond };
    }
    return null;
  }
  if (state.status === "Arbitrated") {
    if (state.refundBothBonds) {
      return { proposer: bond, challenger: bond };
    }
    if (state.finalOutcome === state.proposedOutcome) {
      return { proposer: bond * 2n, challenger: 0n };
    }
    return { proposer: 0n, challenger: bond * 2n };
  }
  return null;
}

function describeError(
  error: unknown,
  dict: TranslationDictionary,
  programId: string,
): string {
  if (extractSolanaOpenBetErrorCode(error) !== null) {
    return decodeSolanaOpenBetError(error, dict, programId);
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return decodeSolanaOpenBetError(error, dict, programId);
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

export function SolanaOptimisticStudio({
  cluster,
  programId,
  marketKind,
  marketPda,
  marketVaultPda,
  marketAuthPda,
  maker,
  taker,
  createdSlot,
  marketStatus,
  mint,
  mintDecimals,
  numOutcomes,
  outcomeLabels,
  observationStart,
  expiry,
  resolveDeadline,
  config,
  writeAllowed,
  onUpdated,
  orderFilledTakerStake,
  parentTombstoned,
}: SolanaOptimisticStudioProps) {
  const { dict } = useI18n();
  const { companionUrl } = useRuntimeEndpoints();
  const solana = useSolana();
  const { rpc, submitInstructions, solanaWallet, activeCluster } = solana;
  const { clockNow, refreshClock } = useSolanaClockSafe(cluster);
  const targetCluster = cluster;
  const getRpcForClusterFn = solana.getRpcForCluster;
  const clusterRpc = useMemo(
    () =>
      typeof getRpcForClusterFn === "function"
        ? getRpcForClusterFn(targetCluster)
        : targetCluster === activeCluster
          ? rpc
          : new SolanaRpcClient({ url: getSolanaRpcUrl(targetCluster) }),
    [getRpcForClusterFn, targetCluster, activeCluster, rpc],
  );

  const connectedRaw =
    typeof solanaWallet?.publicKey === "string" ? solanaWallet.publicKey : null;
  const connected = useMemo(
    () => (connectedRaw !== null ? parseSolanaPubkey(connectedRaw) : null),
    [connectedRaw],
  );

  const pdas = useMemo(() => {
    try {
      return {
        state: deriveOptimisticStatePda(programId, marketPda),
        auth: deriveOptimisticAuthPda(programId, marketPda),
        vault: deriveOptimisticVaultPda(programId, marketPda),
      };
    } catch {
      return null;
    }
  }, [programId, marketPda]);
  const optimisticStatePda = pdas?.state ?? "";
  const optimisticAuthPda = pdas?.auth ?? marketAuthPda ?? "";
  const optimisticVaultPda = pdas?.vault ?? marketVaultPda ?? "";

  const [optimisticState, setOptimisticState] =
    useState<OptimisticStateAccountData | null>(null);
  const [stateLoading, setStateLoading] = useState(false);
  const [stateError, setStateError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [witnessSet, setWitnessSet] = useState<WitnessSetAccountData | null>(
    null,
  );
  const [witnessSetError, setWitnessSetError] = useState<string | null>(null);
  const [proposedOutcome, setProposedOutcome] = useState(1);
  const [proposeUseNativeSol, setProposeUseNativeSol] = useState(true);
  const [challengeUseNativeSol, setChallengeUseNativeSol] = useState(true);
  const [rulingOutcome, setRulingOutcome] = useState(1);
  const [refundBothBonds, setRefundBothBonds] = useState(false);
  const [tally, setTally] = useState<OptimisticTallyAccountData | null>(null);
  const [tallyLoading, setTallyLoading] = useState(false);
  const [tallyError, setTallyError] = useState<string | null>(null);
  const [claimUnwrapWsol, setClaimUnwrapWsol] = useState(true);
  const [actionPending, setActionPending] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [signing, setSigning] = useState(false);
  const [signedTicketJson, setSignedTicketJson] = useState<string | null>(null);
  const [collectedTickets, setCollectedTickets] = useState<
    SolanaArbitrateVoteTicket[]
  >([]);
  const [pastedTickets, setPastedTickets] = useState("");
  const [ticketImportError, setTicketImportError] = useState<string | null>(
    null,
  );
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayNotice, setRelayNotice] = useState<string | null>(null);
  const [relayError, setRelayError] = useState<string | null>(null);
  const [stakedArbiters, setStakedArbiters] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );

  const [claimRecipientState, dispatchClaimRecipient] = useReducer(
    reduceSolanaRecipientAtaState,
    null,
    () => createSolanaRecipientAtaState(connected, mint),
  );

  const isNativeMint = isNativeSolMint(mint);
  const marketUnresolved =
    parentTombstoned !== true &&
    (marketKind === "Core"
      ? marketStatus === "Locked"
      : marketStatus === "Open");
  const deadlinePassed = clockNow !== null && clockNow > resolveDeadline;
  const marketTerminal =
    parentTombstoned === true ||
    marketStatus === "Resolved" ||
    marketStatus === "Cancelled" ||
    deadlinePassed;
  const withinResolveDeadline = clockNow !== null && clockNow <= resolveDeadline;

  useEffect(() => {
    let cancelled = false;
    setStateError(null);
    setStateLoading(true);
    if (typeof clusterRpc?.fetchOptimisticState !== "function") {
      setOptimisticState(null);
      setStateLoading(false);
      return () => {
        cancelled = true;
      };
    }
    void (async () => {
      try {
        const next = await clusterRpc.fetchOptimisticState(programId, marketPda);
        if (!cancelled) setOptimisticState(next);
      } catch (error) {
        if (!cancelled) {
          setOptimisticState(null);
          setStateError(describeError(error, dict, programId));
        }
      } finally {
        if (!cancelled) setStateLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [programId, marketPda, targetCluster, refreshKey]);

  const witnessSetAddress =
    config.arbiters.kind === "Set" ? config.arbiters.witnessSet : null;
  useEffect(() => {
    let cancelled = false;
    setWitnessSetError(null);
    if (witnessSetAddress === null) {
      setWitnessSet(null);
      return () => {
        cancelled = true;
      };
    }
    if (typeof clusterRpc?.getWitnessSetAccount !== "function") {
      setWitnessSet(null);
      return () => {
        cancelled = true;
      };
    }
    void (async () => {
      try {
        const result = await clusterRpc.getWitnessSetAccount(
          witnessSetAddress,
          programId,
        );
        if (cancelled) return;
        setWitnessSet(result);
        if (result === null) setWitnessSetError(dict.common.notFound);
      } catch (error) {
        if (!cancelled) {
          setWitnessSet(null);
          setWitnessSetError(describeError(error, dict, programId));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [witnessSetAddress, programId, targetCluster, refreshKey]);

  const tallyRuling =
    optimisticState?.status === "Arbitrated"
      ? optimisticState.finalOutcome
      : rulingOutcome;
  const tallyRefund =
    optimisticState?.status === "Arbitrated"
      ? optimisticState.refundBothBonds
      : refundBothBonds;

  useEffect(() => {
    let cancelled = false;
    setTallyError(null);
    if (stateLoading) {
      return () => {
        cancelled = true;
      };
    }
    if (
      (optimisticState === null && !marketTerminal) ||
      optimisticState?.status === "Proposed" ||
      typeof clusterRpc?.fetchOptimisticTally !== "function"
    ) {
      setTally(null);
      setTallyLoading(false);
      return () => {
        cancelled = true;
      };
    }
    setTallyLoading(true);
    void (async () => {
      try {
        let next = await clusterRpc.fetchOptimisticTally(
          programId,
          marketPda,
          tallyRuling,
          tallyRefund,
        );
        if (
          next === null &&
          marketTerminal &&
          typeof clusterRpc.getMultipleAccountsInfo === "function"
        ) {
          const candidatePdas: string[] = [];
          for (let outcome = 0; outcome <= numOutcomes; outcome += 1) {
            for (const refund of [false, true]) {
              try {
                candidatePdas.push(
                  deriveOptimisticTallyPda(programId, marketPda, outcome, refund),
                );
              } catch {
                // Skip invalid derivations.
              }
            }
          }
          if (candidatePdas.length > 0) {
            const infos = await clusterRpc.getMultipleAccountsInfo(candidatePdas);
            const decoded: OptimisticTallyAccountData[] = [];
            for (const info of infos) {
              if (!info || info.owner !== programId || info.data.length === 0) continue;
              try {
                const candidate = decodeOptimisticTallyAccount(info.data);
                if (candidate.market === marketPda) decoded.push(candidate);
              } catch {
                // Ignore non-tally accounts.
              }
            }
            next =
              (connected !== null
                ? decoded.find((item) => item.payer === connected)
                : undefined) ??
              decoded[0] ??
              null;
          }
        }
        if (!cancelled) setTally(next);
      } catch (error) {
        if (!cancelled) {
          setTally(null);
          setTallyError(describeError(error, dict, programId));
        }
      } finally {
        if (!cancelled) setTallyLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    programId,
    marketPda,
    targetCluster,
    stateLoading,
    marketTerminal,
    connected,
    numOutcomes,
    optimisticState?.status,
    tallyRuling,
    tallyRefund,
    refreshKey,
  ]);

  useEffect(() => {
    setCollectedTickets([]);
    setSignedTicketJson(null);
    setTicketImportError(null);
    setRelayNotice(null);
    setRelayError(null);
  }, [
    rulingOutcome,
    refundBothBonds,
    programId,
    marketPda,
    createdSlot,
    optimisticState?.status,
  ]);

  const arbiterList = useMemo(() => {
    if (config.arbiters.kind === "Inline") {
      return [...config.arbiters.arbiters];
    }
    return witnessSet ? [...witnessSet.witnesses] : [];
  }, [config.arbiters, witnessSet]);

  const rawClaimRecipient =
    claimRecipientState && typeof claimRecipientState === "object"
      ? claimRecipientState
      : createSolanaRecipientAtaState(connected, mint);
  const claimRecipient = reduceSolanaRecipientAtaState(rawClaimRecipient, {
    type: "context-changed",
    connectedWallet: connected,
    mint,
  });

  useEffect(() => {
    dispatchClaimRecipient({
      type: "context-changed",
      connectedWallet: connected,
      mint,
    });
  }, [connected, mint]);

  const setClaimRecipient = useCallback(
    (value: string) => {
      dispatchClaimRecipient({
        type: "context-changed",
        connectedWallet: connected,
        mint,
      });
      dispatchClaimRecipient({ type: "user-input", value });
    },
    [connected, mint],
  );
  const resetClaimRecipient = useCallback(() => {
    dispatchClaimRecipient({
      type: "context-changed",
      connectedWallet: connected,
      mint,
    });
    dispatchClaimRecipient({ type: "reset-derived" });
  }, [connected, mint]);

  const parsedClaimRecipient = parseSolanaPubkey(
    claimRecipient.recipientTokenAccount,
  );
  const claimRecipientIsVault =
    parsedClaimRecipient !== null &&
    parsedClaimRecipient === optimisticVaultPda;
  const claimRecipientError =
    claimRecipient.recipientTokenAccount.trim() === ""
      ? null
      : parsedClaimRecipient === null
        ? dict.solana.tx.invalidPubkey
        : claimRecipientIsVault
          ? dict.errors.solana.InvalidTokenAccount
          : null;
  const claimRecipientIsOwnWsolAta =
    isNativeMint &&
    parsedClaimRecipient !== null &&
    claimRecipient.derivedAta !== null &&
    parsedClaimRecipient === claimRecipient.derivedAta;
  const effectiveClaimUnwrap =
    isNativeMint && claimUnwrapWsol && claimRecipientIsOwnWsolAta;

  const optimisticTallyPda = useMemo(() => {
    try {
      return deriveOptimisticTallyPda(
        programId,
        marketPda,
        rulingOutcome,
        refundBothBonds,
      );
    } catch {
      return null;
    }
  }, [programId, marketPda, rulingOutcome, refundBothBonds]);

  const tallyMatchesParams =
    tally !== null &&
    tally.market === marketPda &&
    tally.marketKind === marketKind &&
    tally.rulingOutcome === tallyRuling &&
    tally.refundBothBonds === tallyRefund;
  const seenMask = tallyMatchesParams ? tally.seenMask : 0;
  const seenCount = popcount32(seenMask);
  const expectedTicketKind: "core" | "pool" | "order" =
    marketKind === "Core" ? "core" : marketKind === "Pool" ? "pool" : "order";

  const pendingTickets = useMemo(
    () =>
      collectedTickets.filter((ticket) => {
        if (
          ticket.programId !== programId ||
          ticket.market !== marketPda ||
          ticket.createdSlot !== createdSlot.toString()
        ) {
          return false;
        }
        const kind = ticket.kind ?? ticket.marketKind;
        if (kind !== expectedTicketKind) return false;
        if (
          ticket.rulingOutcome !== rulingOutcome ||
          ticket.refundBothBonds !== refundBothBonds
        ) {
          return false;
        }
        if (config.forbidStakedArbiter && stakedArbiters.has(ticket.signer)) {
          return false;
        }
        const index = arbiterList.indexOf(ticket.signer);
        return index >= 0 && !bitSet32(seenMask, index);
      }),
    [
      collectedTickets,
      programId,
      marketPda,
      createdSlot,
      expectedTicketKind,
      rulingOutcome,
      refundBothBonds,
      config.forbidStakedArbiter,
      stakedArbiters,
      arbiterList,
      seenMask,
    ],
  );

  const threshold = config.arbiterThreshold;
  const totalCollected = Math.min(
    threshold,
    seenCount + pendingTickets.length,
  );
  const tallyReachedThreshold = seenCount >= threshold;

  useEffect(() => {
    if (!config.forbidStakedArbiter || arbiterList.length === 0) {
      setStakedArbiters((prev) => (prev.size === 0 ? prev : new Set<string>()));
      return;
    }
    let cancelled = false;
    const run = async () => {
      const next = new Set<string>();
      if (marketKind === "Core") {
        let betMaker = maker ?? null;
        let betTaker = taker ?? null;
        if (
          (betMaker === null || betTaker === null) &&
          typeof clusterRpc.getBetAccount === "function"
        ) {
          try {
            const bet = await clusterRpc.getBetAccount(marketPda, programId);
            if (bet) {
              betMaker = bet.maker;
              betTaker = bet.taker;
            }
          } catch {
            // Best-effort read; on-chain program still enforces stake exclusion.
          }
        }
        if (betMaker && marketStatus !== "Cancelled") next.add(betMaker);
        if (
          betTaker &&
          betTaker !== SYS_PROGRAM_ID &&
          (marketStatus === "Locked" || marketStatus === "Resolved")
        ) {
          next.add(betTaker);
        }
      } else if (marketKind === "Pool") {
        if (typeof clusterRpc.getPoolPositionAccount === "function") {
          await Promise.all(
            arbiterList.map(async (arbiter) => {
              try {
                const pos = await clusterRpc.getPoolPositionAccount(
                  programId,
                  marketPda,
                  arbiter,
                );
                if (pos && pos.totalStake > 0n) next.add(arbiter);
              } catch {
                // Ignore missing position PDAs.
              }
            }),
          );
        }
      } else {
        let orderMaker = maker ?? null;
        if (
          orderMaker === null &&
          typeof clusterRpc.fetchOrderAccount === "function"
        ) {
          try {
            const order = await clusterRpc.fetchOrderAccount(marketPda, programId);
            if (order) orderMaker = order.maker;
          } catch {
            // Best-effort read; on-chain program still enforces stake exclusion.
          }
        }
        if (orderMaker && marketStatus !== "Cancelled") next.add(orderMaker);
        if (typeof clusterRpc.fetchOrderFillAccount === "function") {
          await Promise.all(
            arbiterList.map(async (arbiter) => {
              try {
                if (orderMaker && arbiter === orderMaker) {
                  next.add(arbiter);
                  return;
                }
                const fillPda = deriveOrderFillPda(
                  programId,
                  marketPda,
                  arbiter,
                ).address;
                const fill = await clusterRpc.fetchOrderFillAccount(
                  fillPda,
                  programId,
                );
                if (
                  fill &&
                  (fill.takerStake > 0n || fill.matchedMakerStake > 0n)
                ) {
                  next.add(arbiter);
                }
              } catch {
                // Ignore missing fill PDAs.
              }
            }),
          );
        }
      }
      if (!cancelled) {
        setStakedArbiters((prev) => {
          if (prev.size === next.size) {
            let identical = true;
            for (const key of next) {
              if (!prev.has(key)) {
                identical = false;
                break;
              }
            }
            if (identical) return prev;
          }
          return next;
        });
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [
    config.forbidStakedArbiter,
    arbiterList,
    marketKind,
    maker,
    taker,
    marketStatus,
    clusterRpc,
    marketPda,
    programId,
    refreshKey,
  ]);

  const connectedArbiterIndex =
    connected !== null ? arbiterList.indexOf(connected) : -1;
  const connectedIsArbiter = connectedArbiterIndex >= 0;
  const connectedIsStakedForbidden =
    config.forbidStakedArbiter &&
    connected !== null &&
    stakedArbiters.has(connected);
  const connectedAlreadyRecorded =
    connectedIsArbiter ? bitSet32(seenMask, connectedArbiterIndex) : false;
  const connectedTicketCollected =
    connected !== null &&
    collectedTickets.some((ticket) => ticket.signer === connected);

  const arbiterDataReady =
    config.arbiters.kind === "Inline" ||
    (witnessSet !== null && witnessSet.frozen);
  const arbitrationActive =
    optimisticState?.status === "Challenged" &&
    marketUnresolved &&
    withinResolveDeadline;

  const canProposeNow =
    stateError === null &&
    !stateLoading &&
    writeAllowed &&
    connected !== null &&
    optimisticState === null &&
    marketUnresolved &&
    clockNow !== null &&
    clockNow >= observationStart &&
    (config.allowEarlyPropose || clockNow >= expiry) &&
    clockNow + config.challengeWindow + config.settlementBuffer <=
      resolveDeadline &&
    (marketKind !== "Order" ||
      orderFilledTakerStake === undefined ||
      orderFilledTakerStake === null ||
      orderFilledTakerStake > 0n) &&
    proposedOutcome >= 0 &&
    proposedOutcome <= numOutcomes &&
    actionPending === null;

  const canChallengeNow =
    writeAllowed &&
    connected !== null &&
    optimisticState !== null &&
    optimisticState.status === "Proposed" &&
    marketUnresolved &&
    clockNow !== null &&
    clockNow <= optimisticState.challengeDeadline &&
    connected !== optimisticState.proposer &&
    actionPending === null;

  const canSignTicket =
    arbitrationActive &&
    writeAllowed &&
    connected !== null &&
    connectedIsArbiter &&
    !connectedIsStakedForbidden &&
    !connectedAlreadyRecorded &&
    !connectedTicketCollected &&
    arbiterDataReady &&
    actionPending === null &&
    !signing &&
    !relayBusy;

  const canRecordVotes =
    arbitrationActive &&
    writeAllowed &&
    connected !== null &&
    arbiterDataReady &&
    pendingTickets.length > 0 &&
    actionPending === null &&
    !signing &&
    !relayBusy;

  const canArbitrateNow =
    arbitrationActive &&
    writeAllowed &&
    connected !== null &&
    tallyReachedThreshold &&
    actionPending === null;

  const canFinalizeProposal =
    optimisticState !== null &&
    marketUnresolved &&
    withinResolveDeadline &&
    ((optimisticState.status === "Proposed" &&
      clockNow !== null &&
      clockNow > optimisticState.challengeDeadline) ||
      optimisticState.status === "Arbitrated");
  const resolvedOutcome =
    optimisticState === null
      ? null
      : optimisticState.status === "Arbitrated"
        ? optimisticState.finalOutcome
        : optimisticState.proposedOutcome;
  const finalizeDisabled =
    !writeAllowed ||
    connected === null ||
    actionPending !== null ||
    !canFinalizeProposal ||
    resolvedOutcome === null;

  const entitlements = optimisticState
    ? computeBondEntitlements(
        optimisticState,
        marketUnresolved,
        clockNow,
        resolveDeadline,
      )
    : null;
  const claimantRole: "proposer" | "challenger" | null =
    optimisticState !== null && connected !== null
      ? connected === optimisticState.proposer
        ? "proposer"
        : optimisticState.challenger !== SYS_PROGRAM_ID &&
            connected === optimisticState.challenger
          ? "challenger"
          : null
      : null;
  const claimantEntitlement =
    claimantRole === "proposer"
      ? (entitlements?.proposer ?? 0n)
      : claimantRole === "challenger"
        ? (entitlements?.challenger ?? 0n)
        : 0n;
  const claimantClaimed =
    claimantRole === "proposer"
      ? optimisticState?.proposerClaimed === true
      : claimantRole === "challenger"
        ? optimisticState?.challengerClaimed === true
        : false;
  const claimDisabled =
    !writeAllowed ||
    connected === null ||
    actionPending !== null ||
    optimisticState === null ||
    claimantRole === null ||
    entitlements === null ||
    claimantEntitlement <= 0n ||
    claimantClaimed ||
    parsedClaimRecipient === null ||
    claimRecipientIsVault;

  const isProposer =
    optimisticState !== null &&
    connected !== null &&
    connected === optimisticState.proposer;
  const allOwedBondsClaimed =
    optimisticState !== null &&
    entitlements !== null &&
    (entitlements.proposer === 0n || optimisticState.proposerClaimed) &&
    (entitlements.challenger === 0n || optimisticState.challengerClaimed);
  const dustRecipientAta = useMemo(() => {
    if (connected === null) return null;
    try {
      return deriveAssociatedTokenAddress(connected, mint);
    } catch {
      return null;
    }
  }, [connected, mint]);
  const showCloseState =
    (optimisticState !== null && marketTerminal) ||
    (optimisticState === null &&
      marketTerminal &&
      parentTombstoned !== true);
  const closeStateDisabled =
    !writeAllowed ||
    connected === null ||
    actionPending !== null ||
    optimisticState === null ||
    !marketTerminal ||
    !allOwedBondsClaimed ||
    dustRecipientAta === null;

  const tallyCloseAllowed =
    tally !== null &&
    (marketTerminal ||
      (clockNow !== null && clockNow > resolveDeadline) ||
      optimisticState?.status === "Arbitrated" ||
      optimisticState === null);
  const isTallyPayer =
    tally !== null && connected !== null && tally.payer === connected;
  const closeTallyDisabled =
    !writeAllowed ||
    connected === null ||
    actionPending !== null ||
    tally === null ||
    !isTallyPayer ||
    !tallyCloseAllowed;
  const showCloseTallyCard =
    tallyCloseAllowed || (marketTerminal && tally === null);

  const formatBond = (amount: bigint): string => {
    if (
      typeof mintDecimals === "number" &&
      Number.isInteger(mintDecimals) &&
      mintDecimals >= 0 &&
      mintDecimals <= 255
    ) {
      try {
        return formatTokenAmount(amount, mintDecimals);
      } catch {
        // Fall back to raw base units when metadata is malformed.
      }
    }
    return amount.toString();
  };

  const outcomeLabelAt = (outcome: number): string => {
    if (outcome === 0) return dict.solana.coreDetail.outcomes.Void;
    return (
      outcomeLabels[outcome - 1] ??
      formatTemplate(dict.solana.poolDetail.outcomeLabel, { index: outcome })
    );
  };

  const statusLabel = (() => {
    const status = dict.resolvers.optimisticBond.status;
    if (optimisticState === null) return status.NONE;
    if (optimisticState.status === "Proposed") return status.PROPOSED;
    if (optimisticState.status === "Challenged") return status.CHALLENGED;
    return status.ARBITRATED;
  })();

  const refreshAll = () => {
    setRefreshKey((value) => value + 1);
    if (typeof refreshClock === "function") void refreshClock();
  };

  const resolveFunding = async (
    owner: string,
    requiredAmount: bigint,
    preferNativeSol: boolean,
  ): Promise<
    | { ok: true; tokenAccount: string; prefix: SolanaInstruction[] }
    | { ok: false; error: string }
  > => {
    if (preferNativeSol && isNativeMint) {
      const context = await readWsolFundingContext(clusterRpc, owner);
      if (context === null) {
        return { ok: false, error: dict.common.rpcError };
      }
      const plan = planWsolFundingInstructions({
        owner,
        requiredAmount,
        existingAtaBalance: context.existingAtaBalance,
        nativeLamportsBalance: context.nativeLamportsBalance,
        ataExists: context.ataExists,
      });
      if (!plan.ok) {
        return {
          ok: false,
          error: formatTemplate(dict.errors.ERC20InsufficientBalance, {
            sender: owner,
            balance: formatTokenAmount(
              context.nativeLamportsBalance,
              WSOL_DECIMALS,
            ),
            needed: formatTokenAmount(plan.neededLamports, WSOL_DECIMALS),
          }),
        };
      }
      return {
        ok: true,
        tokenAccount: plan.ata,
        prefix: [...plan.instructions],
      };
    }

    let derivedAta: string | null = null;
    try {
      derivedAta = deriveAssociatedTokenAddress(owner, mint);
    } catch {
      derivedAta = null;
    }
    if (typeof clusterRpc?.getSplMintAndBalance === "function") {
      try {
        const result = await clusterRpc.getSplMintAndBalance(mint, owner);
        const selected = selectSplFundingTokenAccount(
          result.accounts,
          derivedAta,
          requiredAmount,
        );
        if (selected !== null) {
          return { ok: true, tokenAccount: selected, prefix: [] };
        }
      } catch {
        // Fail closed below.
      }
    }
    return { ok: false, error: dict.solana.tx.invalidAmount };
  };

  const handlePropose = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      !canProposeNow ||
      connected === null ||
      optimisticStatePda === "" ||
      optimisticAuthPda === "" ||
      optimisticVaultPda === ""
    ) {
      return;
    }
    setActionPending("propose");
    try {
      const funding = await resolveFunding(
        connected,
        config.bondAmount,
        isNativeMint && proposeUseNativeSol,
      );
      if (!funding.ok) {
        setActionError(funding.error);
        return;
      }
      const instruction = buildProposeOptimisticOutcomeInstruction({
        programId,
        proposer: connected,
        marketPda,
        optimisticStatePda,
        optimisticAuthPda,
        optimisticVaultPda,
        mint,
        proposerTokenAccount: funding.tokenAccount,
        args: { marketKind, outcome: proposedOutcome },
      });
      await submitInstructions([...funding.prefix, instruction], { cluster });
      setActionSuccess(dict.solana.tx.success);
      refreshAll();
      await onUpdated?.();
    } catch (error) {
      setActionError(describeError(error, dict, programId));
    } finally {
      setActionPending(null);
    }
  };

  const handleChallenge = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      !canChallengeNow ||
      connected === null ||
      optimisticState === null ||
      optimisticStatePda === "" ||
      optimisticVaultPda === ""
    ) {
      return;
    }
    setActionPending("challenge");
    try {
      const funding = await resolveFunding(
        connected,
        optimisticState.bondAmount,
        isNativeMint && challengeUseNativeSol,
      );
      if (!funding.ok) {
        setActionError(funding.error);
        return;
      }
      const instruction = buildChallengeOptimisticOutcomeInstruction({
        programId,
        challenger: connected,
        marketPda,
        optimisticStatePda,
        optimisticVaultPda,
        mint,
        challengerTokenAccount: funding.tokenAccount,
        args: { marketKind },
      });
      await submitInstructions([...funding.prefix, instruction], { cluster });
      setActionSuccess(dict.solana.tx.success);
      refreshAll();
      await onUpdated?.();
    } catch (error) {
      setActionError(describeError(error, dict, programId));
    } finally {
      setActionPending(null);
    }
  };

  const handleSignTicket = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!canSignTicket || connected === null || !arrayIncludesArbiter(arbiterList, connected)) {
      return;
    }
    if (typeof solanaWallet?.signMessage !== "function") {
      setActionError(dict.solana.tx.notConnected);
      return;
    }
    setSigning(true);
    try {
      const message = formatSolanaArbitrateVoteMessage({
        programId,
        marketKind,
        marketPda,
        createdSlot,
        rulingOutcome,
        refundBothBonds,
      });
      const signed = await solanaWallet.signMessage(message, "utf8");
      const signer = parseSolanaPubkey(signed.publicKey);
      if (signer === null || signer !== connected) {
        throw new Error(dict.errors.solana.InvalidSignature);
      }
      const signatureBase58 =
        signed.signatureBase58 ||
        (signed.signature instanceof Uint8Array
          ? encodeBase58(signed.signature)
          : "");
      if (
        !signatureBase58 ||
        !verifySolanaOffchainSignature(connected, message, signatureBase58)
      ) {
        throw new Error(dict.errors.solana.InvalidSignature);
      }
      const ticket: SolanaArbitrateVoteTicket = {
        ticketKind: "arbitrate-vote",
        kind: expectedTicketKind,
        programId,
        market: marketPda,
        createdSlot: createdSlot.toString(),
        rulingOutcome,
        refundBothBonds,
        signer: connected,
        signature: signatureBase58,
      };
      if (!verifySolanaArbitrateVoteTicket(ticket)) {
        throw new Error(dict.errors.solana.InvalidSignature);
      }
      setSignedTicketJson(serializeSolanaArbitrateVoteTicket(ticket));
      setCollectedTickets((previous) =>
        previous.some((item) => item.signer === ticket.signer)
          ? previous
          : [...previous, ticket],
      );
    } catch (error) {
      setActionError(describeError(error, dict, programId));
    } finally {
      setSigning(false);
    }
  };

  const handleImportTickets = () => {
    setTicketImportError(null);
    setActionError(null);
    setActionSuccess(null);
    try {
      const tickets = parseArbitrateTicketInput(pastedTickets);
      if (tickets.length === 0) {
        throw new Error(dict.resolvers.optimisticBond.invalidTicket);
      }
      const accepted: SolanaArbitrateVoteTicket[] = [];
      const seenSigners = new Set(
        collectedTickets
          .map((ticket) => ticket.signer),
      );
      for (const ticket of tickets) {
        const kind = ticket.kind ?? ticket.marketKind;
        const signer = parseSolanaPubkey(ticket.signer);
        if (
          kind !== expectedTicketKind ||
          ticket.programId !== programId ||
          ticket.market !== marketPda ||
          ticket.createdSlot !== createdSlot.toString() ||
          ticket.rulingOutcome !== rulingOutcome ||
          ticket.refundBothBonds !== refundBothBonds ||
          signer === null ||
          !arrayIncludesArbiter(arbiterList, signer) ||
          (config.forbidStakedArbiter && stakedArbiters.has(signer)) ||
          !verifySolanaArbitrateVoteTicket(ticket)
        ) {
          throw new Error(dict.resolvers.optimisticBond.invalidTicket);
        }
        const index = arbiterList.indexOf(signer);
        if (bitSet32(seenMask, index) || seenSigners.has(signer)) {
          throw new Error(dict.resolvers.optimisticBond.invalidTicket);
        }
        seenSigners.add(signer);
        accepted.push({ ...ticket, signer });
      }
      setCollectedTickets((previous) => [...previous, ...accepted]);
      setPastedTickets("");
    } catch {
      setTicketImportError(dict.resolvers.optimisticBond.invalidTicket);
    }
  };

  const handleRemoveTicket = (signer: string) => {
    setCollectedTickets((previous) =>
      previous.filter((ticket) => ticket.signer !== signer),
    );
  };

  const handlePublishTicket = async () => {
    setRelayNotice(null);
    setRelayError(null);
    const rawTicket =
      signedTicketJson ??
      (collectedTickets.length > 0
        ? serializeSolanaArbitrateVoteTicket(collectedTickets[0])
        : null);
    if (!companionUrl || rawTicket === null) return;
    setRelayBusy(true);
    try {
      const marketKey = buildSolanaTicketMarketKey(
        cluster,
        programId,
        marketPda,
      );
      const ok = await publishTicketToRelay({
        companionUrl,
        ticketKind: "solana-optimistic-arbitrate",
        marketKey,
        rawTicket,
      });
      setRelayNotice(ok ? dict.solana.tx.success : dict.common.rpcError);
    } catch (error) {
      setRelayError(describeError(error, dict, programId));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleFetchTickets = async () => {
    setRelayNotice(null);
    setRelayError(null);
    if (!companionUrl) return;
    setRelayBusy(true);
    try {
      const marketKey = buildSolanaTicketMarketKey(
        cluster,
        programId,
        marketPda,
      );
      const rawTickets = await fetchTicketsFromRelay({
        companionUrl,
        ticketKind: "solana-optimistic-arbitrate",
        marketKey,
        verifyTicket: (rawTicket) => {
          try {
            const ticket = parseSolanaArbitrateVoteTicket(rawTicket);
            if (!verifySolanaArbitrateVoteTicket(ticket)) return false;
            const kind = ticket.kind ?? ticket.marketKind;
            if (kind !== expectedTicketKind) return false;
            if (
              ticket.programId !== programId ||
              ticket.market !== marketPda ||
              ticket.createdSlot !== createdSlot.toString() ||
              ticket.rulingOutcome !== rulingOutcome ||
              ticket.refundBothBonds !== refundBothBonds
            ) {
              return false;
            }
            if (config.forbidStakedArbiter && stakedArbiters.has(ticket.signer)) {
              return false;
            }
            return arrayIncludesArbiter(arbiterList, ticket.signer);
          } catch {
            return false;
          }
        },
      });
      const accepted: SolanaArbitrateVoteTicket[] = [];
      const seenSigners = new Set(collectedTickets.map((t) => t.signer));
      for (const rawTicket of rawTickets) {
        try {
          const ticket = parseSolanaArbitrateVoteTicket(rawTicket);
          if (!verifySolanaArbitrateVoteTicket(ticket)) continue;
          const index = arbiterList.indexOf(ticket.signer);
          if (index < 0 || bitSet32(seenMask, index)) continue;
          if (seenSigners.has(ticket.signer)) continue;
          seenSigners.add(ticket.signer);
          accepted.push(ticket);
        } catch {
          // Skip malformed relay entries.
        }
      }
      if (accepted.length > 0) {
        setCollectedTickets((previous) => [...previous, ...accepted]);
      }
      setRelayNotice(
        formatTemplate(dict.v11.relaySyncedCount, {
          count: accepted.length,
        }),
      );
    } catch (error) {
      setRelayError(describeError(error, dict, programId));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleRecordVotes = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      !canRecordVotes ||
      connected === null ||
      optimisticStatePda === "" ||
      optimisticTallyPda === null ||
      pendingTickets.length === 0
    ) {
      return;
    }
    setActionPending("record-votes");
    try {
      const messageUtf8 = formatSolanaArbitrateVoteMessage({
        programId,
        marketKind,
        marketPda,
        createdSlot,
        rulingOutcome,
        refundBothBonds,
      });
      const entries = pendingTickets.map((ticket) => {
        const signature = decodeSignatureBytes(ticket.signature);
        if (signature === null) {
          throw new Error(dict.resolvers.optimisticBond.invalidTicket);
        }
        return { pubkey: ticket.signer, signature };
      });
      const batches: typeof entries[] = [];
      for (
        let offset = 0;
        offset < entries.length;
        offset += ARBITRATE_VOTES_PER_BATCH
      ) {
        batches.push(entries.slice(offset, offset + ARBITRATE_VOTES_PER_BATCH));
      }
      let runningSeen = seenCount;
      let arbitrated = false;
      for (const batch of batches) {
        const ed25519Ix = buildEd25519VerifyInstruction(batch, messageUtf8);
        const recordIx = buildRecordArbitrateVotesInstruction({
          programId,
          payer: connected,
          marketPda,
          optimisticStatePda,
          optimisticTallyPda,
          ...(config.arbiters.kind === "Set"
            ? { witnessSetAccount: config.arbiters.witnessSet }
            : {}),
          ...(marketKind === "Pool" && config.forbidStakedArbiter
            ? {
                positionProofAccounts: batch.map((entry) =>
                  derivePositionPda(programId, marketPda, entry.pubkey),
                ),
              }
            : {}),
          ...(marketKind === "Order" && config.forbidStakedArbiter
            ? {
                orderFillProofAccounts: batch.map(
                  (entry) =>
                    deriveOrderFillPda(programId, marketPda, entry.pubkey).address,
                ),
              }
            : {}),
          args: {
            marketKind,
            rulingOutcome,
            refundBothBonds,
            ed25519IxIndex: 0,
          },
        });
        runningSeen += batch.length;
        const reachesThreshold =
          !arbitrated && runningSeen >= config.arbiterThreshold;
        const instructions: SolanaInstruction[] = [ed25519Ix, recordIx];
        if (reachesThreshold) {
          instructions.push(
            buildArbitrateOptimisticOutcomeInstruction({
              programId,
              marketPda,
              optimisticStatePda,
              optimisticTallyPda,
              args: { marketKind, rulingOutcome, refundBothBonds },
            }),
          );
          arbitrated = true;
        }
        await submitInstructions(instructions, { cluster });
        setCollectedTickets((previous) =>
          previous.filter(
            (ticket) =>
              !batch.some((entry) => entry.pubkey === ticket.signer),
          ),
        );
        if (arbitrated) break;
      }
      refreshAll();
      if (arbitrated) {
        setCollectedTickets([]);
        setSignedTicketJson(null);
        setActionSuccess(dict.solana.tx.success);
        await onUpdated?.();
      } else {
        setActionSuccess(dict.solana.witness.recordSuccess);
      }
    } catch (error) {
      refreshAll();
      setActionError(describeError(error, dict, programId));
    } finally {
      setActionPending(null);
    }
  };

  const handleArbitrate = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      !canArbitrateNow ||
      connected === null ||
      optimisticStatePda === "" ||
      optimisticTallyPda === null
    ) {
      return;
    }
    setActionPending("arbitrate");
    try {
      await submitInstructions(
        [
          buildArbitrateOptimisticOutcomeInstruction({
            programId,
            marketPda,
            optimisticStatePda,
            optimisticTallyPda,
            args: { marketKind, rulingOutcome, refundBothBonds },
          }),
        ],
        { cluster },
      );
      setActionSuccess(dict.solana.tx.success);
      refreshAll();
      await onUpdated?.();
    } catch (error) {
      setActionError(describeError(error, dict, programId));
    } finally {
      setActionPending(null);
    }
  };

  const handleFinalize = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      finalizeDisabled ||
      connected === null ||
      optimisticStatePda === "" ||
      resolvedOutcome === null
    ) {
      return;
    }
    setActionPending("finalize");
    try {
      const instruction =
        marketKind === "Core"
          ? buildResolveBetInstruction({
              programId,
              betPda: marketPda,
              proofAccount: optimisticStatePda,
              args: { outcomeOrFlag: resolvedOutcome },
            })
          : marketKind === "Pool"
            ? buildResolvePoolInstruction({
                programId,
                poolPda: marketPda,
                proofAccount: optimisticStatePda,
                args: { outcomeOrFlag: resolvedOutcome },
              })
            : buildResolveOrderInstruction({
                programId,
                orderPda: marketPda,
                proofAccount: optimisticStatePda,
                args: { outcomeOrFlag: resolvedOutcome },
              });
      await submitInstructions([instruction], { cluster });
      setActionSuccess(dict.solana.tx.success);
      refreshAll();
      await onUpdated?.();
    } catch (error) {
      setActionError(describeError(error, dict, programId));
    } finally {
      setActionPending(null);
    }
  };

  const handleClaimBond = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      claimDisabled ||
      connected === null ||
      parsedClaimRecipient === null ||
      optimisticStatePda === "" ||
      optimisticAuthPda === "" ||
      optimisticVaultPda === ""
    ) {
      return;
    }
    setActionPending("claim-bond");
    try {
      const claimIx = buildClaimOptimisticBondInstruction({
        programId,
        claimant: connected,
        marketPda,
        optimisticStatePda,
        optimisticAuthPda,
        optimisticVaultPda,
        mint,
        recipientTokenAccount: parsedClaimRecipient,
        args: { marketKind },
      });
      const instructions = isNativeMint
        ? planWsolClaimInstructions({
            claimant: connected,
            recipientTokenAccount: parsedClaimRecipient,
            unwrapToNativeSol: effectiveClaimUnwrap,
            claimInstruction: claimIx,
          }).instructions
        : [claimIx];
      await submitInstructions(instructions, { cluster });
      setActionSuccess(dict.solana.tx.success);
      refreshAll();
      await onUpdated?.();
    } catch (error) {
      setActionError(describeError(error, dict, programId));
    } finally {
      setActionPending(null);
    }
  };

  const handleCloseState = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (
      closeStateDisabled ||
      connected === null ||
      optimisticState === null ||
      optimisticStatePda === "" ||
      optimisticAuthPda === "" ||
      optimisticVaultPda === "" ||
      dustRecipientAta === null
    ) {
      return;
    }
    setActionPending("close-state");
    try {
      const proposer = optimisticState.proposer;
      const callerIsProposer = connected === proposer;
      const destination = callerIsProposer ? connected : proposer;
      const createAtaIx = buildCreateAssociatedTokenAccountIdempotentInstruction(
        {
          payer: connected,
          owner: connected,
          mint,
          ata: dustRecipientAta,
        },
      );
      const closeIx = buildCloseOptimisticStateInstruction({
        programId,
        caller: connected,
        proposer,
        marketPda,
        optimisticStatePda,
        optimisticAuthPda,
        optimisticVaultPda,
        mint,
        dustRecipientTokenAccount: dustRecipientAta,
        destinationLamports: destination,
        args: { marketKind },
      });
      await submitInstructions([createAtaIx, closeIx], { cluster });
      setActionSuccess(dict.solana.tx.success);
      refreshAll();
      await onUpdated?.();
    } catch (error) {
      setActionError(describeError(error, dict, programId));
    } finally {
      setActionPending(null);
    }
  };

  const handleCloseTally = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (closeTallyDisabled || connected === null || tally === null) return;
    let tallyPda: string;
    try {
      tallyPda = deriveOptimisticTallyPda(
        programId,
        marketPda,
        tally.rulingOutcome,
        tally.refundBothBonds,
      );
    } catch (error) {
      setActionError(describeError(error, dict, programId));
      return;
    }
    setActionPending("close-tally");
    try {
      await submitInstructions(
        [
          buildCloseOptimisticTallyInstruction({
            programId,
            payer: connected,
            marketPda,
            optimisticTallyPda: tallyPda,
            ...(optimisticState !== null && optimisticStatePda !== ""
              ? { optimisticStatePda }
              : {}),
            destinationLamports: connected,
            args: {
              marketKind,
              rulingOutcome: tally.rulingOutcome,
              refundBothBonds: tally.refundBothBonds,
            },
          }),
        ],
        { cluster },
      );
      setActionSuccess(dict.solana.rent.closeTallySuccess);
      refreshAll();
      await onUpdated?.();
    } catch (error) {
      setActionError(describeError(error, dict, programId));
    } finally {
      setActionPending(null);
    }
  };

  const proposalWindowClosed =
    clockNow !== null &&
    clockNow + config.challengeWindow + config.settlementBuffer >
      resolveDeadline;

  return (
    <Card
      title={dict.resolvers.optimisticBond.title}
      description={dict.resolvers.optimisticBond.description}
      badge={
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill>{statusLabel}</StatusPill>
          {optimisticState?.status === "Challenged" ? (
            <StatusPill>{`${totalCollected}/${threshold}`}</StatusPill>
          ) : null}
        </div>
      }
    >
      <div className="space-y-5">
        {stateLoading ? (
          <p className="flex items-center gap-2 text-xs text-[var(--muted)]">
            <Spinner />
            {dict.common.loading}
          </p>
        ) : null}
        {stateError ? <InlineAlert tone="plain">{stateError}</InlineAlert> : null}
        {witnessSetError ? (
          <InlineAlert tone="plain">{witnessSetError}</InlineAlert>
        ) : null}
        {actionError ? <InlineAlert tone="strong">{actionError}</InlineAlert> : null}
        {actionSuccess ? (
          <InlineAlert tone="plain">{actionSuccess}</InlineAlert>
        ) : null}

        {optimisticState === null &&
        stateError === null &&
        marketUnresolved &&
        !stateLoading ? (
          <div className="space-y-3 border border-[var(--border)] bg-[var(--surface)] p-3">
            <Field label={dict.resolvers.optimisticBond.proposedOutcomeLabel}>
              <select
                value={proposedOutcome}
                onChange={(event) =>
                  setProposedOutcome(Number(event.target.value))
                }
                className={INPUT_CLASS}
              >
                {Array.from({ length: numOutcomes + 1 }, (_, index) => index).map(
                  (outcome) => (
                    <option key={outcome} value={outcome}>
                      {`${outcome} · ${outcomeLabelAt(outcome)}`}
                    </option>
                  ),
                )}
              </select>
            </Field>
            {isNativeMint ? (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={proposeUseNativeSol}
                  onChange={(event) =>
                    setProposeUseNativeSol(event.target.checked)
                  }
                  className="mt-0.5 accent-[var(--accent)]"
                />
                <span>{dict.v11.useNativeSolLabel}</span>
              </label>
            ) : null}
            <dl>
              <DataRow label={dict.resolvers.optimisticBond.bondAmount}>
                {formatBond(config.bondAmount)}
              </DataRow>
            </dl>
            {!config.allowEarlyPropose &&
            clockNow !== null &&
            clockNow < expiry ? (
              <InlineAlert tone="plain">
                {dict.errors.solana.EarlyResolveNotAllowed}
              </InlineAlert>
            ) : null}
            {proposalWindowClosed ? (
              <InlineAlert tone="plain">
                {dict.errors.solana.ProposalWindowClosed}
              </InlineAlert>
            ) : null}
            <button
              type="button"
              onClick={() => void handlePropose()}
              disabled={!canProposeNow}
              className={PRIMARY_BUTTON_CLASS}
            >
              {actionPending === "propose" ? <Spinner /> : null}
              {dict.resolvers.optimisticBond.proposeAction}
            </button>
          </div>
        ) : null}

        {optimisticState !== null ? (
          <div className="space-y-3 border border-[var(--border)] bg-[var(--surface)] p-3">
            <dl>
              <DataRow
                label={
                  optimisticState.status === "Arbitrated"
                    ? dict.resolvers.optimisticBond.rulingOutcomeLabel
                    : dict.resolvers.optimisticBond.proposedOutcomeLabel
                }
              >
                {outcomeLabelAt(
                  optimisticState.status === "Arbitrated"
                    ? optimisticState.finalOutcome
                    : optimisticState.proposedOutcome,
                )}
              </DataRow>
              <DataRow label={dict.solana.coreDetail.makerLabel}>
                <span className="break-all font-mono-tabular">
                  {optimisticState.proposer}
                </span>
              </DataRow>
              <DataRow label={dict.solana.coreDetail.takerLabel}>
                <span className="break-all font-mono-tabular">
                  {optimisticState.challenger === SYS_PROGRAM_ID
                    ? dict.common.none
                    : optimisticState.challenger}
                </span>
              </DataRow>
              {optimisticState.status === "Proposed" ? (
                <DataRow label={dict.solana.coreDetail.resolveDeadlineLabel}>
                  {`${optimisticState.challengeDeadline.toString()}`}
                </DataRow>
              ) : null}
            </dl>

            {optimisticState.status === "Proposed" && marketUnresolved ? (
              <div className="space-y-3">
                {isNativeMint ? (
                  <label className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={challengeUseNativeSol}
                      onChange={(event) =>
                        setChallengeUseNativeSol(event.target.checked)
                      }
                      className="mt-0.5 accent-[var(--accent)]"
                    />
                    <span>{dict.v11.useNativeSolLabel}</span>
                  </label>
                ) : null}
                {connected !== null &&
                connected === optimisticState.proposer ? (
                  <p className="text-xs text-[var(--muted)]">
                    {dict.errors.solana.SelfChallengeForbidden}
                  </p>
                ) : null}
                {clockNow !== null &&
                clockNow > optimisticState.challengeDeadline ? (
                  <InlineAlert tone="plain">
                    {dict.errors.solana.ChallengeWindowActive}
                  </InlineAlert>
                ) : null}
                <button
                  type="button"
                  onClick={() => void handleChallenge()}
                  disabled={!canChallengeNow}
                  className={PRIMARY_BUTTON_CLASS}
                >
                  {actionPending === "challenge" ? <Spinner /> : null}
                  {dict.resolvers.optimisticBond.challengeAction}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {canFinalizeProposal && resolvedOutcome !== null ? (
          <div className="space-y-3 border border-[var(--border)] bg-[var(--surface)] p-3">
            <dl>
              <DataRow label={dict.solana.coreDetail.finalOutcomeLabel}>
                {`${resolvedOutcome} · ${outcomeLabelAt(resolvedOutcome)}`}
              </DataRow>
            </dl>
            <button
              type="button"
              onClick={() => void handleFinalize()}
              disabled={finalizeDisabled}
              className={PRIMARY_BUTTON_CLASS}
            >
              {actionPending === "finalize" ? <Spinner /> : null}
              {dict.solana.witness.resolveAction}
            </button>
          </div>
        ) : null}

        {optimisticState?.status === "Challenged" && marketUnresolved ? (
          <div className="space-y-4 border border-[var(--border)] bg-[var(--surface)] p-3">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={dict.resolvers.optimisticBond.rulingOutcomeLabel}>
                <select
                  value={rulingOutcome}
                  onChange={(event) =>
                    setRulingOutcome(Number(event.target.value))
                  }
                  className={INPUT_CLASS}
                >
                  {Array.from(
                    { length: numOutcomes + 1 },
                    (_, index) => index,
                  ).map((outcome) => (
                    <option key={outcome} value={outcome}>
                      {`${outcome} · ${outcomeLabelAt(outcome)}`}
                    </option>
                  ))}
                </select>
              </Field>
              <div className="space-y-3 pt-2">
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={refundBothBonds}
                    onChange={(event) =>
                      setRefundBothBonds(event.target.checked)
                    }
                    className="mt-0.5 accent-[var(--accent)]"
                  />
                  <span>{dict.resolvers.optimisticBond.refundBothBondsLabel}</span>
                </label>
              </div>
            </div>

            {!withinResolveDeadline && clockNow !== null ? (
              <InlineAlert tone="plain">
                {dict.errors.solana.ResolveDeadlinePassed}
              </InlineAlert>
            ) : null}

            <div className="space-y-2">
              <dl>
                <DataRow label={dict.solana.witness.seenVotesLabel}>
                  {`${seenCount} / ${arbiterList.length}`}
                </DataRow>
              </dl>
              <p className="text-sm">
                {formatTemplate(dict.solana.witness.collectedLabel, {
                  collected: totalCollected,
                  threshold,
                })}
              </p>
              {tallyLoading ? (
                <p className="flex items-center gap-2 text-xs text-[var(--muted)]">
                  <Spinner />
                  {dict.common.loading}
                </p>
              ) : null}
              {tallyError ? (
                <InlineAlert tone="plain">{tallyError}</InlineAlert>
              ) : null}
              <ul className="space-y-1">
                {arbiterList.map((arbiter, index) => {
                  const recorded = bitSet32(seenMask, index);
                  return (
                    <li
                      key={arbiter}
                      className="flex flex-wrap items-center justify-between gap-2 border border-[var(--border)] px-2 py-1"
                    >
                      <span className="break-all font-mono-tabular text-xs">
                        {arbiter}
                      </span>
                      {recorded ? (
                        <StatusPill>{dict.solana.witness.seenVotesLabel}</StatusPill>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleSignTicket()}
                disabled={!canSignTicket}
                className={PRIMARY_BUTTON_CLASS}
              >
                {signing ? <Spinner /> : null}
                {signing
                  ? dict.solana.witness.signing
                  : dict.solana.witness.signTicketAction}
              </button>
            </div>
            {connected !== null && !connectedIsArbiter && arbiterDataReady ? (
              <p className="text-xs">{dict.errors.solana.NotAWitness}</p>
            ) : null}
            {connectedAlreadyRecorded ? (
              <p className="text-xs">{dict.errors.solana.DuplicateSigner}</p>
            ) : null}

            {signedTicketJson ? (
              <div className="space-y-2 border border-[var(--border)] bg-[var(--bg)] p-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                    {dict.resolvers.optimisticBond.ticketLabel}
                  </p>
                  <CopyButton
                    value={signedTicketJson}
                    label={dict.resolvers.optimisticBond.copyTicketAction}
                    className={SMALL_BUTTON_CLASS}
                  />
                </div>
                <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono-tabular text-[11px]">
                  {signedTicketJson}
                </pre>
              </div>
            ) : null}

            <Field label={dict.resolvers.optimisticBond.ticketImportLabel}>
              <textarea
                value={pastedTickets}
                onChange={(event) => setPastedTickets(event.target.value)}
                placeholder={dict.resolvers.optimisticBond.ticketImportPlaceholder}
                spellCheck={false}
                rows={3}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleImportTickets}
                disabled={pastedTickets.trim() === ""}
                className={SECONDARY_BUTTON_CLASS}
              >
                {dict.resolvers.optimisticBond.ticketImportAction}
              </button>
            </div>
            {ticketImportError ? (
              <InlineAlert tone="plain">{ticketImportError}</InlineAlert>
            ) : null}

            {collectedTickets.length > 0 ? (
              <ul className="space-y-1">
                {collectedTickets.map((ticket) => (
                  <li
                    key={`${ticket.signer}:${ticket.rulingOutcome}`}
                    className="flex flex-wrap items-center justify-between gap-2 border border-[var(--border)] px-2 py-1"
                  >
                    <span className="break-all font-mono-tabular text-xs">
                      {ticket.signer}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleRemoveTicket(ticket.signer)}
                      aria-label={dict.solana.witness.removeWitness}
                      title={dict.solana.witness.removeWitness}
                      className={`${SMALL_BUTTON_CLASS} px-2 py-1`}
                    >
                      <Trash2 aria-hidden className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}

            <div className="space-y-2 border border-[var(--border)] p-2">
              <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                {dict.resolvers.optimisticBond.ticketRelayLabel}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handlePublishTicket()}
                  disabled={
                    relayBusy ||
                    companionUrl === null ||
                    (signedTicketJson === null && collectedTickets.length === 0)
                  }
                  aria-label={dict.v11.publishToRelayAction}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {relayBusy ? <Spinner /> : null}
                  {dict.resolvers.optimisticBond.ticketRelayPublishAction}
                </button>
                <button
                  type="button"
                  onClick={() => void handleFetchTickets()}
                  disabled={relayBusy || companionUrl === null || !arbitrationActive}
                  aria-label={dict.v11.fetchFromRelayAction}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {dict.resolvers.optimisticBond.ticketRelayFetchAction}
                </button>
              </div>
              {relayNotice ? (
                <InlineAlert tone="plain">{relayNotice}</InlineAlert>
              ) : null}
              {relayError ? (
                <InlineAlert tone="plain">{relayError}</InlineAlert>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleRecordVotes()}
                disabled={!canRecordVotes}
                className={PRIMARY_BUTTON_CLASS}
              >
                {actionPending === "record-votes" ? <Spinner /> : null}
                {dict.solana.witness.recordAction}
              </button>
              <button
                type="button"
                onClick={() => void handleArbitrate()}
                disabled={!canArbitrateNow}
                className={SECONDARY_BUTTON_CLASS}
              >
                {actionPending === "arbitrate" ? <Spinner /> : null}
                {dict.resolvers.optimisticBond.arbitrateAction}
              </button>
            </div>
          </div>
        ) : null}

        {optimisticState !== null || marketTerminal ? (
          <div className="space-y-3 border border-[var(--border)] bg-[var(--surface)] p-3">
            <p className="text-sm font-semibold">
              {dict.resolvers.optimisticBond.claimBondAction}
            </p>
            <dl>
              <DataRow label={dict.resolvers.optimisticBond.bondAmount}>
                {formatBond(claimantEntitlement)}
              </DataRow>
            </dl>
            {claimantClaimed ? (
              <InlineAlert tone="plain">
                {dict.errors.solana.AlreadyClaimed}
              </InlineAlert>
            ) : null}
            {claimantRole !== null &&
            !claimantClaimed &&
            entitlements !== null &&
            claimantEntitlement <= 0n ? (
              <InlineAlert tone="plain">
                {dict.errors.solana.NothingToClaim}
              </InlineAlert>
            ) : null}
            <Field
              label={dict.solana.coreDetail.recipientLabel}
              hint={`${dict.solana.wallet.derivedAta}: ${
                claimRecipient.derivedAta ?? dict.common.none
              }`}
              error={claimRecipientError ?? undefined}
            >
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={claimRecipient.recipientTokenAccount}
                  onChange={(event) =>
                    setClaimRecipient(event.target.value)
                  }
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
                />
                <button
                  type="button"
                  onClick={resetClaimRecipient}
                  className={SECONDARY_BUTTON_CLASS}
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
                  disabled={!claimRecipientIsOwnWsolAta || claimDisabled}
                  onChange={(event) =>
                    setClaimUnwrapWsol(event.target.checked)
                  }
                  className="mt-0.5 accent-[var(--accent)]"
                />
                <span>{dict.v11.unwrapWsolLabel}</span>
              </label>
            ) : null}
            <button
              type="button"
              onClick={() => void handleClaimBond()}
              disabled={claimDisabled}
              className={PRIMARY_BUTTON_CLASS}
            >
              {actionPending === "claim-bond" ? <Spinner /> : null}
              {dict.resolvers.optimisticBond.claimBondAction}
            </button>
          </div>
        ) : null}

        {showCloseState ? (
          <div className="space-y-3 border border-[var(--border)] bg-[var(--surface)] p-3">
            <p className="text-sm font-semibold">
              {dict.resolvers.optimisticBond.closeStateAction}
            </p>
            {optimisticState !== null && !allOwedBondsClaimed ? (
              <InlineAlert tone="plain">
                {dict.errors.solana.OptimisticBondsUnclaimed}
              </InlineAlert>
            ) : null}
            {optimisticState !== null &&
            connected !== null &&
            connected !== optimisticState.proposer ? (
              <p className="text-xs text-[var(--muted)]">
                {dict.rentReclaim.description}
              </p>
            ) : null}
            <button
              type="button"
              onClick={() => void handleCloseState()}
              disabled={closeStateDisabled}
              className={SECONDARY_BUTTON_CLASS}
            >
              {actionPending === "close-state" ? <Spinner /> : null}
              {dict.resolvers.optimisticBond.closeStateAction}
            </button>
          </div>
        ) : null}

        {showCloseTallyCard ? (
          <div className="space-y-3 border border-[var(--border)] bg-[var(--surface)] p-3">
            <p className="text-sm font-semibold">
              {dict.solana.rent.closeTallyAction}
            </p>
            <p className="text-xs text-[var(--muted)]">
              {dict.solana.witness.closeTallyDescription}
            </p>
            <button
              type="button"
              onClick={() => void handleCloseTally()}
              disabled={closeTallyDisabled}
              className={SECONDARY_BUTTON_CLASS}
            >
              {actionPending === "close-tally" ? <Spinner /> : null}
              {dict.solana.rent.closeTallyAction}
            </button>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

function arrayIncludesArbiter(
  arbiters: readonly string[],
  signer: string,
): boolean {
  return arbiters.includes(signer);
}
