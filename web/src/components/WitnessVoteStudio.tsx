"use client";

import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Trash2 } from "lucide-react";
import { useAccount, usePublicClient, useWalletClient } from "wagmi";
import type { Address } from "viem";

import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { OpenBetPoolABI } from "../abi/OpenBetPool";
import { formatTemplate } from "../i18n";
import {
  aggregateWitnessVotes,
  buildWitnessVoteTypedData,
  encodeMultisigProof,
  inspectAndUnwrapSignature,
  type MultisigConfig,
  type WitnessVoteTicket,
} from "../lib";
import { decodeOpenBetError } from "../lib/errors";
import { useChainTimestamp, useDeploymentOverride, useI18n } from "./Providers";
import {
  parseAddressField,
  parseSignatureHex,
} from "./guards";
import { isContractDeployed, waitForSuccessfulReceipt } from "./tx";
import {
  Card,
  CopyButton,
  Field,
  InlineAlert,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
} from "./ui";

export interface WitnessVoteStudioProps {
  kind: "core" | "pool";
  /** OpenBetCore for 1v1 bets, OpenBetPool for pools. */
  coreAddress: Address;
  resolverAddress: Address;
  marketId: bigint;
  numOutcomes: number;
  outcomeLabels: readonly string[];
  expiry: bigint;
  resolveDeadline: bigint;
  chainNow: bigint | null;
  multisigConfig: MultisigConfig;
  onResolved: () => void | Promise<void>;
}

function normalizeTicket(raw: unknown): WitnessVoteTicket | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const chainId =
    typeof record.chainId === "number"
      ? record.chainId
      : typeof record.chainId === "string" && /^\d+$/.test(record.chainId.trim())
        ? Number(record.chainId.trim())
        : Number.NaN;
  if (!Number.isInteger(chainId) || chainId <= 0) return null;

  const resolver = typeof record.resolver === "string" ? parseAddressField(record.resolver) : null;
  const core = typeof record.core === "string" ? parseAddressField(record.core) : null;
  if (!resolver || !core) return null;

  let marketId: string | null = null;
  if (typeof record.marketId === "string" && /^\d+$/.test(record.marketId.trim())) {
    marketId = BigInt(record.marketId.trim()).toString();
  } else if (
    typeof record.marketId === "number" &&
    Number.isSafeInteger(record.marketId) &&
    record.marketId >= 0
  ) {
    marketId = BigInt(record.marketId).toString();
  }
  if (marketId === null) return null;

  const outcome =
    typeof record.outcome === "number"
      ? record.outcome
      : typeof record.outcome === "string" && /^\d+$/.test(record.outcome.trim())
        ? Number(record.outcome.trim())
        : Number.NaN;
  if (!Number.isInteger(outcome) || outcome < 0 || outcome > 255) return null;

  const signer = typeof record.signer === "string" ? parseAddressField(record.signer) : null;
  if (!signer) return null;

  const signature = typeof record.signature === "string" ? parseSignatureHex(record.signature) : null;
  if (!signature) return null;

  return { chainId, resolver, core, marketId, outcome, signer, signature };
}

function parsePastedTickets(text: string): WitnessVoteTicket[] {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("empty");
  let rawList: unknown[];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    rawList = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    rawList = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown);
  }
  const tickets: WitnessVoteTicket[] = [];
  for (const raw of rawList) {
    const ticket = normalizeTicket(raw);
    if (!ticket) throw new Error("invalid");
    tickets.push(ticket);
  }
  return tickets;
}

