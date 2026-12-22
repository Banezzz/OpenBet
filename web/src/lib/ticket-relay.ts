import { getAddress, isAddress, zeroAddress } from "viem";

import { isSolanaCluster } from "../config/solana";

export const TICKET_RELAY_KINDS = [
  "evm-mutual-resolve",
  "evm-pool-invite",
  "evm-witness-vote",
  "evm-optimistic-arbitrate",
  "solana-mutual-resolve",
  "solana-pool-invite",
  "solana-witness-vote",
  "solana-optimistic-arbitrate",
  "evm-order-invite",
  "solana-order-invite",
] as const;

export type TicketRelayKind = (typeof TICKET_RELAY_KINDS)[number];
export type RelayTicketKind = TicketRelayKind;
export const RELAY_TICKET_KINDS = TICKET_RELAY_KINDS;

const TICKET_RELAY_KIND_SET: ReadonlySet<string> = new Set(TICKET_RELAY_KINDS);
const MAX_UINT256 = (1n << 256n) - 1n;

function assertTicketKind(kind: unknown): TicketRelayKind {
  if (typeof kind !== "string" || !TICKET_RELAY_KIND_SET.has(kind)) {
    throw new RangeError(`Unsupported relay ticket kind: ${String(kind)}`);
  }
  return kind as TicketRelayKind;
}

function parseEvmMarketId(value: bigint | string | number): bigint {
  let parsed: bigint;
  if (typeof value === "bigint") {
    parsed = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new RangeError("marketId must be a safe integer");
    parsed = BigInt(value);
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) throw new RangeError("marketId must be a decimal integer");
    parsed = BigInt(trimmed);
  } else {
    throw new RangeError("marketId must be a bigint, number, or decimal string");
  }
  if (parsed < 0n || parsed > MAX_UINT256) {
    throw new RangeError("marketId must be a uint256");
  }
  return parsed;
}

/**
 * Canonical relay market key for EVM markets:
 *   evm:<chainId>:<lowercase contract address>:<decimal marketId>
 */
export function buildEvmTicketMarketKey(
  chainId: number,
  contractAddress: string,
  marketId: bigint | string | number,
): string {
  if (!Number.isInteger(chainId) || chainId <= 0 || chainId > Number.MAX_SAFE_INTEGER) {
    throw new RangeError("chainId must be a positive safe integer");
  }
  if (typeof contractAddress !== "string" || !isAddress(contractAddress.trim())) {
    throw new RangeError("contractAddress must be a valid EVM address");
  }
  const checksummed = getAddress(contractAddress.trim());
  if (checksummed === zeroAddress) {
    throw new RangeError("contractAddress must not be the zero address");
  }
  return `evm:${chainId}:${checksummed.toLowerCase()}:${parseEvmMarketId(marketId).toString()}`;
}

/**
 * Canonical relay market key for Solana markets. Base58 is case-sensitive, so
 * both program and market PDA strings preserve their exact case and are only
 * trimmed of surrounding whitespace.
 */
export function buildSolanaTicketMarketKey(
  cluster: string,
  programId: string,
  marketPda: string,
): string {
  if (typeof cluster !== "string" || !isSolanaCluster(cluster)) {
    throw new RangeError("cluster must be 'mainnet-beta', 'devnet', or 'localnet'");
  }
  if (typeof programId !== "string" || programId.trim() === "") {
    throw new RangeError("programId must be a non-empty Base58 pubkey");
  }
  if (typeof marketPda !== "string" || marketPda.trim() === "") {
    throw new RangeError("marketPda must be a non-empty Base58 pubkey");
  }
  return `solana:${cluster}:${programId.trim()}:${marketPda.trim()}`;
}

function normalizeCompanionBaseUrl(companionUrl: string): string {
  if (typeof companionUrl !== "string") {
    throw new RangeError("companionUrl must be a non-empty URL");
  }
  const trimmed = companionUrl.trim().replace(/\/+$/, "");
  if (!trimmed) throw new RangeError("companionUrl must be a non-empty URL");
  return trimmed;
}

function resolveFetch(fetchImpl?: typeof fetch): typeof fetch {
  const candidate = fetchImpl ?? (globalThis as { fetch?: typeof fetch }).fetch;
  if (typeof candidate !== "function") {
    throw new Error("fetch is not available");
  }
  return candidate;
}

