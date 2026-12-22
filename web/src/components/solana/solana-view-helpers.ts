"use client";

import { useCallback, useEffect, useState } from "react";

import {
  classifyPythFeed,
  getSolanaRpcUrl,
  isLegacySolanaProgram,
  type ResolvedSolanaDeployment,
  type SolanaCluster,
  type SolanaProgramVerification,
} from "../../config/solana";
import { formatTemplate, type TranslationDictionary } from "../../i18n";
import { derivePythOutcomeLabels, sanitizeDisplayText } from "../../lib/links";
import {
  bytesToPubkey,
  decodeBase58,
  parseSolanaPubkey,
  SPL_TOKEN_PROGRAM_ID,
  SYS_PROGRAM_ID,
} from "../../solana/base58";
import { bytesToHex, hexToBytes, readU64LE } from "../../solana/bytes";
import {
  formatSolanaPoolInviteMessage,
  verifySolanaOffchainSignature,
  type ResolverSpec,
} from "../../solana/codecs";
import { deriveAssociatedTokenAddress } from "../../solana/pda";
import { SolanaRpcClient, type SplTokenAccountBalance } from "../../solana/rpc";
import {
  isNativeSolMint,
  WSOL_DECIMALS,
  WSOL_MINT,
} from "../../solana/wsol";
import { shortenAddress } from "../guards";
import { useSolana, type SolanaProgramImmutabilityStatus } from "./SolanaProvider";

export { WSOL_DECIMALS, WSOL_MINT } from "../../solana/wsol";

const MAX_UINT64 = (1n << 64n) - 1n;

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
