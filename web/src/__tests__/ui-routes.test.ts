import { describe, expect, it } from "vitest";
import { encodeErrorResult, getAddress, zeroAddress, type Address, type Hex } from "viem";

import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { OpenBetPoolABI } from "../abi/OpenBetPool";
import {
  PRICE_MODE,
  deriveChainlinkOutcomeLabels,
  buildMarketQuery,
  parseMarketQuery,
  decodeOpenBetError,
  type ChainlinkConfig,
} from "../lib";
import { formatTemplate, getDictionary, LOCALES } from "../i18n";
import {
  classifyPriceFeed,
  resolveDeployment,
  verifyMarketContract,
} from "../config/deployments";
import {
  canWriteAgainstMarketContract,
  createInitialResolverFormState,
  buildPoolOutcomeLabels,
  formatChainlinkFeedSymbol,
  parseSignatureHex,
  preValidatePoolInvite,
  requiresUnverifiedContractAck,
  resolveResolverForm,
  shouldShowManualPayloadInput,
  syncRecipientOnAccountChange,
  validateMarketTimeline,
} from "../components/guards";
import { resolveMarketRoute } from "../components/market-routing";

const addr = (byte: string): Address => getAddress(`0x${byte.repeat(20)}`);

const CORE = addr("11");
const POOL = addr("22");
const GATE = addr("33");
const BETTOR = addr("44");
const OTHER = addr("55");
const FEED = addr("66");
const SOCIAL = addr("77");
const CHAINLINK = addr("88");
const ZERO = zeroAddress;

const SIG = `0x${"ab".repeat(65)}` as Hex;

describe("deep-link market routing", () => {
  it("routes explorer, desk views, and invalid miscellaneous queries", () => {
    expect(resolveMarketRoute("")).toEqual({ view: "explorer" });
    expect(resolveMarketRoute("?view=core")).toEqual({ view: "core-desk" });
    expect(resolveMarketRoute("?view=pool")).toEqual({ view: "pool-desk" });
    expect(resolveMarketRoute("?view=unknown")).toEqual({ view: "explorer" });
  });

  it("routes valid core and pool deep links from buildMarketQuery", () => {
    const coreQuery = buildMarketQuery({
      chainId: 8453,
      kind: "core",
      contract: CORE,
      id: 7n,
      payload: "eyJ2IjoxLCJ0aXRsZSI6IlRlc3QifQ",
    });
    const coreRoute = resolveMarketRoute(coreQuery);
    expect(coreRoute.view).toBe("core-detail");
    if (coreRoute.view === "core-detail") {
      expect(coreRoute.market.chainId).toBe(8453);
      expect(coreRoute.market.kind).toBe("core");
      expect(coreRoute.market.contract).toBe(CORE);
      expect(coreRoute.market.id).toBe(7n);
      expect(coreRoute.market.payload).toBe("eyJ2IjoxLCJ0aXRsZSI6IlRlc3QifQ");
    }

    const poolQuery = buildMarketQuery({
      chainId: 42161,
      kind: "pool",
      contract: POOL,
      id: "12",
      inviteBettor: BETTOR,
      inviteDeadline: 1_900_000_000n,
      inviteSig: SIG,
    });
    const poolRoute = resolveMarketRoute(poolQuery);
    expect(poolRoute.view).toBe("pool-detail");
    if (poolRoute.view === "pool-detail") {
      expect(poolRoute.market.chainId).toBe(42161);
      expect(poolRoute.market.kind).toBe("pool");
      expect(poolRoute.market.id).toBe(12n);
      expect(poolRoute.market.inviteBettor).toBe(BETTOR);
      expect(poolRoute.market.inviteDeadline).toBe(1_900_000_000n);
      expect(poolRoute.market.inviteSig).toBe(SIG);
    }
  });

  it("fails closed when any market parameter is malformed", () => {
    expect(resolveMarketRoute("?chain=8453&kind=core&contract=not-an-address&id=1")).toEqual({
      view: "invalid",
      reason: "market-query",
    });
    expect(
      resolveMarketRoute(`?chain=8453&kind=unknown&contract=${CORE}&id=1`),
    ).toEqual({ view: "invalid", reason: "market-query" });
    expect(
      resolveMarketRoute(`?chain=8453&kind=core&contract=${CORE}&id=1&payload=***`),
    ).toEqual({ view: "invalid", reason: "market-query" });
    expect(parseMarketQuery("chain=8453&kind=pool")).toBeNull();
  });
});