export function WitnessVoteStudio({
  kind,
  coreAddress,
  resolverAddress,
  marketId,
  numOutcomes,
  outcomeLabels,
  expiry,
  resolveDeadline,
  chainNow,
  multisigConfig,
  onResolved,
}: WitnessVoteStudioProps) {
  const { dict } = useI18n();
  const { activeChainId } = useDeploymentOverride();
  const { refreshChainTimestamp } = useChainTimestamp(activeChainId);
  const { address } = useAccount();
  const publicClient = usePublicClient({ chainId: activeChainId });
  const { data: walletClient } = useWalletClient();

  const [voteOutcome, setVoteOutcome] = useState(1);
  const [tickets, setTickets] = useState<WitnessVoteTicket[]>([]);
  const [lastSignedTicket, setLastSignedTicket] = useState<WitnessVoteTicket | null>(null);
  const [pastedVotes, setPastedVotes] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [signError, setSignError] = useState<string | null>(null);
  const [txError, setTxError] = useState<string | null>(null);
  const [txSuccess, setTxSuccess] = useState(false);
  const [erc6492Warning, setErc6492Warning] = useState(false);
  const [signing, setSigning] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [stakedBySigner, setStakedBySigner] = useState<Record<string, boolean>>({});
  const [checkingStakes, setCheckingStakes] = useState(false);

  const connected = address ? parseAddressField(address) : null;
  const isWitness = connected
    ? multisigConfig.witnesses.some(
        (witness) => witness.toLowerCase() === connected.toLowerCase(),
      )
    : false;

  const outcomeLabel = (outcome: number): string => {
    if (outcome === 0) return dict.core.outcomeLabels.VOID;
    return outcomeLabels[outcome] ?? formatTemplate(dict.pool.outcomeLabel, { index: outcome });
  };

  const uniqueSigners = useMemo(() => {
    const map = new Map<string, Address>();
    for (const ticket of tickets) {
      map.set(ticket.signer.toLowerCase(), ticket.signer);
    }
    return Array.from(map.values());
  }, [tickets]);

  useEffect(() => {
    let cancelled = false;
    if (!publicClient || uniqueSigners.length === 0) {
      setStakedBySigner({});
      setCheckingStakes(false);
      return;
    }
    setCheckingStakes(true);
    void (async () => {
      const next: Record<string, boolean> = {};
      await Promise.all(
        uniqueSigners.map(async (signer) => {
          try {
            const staked =
              kind === "core"
                ? await publicClient.readContract({
                    address: coreAddress,
                    abi: OpenBetCoreABI,
                    functionName: "hasStake",
                    args: [marketId, signer],
                  })
                : await publicClient.readContract({
                    address: coreAddress,
                    abi: OpenBetPoolABI,
                    functionName: "hasStake",
                    args: [marketId, signer],
                  });
            next[signer.toLowerCase()] = Boolean(staked);
          } catch {
            next[signer.toLowerCase()] = false;
          }
        }),
      );
      if (!cancelled) {
        setStakedBySigner(next);
        setCheckingStakes(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [publicClient, uniqueSigners, kind, coreAddress, marketId]);

  const stakedSignerSet = useMemo(() => {
    const set = new Set<string>();
    for (const [signer, staked] of Object.entries(stakedBySigner)) {
      if (staked) set.add(signer);
    }
    return set;
  }, [stakedBySigner]);

  const target = useMemo(
    () => ({
      chainId: activeChainId,
      resolver: resolverAddress,
      core: coreAddress,
      marketId,
      outcome: voteOutcome,
    }),
    [activeChainId, resolverAddress, coreAddress, marketId, voteOutcome],
  );

  const proof = useMemo(
    () => aggregateWitnessVotes(multisigConfig, target, tickets, stakedSignerSet),
    [multisigConfig, target, tickets, stakedSignerSet],
  );

  const eligibleCount = useMemo(() => {
    const matching = new Set<string>();
    for (const ticket of tickets) {
      if (ticket.chainId !== activeChainId) continue;
      if (ticket.outcome !== voteOutcome) continue;
      if (ticket.resolver.toLowerCase() !== resolverAddress.toLowerCase()) continue;
      if (ticket.core.toLowerCase() !== coreAddress.toLowerCase()) continue;
      if (ticket.marketId !== marketId.toString()) continue;
      if (
        !multisigConfig.witnesses.some(
          (witness) => witness.toLowerCase() === ticket.signer.toLowerCase(),
        )
      ) {
        continue;
      }
      if (
        multisigConfig.forbidStakedWitness &&
        stakedSignerSet.has(ticket.signer.toLowerCase())
      ) {
        continue;
      }
      matching.add(ticket.signer.toLowerCase());
    }
    return matching.size;
  }, [
    tickets,
    activeChainId,
    voteOutcome,
    resolverAddress,
    coreAddress,
    marketId,
    multisigConfig,
    stakedSignerSet,
  ]);

  const earlyBlocked =
    !multisigConfig.allowEarlyResolve && chainNow !== null && chainNow < expiry;
  const deadlinePassed = chainNow !== null && chainNow > resolveDeadline;
  const missingVotes = Math.max(0, multisigConfig.threshold - eligibleCount);
  const collectedDisplay = Math.min(eligibleCount, multisigConfig.threshold);

  const canSubmit =
    proof !== null &&
    !earlyBlocked &&
    !deadlinePassed &&
    chainNow !== null &&
    !submitting &&
    !signing &&
    !(multisigConfig.forbidStakedWitness && checkingStakes);

  const handleSign = async () => {
    setSignError(null);
    setErc6492Warning(false);
    if (!connected) {
      setSignError(dict.wallet.connect);
      return;
    }
    if (!walletClient || !publicClient) {
      setSignError(dict.wallet.connect);
      return;
    }
    if (!isWitness) {
      setSignError(formatTemplate(dict.errors.NotAWitness, { signer: connected }));
      return;
    }
    setSigning(true);
    try {
      const typed = buildWitnessVoteTypedData({
        chainId: activeChainId,
        resolverAddress,
        coreAddress,
        marketId,
        outcome: voteOutcome,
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
        setErc6492Warning(true);
        return;
      }
      const ticket: WitnessVoteTicket = {
        chainId: activeChainId,
        resolver: resolverAddress,
        core: coreAddress,
        marketId: marketId.toString(),
        outcome: voteOutcome,
        signer: connected,
        signature: inspected.unwrappedSignature,
      };
      setTickets((previous) => [
        ...previous.filter(
          (item) =>
            !(
              item.signer.toLowerCase() === connected.toLowerCase() &&
              item.outcome === voteOutcome
            ),
        ),
        ticket,
      ]);
      setLastSignedTicket(ticket);
    } catch (error) {
      setSignError(decodeOpenBetError(error, kind, dict));
    } finally {
      setSigning(false);
    }
  };

  const handleImport = () => {
    setImportError(null);
    try {
      const parsed = parsePastedTickets(pastedVotes);
      for (const ticket of parsed) {
        if (ticket.chainId !== activeChainId) throw new Error("wrong-chain");
        if (ticket.resolver.toLowerCase() !== resolverAddress.toLowerCase()) throw new Error("wrong-resolver");
        if (ticket.core.toLowerCase() !== coreAddress.toLowerCase()) throw new Error("wrong-core");
        if (ticket.marketId !== marketId.toString()) throw new Error("wrong-market");
        if (ticket.outcome < 0 || ticket.outcome > numOutcomes) throw new Error("wrong-outcome");
      }
      setTickets((previous) => {
        const next = previous.slice();
        for (const ticket of parsed) {
          const key = `${ticket.signer.toLowerCase()}:${ticket.outcome}`;
          const index = next.findIndex(
            (item) => `${item.signer.toLowerCase()}:${item.outcome}` === key,
          );
          if (index >= 0) next[index] = ticket;
          else next.push(ticket);
        }
        return next;
      });
      setPastedVotes("");
    } catch {
      setImportError(dict.resolvers.socialMultisig.invalidVoteTicket);
    }
  };

  const handleRemoveTicket = (signer: Address, outcome: number) => {
    setTickets((previous) =>
      previous.filter(
        (item) =>
          !(
            item.signer.toLowerCase() === signer.toLowerCase() && item.outcome === outcome
          ),
      ),
    );
  };

  const handleSubmit = async () => {
    setTxError(null);
    setTxSuccess(false);
    if (!proof) return;
    if (!address || !walletClient || !publicClient) {
      setTxError(dict.wallet.connect);
      return;
    }
    setSubmitting(true);
    try {
      const encodedProof = encodeMultisigProof(proof);
      const hash =
        kind === "core"
          ? await walletClient.writeContract({
              account: address,
              address: coreAddress,
              abi: OpenBetCoreABI,
              functionName: "resolve",
              args: [marketId, encodedProof],
            })
          : await walletClient.writeContract({
              account: address,
              address: coreAddress,
              abi: OpenBetPoolABI,
              functionName: "resolve",
              args: [marketId, encodedProof],
            });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshChainTimestamp();
      setTxSuccess(true);
      await onResolved();
    } catch (error) {
      setTxError(decodeOpenBetError(error, kind, dict));
    } finally {
      setSubmitting(false);
    }
  };

  const signedTicketJson = lastSignedTicket ? JSON.stringify(lastSignedTicket, null, 2) : null;
  const signedState =
    lastSignedTicket &&
    connected &&
    lastSignedTicket.signer.toLowerCase() === connected.toLowerCase() &&
    lastSignedTicket.outcome === voteOutcome
      ? dict.resolvers.socialMultisig.signedVote
      : dict.resolvers.socialMultisig.unsignedVote;

  const visibleStakedHints = tickets
    .map((ticket) => ticket.signer)
    .filter(
      (signer, index, array) =>
        multisigConfig.forbidStakedWitness &&
        stakedBySigner[signer.toLowerCase()] === true &&
        array.findIndex((other) => other.toLowerCase() === signer.toLowerCase()) === index,
    );

  return (
    <Card
      title={dict.resolvers.socialMultisig.studioTitle}
      description={dict.resolvers.socialMultisig.studioDescription}
      badge={
        <span className="border border-[var(--border)] px-2 py-0.5 text-xs font-mono-tabular">
          {`${multisigConfig.threshold}/${multisigConfig.witnesses.length}`}
        </span>
      }
    >
      <div className="space-y-5">
        <div className="space-y-3">
          <Field label={dict.resolvers.socialMultisig.voteOutcomeLabel}>
            <select
              value={voteOutcome}
              onChange={(event) => setVoteOutcome(Number(event.target.value))}
              className={INPUT_CLASS}
            >
              {Array.from({ length: numOutcomes + 1 }, (_, index) => index).map((outcome) => (
                <option key={outcome} value={outcome}>
                  {`${outcome} · ${outcomeLabel(outcome)}`}
                </option>
              ))}
            </select>
          </Field>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleSign()}
              disabled={signing || !connected || !isWitness}
              className={PRIMARY_BUTTON_CLASS}
            >
              {signing ? <Spinner /> : null}
              {signing
                ? dict.resolvers.socialMultisig.signingVote
                : dict.resolvers.socialMultisig.signVoteAction}
            </button>
            <span className="border border-[var(--border)] px-2 py-1 text-xs font-mono-tabular">
              {signedState}
            </span>
          </div>

          {!connected ? (
            <p className="text-xs text-[var(--muted)]">{dict.wallet.connect}</p>
          ) : null}
          {connected && !isWitness ? (
            <p className="text-xs">
              {formatTemplate(dict.errors.NotAWitness, { signer: connected })}
            </p>
          ) : null}
          {signError ? <InlineAlert tone="plain">{signError}</InlineAlert> : null}
          {erc6492Warning ? (
            <InlineAlert
              tone="strong"
              title={dict.resolvers.socialMultisig.erc6492WarningTitle}
            >
              {dict.resolvers.socialMultisig.erc6492WarningDescription}
            </InlineAlert>
          ) : null}

          {signedTicketJson ? (
            <div className="space-y-2 border border-[var(--border)] bg-[var(--surface)] p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                  {dict.resolvers.socialMultisig.copyVoteTicket}
                </p>
                <CopyButton
                  value={signedTicketJson}
                  label={dict.resolvers.socialMultisig.copyVoteTicket}
                  className={SMALL_BUTTON_CLASS}
                />
              </div>
              <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono-tabular text-[11px]">
                {signedTicketJson}
              </pre>
            </div>
          ) : null}
        </div>

        <div className="space-y-3 border-t border-[var(--border)] pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold uppercase tracking-wide">
              {dict.resolvers.socialMultisig.collectVotesTitle}
            </h3>
            <span className="font-mono-tabular text-xs">
              {formatTemplate(dict.resolvers.socialMultisig.votesCollected, {
                collected: collectedDisplay,
                threshold: multisigConfig.threshold,
              })}
            </span>
          </div>

          <Field
            label={dict.resolvers.socialMultisig.pasteVoteTicketLabel}
            error={importError}
          >
            <textarea
              value={pastedVotes}
              onChange={(event) => setPastedVotes(event.target.value)}
              placeholder={dict.resolvers.socialMultisig.pasteVoteTicketPlaceholder}
              rows={3}
              spellCheck={false}
              className={`${INPUT_CLASS} font-mono-tabular`}
            />
          </Field>
          <button type="button" onClick={handleImport} className={SMALL_BUTTON_CLASS}>
            {dict.resolvers.socialMultisig.importVotes}
          </button>

          {tickets.length > 0 ? (
            <ul className="space-y-2">
              {tickets.map((ticket) => {
                const staked =
                  multisigConfig.forbidStakedWitness &&
                  stakedBySigner[ticket.signer.toLowerCase()] === true;
                return (
                  <li
                    key={`${ticket.signer.toLowerCase()}-${ticket.outcome}`}
                    className="flex flex-wrap items-center justify-between gap-2 border border-[var(--border)] px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <p className="font-medium">
                        {`${ticket.outcome} · ${outcomeLabel(ticket.outcome)}`}
                      </p>
                      <p className="break-all font-mono-tabular text-[var(--muted)]">
                        {ticket.signer}
                      </p>
                      {staked ? (
                        <span className="inline-flex border border-[var(--border-strong)] px-1.5 py-0.5 text-[10px] uppercase">
                          {dict.resolvers.socialMultisig.stakedWitnessExcludedBadge}
                        </span>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRemoveTicket(ticket.signer, ticket.outcome)}
                      aria-label={dict.resolvers.socialMultisig.removeWitness}
                      title={dict.resolvers.socialMultisig.removeWitness}
                      className={SMALL_BUTTON_CLASS}
                    >
                      <Trash2 aria-hidden className="h-3.5 w-3.5" />
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}

          {visibleStakedHints.map((signer) => (
            <p key={signer} className="flex items-start gap-2 text-xs text-[var(--muted)]">
              <AlertTriangle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              {formatTemplate(dict.resolvers.socialMultisig.stakedWitnessExcludedHint, { signer })}
            </p>
          ))}

          {earlyBlocked ? (
            <InlineAlert tone="plain">
              {dict.resolvers.socialMultisig.earlyResolveDisabledNotice}
            </InlineAlert>
          ) : null}
          {deadlinePassed ? (
            <InlineAlert tone="plain">{dict.errors.ResolveDeadlinePassed}</InlineAlert>
          ) : null}
          {!earlyBlocked && !deadlinePassed && missingVotes > 0 ? (
            <p className="text-xs text-[var(--muted)]">
              {formatTemplate(dict.resolvers.socialMultisig.missingVotes, {
                remaining: missingVotes,
              })}
            </p>
          ) : null}

          <button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={!canSubmit}
            className={PRIMARY_BUTTON_CLASS}
          >
            {submitting ? <Spinner /> : null}
            {dict.resolvers.socialMultisig.submitResolutionAction}
          </button>
          {txError ? <InlineAlert tone="plain">{txError}</InlineAlert> : null}
          {txSuccess ? (
            <InlineAlert tone="plain">
              {kind === "core" ? dict.core.resolve.success : dict.pool.resolve.success}
            </InlineAlert>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
