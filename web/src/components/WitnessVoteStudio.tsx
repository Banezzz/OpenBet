"use client";

import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Trash2 } from "lucide-react";
import { useAccount, usePublicClient, useSwitchChain, useWalletClient } from "wagmi";
import type { Address } from "viem";

import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { OpenBetOrderABI } from "../abi/OpenBetOrder";
import { OpenBetPoolABI } from "../abi/OpenBetPool";
import { getSupportedChain } from "../config/chains";
import { formatTemplate } from "../i18n";
import {
  aggregateWitnessVotes,
  buildEvmTicketMarketKey,
  buildWitnessVoteTypedData,
  encodeMultisigProof,
  fetchTicketsFromRelay,
  hashWitnessVoteTypedData,
  inspectAndUnwrapSignature,
  publishTicketToRelay,
  verifyOnChainCompatibleTypedSignature,
  type MultisigConfig,
  type WitnessVoteTicket,
} from "../lib";
import { decodeOpenBetError } from "../lib/errors";
import { useChainTimestamp, useDeploymentOverride, useI18n } from "./Providers";
import { UndeployedSmartWalletAlert } from "./shared/SmartWalletDeploymentAlert";
import { useRuntimeEndpoints } from "./runtime-settings";
import {
  parseAddressField,
  parseSignatureHex,
} from "./guards";
import { isContractDeployed, simulateAndWriteContract, waitForSuccessfulReceipt } from "./tx";
import {
  Card,
  CopyButton,
  Field,
  InlineAlert,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
  StatusPill,
} from "./ui";