describe("pool invite link pre-validation", () => {
  const base = {
    gateSigner: GATE,
    connectedAddress: BETTOR,
    inviteBettor: BETTOR,
    inviteDeadline: 1_900_000_000n,
    inviteSig: SIG,
    chainNow: 1_899_999_999n,
  };

  it("treats zero or missing gate signer as a public pool", () => {
    expect(preValidatePoolInvite({ ...base, gateSigner: zeroAddress }).code).toBe("public");
    expect(preValidatePoolInvite({ ...base, gateSigner: null }).ok).toBe(true);
  });

  it("accepts a matching bettor before or exactly at the invite deadline", () => {
    const ok = preValidatePoolInvite(base);
    expect(ok.ok).toBe(true);
    expect(ok.code).toBe("ok");
    expect(ok.bettor).toBe(BETTOR);
    expect(ok.deadline).toBe(1_900_000_000n);
    expect(ok.signature).toBe(SIG);

    const atBoundary = preValidatePoolInvite({
      ...base,
      connectedAddress: BETTOR.toLowerCase() as Address,
      chainNow: 1_900_000_000n,
    });
    expect(atBoundary.ok).toBe(true);
    expect(atBoundary.code).toBe("ok");
  });

  it("rejects odd-length hex signatures such as 0x1 everywhere", () => {
    expect(parseSignatureHex("0x1")).toBeNull();
    expect(parseSignatureHex("0x123")).toBeNull();
    expect(parseSignatureHex("0x")).toBeNull();
    expect(parseSignatureHex("0x1234")).toBe("0x1234");
    expect(parseSignatureHex(" 0x1234 ")).toBe("0x1234");
    expect(preValidatePoolInvite({ ...base, inviteSig: "0x1" }).code).toBe(
      "invalid-signature",
    );
  });

  it("blocks wrong bettor, expired invite, malformed signature, and missing wallet", () => {
    expect(
      preValidatePoolInvite({ ...base, connectedAddress: OTHER }).code,
    ).toBe("wrong-bettor");
    expect(
      preValidatePoolInvite({ ...base, chainNow: 1_900_000_001n }).code,
    ).toBe("expired");
    expect(
      preValidatePoolInvite({ ...base, inviteSig: "0xzzzz" }).code,
    ).toBe("invalid-signature");
    expect(
      preValidatePoolInvite({ ...base, inviteSig: "" }).code,
    ).toBe("invalid-signature");
    expect(
      preValidatePoolInvite({ ...base, inviteBettor: "0x0000000000000000000000000000000000000000" }).code,
    ).toBe("invalid-bettor");
    expect(
      preValidatePoolInvite({ ...base, connectedAddress: null }).code,
    ).toBe("missing-wallet");
    expect(
      preValidatePoolInvite({ ...base, chainNow: null }).code,
    ).toBe("loading-time");
  });

  it("roundtrips invite fields through a shareable market query", () => {
    const query = buildMarketQuery({
      chainId: 8453,
      kind: "pool",
      contract: POOL,
      id: 3n,
      inviteBettor: BETTOR,
      inviteDeadline: base.inviteDeadline,
      inviteSig: SIG,
    });
    const parsed = parseMarketQuery(query);
    expect(parsed).not.toBeNull();
    if (!parsed) return;
    const result = preValidatePoolInvite({
      gateSigner: GATE,
      connectedAddress: parsed.inviteBettor,
      inviteBettor: parsed.inviteBettor,
      inviteDeadline: parsed.inviteDeadline,
      inviteSig: parsed.inviteSig,
      chainNow: base.chainNow,
    });
    expect(result.ok).toBe(true);
  });
});

