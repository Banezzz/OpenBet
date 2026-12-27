import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAddress, zeroAddress, type Address } from "viem";

import {
  ADDRESS_BOOK_STORAGE_KEY,
  clearAddressBook,
  exportAddressBookJson,
  findAddressBookMatches,
  getAddressBookSnapshot,
  importAddressBookJson,
  listAddressBookEntries,
  lookupAddressNickname,
  normalizeBookAddress,
  parseAddressBookImportJson,
  removeAddressBookEntry,
  sanitizeNickname,
  subscribeAddressBook,
  upsertAddressBookEntry,
} from "../lib/address-book";
import {
  clearNameResolutionCache,
  isEnsLikeName,
  isSnsName,
  primeReverseNameCache,
  resolveDisplayLabel,
  resolveEvmAddressToName,
  resolveEvmNameToAddress,
  resolveInputToAddress,
  resolveSnsAddressToName,
  resolveSnsNameToAddress,
  type EnsClientLike,
} from "../lib/name-resolution";
import { AddressBadge, FriendAddressQuickPick } from "../components/shared/AddressBadge";

(globalThis as unknown as { React: typeof React }).React = React;

vi.mock("../components/Providers", async () => {
  const i18n = await vi.importActual<typeof import("../i18n")>("../i18n");
  return {
    useI18n: () => ({
      locale: "en" as const,
      setLocale: () => {},
      dict: i18n.getDictionary("en"),
    }),
  };
});

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) ?? null) : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

const ALICE_EVM = getAddress("0x1111111111111111111111111111111111111111");
const BOB_EVM = getAddress("0x2222222222222222222222222222222222222222");
const ALICE_SOL = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const BOB_SOL = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";

