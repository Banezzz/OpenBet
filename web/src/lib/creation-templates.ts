/*
 * Creation desk presets ("Start from a template") for EVM and Solana desks.
 * Pure and family-aware: returns localized terms, outcomes, strictly increasing
 * deadlines, and resolver form patches without touching React state.
 */

import { KNOWN_CHAINLINK_PRICE_FEEDS, type DeploymentSamples } from "../config/deployments";
import { KNOWN_PYTH_PRICE_FEEDS } from "../config/solana";
import { formatTemplate, type TranslationDictionary } from "../i18n";
import { PRICE_MODE } from "./index";
import type { ResolverFormState } from "../components/guards";
import type { SolanaResolverFormState } from "../components/solana/SolanaResolverForm";

export type CreationDeskKind = "core" | "pool" | "order";
export type CreationFamily = "evm" | "solana";
export type CreationTemplateId = "priceAbove" | "priceBelow" | "sportsMatch" | "customYesNo";

export const CREATION_TEMPLATE_IDS: readonly CreationTemplateId[] = [
  "priceAbove",
  "priceBelow",
  "sportsMatch",
  "customYesNo",
];

const HOUR_SEC = 3_600n;
const DAY_SEC = 86_400n;

/** Verified SOL / USD universal Pyth feed ID. */
export const DEFAULT_SOLANA_ORACLE_FEED_ID =
  "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

const DEFAULT_EVM_PRICE_TARGETS = {
  asset: "ETH",
  above: "3500",
  below: "2500",
} as const;

const DEFAULT_SOLANA_PRICE_TARGETS = {
  asset: "SOL",
  above: "200",
  below: "120",
} as const;

export interface CreationTemplateDeadlines {
  readonly close: bigint;
  readonly expiry: bigint;
  readonly resolve: bigint;
}

export interface CreationTemplateDraft {
  readonly id: CreationTemplateId;
  readonly title: string;
  readonly description: string;
  readonly outcomes: string[];
  readonly deadlines: CreationTemplateDeadlines;
  readonly evmResolverPatch: Partial<ResolverFormState>;
  readonly solanaResolverPatch: Partial<SolanaResolverFormState>;
}

export interface BuildCreationTemplateOptions {
  readonly id: CreationTemplateId;
  readonly desk: CreationDeskKind;
  readonly family: CreationFamily;
  readonly nowSec: bigint | null;
  readonly dict: TranslationDictionary;
  readonly chainId?: number;
  readonly evmSamples?: DeploymentSamples;
}

/** Resolves the default verified Chainlink ETH/USD feed for a chain, if known. */
export function resolveDefaultEvmOracleFeed(
  chainId?: number,
  samples?: DeploymentSamples,
): string {
  if (samples?.ethUsdFeed) return samples.ethUsdFeed;
  if (chainId === undefined) return "";
  const entries = KNOWN_CHAINLINK_PRICE_FEEDS[chainId];
  return entries?.[0]?.address ?? "";
}

/** Resolves the default verified Solana Pyth feed ID. */
export function resolveDefaultSolanaOracleFeed(): string {
  if (Object.prototype.hasOwnProperty.call(KNOWN_PYTH_PRICE_FEEDS, DEFAULT_SOLANA_ORACLE_FEED_ID)) {
    return DEFAULT_SOLANA_ORACLE_FEED_ID;
  }
  return Object.keys(KNOWN_PYTH_PRICE_FEEDS)[0] ?? "";
}

/**
 * Builds a complete, immediately editable draft for any EVM or Solana creation desk.
 * Deadlines always satisfy `anchor < close < expiry < resolve` with healthy settlement
 * buffers for both expiry-mode oracles and social multisig resolvers.
 */
export function buildCreationTemplateDraft(
  options: BuildCreationTemplateOptions,
): CreationTemplateDraft {
  const { id, desk, family, dict, chainId, evmSamples } = options;
  const anchor = options.nowSec ?? BigInt(Math.floor(Date.now() / 1000));
  const copy = dict.creationTemplates.items;

  if (id === "priceAbove" || id === "priceBelow") {
    const isAbove = id === "priceAbove";
    const preset = family === "solana" ? DEFAULT_SOLANA_PRICE_TARGETS : DEFAULT_EVM_PRICE_TARGETS;
    const target = isAbove ? preset.above : preset.below;
    const item = isAbove ? copy.priceAbove : copy.priceBelow;
    const evmFeed = resolveDefaultEvmOracleFeed(chainId, evmSamples);
    const solanaFeed = resolveDefaultSolanaOracleFeed();
    const params = { asset: preset.asset, target };

    return {
      id,
      title: formatTemplate(item.title, params),
      description: formatTemplate(item.description, params),
      outcomes: [formatTemplate(item.outcome1, params), formatTemplate(item.outcome2, params)],
      deadlines: {
        close: anchor + 12n * HOUR_SEC,
        expiry: anchor + DAY_SEC,
        resolve: anchor + 36n * HOUR_SEC,
      },
      evmResolverPatch: {
        kind: "chainlinkPrice",
        ...(evmFeed ? { priceFeed: evmFeed } : {}),
        targetPrice: target,
        mode: isAbove ? PRICE_MODE.EXPIRY_GTE : PRICE_MODE.EXPIRY_LTE,
        maxStaleness: "3600",
        touchChallengeWindow: "0",
      },
      solanaResolverPatch: {
        kind: "pyth",
        ...(solanaFeed ? { feedId: solanaFeed } : {}),
        targetPrice: target,
        expectedExpo: "-8",
        mode: isAbove ? "ExpiryGte" : "ExpiryLte",
        maxStaleness: "3600",
        touchChallengeWindow: "0",
      },
    };
  }

  if (id === "sportsMatch") {
    const item = copy.sportsMatch;
    const outcomes =
      desk === "pool"
        ? [item.outcomeHome, item.outcomeDraw, item.outcomeAway]
        : [item.outcomeHome, item.outcomeAway];
    return {
      id,
      title: item.title,
      description: item.description,
      outcomes,
      deadlines: {
        close: anchor + DAY_SEC,
        expiry: anchor + 2n * DAY_SEC,
        resolve: anchor + 3n * DAY_SEC,
      },
      evmResolverPatch: {
        kind: "socialMultisig",
        allowEarlyResolve: true,
      },
      solanaResolverPatch: {
        kind: "inline",
        allowEarlyResolve: true,
      },
    };
  }

  const item = copy.customYesNo;
  return {
    id: "customYesNo",
    title: item.title,
    description: item.description,
    outcomes: [item.outcomeYes, item.outcomeNo],
    deadlines: {
      close: anchor + DAY_SEC,
      expiry: anchor + 2n * DAY_SEC,
      resolve: anchor + 3n * DAY_SEC,
    },
    evmResolverPatch: {
      kind: "socialMultisig",
      allowEarlyResolve: true,
    },
    solanaResolverPatch: {
      kind: "inline",
      allowEarlyResolve: true,
    },
  };
}