describe("Chainlink outcome label anti-spoofing", () => {
  const config: ChainlinkConfig = {
    priceFeed: FEED,
    targetPrice: 300_000_000_000n,
    mode: PRICE_MODE.EXPIRY_GTE,
    maxStaleness: 3600n,
    touchChallengeWindow: 0n,
  };

  it("overrides spoofed free-text outcome labels with protocol-derived conditions", () => {
    const dict = getDictionary("en");
    const derived = deriveChainlinkOutcomeLabels(config, 8, "ETH / USD", dict);
    const labels = buildPoolOutcomeLabels({
      numOutcomes: 2,
      resolverClass: "chainlink-price",
      chainlinkConfig: config,
      feedDecimals: 8,
      feedSymbol: "ETH / USD",
      termsOutcomes: ["ETH dumps below 3000", "ETH pumps above 3000"],
      dict,
    });
    expect(labels).toEqual([derived.outcome1, derived.outcome2]);
    expect(labels[0]).toContain("3000");
    expect(labels[0]).not.toContain("dumps");
    expect(labels[1]).not.toContain("pumps");
  });

  it("fails closed to fallback labels when Chainlink feed metadata is unavailable", () => {
    const dict = getDictionary("en");
    const labels = buildPoolOutcomeLabels({
      numOutcomes: 2,
      resolverClass: "chainlink-price",
      chainlinkConfig: config,
      feedDecimals: null,
      feedSymbol: "",
      termsOutcomes: ["Spoofed one", "Spoofed two"],
      dict,
    });
    expect(labels).toEqual([
      formatTemplate(dict.pool.outcomeLabel, { index: 1 }),
      formatTemplate(dict.pool.outcomeLabel, { index: 2 }),
    ]);
  });

  it("keeps free-text labels for non-Chainlink resolvers and uses fallback labels when terms are missing", () => {
    const dict = getDictionary("en");
    expect(
      buildPoolOutcomeLabels({
        numOutcomes: 3,
        resolverClass: "social-multisig",
        chainlinkConfig: null,
        feedDecimals: null,
        feedSymbol: "",
        termsOutcomes: ["Alpha", "Beta", "Gamma"],
        dict,
      }),
    ).toEqual(["Alpha", "Beta", "Gamma"]);

    expect(
      buildPoolOutcomeLabels({
        numOutcomes: 2,
        resolverClass: "social-multisig",
        chainlinkConfig: null,
        feedDecimals: null,
        feedSymbol: "",
        termsOutcomes: null,
        dict,
      }),
    ).toEqual([
      formatTemplate(dict.pool.outcomeLabel, { index: 1 }),
      formatTemplate(dict.pool.outcomeLabel, { index: 2 }),
    ]);
  });
});

describe("market contract drainer protection", () => {
  const deploymentEnv = {
    NEXT_PUBLIC_OPENBET_CHAIN_ID: "8453",
    NEXT_PUBLIC_OPENBET_CORE_ADDRESS: CORE,
    NEXT_PUBLIC_OPENBET_POOL_ADDRESS: POOL,
    NEXT_PUBLIC_OPENBET_MULTISIG_RESOLVER_ADDRESS: SOCIAL,
    NEXT_PUBLIC_OPENBET_CHAINLINK_RESOLVER_ADDRESS: CHAINLINK,
  };
  const deployment = resolveDeployment(8453, {}, deploymentEnv);

  it("accepts canonical deployment contracts and flags drainer deep links as unverified", () => {
    expect(verifyMarketContract("core", CORE, deployment)).toBe("canonical");
    expect(verifyMarketContract("pool", POOL, deployment)).toBe("canonical");
    expect(verifyMarketContract("core", OTHER, deployment)).toBe("unverified-contract");
    expect(verifyMarketContract("pool", OTHER, deployment)).toBe("unverified-contract");
    expect(verifyMarketContract("core", CORE.toLowerCase(), deployment)).toBe("canonical");
    expect(
      verifyMarketContract("core", CORE, resolveDeployment(137, {}, deploymentEnv)),
    ).toBe("unverified-contract");
    expect(
      verifyMarketContract("pool", POOL, resolveDeployment(8453, {}, {})),
    ).toBe("unverified-contract");
  });

  it("gates every write behind explicit acknowledgment for unverified contracts", () => {
    expect(canWriteAgainstMarketContract("canonical", false)).toBe(true);
    expect(canWriteAgainstMarketContract("custom-override", false)).toBe(true);
    expect(canWriteAgainstMarketContract("unverified-contract", false)).toBe(false);
    expect(canWriteAgainstMarketContract("unverified-contract", true)).toBe(true);
    expect(requiresUnverifiedContractAck("unverified-contract")).toBe(true);
    expect(requiresUnverifiedContractAck("canonical")).toBe(false);
  });
});