function isResponseOk(response: unknown): boolean {
  if (!response || typeof response !== "object") return false;
  const candidate = response as { ok?: unknown; status?: unknown };
  if (typeof candidate.ok === "boolean") return candidate.ok;
  if (typeof candidate.status === "number") {
    return candidate.status >= 200 && candidate.status < 300;
  }
  return true;
}

export interface PublishTicketToRelayParams {
  companionUrl: string;
  ticketKind: TicketRelayKind;
  marketKey: string;
  rawTicket: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface RelayTicketRecord {
  ticketKind: TicketRelayKind;
  marketKey: string;
  rawTicket: string;
}

/**
 * Publishes one canonical, already-signed ticket JSON to the untrusted relay.
 * The relay only provides availability; receivers must still re-verify the
 * ticket cryptographically via `fetchTicketsFromRelay`.
 */
export async function publishTicketToRelay(
  params: PublishTicketToRelayParams,
): Promise<boolean> {
  const base = normalizeCompanionBaseUrl(params.companionUrl);
  const ticketKind = assertTicketKind(params.ticketKind);
  if (typeof params.marketKey !== "string" || params.marketKey.trim() === "") {
    throw new RangeError("marketKey must be a non-empty string");
  }
  if (typeof params.rawTicket !== "string" || params.rawTicket.trim() === "") {
    throw new RangeError("rawTicket must be a non-empty string");
  }
  const fetchImpl = resolveFetch(params.fetchImpl);
  const body: RelayTicketRecord = {
    ticketKind,
    marketKey: params.marketKey.trim(),
    rawTicket: params.rawTicket,
  };
  const response = await fetchImpl(`${base}/v1/tickets`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  return isResponseOk(response);
}

export interface FetchTicketsFromRelayParams {
  companionUrl: string;
  ticketKind: TicketRelayKind;
  marketKey: string;
  verifyTicket: (
    rawTicket: string,
  ) =>
    | boolean
    | { valid: boolean }
    | Promise<boolean | { valid: boolean }>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

function extractRawTicket(item: unknown): string | null {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const record = item as Record<string, unknown>;
  for (const key of ["rawTicket", "ticket", "ticketJson", "payload", "data"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value;
    if (value && typeof value === "object") return JSON.stringify(value);
  }
  return JSON.stringify(item);
}

function parseComparableMarketKey(
  key: string,
): { family: "evm"; id: string } | { family: "solana"; id: string } | { family: "raw"; id: string } {
  const trimmed = key.trim();
  if (trimmed.startsWith("evm:")) {
    const parts = trimmed.split(":");
    if (
      parts.length === 4 &&
      /^\d+$/.test(parts[1]) &&
      /^0x[0-9a-fA-F]{40}$/.test(parts[2]) &&
      /^\d+$/.test(parts[3])
    ) {
      return {
        family: "evm",
        id: `${BigInt(parts[1]).toString()}:${parts[2].toLowerCase()}:${BigInt(parts[3]).toString()}`,
      };
    }
    if (
      parts.length === 5 &&
      /^\d+$/.test(parts[1]) &&
      (parts[2] === "core" || parts[2] === "pool" || parts[2] === "market" || parts[2] === "order") &&
      /^0x[0-9a-fA-F]{40}$/.test(parts[3]) &&
      /^\d+$/.test(parts[4])
    ) {
      return {
        family: "evm",
        id: `${BigInt(parts[1]).toString()}:${parts[3].toLowerCase()}:${BigInt(parts[4]).toString()}`,
      };
    }
  }
  if (trimmed.startsWith("solana:")) {
    const parts = trimmed.split(":");
    if (parts.length === 3 && parts[1] && parts[2]) {
      return { family: "solana", id: `${parts[1]}:${parts[2]}` };
    }
    if (parts.length === 4 && isSolanaCluster(parts[1]) && parts[2] && parts[3]) {
      return { family: "solana", id: `${parts[2]}:${parts[3]}` };
    }
  }
  return { family: "raw", id: trimmed };
}

function marketKeysEquivalent(a: string, b: string): boolean {
  if (a === b) return true;
  const left = parseComparableMarketKey(a);
  const right = parseComparableMarketKey(b);
  return left.family === right.family && left.id === right.id;
}

function rawTicketMatchesQuery(
  rawTicket: string,
  ticketKind: TicketRelayKind,
  marketKey: string,
): boolean {
  if (!rawTicket.trim().startsWith("{")) return true;
  try {
    const parsed: unknown = JSON.parse(rawTicket);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return true;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.marketKey === "string" &&
      record.marketKey.trim() !== "" &&
      !marketKeysEquivalent(record.marketKey, marketKey)
    ) {
      return false;
    }
    for (const key of ["ticketKind", "kind", "relayTicketKind"] as const) {
      const value = record[key];
      if (typeof value === "string" && TICKET_RELAY_KIND_SET.has(value) && value !== ticketKind) {
        return false;
      }
    }
    return true;
  } catch {
    return true;
  }
}

function itemMatchesQuery(
  item: unknown,
  ticketKind: TicketRelayKind,
  marketKey: string,
): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return true;
  const record = item as Record<string, unknown>;
  if (
    typeof record.marketKey === "string" &&
    record.marketKey.trim() !== "" &&
    !marketKeysEquivalent(record.marketKey, marketKey)
  ) {
    return false;
  }
  for (const key of ["ticketKind", "kind", "relayTicketKind"] as const) {
    const value = record[key];
    if (typeof value === "string" && TICKET_RELAY_KIND_SET.has(value) && value !== ticketKind) {
      return false;
    }
  }
  return true;
}

function extractResponseItems(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== "object") return [];
  const record = body as Record<string, unknown>;
  for (const key of ["tickets", "items", "results", "data"] as const) {
    const value = record[key];
    if (Array.isArray(value)) return value;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const nested = value as Record<string, unknown>;
      for (const nestedKey of ["tickets", "items"] as const) {
        if (Array.isArray(nested[nestedKey])) return nested[nestedKey] as unknown[];
      }
    }
  }
  return [];
}

