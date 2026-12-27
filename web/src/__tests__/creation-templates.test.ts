import { describe, expect, it } from "vitest";

import { KNOWN_CHAINLINK_PRICE_FEEDS } from "../config/deployments";
import { classifyPythFeed } from "../config/solana";
import { getDictionary, LOCALES } from "../i18n";
import { encodeTermsPayload, PRICE_MODE } from "../lib";
import {
  CREATION_TEMPLATE_IDS,
  DEFAULT_SOLANA_ORACLE_FEED_ID,
  buildCreationTemplateDraft,
  resolveDefaultEvmOracleFeed,
  resolveDefaultSolanaOracleFeed,
  type CreationDeskKind,
  type CreationFamily,
} from "../lib/creation-templates";
import { validateMarketTimeline } from "../components/guards";

const NOW = 1_800_000_000n;
const SAMPLE_ETH_USD_FEED = "0x1111111111111111111111111111111111111111" as const;

describe("creation templates", () => {
  it("resolves EVM oracle feeds from deployment samples first, then curated chain feeds", () => {
    expect(resolveDefaultEvmOracleFeed(31337, { ethUsdFeed: SAMPLE_ETH_USD_FEED })).toBe(
      SAMPLE_ETH_USD_FEED,
    );
    expect(resolveDefaultEvmOracleFeed(8453)).toBe(KNOWN_CHAINLINK_PRICE_FEEDS[8453][0].address);
    expect(resolveDefaultEvmOracleFeed(999999)).toBe("");
  });

  it("resolves a curated verified Pyth feed on Solana", () => {
    const feedId = resolveDefaultSolanaOracleFeed();
    expect(feedId).toBe(DEFAULT_SOLANA_ORACLE_FEED_ID);
    expect(classifyPythFeed(feedId).verified).toBe(true);
  });

  it("builds valid terms, strictly increasing deadlines, and matching resolvers across all desks and families", () => {
    const dict = getDictionary("en");
    const families: CreationFamily[] = ["evm", "solana"];
    const desks: CreationDeskKind[] = ["core", "pool", "order"];

    for (const family of families) {
      for (const desk of desks) {
        for (const id of CREATION_TEMPLATE_IDS) {
          const draft = buildCreationTemplateDraft({
            id,
            desk,
            family,
            nowSec: NOW,
            dict,
            chainId: 8453,
          });

          expect(draft.title.trim().length).toBeGreaterThan(0);
          expect(draft.description.trim().length).toBeGreaterThan(0);
          expect(draft.title).not.toMatch(/\{[a-zA-Z0-9_]+\}/);
          expect(draft.description).not.toMatch(/\{[a-zA-Z0-9_]+\}/);

          const expectedOutcomes = id === "sportsMatch" && desk === "pool" ? 3 : 2;
          expect(draft.outcomes).toHaveLength(expectedOutcomes);
          for (const outcome of draft.outcomes) {
            expect(outcome.trim().length).toBeGreaterThan(0);
            expect(outcome).not.toMatch(/\{[a-zA-Z0-9_]+\}/);
          }

          // Terms must encode cleanly for on-chain termsHash derivation.
          const encoded = encodeTermsPayload({
            v: 1,
            title: draft.title,
            description: draft.description,
            outcomes: draft.outcomes,
          });
          expect(encoded.termsHash).toMatch(/^0x[0-9a-f]{64}$/);

          // Deadlines must pass timeline validation relative to anchor chain time.
          const timeline = validateMarketTimeline(
            NOW,
            draft.deadlines.close,
            draft.deadlines.expiry,
            draft.deadlines.resolve,
          );
          expect(timeline.valid).toBe(true);
          expect(draft.deadlines.close).toBeGreaterThan(NOW);
          expect(draft.deadlines.expiry).toBeGreaterThan(draft.deadlines.close);
          expect(draft.deadlines.resolve).toBeGreaterThan(draft.deadlines.expiry);
        }
      }
    }
  });

  it("configures oracle templates for Chainlink (EVM) and Pyth (Solana) with expiry comparison modes", () => {
    const dict = getDictionary("en");

    const evmAbove = buildCreationTemplateDraft({
      id: "priceAbove",
      desk: "core",
      family: "evm",
      nowSec: NOW,
      dict,
      chainId: 8453,
    });
    expect(evmAbove.title).toContain("ETH");
    expect(evmAbove.evmResolverPatch).toMatchObject({
      kind: "chainlinkPrice",
      priceFeed: KNOWN_CHAINLINK_PRICE_FEEDS[8453][0].address,
      mode: PRICE_MODE.EXPIRY_GTE,
      maxStaleness: "3600",
      touchChallengeWindow: "0",
    });

    const evmBelow = buildCreationTemplateDraft({
      id: "priceBelow",
      desk: "pool",
      family: "evm",
      nowSec: NOW,
      dict,
      chainId: 31337,
      evmSamples: { ethUsdFeed: SAMPLE_ETH_USD_FEED },
    });
    expect(evmBelow.outcomes).toHaveLength(2);
    expect(evmBelow.evmResolverPatch).toMatchObject({
      kind: "chainlinkPrice",
      priceFeed: SAMPLE_ETH_USD_FEED,
      mode: PRICE_MODE.EXPIRY_LTE,
    });

    const solAbove = buildCreationTemplateDraft({
      id: "priceAbove",
      desk: "order",
      family: "solana",
      nowSec: NOW,
      dict,
    });
    expect(solAbove.title).toContain("SOL");
    expect(solAbove.solanaResolverPatch).toMatchObject({
      kind: "pyth",
      feedId: DEFAULT_SOLANA_ORACLE_FEED_ID,
      mode: "ExpiryGte",
      expectedExpo: "-8",
      maxStaleness: "3600",
      touchChallengeWindow: "0",
    });

    const solBelow = buildCreationTemplateDraft({
      id: "priceBelow",
      desk: "pool",
      family: "solana",
      nowSec: NOW,
      dict,
    });
    expect(solBelow.outcomes).toHaveLength(2);
    expect(solBelow.solanaResolverPatch).toMatchObject({
      kind: "pyth",
      mode: "ExpiryLte",
    });
  });

  it("configures sports match and custom yes/no templates with social multisig resolvers and early resolve", () => {
    const dict = getDictionary("en");

    const poolSports = buildCreationTemplateDraft({
      id: "sportsMatch",
      desk: "pool",
      family: "evm",
      nowSec: NOW,
      dict,
    });
    expect(poolSports.outcomes).toEqual(["Team A wins", "Draw", "Team B wins"]);
    expect(poolSports.evmResolverPatch).toEqual({
      kind: "socialMultisig",
      allowEarlyResolve: true,
    });

    const coreSports = buildCreationTemplateDraft({
      id: "sportsMatch",
      desk: "core",
      family: "solana",
      nowSec: NOW,
      dict,
    });
    expect(coreSports.outcomes).toEqual(["Team A wins", "Team B wins"]);
    expect(coreSports.solanaResolverPatch).toEqual({
      kind: "inline",
      allowEarlyResolve: true,
    });

    const yesNo = buildCreationTemplateDraft({
      id: "customYesNo",
      desk: "order",
      family: "evm",
      nowSec: NOW,
      dict,
    });
    expect(yesNo.outcomes).toEqual(["Yes", "No"]);
    expect(yesNo.evmResolverPatch).toEqual({
      kind: "socialMultisig",
      allowEarlyResolve: true,
    });
  });

  it("interpolates placeholders cleanly across all 5 locales", () => {
    for (const locale of LOCALES) {
      const dict = getDictionary(locale.code);
      for (const id of CREATION_TEMPLATE_IDS) {
        const draft = buildCreationTemplateDraft({
          id,
          desk: "pool",
          family: "evm",
          nowSec: NOW,
          dict,
          chainId: 8453,
        });
        expect(draft.title).not.toContain("{");
        expect(draft.description).not.toContain("{");
        for (const outcome of draft.outcomes) {
          expect(outcome).not.toContain("{");
        }
      }
    }
  });
});