describe("Chainlink price feed classification and anti-spoofing", () => {
  const deploymentEnv = {
    NEXT_PUBLIC_OPENBET_CHAIN_ID: "8453",
    NEXT_PUBLIC_OPENBET_CORE_ADDRESS: CORE,
    NEXT_PUBLIC_OPENBET_POOL_ADDRESS: POOL,
    NEXT_PUBLIC_OPENBET_MULTISIG_RESOLVER_ADDRESS: SOCIAL,
    NEXT_PUBLIC_OPENBET_CHAINLINK_RESOLVER_ADDRESS: CHAINLINK,
  };
  const deployment = resolveDeployment(8453, {}, deploymentEnv);
  const officialFeed = getAddress("0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70");
  const config: ChainlinkConfig = {
    priceFeed: FEED,
    targetPrice: 300_000_000_000n,
    mode: PRICE_MODE.EXPIRY_GTE,
    maxStaleness: 3600n,
    touchChallengeWindow: 0n,
  };

  it("classifies curated feeds as verified and arbitrary feeds as unverified", () => {
    expect(classifyPriceFeed(8453, officialFeed, deployment)).toEqual({
      verified: true,
      pair: "ETH / USD",
      source: "official",
    });
    const unknown = classifyPriceFeed(8453, FEED, deployment);
    expect(unknown.verified).toBe(false);
    expect(unknown.pair).toBeNull();
    expect(unknown.source).toBe("unverified");
  });

  it("prefixes unverified feed symbols with the shortened feed address", () => {
    const dict = getDictionary("en");
    const verified = classifyPriceFeed(8453, officialFeed, deployment);
    const unverified = classifyPriceFeed(8453, FEED, deployment);

    const verifiedSymbol = formatChainlinkFeedSymbol({
      classification: verified,
      feedAddress: officialFeed,
      feedSymbol: "FAKE",
      feedDescription: "SPOOF",
    });
    expect(verifiedSymbol).toBe("ETH / USD");

    const spoofedSymbol = formatChainlinkFeedSymbol({
      classification: unverified,
      feedAddress: FEED,
      feedSymbol: "FAKE",
      feedDescription: "ETH / USD",
    });
    expect(spoofedSymbol).not.toBe("ETH / USD");
    expect(spoofedSymbol.startsWith("0x6666")).toBe(true);
    expect(spoofedSymbol).toContain("ETH / USD");

    const labels = buildPoolOutcomeLabels({
      numOutcomes: 2,
      resolverClass: "chainlink-price",
      chainlinkConfig: config,
      feedDecimals: 8,
      feedSymbol: spoofedSymbol,
      termsOutcomes: ["SPOOF_YES", "SPOOF_NO"],
      dict,
    });
    const officialLabels = deriveChainlinkOutcomeLabels(config, 8, "ETH / USD", dict);
    expect(labels[0]).toContain(spoofedSymbol);
    expect(labels[0]).not.toContain("SPOOF");
    expect(labels[0]).not.toBe(officialLabels.outcome1);
  });
});

describe("claim recipient sync on wallet switch", () => {
  it("resets claimRecipient to the active wallet when switching Wallet A to Wallet B", () => {
    const walletA = addr("aa");
    const walletB = addr("bb");
    let recipient = syncRecipientOnAccountChange(walletA);
    expect(recipient).toBe(walletA);
    recipient = syncRecipientOnAccountChange(walletB);
    expect(recipient).toBe(walletB);
    expect(recipient).not.toBe(walletA);
    expect(syncRecipientOnAccountChange(null)).toBe("");
  });
});

