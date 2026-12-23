"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Trash2 } from "lucide-react";

import { getSolanaRpcUrl, type SolanaCluster } from "../../config/solana";
import { formatTemplate, type TranslationDictionary } from "../../i18n";
import {
  buildSolanaTicketMarketKey,
  fetchTicketsFromRelay,
  publishTicketToRelay,
} from "../../lib/ticket-relay";
import {
  decodeBase58,
  encodeBase58,
  parseSolanaPubkey,
} from "../../solana/base58";
import { hexToBytes } from "../../solana/bytes";
import {
  buildCloseVoteTallyInstruction,
  buildRecordWitnessVotesInstruction,
  buildResolveBetInstruction,
  buildResolveOrderInstruction,
  buildResolvePoolInstruction,
  formatSolanaWitnessVoteMessage,
  parseSolanaWitnessVoteTicket,
  serializeSolanaWitnessVoteTicket,
  verifySolanaWitnessVoteTicket,
  type MarketKind,
  type ResolverSpec,
  type SolanaWitnessVoteTicket,
  type VoteTallyAccountData,
} from "../../solana/codecs";
import {
  decodeSolanaOpenBetError,
  extractSolanaOpenBetErrorCode,
} from "../../solana/errors";
import { deriveOrderFillPda, derivePositionPda, deriveTallyPda } from "../../solana/pda";
import { SolanaRpcClient } from "../../solana/rpc";
import {
  buildEd25519VerifyInstruction,
  chunkWitnessVotes,
  MAX_WITNESSES_PER_BATCH_TX,
  type SolanaInstruction,
} from "../../solana/tx";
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

/* Leaf primitives shared with the other Solana studios and details. They must
 * stay free of `useState`: SSR tests feed component state positionally. */

export const SOLANA_PANEL_CLASS =
  "space-y-4 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 sm:p-5";

/** Full-width checkbox row whose accessible name is exactly `label`. */
export function SolanaToggleRow({
  label,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label
      className={`flex items-center gap-3 rounded-xl border px-3.5 py-3 text-sm font-medium transition-colors ${
        checked
          ? "border-[var(--yes-border)] bg-[var(--yes-soft)]"
          : "border-[var(--border)] bg-[var(--surface-elevated)]"
      } ${disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:border-[var(--border-strong)]"}`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="h-4 w-4 shrink-0 accent-[var(--yes)]"
      />
      <span>{label}</span>
    </label>
  );
}

/** Votes collected against the M-of-N threshold. */
export function SolanaVoteMeter({
  collected,
  threshold,
}: {
  collected: number;
  threshold: number;
}) {
  const { dict } = useI18n();
  const reached = threshold > 0 && collected >= threshold;
  const percent = threshold > 0 ? Math.min(100, (collected / threshold) * 100) : 0;
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">
        {formatTemplate(dict.solana.witness.collectedLabel, { collected, threshold })}
      </p>
      <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--border)]" aria-hidden>
        <div
          className={`h-full rounded-full transition-[width] ${
            reached ? "bg-[var(--yes)]" : "bg-[var(--warn)]"
          }`}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

export interface SolanaWitnessStudioProps {
  programId: string;
  marketKind: "Core" | "Pool" | "Order";
  marketPda: string;
  createdSlot: bigint;
  numOutcomes: number;
  expiry: bigint;
  resolveDeadline: bigint;
  resolver: Extract<
    ResolverSpec,
    { kind: "SocialMultisigInline" | "SocialMultisigSet" }
  >;
  coreParticipants?: { maker: string; taker: string };
  orderParticipants?: { maker: string };
  outcomeLabels: readonly string[];
  writeAllowed: boolean;
  onResolved?: () => void;
  cluster?: SolanaCluster;
  marketStatus?: "Open" | "Locked" | "Resolved" | "Cancelled";
  /** True when the parent market PDA is already a 9-byte OBCLOSED tombstone. */
  parentTombstoned?: boolean;
}

function popcount(mask: number): number {
  let count = 0;
  for (let bit = 0; bit < 32; bit += 1) {
    if (((mask >>> bit) & 1) === 1) count += 1;
  }
  return count;
}

function bitSet(mask: number, index: number): boolean {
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

function ticketJsonLine(raw: unknown): string {
  if (
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    typeof (raw as Record<string, unknown>).marketPda === "string" &&
    typeof (raw as Record<string, unknown>).market !== "string"
  ) {
    const record = raw as Record<string, unknown>;
    return JSON.stringify({ ...record, market: record.marketPda });
  }
  return JSON.stringify(raw);
}

function parsePastedWitnessTickets(text: string): SolanaWitnessVoteTicket[] {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("empty");
  let lines: string[];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      lines = parsed.map((item) => ticketJsonLine(item));
    } else {
      lines = [ticketJsonLine(parsed)];
    }
  } catch {
    lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return ticketJsonLine(JSON.parse(line) as unknown);
        } catch {
          return line;
        }
      });
  }
  if (lines.length === 0) throw new Error("empty");
  return lines.map((line) => parseSolanaWitnessVoteTicket(line));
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

