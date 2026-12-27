import { describe, expect, it } from "vitest";

import {
  buildPostCreationEvmKey,
  buildPostCreationSolanaKey,
  consumeOrReadJustCreated,
  dismissJustCreated,
  markMarketJustCreated,
  POST_CREATION_TTL_MS,
} from "../lib/post-creation";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe("post-creation sessionStorage helpers", () => {
  it("builds deterministic EVM and Solana keys without query params", () => {
    expect(
      buildPostCreationEvmKey(
        8453,
        "core",
        "0xAbCd000000000000000000000000000000000001",
        42n,
      ),
    ).toBe("evm:8453:core:0xabcd000000000000000000000000000000000001:42");

    expect(
      buildPostCreationSolanaKey(
        "devnet",
        "pool",
        "Bet1111111111111111111111111111111111111111",
        "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw",
      ),
    ).toBe(
      "solana:devnet:pool:Bet1111111111111111111111111111111111111111:93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw",
    );
  });

  it("marks, reads (non-destructively), consumes, and dismisses cleanly", () => {
    const storage = createMemoryStorage();
    const key = buildPostCreationEvmKey(8453, "order", "0x1111", 7n);
    const now = 1_700_000_000_000;

    expect(consumeOrReadJustCreated(key, { storage, nowMs: now })).toBe(false);
    expect(markMarketJustCreated(key, { storage, nowMs: now })).toBe(true);

    // Repeated non-destructive reads stay true (StrictMode-safe).
    expect(consumeOrReadJustCreated(key, { storage, nowMs: now + 500 })).toBe(true);
    expect(consumeOrReadJustCreated(key, { storage, nowMs: now + 1000 })).toBe(true);

    // Dismiss clears the marker.
    dismissJustCreated(key, { storage });
    expect(consumeOrReadJustCreated(key, { storage, nowMs: now + 1500 })).toBe(false);

    // Consume reads once and removes.
    markMarketJustCreated(key, { storage, nowMs: now });
    expect(
      consumeOrReadJustCreated(key, { storage, consume: true, nowMs: now + 100 }),
    ).toBe(true);
    expect(consumeOrReadJustCreated(key, { storage, nowMs: now + 200 })).toBe(false);
  });

  it("expires stale entries past TTL and handles unavailable or throwing storage safely", () => {
    const storage = createMemoryStorage();
    const key = buildPostCreationSolanaKey("localnet", "core", "Prog1", "Bet1");
    const now = 1_700_000_000_000;

    markMarketJustCreated(key, { storage, nowMs: now });
    expect(
      consumeOrReadJustCreated(key, {
        storage,
        nowMs: now + POST_CREATION_TTL_MS + 1,
      }),
    ).toBe(false);
    expect(storage.length).toBe(0);

    // SSR / null storage returns false without throwing.
    expect(markMarketJustCreated(key, { storage: null })).toBe(false);
    expect(consumeOrReadJustCreated(key, { storage: null })).toBe(false);
    expect(() => dismissJustCreated(key, { storage: null })).not.toThrow();

    // Throwing storage fails closed silently.
    const brokenStorage = {
      ...createMemoryStorage(),
      setItem() {
        throw new Error("QuotaExceededError");
      },
      getItem() {
        throw new Error("SecurityError");
      },
      removeItem() {
        throw new Error("SecurityError");
      },
    } as unknown as Storage;
    expect(markMarketJustCreated(key, { storage: brokenStorage })).toBe(false);
    expect(consumeOrReadJustCreated(key, { storage: brokenStorage })).toBe(false);
    expect(() => dismissJustCreated(key, { storage: brokenStorage })).not.toThrow();
  });
});