describe("manual terms payload input visibility", () => {
  it("stays mounted across missing-payload and mismatch states while typing", () => {
    expect(
      shouldShowManualPayloadInput({
        rawUrlPayload: null,
        status: "missing-payload",
        userPayload: "",
      }),
    ).toBe(true);
    expect(
      shouldShowManualPayloadInput({
        rawUrlPayload: null,
        status: "mismatch",
        userPayload: "e",
      }),
    ).toBe(true);
    expect(
      shouldShowManualPayloadInput({
        rawUrlPayload: null,
        status: "mismatch",
        userPayload: "eyJ2IjoxfQ",
      }),
    ).toBe(true);
    expect(
      shouldShowManualPayloadInput({
        rawUrlPayload: "eyJ2IjoxfQ",
        status: "verified",
        userPayload: "",
      }),
    ).toBe(false);
    expect(
      shouldShowManualPayloadInput({
        rawUrlPayload: "bad",
        status: "mismatch",
        userPayload: "",
      }),
    ).toBe(true);
  });
});

describe("deadline and resolver configuration guardrails", () => {
  it("enforces strict deadline ordering and chain time boundaries", () => {
    expect(validateMarketTimeline(null, 100n, 200n, 300n)).toEqual({
      valid: false,
      error: null,
    });
    expect(validateMarketTimeline(50n, null, 200n, 300n)).toEqual({
      valid: false,
      error: "InvalidInput",
    });
    expect(validateMarketTimeline(100n, 100n, 200n, 300n).error).toBe("InvalidDeadlines");
    expect(validateMarketTimeline(50n, 100n, 100n, 300n).error).toBe("InvalidDeadlines");
    expect(validateMarketTimeline(50n, 100n, 200n, 200n).error).toBe("InvalidDeadlines");
    expect(validateMarketTimeline(50n, 100n, 200n, 300n)).toEqual({
      valid: true,
      error: null,
    });
  });

  const deployment = resolveDeployment(
    8453,
    {
      8453: {
        core: CORE,
        pool: POOL,
        socialMultisigResolver: SOCIAL,
        chainlinkPriceResolver: CHAINLINK,
      },
    },
    {},
  );

  it("validates social multisig witnesses and thresholds with structured errors", () => {
    const base = {
      ...createInitialResolverFormState(),
      witnesses: [BETTOR, OTHER],
      threshold: 2,
    };
    const valid = resolveResolverForm(base, {
      numOutcomes: 2,
      expiry: 1000n,
      resolveDeadline: 2000n,
      resolvedDeployment: deployment,
      feedDecimals: null,
    });
    expect(valid.ok).toBe(true);
    expect(valid.resolverAddress).toBe(SOCIAL);
    expect(valid.resolverData).not.toBeNull();
    expect(valid.multisigConfig?.witnesses).toEqual([BETTOR, OTHER]);

    expect(
      resolveResolverForm({ ...base, witnesses: [BETTOR, BETTOR] }, {
        numOutcomes: 2,
        expiry: 1000n,
        resolveDeadline: 2000n,
        resolvedDeployment: deployment,
        feedDecimals: null,
      }).errorCode,
    ).toBe("DuplicateSigner");
    expect(
      resolveResolverForm({ ...base, witnesses: [ZERO] }, {
        numOutcomes: 2,
        expiry: 1000n,
        resolveDeadline: 2000n,
        resolvedDeployment: deployment,
        feedDecimals: null,
      }).errorCode,
    ).toBe("ZeroAddress");
    expect(
      resolveResolverForm({ ...base, threshold: 3 }, {
        numOutcomes: 2,
        expiry: 1000n,
        resolveDeadline: 2000n,
        resolvedDeployment: deployment,
        feedDecimals: null,
      }).errorCode,
    ).toBe("InvalidThreshold");
  });

  it("validates Chainlink two-outcome, window, threshold, and deadline buffer rules", () => {
    const expiryState = {
      ...createInitialResolverFormState(),
      kind: "chainlinkPrice" as const,
      priceFeed: FEED,
      targetPrice: "3000",
      mode: PRICE_MODE.EXPIRY_GTE,
      maxStaleness: "3600",
      touchChallengeWindow: "0",
    };
    const context = {
      numOutcomes: 2,
      expiry: 10_000n,
      resolveDeadline: 20_000n,
      resolvedDeployment: deployment,
      feedDecimals: 8,
    };

    const valid = resolveResolverForm(expiryState, context);
    expect(valid.ok).toBe(true);
    expect(valid.resolverAddress).toBe(CHAINLINK);
    expect(valid.deadlineBuffer).toBe("healthy");

    expect(resolveResolverForm(expiryState, { ...context, numOutcomes: 3 }).errorCode).toBe(
      "UnsupportedOutcomeCount",
    );
    expect(resolveResolverForm({ ...expiryState, targetPrice: "0" }, context).errorCode).toBe(
      "InvalidTargetPrice",
    );
    expect(resolveResolverForm({ ...expiryState, maxStaleness: "59" }, context).errorCode).toBe(
      "InvalidMaxStaleness",
    );
    expect(
      resolveResolverForm({ ...expiryState, priceFeed: "0xnot-an-address" }, context).errorCode,
    ).toBe("InvalidPriceFeed");

    const touchState = {
      ...expiryState,
      mode: PRICE_MODE.TOUCH_GTE,
      touchChallengeWindow: "3599",
    };
    expect(resolveResolverForm(touchState, context).errorCode).toBe(
      "InvalidTouchChallengeWindow",
    );

    const zeroBuffer = resolveResolverForm(
      { ...touchState, touchChallengeWindow: "3600" },
      { ...context, expiry: 10_000n, resolveDeadline: 13_600n },
    );
    expect(zeroBuffer.ok).toBe(true);
    expect(zeroBuffer.deadlineBuffer).toBe("zero-buffer");

    const invalidBuffer = resolveResolverForm(
      { ...touchState, touchChallengeWindow: "3600" },
      { ...context, expiry: 10_000n, resolveDeadline: 13_599n },
    );
    expect(invalidBuffer.ok).toBe(false);
    expect(invalidBuffer.errorCode).toBe("InvalidTouchChallengeWindow");
    expect(invalidBuffer.deadlineBuffer).toBe("invalid");
  });
});