export function SolanaWitnessStudio({
  programId,
  marketKind,
  marketPda,
  createdSlot,
  numOutcomes,
  expiry,
  resolveDeadline,
  resolver,
  coreParticipants,
  orderParticipants,
  outcomeLabels,
  writeAllowed,
  onResolved,
  cluster,
  marketStatus,
  parentTombstoned,
}: SolanaWitnessStudioProps) {
  const { dict } = useI18n();
  const { companionUrl } = useRuntimeEndpoints();
  const solana = useSolana();
  const { rpc, submitInstructions, solanaWallet, activeCluster } = solana;
  const targetCluster = cluster ?? activeCluster;
  const clusterRpc =
    typeof solana.getRpcForCluster === "function"
      ? solana.getRpcForCluster(targetCluster)
      : targetCluster === activeCluster
        ? rpc
        : new SolanaRpcClient({ url: getSolanaRpcUrl(targetCluster) });
  const { clockNow: solanaClockNow } = useSolanaClockSafe(cluster);
  const isTerminalMarket =
    marketStatus === "Resolved" ||
    marketStatus === "Cancelled" ||
    parentTombstoned === true;

  const connectedRaw = solanaWallet?.publicKey ?? null;
  const connected = useMemo(
    () =>
      typeof connectedRaw === "string"
        ? parseSolanaPubkey(connectedRaw)
        : null,
    [connectedRaw],
  );
  const expectedKind: "core" | "pool" | "order" =
    marketKind === "Core" ? "core" : marketKind === "Pool" ? "pool" : "order";
  const marketKindCode: MarketKind = marketKind;
  const orderMaker = orderParticipants?.maker ?? null;
  const threshold = resolver.config.threshold;
  const forbidStakedWitness = resolver.config.forbidStakedWitness;
  const witnessSetPda =
    resolver.kind === "SocialMultisigSet" ? resolver.config.witnessSet : null;

  const [selectedOutcome, setSelectedOutcome] = useState(1);
  const [witnesses, setWitnesses] = useState<string[]>(() =>
    resolver.kind === "SocialMultisigInline"
      ? [...resolver.config.witnesses]
      : [],
  );
  const [witnessesLoading, setWitnessesLoading] = useState(
    resolver.kind === "SocialMultisigSet",
  );
  const [witnessesError, setWitnessesError] = useState<string | null>(null);
  const [witnessSetFrozen, setWitnessSetFrozen] = useState<boolean | null>(
    resolver.kind === "SocialMultisigInline" ? true : null,
  );
  const [tally, setTally] = useState<VoteTallyAccountData | null>(null);
  const [tallyLoading, setTallyLoading] = useState(false);
  const [tallyError, setTallyError] = useState<string | null>(null);
  const [tallyRefreshKey, setTallyRefreshKey] = useState(0);
  const [collectedTickets, setCollectedTickets] = useState<
    SolanaWitnessVoteTicket[]
  >([]);
  const [pastedVotes, setPastedVotes] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [signing, setSigning] = useState(false);
  const [signError, setSignError] = useState<string | null>(null);
  const [signedTicketJson, setSignedTicketJson] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [txError, setTxError] = useState<string | null>(null);
  const [txSuccess, setTxSuccess] = useState<string | null>(null);
  const [resolvedLocally, setResolvedLocally] = useState(false);
  const [closeDestination, setCloseDestination] = useState("");
  const [closing, setClosing] = useState(false);
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayNotice, setRelayNotice] = useState<string | null>(null);
  const [relayError, setRelayError] = useState<string | null>(null);
  const [orderFillStaked, setOrderFillStaked] = useState(false);

  const refreshTally = useCallback(() => {
    setTallyRefreshKey((value) => value + 1);
  }, []);

  const resolverKey = useMemo(() => JSON.stringify(resolver), [resolver]);

  // Load the witness list (inline is embedded; set comes from WitnessSetAccount).
  useEffect(() => {
    let cancelled = false;
    setWitnessesError(null);
    if (resolver.kind === "SocialMultisigInline") {
      setWitnesses([...resolver.config.witnesses]);
      setWitnessesLoading(false);
      setWitnessSetFrozen(true);
      return () => {
        cancelled = true;
      };
    }
    setWitnessesLoading(true);
    setWitnessSetFrozen(null);
    void (async () => {
      try {
        const set = await clusterRpc.getWitnessSetAccount(
          resolver.config.witnessSet,
          programId,
        );
        if (cancelled) return;
        if (set === null) {
          setWitnesses([]);
          setWitnessSetFrozen(false);
          setWitnessesError(dict.common.notFound);
          return;
        }
        setWitnesses([...set.witnesses]);
        setWitnessSetFrozen(set.frozen);
        if (!set.frozen) {
          setWitnessesError(dict.solana.witness.unfrozenLabel);
        }
      } catch (error) {
        if (cancelled) return;
        setWitnesses([]);
        setWitnessSetFrozen(null);
        setWitnessesError(decodeSolanaOpenBetError(error, dict, programId));
      } finally {
        if (!cancelled) setWitnessesLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // resolverKey covers all resolver config fields; clusterRpc follows targetCluster.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolverKey, targetCluster, programId]);

  // Load the selected outcome's VoteTallyAccount.
  useEffect(() => {
    let cancelled = false;
    setTally(null);
    setTallyError(null);
    setTallyLoading(true);
    void (async () => {
      try {
        const result = await clusterRpc.getVoteTallyAccount(
          programId,
          marketPda,
          selectedOutcome,
        );
        if (cancelled) return;
        setTally(result);
      } catch (error) {
        if (cancelled) return;
        setTally(null);
        setTallyError(decodeSolanaOpenBetError(error, dict, programId));
      } finally {
        if (!cancelled) setTallyLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [programId, marketPda, selectedOutcome, targetCluster, tallyRefreshKey]);

  // Switching outcomes invalidates signatures collected for the old message.
  useEffect(() => {
    setCollectedTickets([]);
    setSignedTicketJson(null);
    setImportError(null);
    setSignError(null);
    setTxError(null);
    setTxSuccess(null);
    setRelayNotice(null);
    setRelayError(null);
  }, [selectedOutcome, programId, marketPda, createdSlot]);

  useEffect(() => {
    setCloseDestination(connectedRaw ?? "");
  }, [connectedRaw]);

  // Forbid-staked-witness proof discovery for Order fill accounts.
  useEffect(() => {
    let cancelled = false;
    if (marketKind !== "Order" || !forbidStakedWitness || connected === null) {
      setOrderFillStaked(false);
      return () => {
        cancelled = true;
      };
    }
    if (orderMaker !== null && connected === orderMaker) {
      setOrderFillStaked(true);
      return () => {
        cancelled = true;
      };
    }
    if (typeof clusterRpc.fetchOrderFillAccount !== "function") {
      setOrderFillStaked(false);
      return () => {
        cancelled = true;
      };
    }
    void (async () => {
      try {
        const fillPda = deriveOrderFillPda(programId, marketPda, connected).address;
        const fill = await clusterRpc.fetchOrderFillAccount(fillPda, programId);
        if (!cancelled) {
          setOrderFillStaked(
            fill !== null &&
              (fill.takerStake > 0n || fill.matchedMakerStake > 0n),
          );
        }
      } catch {
        if (!cancelled) setOrderFillStaked(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    marketKind,
    forbidStakedWitness,
    connected,
    orderMaker,
    programId,
    marketPda,
    clusterRpc,
  ]);

  const seenMask = tally?.seenMask ?? 0;
  const seenCount = popcount(seenMask);
  const connectedIndex =
    connected !== null ? witnesses.findIndex((witness) => witness === connected) : -1;
  const connectedRecorded =
    connectedIndex >= 0 ? bitSet(seenMask, connectedIndex) : false;
  const witnessDataReady =
    !witnessesLoading &&
    witnessesError === null &&
    witnesses.length > 0 &&
    witnessSetFrozen !== false;
  const tallyReady = !tallyLoading && tallyError === null;
  const effectiveSeenMask = tallyReady ? seenMask : 0;
  const effectiveSeenCount = tallyReady ? seenCount : 0;
  const pendingTickets = useMemo(
    () =>
      collectedTickets.filter((ticket) => {
        const index = witnesses.indexOf(ticket.signer);
        return (
          index >= 0 &&
          ticket.outcome === selectedOutcome &&
          !bitSet(effectiveSeenMask, index)
        );
      }),
    [collectedTickets, witnesses, selectedOutcome, effectiveSeenMask],
  );
  const totalCollected = Math.min(
    threshold,
    effectiveSeenCount + pendingTickets.length,
  );
  const missingVotes = Math.max(
    0,
    threshold - (effectiveSeenCount + pendingTickets.length),
  );
  const onChainThresholdReached = effectiveSeenCount >= threshold;

  const earlyBlocked =
    !resolver.config.allowEarlyResolve &&
    solanaClockNow !== null &&
    solanaClockNow < expiry;
  const deadlinePassed =
    solanaClockNow !== null && solanaClockNow > resolveDeadline;
  const timeAllowsWrite =
    solanaClockNow !== null && !earlyBlocked && !deadlinePassed;

  const coreParticipantConflict =
    forbidStakedWitness &&
    marketKind === "Core" &&
    connected !== null &&
    coreParticipants !== undefined &&
    (connected === coreParticipants.maker || connected === coreParticipants.taker);
  const orderParticipantConflict =
    forbidStakedWitness &&
    marketKind === "Order" &&
    connected !== null &&
    ((orderMaker !== null && connected === orderMaker) ||
      orderFillStaked);
  const stakedParticipantConflict =
    coreParticipantConflict || orderParticipantConflict;

  const directEligible =
    connected !== null &&
    connectedIndex >= 0 &&
    !connectedRecorded &&
    !stakedParticipantConflict &&
    witnessDataReady &&
    tallyReady;
  const directDisabled =
    !writeAllowed ||
    !timeAllowsWrite ||
    submitting ||
    signing ||
    resolvedLocally ||
    !directEligible;

  const canSubmitBatch =
    writeAllowed &&
    timeAllowsWrite &&
    !submitting &&
    !signing &&
    witnessDataReady &&
    tallyReady &&
    connected !== null &&
    !resolvedLocally &&
    pendingTickets.length > 0;

  const canResolveExisting =
    writeAllowed &&
    timeAllowsWrite &&
    !submitting &&
    witnessDataReady &&
    tallyReady &&
    connected !== null &&
    onChainThresholdReached &&
    !resolvedLocally;

  const tallyPda = useMemo(() => {
    try {
      return deriveTallyPda(programId, marketPda, selectedOutcome);
    } catch {
      return "";
    }
  }, [programId, marketPda, selectedOutcome]);

  const outcomeLabel = (outcome: number): string => {
    if (outcome === 0) return dict.solana.coreDetail.outcomes.Void;
    return (
      outcomeLabels[outcome - 1] ??
      formatTemplate(dict.solana.poolDetail.outcomeLabel, { index: outcome })
    );
  };

  const buildWitnessMessage = (): string =>
    formatSolanaWitnessVoteMessage({
      programId,
      kind: expectedKind,
      marketPda,
      createdSlot,
      outcome: selectedOutcome,
    });

  const buildResolveInstruction = (outcome: number): SolanaInstruction =>
    marketKind === "Core"
      ? buildResolveBetInstruction({
          programId,
          betPda: marketPda,
          proofAccount: tallyPda,
          args: { outcomeOrFlag: outcome },
        })
      : marketKind === "Pool"
        ? buildResolvePoolInstruction({
            programId,
            poolPda: marketPda,
            proofAccount: tallyPda,
            args: { outcomeOrFlag: outcome },
          })
        : buildResolveOrderInstruction({
            programId,
            orderPda: marketPda,
            proofAccount: tallyPda,
            args: { outcomeOrFlag: outcome },
          });

  const acceptTicket = async (ticket: SolanaWitnessVoteTicket): Promise<void> => {
    if (ticket.kind !== expectedKind) throw new Error(dict.solana.witness.invalidTicket);
    if (ticket.programId !== programId) throw new Error(dict.solana.witness.invalidTicket);
    if (ticket.market !== marketPda) throw new Error(dict.solana.witness.invalidTicket);
    let ticketCreatedSlot: bigint;
    try {
      ticketCreatedSlot = BigInt(ticket.createdSlot);
    } catch {
      throw new Error(dict.solana.witness.invalidTicket);
    }
    if (ticketCreatedSlot !== createdSlot) {
      throw new Error(dict.solana.witness.invalidTicket);
    }
    if (ticket.outcome !== selectedOutcome) {
      throw new Error(dict.solana.witness.invalidTicket);
    }
    if (!verifySolanaWitnessVoteTicket(ticket)) {
      throw new Error(dict.solana.witness.invalidTicket);
    }
    const signer = parseSolanaPubkey(ticket.signer);
    if (signer === null) throw new Error(dict.solana.witness.invalidTicket);
    const index = witnesses.findIndex((witness) => witness === signer);
    if (index < 0) throw new Error(dict.solana.witness.invalidTicket);
    if (!tallyReady) throw new Error(dict.common.loading);
    if (bitSet(effectiveSeenMask, index)) {
      throw new Error(dict.solana.witness.invalidTicket);
    }
    if (forbidStakedWitness) {
      if (marketKind === "Core") {
        if (
          coreParticipants !== undefined &&
          (signer === coreParticipants.maker || signer === coreParticipants.taker)
        ) {
          throw new Error(dict.errors.solana.StakedWitnessForbidden);
        }
      } else if (marketKind === "Pool") {
        let totalStake: bigint;
        try {
          totalStake = await clusterRpc.getPoolPositionTotalStake(
            programId,
            marketPda,
            signer,
          );
        } catch {
          throw new Error(dict.errors.solana.StakedWitnessForbidden);
        }
        if (totalStake !== 0n) {
          throw new Error(dict.errors.solana.StakedWitnessForbidden);
        }
      } else {
        if (orderMaker !== null && signer === orderMaker) {
          throw new Error(dict.errors.solana.StakedWitnessForbidden);
        }
        let staked = true;
        try {
          const fillPda = deriveOrderFillPda(programId, marketPda, signer).address;
          const fill = await clusterRpc.fetchOrderFillAccount(fillPda, programId);
          staked =
            fill !== null &&
            (fill.takerStake > 0n || fill.matchedMakerStake > 0n);
        } catch {
          staked = true;
        }
        if (staked) {
          throw new Error(dict.errors.solana.StakedWitnessForbidden);
        }
      }
    }
    setCollectedTickets((previous) => {
      if (
        previous.some(
          (item) =>
            item.signer === signer &&
            item.outcome === selectedOutcome &&
            item.kind === expectedKind,
        )
      ) {
        return previous;
      }
      return [...previous, { ...ticket, signer }];
    });
  };

  const handleSignTicket = async () => {
    if (!writeAllowed) return;
    setSignError(null);
    setTxError(null);
    setTxSuccess(null);
    if (connected === null) {
      setSignError(dict.solana.tx.notConnected);
      return;
    }
    if (!witnessDataReady) {
      setSignError(
        witnessesError ?? (witnessesLoading ? dict.common.loading : dict.common.invalidInput),
      );
      return;
    }
    if (connectedIndex < 0) {
      setSignError(dict.errors.solana.NotAWitness);
      return;
    }
    if (connectedRecorded) {
      setSignError(dict.errors.solana.DuplicateSigner);
      return;
    }
    setSigning(true);
    try {
      const message = buildWitnessMessage();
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
      const ticket: SolanaWitnessVoteTicket = {
        ticketKind: "witness-vote",
        kind: expectedKind,
        programId,
        market: marketPda,
        createdSlot: createdSlot.toString(),
        outcome: selectedOutcome,
        signer,
        signature: signatureBase58,
      };
      if (!verifySolanaWitnessVoteTicket(ticket)) {
        throw new Error(dict.errors.solana.InvalidSignature);
      }
      setSignedTicketJson(serializeSolanaWitnessVoteTicket(ticket));
      try {
        await acceptTicket(ticket);
      } catch (error) {
        // Keep the signed ticket copyable even if the connected witness is
        // currently excluded from the batch (e.g. staked witness).
        setSignError(describeError(error, dict, programId));
      }
    } catch (error) {
      setSignError(describeError(error, dict, programId));
    } finally {
      setSigning(false);
    }
  };

  const handleImportVotes = async () => {
    setImportError(null);
    setTxError(null);
    setTxSuccess(null);
    try {
      const tickets = parsePastedWitnessTickets(pastedVotes);
      for (const ticket of tickets) {
        await acceptTicket(ticket);
      }
      setPastedVotes("");
    } catch {
      setImportError(dict.solana.witness.invalidTicket);
    }
  };

  const handleRemoveTicket = (signer: string) => {
    setCollectedTickets((previous) =>
      previous.filter((ticket) => ticket.signer !== signer),
    );
  };

  const handleDirectVote = async () => {
    setTxError(null);
    setTxSuccess(null);
    if (directDisabled || connected === null || !tallyPda) return;
    setSubmitting(true);
    try {
      if (forbidStakedWitness && marketKind === "Pool") {
        let totalStake: bigint;
        try {
          totalStake = await clusterRpc.getPoolPositionTotalStake(
            programId,
            marketPda,
            connected,
          );
        } catch {
          throw new Error(dict.errors.solana.StakedWitnessForbidden);
        }
        if (totalStake !== 0n) {
          throw new Error(dict.errors.solana.StakedWitnessForbidden);
        }
      }
      if (forbidStakedWitness && marketKind === "Order") {
        if (orderMaker !== null && connected === orderMaker) {
          throw new Error(dict.errors.solana.StakedWitnessForbidden);
        }
        let staked = true;
        try {
          const fillPda = deriveOrderFillPda(
            programId,
            marketPda,
            connected,
          ).address;
          const fill = await clusterRpc.fetchOrderFillAccount(fillPda, programId);
          staked =
            fill !== null &&
            (fill.takerStake > 0n || fill.matchedMakerStake > 0n);
        } catch {
          staked = true;
        }
        if (staked) {
          throw new Error(dict.errors.solana.StakedWitnessForbidden);
        }
      }
      const positionProofAccounts =
        marketKind === "Pool" && forbidStakedWitness
          ? [derivePositionPda(programId, marketPda, connected)]
          : undefined;
      const orderFillProofAccounts =
        marketKind === "Order" && forbidStakedWitness
          ? [deriveOrderFillPda(programId, marketPda, connected).address]
          : undefined;
      const recordIx = buildRecordWitnessVotesInstruction({
        programId,
        payer: connected,
        marketPda,
        tallyPda,
        witnessSetAccount: witnessSetPda ?? undefined,
        directWitnessSigners: [connected],
        positionProofAccounts,
        orderFillProofAccounts,
        args: {
          marketKind: marketKindCode,
          outcome: selectedOutcome,
          ed25519IxIndex: null,
        },
      });
      const reachesThreshold =
        witnessDataReady &&
        !connectedRecorded &&
        popcount(effectiveSeenMask) + 1 >= threshold;
      const instructions: SolanaInstruction[] = [recordIx];
      if (reachesThreshold) {
        instructions.push(buildResolveInstruction(selectedOutcome));
      }
      await submitInstructions(instructions, cluster ? { cluster } : undefined);
      refreshTally();
      if (reachesThreshold) {
        setResolvedLocally(true);
        setTxSuccess(dict.solana.witness.resolveSuccess);
        await onResolved?.();
      } else {
        setTxSuccess(dict.solana.witness.directSuccess);
      }
    } catch (error) {
      setTxError(describeError(error, dict, programId));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecordVotes = async () => {
    setTxError(null);
    setTxSuccess(null);
    if (!canSubmitBatch || connected === null || !tallyPda) return;
    if (pendingTickets.length === 0) return;
    setSubmitting(true);
    try {
      const messageUtf8 = buildWitnessMessage();
      const entries = pendingTickets.map((ticket) => {
        const signature = decodeSignatureBytes(ticket.signature);
        if (signature === null) {
          throw new Error(dict.solana.witness.invalidTicket);
        }
        return { pubkey: ticket.signer, signature };
      });
      const batches = chunkWitnessVotes(entries, {
        maxPerBatch: MAX_WITNESSES_PER_BATCH_TX,
        messageUtf8,
      });
      let runningCount = effectiveSeenCount;
      let resolved = false;
      for (const batch of batches) {
        const ed25519Ix = buildEd25519VerifyInstruction(batch, messageUtf8);
        const positionProofAccounts =
          marketKind === "Pool" && forbidStakedWitness
            ? batch.map((entry) =>
                derivePositionPda(programId, marketPda, entry.pubkey),
              )
            : undefined;
        const orderFillProofAccounts =
          marketKind === "Order" && forbidStakedWitness
            ? batch.map(
                (entry) =>
                  deriveOrderFillPda(programId, marketPda, entry.pubkey).address,
              )
            : undefined;
        const recordIx = buildRecordWitnessVotesInstruction({
          programId,
          payer: connected,
          marketPda,
          tallyPda,
          witnessSetAccount: witnessSetPda ?? undefined,
          positionProofAccounts,
          orderFillProofAccounts,
          args: {
            marketKind: marketKindCode,
            outcome: selectedOutcome,
            ed25519IxIndex: 0,
          },
        });
        runningCount += batch.length;
        const reachesThreshold = !resolved && runningCount >= threshold;
        const instructions: SolanaInstruction[] = [ed25519Ix, recordIx];
        if (reachesThreshold) {
          instructions.push(buildResolveInstruction(selectedOutcome));
          resolved = true;
        }
        await submitInstructions(instructions, cluster ? { cluster } : undefined);
        // Committed votes are now on-chain; drop them from the pending batch.
        setCollectedTickets((previous) =>
          previous.filter(
            (ticket) =>
              !batch.some((entry) => entry.pubkey === ticket.signer),
          ),
        );
        if (resolved) break;
      }
      refreshTally();
      if (resolved) {
        setCollectedTickets([]);
        setSignedTicketJson(null);
        setResolvedLocally(true);
        setTxSuccess(dict.solana.witness.resolveSuccess);
        await onResolved?.();
      } else {
        setTxSuccess(dict.solana.witness.recordSuccess);
      }
    } catch (error) {
      refreshTally();
      setTxError(describeError(error, dict, programId));
    } finally {
      setSubmitting(false);
    }
  };

  const handleResolveExisting = async () => {
    setTxError(null);
    setTxSuccess(null);
    if (!canResolveExisting || connected === null || !tallyPda) return;
    setSubmitting(true);
    try {
      await submitInstructions(
        [buildResolveInstruction(selectedOutcome)],
        cluster ? { cluster } : undefined,
      );
      refreshTally();
      setResolvedLocally(true);
      setTxSuccess(dict.solana.witness.resolveSuccess);
      await onResolved?.();
    } catch (error) {
      setTxError(describeError(error, dict, programId));
    } finally {
      setSubmitting(false);
    }
  };

  const destinationValue =
    closeDestination.trim().length > 0
      ? closeDestination
      : connectedRaw ?? "";
  const showCloseTally =
    isTerminalMarket || (resolvedLocally && marketStatus === undefined);

  const relayMarketKey = (() => {
    try {
      return buildSolanaTicketMarketKey(targetCluster, programId, marketPda);
    } catch {
      return null;
    }
  })();

  const handlePublishWitnessTicket = async () => {
    setRelayNotice(null);
    setRelayError(null);
    const rawTicket =
      signedTicketJson ??
      (collectedTickets.length > 0
        ? serializeSolanaWitnessVoteTicket(collectedTickets[0])
        : null);
    if (!companionUrl || rawTicket === null || relayMarketKey === null) return;
    setRelayBusy(true);
    try {
      const ok = await publishTicketToRelay({
        companionUrl,
        ticketKind: "solana-witness-vote",
        marketKey: relayMarketKey,
        rawTicket,
      });
      setRelayNotice(ok ? dict.solana.tx.success : dict.common.rpcError);
    } catch (error) {
      setRelayError(describeError(error, dict, programId));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleFetchWitnessTickets = async () => {
    setRelayNotice(null);
    setRelayError(null);
    if (!companionUrl || relayMarketKey === null) return;
    setRelayBusy(true);
    try {
      const rawTickets = await fetchTicketsFromRelay({
        companionUrl,
        ticketKind: "solana-witness-vote",
        marketKey: relayMarketKey,
        verifyTicket: (rawTicket) => {
          try {
            const ticket = parseSolanaWitnessVoteTicket(rawTicket);
            if (!verifySolanaWitnessVoteTicket(ticket)) return false;
            if (
              ticket.kind !== expectedKind ||
              ticket.programId !== programId ||
              ticket.market !== marketPda ||
              ticket.createdSlot !== createdSlot.toString() ||
              ticket.outcome !== selectedOutcome
            ) {
              return false;
            }
            return witnesses.includes(ticket.signer);
          } catch {
            return false;
          }
        },
      });
      let count = 0;
      for (const rawTicket of rawTickets) {
        try {
          const ticket = parseSolanaWitnessVoteTicket(rawTicket);
          await acceptTicket(ticket);
          count += 1;
        } catch {
          // Skip tickets that are already recorded, staked, or no longer valid.
        }
      }
      setRelayNotice(
        formatTemplate(dict.v11.relaySyncedCount, { count }),
      );
    } catch (error) {
      setRelayError(describeError(error, dict, programId));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleCloseTally = async () => {
    setTxError(null);
    setTxSuccess(null);
    if (connected === null) {
      setTxError(dict.solana.tx.notConnected);
      return;
    }
    if (tally === null || tally.payer !== connected) return;
    if (!tallyPda) return;
    const trimmed = destinationValue.trim();
    const destination =
      trimmed.length > 0 ? parseSolanaPubkey(trimmed) : connected;
    if (destination === null) {
      setTxError(dict.solana.tx.invalidPubkey);
      return;
    }
    setClosing(true);
    try {
      await submitInstructions(
        [
          buildCloseVoteTallyInstruction({
            programId,
            payer: connected,
            marketPda,
            tallyPda,
            destinationLamports: destination,
          }),
        ],
        cluster ? { cluster } : undefined,
      );
      refreshTally();
      setTxSuccess(dict.solana.witness.closeTallySuccess);
    } catch (error) {
      setTxError(describeError(error, dict, programId));
    } finally {
      setClosing(false);
    }
  };

  const busy = submitting || signing || closing;

  return (
    <Card
      title={dict.solana.witness.studioTitle}
      description={dict.solana.witness.studioDescription}
      badge={
        <StatusPill tone={totalCollected >= threshold ? "yes" : "warn"}>
          {`${totalCollected}/${threshold}`}
        </StatusPill>
      }
    >
      <div className="space-y-5">
        <Field label={dict.solana.witness.voteOutcomeLabel}>
          <select
            value={selectedOutcome}
            onChange={(event) => setSelectedOutcome(Number(event.target.value))}
            className={INPUT_CLASS}
          >
            {Array.from({ length: numOutcomes + 1 }, (_, index) => index).map(
              (outcome) => (
                <option key={outcome} value={outcome}>
                  {`${outcome} · ${outcomeLabel(outcome)}`}
                </option>
              ),
            )}
          </select>
        </Field>

        {earlyBlocked ? (
          <InlineAlert tone="plain">
            {dict.errors.solana.EarlyResolveNotAllowed}
          </InlineAlert>
        ) : null}
        {deadlinePassed ? (
          <InlineAlert tone="plain">
            {dict.errors.solana.ResolveDeadlinePassed}
          </InlineAlert>
        ) : null}

        <div className="space-y-3">
          <SolanaVoteMeter collected={totalCollected} threshold={threshold} />
          <dl>
            <DataRow label={dict.solana.witness.tallyLabel}>
              <span className="font-mono-tabular text-xs">
                {tallyPda || dict.common.invalidInput}
              </span>
            </DataRow>
            <DataRow label={dict.solana.witness.seenVotesLabel}>
              {`${effectiveSeenCount} / ${witnesses.length}`}
            </DataRow>
          </dl>
          {missingVotes > 0 ? (
            <p className="text-xs text-[var(--muted)]">
              {formatTemplate(dict.solana.witness.missingVotes, {
                remaining: missingVotes,
              })}
            </p>
          ) : null}
          {tallyLoading ? (
            <p className="flex items-center gap-2 text-xs text-[var(--muted)]">
              <Spinner />
              {dict.common.loading}
            </p>
          ) : null}
          {tallyError ? <InlineAlert tone="plain">{tallyError}</InlineAlert> : null}
        </div>

        <div className="space-y-2">
          <p className="text-[13px] font-medium text-[var(--fg)]">
            {dict.solana.witness.witnessListLabel}
          </p>
          {witnessesLoading ? (
            <p className="flex items-center gap-2 text-xs text-[var(--muted)]">
              <Spinner />
              {dict.common.loading}
            </p>
          ) : null}
          {witnessesError ? (
            <InlineAlert tone="plain">{witnessesError}</InlineAlert>
          ) : null}
          <ul className="space-y-1.5">
            {witnesses.map((witness, index) => {
              const recorded = bitSet(effectiveSeenMask, index);
              return (
                <li
                  key={witness}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] px-3 py-2"
                >
                  <span className="break-all font-mono-tabular text-xs">
                    {witness}
                  </span>
                  {recorded ? (
                    <StatusPill tone="yes">{dict.solana.witness.seenVotesLabel}</StatusPill>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>

        {!isTerminalMarket ? (
          <div className={SOLANA_PANEL_CLASS}>
            <div>
              <p className="text-sm font-semibold">
                {dict.solana.witness.directTitle}
              </p>
              <p className="mt-1 text-xs text-[var(--muted)]">
                {dict.solana.witness.directDescription}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleDirectVote()}
              disabled={directDisabled}
              className={`${PRIMARY_BUTTON_CLASS} w-full`}
            >
              {submitting ? <Spinner /> : null}
              {dict.solana.witness.directAction}
            </button>
            {connected !== null && connectedIndex < 0 && witnessDataReady ? (
              <p className="text-xs font-medium text-[var(--warn-fg)]">{dict.errors.solana.NotAWitness}</p>
            ) : null}
            {connected !== null && connectedRecorded ? (
              <p className="text-xs font-medium text-[var(--warn-fg)]">{dict.errors.solana.DuplicateSigner}</p>
            ) : null}
            {connected !== null && stakedParticipantConflict ? (
              <p className="text-xs font-medium text-[var(--warn-fg)]">{dict.errors.solana.StakedWitnessForbidden}</p>
            ) : null}
          </div>
        ) : null}

        {!isTerminalMarket ? (
          <div className={SOLANA_PANEL_CLASS}>
            <p className="text-[13px] font-medium text-[var(--fg)]">
              {dict.solana.witness.batchingHint}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleSignTicket()}
                disabled={
                  !writeAllowed ||
                  signing ||
                  busy ||
                  connected === null ||
                  !witnessDataReady ||
                  connectedIndex < 0 ||
                  connectedRecorded ||
                  stakedParticipantConflict
                }
                className={PRIMARY_BUTTON_CLASS}
              >
                {signing ? <Spinner /> : null}
                {signing
                  ? dict.solana.witness.signing
                  : dict.solana.witness.signTicketAction}
              </button>
            </div>
            {signError ? <InlineAlert tone="plain">{signError}</InlineAlert> : null}

            {signedTicketJson ? (
              <div className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[13px] font-medium text-[var(--fg)]">
                    {dict.solana.witness.ticketLabel}
                  </p>
                  <CopyButton
                    value={signedTicketJson}
                    className={SMALL_BUTTON_CLASS}
                  />
                </div>
                <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono-tabular text-[11px]">
                  {signedTicketJson}
                </pre>
              </div>
            ) : null}

            <Field label={dict.solana.witness.importLabel}>
              <textarea
                value={pastedVotes}
                onChange={(event) => setPastedVotes(event.target.value)}
                placeholder={dict.solana.witness.importPlaceholder}
                spellCheck={false}
                rows={3}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleImportVotes()}
                disabled={importError !== null && pastedVotes.trim().length === 0}
                className={SECONDARY_BUTTON_CLASS}
              >
                {dict.solana.witness.importAction}
              </button>
            </div>
            {importError ? <InlineAlert tone="plain">{importError}</InlineAlert> : null}

            <div className="space-y-3 rounded-xl border border-dashed border-[var(--border)] p-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handlePublishWitnessTicket()}
                  disabled={
                    relayBusy ||
                    companionUrl === null ||
                    (signedTicketJson === null && collectedTickets.length === 0)
                  }
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {relayBusy ? <Spinner /> : null}
                  {dict.v11.publishToRelayAction}
                </button>
                <button
                  type="button"
                  onClick={() => void handleFetchWitnessTickets()}
                  disabled={
                    relayBusy || companionUrl === null || !witnessDataReady
                  }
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

            {collectedTickets.length > 0 ? (
              <ul className="space-y-1.5">
                {collectedTickets.map((ticket) => (
                  <li
                    key={`${ticket.signer}:${ticket.outcome}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] px-3 py-2"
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

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleRecordVotes()}
                disabled={!canSubmitBatch}
                className={PRIMARY_BUTTON_CLASS}
              >
                {submitting ? <Spinner /> : null}
                {dict.solana.witness.recordAction}
              </button>
              {onChainThresholdReached && !resolvedLocally ? (
                <button
                  type="button"
                  onClick={() => void handleResolveExisting()}
                  disabled={!canResolveExisting}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {dict.solana.witness.resolveAction}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {showCloseTally ? (
          <div className={SOLANA_PANEL_CLASS}>
            <div>
              <p className="text-sm font-semibold">
                {dict.solana.witness.closeTallyTitle}
              </p>
              <p className="mt-1 text-xs text-[var(--muted)]">
                {dict.solana.witness.closeTallyDescription}
              </p>
            </div>
            <Field
              label={dict.solana.rent.destinationLabel}
              hint={dict.solana.rent.destinationHint}
            >
              <input
                type="text"
                name="destinationLamports"
                value={destinationValue}
                onChange={(event) => setCloseDestination(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <button
              type="button"
              onClick={() => void handleCloseTally()}
              disabled={
                !writeAllowed ||
                closing ||
                connected === null ||
                tally === null ||
                tally.payer !== connected
              }
              className={SECONDARY_BUTTON_CLASS}
            >
              {closing ? <Spinner /> : null}
              {dict.solana.witness.closeTallyAction}
            </button>
          </div>
        ) : null}

        {txError ? <InlineAlert tone="strong">{txError}</InlineAlert> : null}
        {txSuccess ? <InlineAlert tone="success">{txSuccess}</InlineAlert> : null}
      </div>
    </Card>
  );
}
