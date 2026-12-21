import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  encodeErrorResult,
  getAddress,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";

import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { OpenBetPoolABI } from "../abi/OpenBetPool";
import {
  PRICE_MODE,
  deriveChainlinkOutcomeLabels,
  buildMarketQuery,
  parseMarketQuery,
  decodeOpenBetError,
  encodeChainlinkConfig,
  encodeMultisigConfig,
  encodeTermsPayload,
  type ChainlinkConfig,
  type MultisigConfig,
} from "../lib";
import { formatTemplate, getDictionary, LOCALES } from "../i18n";
import {
  classifyPriceFeed,
  resolveDeployment,
  verifyMarketContract,
} from "../config/deployments";
import {
  canWriteAgainstMarketContract,
  createClaimRecipientState,
  createInitialResolverFormState,
  buildPoolOutcomeLabels,
  formatChainlinkFeedSymbol,
  parseSignatureHex,
  preValidatePoolInvite,
  reduceRecipientState,
  requiresUnverifiedContractAck,
  resolveResolverForm,
  shouldShowManualPayloadInput,
  validateMarketTimeline,
} from "../components/guards";
import { resolveMarketRoute } from "../components/market-routing";
import { CoreBetDetail } from "../components/CoreBetDetail";
import { PoolDetail } from "../components/PoolDetail";
import { ChainlinkProofStudio } from "../components/ChainlinkProofStudio";
import { MarketExplorer } from "../components/MarketExplorer";
import {
  advanceChainClockTick,
  reconcilePolledChainClock,
  type PolledChainClockState,
} from "../components/Providers";
import type { CoreBetData, PoolData } from "../components/hooks";

// Next.js uses the automatic JSX runtime, while the standalone Vitest config
// leaves JSX as classic React.createElement calls in .tsx components.
(globalThis as unknown as { React: typeof React }).React = React;

const mockState = vi.hoisted(() => ({
  account: {
    address: null as Address | null,
    isConnected: false,
    chainId: 8453 as number | undefined,
  },
  deploymentOverride: {
    activeChainId: 8453,
    walletChainId: 8453 as number | null,
    walletOnUnsupportedChain: false,
    overrides: {} as Record<string, Partial<Record<string, Address>>>,
    resolvedDeployment: null as unknown,
    setChainOverride: () => {},
    clearChainOverride: () => {},
    bytecodeStatus: {
      chainId: 8453,
      checking: false,
      checked: false,
      missing: [],
      rpcError: false,
    },
    recheckBytecode: () => {},
  },
  chainNow: null as bigint | null,
  chainTimestampCalls: [] as Array<number | undefined>,
  publicClient: {} as unknown,
  walletClient: {} as unknown,
  coreBet: { bet: null as unknown, isLoading: false, isError: false, refresh: () => {} },
  coreClaimed: { claimed: false, refresh: () => {} },
  poolData: {
    pool: null as unknown,
    outcomePools: [] as bigint[],
    userStakes: [] as bigint[],
    userTotalStake: 0n,
    claimed: false,
    isLoading: false,
    isError: false,
    refresh: () => {},
  },
  tokenInfo: {
    token: null as Address | null,
    symbol: "USDC",
    decimals: 6,
    balance: 1_000_000_000n,
    allowance: 1_000_000_000n,
    isLoading: false,
    isError: false,
    refresh: () => {},
  },
  chainlinkFeed: {
    feedAddress: null as Address | null,
    description: "ETH / USD",
    symbol: "ETH / USD",
    decimals: null as number | null,
    latestRound: null,
    isLoading: false,
    isError: false,
    refresh: () => {},
  },
}));

