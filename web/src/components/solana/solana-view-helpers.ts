"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  classifyPythFeed,
  getSolanaRpcUrl,
  isLegacySolanaProgram,
  resolveSolanaDeployment,
  verifySolanaProgram,
  type ResolvedSolanaDeployment,
  type SolanaCluster,
  type SolanaProgramVerification,
} from "../../config/solana";
import { formatTemplate, type TranslationDictionary } from "../../i18n";
import {
  subscribeCompanionEvents,
  type CompanionSseEvent,
  type CompanionSseStatus,
} from "../../lib/companion-sse";
import {
  buildSocialShareUrl,
  buildSolanaMarketQuery,
  derivePythOutcomeLabels,
  sanitizeDisplayText,
  type ParsedSolanaMarketQuery,
  type SolanaMarketRef,
} from "../../lib/links";
import {
  bytesToPubkey,
  decodeBase58,
  parseSolanaPubkey,
  SPL_TOKEN_PROGRAM_ID,
  SYS_PROGRAM_ID,
} from "../../solana/base58";
import { bytesToHex, hexToBytes, readU64LE } from "../../solana/bytes";
import {
  buildCloseBetInstruction,
  buildCloseOrderInstruction,
  buildClosePoolInstruction,
  computeSolanaOrderMakerPayout,
  formatSolanaOrderInviteMessage,
  formatSolanaPoolInviteMessage,
  verifySolanaOffchainSignature,
  type BetAccountData,
  type OptimisticStateAccountData,
  type OrderAccountData,
  type OrderFillAccountData,
  type PoolAccountData,
  type ResolverSpec,
} from "../../solana/codecs";
import {
  deriveAssociatedTokenAddress,
  deriveBetAuthPda,
  deriveBetVaultPda,
  deriveOrderAuthPda,
  deriveOrderVaultPda,
  derivePoolAuthPda,
  derivePoolVaultPda,
} from "../../solana/pda";
import { SolanaRpcClient, type SplTokenAccountBalance } from "../../solana/rpc";
import type { SolanaInstruction } from "../../solana/tx";
import {
  buildCreateAssociatedTokenAccountIdempotentInstruction,
  buildSplCloseAccountInstruction,
  isNativeSolMint,
  WSOL_DECIMALS,
  WSOL_MINT,
} from "../../solana/wsol";
import { shortenAddress } from "../guards";
import { useSolana, type SolanaProgramImmutabilityStatus } from "./SolanaProvider";

export { WSOL_DECIMALS, WSOL_MINT } from "../../solana/wsol";

const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_INT64 = (1n << 63n) - 1n;

/* -------------------------------------------------------------------------- */
/* Recipient ATA reducer                                                      */
/* -------------------------------------------------------------------------- */

export interface SolanaRecipientAtaState {
  recipientTokenAccount: string;
  derivedAta: string | null;
  lastWallet: string | null;
  lastMint: string | null;
}

export type SolanaRecipientAtaEvent =
  | { type: "context-changed"; connectedWallet: string | null; mint: string | null }
  | { type: "user-input"; value: string }
  | { type: "reset-derived" };

function deriveSolanaAta(
  connectedWallet: string | null,
  mint: string | null,
): string | null {
  if (typeof connectedWallet !== "string" || typeof mint !== "string") return null;
  const wallet = parseSolanaPubkey(connectedWallet);
  const parsedMint = parseSolanaPubkey(mint);
  if (wallet === null || parsedMint === null) return null;
  try {
    return deriveAssociatedTokenAddress(wallet, parsedMint);
  } catch {
    return null;
  }
}

export function createSolanaRecipientAtaState(
  connectedWallet: string | null = null,
  mint: string | null = null,
): SolanaRecipientAtaState {
  const derivedAta = deriveSolanaAta(connectedWallet, mint);
  return {
    recipientTokenAccount: derivedAta ?? "",
    derivedAta,
    lastWallet: connectedWallet ?? null,
    lastMint: mint ?? null,
  };
}

/**
 * Stateful claim/cancel recipient reducer for Solana SPL token accounts.
 * Switching the connected wallet or mint unconditionally resets the recipient
 * to the newly derived ATA so Wallet A's token account can never remain the
 * destination after switching to Wallet B.
 */
export function reduceSolanaRecipientAtaState(
  state: SolanaRecipientAtaState,
  event: SolanaRecipientAtaEvent,
): SolanaRecipientAtaState {
  if (event.type === "user-input") {
    return { ...state, recipientTokenAccount: event.value };
  }
  if (event.type === "reset-derived") {
    return { ...state, recipientTokenAccount: state.derivedAta ?? "" };
  }
  const connectedWallet = event.connectedWallet ?? null;
  const mint = event.mint ?? null;
  const derivedAta = deriveSolanaAta(connectedWallet, mint);
  const contextChanged =
    connectedWallet !== state.lastWallet || mint !== state.lastMint;
  return {
    recipientTokenAccount: contextChanged
      ? (derivedAta ?? "")
      : state.recipientTokenAccount,
    derivedAta,
    lastWallet: connectedWallet,
    lastMint: mint,
  };
}

/* -------------------------------------------------------------------------- */
/* Anti-phishing write gates                                                  */
/* -------------------------------------------------------------------------- */

export interface SolanaMarketGateInput {
  cluster: SolanaCluster;
  activeCluster?: SolanaCluster;
  programVerification: SolanaProgramVerification;
  unverifiedProgramAck: boolean;
  programImmutability: SolanaProgramImmutabilityStatus | null;
  upgradeableProgramAck: boolean;
  isPythResolver: boolean;
  pythFeedVerified: boolean;
  unverifiedPythAck: boolean;
}

export function requiresUnverifiedProgramAck(
  verification: SolanaProgramVerification,
): boolean {
  return verification === "unverified-program";
}

/**
 * Returns true when a market's program id is a finalized legacy v1.0
 * deployment rather than the active v1.1 program. Legacy programs do not
 * implement the v1.1 `OptimisticBond` instruction set (tags 20..=26), so UI
 * desks use this helper to disable those actions gracefully.
 */
