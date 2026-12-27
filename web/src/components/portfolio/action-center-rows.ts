import type { SolanaCluster } from "../../config/solana";
import type { TranslationDictionary } from "../../i18n";
import {
  deriveActionCenterEntries,
  type ActionCenterCategory,
} from "../../lib/action-center";
import { buildMarketQuery, buildSolanaMarketQuery } from "../../lib/links";
import { evmPortfolioActionLabel, solanaPortfolioActionLabel } from "./action-labels";
import type { EvmPortfolioItem, EvmPortfolioSnapshot } from "./evm-portfolio";
import type {
  SolanaPortfolioItem,
  SolanaPortfolioSnapshot,
} from "../solana/solana-portfolio-data";

/** One action center line with its deep link (a query string without `?`). */
export interface ActionCenterRowView {
  readonly id: string;
  readonly category: ActionCenterCategory;
  readonly title: string;
  readonly detail: string;
  readonly query: string;
}

const KIND_TAG = { core: "CORE", pool: "POOL", order: "ORDER" } as const;

export function buildEvmActionCenterRows(
  snapshot: Pick<EvmPortfolioSnapshot, "pendingActions" | "claimablePayouts">,
  chainId: number,
  dict: TranslationDictionary,
): ActionCenterRowView[] {
  const entries = deriveActionCenterEntries<EvmPortfolioItem>(
    snapshot,
    (item) => `${item.kind}:${item.contract.toLowerCase()}:${item.marketId}`,
  );
  const rows: ActionCenterRowView[] = [];
  for (const { id, category, item } of entries) {
    let query: string;
    try {
      query = buildMarketQuery({
        chainId,
        kind: item.kind,
        contract: item.contract,
        id: item.marketId,
      });
    } catch {
      continue; // An unlinkable row cannot be acted on from here.
    }
    rows.push({
      id,
      category,
      title: `${KIND_TAG[item.kind]} #${item.marketId}`,
      detail: evmPortfolioActionLabel(
        // Payout rows from direct RPC carry no action; they are claims.
        item.action ? item : { ...item, action: "claim" },
        dict,
      ),
      query,
    });
  }
  return rows;
}

function shortenPubkey(value: string): string {
  return value.length > 12 ? `${value.slice(0, 4)}…${value.slice(-4)}` : value;
}

export function buildSolanaActionCenterRows(
  snapshot: Pick<SolanaPortfolioSnapshot, "pendingActions" | "claimablePayouts">,
  cluster: SolanaCluster,
  fallbackProgram: string | null,
  dict: TranslationDictionary,
): ActionCenterRowView[] {
  const entries = deriveActionCenterEntries<SolanaPortfolioItem>(
    snapshot,
    (item) => `${item.kind ?? "?"}:${item.program ?? fallbackProgram ?? "?"}:${item.market}`,
  );
  const rows: ActionCenterRowView[] = [];
  for (const { id, category, item } of entries) {
    const program = item.program ?? fallbackProgram;
    if (!item.kind || !program) continue;
    let query: string;
    try {
      query = buildSolanaMarketQuery({ cluster, kind: item.kind, program, market: item.market });
    } catch {
      continue;
    }
    rows.push({
      id,
      category,
      title: `${KIND_TAG[item.kind]} ${shortenPubkey(item.market)}`,
      detail: solanaPortfolioActionLabel(
        item.action ? item : { ...item, action: "claim" },
        dict,
      ),
      query,
    });
  }
  return rows;
}
