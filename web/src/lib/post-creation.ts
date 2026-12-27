export const POST_CREATION_STORAGE_PREFIX = "openbet:just-created:";
export const POST_CREATION_TTL_MS = 15 * 60 * 1000;

export type PostCreationMarketKind = "core" | "pool" | "order";

/**
 * Canonical `marketKey` for EVM markets, shared by creation desks and detail views.
 * Format: `evm:<chainId>:<kind>:<lowercaseContract>:<id>`
 */
export function buildPostCreationEvmKey(
  chainId: number,
  kind: PostCreationMarketKind,
  contract: string,
  id: bigint | string | number,
): string {
  return `evm:${chainId}:${kind}:${contract.trim().toLowerCase()}:${id.toString()}`;
}

/**
 * Canonical `marketKey` for Solana markets, shared by creation desks and detail views.
 * Format: `solana:<cluster>:<kind>:<program>:<market>`
 */
export function buildPostCreationSolanaKey(
  cluster: string,
  kind: PostCreationMarketKind,
  program: string,
  market: string,
): string {
  return `solana:${cluster.trim()}:${kind}:${program.trim()}:${market.trim()}`;
}

function resolveSessionStorage(override?: Storage | null): Storage | null {
  if (override !== undefined) return override;
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function storageKeyFor(marketKey: string): string | null {
  const normalized = marketKey.trim();
  if (!normalized) return null;
  return `${POST_CREATION_STORAGE_PREFIX}${normalized}`;
}

/**
 * Mark a market as just created in `sessionStorage` without modifying any URL
 * query parameters. Returns `true` if stored, `false` when unavailable.
 */
export function markMarketJustCreated(
  marketKey: string,
  options?: { nowMs?: number; storage?: Storage | null },
): boolean {
  const key = storageKeyFor(marketKey);
  if (!key) return false;
  const storage = resolveSessionStorage(options?.storage);
  if (!storage) return false;
  const createdAt = options?.nowMs ?? Date.now();
  try {
    storage.setItem(key, JSON.stringify({ createdAt }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Check whether `marketKey` was recently created in the current browser session.
 * Defaults to non-destructive read (`consume: false`) so React StrictMode double
 * effects do not discard the card on initial mount; pass `{ consume: true }` to
 * read and clear atomically. Expired entries are automatically cleaned up.
 */
export function consumeOrReadJustCreated(
  marketKey: string,
  options?: {
    consume?: boolean;
    nowMs?: number;
    ttlMs?: number;
    storage?: Storage | null;
  },
): boolean {
  const key = storageKeyFor(marketKey);
  if (!key) return false;
  const storage = resolveSessionStorage(options?.storage);
  if (!storage) return false;
  try {
    const raw = storage.getItem(key);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { createdAt?: unknown };
    const createdAt = Number(parsed?.createdAt);
    const nowMs = options?.nowMs ?? Date.now();
    const ttlMs = options?.ttlMs ?? POST_CREATION_TTL_MS;
    if (!Number.isFinite(createdAt) || nowMs - createdAt > ttlMs || createdAt > nowMs + 60_000) {
      storage.removeItem(key);
      return false;
    }
    if (options?.consume === true) {
      storage.removeItem(key);
    }
    return true;
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      // Best-effort cleanup.
    }
    return false;
  }
}

/**
 * Explicitly dismiss the post-creation banner for `marketKey`.
 */
export function dismissJustCreated(
  marketKey: string,
  options?: { storage?: Storage | null },
): void {
  const key = storageKeyFor(marketKey);
  if (!key) return;
  const storage = resolveSessionStorage(options?.storage);
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Storage removal is best-effort.
  }
}