export function isLegacyMarketProgram(
  programId: string | null | undefined,
  resolvedDeployment: ResolvedSolanaDeployment | null | undefined,
): boolean {
  if (resolvedDeployment === null || resolvedDeployment === undefined) return false;
  return isLegacySolanaProgram(programId, resolvedDeployment);
}

/**
 * Fail-closed write gate for tombstoned child-rent views that do not render
 * acknowledgement checkboxes. Canonical devnet/localnet programs and proven
 * immutable mainnet programs are allowed; unverified, missing, or pending
 * immutability checks are blocked.
 */
export function computeSolanaMarketWriteAllowed(params: {
  cluster: SolanaCluster;
  program: string;
  activeCluster?: SolanaCluster;
  deployment?: ResolvedSolanaDeployment | null;
  immutability?: SolanaProgramImmutabilityStatus | null;
  immutabilityByKey?: Readonly<
    Record<string, SolanaProgramImmutabilityStatus>
  >;
}): boolean {
  const deployment =
    params.deployment ?? resolveSolanaDeployment(params.cluster);
  const verification = verifySolanaProgram(
    params.cluster,
    params.program,
    deployment,
  );
  const key = `${params.cluster}:${params.program}`;
  const immutability =
    params.immutabilityByKey?.[key] ??
    (params.activeCluster === params.cluster
      ? params.immutability ?? null
      : null);
  return canWriteAgainstSolanaMarket({
    cluster: params.cluster,
    activeCluster: params.activeCluster,
    programVerification: verification,
    unverifiedProgramAck: false,
    programImmutability: immutability,
    upgradeableProgramAck: false,
    isPythResolver: false,
    pythFeedVerified: true,
    unverifiedPythAck: false,
  });
}

/**
 * Mainnet programs must be proven immutable (immutable loader, executable,
 * `upgrade_authority_address = None`) or explicitly acknowledged when an active
 * upgrade authority remains. Missing/checking/errored/non-executable status
 * also requires acknowledgement so the UI never silently treats an unknown
 * program as safe.
 */
export function requiresUpgradeableProgramAck(
  cluster: SolanaCluster,
  immutability: SolanaProgramImmutabilityStatus | null,
): boolean {
  return (
    cluster === "mainnet-beta" &&
    (immutability === null ||
      immutability.checking ||
      immutability.rpcError !== null ||
      !immutability.exists ||
      !immutability.executable ||
      !immutability.isImmutable)
  );
}

/** Fail-closed write gate covering program, immutability, and Pyth feed risks. */
export function canWriteAgainstSolanaMarket(input: SolanaMarketGateInput): boolean {
  if (
    input.activeCluster !== undefined &&
    input.activeCluster !== input.cluster
  ) {
    return false;
  }

  if (
    input.programVerification === "unverified-program" &&
    !input.unverifiedProgramAck
  ) {
    return false;
  }

  const immutability = input.programImmutability;
  if (
    immutability !== null &&
    !immutability.checking &&
    immutability.rpcError === null &&
    (!immutability.exists || !immutability.executable)
  ) {
    return false;
  }

  if (input.cluster === "mainnet-beta") {
    if (
      immutability === null ||
      immutability.checking ||
      immutability.rpcError !== null ||
      !immutability.exists ||
      !immutability.executable
    ) {
      return false;
    }
    if (!immutability.isImmutable) {
      if (immutability.upgradeAuthority === null) {
        return false;
      }
      if (!input.upgradeableProgramAck) {
        return false;
      }
    }
  }

  if (input.isPythResolver && !input.pythFeedVerified && !input.unverifiedPythAck) {
    return false;
  }

  return true;
}

/* -------------------------------------------------------------------------- */
/* Non-spoofable Pyth feed / outcome labels                                   */
/* -------------------------------------------------------------------------- */

function normalizeFeedIdHex(feedIdHex: string): string {
  if (typeof feedIdHex !== "string") return "";
  const trimmed = feedIdHex.trim();
  if (trimmed.length === 0) return "";
  const body =
    trimmed.startsWith("0x") || trimmed.startsWith("0X")
      ? trimmed.slice(2)
      : trimmed;
  return `0x${body.toLowerCase()}`;
}

/**
 * Formats a Pyth feed symbol without trusting free-text metadata. Curated feeds
 * render their official pair name; every other input renders a shortened hex
 * prefix only, so a spoofed feed can never impersonate "ETH / USD".
 */
export function formatPythFeedSymbol(feedIdHex: string): {
  verified: boolean;
  pair: string | null;
  label: string;
} {
  const classification = classifyPythFeed(feedIdHex);
  if (classification.verified && classification.pair) {
    return {
      verified: true,
      pair: classification.pair,
      label: classification.pair,
    };
  }
  const normalized = normalizeFeedIdHex(feedIdHex);
  return {
    verified: false,
    pair: null,
    label: shortenAddress(normalized, 8, 6),
  };
}

/**
 * Builds outcome labels for a Solana market. PythPrice markets always override
 * their labels from the on-chain PythConfig so committed terms text can never
 * invert the GTE/LTE price direction; derivation failures fail closed to
 * generic outcome labels.
 */
export function buildSolanaOutcomeLabels(params: {
  numOutcomes: number;
  resolver: ResolverSpec;
  termsOutcomes?: readonly string[] | null;
  dict: TranslationDictionary;
}): string[] {
  const count =
    Number.isInteger(params.numOutcomes) && params.numOutcomes > 0
      ? params.numOutcomes
      : 0;
  const fallbackLabel = (index: number): string =>
    formatTemplate(params.dict.pool.outcomeLabel, { index });
  // OptimisticBond and SocialMultisig markets share creator-supplied terms
  // labels (verified against the committed termsHash); only PythPrice derives
  // labels from on-chain oracle config to prevent direction spoofing.
  const isPyth = params.resolver.kind === "PythPrice";

  const labels = Array.from({ length: count }, (_, index) => {
    if (isPyth) return fallbackLabel(index + 1);
    const term = params.termsOutcomes?.[index];
    if (typeof term === "string" && term.trim().length > 0) {
      return sanitizeDisplayText(term.trim());
    }
    return fallbackLabel(index + 1);
  });

  if (isPyth && count >= 2) {
    if (params.resolver.kind === "PythPrice" && count === 2) {
      try {
        const feed = formatPythFeedSymbol(params.resolver.config.feedId);
        const derived = derivePythOutcomeLabels(
          params.resolver.config,
          feed.label,
          params.dict,
        );
        labels[0] = derived.outcome1;
        labels[1] = derived.outcome2;
      } catch {
        labels[0] = fallbackLabel(1);
        labels[1] = fallbackLabel(2);
      }
    } else {
      labels[0] = fallbackLabel(1);
      labels[1] = fallbackLabel(2);
    }
  }

  return labels;
}

