"use client";

import { useSyncExternalStore } from "react";
import { getAddress, isAddress, zeroAddress } from "viem";

import { parseSolanaPubkey } from "../solana/base58";

export const ADDRESS_BOOK_STORAGE_KEY = "openbet.addressBook.v1";
const MAX_NICKNAME_LENGTH = 48;
const MAX_IMPORT_ENTRIES = 500;

export type AddressBookFamily = "evm" | "solana";

export interface AddressBookEntry {
  readonly family: AddressBookFamily;
  /** Normalized map key: lowercase `0x...` for EVM, Base58 pubkey for Solana. */
  readonly address: string;
  /** Canonical display form: EIP-55 checksummed for EVM, Base58 for Solana. */
  readonly displayAddress: string;
  readonly nickname: string;
  readonly updatedAt: number;
}

export interface AddressBookSnapshot {
  readonly version: 1;
  readonly evm: Readonly<Record<string, AddressBookEntry>>;
  readonly solana: Readonly<Record<string, AddressBookEntry>>;
}

export interface NormalizedBookAddress {
  readonly key: string;
  readonly displayAddress: string;
}

const EMPTY_SNAPSHOT: AddressBookSnapshot = Object.freeze({
  version: 1,
  evm: Object.freeze({}),
  solana: Object.freeze({}),
});

const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined = undefined;
let cachedSnapshot: AddressBookSnapshot = EMPTY_SNAPSHOT;
let storageListenerAttached = false;

function getStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === "undefined") return;
  storageListenerAttached = true;
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === ADDRESS_BOOK_STORAGE_KEY) {
      cachedRaw = undefined;
      notifyListeners();
    }
  });
}

/** Validates and normalizes an EVM or Solana address for storage lookup. */
export function normalizeBookAddress(
  family: AddressBookFamily,
  raw: string | null | undefined,
): NormalizedBookAddress | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (family === "evm") {
    if (!isAddress(trimmed, { strict: false })) return null;
    try {
      const checksummed = getAddress(trimmed);
      if (checksummed === zeroAddress) return null;
      return { key: checksummed.toLowerCase(), displayAddress: checksummed };
    } catch {
      return null;
    }
  }

  const pubkey = parseSolanaPubkey(trimmed);
  if (!pubkey) return null;
  return { key: pubkey, displayAddress: pubkey };
}

/** Trims and validates a friend nickname (1..48 visible characters). */
export function sanitizeNickname(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0 || collapsed.length > MAX_NICKNAME_LENGTH) return null;
  return collapsed;
}

function parseStoredSnapshot(raw: string | null): AddressBookSnapshot {
  if (!raw) return EMPTY_SNAPSHOT;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return EMPTY_SNAPSHOT;
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1) return EMPTY_SNAPSHOT;

    const evm: Record<string, AddressBookEntry> = {};
    const solana: Record<string, AddressBookEntry> = {};

    const readBucket = (
      family: AddressBookFamily,
      bucket: unknown,
      target: Record<string, AddressBookEntry>,
    ) => {
      if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return;
      for (const value of Object.values(bucket as Record<string, unknown>)) {
        if (!value || typeof value !== "object") continue;
        const entry = value as Record<string, unknown>;
        const normalized = normalizeBookAddress(
          family,
          typeof entry.displayAddress === "string"
            ? entry.displayAddress
            : typeof entry.address === "string"
              ? entry.address
              : null,
        );
        const nickname = sanitizeNickname(
          typeof entry.nickname === "string" ? entry.nickname : null,
        );
        if (!normalized || !nickname) continue;
        target[normalized.key] = {
          family,
          address: normalized.key,
          displayAddress: normalized.displayAddress,
          nickname,
          updatedAt:
            typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
              ? entry.updatedAt
              : 0,
        };
      }
    };

    readBucket("evm", record.evm, evm);
    readBucket("solana", record.solana, solana);

    return { version: 1, evm, solana };
  } catch {
    return EMPTY_SNAPSHOT;
  }
}

