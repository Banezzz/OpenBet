import {
  parseMarketQuery,
  parseSolanaMarketQuery,
  type ParsedMarketQuery,
  type ParsedSolanaMarketQuery,
} from "../lib/links";

export type MarketRoute =
  | { view: "explorer" }
  | { view: "create-hub" }
  | { view: "core-desk" }
  | { view: "pool-desk" }
  | { view: "order-desk" }
  | { view: "portfolio" }
  | { view: "solana-explorer" }
  | { view: "solana-create-hub" }
  | { view: "solana-core-desk" }
  | { view: "solana-pool-desk" }
  | { view: "solana-order-desk" }
  | { view: "solana-portfolio" }
  | { view: "invalid"; reason: "market-query" }
  | { view: "core-detail"; market: ParsedMarketQuery }
  | { view: "pool-detail"; market: ParsedMarketQuery }
  | { view: "order-detail"; market: ParsedMarketQuery }
  | { view: "solana-core-detail"; market: ParsedSolanaMarketQuery }
  | { view: "solana-pool-detail"; market: ParsedSolanaMarketQuery }
  | { view: "solana-order-detail"; market: ParsedSolanaMarketQuery };

const MARKET_QUERY_KEYS = [
  "chain",
  "kind",
  "contract",
  "id",
  "payload",
  "inviteBettor",
  "inviteDeadline",
  "inviteSig",
  "cid",
] as const;

function hasMarketQueryParams(params: URLSearchParams): boolean {
  return MARKET_QUERY_KEYS.some((key) => params.has(key));
}

const EVM_ONLY_KEYS = ["chain", "contract", "id"] as const;
const SOLANA_ONLY_KEYS = ["cluster", "program", "market"] as const;
const SOLANA_DETAIL_KEYS = [
  "kind",
  "payload",
  "inviteBettor",
  "inviteDeadline",
  "inviteSig",
  "cid",
] as const;

/**
 * Resolves the top-level page route from URL search params.
 *
 * Routing is disjoint and fail-closed: mixed EVM + Solana query parameters,
 * unknown `family` values, and malformed market parameters all resolve to
 * `{ view: "invalid", reason: "market-query" }`. EVM deep links keep their
 * existing behavior unchanged.
 */
export function resolveMarketRoute(input: URLSearchParams | string): MarketRoute {
  const params =
    typeof input === "string"
      ? new URLSearchParams(input.startsWith("?") ? input.slice(1) : input)
      : input;

  const family = params.get("family");
  if (family !== null && family !== "evm" && family !== "solana") {
    return { view: "invalid", reason: "market-query" };
  }

  const hasEvmOnlyKeys = EVM_ONLY_KEYS.some((key) => params.has(key));
  const hasSolanaOnlyKeys = SOLANA_ONLY_KEYS.some((key) => params.has(key));

  if (
    (family === "solana" && hasEvmOnlyKeys) ||
    (family === "evm" && hasSolanaOnlyKeys) ||
    (hasEvmOnlyKeys && hasSolanaOnlyKeys)
  ) {
    return { view: "invalid", reason: "market-query" };
  }

  const view = params.get("view");

  if (family === "solana" || hasSolanaOnlyKeys) {
    const hasSolanaDetailKeys =
      hasSolanaOnlyKeys || SOLANA_DETAIL_KEYS.some((key) => params.has(key));
    if (hasSolanaDetailKeys) {
      if (family !== "solana") return { view: "invalid", reason: "market-query" };
      const market = parseSolanaMarketQuery(params);
      if (!market) return { view: "invalid", reason: "market-query" };
      return market.kind === "core"
        ? { view: "solana-core-detail", market }
        : market.kind === "order"
          ? { view: "solana-order-detail", market }
          : { view: "solana-pool-detail", market };
    }

    if (view === "create") return { view: "solana-create-hub" };
    if (view === "portfolio") return { view: "solana-portfolio" };
    if (view === "core") return { view: "solana-core-desk" };
    if (view === "pool") return { view: "solana-pool-desk" };
    if (view === "order") return { view: "solana-order-desk" };
    if (view === null || view === "") return { view: "solana-explorer" };
    return { view: "invalid", reason: "market-query" };
  }

  if (hasMarketQueryParams(params)) {
    const market = parseMarketQuery(params);
    if (!market) return { view: "invalid", reason: "market-query" };
    return market.kind === "core"
      ? { view: "core-detail", market }
      : market.kind === "order"
        ? { view: "order-detail", market }
        : { view: "pool-detail", market };
  }

  if (view === "create") return { view: "create-hub" };
  if (view === "core") return { view: "core-desk" };
  if (view === "pool") return { view: "pool-desk" };
  if (view === "order") return { view: "order-desk" };
  if (view === "portfolio") return { view: "portfolio" };
  return { view: "explorer" };
}
