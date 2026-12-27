/**
 * Global transaction tracker: a tiny external store (compatible with React's
 * `useSyncExternalStore`) that records every EVM / Solana transaction the app
 * broadcasts so a single toaster can surface pending / confirmed / failed
 * states with explorer links, independent of which component sent it.
 */

import { recordTrackedTxSettlement } from "./ux-metrics";

export type TrackedTxFamily = "evm" | "solana";
export type TrackedTxStatus = "pending" | "success" | "failed";
/**
 * Why a transaction is in the `failed` state: `reverted` means the chain
 * executed and rejected it; `unconfirmed` means confirmation could not be
 * observed (timeout, expired blockhash, RPC failure) so its fate is unknown.
 */
export type TrackedTxFailure = "reverted" | "unconfirmed";

export interface TrackedTx {
  readonly id: string;
  readonly family: TrackedTxFamily;
  readonly chainId?: number;
  readonly cluster?: string;
  /** Human-readable network name (e.g. viem `chain.name`), when known. */
  readonly networkName?: string;
  /** Transaction hash / signature, or an EIP-5792 bundle id while `kind === "bundle"`. */
  readonly hash: string;
  readonly kind: "tx" | "bundle";
  readonly status: TrackedTxStatus;
  readonly failure?: TrackedTxFailure;
  readonly startedAt: number;
  readonly settledAt?: number;
  readonly explorerUrl: string | null;
}

export interface BeginTrackedTxInput {
  family: TrackedTxFamily;
  hash: string;
  kind?: "tx" | "bundle";
  chainId?: number;
  cluster?: string;
  networkName?: string;
  explorerUrl?: string | null;
}

export interface SettleTrackedTxPatch {
  hash?: string;
  kind?: "tx" | "bundle";
  explorerUrl?: string | null;
  failure?: TrackedTxFailure;
}

/** Oldest settled entries are dropped beyond this size. */
export const TX_TRACKER_MAX_ENTRIES = 20;

interface InternalEntry {
  readonly key: string;
  readonly tx: TrackedTx;
}

type Listener = () => void;

let entries: readonly InternalEntry[] = [];
let snapshot: readonly TrackedTx[] = [];
let sequence = 0;
const listeners = new Set<Listener>();
const EMPTY: readonly TrackedTx[] = Object.freeze([]);

function dedupeKey(family: TrackedTxFamily, hash: string): string {
  // EVM hashes are case-insensitive hex; Solana signatures are case-sensitive Base58.
  return `${family}:${family === "evm" ? hash.toLowerCase() : hash}`;
}

function commit(next: readonly InternalEntry[]): void {
  let trimmed = next;
  if (trimmed.length > TX_TRACKER_MAX_ENTRIES) {
    const overflow = trimmed.length - TX_TRACKER_MAX_ENTRIES;
    let dropped = 0;
    trimmed = trimmed.filter((entry) => {
      if (dropped < overflow && entry.tx.status !== "pending") {
        dropped += 1;
        return false;
      }
      return true;
    });
  }
  entries = trimmed;
  snapshot = Object.freeze(trimmed.map((entry) => entry.tx));
  for (const listener of [...listeners]) listener();
}