const reactStateOverrides = vi.hoisted(() => ({
  queue: null as unknown[] | null,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const mockedUseState = ((initialState: unknown) => {
    if (reactStateOverrides.queue !== null && reactStateOverrides.queue.length > 0) {
      const next = reactStateOverrides.queue.shift();
      return actual.useState(next === undefined ? initialState : next);
    }
    return actual.useState(initialState);
  }) as typeof actual.useState;
  const actualRecord = actual as unknown as Record<string, unknown>;
  return {
    ...actualRecord,
    default: actualRecord.default ?? actual,
    useState: mockedUseState,
  };
});

vi.mock("wagmi", () => ({
  useAccount: () => mockState.account,
  useChainId: () => mockState.deploymentOverride.activeChainId,
  usePublicClient: () => mockState.publicClient,
  useSwitchChain: () => ({ switchChainAsync: async () => {}, isPending: false }),
  useWalletClient: () => ({ data: mockState.walletClient }),
  WagmiProvider: ({ children }: { children: unknown }) => children,
  createConfig: () => ({}),
  http: () => ({}),
  injected: () => ({}),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {} }),
}));

vi.mock("lucide-react", () => ({
  AlertTriangle: () => null,
  ArrowRight: () => null,
  Check: () => null,
  Copy: () => null,
  Loader2: () => null,
  RefreshCw: () => null,
  Trash2: () => null,
}));

vi.mock("../components/hooks", () => ({
  useCoreBet: () => mockState.coreBet,
  useCoreClaimed: () => mockState.coreClaimed,
  usePoolData: () => mockState.poolData,
  useTokenInfo: () => mockState.tokenInfo,
  useChainlinkFeed: () => mockState.chainlinkFeed,
}));

vi.mock("../components/Providers", async () => {
  const i18n = await vi.importActual<typeof import("../i18n")>("../i18n");
  const providers = await vi.importActual<typeof import("../components/Providers")>(
    "../components/Providers",
  );
  const dict = i18n.getDictionary("en");
  return {
    reconcilePolledChainClock: providers.reconcilePolledChainClock,
    advanceChainClockTick: providers.advanceChainClockTick,
    useI18n: () => ({ locale: "en", setLocale: () => {}, dict }),
    useDeploymentOverride: () => mockState.deploymentOverride,
    useChainTimestamp: (chainId?: number) => {
      mockState.chainTimestampCalls.push(chainId);
      return {
        chainId: chainId ?? mockState.deploymentOverride.activeChainId,
        chainNow: mockState.chainNow,
        isLoading: false,
        refreshChainTimestamp: async () => {},
      };
    },
  };
});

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
    let state = reduceRecipientState(
      { recipient: "", lastConnected: null },
      { type: "account-changed", connected: walletA },
    );
    expect(state.recipient).toBe(walletA);
    state = reduceRecipientState(state, { type: "account-changed", connected: walletB });
    expect(state.recipient).toBe(walletB);
    expect(state.recipient).not.toBe(walletA);
    expect(
      reduceRecipientState(state, { type: "account-changed", connected: null }).recipient,
    ).toBe("");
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