describe("address-book", () => {
  let storage: MemoryStorage;

  beforeEach(() => {
    storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    clearAddressBook();
    clearNameResolutionCache();
  });

  afterEach(() => {
    clearAddressBook();
    clearNameResolutionCache();
    vi.unstubAllGlobals();
  });

  it("normalizes EVM and Solana addresses and rejects zero/default/malformed inputs", () => {
    expect(normalizeBookAddress("evm", ALICE_EVM.toLowerCase())).toEqual({
      key: ALICE_EVM.toLowerCase(),
      displayAddress: ALICE_EVM,
    });
    expect(normalizeBookAddress("evm", zeroAddress)).toBeNull();
    expect(normalizeBookAddress("evm", "not-an-address")).toBeNull();

    expect(normalizeBookAddress("solana", ALICE_SOL)).toEqual({
      key: ALICE_SOL,
      displayAddress: ALICE_SOL,
    });
    expect(
      normalizeBookAddress("solana", "11111111111111111111111111111111"),
    ).toBeNull();
    expect(normalizeBookAddress("solana", "invalid!base58")).toBeNull();

    expect(sanitizeNickname("  Alice   Smith ")).toBe("Alice Smith");
    expect(sanitizeNickname("   ")).toBeNull();
    expect(sanitizeNickname("a".repeat(49))).toBeNull();
  });

  it("supports upsert, lookup, search, removal, and store subscriptions", () => {
    const events: number[] = [];
    const unsubscribe = subscribeAddressBook(() => events.push(1));

    const added = upsertAddressBookEntry("evm", ALICE_EVM.toLowerCase(), "Alice");
    expect(added.ok).toBe(true);
    expect(storage.getItem(ADDRESS_BOOK_STORAGE_KEY)).toContain("Alice");

    expect(lookupAddressNickname("evm", ALICE_EVM)).toBe("Alice");
    expect(lookupAddressNickname("evm", ALICE_EVM.toLowerCase())).toBe("Alice");

    const updated = upsertAddressBookEntry("evm", ALICE_EVM, "Alice (Base)");
    expect(updated.ok).toBe(true);
    expect(lookupAddressNickname("evm", ALICE_EVM)).toBe("Alice (Base)");

    expect(upsertAddressBookEntry("solana", ALICE_SOL, "SolAlice").ok).toBe(true);
    expect(listAddressBookEntries("evm")).toHaveLength(1);
    expect(listAddressBookEntries("solana")).toHaveLength(1);
    expect(listAddressBookEntries()).toHaveLength(2);

    expect(findAddressBookMatches("evm", "base")).toHaveLength(1);
    expect(findAddressBookMatches("evm", "nobody")).toHaveLength(0);

    expect(removeAddressBookEntry("evm", ALICE_EVM)).toBe(true);
    expect(removeAddressBookEntry("evm", ALICE_EVM)).toBe(false);
    expect(lookupAddressNickname("evm", ALICE_EVM)).toBeNull();

    unsubscribe();
    expect(events.length).toBeGreaterThanOrEqual(4);
  });

  it("validates JSON export/import round-trips and rejects malformed backups", () => {
    upsertAddressBookEntry("evm", ALICE_EVM, "Alice");
    upsertAddressBookEntry("solana", ALICE_SOL, "SolAlice");

    const exported = exportAddressBookJson();
    clearAddressBook();
    expect(listAddressBookEntries()).toHaveLength(0);

    const imported = importAddressBookJson(exported, "replace");
    expect(imported).toEqual({ ok: true, imported: 2 });
    expect(lookupAddressNickname("evm", ALICE_EVM)).toBe("Alice");
    expect(lookupAddressNickname("solana", ALICE_SOL)).toBe("SolAlice");

    // Merge mode keeps existing entries while adding new ones.
    const extraPayload = JSON.stringify({
      version: 1,
      entries: [{ family: "evm", address: BOB_EVM, nickname: "Bob" }],
    });
    expect(importAddressBookJson(extraPayload, "merge")).toEqual({ ok: true, imported: 1 });
    expect(listAddressBookEntries("evm")).toHaveLength(2);

    expect(parseAddressBookImportJson("{bad json").ok).toBe(false);
    expect(parseAddressBookImportJson(JSON.stringify({ version: 2, entries: [] })).ok).toBe(
      false,
    );
    expect(
      parseAddressBookImportJson(
        JSON.stringify({
          version: 1,
          entries: [{ family: "evm", address: zeroAddress, nickname: "Zero" }],
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseAddressBookImportJson(
        JSON.stringify({
          version: 1,
          entries: [{ family: "cosmos", address: ALICE_EVM, nickname: "Bad" }],
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseAddressBookImportJson(
        JSON.stringify({
          version: 1,
          entries: [{ family: "evm", address: ALICE_EVM, nickname: "   " }],
        }),
      ).ok,
    ).toBe(false);
  });
});

describe("name-resolution", () => {
  let storage: MemoryStorage;

  beforeEach(() => {
    storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    clearAddressBook();
    clearNameResolutionCache();
  });

  afterEach(() => {
    clearAddressBook();
    clearNameResolutionCache();
    vi.unstubAllGlobals();
  });

  it("recognizes ENS, Basenames, and SNS identifiers", () => {
    expect(isEnsLikeName("vitalik.eth")).toBe(true);
    expect(isEnsLikeName("alice.base.eth")).toBe(true);
    expect(isEnsLikeName("alice.sol")).toBe(false);
    expect(isEnsLikeName("bad name.eth")).toBe(false);

    expect(isSnsName("bonfida.sol")).toBe(true);
    expect(isSnsName("sub.bonfida.sol")).toBe(true);
    expect(isSnsName("vitalik.eth")).toBe(false);
  });

  it("prioritizes local friend nicknames over cached ENS/SNS names", () => {
    primeReverseNameCache("evm", ALICE_EVM, "alice.eth");
    expect(resolveDisplayLabel({ family: "evm", address: ALICE_EVM })).toMatchObject({
      label: "alice.eth",
      source: "name",
    });

    upsertAddressBookEntry("evm", ALICE_EVM, "Best Friend");
    expect(
      resolveDisplayLabel({
        family: "evm",
        address: ALICE_EVM,
        snapshot: getAddressBookSnapshot(),
      }),
    ).toMatchObject({
      label: "Best Friend",
      source: "friend",
    });
  });

  it("caches ENS forward & reverse lookups and degrades silently when offline", async () => {
    const getEnsAddress = vi.fn(async ({ name }: { name: string }): Promise<Address | null> =>
      name === "alice.eth" ? ALICE_EVM : null,
    );
    const getEnsName = vi.fn(async ({ address }: { address: Address }): Promise<string | null> =>
      address.toLowerCase() === BOB_EVM.toLowerCase() ? "bob.base.eth" : null,
    );
    const client: EnsClientLike = { getEnsAddress, getEnsName };

    const first = await resolveEvmNameToAddress("Alice.eth", { client });
    const second = await resolveEvmNameToAddress("alice.eth", { client });
    expect(first).toBe(ALICE_EVM);
    expect(second).toBe(ALICE_EVM);
    expect(getEnsAddress).toHaveBeenCalledTimes(1);

    // Forward resolution also primes the reverse cache for immediate display.
    expect(resolveDisplayLabel({ family: "evm", address: ALICE_EVM })).toMatchObject({
      label: "alice.eth",
      source: "name",
    });

    const rev1 = await resolveEvmAddressToName(BOB_EVM, { client });
    const rev2 = await resolveEvmAddressToName(BOB_EVM, { client });
    expect(rev1).toBe("bob.base.eth");
    expect(rev2).toBe("bob.base.eth");
    expect(getEnsName).toHaveBeenCalledTimes(1);

    // Offline / throwing RPC degrades silently to null.
    const failingClient: EnsClientLike = {
      getEnsAddress: async () => {
        throw new Error("network offline");
      },
      getEnsName: async () => {
        throw new Error("network offline");
      },
    };
    expect(await resolveEvmNameToAddress("offline.eth", { client: failingClient })).toBeNull();
    expect(
      await resolveEvmAddressToName(
        "0x3333333333333333333333333333333333333333",
        { client: failingClient },
      ),
    ).toBeNull();
  });

  it("resolves .sol domains via SNS proxy with caching and offline fallback", async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/resolve/alice")) {
        return new Response(JSON.stringify({ s: "ok", result: ALICE_SOL }), { status: 200 });
      }
      if (url.endsWith(`/favorite-domain/${BOB_SOL}`)) {
        return new Response(JSON.stringify({ s: "ok", result: { reverse: "bob" } }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    expect(await resolveSnsNameToAddress("alice.sol", { fetchFn: mockFetch })).toBe(ALICE_SOL);
    expect(await resolveSnsNameToAddress("alice.sol", { fetchFn: mockFetch })).toBe(ALICE_SOL);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    expect(await resolveSnsAddressToName(BOB_SOL, { fetchFn: mockFetch })).toBe("bob.sol");
    expect(await resolveSnsAddressToName(BOB_SOL, { fetchFn: mockFetch })).toBe("bob.sol");
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const offlineFetch = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await resolveSnsNameToAddress("offline.sol", { fetchFn: offlineFetch })).toBeNull();
  });

  it("resolves typed nicknames before remote lookups in resolveInputToAddress", async () => {
    upsertAddressBookEntry("evm", ALICE_EVM, "Alice");
    const ensClient: EnsClientLike = {
      getEnsAddress: vi.fn(async () => BOB_EVM),
      getEnsName: vi.fn(async () => null),
    };

    const byFriend = await resolveInputToAddress({
      family: "evm",
      query: "alice",
      ensClient,
    });
    expect(byFriend).toEqual({ address: ALICE_EVM, label: "Alice", source: "friend" });
    expect(ensClient.getEnsAddress).not.toHaveBeenCalled();

    const byEns = await resolveInputToAddress({
      family: "evm",
      query: "bob.eth",
      ensClient,
    });
    expect(byEns).toEqual({ address: BOB_EVM, label: "bob.eth", source: "ens" });
  });

  it("renders AddressBadge tooltip and FriendAddressQuickPick cleanly in SSR", () => {
    primeReverseNameCache("evm", ALICE_EVM, "alice.eth");
    const badgeHtml = renderToStaticMarkup(
      React.createElement(AddressBadge, {
        family: "evm",
        address: ALICE_EVM,
        showShortAddress: true,
      }),
    );
    expect(badgeHtml).toContain("alice.eth");
    expect(badgeHtml).toContain(`title="${ALICE_EVM}"`);

    const emptyQuickPick = renderToStaticMarkup(
      React.createElement(FriendAddressQuickPick, {
        family: "evm",
        value: "",
        onSelect: () => {},
      }),
    );
    expect(emptyQuickPick).toBe("");

    const ensQuickPick = renderToStaticMarkup(
      React.createElement(FriendAddressQuickPick, {
        family: "evm",
        value: "vitalik.eth",
        onSelect: () => {},
      }),
    );
    expect(ensQuickPick).toContain("vitalik.eth");
  });
});