/* -------------------------------------------------------------------------- */
/* Solana PoolInvite precheck                                                 */
/* -------------------------------------------------------------------------- */

export type SolanaPoolInvitePrecheckFailureCode =
  | "missing-wallet"
  | "missing-invite"
  | "wrong-bettor"
  | "invalid-deadline"
  | "loading-time"
  | "expired"
  | "invalid-signature";

export type SolanaPoolInvitePrecheckCode = SolanaPoolInvitePrecheckFailureCode;

export type SolanaPoolInvitePrecheckMode =
  | "public"
  | "direct-gate-signer"
  | "ed25519";

export interface SolanaPoolInvitePrecheckInput {
  programId: string;
  poolPda: string;
  createdSlot: bigint;
  gateSigner: string;
  connectedWallet: string | null;
  inviteBettor?: string | null;
  inviteDeadline?: bigint | string | null;
  inviteSig?: string | null;
  solanaClockNow: bigint | null;
}

export type SolanaPoolInvitePrecheckResult =
  | { ok: true; mode: "public" }
  | { ok: true; mode: "direct-gate-signer" }
  | {
      ok: true;
      mode: "ed25519";
      bettor: string;
      deadline: bigint;
      signatureBytes: Uint8Array;
      messageUtf8: string;
    }
  | { ok: false; code: SolanaPoolInvitePrecheckFailureCode };

function coerceUint64(value: bigint | string | null | undefined): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    return value >= 0n && value <= MAX_UINT64 ? value : null;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    const asBigInt = BigInt(value);
    return asBigInt <= MAX_UINT64 ? asBigInt : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  try {
    const parsed = BigInt(trimmed);
    return parsed >= 0n && parsed <= MAX_UINT64 ? parsed : null;
  } catch {
    return null;
  }
}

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

/**
 * Pre-validates Solana PoolInvite gate parameters before building `PlaceBet`.
 * Public pools (`SYS_PROGRAM_ID`) and direct gate-signer wallets bypass the
 * Ed25519 precompile; everyone else must present a cryptographically valid
 * printable UTF-8 PoolInvite signature bound to this pool, bettor, and
 * deadline.
 */
export function preValidateSolanaPoolInvite(
  input: SolanaPoolInvitePrecheckInput,
): SolanaPoolInvitePrecheckResult {
  const parsedGateSigner = parseSolanaPubkey(input.gateSigner, {
    allowDefault: true,
  });
  if (parsedGateSigner === null) {
    return { ok: false, code: "invalid-signature" };
  }
  if (parsedGateSigner === SYS_PROGRAM_ID) {
    return { ok: true, mode: "public" };
  }

  const connected =
    typeof input.connectedWallet === "string"
      ? parseSolanaPubkey(input.connectedWallet)
      : null;
  if (connected === null) {
    return { ok: false, code: "missing-wallet" };
  }
  if (connected === parsedGateSigner) {
    return { ok: true, mode: "direct-gate-signer" };
  }

  const rawBettor = input.inviteBettor;
  const rawDeadline = input.inviteDeadline;
  const rawSig = input.inviteSig;
  const bettorMissing =
    rawBettor === null ||
    rawBettor === undefined ||
    rawBettor.trim().length === 0;
  const deadlineMissing =
    rawDeadline === null ||
    rawDeadline === undefined ||
    (typeof rawDeadline === "string" && rawDeadline.trim().length === 0);
  const sigMissing =
    rawSig === null || rawSig === undefined || rawSig.trim().length === 0;
  if (rawBettor === null || rawBettor === undefined || rawDeadline === null || rawDeadline === undefined || rawSig === null || rawSig === undefined) {
    return { ok: false, code: "missing-invite" };
  }
  if (bettorMissing && deadlineMissing && sigMissing) {
    return { ok: false, code: "missing-invite" };
  }

  const bettor = bettorMissing ? null : parseSolanaPubkey(rawBettor);
  if (bettor === null || bettor !== connected) {
    return { ok: false, code: "wrong-bettor" };
  }

  const deadline = coerceUint64(rawDeadline);
  if (deadline === null) {
    return { ok: false, code: "invalid-deadline" };
  }

  if (input.solanaClockNow === null) {
    return { ok: false, code: "loading-time" };
  }
  if (input.solanaClockNow > deadline) {
    return { ok: false, code: "expired" };
  }

  const signatureBytes = sigMissing ? null : decodeSignature64(rawSig);
  if (signatureBytes === null) {
    return { ok: false, code: "invalid-signature" };
  }

  let messageUtf8: string;
  try {
    messageUtf8 = formatSolanaPoolInviteMessage({
      programId: input.programId,
      poolPda: input.poolPda,
      createdSlot: input.createdSlot,
      bettor: connected,
      deadline,
    });
  } catch {
    return { ok: false, code: "invalid-signature" };
  }

  const signatureHex = `0x${bytesToHex(signatureBytes)}`;
  if (!verifySolanaOffchainSignature(parsedGateSigner, messageUtf8, signatureHex)) {
    return { ok: false, code: "invalid-signature" };
  }

  return {
    ok: true,
    mode: "ed25519",
    bettor: connected,
    deadline,
    signatureBytes,
    messageUtf8,
  };
}

/* -------------------------------------------------------------------------- */
/* Live Classic SPL mint hook                                                 */
/* -------------------------------------------------------------------------- */

export interface SolanaSplMintState {
  parsedMint: string | null;
  mint: string | null;
  decimals: number | null;
  totalAmount: bigint | null;
  primaryTokenAccount: string | null;
  accounts: readonly SplTokenAccountBalance[];
  isLoading: boolean;
  error: string | null;
  refresh: () => void;
}

