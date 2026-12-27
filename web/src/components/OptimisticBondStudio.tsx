"use client";

import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Trash2 } from "lucide-react";
import { encodeFunctionData, zeroAddress, type Address, type Hex } from "viem";
import { useAccount, usePublicClient, useSwitchChain, useWalletClient } from "wagmi";

import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { OpenBetOrderABI } from "../abi/OpenBetOrder";
import { OpenBetPoolABI } from "../abi/OpenBetPool";
import { OptimisticBondResolverABI } from "../abi/OptimisticBondResolver";
import { getSupportedChain } from "../config/chains";
import { formatTemplate } from "../i18n";
import {
  buildArbitrateDisputeTypedData,
  buildEvmTicketMarketKey,
  buildNativeRouterEthDepositCall,
  buildNativeRouterEthUnwrapCall,
  buildNativeRouterPermitDepositCall,
  canUnwrapWethClaim,
  decodeOpenBetError,
  executeEvmBatchOrSequential,
  fetchTicketsFromRelay,
  formatTokenAmount,
  getCanonicalWeth9Address,
  inspectAndUnwrapSignature,
  parseOptimisticArbitrateTicket,
  planEvmFundingCalls,
  publishTicketToRelay,
  serializeOptimisticArbitrateTicket,
  verifyOptimisticArbitrateSignature,
  waitForEvmBatchConfirmation,
  type Eip1193RequestFn,
  EvmBatchPendingTimeoutError,
  type OptimisticArbitrateTicket,
  type OptimisticConfig,
  type PlannedEvmCall,
} from "../lib";
import { useChainTimestamp, useDeploymentOverride, useI18n } from "./Providers";
import { UndeployedSmartWalletAlert } from "./shared/SmartWalletDeploymentAlert";
import { useContractSupportedEvmTokens, useTokenInfo } from "./hooks";
import { useRuntimeEndpoints } from "./runtime-settings";
import {
  createClaimRecipientState,
  formatUtcTimestamp,
  parseAddressField,
  parseSignatureHex,
  reduceRecipientState,
} from "./guards";
import { isContractDeployed, simulateAndWriteContract, waitForSuccessfulReceipt } from "./tx";
import { ChallengeCountdownBanner } from "./shared/ChallengeCountdownBanner";
import {
  checkNativeRouterBinding,
  getPermitDeadline,
  sendPlannedCall,
  signEip2612Permit,
  useNativeRouterBinding,
} from "./shared/native-router";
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
  type StatusPillTone,
} from "./ui";

const WETH9_WITHDRAW_ABI = [
  {
    type: "function",
    name: "withdraw",
    stateMutability: "nonpayable",
    inputs: [{ name: "amount", type: "uint256" }],
    outputs: [],
  },
] as const;

/** Tactile checkbox row. `badge` joins the accessible name, so keep it short. */
export function ToggleCard({
  label,
  checked,
  onChange,
  badge,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  badge?: ReactNode;
}) {
  return (
    <label
      className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 text-sm transition hover:border-[var(--border-strong)] ${
        checked
          ? "border-[var(--border-strong)] bg-[var(--surface)]"
          : "border-[var(--border)] bg-[var(--surface-elevated)]"
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
      />
      <span className="min-w-0 flex-1 font-medium">{label}</span>
      {badge}
    </label>
  );
}

const DISPLAY_STATUS_TONE = {
  NONE: "neutral",
  PROPOSED: "warn",
  CHALLENGED: "no",
  ARBITRATED: "warn",
  FINALIZED: "yes",
  DEADLOCKED: "no",
} as const satisfies Record<string, StatusPillTone>;

const STUDIO_SECTION_CLASS = "space-y-4 border-t border-[var(--border-subtle)] pt-5";

export interface OptimisticBondStudioProps {
  kind: "core" | "pool" | "order";
  chainId: number;
  coreAddress: Address;
  resolverAddress: Address;
  marketId: bigint;
  marketStatus: "OPEN" | "LOCKED" | "CANCELLED" | "RESOLVED";
  tokenAddress: Address;
  tokenDecimals: number | null;
  tokenSymbol: string;
  numOutcomes: number;
  outcomeLabels: readonly string[];
  observationStart: bigint;
  expiry: bigint;
  resolveDeadline: bigint;
  chainNow: bigint | null;
  optimisticConfig: OptimisticConfig;
  /** False when an order is still unmatched and cannot accept proposals. */
  marketReadyForProposal?: boolean;
  writeDisabled?: boolean;
  onUpdated: () => void | Promise<void>;
}

interface OptimisticProposal {
  marketKind: number;
  status: number;
  proposedOutcome: number;
  finalOutcome: number;
  refundBothBonds: boolean;
  proposerClaimed: boolean;
  challengerClaimed: boolean;
  token: Address;
  proposer: Address;
  challenger: Address;
  bondAmount: bigint;
  observationStart: bigint;
  proposedAt: bigint;
  challengeDeadline: bigint;
  resolveDeadline: bigint;
}

function readBigIntField(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    try {
      return BigInt(value.trim());
    } catch {
      return 0n;
    }
  }
  return 0n;
}

function readNumberField(value: unknown): number {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return 0;
}

function readAddressField(value: unknown): Address {
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = parseAddressField(value, { allowZero: true });
    if (parsed) return parsed;
  }
  return zeroAddress;
}

function normalizeProposal(raw: unknown): OptimisticProposal | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const status = readNumberField(raw[1]);
    if (!Number.isInteger(status) || status < 0 || status > 3) return null;
    return {
      marketKind: readNumberField(raw[0]),
      status,
      proposedOutcome: readNumberField(raw[2]),
      finalOutcome: readNumberField(raw[3]),
      refundBothBonds: Boolean(raw[4]),
      proposerClaimed: Boolean(raw[5]),
      challengerClaimed: Boolean(raw[6]),
      token: readAddressField(raw[7]),
      proposer: readAddressField(raw[8]),
      challenger: readAddressField(raw[9]),
      bondAmount: readBigIntField(raw[10]),
      observationStart: readBigIntField(raw[11]),
      proposedAt: readBigIntField(raw[12]),
      challengeDeadline: readBigIntField(raw[13]),
      resolveDeadline: readBigIntField(raw[14]),
    };
  }
  if (typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const status = readNumberField(record.status);
  if (!Number.isInteger(status) || status < 0 || status > 3) return null;
  return {
    marketKind: readNumberField(record.marketKind),
    status,
    proposedOutcome: readNumberField(record.proposedOutcome),
    finalOutcome: readNumberField(record.finalOutcome),
    refundBothBonds: Boolean(record.refundBothBonds),
    proposerClaimed: Boolean(record.proposerClaimed),
    challengerClaimed: Boolean(record.challengerClaimed),
    token: readAddressField(record.token),
    proposer: readAddressField(record.proposer),
    challenger: readAddressField(record.challenger),
    bondAmount: readBigIntField(record.bondAmount),
    observationStart: readBigIntField(record.observationStart),
    proposedAt: readBigIntField(record.proposedAt),
    challengeDeadline: readBigIntField(record.challengeDeadline),
    resolveDeadline: readBigIntField(record.resolveDeadline),
  };
}

function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

function ticketStorageKey(ticket: OptimisticArbitrateTicket): string {
  return `${ticket.signer.toLowerCase()}:${ticket.rulingOutcome}:${ticket.refundBothBonds ? "1" : "0"}`;
}