/**
 * Fetches relay tickets for a market and returns ONLY tickets whose
 * cryptographic validity was re-confirmed by the caller's `verifyTicket`
 * callback locally. Malformed, mismatched, or forged relay entries are dropped.
 */
export async function fetchTicketsFromRelay(
  params: FetchTicketsFromRelayParams,
): Promise<string[]> {
  const base = normalizeCompanionBaseUrl(params.companionUrl);
  const ticketKind = assertTicketKind(params.ticketKind);
  if (typeof params.marketKey !== "string" || params.marketKey.trim() === "") {
    throw new RangeError("marketKey must be a non-empty string");
  }
  if (typeof params.verifyTicket !== "function") {
    throw new TypeError("verifyTicket callback is required");
  }
  const marketKey = params.marketKey.trim();
  const query = new URLSearchParams();
  query.set("marketKey", marketKey);
  query.set("ticketKind", ticketKind);
  const fetchImpl = resolveFetch(params.fetchImpl);
  const response = await fetchImpl(`${base}/v1/tickets?${query.toString()}`, {
    method: "GET",
    ...(params.signal ? { signal: params.signal } : {}),
  });
  if (!isResponseOk(response)) {
    throw new Error(`Ticket relay request failed with status ${String((response as { status?: unknown }).status ?? "unknown")}`);
  }

  let body: unknown;
  const candidate = response as { json?: () => Promise<unknown>; text?: () => Promise<string> };
  if (typeof candidate.json === "function") {
    body = await candidate.json();
  } else if (typeof candidate.text === "function") {
    const text = await candidate.text();
    body = text.trim() ? JSON.parse(text) : [];
  } else {
    return [];
  }

  const verified: string[] = [];
  for (const item of extractResponseItems(body)) {
    if (!itemMatchesQuery(item, ticketKind, marketKey)) continue;
    const rawTicket = extractRawTicket(item);
    if (!rawTicket) continue;
    if (!rawTicketMatchesQuery(rawTicket, ticketKind, marketKey)) continue;
    let verificationResult: boolean | { valid: boolean } = false;
    try {
      verificationResult = await params.verifyTicket(rawTicket);
    } catch {
      continue;
    }
    const accepted =
      typeof verificationResult === "boolean"
        ? verificationResult
        : Boolean(verificationResult && verificationResult.valid === true);
    if (accepted) verified.push(rawTicket);
  }
  return verified;
}