interface SplMintInternalState {
  mint: string | null;
  decimals: number | null;
  totalAmount: bigint | null;
  primaryTokenAccount: string | null;
  accounts: readonly SplTokenAccountBalance[];
  isLoading: boolean;
  error: string | null;
}

const EMPTY_ACCOUNTS: readonly SplTokenAccountBalance[] = [];

const EMPTY_SPL_MINT_STATE: SplMintInternalState = {
  mint: null,
  decimals: null,
  totalAmount: null,
  primaryTokenAccount: null,
  accounts: EMPTY_ACCOUNTS,
  isLoading: false,
  error: null,
};

/**
 * Picks a single SPL token account that can cover `requiredAmount`. The
 * owner's derived ATA wins when funded; otherwise the highest funded account
 * is selected, or null when no single account covers the amount.
 */
export function selectSplFundingTokenAccount(
  accounts: readonly SplTokenAccountBalance[],
  derivedAta: string | null,
  requiredAmount: bigint,
): string | null {
  if (requiredAmount <= 0n) return null;
  if (derivedAta !== null) {
    const derivedEntry = accounts.find(
      (entry) =>
        entry.tokenAccount === derivedAta && entry.amount >= requiredAmount,
    );
    if (derivedEntry) return derivedAta;
  }
  let highest: SplTokenAccountBalance | null = null;
  for (const entry of accounts) {
    if (entry.amount < requiredAmount) continue;
    if (highest === null || entry.amount > highest.amount) {
      highest = entry;
    }
  }
  return highest?.tokenAccount ?? null;
}

/**
 * Reads live Classic SPL mint metadata (and, when `ownerPubkey` is connected,
 * the owner's aggregated token balance/accounts). Any change to `mintInput`,
 * `ownerPubkey`, or the resolved target cluster immediately clears stale
 * metadata so a previous mint's decimals can never mis-scale stake inputs.
 */
