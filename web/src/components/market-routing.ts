import { parseMarketQuery, type ParsedMarketQuery } from "../lib/links";

export type MarketRoute =
  | { view: "explorer" }
  | { view: "core-desk" }
  | { view: "pool-desk" }
  | { view: "invalid"; reason: "market-query" }
  | { view: "core-detail"; market: ParsedMarketQuery }
  | { view: "pool-detail"; market: ParsedMarketQuery };

const MARKET_QUERY_KEYS = [
  "chain",
  "kind",
  "contract",
  "id",
  "payload",
  "inviteBettor",
  "inviteDeadline",
  "inviteSig",
] as const;

function hasMarketQueryParams(params: URLSearchParams): boolean {
  return MARKET_QUERY_KEYS.some((key) => params.has(key));
}

/**
 * Resolves the top-level page route from URL search params. Market deep links
 * always take precedence over `view=` shortcuts and fail closed when any
 * market parameter is malformed.
 */
export function resolveMarketRoute(input: URLSearchParams | string): MarketRoute {
  const params =
    typeof input === "string"
      ? new URLSearchParams(input.startsWith("?") ? input.slice(1) : input)
      : input;

  if (hasMarketQueryParams(params)) {
    const market = parseMarketQuery(params);
    if (!market) return { view: "invalid", reason: "market-query" };
    return market.kind === "core"
      ? { view: "core-detail", market }
      : { view: "pool-detail", market };
  }

  const view = params.get("view");
  if (view === "core") return { view: "core-desk" };
  if (view === "pool") return { view: "pool-desk" };
  return { view: "explorer" };
}