function mergeTickets(
  previous: readonly OptimisticArbitrateTicket[],
  incoming: readonly OptimisticArbitrateTicket[],
): OptimisticArbitrateTicket[] {
  const map = new Map<string, OptimisticArbitrateTicket>();
  for (const ticket of previous) {
    const key = ticketStorageKey(ticket);
    if (!map.has(key)) map.set(key, ticket);
  }
  for (const ticket of incoming) {
    const key = ticketStorageKey(ticket);
    if (!map.has(key)) map.set(key, ticket);
  }
  return Array.from(map.values());
}

function ticketResolverAddress(ticket: OptimisticArbitrateTicket): Address | null {
  const candidate =
    ticket.resolver ?? ticket.verifyingContract ?? ticket.resolverAddress ?? null;
  return candidate ? parseAddressField(candidate) : null;
}

function parseArbitrationTickets(text: string): OptimisticArbitrateTicket[] {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("empty");
  const tickets: OptimisticArbitrateTicket[] = [];
  const parseChunk = (value: string) => {
    const parsed = parseOptimisticArbitrateTicket(value);
    tickets.push(parsed);
  };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) throw new Error("empty");
      for (const item of parsed) {
        parseChunk(JSON.stringify(item));
      }
      return tickets;
    }
    parseChunk(trimmed);
    return tickets;
  } catch (error) {
    if (error instanceof Error && error.message === "empty") throw error;
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length <= 1) throw new Error("invalid");
    for (const line of lines) {
      parseChunk(line);
    }
    return tickets;
  }
}

function computeClaimableBond(
  proposal: OptimisticProposal | null,
  options: {
    marketResolved: boolean;
    chainNow: bigint | null;
    connected: Address | null;
  },
): bigint {
  if (!proposal || !options.connected) return 0n;
  const account = options.connected.toLowerCase();
  const proposer = (proposal.proposer ?? zeroAddress).toLowerCase();
  const challenger = (proposal.challenger ?? zeroAddress).toLowerCase();
  const now = options.chainNow;

  if (proposal.status === 1) {
    if (account !== proposer || proposal.proposerClaimed) return 0n;
    const finalizable =
      options.marketResolved ||
      (now !== null && now > proposal.challengeDeadline);
    return finalizable ? proposal.bondAmount : 0n;
  }

  if (proposal.status === 2) {
    const refundable =
      options.marketResolved || (now !== null && now > proposal.resolveDeadline);
    if (!refundable) return 0n;
    if (account === proposer) {
      return proposal.proposerClaimed ? 0n : proposal.bondAmount;
    }
    if (challenger !== zeroAddress.toLowerCase() && account === challenger) {
      return proposal.challengerClaimed ? 0n : proposal.bondAmount;
    }
    return 0n;
  }

  if (proposal.status === 3) {
    let proposerShare = 0n;
    let challengerShare = 0n;
    if (proposal.refundBothBonds) {
      proposerShare = proposal.bondAmount;
      challengerShare = proposal.bondAmount;
    } else if (proposal.finalOutcome === proposal.proposedOutcome) {
      proposerShare = proposal.bondAmount * 2n;
    } else {
      challengerShare = proposal.bondAmount * 2n;
    }
    if (account === proposer) {
      return proposal.proposerClaimed ? 0n : proposerShare;
    }
    if (challenger !== zeroAddress.toLowerCase() && account === challenger) {
      return proposal.challengerClaimed ? 0n : challengerShare;
    }
    return 0n;
  }

  return 0n;
}