function writeSnapshot(snapshot: AddressBookSnapshot): void {
  const storage = getStorage();
  const serialized = JSON.stringify(snapshot);
  cachedRaw = serialized;
  cachedSnapshot = snapshot;
  if (storage) {
    try {
      storage.setItem(ADDRESS_BOOK_STORAGE_KEY, serialized);
    } catch {
      // Ignore storage quota / private mode failures while keeping in-memory cache consistent.
    }
  }
  notifyListeners();
}

export function getAddressBookSnapshot(): AddressBookSnapshot {
  const storage = getStorage();
  let raw: string | null = null;
  if (storage) {
    try {
      raw = storage.getItem(ADDRESS_BOOK_STORAGE_KEY);
    } catch {
      raw = null;
    }
  } else if (cachedRaw !== undefined) {
    return cachedSnapshot;
  }
  if (raw === cachedRaw) {
    return cachedSnapshot;
  }
  cachedRaw = raw;
  cachedSnapshot = parseStoredSnapshot(raw);
  return cachedSnapshot;
}

export function getServerAddressBookSnapshot(): AddressBookSnapshot {
  return EMPTY_SNAPSHOT;
}

export function subscribeAddressBook(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Reactive local friend address book hook backed by `useSyncExternalStore`. */
export function useAddressBook(): AddressBookSnapshot {
  return useSyncExternalStore(
    subscribeAddressBook,
    getAddressBookSnapshot,
    getServerAddressBookSnapshot,
  );
}

/** Lists entries for one family (or both), sorted alphabetically by nickname. */
export function listAddressBookEntries(
  family?: AddressBookFamily,
  snapshot: AddressBookSnapshot = getAddressBookSnapshot(),
): AddressBookEntry[] {
  const items: AddressBookEntry[] = [];
  if (!family || family === "evm") {
    items.push(...Object.values(snapshot.evm));
  }
  if (!family || family === "solana") {
    items.push(...Object.values(snapshot.solana));
  }
  return items.sort((a, b) => a.nickname.localeCompare(b.nickname));
}

/** Looks up the saved nickname for an EVM or Solana address. */
export function lookupAddressNickname(
  family: AddressBookFamily,
  address: string | null | undefined,
  snapshot: AddressBookSnapshot = getAddressBookSnapshot(),
): string | null {
  const normalized = normalizeBookAddress(family, address);
  if (!normalized) return null;
  return snapshot[family][normalized.key]?.nickname ?? null;
}

/** Finds saved friends matching a nickname or address prefix (case-insensitive). */
export function findAddressBookMatches(
  family: AddressBookFamily,
  query: string,
  snapshot: AddressBookSnapshot = getAddressBookSnapshot(),
): AddressBookEntry[] {
  const entries = listAddressBookEntries(family, snapshot);
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return entries;
  return entries.filter(
    (entry) =>
      entry.nickname.toLowerCase().includes(trimmed) ||
      entry.address.toLowerCase().includes(trimmed) ||
      entry.displayAddress.toLowerCase().includes(trimmed),
  );
}

/** Adds or updates a friend nickname for the given family and address. */
export function upsertAddressBookEntry(
  family: AddressBookFamily,
  rawAddress: string,
  rawNickname: string,
): { ok: true; entry: AddressBookEntry } | { ok: false; error: "invalid-address" | "invalid-nickname" } {
  const normalized = normalizeBookAddress(family, rawAddress);
  if (!normalized) return { ok: false, error: "invalid-address" };
  const nickname = sanitizeNickname(rawNickname);
  if (!nickname) return { ok: false, error: "invalid-nickname" };

  const current = getAddressBookSnapshot();
  const entry: AddressBookEntry = {
    family,
    address: normalized.key,
    displayAddress: normalized.displayAddress,
    nickname,
    updatedAt: Date.now(),
  };

  const next: AddressBookSnapshot = {
    version: 1,
    evm: family === "evm" ? { ...current.evm, [normalized.key]: entry } : current.evm,
    solana: family === "solana" ? { ...current.solana, [normalized.key]: entry } : current.solana,
  };
  writeSnapshot(next);
  return { ok: true, entry };
}

/** Removes a saved friend entry by address. */
export function removeAddressBookEntry(
  family: AddressBookFamily,
  rawAddress: string,
): boolean {
  const normalized = normalizeBookAddress(family, rawAddress);
  if (!normalized) return false;
  const current = getAddressBookSnapshot();
  if (!(normalized.key in current[family])) return false;

  const nextBucket = { ...current[family] };
  delete nextBucket[normalized.key];
  const next: AddressBookSnapshot = {
    version: 1,
    evm: family === "evm" ? nextBucket : current.evm,
    solana: family === "solana" ? nextBucket : current.solana,
  };
  writeSnapshot(next);
  return true;
}

/** Clears all saved friend entries (and resets the module cache). */
export function clearAddressBook(): void {
  const storage = getStorage();
  if (storage) {
    try {
      storage.removeItem(ADDRESS_BOOK_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
  cachedRaw = null;
  cachedSnapshot = EMPTY_SNAPSHOT;
  notifyListeners();
}

export interface ExportedAddressBookEntry {
  readonly family: AddressBookFamily;
  readonly address: string;
  readonly nickname: string;
}

export interface ExportedAddressBookPayload {
  readonly version: 1;
  readonly entries: ExportedAddressBookEntry[];
}

/** Serializes the address book into a portable validated JSON string. */
export function exportAddressBookJson(
  snapshot: AddressBookSnapshot = getAddressBookSnapshot(),
): string {
  const payload: ExportedAddressBookPayload = {
    version: 1,
    entries: listAddressBookEntries(undefined, snapshot).map((entry) => ({
      family: entry.family,
      address: entry.displayAddress,
      nickname: entry.nickname,
    })),
  };
  return JSON.stringify(payload, null, 2);
}

/** Validates an exported address book JSON string without mutating storage. */
export function parseAddressBookImportJson(
  rawJson: string,
):
  | {
      ok: true;
      entries: Array<{
        family: AddressBookFamily;
        key: string;
        displayAddress: string;
        nickname: string;
      }>;
    }
  | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: "Invalid JSON syntax." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Expected a JSON object." };
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) {
    return { ok: false, error: "Unsupported address book version." };
  }
  if (!Array.isArray(record.entries)) {
    return { ok: false, error: "Missing entries array." };
  }
  if (record.entries.length > MAX_IMPORT_ENTRIES) {
    return { ok: false, error: "Too many entries in import payload." };
  }

  const validated: Array<{
    family: AddressBookFamily;
    key: string;
    displayAddress: string;
    nickname: string;
  }> = [];

  for (const item of record.entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: "Malformed entry in address book JSON." };
    }
    const row = item as Record<string, unknown>;
    if (row.family !== "evm" && row.family !== "solana") {
      return { ok: false, error: "Entry family must be 'evm' or 'solana'." };
    }
    const normalized = normalizeBookAddress(
      row.family,
      typeof row.address === "string" ? row.address : null,
    );
    if (!normalized) {
      return { ok: false, error: "Entry contains an invalid wallet address." };
    }
    const nickname = sanitizeNickname(
      typeof row.nickname === "string" ? row.nickname : null,
    );
    if (!nickname) {
      return { ok: false, error: "Entry contains an invalid nickname." };
    }
    validated.push({
      family: row.family,
      key: normalized.key,
      displayAddress: normalized.displayAddress,
      nickname,
    });
  }

  return { ok: true, entries: validated };
}

/** Validates and imports an address book JSON backup (merging by default). */
export function importAddressBookJson(
  rawJson: string,
  mode: "merge" | "replace" = "merge",
): { ok: true; imported: number } | { ok: false; error: string } {
  const parsed = parseAddressBookImportJson(rawJson);
  if (!parsed.ok) return parsed;

  const current = mode === "replace" ? EMPTY_SNAPSHOT : getAddressBookSnapshot();
  const evm: Record<string, AddressBookEntry> = { ...current.evm };
  const solana: Record<string, AddressBookEntry> = { ...current.solana };
  const now = Date.now();

  for (const item of parsed.entries) {
    const entry: AddressBookEntry = {
      family: item.family,
      address: item.key,
      displayAddress: item.displayAddress,
      nickname: item.nickname,
      updatedAt: now,
    };
    if (item.family === "evm") {
      evm[item.key] = entry;
    } else {
      solana[item.key] = entry;
    }
  }

  writeSnapshot({ version: 1, evm, solana });
  return { ok: true, imported: parsed.entries.length };
}