describe("5-language Core vs Pool error rendering", () => {
  it("localizes InvalidStatus with BetStatus for Core and PoolStatus for Pool in every locale", () => {
    const encoded = encodeErrorResult({
      abi: OpenBetCoreABI,
      errorName: "InvalidStatus",
      args: [1, 2],
    });
    for (const locale of LOCALES) {
      const dict = getDictionary(locale.code);
      const coreMessage = decodeOpenBetError({ data: encoded }, "core", dict);
      const poolMessage = decodeOpenBetError({ data: encoded }, "pool", dict);

      expect(coreMessage).toBe(
        formatTemplate(dict.errors.InvalidStatus, {
          expected: dict.core.status.OPEN,
          actual: dict.core.status.LOCKED,
        }),
      );
      expect(poolMessage).toBe(
        formatTemplate(dict.errors.InvalidStatus, {
          expected: dict.pool.status.OPEN,
          actual: dict.pool.status.RESOLVED,
        }),
      );
      expect(coreMessage).not.toBe(poolMessage);
      expect(coreMessage).toContain(dict.core.status.LOCKED);
      expect(poolMessage).toContain(dict.pool.status.RESOLVED);
    }
  });

  it("renders Pool-specific and Core-specific errors from all five dictionaries", () => {
    const poolError = encodeErrorResult({
      abi: OpenBetPoolABI,
      errorName: "PoolNotUnmatched",
    });
    const coreError = encodeErrorResult({
      abi: OpenBetCoreABI,
      errorName: "SelfBetForbidden",
    });
    for (const locale of LOCALES) {
      const dict = getDictionary(locale.code);
      expect(decodeOpenBetError({ data: poolError }, "pool", dict)).toBe(
        dict.errors.PoolNotUnmatched,
      );
      expect(decodeOpenBetError({ data: coreError }, "core", dict)).toBe(
        dict.errors.SelfBetForbidden,
      );
    }
  });
});