export interface WitnessVoteStudioProps {
  kind: "core" | "pool" | "order";
  chainId: number;
  /** OpenBetCore for 1v1 bets, OpenBetPool for pools, OpenBetOrder for orders. */
  coreAddress: Address;
  resolverAddress: Address;
  marketId: bigint;
  numOutcomes: number;
  outcomeLabels: readonly string[];
  expiry: bigint;
  resolveDeadline: bigint;
  chainNow: bigint | null;
  multisigConfig: MultisigConfig;
  writeDisabled?: boolean;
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
  chainId,
  coreAddress,
  resolverAddress,
  marketId,
  numOutcomes,
  outcomeLabels,
  expiry,
  resolveDeadline,
  chainNow,
  multisigConfig,
  writeDisabled = false,
  onResolved,
}: WitnessVoteStudioProps) {
   const { dict } = useI18n();
   const { walletChainId } = useDeploymentOverride();
   const { companionUrl } = useRuntimeEndpoints();
   const { refreshChainTimestamp } = useChainTimestamp(chainId);
  const { address, isConnected } = useAccount();
  const { switchChainAsync, isPending: switchingChain } = useSwitchChain();
  const publicClient = usePublicClient({ chainId });
  const { data: walletClient } = useWalletClient();
  const expectedChain = getSupportedChain(chainId);
  const expectedChainName = expectedChain?.name ?? `#${chainId}`;
  const walletChainMismatch = isConnected && walletChainId !== chainId;
  const connectedChainUnsupported =
    isConnected &&
    (walletChainId === null || !getSupportedChain(walletChainId));
  const connectedChainLabel =
    walletChainId !== null
      ? (getSupportedChain(walletChainId)?.name ?? `#${walletChainId}`)
      : isConnected
        ? `#${walletChainId ?? "?"}`
        : `#${chainId}`;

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
  const [stakedBySigner, setStakedBySigner] = useState<
    Record<string, boolean | "unknown">
  >({});
  const [checkingStakes, setCheckingStakes] = useState(false);
  const [stakeCheckNonce, setStakeCheckNonce] = useState(0);
  const [relayBusy, setRelayBusy] = useState<string | null>(null);
  const [relayError, setRelayError] = useState<string | null>(null);
  const [relayMessage, setRelayMessage] = useState<string | null>(null);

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
    setStakedBySigner({});
    setCheckingStakes(true);
    void (async () => {
      const next: Record<string, boolean | "unknown"> = {};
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
                : kind === "pool"
                  ? await publicClient.readContract({
                      address: coreAddress,
                      abi: OpenBetPoolABI,
                      functionName: "hasStake",
                      args: [marketId, signer],
                    })
                  : await publicClient.readContract({
                      address: coreAddress,
                      abi: OpenBetOrderABI,
                      functionName: "hasStake",
                      args: [marketId, signer],
                    });
            next[signer.toLowerCase()] = Boolean(staked);
          } catch {
            // Fail closed: an RPC failure must never let a staked witness slip
            // into a resolution proof.
            next[signer.toLowerCase()] = "unknown";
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
  }, [publicClient, uniqueSigners, kind, coreAddress, marketId, stakeCheckNonce]);

  const stakedSignerSet = useMemo(() => {
    const set = new Set<string>();
    for (const [signer, status] of Object.entries(stakedBySigner)) {
      if (status === true || status === "unknown") set.add(signer);
    }
    return set;
  }, [stakedBySigner]);

  const stakeCheckError =
    multisigConfig.forbidStakedWitness &&
    Object.values(stakedBySigner).some((status) => status === "unknown");

  const target = useMemo(
    () => ({
      chainId,
      resolver: resolverAddress,
      core: coreAddress,
      marketId,
      outcome: voteOutcome,
    }),
    [chainId, resolverAddress, coreAddress, marketId, voteOutcome],
  );

  const proof = useMemo(
    () => aggregateWitnessVotes(multisigConfig, target, tickets, stakedSignerSet),
    [multisigConfig, target, tickets, stakedSignerSet],
  );

  const eligibleCount = useMemo(() => {
    const matching = new Set<string>();
    for (const ticket of tickets) {
      if (ticket.chainId !== chainId) continue;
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
    chainId,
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
    !writeDisabled &&
    !walletChainMismatch &&
    !(multisigConfig.forbidStakedWitness && (checkingStakes || stakeCheckError));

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
        chainId,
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
        chainId,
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

  const handleImport = async () => {
    setImportError(null);
    setErc6492Warning(false);
    try {
      const parsed = parsePastedTickets(pastedVotes);
      if (!publicClient) throw new Error("missing-client");
      const verifiedTickets: WitnessVoteTicket[] = [];
      for (const ticket of parsed) {
        if (ticket.chainId !== chainId) throw new Error("wrong-chain");
        if (ticket.resolver.toLowerCase() !== resolverAddress.toLowerCase()) throw new Error("wrong-resolver");
        if (ticket.core.toLowerCase() !== coreAddress.toLowerCase()) throw new Error("wrong-core");
        if (ticket.marketId !== marketId.toString()) throw new Error("wrong-market");
        if (ticket.outcome < 0 || ticket.outcome > numOutcomes) throw new Error("wrong-outcome");
        const authorizedWitness = multisigConfig.witnesses.some(
          (witness) => witness.toLowerCase() === ticket.signer.toLowerCase(),
        );
        if (!authorizedWitness) throw new Error("not-witness");
        if (parseSignatureHex(ticket.signature) === null) throw new Error("invalid-sig");

        const verification = await verifyOnChainCompatibleTypedSignature({
          publicClient,
          signer: ticket.signer,
          digest: hashWitnessVoteTypedData({
            chainId: ticket.chainId,
            resolverAddress: ticket.resolver,
            coreAddress: ticket.core,
            marketId: BigInt(ticket.marketId),
            outcome: ticket.outcome,
          }),
          signature: ticket.signature,
        });
        if (verification.undeployedErc6492) {
          setErc6492Warning(true);
          throw new Error("undeployed-erc6492");
        }
        if (!verification.valid) throw new Error("invalid-sig");
        verifiedTickets.push({ ...ticket, signature: verification.unwrappedSignature });
      }
      setTickets((previous) => {
        const next = previous.slice();
        for (const ticket of verifiedTickets) {
          const key = `${ticket.signer.toLowerCase()}:${ticket.outcome}`;
          const index = next.findIndex(
            (item) => `${item.signer.toLowerCase()}:${item.outcome}` === key,
          );
          // Keep the already-verified ticket rather than overwriting it with an
          // imported copy for the same (signer, outcome).
          if (index < 0) next.push(ticket);
        }
        return next;
      });
      setPastedVotes("");
    } catch {
      setImportError(dict.resolvers.socialMultisig.invalidVoteTicket);
    }
  };

  const handlePublishRelay = async () => {
    setRelayError(null);
    setRelayMessage(null);
    if (!companionUrl || !lastSignedTicket) return;
    setRelayBusy("publish");
    try {
      const ok = await publishTicketToRelay({
        companionUrl,
        ticketKind: "evm-witness-vote",
        marketKey: buildEvmTicketMarketKey(chainId, coreAddress, marketId),
        rawTicket: JSON.stringify(lastSignedTicket),
      });
      if (!ok) throw new Error("relay-rejected");
      setRelayMessage(formatTemplate(dict.v11.relaySyncedCount, { count: 1 }));
    } catch (error) {
      setRelayError(decodeOpenBetError(error, kind, dict));
    } finally {
      setRelayBusy(null);
    }
  };

  const handleFetchRelay = async () => {
    setRelayError(null);
    setRelayMessage(null);
    if (!companionUrl || !publicClient) return;
    setRelayBusy("fetch");
    try {
      const verifiedByRaw = new Map<string, WitnessVoteTicket>();
      const raws = await fetchTicketsFromRelay({
        companionUrl,
        ticketKind: "evm-witness-vote",
        marketKey: buildEvmTicketMarketKey(chainId, coreAddress, marketId),
        verifyTicket: async (rawTicket) => {
          try {
            const parsedRaw: unknown = JSON.parse(rawTicket);
            const ticket = normalizeTicket(parsedRaw);
            if (!ticket) return false;
            if (ticket.chainId !== chainId) return false;
            if (ticket.resolver.toLowerCase() !== resolverAddress.toLowerCase()) return false;
            if (ticket.core.toLowerCase() !== coreAddress.toLowerCase()) return false;
            if (ticket.marketId !== marketId.toString()) return false;
            if (ticket.outcome < 0 || ticket.outcome > numOutcomes) return false;
            const authorizedWitness = multisigConfig.witnesses.some(
              (witness) => witness.toLowerCase() === ticket.signer.toLowerCase(),
            );
            if (!authorizedWitness) return false;
            if (parseSignatureHex(ticket.signature) === null) return false;
            const verification = await verifyOnChainCompatibleTypedSignature({
              publicClient,
              signer: ticket.signer,
              digest: hashWitnessVoteTypedData({
                chainId: ticket.chainId,
                resolverAddress: ticket.resolver,
                coreAddress: ticket.core,
                marketId: BigInt(ticket.marketId),
                outcome: ticket.outcome,
              }),
              signature: ticket.signature,
            });
            if (verification.undeployedErc6492) {
              setErc6492Warning(true);
              return false;
            }
            if (!verification.valid) return false;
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
      const verifiedTickets: WitnessVoteTicket[] = [];
      for (const rawTicket of raws) {
        const ticket = verifiedByRaw.get(rawTicket);
        if (ticket) verifiedTickets.push(ticket);
      }
      setTickets((previous) => {
        const next = previous.slice();
        for (const ticket of verifiedTickets) {
          const key = `${ticket.signer.toLowerCase()}:${ticket.outcome}`;
          const index = next.findIndex(
            (item) => `${item.signer.toLowerCase()}:${item.outcome}` === key,
          );
          if (index < 0) next.push(ticket);
        }
        return next;
      });
      setRelayMessage(
        formatTemplate(dict.v11.relaySyncedCount, { count: verifiedTickets.length }),
      );
    } catch (error) {
      setRelayError(decodeOpenBetError(error, kind, dict));
    } finally {
      setRelayBusy(null);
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
    if (writeDisabled || walletChainMismatch) return;
    if (!address || !walletClient || !publicClient) {
      setTxError(dict.wallet.connect);
      return;
    }
    setSubmitting(true);
    try {
      const encodedProof = encodeMultisigProof(proof);
      const hash =
        kind === "core"
          ? await simulateAndWriteContract(publicClient, walletClient, {
              account: address,
              address: coreAddress,
              abi: OpenBetCoreABI,
              functionName: "resolve",
              args: [marketId, encodedProof],
            })
          : kind === "pool"
            ? await simulateAndWriteContract(publicClient, walletClient, {
                account: address,
                address: coreAddress,
                abi: OpenBetPoolABI,
                functionName: "resolve",
                args: [marketId, encodedProof],
              })
            : await simulateAndWriteContract(publicClient, walletClient, {
                account: address,
                address: coreAddress,
                abi: OpenBetOrderABI,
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

  const handleSwitchNetwork = async () => {
    try {
      await switchChainAsync({ chainId });
    } catch {
      // Keep the studio gated; the wallet surfaces any chain-switch rejection.
    }
  };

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
        <StatusPill>{`${multisigConfig.threshold}/${multisigConfig.witnesses.length}`}</StatusPill>
      }
    >
      <div className="space-y-5">
        {isConnected && walletChainMismatch ? (
          <InlineAlert tone="strong" title={dict.wallet.switchNetwork}>
            <div className="space-y-2">
              <p>
                {connectedChainUnsupported
                  ? dict.wallet.unsupportedChain
                  : formatTemplate(dict.wallet.networkMismatchDescription, {
                      chain: expectedChainName,
                    })}
              </p>
              <p className="font-mono-tabular text-xs">
                {`${dict.wallet.networkMismatchExpected}: ${expectedChainName} (${chainId})`}
              </p>
              <p className="font-mono-tabular text-xs">
                {`${dict.wallet.networkMismatchConnected}: ${connectedChainLabel} (${walletChainId ?? "?"})`}
              </p>
              <button
                type="button"
                disabled={switchingChain}
                onClick={() => void handleSwitchNetwork()}
                className="rounded-lg border border-[var(--accent-fg)] px-3 py-1.5 text-xs font-semibold transition hover:bg-[var(--accent-fg)] hover:text-[var(--accent)] disabled:opacity-50"
              >
                {switchingChain ? dict.wallet.connecting : dict.wallet.networkMismatchAction}
              </button>
            </div>
          </InlineAlert>
        ) : null}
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
            <StatusPill
              tone={signedState === dict.resolvers.socialMultisig.signedVote ? "yes" : "neutral"}
            >
              {signedState}
            </StatusPill>
          </div>

          {!connected ? (
            <p className="text-xs text-[var(--muted)]">{dict.wallet.connect}</p>
          ) : null}
          {connected && !isWitness ? (
            <p className="text-xs">
              {formatTemplate(dict.errors.NotAWitness, { signer: connected })}
            </p>
          ) : null}
          {signError ? <InlineAlert tone="strong">{signError}</InlineAlert> : null}
          <UndeployedSmartWalletAlert chainId={chainId} />
          {erc6492Warning ? (
            <InlineAlert
              tone="strong"
              title={dict.resolvers.socialMultisig.erc6492WarningTitle}
            >
              {dict.resolvers.socialMultisig.erc6492WarningDescription}
            </InlineAlert>
          ) : null}

          {signedTicketJson ? (
            <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-medium text-[var(--muted)]">
                  {dict.resolvers.socialMultisig.copyVoteTicket}
                </p>
                <CopyButton
                  value={signedTicketJson}
                  label={dict.resolvers.socialMultisig.copyVoteTicket}
                  className={SMALL_BUTTON_CLASS}
                />
              </div>
              <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] p-3 font-mono-tabular text-[11px]">
                {signedTicketJson}
              </pre>
            </div>
          ) : null}

          {companionUrl ? (
            <div className="space-y-3 rounded-xl border border-[var(--border)] p-4">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void handlePublishRelay()}
                  disabled={!lastSignedTicket || relayBusy !== null}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {relayBusy === "publish" ? <Spinner /> : null}
                  {dict.v11.publishToRelayAction}
                </button>
                <button
                  type="button"
                  onClick={() => void handleFetchRelay()}
                  disabled={!publicClient || relayBusy !== null}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {relayBusy === "fetch" ? <Spinner /> : null}
                  {dict.v11.fetchFromRelayAction}
                </button>
              </div>
              {relayError ? <InlineAlert tone="strong">{relayError}</InlineAlert> : null}
              {relayMessage ? <InlineAlert tone="plain">{relayMessage}</InlineAlert> : null}
            </div>
          ) : null}
        </div>

        <div className="space-y-4 border-t border-[var(--border-subtle)] pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-base font-semibold tracking-tight">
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
          <button type="button" onClick={() => void handleImport()} className={SMALL_BUTTON_CLASS}>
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
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-3 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <p className="font-medium">
                        {`${ticket.outcome} · ${outcomeLabel(ticket.outcome)}`}
                      </p>
                      <p className="break-all font-mono-tabular text-[var(--muted)]">
                        {ticket.signer}
                      </p>
                      {staked ? (
                        <StatusPill tone="no">
                          {dict.resolvers.socialMultisig.stakedWitnessExcludedBadge}
                        </StatusPill>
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

          {stakeCheckError ? (
            <InlineAlert tone="strong">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>{dict.resolvers.socialMultisig.stakeCheckErrorNotice}</span>
                <button
                  type="button"
                  onClick={() => setStakeCheckNonce((value) => value + 1)}
                  className={SMALL_BUTTON_CLASS}
                >
                  {dict.common.retry}
                </button>
              </div>
            </InlineAlert>
          ) : null}

          {visibleStakedHints.map((signer) => (
            <p key={signer} className="flex items-start gap-2 text-xs text-[var(--muted)]">
              <AlertTriangle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              {formatTemplate(dict.resolvers.socialMultisig.stakedWitnessExcludedHint, { signer })}
            </p>
          ))}

          {earlyBlocked ? (
            <InlineAlert tone="warn">
              {dict.resolvers.socialMultisig.earlyResolveDisabledNotice}
            </InlineAlert>
          ) : null}
          {deadlinePassed ? (
            <InlineAlert tone="warn">{dict.errors.ResolveDeadlinePassed}</InlineAlert>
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
          {txError ? <InlineAlert tone="strong">{txError}</InlineAlert> : null}
          {txSuccess ? (
            <InlineAlert tone="success">
              {kind === "core" ? dict.core.resolve.success : kind === "pool" ? dict.pool.resolve.success : dict.order.resolveSuccess}
            </InlineAlert>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