describe("polled chain clock reconciliation for idle automine vs paused Anvil", () => {
  const initial: PolledChainClockState = {
    chainId: 31337,
    chainNow: null,
    lastBlockNumber: null,
    lastBlockTimestamp: null,
    automine: null,
  };

  it("interpolates smoothly on an idle automine Anvil and snaps when a new block arrives", () => {
    let state = reconcilePolledChainClock(initial, 31337, { number: 5n, timestamp: 100n }, true);
    expect(state.chainNow).toBe(100n);

    for (let tick = 1; tick <= 20; tick += 1) {
      state = advanceChainClockTick(state, 31337);
      if (tick % 4 === 0) {
        // Idle automine Anvil keeps returning the same frozen block.
        state = reconcilePolledChainClock(state, 31337, { number: 5n, timestamp: 100n }, true);
        expect(state.chainNow).toBe(100n + BigInt(tick));
      }
    }
    expect(state.chainNow).toBe(120n);

    const nextBlock = reconcilePolledChainClock(
      state,
      31337,
      { number: 6n, timestamp: 500n },
      true,
    );
    expect(nextBlock.chainNow).toBe(500n);

    // A new block with a backwards timestamp (evm_setNextBlockTimestamp / reorg)
    // remains authoritative.
    const rewound = reconcilePolledChainClock(
      nextBlock,
      31337,
      { number: 7n, timestamp: 90n },
      true,
    );
    expect(rewound.chainNow).toBe(90n);
  });

  it("keeps a paused Anvil clock frozen so it never drifts past acceptDeadline", () => {
    const acceptDeadline = 110n;
    let state = reconcilePolledChainClock(initial, 31337, { number: 5n, timestamp: 100n }, false);
    expect(state.chainNow).toBe(100n);

    for (let tick = 1; tick <= 20; tick += 1) {
      state = advanceChainClockTick(state, 31337);
      if (tick % 4 === 0) {
        state = reconcilePolledChainClock(state, 31337, { number: 5n, timestamp: 100n }, false);
      }
      expect(state.chainNow).toBe(100n);
    }
    expect(state.chainNow! <= acceptDeadline).toBe(true);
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

describe("CoreBetDetail and PoolDetail SSR wiring", () => {
  const dict = getDictionary("en");
  const TOKEN = addr("99");
  const MAKER = addr("12");
  const CONNECTED = addr("aa");
  const WITNESS = addr("1a");
  const OFFICIAL_BASE_ETH_USD_FEED = getAddress(
    "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70",
  );
  const CHAIN_NOW = 1_000_000_000n;
  const resolvedBaseDeployment = resolveDeployment(
    8453,
    {},
    {},
    {
      "8453": {
        contracts: {
          core: CORE,
          pool: POOL,
          socialMultisigResolver: SOCIAL,
          chainlinkPriceResolver: CHAINLINK,
        },
      },
    },
  );

  function baseMultisigConfig(): MultisigConfig {
    return {
      witnesses: [WITNESS],
      threshold: 1,
      allowEarlyResolve: false,
      forbidStakedWitness: true,
    };
  }

  function makeCoreBet(overrides: Partial<CoreBetData> = {}): CoreBetData {
    return {
      maker: MAKER,
      taker: zeroAddress,
      token: TOKEN,
      resolver: SOCIAL,
      makerStake: 100n,
      takerStake: 50n,
      acceptDeadline: CHAIN_NOW + 1000n,
      lockedAt: CHAIN_NOW - 1000n,
      expiry: CHAIN_NOW + 2000n,
      resolveDeadline: CHAIN_NOW + 3000n,
      status: 1,
      finalOutcome: 0,
      termsHash: zeroHash,
      resolverData: encodeMultisigConfig(baseMultisigConfig()),
      ...overrides,
    };
  }

  function makePool(overrides: Partial<PoolData> = {}): PoolData {
    return {
      creator: MAKER,
      token: TOKEN,
      resolver: SOCIAL,
      gateSigner: zeroAddress,
      bettingCloseTime: CHAIN_NOW + 1000n,
      expiry: CHAIN_NOW + 2000n,
      resolveDeadline: CHAIN_NOW + 3000n,
      numOutcomes: 2,
      activeOutcomesCount: 2,
      finalOutcome: 0,
      status: 1,
      maxStakePerUser: 0n,
      totalPool: 100n,
      termsHash: zeroHash,
      resolverData: encodeMultisigConfig(baseMultisigConfig()),
      ...overrides,
    };
  }

  function findButton(html: string, label: string): string {
    const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
    const found = buttons.find((button) => button.includes(label));
    expect(found, `button containing ${label}`).toBeDefined();
    return found!;
  }

  function isButtonDisabled(buttonHtml: string): boolean {
    const openTag = buttonHtml.slice(0, buttonHtml.indexOf(">") + 1);
    return /\sdisabled(?:="[^"]*")?(?=[\s>])/.test(openTag);
  }

  function inputAfterLabel(html: string, label: string): string | null {
    const marker = `>${label}</label>`;
    const labelIndex = html.indexOf(marker);
    if (labelIndex === -1) return null;
    const rest = html.slice(labelIndex + marker.length);
    const match = rest.match(/<input\b[^>]*>/);
    return match ? match[0] : null;
  }

  function inputValue(inputHtml: string): string {
    const match = inputHtml.match(/\bvalue="([^"]*)"/);
    return match?.[1] ?? "";
  }

  beforeEach(() => {
    mockState.account = { address: CONNECTED, isConnected: true, chainId: 8453 };
    mockState.deploymentOverride = {
      activeChainId: 8453,
      walletChainId: 8453,
      walletOnUnsupportedChain: false,
      overrides: {},
      resolvedDeployment: resolvedBaseDeployment,
      setChainOverride: () => {},
      clearChainOverride: () => {},
      bytecodeStatus: {
        chainId: 8453,
        checking: false,
        checked: false,
        missing: [],
        rpcError: false,
      },
      recheckBytecode: () => {},
    };
    mockState.chainNow = CHAIN_NOW;
    mockState.chainTimestampCalls = [];
    mockState.publicClient = {};
    mockState.walletClient = {};
    mockState.coreBet = {
      bet: makeCoreBet(),
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
    mockState.coreClaimed = { claimed: false, refresh: () => {} };
    mockState.poolData = {
      pool: makePool(),
      outcomePools: [50n, 50n],
      userStakes: [0n, 0n],
      userTotalStake: 0n,
      claimed: false,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
    mockState.tokenInfo = {
      token: TOKEN,
      symbol: "USDC",
      decimals: 6,
      balance: 1_000_000_000n,
      allowance: 1_000_000_000n,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
    mockState.chainlinkFeed = {
      feedAddress: null,
      description: "ETH / USD",
      symbol: "ETH / USD",
      decimals: 8,
      latestRound: null,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
  });

  it("C1: renders unverified market contract warnings and suppresses trusted badges and writes", () => {
    const unverifiedContract = OTHER;

    const unverifiedCore = renderToStaticMarkup(
      React.createElement(CoreBetDetail, {
        market: {
          chainId: 8453,
          kind: "core",
          contract: unverifiedContract,
          id: 7n,
        },
      }),
    );
    expect(unverifiedCore).toContain(dict.wallet.unverifiedContractTitle);
    expect(unverifiedCore).toContain(unverifiedContract);
    expect(unverifiedCore).not.toContain(dict.resolvers.socialMultisig.title);
    expect(isButtonDisabled(findButton(unverifiedCore, dict.core.accept.action))).toBe(true);
    expect(unverifiedCore).toContain(dict.wallet.unverifiedContractCheckbox);

    const unverifiedPool = renderToStaticMarkup(
      React.createElement(PoolDetail, {
        market: {
          chainId: 8453,
          kind: "pool",
          contract: unverifiedContract,
          id: 7n,
        },
      }),
    );
    expect(unverifiedPool).toContain(dict.wallet.unverifiedContractTitle);
    expect(unverifiedPool).toContain(unverifiedContract);
    expect(unverifiedPool).toContain(dict.wallet.unverifiedContractBadge);
    expect(unverifiedPool).not.toContain(dict.resolvers.socialMultisig.title);
    expect(unverifiedPool).not.toContain(dict.resolvers.chainlinkPrice.verifiedFeedBadge);
    expect(isButtonDisabled(findButton(unverifiedPool, dict.pool.placeBetAction))).toBe(true);
    expect(unverifiedPool).toContain(dict.wallet.unverifiedContractCheckbox);

    // Positive control: the canonical Core contract with a ready token can accept.
    const canonicalCore = renderToStaticMarkup(
      React.createElement(CoreBetDetail, {
        market: { chainId: 8453, kind: "core", contract: CORE, id: 7n },
      }),
    );
    expect(canonicalCore).not.toContain(dict.wallet.unverifiedContractTitle);
    expect(canonicalCore).toContain(dict.resolvers.socialMultisig.title);
    expect(isButtonDisabled(findButton(canonicalCore, dict.core.accept.action))).toBe(false);

    // Positive control for PoolDetail: canonical pool contract removes the
    // unverified-contract warning card and restores the trusted resolver badge.
    const canonicalPool = renderToStaticMarkup(
      React.createElement(PoolDetail, {
        market: { chainId: 8453, kind: "pool", contract: POOL, id: 7n },
      }),
    );
    expect(canonicalPool).not.toContain(dict.wallet.unverifiedContractTitle);
    expect(canonicalPool).not.toContain(dict.wallet.unverifiedContractBadge);
    expect(canonicalPool).not.toContain(dict.wallet.unverifiedContractCheckbox);
    expect(canonicalPool).toContain(dict.resolvers.socialMultisig.title);
  });

  it("C2: masks spoofed Chainlink terms, prefixes unknown feeds, and gates writes on feed readiness", () => {
    const terms = encodeTermsPayload({
      v: 1,
      title: "Spoofed market",
      outcomes: ["SPOOF_YES", "SPOOF_NO"],
    });
    const unknownFeedConfig: ChainlinkConfig = {
      priceFeed: FEED,
      targetPrice: 3000_00000000n,
      mode: PRICE_MODE.EXPIRY_GTE,
      maxStaleness: 3600n,
      touchChallengeWindow: 0n,
    };
    const unknownResolverData = encodeChainlinkConfig(unknownFeedConfig);
    mockState.chainlinkFeed = {
      feedAddress: FEED,
      description: "ETH / USD",
      symbol: "ETH / USD",
      decimals: 8,
      latestRound: null,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
    mockState.coreBet = {
      bet: makeCoreBet({
        resolver: CHAINLINK,
        resolverData: unknownResolverData,
        termsHash: terms.termsHash,
      }),
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
    mockState.poolData = {
      pool: makePool({
        resolver: CHAINLINK,
        resolverData: unknownResolverData,
        termsHash: terms.termsHash,
      }),
      outcomePools: [50n, 50n],
      userStakes: [0n, 0n],
      userTotalStake: 0n,
      claimed: false,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };

    const expectedShortFeed = formatChainlinkFeedSymbol({
      classification: { verified: false, pair: null, source: "unverified" },
      feedAddress: FEED,
      feedSymbol: "ETH / USD",
      feedDescription: "ETH / USD",
    });
    expect(expectedShortFeed).toContain("0x6666…6666");

    const coreHtml = renderToStaticMarkup(
      React.createElement(CoreBetDetail, {
        market: {
          chainId: 8453,
          kind: "core",
          contract: CORE,
          id: 7n,
          payload: terms.payload,
        },
      }),
    );
    expect(coreHtml).toContain(dict.resolvers.chainlinkPrice.unverifiedFeedTitle);
    expect(coreHtml).toContain(expectedShortFeed);
    expect(coreHtml).toContain("at expiry ≥ 3000");
    expect(coreHtml).not.toContain("SPOOF_YES");
    expect(coreHtml).not.toContain("SPOOF_NO");
    expect(isButtonDisabled(findButton(coreHtml, dict.core.accept.action))).toBe(true);
    expect(coreHtml).toContain(dict.resolvers.chainlinkPrice.unverifiedFeedCheckbox);

    const poolHtml = renderToStaticMarkup(
      React.createElement(PoolDetail, {
        market: {
          chainId: 8453,
          kind: "pool",
          contract: POOL,
          id: 7n,
          payload: terms.payload,
        },
      }),
    );
    expect(poolHtml).toContain(dict.resolvers.chainlinkPrice.unverifiedFeedTitle);
    expect(poolHtml).toContain(expectedShortFeed);
    expect(poolHtml).not.toContain("SPOOF_YES");
    expect(poolHtml).not.toContain("SPOOF_NO");
    expect(poolHtml).toContain(dict.resolvers.chainlinkPrice.unverifiedFeedBadge);
    expect(poolHtml).not.toContain(dict.resolvers.chainlinkPrice.verifiedFeedBadge);
    expect(isButtonDisabled(findButton(poolHtml, dict.pool.placeBetAction))).toBe(true);
    expect(poolHtml).toContain(dict.resolvers.chainlinkPrice.unverifiedFeedCheckbox);

    // A verified feed that errored (decimals null) must not bypass the
    // Chainlink metadata readiness gate.
    const officialConfig: ChainlinkConfig = {
      ...unknownFeedConfig,
      priceFeed: OFFICIAL_BASE_ETH_USD_FEED,
    };
    const officialResolverData = encodeChainlinkConfig(officialConfig);
    mockState.chainlinkFeed = {
      feedAddress: OFFICIAL_BASE_ETH_USD_FEED,
      description: "ETH / USD",
      symbol: "ETH / USD",
      decimals: null,
      latestRound: null,
      isLoading: false,
      isError: true,
      refresh: () => {},
    };
    mockState.coreBet = {
      bet: makeCoreBet({ resolver: CHAINLINK, resolverData: officialResolverData }),
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
    mockState.poolData = {
      pool: makePool({ resolver: CHAINLINK, resolverData: officialResolverData }),
      outcomePools: [50n, 50n],
      userStakes: [0n, 0n],
      userTotalStake: 0n,
      claimed: false,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };

    const erroredCore = renderToStaticMarkup(
      React.createElement(CoreBetDetail, {
        market: { chainId: 8453, kind: "core", contract: CORE, id: 7n },
      }),
    );
    expect(erroredCore).not.toContain(dict.resolvers.chainlinkPrice.unverifiedFeedTitle);
    expect(isButtonDisabled(findButton(erroredCore, dict.core.accept.action))).toBe(true);

    const erroredPool = renderToStaticMarkup(
      React.createElement(PoolDetail, {
        market: { chainId: 8453, kind: "pool", contract: POOL, id: 7n },
      }),
    );
    expect(erroredPool).not.toContain(dict.resolvers.chainlinkPrice.unverifiedFeedTitle);
    expect(isButtonDisabled(findButton(erroredPool, dict.pool.placeBetAction))).toBe(true);

    // Positive control: verified feed metadata with decimals enables Accept bet.
    mockState.chainlinkFeed = {
      feedAddress: OFFICIAL_BASE_ETH_USD_FEED,
      description: "ETH / USD",
      symbol: "ETH / USD",
      decimals: 8,
      latestRound: null,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
    const readyCore = renderToStaticMarkup(
      React.createElement(CoreBetDetail, {
        market: { chainId: 8453, kind: "core", contract: CORE, id: 7n },
      }),
    );
    expect(readyCore).toContain(dict.resolvers.chainlinkPrice.verifiedFeedBadge);
    expect(isButtonDisabled(findButton(readyCore, dict.core.accept.action))).toBe(false);

    // Positive control for PoolDetail: verified feed metadata shows the trusted
    // badge and removes the unverified-feed warning card/checkbox.
    const readyPool = renderToStaticMarkup(
      React.createElement(PoolDetail, {
        market: { chainId: 8453, kind: "pool", contract: POOL, id: 7n },
      }),
    );
    expect(readyPool).toContain(dict.resolvers.chainlinkPrice.verifiedFeedBadge);
    expect(readyPool).not.toContain(dict.resolvers.chainlinkPrice.unverifiedFeedBadge);
    expect(readyPool).not.toContain(dict.resolvers.chainlinkPrice.unverifiedFeedTitle);
    expect(readyPool).not.toContain(dict.resolvers.chainlinkPrice.unverifiedFeedCheckbox);
  });

  it("C6: renders the manual terms payload input when termsHash is committed without a URL payload", () => {
    const committed = encodeTermsPayload({ v: 1, title: "Committed without payload" });
    mockState.coreBet = {
      bet: makeCoreBet({ termsHash: committed.termsHash }),
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
    mockState.poolData = {
      pool: makePool({ termsHash: committed.termsHash }),
      outcomePools: [50n, 50n],
      userStakes: [0n, 0n],
      userTotalStake: 0n,
      claimed: false,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };

    const coreHtml = renderToStaticMarkup(
      React.createElement(CoreBetDetail, {
        market: { chainId: 8453, kind: "core", contract: CORE, id: 7n },
      }),
    );
    expect(coreHtml).toContain(dict.terms.verificationStates.missingPayload);
    const coreInput = inputAfterLabel(coreHtml, dict.terms.payloadLabel);
    expect(coreInput).not.toBeNull();
    expect(coreInput).toContain('type="text"');

    const poolHtml = renderToStaticMarkup(
      React.createElement(PoolDetail, {
        market: { chainId: 8453, kind: "pool", contract: POOL, id: 7n },
      }),
    );
    expect(poolHtml).toContain(dict.terms.verificationStates.missingPayload);
    const poolInput = inputAfterLabel(poolHtml, dict.terms.payloadLabel);
    expect(poolInput).not.toBeNull();
    expect(poolInput).toContain('type="text"');
  });

  it("C3: wires claim recipients through the stateful wallet-switch reducer", () => {
    const walletA = addr("aa");
    const walletB = addr("bb");
    const walletC = addr("cc");

    const connectedA = reduceRecipientState(
      { recipient: "", lastConnected: null },
      { type: "account-changed", connected: walletA },
    );
    expect(connectedA).toEqual({ recipient: walletA, lastConnected: walletA });
    expect(createClaimRecipientState(walletA)).toEqual({
      recipient: walletA,
      lastConnected: walletA,
    });

    const edited = reduceRecipientState(connectedA, {
      type: "user-input",
      value: walletC,
    });
    expect(edited).toEqual({ recipient: walletC, lastConnected: walletA });

    const switchedAfterEdit = reduceRecipientState(edited, {
      type: "account-changed",
      connected: walletB,
    });
    expect(switchedAfterEdit).toEqual({ recipient: walletB, lastConnected: walletB });

    const switchedWithoutEdit = reduceRecipientState(connectedA, {
      type: "account-changed",
      connected: walletB,
    });
    expect(switchedWithoutEdit).toEqual({ recipient: walletB, lastConnected: walletB });

    // Resolved Core/Pool claim inputs are seeded from the connected wallet via
    // the reducer initializer, proving both components use the reducer state.
    mockState.account = { address: walletA, isConnected: true, chainId: 8453 };
    mockState.coreBet = {
      bet: makeCoreBet({ maker: walletA, status: 4, finalOutcome: 1 }),
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
    const coreHtml = renderToStaticMarkup(
      React.createElement(CoreBetDetail, {
        market: { chainId: 8453, kind: "core", contract: CORE, id: 7n },
      }),
    );
    const coreRecipient = inputAfterLabel(coreHtml, dict.core.claim.recipientLabel);
    expect(coreRecipient).not.toBeNull();
    expect(inputValue(coreRecipient!)).toBe(walletA);

    mockState.poolData = {
      pool: makePool({ status: 2, finalOutcome: 1, totalPool: 100n }),
      outcomePools: [100n, 0n],
      userStakes: [100n, 0n],
      userTotalStake: 100n,
      claimed: false,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
    const poolHtml = renderToStaticMarkup(
      React.createElement(PoolDetail, {
        market: { chainId: 8453, kind: "pool", contract: POOL, id: 7n },
      }),
    );
    const poolRecipient = inputAfterLabel(poolHtml, dict.pool.claim.recipientLabel);
    expect(poolRecipient).not.toBeNull();
    expect(inputValue(poolRecipient!)).toBe(walletA);
  });

  it("C7: binds CoreBetDetail and PoolDetail clocks to the market chain, not the active chain", () => {
    mockState.deploymentOverride.activeChainId = 8453;
    mockState.deploymentOverride.walletChainId = 8453;
    mockState.account = { address: CONNECTED, isConnected: true, chainId: 8453 };

    mockState.chainTimestampCalls = [];
    renderToStaticMarkup(
      React.createElement(CoreBetDetail, {
        market: { chainId: 42161, kind: "core", contract: CORE, id: 7n },
      }),
    );
    expect(mockState.chainTimestampCalls).toContain(42161);
    expect(mockState.chainTimestampCalls).not.toContain(8453);

    mockState.chainTimestampCalls = [];
    renderToStaticMarkup(
      React.createElement(PoolDetail, {
        market: { chainId: 42161, kind: "pool", contract: POOL, id: 7n },
      }),
    );
    expect(mockState.chainTimestampCalls).toContain(42161);
    expect(mockState.chainTimestampCalls).not.toContain(8453);
  });

  it("C8: gates the ChainlinkProofStudio expiry submit button on chainNow vs expiry", () => {
    const expiryConfig: ChainlinkConfig = {
      priceFeed: FEED,
      targetPrice: 3000_00000000n,
      mode: PRICE_MODE.EXPIRY_GTE,
      maxStaleness: 3600n,
      touchChallengeWindow: 0n,
    };

    const renderStudio = (chainNow: bigint, roundId: string): string => {
      reactStateOverrides.queue = [
        false, // isTouchClaim
        roundId, // roundIdInput
        "0", // nextRoundIdInput
        false, // searching
        null, // foundMessage
        null, // searchError
        null, // txError
        false, // txSuccess
        false, // submitting
      ];
      try {
        return renderToStaticMarkup(
          React.createElement(ChainlinkProofStudio, {
            kind: "core",
            chainId: 8453,
            coreAddress: CORE,
            marketId: 7n,
            expiry: 1_000n,
            resolveDeadline: 2_000n,
            observationStart: 500n,
            chainNow,
            chainlinkConfig: expiryConfig,
            feedDecimals: 8,
            feedSymbol: "ETH / USD",
            writeDisabled: false,
            onResolved: async () => {},
          }),
        );
      } finally {
        reactStateOverrides.queue = null;
      }
    };

    const beforeExpiry = renderStudio(999n, "42");
    expect(beforeExpiry).toContain(dict.errors.ExpiryNotReached);
    expect(
      isButtonDisabled(findButton(beforeExpiry, dict.resolvers.chainlinkPrice.submitProofAction)),
    ).toBe(true);

    const afterExpiry = renderStudio(1_001n, "42");
    expect(afterExpiry).not.toContain(dict.errors.ExpiryNotReached);
    expect(
      isButtonDisabled(findButton(afterExpiry, dict.resolvers.chainlinkPrice.submitProofAction)),
    ).toBe(false);
  });

  it("C9: renders the MarketExplorer RPC error banner when loading fails", () => {
    reactStateOverrides.queue = [
      "all", // filter
      0, // page
      { bets: 0n, pools: 0n }, // counts
      true, // countsLoaded
      true, // countsError
      [], // items
      false, // itemsError
      false, // isLoading
      0, // refreshKey
      "core", // jumpKind
      "", // jumpId
      null, // jumpError
    ];
    let failedHtml: string;
    try {
      failedHtml = renderToStaticMarkup(React.createElement(MarketExplorer));
    } finally {
      reactStateOverrides.queue = null;
    }
    expect(failedHtml).toContain(dict.common.rpcError);
    expect(failedHtml).toContain(dict.common.retry);

    reactStateOverrides.queue = [
      "all",
      0,
      { bets: 0n, pools: 0n },
      true,
      false,
      [],
      false,
      false,
      0,
      "core",
      "",
      null,
    ];
    let healthyHtml: string;
    try {
      healthyHtml = renderToStaticMarkup(React.createElement(MarketExplorer));
    } finally {
      reactStateOverrides.queue = null;
    }
    expect(healthyHtml).not.toContain(dict.common.rpcError);
    expect(healthyHtml).toContain(dict.common.notFound);
  });
});