export function subscribeTxTracker(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Stable snapshot (same reference until the store changes), oldest first. */
export function getTxTrackerSnapshot(): readonly TrackedTx[] {
  return snapshot;
}

/** Server snapshot: nothing is ever tracked during static rendering. */
export function getServerTxTrackerSnapshot(): readonly TrackedTx[] {
  return EMPTY;
}

/**
 * Starts tracking a broadcast transaction (or bundle) as `pending` and returns
 * its entry id. Re-tracking the same family + hash (for example resuming the
 * confirmation of a known EIP-5792 bundle) resets that entry to `pending`
 * instead of creating a duplicate toast.
 */
export function beginTrackedTx(input: BeginTrackedTxInput): string {
  const key = dedupeKey(input.family, input.hash);
  const existing = entries.find((entry) => entry.key === key);
  if (existing) {
    if (existing.tx.status !== "pending") {
      const { failure: _failure, settledAt: _settledAt, ...rest } = existing.tx;
      const reset: TrackedTx = { ...rest, status: "pending", startedAt: Date.now() };
      commit([...entries.filter((entry) => entry !== existing), { key, tx: reset }]);
    }
    return existing.tx.id;
  }
  sequence += 1;
  const tx: TrackedTx = {
    id: `tx-${sequence.toString()}`,
    family: input.family,
    hash: input.hash,
    kind: input.kind ?? "tx",
    status: "pending",
    startedAt: Date.now(),
    explorerUrl: input.explorerUrl ?? null,
    ...(input.chainId !== undefined ? { chainId: input.chainId } : {}),
    ...(input.cluster !== undefined ? { cluster: input.cluster } : {}),
    ...(input.networkName ? { networkName: input.networkName } : {}),
  };
  commit([...entries, { key, tx }]);
  return tx.id;
}

/** Moves a tracked entry to its terminal state. Unknown ids are ignored. */
export function settleTrackedTx(
  id: string,
  status: Exclude<TrackedTxStatus, "pending">,
  patch: SettleTrackedTxPatch = {},
): void {
  const existing = entries.find((entry) => entry.tx.id === id);
  if (!existing) return;
  const { failure: _failure, ...rest } = existing.tx;
  const failure = status === "failed" ? (patch.failure ?? "reverted") : undefined;
  const tx: TrackedTx = {
    ...rest,
    status,
    settledAt: Date.now(),
    ...(patch.hash !== undefined ? { hash: patch.hash } : {}),
    ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
    ...(patch.explorerUrl !== undefined ? { explorerUrl: patch.explorerUrl } : {}),
    ...(failure !== undefined ? { failure } : {}),
  };
  commit(entries.map((entry) => (entry === existing ? { key: entry.key, tx } : entry)));
  safelyTrack(() => recordTrackedTxSettlement(status, failure));
}

/** Removes an entry (user dismissal or auto-dismiss). */
export function dismissTrackedTx(id: string): void {
  if (!entries.some((entry) => entry.tx.id === id)) return;
  commit(entries.filter((entry) => entry.tx.id !== id));
}

/** Test helper: empties the store and notifies subscribers. */
export function resetTxTracker(): void {
  sequence = 0;
  commit([]);
}

/**
 * Safely runs a tracker side effect: tracking must never break a transaction
 * flow, so any unexpected exception is swallowed.
 */
export function safelyTrack<T>(effect: () => T): T | undefined {
  try {
    return effect();
  } catch {
    return undefined;
  }
}

interface ExplorerChainLike {
  blockExplorers?: { default?: { url?: string | null } | null } | null;
}

/**
 * Builds `<blockExplorers.default.url>/tx/<hash>` from a viem chain. Chains
 * without a block explorer (Foundry / Anvil) yield `null`.
 */
export function buildEvmTxExplorerUrl(
  chain: ExplorerChainLike | null | undefined,
  hash: string,
): string | null {
  const base = chain?.blockExplorers?.default?.url;
  if (typeof base !== "string" || !/^https?:\/\//i.test(base.trim())) return null;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return null;
  return `${base.trim().replace(/\/+$/, "")}/tx/${hash}`;
}

const SOLANA_EXPLORER_TX_BASE = "https://explorer.solana.com/tx/";
const DEFAULT_LOCALNET_RPC_URL = "http://127.0.0.1:8899";

/**
 * Builds a Solana Explorer link: no cluster query for `mainnet-beta`,
 * `?cluster=devnet|testnet` for public test clusters, and
 * `?cluster=custom&customUrl=<rpc>` for localnet (or any other custom cluster
 * with a known RPC URL).
 */
export function buildSolanaTxExplorerUrl(
  signature: string,
  cluster: string | null | undefined,
  rpcUrl?: string | null,
): string | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,100}$/.test(signature)) return null;
  const base = `${SOLANA_EXPLORER_TX_BASE}${signature}`;
  switch (cluster) {
    case "mainnet-beta":
      return base;
    case "devnet":
    case "testnet":
      return `${base}?cluster=${cluster}`;
    case "localnet": {
      const url = rpcUrl?.trim() || DEFAULT_LOCALNET_RPC_URL;
      return `${base}?cluster=custom&customUrl=${encodeURIComponent(url)}`;
    }
    default: {
      const url = rpcUrl?.trim();
      return url ? `${base}?cluster=custom&customUrl=${encodeURIComponent(url)}` : null;
    }
  }
}

/** `0x1234…abcd` / `5Gx9…k2Lm` style short form for toasts. */
export function shortenTxHash(hash: string, lead = 6, tail = 4): string {
  if (hash.length <= lead + tail + 1) return hash;
  return `${hash.slice(0, lead)}…${hash.slice(-tail)}`;
}