export function useSplMintState(
  mintInput: string,
  ownerPubkey: string | null,
  targetCluster?: SolanaCluster,
): SolanaSplMintState {
  const solana = useSolana();
  const { rpc, activeCluster } = solana;
  const cluster = targetCluster ?? activeCluster;
  const clusterRpc =
    typeof solana.getRpcForCluster === "function"
      ? solana.getRpcForCluster(cluster)
      : cluster === activeCluster
        ? rpc
        : new SolanaRpcClient({ url: getSolanaRpcUrl(cluster) });
  const [refreshKey, setRefreshKey] = useState(0);
  const [state, setState] = useState<SplMintInternalState>(EMPTY_SPL_MINT_STATE);

  const parsedMint = parseSolanaPubkey(mintInput);
  const refresh = useCallback(() => setRefreshKey((value) => value + 1), []);

  useEffect(() => {
    let cancelled = false;
    const mint = parseSolanaPubkey(mintInput);
    const owner =
      typeof ownerPubkey === "string" ? parseSolanaPubkey(ownerPubkey) : null;

    setState({ ...EMPTY_SPL_MINT_STATE, isLoading: mint !== null });
    if (mint === null) return;

    void (async () => {
      try {
        if (owner !== null) {
          if (typeof clusterRpc?.getSplMintAndBalance !== "function") {
            throw new Error("Solana RPC getSplMintAndBalance is unavailable");
          }
          const result = await clusterRpc.getSplMintAndBalance(mint, owner);
          if (cancelled) return;
          let derivedAta: string | null = null;
          try {
            derivedAta = deriveAssociatedTokenAddress(owner, mint);
          } catch {
            derivedAta = null;
          }
          const derivedEntry =
            derivedAta !== null
              ? result.accounts.find(
                  (entry) =>
                    entry.tokenAccount === derivedAta && entry.amount > 0n,
                )
              : undefined;
          let highest: SplTokenAccountBalance | null = null;
          for (const entry of result.accounts) {
            if (highest === null || entry.amount > highest.amount) {
              highest = entry;
            }
          }
          setState({
            mint: result.mint,
            decimals:
              typeof result.decimals === "number" &&
              Number.isInteger(result.decimals)
                ? result.decimals
                : isNativeSolMint(mint)
                  ? WSOL_DECIMALS
                  : result.decimals,
            totalAmount: result.totalAmount,
            primaryTokenAccount:
              derivedEntry?.tokenAccount ??
              highest?.tokenAccount ??
              result.accounts[0]?.tokenAccount ??
              null,
            accounts: result.accounts,
            isLoading: false,
            error: null,
          });
        } else {
          if (typeof clusterRpc?.getSplMint !== "function") {
            throw new Error("Solana RPC getSplMint is unavailable");
          }
          const info = await clusterRpc.getSplMint(mint);
          if (cancelled) return;
          setState({
            mint: info.mint,
            decimals:
              typeof info.decimals === "number" && Number.isInteger(info.decimals)
                ? info.decimals
                : isNativeSolMint(mint)
                  ? WSOL_DECIMALS
                  : info.decimals,
            totalAmount: null,
            primaryTokenAccount: null,
            accounts: EMPTY_ACCOUNTS,
            isLoading: false,
            error: null,
          });
        }
      } catch (error) {
        if (cancelled) return;
        // wSOL is a real 9-decimal Classic SPL Token mint on every cluster;
        // localnet and rate-limited public RPCs may fail to serve its metadata.
        if (isNativeSolMint(mint)) {
          setState({
            mint: WSOL_MINT,
            decimals: WSOL_DECIMALS,
            totalAmount: null,
            primaryTokenAccount: null,
            accounts: EMPTY_ACCOUNTS,
            isLoading: false,
            error: null,
          });
          return;
        }
        setState({
          ...EMPTY_SPL_MINT_STATE,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [mintInput, ownerPubkey, activeCluster, cluster, refreshKey]);

  const wsolMint = parsedMint !== null && isNativeSolMint(parsedMint);
  return {
    parsedMint,
    mint: state.mint ?? (wsolMint ? WSOL_MINT : null),
    decimals: state.decimals ?? (wsolMint ? WSOL_DECIMALS : null),
    totalAmount: state.totalAmount,
    primaryTokenAccount: state.primaryTokenAccount,
    accounts: state.accounts,
    isLoading: state.isLoading,
    error: state.error,
    refresh,
  };
}

/* -------------------------------------------------------------------------- */
/* Native SOL (wSOL) balance helpers                                          */
/* -------------------------------------------------------------------------- */

export interface WsolFundingContext {
  readonly owner: string;
  readonly ata: string;
  readonly nativeLamportsBalance: bigint;
  readonly existingAtaBalance: bigint;
  readonly ataExists: boolean;
}

function decodeTokenAccountAmount(info: {
  readonly owner: string;
  readonly data: Uint8Array;
}): bigint | null {
  if (info.owner !== SPL_TOKEN_PROGRAM_ID || info.data.length < 72) return null;
  try {
    const mint = bytesToPubkey(info.data.subarray(0, 32));
    const owner = bytesToPubkey(info.data.subarray(32, 64));
    if (mint !== WSOL_MINT) return null;
    if (parseSolanaPubkey(owner) === null) return null;
    return readU64LE(info.data, 64);
  } catch {
    return null;
  }
}

/**
 * Imperatively reads the connected owner's native SOL lamport balance and
 * existing wSOL ATA balance so callers can build an atomic wrap prefix via
 * `planWsolFundingInstructions`. Returns `null` when the owner is malformed or
 * the native balance cannot be read.
 */
export async function readWsolFundingContext(
  rpc:
    | Partial<
        Pick<
          SolanaRpcClient,
          "getBalance" | "getAccountInfo" | "getSplMintAndBalance"
        >
      >
    | null
    | undefined,
  ownerPubkey: string,
  options: { existingAccounts?: readonly SplTokenAccountBalance[] } = {},
): Promise<WsolFundingContext | null> {
  const owner = parseSolanaPubkey(ownerPubkey);
  if (owner === null) return null;
  let ata: string;
  try {
    ata = deriveAssociatedTokenAddress(owner, WSOL_MINT);
  } catch {
    return null;
  }

  let accounts: readonly SplTokenAccountBalance[] = options.existingAccounts ?? [];
  if (
    accounts.length === 0 &&
    typeof rpc?.getSplMintAndBalance === "function"
  ) {
    try {
      const result = await rpc.getSplMintAndBalance(WSOL_MINT, owner);
      accounts = Array.isArray(result?.accounts) ? result.accounts : [];
    } catch {
      // Fall back to a direct ATA read below.
    }
  }

  const knownEntry = accounts.find((entry) => entry.tokenAccount === ata);
  let existingAtaBalance = knownEntry?.amount ?? 0n;
  let ataExists = knownEntry !== undefined;

  if (!ataExists && typeof rpc?.getAccountInfo === "function") {
    try {
      const info = await rpc.getAccountInfo(ata);
      if (info !== null && info !== undefined) {
        ataExists = true;
        if (existingAtaBalance === 0n) {
          const decoded = decodeTokenAccountAmount(info);
          if (decoded !== null) existingAtaBalance = decoded;
        }
      }
    } catch {
      // Treat an unreadable ATA as nonexistent; the plan still includes rent.
    }
  }

  if (typeof rpc?.getBalance !== "function") return null;
  let nativeLamportsBalance: bigint;
  try {
    nativeLamportsBalance = await rpc.getBalance(owner);
  } catch {
    return null;
  }

  return {
    owner,
    ata,
    nativeLamportsBalance,
    existingAtaBalance,
    ataExists,
  };
}

export interface SolanaNativeSolBalanceState {
  readonly balance: bigint | null;
  readonly isLoading: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
}

/**
 * Reads the owner's native SOL lamport balance without mutating SPL state.
 * Callers that render this hook alongside positional useState mocks must call
 * it after any existing positional state hooks.
 */
export function useNativeSolBalance(
  ownerPubkey: string | null,
  targetCluster?: SolanaCluster,
): SolanaNativeSolBalanceState {
  const solana = useSolana();
  const { rpc, activeCluster } = solana;
  const cluster = targetCluster ?? activeCluster;
  const clusterRpc =
    typeof solana.getRpcForCluster === "function"
      ? solana.getRpcForCluster(cluster)
      : cluster === activeCluster
        ? rpc
        : new SolanaRpcClient({ url: getSolanaRpcUrl(cluster) });
  const [refreshKey, setRefreshKey] = useState(0);
  const [state, setState] = useState<{
    balance: bigint | null;
    isLoading: boolean;
    error: string | null;
  }>({ balance: null, isLoading: false, error: null });
  const refresh = useCallback(() => setRefreshKey((value) => value + 1), []);

  useEffect(() => {
    let cancelled = false;
    const owner =
      typeof ownerPubkey === "string" ? parseSolanaPubkey(ownerPubkey) : null;
    if (owner === null) {
      setState({ balance: null, isLoading: false, error: null });
      return () => {
        cancelled = true;
      };
    }
    setState({ balance: null, isLoading: true, error: null });
    void (async () => {
      try {
        if (typeof clusterRpc?.getBalance !== "function") {
          throw new Error("Solana RPC getBalance is unavailable");
        }
        const balance = await clusterRpc.getBalance(owner);
        if (cancelled) return;
        setState({ balance, isLoading: false, error: null });
      } catch (error) {
        if (cancelled) return;
        setState({
          balance: null,
          isLoading: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ownerPubkey, activeCluster, cluster, refreshKey]);

  return { balance: state.balance, isLoading: state.isLoading, error: state.error, refresh };
}

/* -------------------------------------------------------------------------- */
/* Companion SSE live sync + social share helpers                             */
/* -------------------------------------------------------------------------- */

export type SolanaLiveSyncStatus = "live" | "reconnecting" | "polling";

function mapCompanionSseStatus(status: CompanionSseStatus): SolanaLiveSyncStatus {
  if (status === "connected") return "live";
  if (status === "reconnecting") return "reconnecting";
  return "polling";
}

export interface UseSolanaLiveSyncParams {
  companionUrl?: string | null;
  marketKey?: string | null;
  termsHash?: string | null;
  cluster?: SolanaCluster;
  predicate?: (event: CompanionSseEvent) => boolean;
  onRefresh?: () => void;
  pollingIntervalMs?: number;
}

export interface SolanaLiveSyncState {
  readonly status: SolanaLiveSyncStatus;
  /** Monotonic SSE/polling tick callers can use as an effect dependency. */
  readonly refreshCount: number;
}

/**
 * Subscribes to Companion SSE updates for a Solana market and falls back to
 * bounded RPC polling whenever the stream is disabled, reconnecting, or
 * rejected by the relay. All timers and listeners are torn down on unmount.
 */
export function useSolanaLiveSync(
  params: UseSolanaLiveSyncParams,
): SolanaLiveSyncState {
  const [status, setStatus] = useState<SolanaLiveSyncStatus>("polling");
  const [refreshCount, setRefreshCount] = useState(0);
  const onRefreshRef = useRef(params.onRefresh);
  const predicateRef = useRef(params.predicate);
  onRefreshRef.current = params.onRefresh;
  predicateRef.current = params.predicate;

  const companionUrl = params.companionUrl ?? null;
  const marketKey = params.marketKey ?? "";
  const termsHash = params.termsHash ?? "";
  const cluster = params.cluster ?? "";
  const pollingIntervalMs =
    typeof params.pollingIntervalMs === "number" && params.pollingIntervalMs > 0
      ? Math.floor(params.pollingIntervalMs)
      : 15_000;

  useEffect(() => {
    let disposed = false;
    const subscription = subscribeCompanionEvents({
      companionUrl,
      marketKey: marketKey || undefined,
      termsHash: termsHash || undefined,
      family: "solana",
      cluster: cluster || undefined,
      onStatusChange: (next) => {
        if (disposed) return;
        setStatus(mapCompanionSseStatus(next));
      },
      onEvent: (event) => {
        if (disposed) return;
        if (event.type === "connected") return;
        if (predicateRef.current && !predicateRef.current(event)) return;
        setRefreshCount((value) => value + 1);
        onRefreshRef.current?.();
      },
    });
    const timer = setInterval(() => {
      if (disposed) return;
      setRefreshCount((value) => value + 1);
      onRefreshRef.current?.();
    }, pollingIntervalMs);
    return () => {
      disposed = true;
      clearInterval(timer);
      subscription.unsubscribe();
    };
  }, [companionUrl, marketKey, termsHash, cluster, pollingIntervalMs]);

  return { status, refreshCount };
}

export function formatSolanaLiveSyncLabel(
  status: SolanaLiveSyncStatus,
  dict: TranslationDictionary,
): string {
  if (status === "live") return dict.liveSync.live;
  if (status === "reconnecting") return dict.liveSync.reconnecting;
  return dict.liveSync.polling;
}

export interface SolanaSocialShareOptions {
  payload?: string | null;
  cid?: string | null;
  inviteBettor?: string | null;
  inviteDeadline?: bigint | string | number | null;
  inviteSig?: string | null;
}

/** Builds the canonical Solana deep-link query string, failing closed to null. */
export function buildSolanaDeepLinkQuery(
  market: SolanaMarketRef,
  options: SolanaSocialShareOptions = {},
): string | null {
  try {
    const inviteDeadline =
      options.inviteDeadline === undefined ||
      options.inviteDeadline === null ||
      String(options.inviteDeadline).trim() === ""
        ? undefined
        : options.inviteDeadline;
    return buildSolanaMarketQuery({
      cluster: market.cluster,
      kind: market.kind,
      program: market.program,
      market: market.market,
      ...(options.payload ? { payload: options.payload } : {}),
      ...(options.cid ? { cid: options.cid } : {}),
      ...(options.inviteBettor ? { inviteBettor: options.inviteBettor } : {}),
      ...(inviteDeadline !== undefined ? { inviteDeadline } : {}),
      ...(options.inviteSig ? { inviteSig: options.inviteSig } : {}),
    });
  } catch {
    return null;
  }
}

/**
 * Builds a Companion `/v1/share` social preview URL. Invite secrets are
 * stripped by `buildSocialShareUrl` so bearer signatures never leak into OG
 * cards or previews.
 */
export function buildSolanaSocialSharePreviewUrl(
  companionUrl: string | null | undefined,
  market: SolanaMarketRef,
  options: SolanaSocialShareOptions = {},
): string | null {
  if (typeof companionUrl !== "string" || companionUrl.trim() === "") return null;
  const query = buildSolanaDeepLinkQuery(market, options);
  if (query === null) return null;
  try {
    return buildSocialShareUrl(companionUrl, query);
  } catch {
    return null;
  }
}

export function buildSolanaSocialShareUrlForMarket(
  companionUrl: string | null | undefined,
  market: ParsedSolanaMarketQuery,
  payloadOverride?: string | null,
): string | null {
  return buildSolanaSocialSharePreviewUrl(companionUrl, market, {
    payload: payloadOverride ?? market.payload ?? null,
    cid: market.cid ?? null,
    inviteBettor: market.inviteBettor ?? null,
    inviteDeadline: market.inviteDeadline ?? null,
    inviteSig: market.inviteSig ?? null,
  });
}

/* -------------------------------------------------------------------------- */
/* Order math, closure preconditions, and challenge countdowns                */
/* -------------------------------------------------------------------------- */

/** Exact on-chain per-fill maker slice: `floor(fill * totalMaker / totalTaker)`. */
export function computeOrderMatchedSlice(
  fillAmount: bigint,
  totalMakerStake: bigint,
  totalTakerStake: bigint,
): bigint {
  if (
    fillAmount <= 0n ||
    totalMakerStake <= 0n ||
    totalTakerStake <= 0n
  ) {
    return 0n;
  }
  return (fillAmount * totalMakerStake) / totalTakerStake;
}

/** `CloseBet` settlement precondition matching the on-chain checks. */
export function isBetCloseSettled(bet: BetAccountData): boolean {
  if (bet.status === "Cancelled") return bet.makerClaimed;
  if (bet.status !== "Resolved") return false;
  if (bet.finalOutcome === "Void") return bet.makerClaimed && bet.takerClaimed;
  if (bet.finalOutcome === "MakerWins") return bet.makerClaimed;
  if (bet.finalOutcome === "TakerWins") return bet.takerClaimed;
  return false;
}

/** Eligible stake required before `ClosePool` can succeed. */
export function getPoolRequiredEligibleStake(pool: PoolAccountData): bigint {
  if (pool.status !== "Resolved") return 0n;
  if (pool.finalOutcome === 0) return pool.totalPool;
  if (pool.finalOutcome > pool.numOutcomes) return 0n;
  return pool.outcomePools[pool.finalOutcome - 1] ?? 0n;
}

/** `ClosePool` settlement precondition matching the v1.2 claimed-stake tail. */
export function isPoolCloseSettled(pool: PoolAccountData): boolean {
  if (pool.status !== "Resolved") return false;
  const required = getPoolRequiredEligibleStake(pool);
  if (required <= 0n) return true;
  return (pool.claimedEligibleStake ?? 0n) === required;
}

/** `CloseOrder` settlement precondition matching the on-chain checks. */
export function isOrderCloseSettled(order: OrderAccountData): boolean {
  if (order.status === "Cancelled") return true;
  if (order.status !== "Resolved") return false;
  try {
    const makerPayout = computeSolanaOrderMakerPayout(order);
    if (makerPayout > 0n && !order.makerClaimed) return false;
  } catch {
    return false;
  }
  if (!order.unmatchedWithdrawn && order.totalMakerStake !== order.matchedMakerStake) {
    return false;
  }
  const requiredFillerStake =
    order.finalOutcome === "MakerWins" ? 0n : order.filledTakerStake;
  return order.claimedFillerStake === requiredFillerStake;
}

/** `CloseOrderFill` eligibility for an existing fill account. */
export function isOrderFillClosable(
  order: OrderAccountData | null,
  fill: OrderFillAccountData | null,
  parentTombstoned = false,
): boolean {
  if (fill === null) return false;
  if (parentTombstoned) return true;
  if (order === null || order.status !== "Resolved") return false;
  return fill.claimed || order.finalOutcome === "MakerWins";
}

export interface SolanaChallengeCountdown {
  readonly kind: "optimistic" | "touch";
  readonly remainingSeconds: bigint;
}

export function computeOptimisticChallengeCountdown(
  state: OptimisticStateAccountData | null,
  clockNow: bigint | null,
): SolanaChallengeCountdown | null {
  if (state === null || clockNow === null) return null;
  if (state.status !== "Proposed") return null;
  if (clockNow > state.challengeDeadline) return null;
  return {
    kind: "optimistic",
    remainingSeconds: state.challengeDeadline - clockNow,
  };
}

export function computePythTouchChallengeCountdown(
  resolver: ResolverSpec | null | undefined,
  expiry: bigint | null | undefined,
  clockNow: bigint | null | undefined,
): SolanaChallengeCountdown | null {
  if (
    !resolver ||
    resolver.kind !== "PythPrice" ||
    clockNow === null ||
    clockNow === undefined ||
    expiry === null ||
    expiry === undefined
  ) {
    return null;
  }
  const config = resolver.config;
  if (config.mode !== "TouchGte" && config.mode !== "TouchLte") return null;
  if (config.touchChallengeWindow <= 0n) return null;
  const end = expiry + config.touchChallengeWindow;
  if (clockNow < expiry || clockNow > end) return null;
  return { kind: "touch", remainingSeconds: end - clockNow };
}

export function formatCountdownRemaining(seconds: bigint): string {
  const total = seconds > 0n ? seconds : 0n;
  const hours = total / 3600n;
  const minutes = (total % 3600n) / 60n;
  const secs = total % 60n;
  if (hours > 0n) return `${hours}h ${minutes}m ${secs}s`;
  if (minutes > 0n) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

/* -------------------------------------------------------------------------- */
/* Solana OrderInvite precheck                                                */
/* -------------------------------------------------------------------------- */

export type SolanaOrderInvitePrecheckFailureCode =
  | "missing-wallet"
  | "missing-invite"
  | "wrong-filler"
  | "invalid-deadline"
  | "loading-time"
  | "expired"
  | "invalid-signature";

export interface SolanaOrderInvitePrecheckInput {
  programId: string;
  orderPda: string;
  createdSlot: bigint;
  gateSigner: string;
  connectedWallet: string | null;
  inviteFiller?: string | null;
  inviteDeadline?: bigint | string | null;
  inviteSig?: string | null;
  solanaClockNow: bigint | null;
}

export type SolanaOrderInvitePrecheckResult =
  | { ok: true; mode: "public" }
  | { ok: true; mode: "direct-gate-signer" }
  | {
      ok: true;
      mode: "ed25519";
      filler: string;
      deadline: bigint;
      signatureBytes: Uint8Array;
      messageUtf8: string;
    }
  | { ok: false; code: SolanaOrderInvitePrecheckFailureCode };

function coerceI64(value: bigint | string | null | undefined): bigint | null {
  const parsed = coerceUint64(value);
  if (parsed === null || parsed > MAX_INT64) return null;
  return parsed;
}

/**
 * Pre-validates Solana OrderInvite gate parameters before building `FillOrder`.
 * Public orders and direct gate-signer wallets bypass Ed25519 verification;
 * every other filler must present a valid signature bound to this order,
 * filler, created slot, and deadline.
 */
export function preValidateSolanaOrderInvite(
  input: SolanaOrderInvitePrecheckInput,
): SolanaOrderInvitePrecheckResult {
  const parsedGateSigner = parseSolanaPubkey(input.gateSigner, {
    allowDefault: true,
  });
  if (parsedGateSigner === null) {
    return { ok: false, code: "invalid-signature" };
  }
  if (parsedGateSigner === SYS_PROGRAM_ID) {
    return { ok: true, mode: "public" };
  }
  const connected =
    typeof input.connectedWallet === "string"
      ? parseSolanaPubkey(input.connectedWallet)
      : null;
  if (connected === null) {
    return { ok: false, code: "missing-wallet" };
  }
  if (connected === parsedGateSigner) {
    return { ok: true, mode: "direct-gate-signer" };
  }

  const rawFiller = input.inviteFiller;
  const rawDeadline = input.inviteDeadline;
  const rawSig = input.inviteSig;
  const fillerMissing =
    rawFiller === null || rawFiller === undefined || rawFiller.trim().length === 0;
  const deadlineMissing =
    rawDeadline === null ||
    rawDeadline === undefined ||
    (typeof rawDeadline === "string" && rawDeadline.trim().length === 0);
  const sigMissing =
    rawSig === null || rawSig === undefined || rawSig.trim().length === 0;
  if (fillerMissing && deadlineMissing && sigMissing) {
    return { ok: false, code: "missing-invite" };
  }

  const filler = fillerMissing ? null : parseSolanaPubkey(rawFiller);
  if (filler === null || filler !== connected) {
    return { ok: false, code: "wrong-filler" };
  }
  const deadline = coerceI64(rawDeadline);
  if (deadline === null) {
    return { ok: false, code: "invalid-deadline" };
  }
  if (input.solanaClockNow === null) {
    return { ok: false, code: "loading-time" };
  }
  if (input.solanaClockNow > deadline) {
    return { ok: false, code: "expired" };
  }
  const signatureBytes = sigMissing ? null : decodeSignature64(rawSig);
  if (signatureBytes === null) {
    return { ok: false, code: "invalid-signature" };
  }

  let messageUtf8: string;
  try {
    messageUtf8 = formatSolanaOrderInviteMessage({
      programId: input.programId,
      order: input.orderPda,
      createdSlot: input.createdSlot,
      filler: connected,
      deadline,
    });
  } catch {
    return { ok: false, code: "invalid-signature" };
  }
  const signatureHex = `0x${bytesToHex(signatureBytes)}`;
  if (!verifySolanaOffchainSignature(parsedGateSigner, messageUtf8, signatureHex)) {
    return { ok: false, code: "invalid-signature" };
  }
  return {
    ok: true,
    mode: "ed25519",
    filler: connected,
    deadline,
    signatureBytes,
    messageUtf8,
  };
}

/* -------------------------------------------------------------------------- */
/* Main market closure instruction planner (CloseBet / ClosePool / CloseOrder)*/
/* -------------------------------------------------------------------------- */

export interface MainMarketCloseInstructionsParams {
  rpc:
    | Partial<Pick<SolanaRpcClient, "getAccountInfo">>
    | null
    | undefined;
  programId: string;
  kind: "core" | "pool" | "order";
  marketPda: string;
  mint: string;
  signer: string;
  destinationLamports: string;
  optimisticStatePda?: string | null;
}

/**
 * Builds the `CloseBet` / `ClosePool` / `CloseOrder` transaction instruction
 * sequence including Classic SPL dust recipients. For both native SOL and
 * non-native SPL collateral, an idempotent maker ATA creation is prepended so
 * on-chain dust parsing never fails when the ATA is absent; only a native
 * wSOL ATA that was provably absent before this transaction gets a trailing
 * SPL `CloseAccount` to unwrap swept dust back into native SOL and reclaim its
 * rent.
 */
export async function buildMainMarketCloseInstructions(
  params: MainMarketCloseInstructionsParams,
): Promise<SolanaInstruction[]> {
  const {
    rpc,
    programId,
    kind,
    marketPda,
    mint,
    signer,
    destinationLamports,
  } = params;
  const instructions: SolanaInstruction[] = [];
  let dustRecipient: string;
  let wsolAta: string | null = null;
  let wsolAtaKnownAbsent = false;

  if (isNativeSolMint(mint)) {
    const ata = deriveAssociatedTokenAddress(signer, WSOL_MINT);
    wsolAta = ata;
    dustRecipient = ata;
    if (rpc && typeof rpc.getAccountInfo === "function") {
      try {
        wsolAtaKnownAbsent = (await rpc.getAccountInfo(ata)) === null;
      } catch {
        wsolAtaKnownAbsent = false;
      }
    }
    instructions.push(
      buildCreateAssociatedTokenAccountIdempotentInstruction({
        payer: signer,
        owner: signer,
        mint: WSOL_MINT,
        ata,
      }),
    );
  } else {
    dustRecipient = deriveAssociatedTokenAddress(signer, mint);
    instructions.push(
      buildCreateAssociatedTokenAccountIdempotentInstruction({
        payer: signer,
        owner: signer,
        mint,
        ata: dustRecipient,
      }),
    );
  }

  const optimisticStatePda = params.optimisticStatePda ?? undefined;
  if (kind === "core") {
    instructions.push(
      buildCloseBetInstruction({
        programId,
        maker: signer,
        betPda: marketPda,
        vaultAuthPda: deriveBetAuthPda(programId, marketPda),
        vaultPda: deriveBetVaultPda(programId, marketPda),
        mint,
        dustRecipientTokenAccount: dustRecipient,
        destinationLamports,
        ...(optimisticStatePda ? { optimisticStatePda } : {}),
      }),
    );
  } else if (kind === "pool") {
    instructions.push(
      buildClosePoolInstruction({
        programId,
        creator: signer,
        poolPda: marketPda,
        vaultAuthPda: derivePoolAuthPda(programId, marketPda),
        vaultPda: derivePoolVaultPda(programId, marketPda),
        mint,
        dustRecipientTokenAccount: dustRecipient,
        destinationLamports,
        ...(optimisticStatePda ? { optimisticStatePda } : {}),
      }),
    );
  } else {
    instructions.push(
      buildCloseOrderInstruction({
        programId,
        maker: signer,
        orderPda: marketPda,
        vaultAuthPda: deriveOrderAuthPda(programId, marketPda).address,
        vaultPda: deriveOrderVaultPda(programId, marketPda).address,
        mint,
        dustRecipientTokenAccount: dustRecipient,
        destinationLamports,
        ...(optimisticStatePda ? { optimisticStatePda } : {}),
      }),
    );
  }

  if (wsolAta !== null && wsolAtaKnownAbsent) {
    instructions.push(
      buildSplCloseAccountInstruction({
        account: wsolAta,
        destination: signer,
        authority: signer,
      }),
    );
  }

  return instructions;
}