export function OptimisticBondStudio({
  kind,
  chainId,
  coreAddress,
  resolverAddress,
  marketId,
  marketStatus,
  tokenAddress,
  tokenDecimals,
  tokenSymbol,
  numOutcomes,
  outcomeLabels,
  observationStart,
  expiry,
  resolveDeadline,
  chainNow,
  optimisticConfig,
  marketReadyForProposal = true,
  writeDisabled = false,
  onUpdated,
}: OptimisticBondStudioProps) {
  const { dict } = useI18n();
  const { walletChainId, resolvedDeployment } = useDeploymentOverride();
  const { refreshChainTimestamp } = useChainTimestamp(chainId);
  const { companionUrl, evmPaymasterUrl } = useRuntimeEndpoints();
  const { address, isConnected } = useAccount();
  const { switchChainAsync, isPending: switchingChain } = useSwitchChain();
  const publicClient = usePublicClient({ chainId });
  const { data: walletClient } = useWalletClient();
  const expectedChain = getSupportedChain(chainId);
  const expectedChainName = expectedChain?.name ?? `#${chainId}`;
  const walletChainMismatch = isConnected && walletChainId !== chainId;
  const connectedChainUnsupported =
    isConnected && (walletChainId === null || !getSupportedChain(walletChainId));
  const connectedChainLabel =
    walletChainId !== null
      ? (getSupportedChain(walletChainId)?.name ?? `#${walletChainId}`)
      : isConnected
        ? `#${walletChainId ?? "?"}`
        : `#${chainId}`;
  const connected = address ? parseAddressField(address) : null;

  const [proposalState, setProposalState] = useState<unknown>(null);
  const proposal = useMemo(() => normalizeProposal(proposalState), [proposalState]);
  const [proposalLoading, setProposalLoading] = useState(false);
  const [proposalRefreshKey, setProposalRefreshKey] = useState(0);
  const [proposedOutcome, setProposedOutcome] = useState(1);
  const [useNativeEth, setUseNativeEth] = useState(false);
  const [rulingOutcome, setRulingOutcome] = useState(1);
  const [refundBothBonds, setRefundBothBonds] = useState(false);
  const [arbiterTickets, setArbiterTickets] = useState<OptimisticArbitrateTicket[]>([]);
  const [lastSignedTicket, setLastSignedTicket] = useState<OptimisticArbitrateTicket | null>(
    null,
  );
  const [pastedTickets, setPastedTickets] = useState("");
  const [ticketImportError, setTicketImportError] = useState<string | null>(null);
  const [signingTicket, setSigningTicket] = useState(false);
  const [erc6492Warning, setErc6492Warning] = useState(false);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [stakedBySigner, setStakedBySigner] = useState<
    Record<string, boolean | "unknown">
  >({});
  const [checkingStakes, setCheckingStakes] = useState(false);
  const [stakeCheckNonce, setStakeCheckNonce] = useState(0);
  const [relayError, setRelayError] = useState<string | null>(null);
  const [relayMessage, setRelayMessage] = useState<string | null>(null);
  const [lastClaimPayout, setLastClaimPayout] = useState<bigint | null>(null);
  const [unwrapNativeEth, setUnwrapNativeEth] = useState(false);
  const [claimRecipientState, dispatchClaimRecipient] = useReducer(
    reduceRecipientState,
    connected,
    createClaimRecipientState,
  );

  const claimRecipient = claimRecipientState.recipient;
  const claimRecipientAddress = parseAddressField(claimRecipient);
  const claimRecipientError =
    claimRecipient.trim() !== "" && !claimRecipientAddress ? dict.common.invalidInput : null;

  const bondTokenAddress: Address =
    proposal && proposal.token !== zeroAddress ? proposal.token : tokenAddress;
  const tokenInfo = useTokenInfo(
    bondTokenAddress,
    connected ?? undefined,
    resolverAddress,
    chainId,
  );
  const supportedTokens = useContractSupportedEvmTokens(
    chainId,
    coreAddress,
    resolvedDeployment,
  );
  const weth9Address =
    supportedTokens.weth ?? getCanonicalWeth9Address(chainId, resolvedDeployment);
  const nativeRouterAddress = resolvedDeployment.contracts?.nativeRouter ?? null;
  const nativeRouterVerified = useNativeRouterBinding({
    publicClient,
    routerAddress: nativeRouterAddress,
    weth9Address,
    targetKind: "optimistic",
    targetAddress: resolverAddress,
  });
  const marketKind = kind === "core" ? 1 : kind === "pool" ? 2 : 3;
  const stakeAbi =
    kind === "core" ? OpenBetCoreABI : kind === "pool" ? OpenBetPoolABI : OpenBetOrderABI;
  const pendingBatchByActionRef = useRef<Record<string, string>>({});
  const weth9TokenForPropose = Boolean(
    weth9Address && tokenAddress.toLowerCase() === weth9Address.toLowerCase(),
  );
  const weth9TokenForBond = Boolean(
    weth9Address && bondTokenAddress.toLowerCase() === weth9Address.toLowerCase(),
  );
  const decimals = tokenDecimals ?? tokenInfo.decimals;

  const outcomeLabel = (outcome: number): string => {
    if (outcome === 0) return dict.core.outcomeLabels.VOID;
    return (
      outcomeLabels[outcome] ??
      formatTemplate(dict.pool.outcomeLabel, { index: outcome })
    );
  };

  const formatBond = (amount: bigint): string => {
    if (decimals !== null) {
      return `${formatTokenAmount(amount, decimals)} ${tokenSymbol}`.trim();
    }
    return amount.toString();
  };

  const isMarketResolved = marketStatus === "RESOLVED";
  const isMarketUnresolved =
    kind === "core" ? marketStatus === "LOCKED" : marketStatus === "OPEN";
  const rawStatus = proposal?.status ?? 0;

  let displayStatus:
    | "NONE"
    | "PROPOSED"
    | "CHALLENGED"
    | "ARBITRATED"
    | "FINALIZED"
    | "DEADLOCKED" = "NONE";
  if (
    rawStatus === 2 &&
    (isMarketResolved || (chainNow !== null && chainNow > resolveDeadline))
  ) {
    displayStatus = "DEADLOCKED";
  } else if (isMarketResolved && (rawStatus === 1 || rawStatus === 3)) {
    displayStatus = "FINALIZED";
  } else if (rawStatus === 1) {
    displayStatus = "PROPOSED";
  } else if (rawStatus === 2) {
    displayStatus = "CHALLENGED";
  } else if (rawStatus === 3) {
    displayStatus = "ARBITRATED";
  }

  const statusLabel = dict.resolvers.optimisticBond.status[displayStatus];
  const proposalBondAmount = proposal?.bondAmount ?? optimisticConfig.bondAmount;

  const claimableBond = useMemo(
    () =>
      computeClaimableBond(proposal, {
        marketResolved: isMarketResolved,
        chainNow,
        connected,
      }),
    [proposal, isMarketResolved, chainNow, connected],
  );

  const unwrapAmount =
    tokenInfo.balance !== null && tokenInfo.balance > 0n
      ? tokenInfo.balance
      : (lastClaimPayout ?? 0n);
  const canUnwrapBond =
    rawStatus !== 0 &&
    canUnwrapWethClaim({
      chainId,
      tokenAddress: bondTokenAddress,
      connectedAddress: connected,
      recipientAddress: claimRecipientAddress,
      weth9Address,
      resolvedDeployment,
    }) &&
    unwrapAmount > 0n;

  useEffect(() => {
    dispatchClaimRecipient({ type: "account-changed", connected });
  }, [connected]);

  useEffect(() => {
    let cancelled = false;
    const client = publicClient as unknown as {
      readContract?: (args: Record<string, unknown>) => Promise<unknown>;
    } | null;
    if (!client || typeof client.readContract !== "function") {
      setProposalState(null);
      setProposalLoading(false);
      return;
    }
    const readContract = client.readContract.bind(client);
    setProposalLoading(true);
    void (async () => {
      try {
        const raw = await readContract({
          address: resolverAddress,
          abi: OptimisticBondResolverABI,
          functionName: "getProposal",
          args: [coreAddress, marketId],
        });
        if (cancelled) return;
        const normalized = normalizeProposal(raw);
        setProposalState(normalized && normalized.status !== 0 ? normalized : null);
      } catch {
        if (!cancelled) setProposalState(null);
      } finally {
        if (!cancelled) setProposalLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [publicClient, resolverAddress, coreAddress, marketId, proposalRefreshKey]);

  const uniqueArbiterSigners = useMemo(() => {
    const map = new Map<string, Address>();
    for (const ticket of arbiterTickets) {
      map.set(ticket.signer.toLowerCase(), ticket.signer);
    }
    return Array.from(map.values());
  }, [arbiterTickets]);

  useEffect(() => {
    let cancelled = false;
    const client = publicClient as unknown as {
      readContract?: (args: Record<string, unknown>) => Promise<unknown>;
    } | null;
    if (!client || typeof client.readContract !== "function" || uniqueArbiterSigners.length === 0) {
      setStakedBySigner({});
      setCheckingStakes(false);
      return;
    }
    const readContract = client.readContract.bind(client);
    setStakedBySigner({});
    setCheckingStakes(true);
    void (async () => {
      const next: Record<string, boolean | "unknown"> = {};
      await Promise.all(
        uniqueArbiterSigners.map(async (signer) => {
          try {
            const staked = await readContract({
              address: coreAddress,
              abi: stakeAbi,
              functionName: "hasStake",
              args: [marketId, signer],
            });
            next[signer.toLowerCase()] = Boolean(staked);
          } catch {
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
  }, [
    publicClient,
    uniqueArbiterSigners,
    kind,
    coreAddress,
    marketId,
    stakeCheckNonce,
  ]);

  const stakedArbiterSet = useMemo(() => {
    const set = new Set<string>();
    for (const [signer, status] of Object.entries(stakedBySigner)) {
      if (status === true || status === "unknown") set.add(signer);
    }
    return set;
  }, [stakedBySigner]);

  const stakeCheckError =
    optimisticConfig.forbidStakedArbiter &&
    Object.values(stakedBySigner).some((status) => status === "unknown");

  const arbitrateProof = useMemo(() => {
    const bySigner = new Map<string, OptimisticArbitrateTicket>();
    for (const ticket of arbiterTickets) {
      if (ticket.chainId !== chainId) continue;
      if (ticket.rulingOutcome !== rulingOutcome) continue;
      if (ticket.refundBothBonds !== refundBothBonds) continue;
      const resolver = ticketResolverAddress(ticket);
      if (!resolver || resolver.toLowerCase() !== resolverAddress.toLowerCase()) continue;
      if (ticket.core.toLowerCase() !== coreAddress.toLowerCase()) continue;
      if (ticket.marketId !== marketId.toString()) continue;
      if (!parseSignatureHex(ticket.signature)) continue;
      const key = ticket.signer.toLowerCase();
      if (!bySigner.has(key)) bySigner.set(key, ticket);
    }
    const signers: Address[] = [];
    const signatures: Hex[] = [];
    for (const arbiter of optimisticConfig.arbiters) {
      const key = arbiter.toLowerCase();
      if (optimisticConfig.forbidStakedArbiter && stakedArbiterSet.has(key)) continue;
      const ticket = bySigner.get(key);
      if (!ticket) continue;
      signers.push(arbiter);
      signatures.push(ticket.signature);
      if (signers.length === optimisticConfig.arbiterThreshold) break;
    }
    if (signers.length < optimisticConfig.arbiterThreshold) return null;
    return { signers, signatures };
  }, [
    arbiterTickets,
    chainId,
    rulingOutcome,
    refundBothBonds,
    resolverAddress,
    coreAddress,
    marketId,
    optimisticConfig,
    stakedArbiterSet,
  ]);

  const walletRequest = useMemo(() => {
    if (!walletClient) return undefined;
    const request = (walletClient as unknown as { request?: Eip1193RequestFn }).request;
    return typeof request === "function" ? request : undefined;
  }, [walletClient]);

  const refreshStudio = async () => {
    setProposalRefreshKey((value) => value + 1);
    tokenInfo.refresh();
    await refreshChainTimestamp();
    await onUpdated();
  };

  const executeBundle = async (calls: readonly PlannedEvmCall[], actionKey = "default") => {
    if (!connected || !walletClient || !publicClient) {
      throw new Error(dict.wallet.connect);
    }
    const callFingerprint = `${chainId}:${connected.toLowerCase()}:${calls
      .map((c) => `${c.to.toLowerCase()}:${c.data ?? "0x"}:${String(c.value ?? "0")}`)
      .join("|")}`;
    const scopedKey = `${actionKey}::${callFingerprint}`;
    const existingBatchId = pendingBatchByActionRef.current[scopedKey];
    let activeBatchId: string | null = existingBatchId ?? null;
    try {
      if (existingBatchId) {
        await waitForEvmBatchConfirmation({
          request: walletRequest,
          batchId: existingBatchId,
          publicClient,
          requireReceipts: true,
        });
      } else {
        const result = await executeEvmBatchOrSequential({
          chainId,
          calls,
          request: walletRequest,
          address: connected,
          paymasterUrl: evmPaymasterUrl,
          sendSequentialCall: async (call) => {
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
            request: walletRequest,
            batchId: result.batchId,
            publicClient,
            requireReceipts: true,
          });
        }
      }
      pendingBatchByActionRef.current = {};
    } catch (error) {
      if (error instanceof EvmBatchPendingTimeoutError && activeBatchId) {
        pendingBatchByActionRef.current[scopedKey] = activeBatchId;
      } else {
        delete pendingBatchByActionRef.current[scopedKey];
      }
      throw error;
    }
  };

  const buildFundingCalls = (requiredStake: bigint): PlannedEvmCall[] => {
    if (!connected) return [];
    const nativeWrap = useNativeEth && weth9TokenForBond;
    const calls = planEvmFundingCalls({
      requiredStake,
      currentAllowance: tokenInfo.allowance ?? 0n,
      spender: resolverAddress,
      useNativeEth: nativeWrap,
      currentWethBalance: tokenInfo.balance ?? 0n,
      tokenAddress: bondTokenAddress,
      weth9Address: weth9Address ?? undefined,
      chainId,
      resolvedDeployment,
    });
    return calls.map((call) => ({
      to: call.to,
      data: call.data,
      ...(call.value !== undefined ? { value: call.value } : {}),
    }));
  };

  const handleSwitchNetwork = async () => {
    try {
      await switchChainAsync({ chainId });
    } catch {
      // Keep the studio gated; the wallet surfaces any chain-switch rejection.
    }
  };

  const isConnectedArbiter = Boolean(
    connected &&
      optimisticConfig.arbiters.some(
        (arbiter) => arbiter.toLowerCase() === connected.toLowerCase(),
      ),
  );

  const handleSignTicket = async () => {
    setActionError(null);
    setErc6492Warning(false);
    if (!connected) {
      setActionError(dict.wallet.connect);
      return;
    }
    if (!walletClient || !publicClient) {
      setActionError(dict.wallet.connect);
      return;
    }
    if (!isConnectedArbiter) {
      setActionError(formatTemplate(dict.errors.NotAnArbiter, { signer: connected }));
      return;
    }
    setSigningTicket(true);
    try {
      const typed = buildArbitrateDisputeTypedData({
        chainId,
        verifyingContract: resolverAddress,
        core: coreAddress,
        marketId,
        rulingOutcome,
        refundBothBonds,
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
      const candidate: OptimisticArbitrateTicket = {
        ticketKind: "evm-optimistic-arbitrate",
        chainId,
        resolver: resolverAddress,
        core: coreAddress,
        marketId: marketId.toString(),
        rulingOutcome,
        refundBothBonds,
        signer: connected,
        signature: inspected.unwrappedSignature,
      };
      const verification = await verifyOptimisticArbitrateSignature({
        publicClient,
        ticket: candidate,
      });
      if (verification.undeployedErc6492) {
        setErc6492Warning(true);
        return;
      }
      if (!verification.valid) {
        throw new Error("invalid-sig");
      }
      const verified: OptimisticArbitrateTicket = {
        ...candidate,
        signature: verification.unwrappedSignature,
      };
      setLastSignedTicket(verified);
      setArbiterTickets((previous) => mergeTickets(previous, [verified]));
    } catch (error) {
      setActionError(decodeOpenBetError(error, kind, dict));
    } finally {
      setSigningTicket(false);
    }
  };

  const verifyTicketForMarket = async (
    ticket: OptimisticArbitrateTicket,
  ): Promise<OptimisticArbitrateTicket> => {
    if (!publicClient) throw new Error("missing-client");
    if (ticket.chainId !== chainId) throw new Error("wrong-chain");
    const resolver = ticketResolverAddress(ticket);
    if (!resolver || resolver.toLowerCase() !== resolverAddress.toLowerCase()) {
      throw new Error("wrong-resolver");
    }
    if (ticket.core.toLowerCase() !== coreAddress.toLowerCase()) throw new Error("wrong-core");
    if (ticket.marketId !== marketId.toString()) throw new Error("wrong-market");
    if (!Number.isInteger(ticket.rulingOutcome) || ticket.rulingOutcome < 0 || ticket.rulingOutcome > numOutcomes) {
      throw new Error("wrong-outcome");
    }
    const authorized = optimisticConfig.arbiters.some(
      (arbiter) => arbiter.toLowerCase() === ticket.signer.toLowerCase(),
    );
    if (!authorized) {
      throw new Error(formatTemplate(dict.errors.NotAnArbiter, { signer: ticket.signer }));
    }
    if (optimisticConfig.forbidStakedArbiter) {
      if (stakedArbiterSet.has(ticket.signer.toLowerCase())) {
        throw new Error(formatTemplate(dict.errors.StakedArbiterForbidden, { signer: ticket.signer }));
      }
      if (typeof publicClient.readContract === "function") {
        try {
          const staked = Boolean(
            await publicClient.readContract({
              address: coreAddress,
              abi: stakeAbi,
              functionName: "hasStake",
              args: [marketId, ticket.signer],
            }),
          );
          if (staked) {
            throw new Error(formatTemplate(dict.errors.StakedArbiterForbidden, { signer: ticket.signer }));
          }
        } catch (stakeError) {
          if (stakeError instanceof Error && stakeError.message.includes(ticket.signer)) {
            throw stakeError;
          }
        }
      }
    }
    if (!parseSignatureHex(ticket.signature)) throw new Error("invalid-sig");
    const verification = await verifyOptimisticArbitrateSignature({
      publicClient,
      ticket,
    });
    if (verification.undeployedErc6492) {
      throw new Error("undeployed-erc6492");
    }
    if (!verification.valid) throw new Error("invalid-sig");
    return { ...ticket, signature: verification.unwrappedSignature };
  };

  const handleImportTickets = async () => {
    setTicketImportError(null);
    setErc6492Warning(false);
    try {
      const parsed = parseArbitrationTickets(pastedTickets);
      const verified: OptimisticArbitrateTicket[] = [];
      for (const ticket of parsed) {
        try {
          verified.push(await verifyTicketForMarket(ticket));
        } catch (error) {
          if (error instanceof Error && error.message === "undeployed-erc6492") {
            setErc6492Warning(true);
          }
          throw error;
        }
      }
      setArbiterTickets((previous) => mergeTickets(previous, verified));
      setPastedTickets("");
    } catch {
      setTicketImportError(dict.resolvers.optimisticBond.invalidTicket);
    }
  };

  const publishableTicket = useMemo(() => {
    if (!connected) return null;
    const current = connected.toLowerCase();
    if (lastSignedTicket && lastSignedTicket.signer.toLowerCase() === current) {
      return lastSignedTicket;
    }
    const matching = arbiterTickets.filter(
      (ticket) => ticket.signer.toLowerCase() === current,
    );
    return matching.length > 0 ? matching[matching.length - 1] : null;
  }, [connected, lastSignedTicket, arbiterTickets]);

  const handlePublishTicket = async () => {
    setRelayError(null);
    setRelayMessage(null);
    if (!companionUrl || !publishableTicket) return;
    setPendingAction("relay-publish");
    try {
      const rawTicket = serializeOptimisticArbitrateTicket(publishableTicket);
      const ok = await publishTicketToRelay({
        companionUrl,
        ticketKind: "evm-optimistic-arbitrate",
        marketKey: buildEvmTicketMarketKey(chainId, coreAddress, marketId),
        rawTicket,
      });
      if (!ok) throw new Error("relay-rejected");
      setRelayMessage(formatTemplate(dict.v11.relaySyncedCount, { count: 1 }));
    } catch (error) {
      setRelayError(decodeOpenBetError(error, kind, dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleFetchTickets = async () => {
    setRelayError(null);
    setRelayMessage(null);
    if (!companionUrl || !publicClient) return;
    setPendingAction("relay-fetch");
    try {
      const verifiedByRaw = new Map<string, OptimisticArbitrateTicket>();
      const raws = await fetchTicketsFromRelay({
        companionUrl,
        ticketKind: "evm-optimistic-arbitrate",
        marketKey: buildEvmTicketMarketKey(chainId, coreAddress, marketId),
        verifyTicket: async (rawTicket) => {
          try {
            const parsed = parseOptimisticArbitrateTicket(rawTicket);
            const verified = await verifyTicketForMarket(parsed);
            verifiedByRaw.set(rawTicket, verified);
            return true;
          } catch {
            return false;
          }
        },
      });
      const incoming: OptimisticArbitrateTicket[] = [];
      for (const rawTicket of raws) {
        const verified = verifiedByRaw.get(rawTicket);
        if (verified) incoming.push(verified);
      }
      setArbiterTickets((previous) => mergeTickets(previous, incoming));
      setRelayMessage(
        formatTemplate(dict.v11.relaySyncedCount, { count: incoming.length }),
      );
    } catch (error) {
      setRelayError(decodeOpenBetError(error, kind, dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handlePropose = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient) {
      setActionError(dict.wallet.connect);
      return;
    }
    if (!isMarketUnresolved || rawStatus !== 0 || writeDisabled || walletChainMismatch) {
      return;
    }
    if (
      chainNow === null ||
      (!optimisticConfig.allowEarlyPropose && chainNow < expiry) ||
      chainNow < observationStart ||
      chainNow + optimisticConfig.challengeWindow + optimisticConfig.settlementBuffer >
        resolveDeadline
    ) {
      return;
    }
    setPendingAction("propose");
    try {
      const actionData = encodeFunctionData({
        abi: OptimisticBondResolverABI,
        functionName: "proposeOutcome",
        args: [coreAddress, marketKind, marketId, proposedOutcome],
      });
      const routerBound = await checkNativeRouterBinding({
        publicClient,
        routerAddress: nativeRouterAddress,
        weth9Address,
        targetKind: "optimistic",
        targetAddress: resolverAddress,
      });
      let routed = false;
      if (
        useNativeEth &&
        weth9TokenForPropose &&
        nativeRouterAddress &&
        routerBound
      ) {
        const call = buildNativeRouterEthDepositCall({
          routerAddress: nativeRouterAddress,
          entrypoint: "proposeOutcomeWithEth",
          core: coreAddress,
          marketKind,
          marketId,
          proposedOutcome,
          bondAmount: optimisticConfig.bondAmount,
        });
        await sendPlannedCall({
          walletClient,
          publicClient,
          account: connected,
          call,
        });
        routed = true;
      } else if (
        !useNativeEth &&
        nativeRouterAddress &&
        routerBound &&
        (tokenInfo.allowance ?? 0n) < optimisticConfig.bondAmount
      ) {
        const permit = await signEip2612Permit({
          publicClient,
          walletClient,
          chainId,
          tokenAddress,
          owner: connected,
          spender: nativeRouterAddress,
          value: optimisticConfig.bondAmount,
          deadline: getPermitDeadline(chainNow),
        });
        if (permit) {
          const call = buildNativeRouterPermitDepositCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "proposeOutcomeWithPermit",
            core: coreAddress,
            marketKind,
            marketId,
            proposedOutcome,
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
        const funding = buildFundingCalls(optimisticConfig.bondAmount);
        const calls: PlannedEvmCall[] = [
          ...funding,
          { to: resolverAddress, data: actionData },
        ];
        await executeBundle(calls, `propose:${coreAddress}:${marketId.toString()}`);
      }
      await refreshStudio();
    } catch (error) {
      setActionError(decodeOpenBetError(error, kind, dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleChallenge = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient) {
      setActionError(dict.wallet.connect);
      return;
    }
    if (!proposal || rawStatus !== 1) return;
    if (
      !isMarketUnresolved ||
      chainNow === null ||
      chainNow > proposal.challengeDeadline ||
      sameAddress(connected, proposal.proposer) ||
      writeDisabled ||
      walletChainMismatch
    ) {
      return;
    }
    setPendingAction("challenge");
    try {
      const actionData = encodeFunctionData({
        abi: OptimisticBondResolverABI,
        functionName: "challengeOutcome",
        args: [coreAddress, marketId],
      });
      const routerBound = await checkNativeRouterBinding({
        publicClient,
        routerAddress: nativeRouterAddress,
        weth9Address,
        targetKind: "optimistic",
        targetAddress: resolverAddress,
      });
      let routed = false;
      if (useNativeEth && weth9TokenForBond && nativeRouterAddress && routerBound) {
        const call = buildNativeRouterEthDepositCall({
          routerAddress: nativeRouterAddress,
          entrypoint: "challengeWithEth",
          core: coreAddress,
          marketId,
          value: proposal.bondAmount,
        });
        await sendPlannedCall({
          walletClient,
          publicClient,
          account: connected,
          call,
        });
        routed = true;
      } else if (
        !useNativeEth &&
        nativeRouterAddress &&
        routerBound &&
        (tokenInfo.allowance ?? 0n) < proposal.bondAmount
      ) {
        const permit = await signEip2612Permit({
          publicClient,
          walletClient,
          chainId,
          tokenAddress: bondTokenAddress,
          owner: connected,
          spender: nativeRouterAddress,
          value: proposal.bondAmount,
          deadline: getPermitDeadline(chainNow),
        });
        if (permit) {
          const call = buildNativeRouterPermitDepositCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "challengeWithPermit",
            core: coreAddress,
            marketId,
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
        const funding = buildFundingCalls(proposal.bondAmount);
        const calls: PlannedEvmCall[] = [
          ...funding,
          { to: resolverAddress, data: actionData },
        ];
        await executeBundle(calls, `challenge:${coreAddress}:${marketId.toString()}`);
      }
      await refreshStudio();
    } catch (error) {
      setActionError(decodeOpenBetError(error, kind, dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleArbitrate = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient) {
      setActionError(dict.wallet.connect);
      return;
    }
    if (
      rawStatus !== 2 ||
      !isMarketUnresolved ||
      chainNow === null ||
      chainNow > resolveDeadline ||
      !arbitrateProof ||
      writeDisabled ||
      walletChainMismatch
    ) {
      return;
    }
    setPendingAction("arbitrate");
    try {
      const hash = await simulateAndWriteContract(publicClient, walletClient, {
        account: connected,
        address: resolverAddress,
        abi: OptimisticBondResolverABI,
        functionName: "arbitrateDispute",
        args: [
          coreAddress,
          marketId,
          rulingOutcome,
          refundBothBonds,
          arbitrateProof.signers,
          arbitrateProof.signatures,
        ],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshStudio();
    } catch (error) {
      setActionError(decodeOpenBetError(error, kind, dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleFinalize = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient) {
      setActionError(dict.wallet.connect);
      return;
    }
    if (!isMarketUnresolved || chainNow === null || chainNow > resolveDeadline) {
      return;
    }
    const finalizable =
      rawStatus === 3 ||
      (rawStatus === 1 && proposal !== null && chainNow > proposal.challengeDeadline);
    if (!finalizable || writeDisabled || walletChainMismatch) return;
    setPendingAction("finalize");
    try {
      const hash =
        kind === "core"
          ? await simulateAndWriteContract(publicClient, walletClient, {
              account: connected,
              address: coreAddress,
              abi: OpenBetCoreABI,
              functionName: "resolve",
              args: [marketId, "0x"],
            })
          : kind === "pool"
            ? await simulateAndWriteContract(publicClient, walletClient, {
                account: connected,
                address: coreAddress,
                abi: OpenBetPoolABI,
                functionName: "resolve",
                args: [marketId, "0x"],
              })
            : await simulateAndWriteContract(publicClient, walletClient, {
                account: connected,
                address: coreAddress,
                abi: OpenBetOrderABI,
                functionName: "resolve",
                args: [marketId, "0x"],
              });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshStudio();
      setActionSuccess(
        kind === "core"
          ? dict.core.resolve.success
          : kind === "pool"
            ? dict.pool.resolve.success
            : dict.order.resolveSuccess,
      );
    } catch (error) {
      setActionError(decodeOpenBetError(error, kind, dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleClaimBond = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || !claimRecipientAddress) return;
    if (
      rawStatus === 0 ||
      claimableBond <= 0n ||
      writeDisabled ||
      walletChainMismatch ||
      pendingAction !== null
    ) {
      return;
    }
    const payoutPreview = claimableBond;
    setPendingAction("claim-bond");
    try {
      let routed = false;
      if (unwrapNativeEth && weth9TokenForBond && nativeRouterAddress) {
        const routerBound = await checkNativeRouterBinding({
          publicClient,
          routerAddress: nativeRouterAddress,
          weth9Address,
          targetKind: "optimistic",
          targetAddress: resolverAddress,
        });
        if (routerBound) {
          const call = buildNativeRouterEthUnwrapCall({
            routerAddress: nativeRouterAddress,
            entrypoint: "claimOptimisticBondWithEth",
            core: coreAddress,
            marketId,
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
          address: resolverAddress,
          abi: OptimisticBondResolverABI,
          functionName: "claimBond",
          args: [coreAddress, marketId, claimRecipientAddress],
        });
        await waitForSuccessfulReceipt(publicClient, hash);
      }
      setLastClaimPayout(payoutPreview);
      await refreshStudio();
    } catch (error) {
      setActionError(decodeOpenBetError(error, kind, dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handleUnwrapWeth = async () => {
    setActionError(null);
    setActionSuccess(null);
    if (!connected || !walletClient || !publicClient || unwrapAmount <= 0n) return;
    if (!canUnwrapBond || pendingAction !== null) return;
    setPendingAction("unwrap-bond");
    try {
      const hash = await simulateAndWriteContract(publicClient, walletClient, {
        account: connected,
        address: bondTokenAddress,
        abi: WETH9_WITHDRAW_ABI,
        functionName: "withdraw",
        args: [unwrapAmount],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      await refreshStudio();
    } catch (error) {
      setActionError(decodeOpenBetError(error, kind, dict));
    } finally {
      setPendingAction(null);
    }
  };

  const canPropose =
    rawStatus === 0 &&
    isMarketUnresolved &&
    connected !== null &&
    walletClient !== undefined &&
    publicClient !== undefined &&
    chainNow !== null &&
    !writeDisabled &&
    !walletChainMismatch &&
    pendingAction === null &&
    (optimisticConfig.allowEarlyPropose || chainNow >= expiry) &&
    chainNow >= observationStart &&
    marketReadyForProposal &&
    chainNow + optimisticConfig.challengeWindow + optimisticConfig.settlementBuffer <=
      resolveDeadline;

  const canChallenge =
    rawStatus === 1 &&
    proposal !== null &&
    isMarketUnresolved &&
    connected !== null &&
    walletClient !== undefined &&
    publicClient !== undefined &&
    chainNow !== null &&
    chainNow <= proposal.challengeDeadline &&
    !sameAddress(connected, proposal.proposer) &&
    !writeDisabled &&
    !walletChainMismatch &&
    pendingAction === null;

  const canArbitrate =
    rawStatus === 2 &&
    proposal !== null &&
    isMarketUnresolved &&
    connected !== null &&
    walletClient !== undefined &&
    publicClient !== undefined &&
    chainNow !== null &&
    chainNow <= resolveDeadline &&
    arbitrateProof !== null &&
    !writeDisabled &&
    !walletChainMismatch &&
    pendingAction === null &&
    !signingTicket &&
    !(optimisticConfig.forbidStakedArbiter && (checkingStakes || stakeCheckError));

  const canFinalize =
    rawStatus !== 0 &&
    proposal !== null &&
    isMarketUnresolved &&
    connected !== null &&
    walletClient !== undefined &&
    publicClient !== undefined &&
    chainNow !== null &&
    chainNow <= resolveDeadline &&
    !writeDisabled &&
    !walletChainMismatch &&
    pendingAction === null &&
    (rawStatus === 3 || (rawStatus === 1 && chainNow > proposal.challengeDeadline));

  const canClaimBond =
    rawStatus !== 0 &&
    proposal !== null &&
    connected !== null &&
    walletClient !== undefined &&
    publicClient !== undefined &&
    claimableBond > 0n &&
    claimRecipientAddress !== null &&
    !writeDisabled &&
    !walletChainMismatch &&
    pendingAction === null &&
    !proposalLoading;

  const signedTicketJson = useMemo(() => {
    if (!lastSignedTicket) return null;
    try {
      return serializeOptimisticArbitrateTicket(lastSignedTicket);
    } catch {
      return null;
    }
  }, [lastSignedTicket]);

  const visibleStakedHints = arbiterTickets
    .map((ticket) => ticket.signer)
    .filter(
      (signer, index, array) =>
        optimisticConfig.forbidStakedArbiter &&
        stakedBySigner[signer.toLowerCase()] === true &&
        array.findIndex((other) => other.toLowerCase() === signer.toLowerCase()) === index,
    );

  return (
    <Card
      title={dict.resolvers.optimisticBond.title}
      description={dict.resolvers.optimisticBond.description}
      badge={
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone={DISPLAY_STATUS_TONE[displayStatus]}>{statusLabel}</StatusPill>
          {nativeRouterVerified ? (
            <StatusPill>{dict.nativeRouter.oneTxBadge}</StatusPill>
          ) : null}
        </div>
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

        {rawStatus === 1 && proposal && chainNow !== null ? (
          <ChallengeCountdownBanner
            variant="optimistic"
            now={chainNow}
            proposalStatus={proposal.status}
            proposedOutcome={proposal.proposedOutcome}
            proposedOutcomeLabel={outcomeLabel(proposal.proposedOutcome)}
            proposer={proposal.proposer}
            challengeDeadline={proposal.challengeDeadline}
            actionHref="#resolve"
          />
        ) : null}

        {actionError ? <InlineAlert tone="strong">{actionError}</InlineAlert> : null}
        {actionSuccess ? <InlineAlert tone="success">{actionSuccess}</InlineAlert> : null}

        <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {[
            {
              label: dict.resolvers.optimisticBond.bondAmount,
              value: formatBond(proposalBondAmount),
            },
            {
              label: dict.resolvers.optimisticBond.arbiterThreshold,
              value: `${optimisticConfig.arbiterThreshold} / ${optimisticConfig.arbiters.length}`,
            },
            {
              label: dict.resolvers.optimisticBond.challengeWindow,
              value: optimisticConfig.challengeWindow.toString(),
            },
            {
              label: dict.resolvers.optimisticBond.settlementBuffer,
              value: optimisticConfig.settlementBuffer.toString(),
            },
          ].map((tile) => (
            <div key={tile.label} className="min-w-0 rounded-xl bg-[var(--surface)] px-3.5 py-3">
              <dt className="text-xs text-[var(--muted)]">{tile.label}</dt>
              <dd className="mt-1 break-all font-mono-tabular text-sm font-semibold">
                {tile.value}
              </dd>
            </div>
          ))}
        </dl>

        {proposal ? (
          <dl>
            <DataRow label={dict.resolvers.optimisticBond.proposedOutcomeLabel}>
              {`${proposal.proposedOutcome} · ${outcomeLabel(proposal.proposedOutcome)}`}
            </DataRow>
            <DataRow label={dict.core.makerLabel}>{proposal.proposer}</DataRow>
            {proposal.challenger !== zeroAddress ? (
              <DataRow label={dict.core.takerLabel}>{proposal.challenger}</DataRow>
            ) : null}
            <DataRow label={dict.common.deadline}>
              {`${formatUtcTimestamp(proposal.challengeDeadline)} · ${proposal.challengeDeadline.toString()}`}
            </DataRow>
          </dl>
        ) : null}

        {rawStatus === 0 && isMarketUnresolved ? (
          <div className={STUDIO_SECTION_CLASS}>
            <h3 className="text-base font-semibold tracking-tight">
              {dict.resolvers.optimisticBond.proposeAction}
            </h3>
            <Field label={dict.resolvers.optimisticBond.proposedOutcomeLabel}>
              <select
                value={proposedOutcome}
                onChange={(event) => setProposedOutcome(Number(event.target.value))}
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
            {weth9TokenForPropose ? (
              <ToggleCard
                label={dict.v11.useNativeEthLabel}
                checked={useNativeEth}
                onChange={setUseNativeEth}
              />
            ) : null}
            {!optimisticConfig.allowEarlyPropose &&
            chainNow !== null &&
            chainNow < expiry ? (
              <InlineAlert tone="warn">{dict.errors.EarlyProposeNotAllowed}</InlineAlert>
            ) : null}
            {kind !== "core" && chainNow !== null && chainNow < observationStart ? (
              <InlineAlert tone="warn">
                {kind === "order"
                  ? dict.errors.FillingNotClosed
                  : dict.errors.BettingNotClosed}
              </InlineAlert>
            ) : null}
            {kind === "order" && !marketReadyForProposal ? (
              <InlineAlert tone="warn">{dict.errors.OrderUnmatched}</InlineAlert>
            ) : null}
            {chainNow !== null &&
            chainNow + optimisticConfig.challengeWindow + optimisticConfig.settlementBuffer >
              resolveDeadline ? (
              <InlineAlert tone="warn">{dict.errors.ProposalWindowClosed}</InlineAlert>
            ) : null}
            <button
              type="button"
              onClick={() => void handlePropose()}
              disabled={!canPropose}
              className={PRIMARY_BUTTON_CLASS}
            >
              {pendingAction === "propose" ? <Spinner /> : null}
              {dict.resolvers.optimisticBond.proposeAction}
            </button>
          </div>
        ) : null}

        {rawStatus === 1 && proposal && isMarketUnresolved ? (
          <div className={STUDIO_SECTION_CLASS}>
            <h3 className="text-base font-semibold tracking-tight">
              {dict.resolvers.optimisticBond.challengeAction}
            </h3>
            {weth9TokenForBond ? (
              <ToggleCard
                label={dict.v11.useNativeEthLabel}
                checked={useNativeEth}
                onChange={setUseNativeEth}
              />
            ) : null}
            {connected && sameAddress(connected, proposal.proposer) ? (
              <InlineAlert tone="plain">{dict.errors.SelfChallengeForbidden}</InlineAlert>
            ) : null}
            {chainNow !== null && chainNow > proposal.challengeDeadline ? (
              <InlineAlert tone="warn">{dict.errors.ChallengeWindowClosed}</InlineAlert>
            ) : null}
            <button
              type="button"
              onClick={() => void handleChallenge()}
              disabled={!canChallenge}
              className={PRIMARY_BUTTON_CLASS}
            >
              {pendingAction === "challenge" ? <Spinner /> : null}
              {dict.resolvers.optimisticBond.challengeAction}
            </button>
          </div>
        ) : null}

        {rawStatus === 2 &&
        proposal &&
        isMarketUnresolved &&
        chainNow !== null &&
        chainNow <= resolveDeadline ? (
          <div className={STUDIO_SECTION_CLASS}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold tracking-tight">
                {dict.resolvers.optimisticBond.arbitrateAction}
              </h3>
              <StatusPill>
                {`${optimisticConfig.arbiterThreshold}/${optimisticConfig.arbiters.length}`}
              </StatusPill>
            </div>

            <div className="grid items-end gap-4 sm:grid-cols-2">
              <Field label={dict.resolvers.optimisticBond.rulingOutcomeLabel}>
                <select
                  value={rulingOutcome}
                  onChange={(event) => setRulingOutcome(Number(event.target.value))}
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
              <ToggleCard
                label={dict.resolvers.optimisticBond.refundBothBondsLabel}
                checked={refundBothBonds}
                onChange={setRefundBothBonds}
              />
            </div>

            <div className="space-y-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleSignTicket()}
                  disabled={signingTicket || !connected || !isConnectedArbiter || pendingAction !== null}
                  className={PRIMARY_BUTTON_CLASS}
                >
                  {signingTicket ? <Spinner /> : null}
                  {`${dict.resolvers.optimisticBond.ticketLabel} · ${dict.common.submit}`}
                </button>
                {connected && !isConnectedArbiter ? (
                  <p className="text-xs">
                    {formatTemplate(dict.errors.NotAnArbiter, { signer: connected })}
                  </p>
                ) : null}
              </div>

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
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-medium text-[var(--muted)]">
                      {dict.resolvers.optimisticBond.ticketLabel}
                    </p>
                    <CopyButton
                      value={signedTicketJson}
                      label={dict.resolvers.optimisticBond.copyTicketAction}
                      className={SMALL_BUTTON_CLASS}
                    />
                  </div>
                  <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] p-3 font-mono-tabular text-[11px]">
                    {signedTicketJson}
                  </pre>
                </div>
              ) : null}

              <Field
                label={dict.resolvers.optimisticBond.ticketImportLabel}
                error={ticketImportError}
              >
                <textarea
                  value={pastedTickets}
                  onChange={(event) => setPastedTickets(event.target.value)}
                  placeholder={dict.resolvers.optimisticBond.ticketImportPlaceholder}
                  rows={3}
                  spellCheck={false}
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <button
                type="button"
                onClick={() => void handleImportTickets()}
                className={SMALL_BUTTON_CLASS}
              >
                {dict.resolvers.optimisticBond.ticketImportAction}
              </button>

              {companionUrl ? (
                <div className="space-y-2 border-t border-[var(--border)] pt-3">
                  <p className="text-xs font-medium text-[var(--muted)]">
                    {dict.resolvers.optimisticBond.ticketRelayLabel}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void handlePublishTicket()}
                      disabled={pendingAction !== null || !publishableTicket}
                      className={SECONDARY_BUTTON_CLASS}
                    >
                      {pendingAction === "relay-publish" ? <Spinner /> : null}
                      {dict.resolvers.optimisticBond.relayPublishAction}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleFetchTickets()}
                      disabled={pendingAction !== null || !publicClient}
                      className={SECONDARY_BUTTON_CLASS}
                    >
                      {pendingAction === "relay-fetch" ? <Spinner /> : null}
                      {dict.resolvers.optimisticBond.relayFetchAction}
                    </button>
                  </div>
                  {relayError ? <InlineAlert tone="strong">{relayError}</InlineAlert> : null}
                  {relayMessage ? <InlineAlert tone="plain">{relayMessage}</InlineAlert> : null}
                </div>
              ) : null}
            </div>

            {arbiterTickets.length > 0 ? (
              <ul className="space-y-2">
                {arbiterTickets.map((ticket) => {
                  const staked =
                    optimisticConfig.forbidStakedArbiter &&
                    stakedBySigner[ticket.signer.toLowerCase()] === true;
                  return (
                    <li
                      key={ticketStorageKey(ticket)}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-3 text-xs"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-medium">
                          {`${ticket.rulingOutcome} · ${outcomeLabel(ticket.rulingOutcome)}${
                            ticket.refundBothBonds
                              ? ` · ${dict.resolvers.optimisticBond.refundBothBondsLabel}`
                              : ""
                          }`}
                        </p>
                        <p className="break-all font-mono-tabular text-[var(--muted)]">
                          {ticket.signer}
                        </p>
                        {staked ? (
                          <StatusPill tone="no">
                            {dict.resolvers.optimisticBond.forbidStakedArbiter}
                          </StatusPill>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setArbiterTickets((previous) =>
                            previous.filter(
                              (item) => ticketStorageKey(item) !== ticketStorageKey(ticket),
                            ),
                          )
                        }
                        aria-label={dict.resolvers.optimisticBond.removeArbiter}
                        title={dict.resolvers.optimisticBond.removeArbiter}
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
                {formatTemplate(dict.errors.StakedArbiterForbidden, { signer })}
              </p>
            ))}

            <button
              type="button"
              onClick={() => void handleArbitrate()}
              disabled={!canArbitrate}
              className={PRIMARY_BUTTON_CLASS}
            >
              {pendingAction === "arbitrate" ? <Spinner /> : null}
              {dict.resolvers.optimisticBond.arbitrateAction}
            </button>
          </div>
        ) : null}

        {rawStatus === 2 &&
        proposal &&
        (isMarketResolved || (chainNow !== null && chainNow > resolveDeadline)) ? (
          <InlineAlert tone="plain">
            {dict.resolvers.optimisticBond.status.DEADLOCKED}
          </InlineAlert>
        ) : null}

        {canFinalize ? (
          <div className={STUDIO_SECTION_CLASS}>
            <button
              type="button"
              onClick={() => void handleFinalize()}
              disabled={!canFinalize}
              className={PRIMARY_BUTTON_CLASS}
            >
              {pendingAction === "finalize" ? <Spinner /> : null}
              {kind === "core" ? dict.core.resolve.action : kind === "pool" ? dict.pool.resolve.action : dict.order.resolveAction}
            </button>
          </div>
        ) : null}

        {(rawStatus !== 0 && proposal) ||
        isMarketResolved ||
        (isMarketUnresolved && chainNow !== null && chainNow > resolveDeadline) ? (
          <div className={STUDIO_SECTION_CLASS}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold tracking-tight">
                {dict.resolvers.optimisticBond.claimBondAction}
              </h3>
              <span className="font-mono-tabular text-lg font-semibold tracking-tight">
                {formatBond(claimableBond)}
              </span>
            </div>
            <Field
              label={
                kind === "pool"
                  ? dict.pool.claim.recipientLabel
                  : dict.core.claim.recipientLabel
              }
              hint={
                kind === "pool"
                  ? dict.pool.claim.recipientHint
                  : dict.core.claim.recipientHint
              }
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
            {weth9TokenForBond && nativeRouterAddress ? (
              <ToggleCard
                label={dict.nativeRouter.ethUnwrapLabel}
                checked={unwrapNativeEth}
                onChange={setUnwrapNativeEth}
              />
            ) : null}
            {!connected ? (
              <p className="text-sm text-[var(--muted)]">{dict.wallet.connect}</p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void handleClaimBond()}
                disabled={!canClaimBond}
                className={PRIMARY_BUTTON_CLASS}
              >
                {pendingAction === "claim-bond" ? <Spinner /> : null}
                {dict.resolvers.optimisticBond.claimBondAction}
              </button>
              {canUnwrapBond ? (
                <button
                  type="button"
                  onClick={() => void handleUnwrapWeth()}
                  disabled={pendingAction !== null || !connected || !walletClient || !publicClient}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {pendingAction === "unwrap-bond" ? <Spinner /> : null}
                  {dict.v11.unwrapWethAction}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </Card>
  );
}
