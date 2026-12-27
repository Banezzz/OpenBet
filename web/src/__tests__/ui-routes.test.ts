import { ed25519 } from "@noble/curves/ed25519";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  derivePythOutcomeLabels,
  buildMarketQuery,
  buildSolanaMarketQuery,
  parseMarketQuery,
  parseSolanaMarketQuery,
  decodeOpenBetError,
  encodeChainlinkConfig,
  encodeMultisigConfig,
  encodeOptimisticConfig,
  encodeTermsPayload,
  computeIpfsRawCidV1,
  encodeCanonicalTermsBytes,
  formatPythPrice,
  type ChainlinkConfig,
  type MultisigConfig,
  type ParsedSolanaMarketQuery,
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
import { CoreDesk } from "../components/CoreDesk";
import { OrderDesk } from "../components/OrderDesk";
import { OrderDetail, computeQuickFillAmount } from "../components/OrderDetail";
import { PoolDesk } from "../components/PoolDesk";
import { PoolDetail } from "../components/PoolDetail";
import { PortfolioDashboard } from "../components/PortfolioDashboard";
import { ChainlinkProofStudio } from "../components/ChainlinkProofStudio";
import { MarketExplorer, parseCompanionMarkets } from "../components/MarketExplorer";
import {
  CompanionPublishRow,
  CreationReceipt,
  describeEvmResolverPreview,
} from "../components/ResolverConfigForm";
import {
  advanceChainClockTick,
  reconcilePolledChainClock,
  type PolledChainClockState,
} from "../components/Providers";
import type { CoreBetData, PoolData } from "../components/hooks";
import {
  ChallengeCountdownBanner,
  CreationStepRail,
  CreationStudioShell,
  MarketSummaryCard,
  OddsSplitBar,
  ShareLinkCard,
  StickyBetSlipLayout,
  computeBinaryOdds,
  forgetSummaryTermsMisses,
  formatCompactDuration,
  formatPotLabel,
  loadSummaryTerms,
  normalizeSummaryTermsHash,
} from "../components/shared";
import {
  computePoolStakeBudget,
  formatOrderPotLabel,
} from "../components/shared/MarketSummaryCard";
import { SolanaCoreBetDetail } from "../components/solana/SolanaCoreBetDetail";
import { SolanaCoreDesk } from "../components/solana/SolanaCoreDesk";
import { SolanaMarketExplorer } from "../components/solana/SolanaMarketExplorer";
import { SolanaOrderDesk } from "../components/solana/SolanaOrderDesk";
import { SolanaOrderDetail } from "../components/solana/SolanaOrderDetail";
import { SolanaPoolDesk } from "../components/solana/SolanaPoolDesk";
import { SolanaPoolDetail } from "../components/solana/SolanaPoolDetail";
import {
  SolanaPortfolioDashboard,
  backfillSolanaPortfolioMints,
  normalizeCompanionSolanaItem,
  parseCompanionSolanaSnapshot,
  type SolanaPortfolioSnapshot,
} from "../components/solana/SolanaPortfolioDashboard";
import { SolanaPythStudio } from "../components/solana/SolanaPythStudio";
import {
  SolanaResolverForm,
  createInitialSolanaResolverFormState,
  describeSolanaResolverPreview,
  resolveSolanaResolverForm,
} from "../components/solana/SolanaResolverForm";
import { SolanaWitnessStudio } from "../components/solana/SolanaWitnessStudio";
import { withPreservedAutoPublishTerms } from "../components/ContractSettingsModal";
import {
  readStoredEndpointOverrides,
  RUNTIME_ENDPOINTS_STORAGE_KEY,
  writeRuntimeEndpoints,
} from "../components/runtime-settings";
import {
  buildMainMarketCloseInstructions,
  buildSolanaOutcomeLabels,
  canWriteAgainstSolanaMarket,
  createSolanaRecipientAtaState,
  formatPythFeedSymbol,
  preValidateSolanaPoolInvite,
  reduceSolanaRecipientAtaState,
  selectSplFundingTokenAccount,
} from "../components/solana/solana-view-helpers";
import {
  deriveSolanaClusterFromQuery,
  type SolanaProgramImmutabilityStatus,
} from "../components/solana/SolanaProvider";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  BPF_UPGRADEABLE_LOADER_ID,
  MAX_WITNESS_SET_SIZE,
  PRICE_UPDATE_V2_DISCRIMINATOR,
  SPL_TOKEN_PROGRAM_ID,
  SYS_PROGRAM_ID,
  bytesToHex,
  bytesToPubkey,
  decodePriceUpdateV2,
  deriveAssociatedTokenAddress,
  deriveBetPda,
  deriveBetVaultPda,
  deriveOrderFillPda,
  deriveOrderPda,
  deriveOrderVaultPda,
  derivePoolPda,
  derivePoolVaultPda,
  deriveProgramDataAddress,
  encodeBase58,
  encodeI32LE,
  encodeI64LE,
  encodePoolAccount,
  encodeU64LE,
  formatSolanaPoolInviteMessage,
  hexToBytes,
  pubkeyToBytes,
  signSolanaOffchainMessage,
  type BetAccountData,
  type OrderAccountData,
  type OrderFillAccountData,
  type PoolAccountData,
  type PoolPositionAccountData,
  type PythConfig,
  type ResolverSpec,
} from "../solana";

// Next.js uses the automatic JSX runtime, while the standalone Vitest config
// leaves JSX as classic React.createElement calls in .tsx components.
(globalThis as unknown as { React: typeof React }).React = React;

const mockState = vi.hoisted(() => ({
  locale: "en" as "en" | "zh-CN" | "zh-TW" | "ja" | "ko",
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
  supportedUsdc: null as Address | null,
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
  orderData: {
    order: null as unknown,
    userFill: 0n,
    userMatchedMaker: 0n,
    claimed: false,
    isLoading: false,
    isError: false,
    refresh: () => {},
  },
}));

type MockSolanaImmutability = {
  programId: string;
  exists: boolean;
  executable: boolean;
  owner: string | null;
  programDataAddress: string | null;
  upgradeAuthority: string | null;
  isImmutable: boolean;
  rpcError: string | null;
  checking: boolean;
};

type MockSplTokenAccountBalance = {
  tokenAccount: string;
  owner: string;
  mint: string;
  amount: bigint;
};

type MockSplMintState = {
  parsedMint: string | null;
  mint: string | null;
  decimals: number | null;
  totalAmount: bigint | null;
  primaryTokenAccount: string | null;
  accounts: readonly MockSplTokenAccountBalance[];
  isLoading: boolean;
  error: string | null;
  refresh: () => void;
};

const solanaMock = vi.hoisted(() => {
  const state = {
    chainFamily: "evm" as "evm" | "solana",
    setChainFamily: () => {},
    syncChainFamilyFromQuery: () => {},
    activeCluster: "devnet" as "mainnet-beta" | "devnet" | "localnet",
    setActiveCluster: () => {},
    solanaOverrides: {} as Record<string, unknown>,
    setClusterOverride: () => {},
    clearClusterOverride: () => {},
    resolvedSolanaDeployment: {
      cluster: "devnet" as "mainnet-beta" | "devnet" | "localnet",
      programId: "Bet1111111111111111111111111111111111111111" as string | null,
      upgradeAuthority: null as string | null,
      source: "registry" as "runtime-override" | "env" | "registry" | "unconfigured",
      isCustomOverride: false,
    },
    rpc: {} as unknown,
    programImmutability: null as MockSolanaImmutability | null,
    programImmutabilityByKey: {} as Record<string, MockSolanaImmutability>,
    inspectProgram: async (_cluster: string, programId: string): Promise<MockSolanaImmutability> => ({
      programId,
      exists: true,
      executable: true,
      owner: null,
      programDataAddress: null,
      upgradeAuthority: null,
      isImmutable: true,
      rpcError: null,
      checking: false,
    }),
    refreshProgramImmutability: async () => {},
    solanaClockNow: null as bigint | null,
    refreshSolanaClock: async () => {},
    mintStateOverride: null as MockSplMintState | null,
    mintStateInputs: [] as Array<{
      mintInput: string;
      ownerPubkey: string | null;
      targetCluster?: string;
    }>,
    submitInstructions: async () => ({
      signature: "",
      confirmationStatus: "confirmed",
      slot: null as bigint | null,
    }),
    solanaWallet: {
      publicKey: null as string | null,
      wallets: [] as unknown[],
      selectedWalletId: null as string | null,
      setSelectedWalletId: () => {},
      isConnected: false,
      isConnecting: false,
      error: null as string | null,
      connect: async () => null as string | null,
      disconnect: async () => {},
      signMessage: async () => ({
        publicKey: "",
        signature: new Uint8Array(),
        signatureBase58: "",
      }),
      signAndSendTransaction: async () => "",
    },
  };
  return {
    state,
    getContext: () => ({
      ...state,
      resolveDeploymentForCluster: (cluster: string) => ({
        ...state.resolvedSolanaDeployment,
        cluster,
      }),
    }),
  };
});

const reactStateOverrides = vi.hoisted(() => ({
  queue: null as unknown[] | null,
  /** Observes every `setState` value, e.g. from a captured click handler. */
  onSet: null as ((value: unknown) => void) | null,
  /** Positional `useRef` store that keeps refs alive between static renders. */
  refs: null as Array<{ current: unknown }> | null,
  refCursor: 0,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const mockedUseState = ((initialState: unknown) => {
    let initial = initialState;
    if (reactStateOverrides.queue !== null && reactStateOverrides.queue.length > 0) {
      const next = reactStateOverrides.queue.shift();
      if (next !== undefined) initial = next;
    }
    const [value, setValue] = actual.useState(initial);
    return [
      value,
      (next: unknown) => {
        reactStateOverrides.onSet?.(next);
        setValue(next);
      },
    ];
  }) as typeof actual.useState;
  const mockedUseRef = ((initialValue: unknown) => {
    const ref = actual.useRef(initialValue);
    if (reactStateOverrides.refs === null) return ref;
    const slot = reactStateOverrides.refCursor;
    reactStateOverrides.refCursor += 1;
    return (reactStateOverrides.refs[slot] ??= ref);
  }) as typeof actual.useRef;
  const actualRecord = actual as unknown as Record<string, unknown>;
  return {
    ...actualRecord,
    default: actualRecord.default ?? actual,
    useState: mockedUseState,
    useRef: mockedUseRef,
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
  Plus: () => null,
  RefreshCw: () => null,
  Search: () => null,
  Trash2: () => null,
}));

vi.mock("../components/solana/SolanaProvider", async () => {
  const actual = await vi.importActual<
    typeof import("../components/solana/SolanaProvider")
  >("../components/solana/SolanaProvider");
  return {
    useSolana: () => solanaMock.getContext(),
    programImmutabilityKey: (cluster: string, programId: string) =>
      `${cluster}:${programId}`,
    useSolanaClock: (
      targetCluster?: "mainnet-beta" | "devnet" | "localnet",
    ) => {
      const cluster = targetCluster ?? solanaMock.state.activeCluster;
      return {
        clockNow:
          cluster === solanaMock.state.activeCluster
            ? solanaMock.state.solanaClockNow
            : null,
        refreshClock: solanaMock.state.refreshSolanaClock,
      };
    },
    deriveSolanaClusterFromQuery: actual.deriveSolanaClusterFromQuery,
  };
});

vi.mock("../components/solana/solana-view-helpers", async () => {
  const actual = await vi.importActual<
    typeof import("../components/solana/solana-view-helpers")
  >("../components/solana/solana-view-helpers");
  return {
    ...actual,
    useSplMintState: (
      mintInput: string,
      ownerPubkey: string | null,
      targetCluster?: "mainnet-beta" | "devnet" | "localnet",
    ) => {
      solanaMock.state.mintStateInputs.push({
        mintInput,
        ownerPubkey,
        targetCluster,
      });
      if (solanaMock.state.mintStateOverride !== null) {
        return solanaMock.state.mintStateOverride;
      }
      return actual.useSplMintState(mintInput, ownerPubkey, targetCluster);
    },
  };
});

vi.mock("../components/hooks", () => ({
  useCoreBet: () => mockState.coreBet,
  useCoreClaimed: () => mockState.coreClaimed,
  usePoolData: () => mockState.poolData,
  useOrderData: () => mockState.orderData,
  useTokenInfo: () => mockState.tokenInfo,
  useChainlinkFeed: () => mockState.chainlinkFeed,
  useContractSupportedEvmTokens: () => ({
    weth: null,
    usdc: mockState.supportedUsdc,
    usdt: null,
    isLocalMocks: false,
  }),
}));

vi.mock("../components/Providers", async () => {
  const i18n = await vi.importActual<typeof import("../i18n")>("../i18n");
  const providers = await vi.importActual<typeof import("../components/Providers")>(
    "../components/Providers",
  );
  return {
    reconcilePolledChainClock: providers.reconcilePolledChainClock,
    advanceChainClockTick: providers.advanceChainClockTick,
    useI18n: () => ({
      locale: mockState.locale,
      setLocale: () => {},
      dict: i18n.getDictionary(mockState.locale),
    }),
    useSolana: () => solanaMock.getContext(),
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

const SOLANA_PROGRAM = "Bet1111111111111111111111111111111111111111";
const SOLANA_ROGUE_PROGRAM = "H6ZhbAvc22DjNM981nLyHke2dQdnsLkAG3HBFAt6Cb9g";
const SOLANA_POOL_PDA = "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw";
const SOLANA_MAKER = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi";
const SOLANA_CREATOR = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR";
const SOLANA_BETTOR = "CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8";
const SOLANA_WALLET_A = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SOLANA_WALLET_B = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const SOLANA_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOLANA_WITNESS = "GRdYT7N5ASgeXRXv46huhD7ssjuTxBMQnfRxbYGrrEmC";
const SOLANA_UPGRADE_AUTHORITY = "5xznRdPFR2UJgfbTB99XSqUT1bC2XKddwNZGWRh7ijnE";
const SOLANA_VERIFIED_FEED =
  "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";
const SOLANA_UNVERIFIED_FEED = `0x${"42".repeat(32)}`;
const SOLANA_SSR_NOW = 1_000_000_000n;

function makeSolanaKeypair(seed: number): { secretKey: Uint8Array; pubkey: string } {
  const secretKey = new Uint8Array(32).fill(seed);
  return { secretKey, pubkey: bytesToPubkey(ed25519.getPublicKey(secretKey)) };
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

function resetSolanaMock() {
  const state = solanaMock.state;
  state.chainFamily = "solana";
  state.activeCluster = "devnet";
  state.resolvedSolanaDeployment = {
    cluster: "devnet",
    programId: SOLANA_PROGRAM,
    upgradeAuthority: null,
    source: "registry",
    isCustomOverride: false,
  };
  state.programImmutability = null;
  state.programImmutabilityByKey = {};
  state.solanaClockNow = SOLANA_SSR_NOW;
  state.mintStateOverride = null;
  state.mintStateInputs = [];
  state.rpc = {};
  state.solanaWallet = {
    publicKey: SOLANA_WALLET_B,
    wallets: [],
    selectedWalletId: null,
    setSelectedWalletId: () => {},
    isConnected: true,
    isConnecting: false,
    error: null,
    connect: async () => null,
    disconnect: async () => {},
    signMessage: async () => ({
      publicKey: SOLANA_WALLET_B,
      signature: new Uint8Array(64),
      signatureBase58: "",
    }),
    signAndSendTransaction: async () => "",
  };
  state.inspectProgram = async (_cluster: string, programId: string) => ({
    programId,
    exists: true,
    executable: true,
    owner: BPF_UPGRADEABLE_LOADER_ID,
    programDataAddress: null,
    upgradeAuthority: null,
    isImmutable: true,
    rpcError: null,
    checking: false,
  });
}

describe("deep-link market routing", () => {
  it("routes explorer, desk views, and invalid miscellaneous queries", () => {
    expect(resolveMarketRoute("")).toEqual({ view: "explorer" });
    expect(resolveMarketRoute("?view=create")).toEqual({ view: "create-hub" });
    expect(resolveMarketRoute("?view=core")).toEqual({ view: "core-desk" });
    expect(resolveMarketRoute("?view=pool")).toEqual({ view: "pool-desk" });
    expect(resolveMarketRoute("?view=order")).toEqual({ view: "order-desk" });
    expect(resolveMarketRoute("?family=solana&view=create")).toEqual({
      view: "solana-create-hub",
    });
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

describe("Solana deep-link market routing", () => {
  const terms = encodeTermsPayload({
    v: 1,
    title: "Solana market",
    outcomes: ["Yes", "No"],
  });
  const signer = makeSolanaKeypair(31);
  const inviteMessage = formatSolanaPoolInviteMessage({
    programId: SOLANA_PROGRAM,
    poolPda: SOLANA_POOL_PDA,
    createdSlot: 42n,
    bettor: SOLANA_BETTOR,
    deadline: 1_900_000_000n,
  });
  const signatureBytes = signSolanaOffchainMessage(signer.secretKey, inviteMessage);
  const inviteSigHex = `0x${bytesToHex(signatureBytes)}`;
  const inviteSigBase58 = encodeBase58(signatureBytes);

  it("routes Solana explorer, desks, and invalid Solana views", () => {
    expect(resolveMarketRoute("?family=solana")).toEqual({ view: "solana-explorer" });
    expect(resolveMarketRoute("family=solana")).toEqual({ view: "solana-explorer" });
    expect(resolveMarketRoute("?family=solana&view=core")).toEqual({
      view: "solana-core-desk",
    });
    expect(resolveMarketRoute("?family=solana&view=pool")).toEqual({
      view: "solana-pool-desk",
    });
    expect(resolveMarketRoute("?family=solana&view=unknown")).toEqual({
      view: "invalid",
      reason: "market-query",
    });
  });

  it("routes valid core and pool links from buildSolanaMarketQuery preserving Base58 case", () => {
    const coreQuery = buildSolanaMarketQuery({
      cluster: "devnet",
      kind: "core",
      program: SOLANA_PROGRAM,
      market: SOLANA_POOL_PDA,
      payload: terms.payload,
    });
    const parsedCore = parseSolanaMarketQuery(coreQuery);
    expect(parsedCore).not.toBeNull();
    if (parsedCore) {
      expect(parsedCore.family).toBe("solana");
      expect(parsedCore.cluster).toBe("devnet");
      expect(parsedCore.kind).toBe("core");
      expect(parsedCore.program).toBe(SOLANA_PROGRAM);
      expect(parsedCore.market).toBe(SOLANA_POOL_PDA);
      expect(parsedCore.payload).toBe(terms.payload);
    }
    const coreRoute = resolveMarketRoute(coreQuery);
    expect(coreRoute.view).toBe("solana-core-detail");
    if (coreRoute.view === "solana-core-detail") {
      expect(coreRoute.market).toEqual({
        family: "solana",
        cluster: "devnet",
        kind: "core",
        program: SOLANA_PROGRAM,
        market: SOLANA_POOL_PDA,
        payload: terms.payload,
      });
      expect(coreRoute.market.program).toBe(SOLANA_PROGRAM);
      expect(coreRoute.market.market).toBe(SOLANA_POOL_PDA);
    }
    expect(resolveMarketRoute(new URLSearchParams(coreQuery))).toEqual(coreRoute);

    for (const inviteSig of [inviteSigHex, inviteSigBase58]) {
      const poolQuery = buildSolanaMarketQuery({
        cluster: "mainnet-beta",
        kind: "pool",
        program: SOLANA_PROGRAM,
        market: SOLANA_POOL_PDA,
        payload: terms.payload,
        inviteBettor: SOLANA_BETTOR,
        inviteDeadline: 1_900_000_000n,
        inviteSig,
      });
      const parsedPool = parseSolanaMarketQuery(poolQuery);
      expect(parsedPool).not.toBeNull();
      if (parsedPool) {
        expect(parsedPool.program).toBe(SOLANA_PROGRAM);
        expect(parsedPool.market).toBe(SOLANA_POOL_PDA);
        expect(parsedPool.inviteBettor).toBe(SOLANA_BETTOR);
        expect(parsedPool.inviteDeadline).toBe(1_900_000_000n);
        expect(parsedPool.inviteSig).toBe(inviteSig);
      }
      const poolRoute = resolveMarketRoute(poolQuery);
      expect(poolRoute.view).toBe("solana-pool-detail");
      if (poolRoute.view === "solana-pool-detail") {
        expect(poolRoute.market).toEqual({
          family: "solana",
          cluster: "mainnet-beta",
          kind: "pool",
          program: SOLANA_PROGRAM,
          market: SOLANA_POOL_PDA,
          payload: terms.payload,
          inviteBettor: SOLANA_BETTOR,
          inviteDeadline: 1_900_000_000n,
          inviteSig,
        });
        expect(poolRoute.market.program).toBe(SOLANA_PROGRAM);
        expect(poolRoute.market.market).toBe(SOLANA_POOL_PDA);
        expect(poolRoute.market.inviteBettor).toBe(SOLANA_BETTOR);
      }
    }
  });

  it("fails closed on mixed, unknown, missing-family, and default-pubkey queries", () => {
    expect(
      resolveMarketRoute(
        `?family=solana&chain=8453&kind=core&program=${SOLANA_PROGRAM}&market=${SOLANA_POOL_PDA}`,
      ),
    ).toEqual({ view: "invalid", reason: "market-query" });
    expect(
      resolveMarketRoute(
        `?family=evm&cluster=devnet&kind=core&program=${SOLANA_PROGRAM}&market=${SOLANA_POOL_PDA}`,
      ),
    ).toEqual({ view: "invalid", reason: "market-query" });
    expect(
      resolveMarketRoute(
        `?chain=8453&cluster=devnet&kind=core&program=${SOLANA_PROGRAM}&market=${SOLANA_POOL_PDA}`,
      ),
    ).toEqual({ view: "invalid", reason: "market-query" });
    expect(resolveMarketRoute("?family=bitcoin")).toEqual({
      view: "invalid",
      reason: "market-query",
    });
    expect(
      resolveMarketRoute(
        `?cluster=devnet&kind=core&program=${SOLANA_PROGRAM}&market=${SOLANA_POOL_PDA}`,
      ),
    ).toEqual({ view: "invalid", reason: "market-query" });
    expect(resolveMarketRoute("?cluster=devnet")).toEqual({
      view: "invalid",
      reason: "market-query",
    });
    expect(resolveMarketRoute(`?program=${SOLANA_PROGRAM}`)).toEqual({
      view: "invalid",
      reason: "market-query",
    });
    expect(resolveMarketRoute(`?market=${SOLANA_POOL_PDA}`)).toEqual({
      view: "invalid",
      reason: "market-query",
    });
    expect(
      resolveMarketRoute(
        `?family=solana&cluster=devnet&kind=core&program=${SYS_PROGRAM_ID}&market=${SOLANA_POOL_PDA}`,
      ),
    ).toEqual({ view: "invalid", reason: "market-query" });
    expect(
      resolveMarketRoute(
        `?family=solana&cluster=devnet&kind=pool&program=${SOLANA_PROGRAM}&market=${SYS_PROGRAM_ID}`,
      ),
    ).toEqual({ view: "invalid", reason: "market-query" });
    expect(
      parseSolanaMarketQuery(
        `family=solana&cluster=devnet&kind=core&program=${SOLANA_PROGRAM}&market=${SYS_PROGRAM_ID}`,
      ),
    ).toBeNull();
    expect(() =>
      buildSolanaMarketQuery({
        cluster: "devnet",
        kind: "core",
        program: SYS_PROGRAM_ID,
        market: SOLANA_POOL_PDA,
      }),
    ).toThrow(RangeError);
    expect(() =>
      buildSolanaMarketQuery({
        cluster: "devnet",
        kind: "core",
        program: SOLANA_PROGRAM,
        market: SYS_PROGRAM_ID,
      }),
    ).toThrow(RangeError);
  });
});

describe("Solana view security helpers", () => {
  const dict = getDictionary("en");

  it("resets the recipient ATA unconditionally when switching Wallet A to Wallet B", () => {
    const ataA = deriveAssociatedTokenAddress(SOLANA_WALLET_A, SOLANA_MINT);
    const ataB = deriveAssociatedTokenAddress(SOLANA_WALLET_B, SOLANA_MINT);
    expect(ataA).not.toBe(ataB);

    const initial = createSolanaRecipientAtaState(SOLANA_WALLET_A, SOLANA_MINT);
    expect(initial.recipientTokenAccount).toBe(ataA);
    expect(initial.derivedAta).toBe(ataA);
    expect(initial.lastWallet).toBe(SOLANA_WALLET_A);
    expect(initial.lastMint).toBe(SOLANA_MINT);

    const edited = reduceSolanaRecipientAtaState(initial, {
      type: "user-input",
      value: SOLANA_BETTOR,
    });
    expect(edited.recipientTokenAccount).toBe(SOLANA_BETTOR);

    const switched = reduceSolanaRecipientAtaState(edited, {
      type: "context-changed",
      connectedWallet: SOLANA_WALLET_B,
      mint: SOLANA_MINT,
    });
    expect(switched.recipientTokenAccount).toBe(ataB);
    expect(switched.derivedAta).toBe(ataB);
    expect(switched.lastWallet).toBe(SOLANA_WALLET_B);
    expect(switched.lastMint).toBe(SOLANA_MINT);
    expect(switched.recipientTokenAccount).not.toBe(ataA);
    expect(switched.recipientTokenAccount).not.toBe(SOLANA_BETTOR);

    const preserved = reduceSolanaRecipientAtaState(edited, {
      type: "context-changed",
      connectedWallet: SOLANA_WALLET_A,
      mint: SOLANA_MINT,
    });
    expect(preserved.recipientTokenAccount).toBe(SOLANA_BETTOR);

    const reset = reduceSolanaRecipientAtaState(edited, { type: "reset-derived" });
    expect(reset.recipientTokenAccount).toBe(ataA);

    const disconnected = reduceSolanaRecipientAtaState(edited, {
      type: "context-changed",
      connectedWallet: null,
      mint: SOLANA_MINT,
    });
    expect(disconnected.recipientTokenAccount).toBe("");
    expect(disconnected.derivedAta).toBeNull();
  });

  it("blocks writes on unverified programs, unverified mainnet upgrades, and unverified Pyth feeds until acknowledged", () => {
    const base = {
      cluster: "devnet" as const,
      programVerification: "canonical" as const,
      unverifiedProgramAck: false,
      programImmutability: null,
      upgradeableProgramAck: false,
      isPythResolver: false,
      pythFeedVerified: true,
      unverifiedPythAck: false,
    };
    expect(canWriteAgainstSolanaMarket(base)).toBe(true);
    expect(
      canWriteAgainstSolanaMarket({
        ...base,
        programVerification: "unverified-program",
      }),
    ).toBe(false);
    expect(
      canWriteAgainstSolanaMarket({
        ...base,
        programVerification: "unverified-program",
        unverifiedProgramAck: true,
      }),
    ).toBe(true);

    const immutable: SolanaProgramImmutabilityStatus = {
      programId: SOLANA_PROGRAM,
      exists: true,
      executable: true,
      owner: BPF_UPGRADEABLE_LOADER_ID,
      programDataAddress: deriveProgramDataAddress(SOLANA_PROGRAM),
      upgradeAuthority: null,
      isImmutable: true,
      rpcError: null,
      checking: false,
    };
    const mainnetBase = { ...base, cluster: "mainnet-beta" as const };
    expect(canWriteAgainstSolanaMarket({ ...mainnetBase, programImmutability: null })).toBe(
      false,
    );
    expect(
      canWriteAgainstSolanaMarket({
        ...mainnetBase,
        programImmutability: { ...immutable, checking: true },
      }),
    ).toBe(false);
    expect(
      canWriteAgainstSolanaMarket({
        ...mainnetBase,
        programImmutability: { ...immutable, checking: true },
        upgradeableProgramAck: true,
      }),
    ).toBe(false);
    expect(
      canWriteAgainstSolanaMarket({
        ...mainnetBase,
        programImmutability: { ...immutable, rpcError: "rpc unavailable" },
      }),
    ).toBe(false);
    expect(
      canWriteAgainstSolanaMarket({
        ...mainnetBase,
        programImmutability: { ...immutable, exists: false },
      }),
    ).toBe(false);
    expect(
      canWriteAgainstSolanaMarket({
        ...mainnetBase,
        programImmutability: { ...immutable, executable: false },
      }),
    ).toBe(false);
    expect(canWriteAgainstSolanaMarket({ ...mainnetBase, programImmutability: immutable })).toBe(
      true,
    );

    const upgradeable: SolanaProgramImmutabilityStatus = {
      ...immutable,
      upgradeAuthority: SOLANA_UPGRADE_AUTHORITY,
      isImmutable: false,
    };
    expect(
      canWriteAgainstSolanaMarket({ ...mainnetBase, programImmutability: upgradeable }),
    ).toBe(false);
    expect(
      canWriteAgainstSolanaMarket({
        ...mainnetBase,
        programImmutability: upgradeable,
        upgradeableProgramAck: true,
      }),
    ).toBe(true);

    expect(
      canWriteAgainstSolanaMarket({
        ...base,
        isPythResolver: true,
        pythFeedVerified: false,
      }),
    ).toBe(false);
    expect(
      canWriteAgainstSolanaMarket({
        ...base,
        isPythResolver: true,
        pythFeedVerified: false,
        unverifiedPythAck: true,
      }),
    ).toBe(true);
    expect(
      canWriteAgainstSolanaMarket({
        ...base,
        isPythResolver: true,
        pythFeedVerified: true,
      }),
    ).toBe(true);
  });

  it("overrides creator terms with protocol-derived labels and prefixes unverified Pyth feeds", () => {
    const baseConfig: PythConfig = {
      feedId: SOLANA_VERIFIED_FEED,
      targetPrice: 1000_00000000n,
      expectedExpo: -8,
      maxConf: 1000_00000000n,
      mode: "ExpiryGte",
      maxStaleness: 3600n,
      touchChallengeWindow: 0n,
    };
    const adversarialTerms = ["ETH BELOW 1000", "ETH ABOVE 1000"];

    const verifiedLabels = buildSolanaOutcomeLabels({
      numOutcomes: 2,
      resolver: { kind: "PythPrice", config: baseConfig },
      termsOutcomes: adversarialTerms,
      dict,
    });
    const verifiedDerived = derivePythOutcomeLabels(baseConfig, "ETH / USD", dict);
    expect(verifiedLabels).toEqual([verifiedDerived.outcome1, verifiedDerived.outcome2]);
    expect(verifiedLabels[0]).toContain("ETH / USD");
    expect(verifiedLabels[0]).toContain("1000");
    expect(verifiedLabels.join(" ")).not.toContain("ETH BELOW 1000");
    expect(verifiedLabels.join(" ")).not.toContain("ETH ABOVE 1000");

    const unverifiedConfig: PythConfig = {
      ...baseConfig,
      feedId: SOLANA_UNVERIFIED_FEED,
    };
    const feedSymbol = formatPythFeedSymbol(SOLANA_UNVERIFIED_FEED);
    expect(feedSymbol.verified).toBe(false);
    expect(feedSymbol.label.startsWith("0x424242")).toBe(true);
    expect(feedSymbol.label).toContain("…");

    const unverifiedLabels = buildSolanaOutcomeLabels({
      numOutcomes: 2,
      resolver: { kind: "PythPrice", config: unverifiedConfig },
      termsOutcomes: adversarialTerms,
      dict,
    });
    const unverifiedDerived = derivePythOutcomeLabels(
      unverifiedConfig,
      feedSymbol.label,
      dict,
    );
    expect(unverifiedLabels).toEqual([
      unverifiedDerived.outcome1,
      unverifiedDerived.outcome2,
    ]);
    expect(unverifiedLabels[0]).toContain(feedSymbol.label);
    expect(unverifiedLabels[1]).toContain(feedSymbol.label);
    expect(unverifiedLabels.join(" ")).not.toContain("ETH BELOW 1000");
    expect(unverifiedLabels.join(" ")).not.toContain("ETH ABOVE 1000");
  });

  it("verifies real Ed25519 PoolInvite signatures and rejects wrong bettor, expiry, and tampering", () => {
    const gateSigner = makeSolanaKeypair(41);
    const deadline = 1_900_000_000n;
    const createdSlot = 42n;
    const message = formatSolanaPoolInviteMessage({
      programId: SOLANA_PROGRAM,
      poolPda: SOLANA_POOL_PDA,
      createdSlot,
      bettor: SOLANA_BETTOR,
      deadline,
    });
    const signature = signSolanaOffchainMessage(gateSigner.secretKey, message);
    const base = {
      programId: SOLANA_PROGRAM,
      poolPda: SOLANA_POOL_PDA,
      createdSlot,
      gateSigner: gateSigner.pubkey,
      connectedWallet: SOLANA_BETTOR,
      inviteBettor: SOLANA_BETTOR,
      inviteDeadline: deadline,
      inviteSig: `0x${bytesToHex(signature)}`,
      solanaClockNow: deadline - 1n,
    };

    const hexOk = preValidateSolanaPoolInvite(base);
    expect(hexOk.ok).toBe(true);
    if (hexOk.ok && hexOk.mode === "ed25519") {
      expect(hexOk.bettor).toBe(SOLANA_BETTOR);
      expect(hexOk.deadline).toBe(deadline);
      expect(hexOk.signatureBytes).toEqual(signature);
      expect(hexOk.messageUtf8).toBe(message);
    }
    expect(
      preValidateSolanaPoolInvite({
        ...base,
        inviteSig: encodeBase58(signature),
      }).ok,
    ).toBe(true);
    expect(
      preValidateSolanaPoolInvite({
        ...base,
        solanaClockNow: deadline,
      }).ok,
    ).toBe(true);

    expect(
      preValidateSolanaPoolInvite({
        ...base,
        connectedWallet: SOLANA_WALLET_B,
      }),
    ).toEqual({ ok: false, code: "wrong-bettor" });
    expect(
      preValidateSolanaPoolInvite({
        ...base,
        inviteBettor: SOLANA_WALLET_B,
      }),
    ).toEqual({ ok: false, code: "wrong-bettor" });
    expect(
      preValidateSolanaPoolInvite({
        ...base,
        solanaClockNow: deadline + 1n,
      }),
    ).toEqual({ ok: false, code: "expired" });
    const tampered = new Uint8Array(signature);
    tampered[0] ^= 0xff;
    expect(
      preValidateSolanaPoolInvite({
        ...base,
        inviteSig: `0x${bytesToHex(tampered)}`,
      }),
    ).toEqual({ ok: false, code: "invalid-signature" });
    expect(
      preValidateSolanaPoolInvite({
        ...base,
        inviteDeadline: deadline + 1n,
      }),
    ).toEqual({ ok: false, code: "invalid-signature" });
  });
});

describe("SolanaCoreBetDetail and SolanaPoolDetail SSR wiring", () => {
  const dict = getDictionary("en");
  const CORE_MARKET_PDA = deriveBetPda(SOLANA_PROGRAM, SOLANA_MAKER, 1n);
  const CORE_VAULT_PDA = deriveBetVaultPda(SOLANA_PROGRAM, CORE_MARKET_PDA);
  const POOL_MARKET_PDA = derivePoolPda(SOLANA_PROGRAM, SOLANA_CREATOR, 7n);
  const POOL_VAULT_PDA = derivePoolVaultPda(SOLANA_PROGRAM, POOL_MARKET_PDA);
  const ATA_A = deriveAssociatedTokenAddress(SOLANA_WALLET_A, SOLANA_MINT);
  const ATA_B = deriveAssociatedTokenAddress(SOLANA_WALLET_B, SOLANA_MINT);

  function makeImmutability(
    overrides: Partial<SolanaProgramImmutabilityStatus> = {},
  ): SolanaProgramImmutabilityStatus {
    return {
      programId: SOLANA_PROGRAM,
      exists: true,
      executable: true,
      owner: BPF_UPGRADEABLE_LOADER_ID,
      programDataAddress: deriveProgramDataAddress(SOLANA_PROGRAM),
      upgradeAuthority: null,
      isImmutable: true,
      rpcError: null,
      checking: false,
      ...overrides,
    };
  }

  function makeOutcomeArray(first: bigint, second: bigint): bigint[] {
    return Array.from({ length: 32 }, (_, index) => {
      if (index === 0) return first;
      if (index === 1) return second;
      return 0n;
    });
  }

  function makeSocialResolver(): ResolverSpec {
    return {
      kind: "SocialMultisigInline",
      config: {
        witnesses: [SOLANA_WITNESS],
        threshold: 1,
        allowEarlyResolve: false,
        forbidStakedWitness: true,
      },
    };
  }

  function makePythResolver(feedId: string): ResolverSpec {
    return {
      kind: "PythPrice",
      config: {
        feedId,
        targetPrice: 1000_00000000n,
        expectedExpo: -8,
        maxConf: 1000_00000000n,
        mode: "ExpiryGte",
        maxStaleness: 3600n,
        touchChallengeWindow: 0n,
      },
    };
  }

  function makeCoreBet(overrides: Partial<BetAccountData> = {}): BetAccountData {
    return {
      bump: 255,
      authBump: 254,
      vaultBump: 253,
      status: "Open",
      finalOutcome: "Void",
      makerClaimed: false,
      takerClaimed: false,
      betSeed: 1n,
      createdSlot: 4242n,
      createdAt: SOLANA_SSR_NOW - 1000n,
      maker: SOLANA_MAKER,
      taker: SYS_PROGRAM_ID,
      mint: SOLANA_MINT,
      vault: CORE_VAULT_PDA,
      makerStake: 100_000n,
      takerStake: 50_000n,
      acceptDeadline: SOLANA_SSR_NOW + 1000n,
      lockedAt: SOLANA_SSR_NOW - 500n,
      expiry: SOLANA_SSR_NOW + 2000n,
      resolveDeadline: SOLANA_SSR_NOW + 3000n,
      termsHash: `0x${"11".repeat(32)}`,
      makerMutualOutcome: 255,
      makerMutualDeadline: 0n,
      takerMutualOutcome: 255,
      takerMutualDeadline: 0n,
      resolver: makeSocialResolver(),
      ...overrides,
    };
  }

  function makePool(overrides: Partial<PoolAccountData> = {}): PoolAccountData {
    return {
      bump: 255,
      authBump: 254,
      vaultBump: 253,
      status: "Open",
      numOutcomes: 2,
      activeOutcomesCount: 2,
      finalOutcome: 0,
      poolSeed: 7n,
      createdSlot: 9876n,
      createdAt: SOLANA_SSR_NOW - 1000n,
      creator: SOLANA_CREATOR,
      mint: SOLANA_MINT,
      vault: POOL_VAULT_PDA,
      gateSigner: SYS_PROGRAM_ID,
      bettingCloseTime: SOLANA_SSR_NOW + 1000n,
      expiry: SOLANA_SSR_NOW + 2000n,
      resolveDeadline: SOLANA_SSR_NOW + 3000n,
      maxStakePerUser: 0n,
      totalPool: 100_000n,
      outcomePools: makeOutcomeArray(50_000n, 50_000n),
      termsHash: `0x${"11".repeat(32)}`,
      resolver: makeSocialResolver(),
      ...overrides,
    };
  }

  function makePosition(
    overrides: Partial<PoolPositionAccountData> = {},
  ): PoolPositionAccountData {
    return {
      bump: 255,
      claimed: false,
      pool: POOL_MARKET_PDA,
      bettor: SOLANA_WALLET_B,
      totalStake: 50_000n,
      outcomeStakes: makeOutcomeArray(50_000n, 0n),
      ...overrides,
    };
  }

  function makeCoreMarket(
    overrides: Partial<ParsedSolanaMarketQuery> = {},
  ): ParsedSolanaMarketQuery {
    return {
      family: "solana",
      cluster: "devnet",
      kind: "core",
      program: SOLANA_PROGRAM,
      market: CORE_MARKET_PDA,
      ...overrides,
    };
  }

  function makePoolMarket(
    overrides: Partial<ParsedSolanaMarketQuery> = {},
  ): ParsedSolanaMarketQuery {
    return {
      family: "solana",
      cluster: "devnet",
      kind: "pool",
      program: SOLANA_PROGRAM,
      market: POOL_MARKET_PDA,
      ...overrides,
    };
  }

  function renderCore(market: ParsedSolanaMarketQuery, bet: BetAccountData): string {
    return renderToStaticMarkup(
      React.createElement(SolanaCoreBetDetail, { market, initialBet: bet }),
    );
  }

  function renderPool(
    market: ParsedSolanaMarketQuery,
    pool: PoolAccountData,
    position: PoolPositionAccountData = makePosition(),
  ): string {
    return renderToStaticMarkup(
      React.createElement(SolanaPoolDetail, {
        market,
        initialPool: pool,
        initialPosition: position,
      }),
    );
  }

  function warningCardHtml(html: string, title: string, endMarker: string): string {
    const start = html.indexOf(title);
    const end = start === -1 ? -1 : html.indexOf(endMarker, start);
    expect(start, `warning card title ${title}`).toBeGreaterThanOrEqual(0);
    expect(end, `warning card end ${endMarker}`).toBeGreaterThan(start);
    return html.slice(start, end);
  }

  function renderedLabel(value: string): string {
    return value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  beforeEach(() => {
    resetSolanaMock();
  });

  it("renders provenance rows for initial Core and Pool accounts", () => {
    const coreHtml = renderCore(makeCoreMarket(), makeCoreBet());
    for (const label of [
      dict.solana.program.programIdLabel,
      dict.solana.program.marketPdaLabel,
      dict.solana.program.vaultPdaLabel,
      dict.solana.program.splMintLabel,
      dict.solana.program.createdSlotLabel,
    ]) {
      expect(coreHtml).toContain(label);
    }
    expect(coreHtml).toContain(SOLANA_PROGRAM);
    expect(coreHtml).toContain(CORE_MARKET_PDA);
    expect(coreHtml).toContain(CORE_VAULT_PDA);
    expect(coreHtml).toContain(SOLANA_MINT);
    expect(coreHtml).toContain("4242");

    const poolHtml = renderPool(makePoolMarket(), makePool(), makePosition());
    for (const label of [
      dict.solana.program.programIdLabel,
      dict.solana.program.marketPdaLabel,
      dict.solana.program.vaultPdaLabel,
      dict.solana.program.splMintLabel,
      dict.solana.program.createdSlotLabel,
    ]) {
      expect(poolHtml).toContain(label);
    }
    expect(poolHtml).toContain(SOLANA_PROGRAM);
    expect(poolHtml).toContain(POOL_MARKET_PDA);
    expect(poolHtml).toContain(POOL_VAULT_PDA);
    expect(poolHtml).toContain(SOLANA_MINT);
    expect(poolHtml).toContain("9876");
  });

  it("warns on rogue program Base58 and disables writes for Core and Pool", () => {
    expect(SOLANA_ROGUE_PROGRAM).not.toBe(SOLANA_PROGRAM);
    const coreHtml = renderCore(
      makeCoreMarket({ program: SOLANA_ROGUE_PROGRAM }),
      makeCoreBet(),
    );
    expect(coreHtml).toContain(dict.solana.warnings.unverifiedProgramTitle);
    const coreWarning = warningCardHtml(
      coreHtml,
      dict.solana.warnings.unverifiedProgramTitle,
      dict.solana.warnings.unverifiedProgramCheckbox,
    );
    expect(coreWarning).toContain(SOLANA_ROGUE_PROGRAM);
    expect(coreWarning).toContain(SOLANA_PROGRAM);
    expect(
      isButtonDisabled(findButton(coreHtml, dict.solana.coreDetail.acceptAction)),
    ).toBe(true);

    const poolHtml = renderPool(
      makePoolMarket({ program: SOLANA_ROGUE_PROGRAM }),
      makePool({ status: "Resolved", finalOutcome: 1 }),
      makePosition(),
    );
    expect(poolHtml).toContain(dict.solana.warnings.unverifiedProgramTitle);
    const poolWarning = warningCardHtml(
      poolHtml,
      dict.solana.warnings.unverifiedProgramTitle,
      dict.solana.warnings.unverifiedProgramCheckbox,
    );
    expect(poolWarning).toContain(SOLANA_ROGUE_PROGRAM);
    expect(poolWarning).toContain(SOLANA_PROGRAM);
    expect(
      isButtonDisabled(findButton(poolHtml, dict.solana.poolDetail.claimAction)),
    ).toBe(true);

    // Positive controls: canonical devnet program enables otherwise-ready writes.
    const canonicalCore = renderCore(makeCoreMarket(), makeCoreBet());
    expect(canonicalCore).not.toContain(dict.solana.warnings.unverifiedProgramTitle);
    expect(
      isButtonDisabled(findButton(canonicalCore, dict.solana.coreDetail.acceptAction)),
    ).toBe(false);
    const canonicalPool = renderPool(
      makePoolMarket(),
      makePool({ status: "Resolved", finalOutcome: 1 }),
      makePosition(),
    );
    expect(canonicalPool).not.toContain(dict.solana.warnings.unverifiedProgramTitle);
    expect(
      isButtonDisabled(findButton(canonicalPool, dict.solana.poolDetail.claimAction)),
    ).toBe(false);
  });

  it("warns on mainnet upgrade authority and disables writes for Core and Pool", () => {
    solanaMock.state.activeCluster = "mainnet-beta";
    solanaMock.state.resolvedSolanaDeployment = {
      cluster: "mainnet-beta",
      programId: SOLANA_PROGRAM,
      upgradeAuthority: null,
      source: "registry",
      isCustomOverride: false,
    };
    const upgradeable = makeImmutability({
      upgradeAuthority: SOLANA_UPGRADE_AUTHORITY,
      isImmutable: false,
    });
    solanaMock.state.programImmutability = upgradeable;
    solanaMock.state.programImmutabilityByKey = {
      [`mainnet-beta:${SOLANA_PROGRAM}`]: upgradeable,
    };

    const coreHtml = renderCore(
      makeCoreMarket({ cluster: "mainnet-beta" }),
      makeCoreBet(),
    );
    expect(coreHtml).toContain(dict.solana.warnings.upgradeableProgramTitle);
    const coreWarning = warningCardHtml(
      coreHtml,
      dict.solana.warnings.upgradeableProgramTitle,
      dict.solana.warnings.upgradeableProgramCheckbox,
    );
    expect(coreWarning).toContain(SOLANA_UPGRADE_AUTHORITY);
    expect(
      isButtonDisabled(findButton(coreHtml, dict.solana.coreDetail.acceptAction)),
    ).toBe(true);

    const poolHtml = renderPool(
      makePoolMarket({ cluster: "mainnet-beta" }),
      makePool({ status: "Resolved", finalOutcome: 1 }),
      makePosition(),
    );
    expect(poolHtml).toContain(dict.solana.warnings.upgradeableProgramTitle);
    const poolWarning = warningCardHtml(
      poolHtml,
      dict.solana.warnings.upgradeableProgramTitle,
      dict.solana.warnings.upgradeableProgramCheckbox,
    );
    expect(poolWarning).toContain(SOLANA_UPGRADE_AUTHORITY);
    expect(
      isButtonDisabled(findButton(poolHtml, dict.solana.poolDetail.claimAction)),
    ).toBe(true);
  });

  it("warns on unverified Pyth feeds and never renders adversarial terms outcomes", () => {
    const terms = encodeTermsPayload({
      v: 1,
      title: "Adversarial Pyth market",
      outcomes: ["ETH BELOW 1000", "ETH ABOVE 1000"],
    });
    const resolver = makePythResolver(SOLANA_UNVERIFIED_FEED);
    const feedSymbol = formatPythFeedSymbol(SOLANA_UNVERIFIED_FEED);
    const config = resolver.kind === "PythPrice" ? resolver.config : null;
    expect(config).not.toBeNull();
    const derived = derivePythOutcomeLabels(config!, feedSymbol.label, dict);

    const coreMarket = parseSolanaMarketQuery(
      buildSolanaMarketQuery({
        cluster: "devnet",
        kind: "core",
        program: SOLANA_PROGRAM,
        market: CORE_MARKET_PDA,
        payload: terms.payload,
      }),
    );
    expect(coreMarket).not.toBeNull();
    const coreHtml = renderCore(
      coreMarket!,
      makeCoreBet({ resolver, termsHash: terms.termsHash }),
    );
    expect(coreHtml).toContain(dict.solana.warnings.unverifiedPythTitle);
    expect(coreHtml).toContain(dict.solana.warnings.unverifiedPythBadge);
    expect(coreHtml).toContain(SOLANA_UNVERIFIED_FEED);
    expect(coreHtml).toContain(feedSymbol.label);
    expect(coreHtml).toContain(renderedLabel(derived.outcome1));
    expect(coreHtml).toContain(renderedLabel(derived.outcome2));
    expect(coreHtml).not.toContain("ETH BELOW 1000");
    expect(coreHtml).not.toContain("ETH ABOVE 1000");
    expect(
      isButtonDisabled(findButton(coreHtml, dict.solana.coreDetail.acceptAction)),
    ).toBe(true);

    const poolMarket = parseSolanaMarketQuery(
      buildSolanaMarketQuery({
        cluster: "devnet",
        kind: "pool",
        program: SOLANA_PROGRAM,
        market: POOL_MARKET_PDA,
        payload: terms.payload,
      }),
    );
    expect(poolMarket).not.toBeNull();
    const poolHtml = renderPool(
      poolMarket!,
      makePool({
        status: "Resolved",
        finalOutcome: 1,
        resolver,
        termsHash: terms.termsHash,
      }),
      makePosition(),
    );
    expect(poolHtml).toContain(dict.solana.warnings.unverifiedPythTitle);
    expect(poolHtml).toContain(dict.solana.warnings.unverifiedPythBadge);
    expect(poolHtml).toContain(SOLANA_UNVERIFIED_FEED);
    expect(poolHtml).toContain(feedSymbol.label);
    expect(poolHtml).toContain(renderedLabel(derived.outcome1));
    expect(poolHtml).toContain(renderedLabel(derived.outcome2));
    expect(poolHtml).not.toContain("ETH BELOW 1000");
    expect(poolHtml).not.toContain("ETH ABOVE 1000");
    expect(
      isButtonDisabled(findButton(poolHtml, dict.solana.poolDetail.claimAction)),
    ).toBe(true);
  });

  it("keeps manual userPayload inputs mounted across missing-payload and mismatch states", () => {
    const missingCore = renderCore(
      makeCoreMarket(),
      makeCoreBet({ termsHash: `0x${"11".repeat(32)}` }),
    );
    expect(missingCore).toContain(dict.terms.verificationStates.missingPayload);
    const missingCoreInput = inputAfterLabel(
      missingCore,
      dict.solana.coreDetail.manualPayloadLabel,
    );
    expect(missingCoreInput).not.toBeNull();
    expect(missingCoreInput).toContain('type="text"');

    const mismatchedPayload = encodeTermsPayload({ v: 1, title: "Other terms" }).payload;
    const mismatchCore = renderCore(
      makeCoreMarket({ payload: mismatchedPayload }),
      makeCoreBet({ termsHash: `0x${"22".repeat(32)}` }),
    );
    expect(mismatchCore).toContain(dict.terms.verificationStates.mismatch);
    const mismatchCoreInput = inputAfterLabel(
      mismatchCore,
      dict.solana.coreDetail.manualPayloadLabel,
    );
    expect(mismatchCoreInput).not.toBeNull();
    expect(mismatchCoreInput).toContain('type="text"');

    const missingPool = renderPool(
      makePoolMarket(),
      makePool({ termsHash: `0x${"11".repeat(32)}` }),
      makePosition(),
    );
    expect(missingPool).toContain(dict.terms.verificationStates.missingPayload);
    const missingPoolInput = inputAfterLabel(missingPool, dict.terms.payloadLabel);
    expect(missingPoolInput).not.toBeNull();
    expect(missingPoolInput).toContain('type="text"');

    const mismatchPool = renderPool(
      makePoolMarket({ payload: mismatchedPayload }),
      makePool({ termsHash: `0x${"22".repeat(32)}` }),
      makePosition(),
    );
    expect(mismatchPool).toContain(dict.terms.verificationStates.mismatch);
    const mismatchPoolInput = inputAfterLabel(mismatchPool, dict.terms.payloadLabel);
    expect(mismatchPoolInput).not.toBeNull();
    expect(mismatchPoolInput).toContain('type="text"');
  });

  it("resets recipientTokenAccount inputs from Wallet A's derived ATA to Wallet B's derived ATA", () => {
    expect(ATA_A).not.toBe(ATA_B);

    solanaMock.state.solanaWallet.publicKey = SOLANA_WALLET_A;
    const cancelHtml = renderCore(
      makeCoreMarket(),
      makeCoreBet({ maker: SOLANA_WALLET_A, status: "Open" }),
    );
    const cancelInput = inputAfterLabel(cancelHtml, dict.solana.coreDetail.recipientLabel);
    expect(cancelInput).not.toBeNull();
    expect(inputValue(cancelInput!)).toBe(ATA_A);

    const resolvedBet = makeCoreBet({
      maker: SOLANA_WALLET_A,
      status: "Resolved",
      finalOutcome: "MakerWins",
    });
    const claimHtmlA = renderCore(makeCoreMarket(), resolvedBet);
    const claimInputA = inputAfterLabel(claimHtmlA, dict.solana.coreDetail.recipientLabel);
    expect(claimInputA).not.toBeNull();
    expect(inputValue(claimInputA!)).toBe(ATA_A);

    solanaMock.state.solanaWallet.publicKey = SOLANA_WALLET_B;
    const claimHtmlB = renderCore(makeCoreMarket(), resolvedBet);
    const claimInputB = inputAfterLabel(claimHtmlB, dict.solana.coreDetail.recipientLabel);
    expect(claimInputB).not.toBeNull();
    expect(inputValue(claimInputB!)).toBe(ATA_B);
    expect(inputValue(claimInputB!)).not.toBe(ATA_A);

    const resolvedPool = makePool({ status: "Resolved", finalOutcome: 1 });
    solanaMock.state.solanaWallet.publicKey = SOLANA_WALLET_A;
    const poolHtmlA = renderPool(
      makePoolMarket(),
      resolvedPool,
      makePosition({ bettor: SOLANA_WALLET_A }),
    );
    const poolInputA = inputAfterLabel(
      poolHtmlA,
      dict.solana.wallet.recipientTokenAccount,
    );
    expect(poolInputA).not.toBeNull();
    expect(inputValue(poolInputA!)).toBe(ATA_A);

    solanaMock.state.solanaWallet.publicKey = SOLANA_WALLET_B;
    const poolHtmlB = renderPool(
      makePoolMarket(),
      resolvedPool,
      makePosition({ bettor: SOLANA_WALLET_A }),
    );
    const poolInputB = inputAfterLabel(
      poolHtmlB,
      dict.solana.wallet.recipientTokenAccount,
    );
    expect(poolInputB).not.toBeNull();
    expect(inputValue(poolInputB!)).toBe(ATA_B);
    expect(inputValue(poolInputB!)).not.toBe(ATA_A);
  });

  it("reconciles a stale Wallet A recipient state to Wallet B's derived ATA during render", () => {
    const resolvedPool = makePool({ status: "Resolved", finalOutcome: 1 });
    const position = makePosition({ bettor: SOLANA_WALLET_A });
    const staleRecipient = reduceSolanaRecipientAtaState(
      createSolanaRecipientAtaState(SOLANA_WALLET_A, SOLANA_MINT),
      { type: "user-input", value: SOLANA_BETTOR },
    );
    solanaMock.state.solanaWallet.publicKey = SOLANA_WALLET_B;
    reactStateOverrides.queue = [
      resolvedPool,
      position,
      false,
      null,
      0,
      false,
      false,
      false,
      null,
      "",
      1,
      "",
      null,
      null,
      null,
      staleRecipient,
    ];
    let html: string;
    try {
      html = renderPool(makePoolMarket(), resolvedPool, position);
    } finally {
      reactStateOverrides.queue = null;
    }
    const input = inputAfterLabel(html, dict.solana.wallet.recipientTokenAccount);
    expect(input).not.toBeNull();
    expect(inputValue(input!)).toBe(ATA_B);
    expect(inputValue(input!)).not.toBe(ATA_A);
    expect(inputValue(input!)).not.toBe(SOLANA_BETTOR);
  });

  it("R1-1: derives ?cluster= and blocks writes with a mismatch alert when active and market clusters differ", () => {
    expect(
      deriveSolanaClusterFromQuery(
        `?family=solana&cluster=devnet&kind=core&program=${SOLANA_PROGRAM}&market=${CORE_MARKET_PDA}`,
      ),
    ).toBe("devnet");
    expect(
      deriveSolanaClusterFromQuery(
        `?family=evm&cluster=devnet&kind=core&program=${SOLANA_PROGRAM}&market=${CORE_MARKET_PDA}`,
      ),
    ).toBeNull();

    solanaMock.state.activeCluster = "mainnet-beta";
    solanaMock.state.resolvedSolanaDeployment = {
      cluster: "mainnet-beta",
      programId: SOLANA_PROGRAM,
      upgradeAuthority: null,
      source: "registry",
      isCustomOverride: false,
    };

    const coreHtml = renderCore(makeCoreMarket({ cluster: "devnet" }), makeCoreBet());
    expect(coreHtml).toContain(dict.solana.clusters.devnet);
    expect(coreHtml).toContain(dict.solana.clusters["mainnet-beta"]);
    expect(isButtonDisabled(findButton(coreHtml, dict.wallet.switchNetwork))).toBe(false);
    expect(
      isButtonDisabled(findButton(coreHtml, dict.solana.coreDetail.acceptAction)),
    ).toBe(true);
    expect(coreHtml).not.toContain(dict.solana.warnings.unverifiedProgramTitle);

    const makerOpenCore = renderCore(
      makeCoreMarket({ cluster: "devnet" }),
      makeCoreBet({ maker: SOLANA_WALLET_B, status: "Open" }),
    );
    expect(
      isButtonDisabled(findButton(makerOpenCore, dict.solana.coreDetail.cancelAction)),
    ).toBe(true);

    const resolvedCore = renderCore(
      makeCoreMarket({ cluster: "devnet" }),
      makeCoreBet({
        maker: SOLANA_WALLET_B,
        status: "Resolved",
        finalOutcome: "MakerWins",
      }),
    );
    expect(
      isButtonDisabled(findButton(resolvedCore, dict.solana.coreDetail.claimAction)),
    ).toBe(true);

    const poolHtml = renderPool(
      makePoolMarket({ cluster: "devnet" }),
      makePool(),
      makePosition(),
    );
    expect(poolHtml).toContain(dict.solana.clusters.devnet);
    expect(poolHtml).toContain(dict.solana.clusters["mainnet-beta"]);
    expect(isButtonDisabled(findButton(poolHtml, dict.wallet.switchNetwork))).toBe(false);
    expect(
      isButtonDisabled(findButton(poolHtml, dict.solana.poolDetail.placeBetAction)),
    ).toBe(true);

    const resolvedPool = renderPool(
      makePoolMarket({ cluster: "devnet" }),
      makePool({ status: "Resolved", finalOutcome: 1 }),
      makePosition(),
    );
    expect(
      isButtonDisabled(findButton(resolvedPool, dict.solana.poolDetail.claimAction)),
    ).toBe(true);
    expect(
      isButtonDisabled(findButton(resolvedPool, dict.solana.poolDetail.closePositionAction)),
    ).toBe(true);
    expect(
      solanaMock.state.mintStateInputs.some((call) => call.targetCluster === "devnet"),
    ).toBe(true);
  });

  it("R1-2: rejects mainnet writes when ProgramData lacks an upgrade authority proof", () => {
    const missingProof = makeImmutability({
      upgradeAuthority: null,
      isImmutable: false,
    });
    expect(
      canWriteAgainstSolanaMarket({
        cluster: "mainnet-beta",
        activeCluster: "mainnet-beta",
        programVerification: "canonical",
        unverifiedProgramAck: false,
        programImmutability: missingProof,
        upgradeableProgramAck: true,
        isPythResolver: false,
        pythFeedVerified: true,
        unverifiedPythAck: false,
      }),
    ).toBe(false);
  });

  it("R1-3: fails closed and disables Place bet when mint decimals are unavailable", () => {
    const queueBetAmount = (amount: string): unknown[] => [
      ...Array.from({ length: 11 }, () => undefined),
      amount,
    ];

    solanaMock.state.mintStateOverride = {
      parsedMint: SOLANA_MINT,
      mint: SOLANA_MINT,
      decimals: null,
      totalAmount: null,
      primaryTokenAccount: null,
      accounts: [],
      isLoading: false,
      error: "RPC error",
      refresh: () => {},
    };
    reactStateOverrides.queue = queueBetAmount("1");
    let erroredHtml: string;
    try {
      erroredHtml = renderPool(makePoolMarket(), makePool(), makePosition());
    } finally {
      reactStateOverrides.queue = null;
    }
    expect(
      isButtonDisabled(findButton(erroredHtml, dict.solana.poolDetail.placeBetAction)),
    ).toBe(true);

    solanaMock.state.mintStateOverride = {
      parsedMint: SOLANA_MINT,
      mint: null,
      decimals: null,
      totalAmount: null,
      primaryTokenAccount: null,
      accounts: [],
      isLoading: false,
      error: null,
      refresh: () => {},
    };
    reactStateOverrides.queue = queueBetAmount("1");
    let unloadedHtml: string;
    try {
      unloadedHtml = renderPool(makePoolMarket(), makePool(), makePosition());
    } finally {
      reactStateOverrides.queue = null;
    }
    expect(
      isButtonDisabled(findButton(unloadedHtml, dict.solana.poolDetail.placeBetAction)),
    ).toBe(true);

    solanaMock.state.mintStateOverride = {
      parsedMint: SOLANA_MINT,
      mint: SOLANA_MINT,
      decimals: 6,
      totalAmount: 1_000_000n,
      primaryTokenAccount: ATA_B,
      accounts: [
        {
          tokenAccount: ATA_B,
          owner: SOLANA_WALLET_B,
          mint: SOLANA_MINT,
          amount: 1_000_000n,
        },
      ],
      isLoading: false,
      error: null,
      refresh: () => {},
    };
    reactStateOverrides.queue = queueBetAmount("1");
    let readyHtml: string;
    try {
      readyHtml = renderPool(makePoolMarket(), makePool(), makePosition());
    } finally {
      reactStateOverrides.queue = null;
    }
    expect(
      isButtonDisabled(findButton(readyHtml, dict.solana.poolDetail.placeBetAction)),
    ).toBe(false);
  });

  it("R1-4: selects a single funded SPL token account and rejects split balances", () => {
    const accounts = [
      {
        tokenAccount: ATA_A,
        owner: SOLANA_WALLET_B,
        mint: SOLANA_MINT,
        amount: 0n,
      },
      {
        tokenAccount: ATA_B,
        owner: SOLANA_WALLET_B,
        mint: SOLANA_MINT,
        amount: 10n,
      },
    ];
    expect(selectSplFundingTokenAccount(accounts, ATA_A, 10n)).toBe(ATA_B);
    expect(selectSplFundingTokenAccount(accounts, ATA_B, 10n)).toBe(ATA_B);

    const splitAccounts = [
      {
        tokenAccount: ATA_A,
        owner: SOLANA_WALLET_B,
        mint: SOLANA_MINT,
        amount: 4n,
      },
      {
        tokenAccount: ATA_B,
        owner: SOLANA_WALLET_B,
        mint: SOLANA_MINT,
        amount: 6n,
      },
    ];
    expect(selectSplFundingTokenAccount(splitAccounts, ATA_A, 7n)).toBeNull();
  });

  it("R1-5: exposes CloseVoteTally after multisig settlement but not while the market is active", () => {
    const resolvedCore = renderCore(
      makeCoreMarket(),
      makeCoreBet({ status: "Resolved", finalOutcome: "MakerWins" }),
    );
    expect(resolvedCore).toContain(dict.solana.witness.closeTallyAction);

    const lockedCore = renderCore(makeCoreMarket(), makeCoreBet({ status: "Locked" }));
    expect(lockedCore).not.toContain(dict.solana.witness.closeTallyAction);

    const openCore = renderCore(makeCoreMarket(), makeCoreBet({ status: "Open" }));
    expect(openCore).not.toContain(dict.solana.witness.closeTallyAction);

    const resolvedPool = renderPool(
      makePoolMarket(),
      makePool({ status: "Resolved", finalOutcome: 1 }),
      makePosition(),
    );
    expect(resolvedPool).toContain(dict.solana.witness.closeTallyAction);

    solanaMock.state.solanaClockNow = SOLANA_SSR_NOW + 1500n;
    const openPool = renderPool(
      makePoolMarket(),
      makePool({ status: "Open" }),
      makePosition(),
    );
    expect(openPool).not.toContain(dict.solana.witness.closeTallyAction);
  });

  it("R1-6: enables No-Touch Pyth resolution and rejects invalid inspected PriceUpdateV2 accounts", () => {
    const touchConfig: PythConfig = {
      feedId: SOLANA_VERIFIED_FEED,
      targetPrice: 1000_00000000n,
      expectedExpo: -8,
      maxConf: 1000_00000000n,
      mode: "TouchGte",
      maxStaleness: 3600n,
      touchChallengeWindow: 3600n,
    };
    const observationStart = SOLANA_SSR_NOW - 10_000n;
    const expiry = SOLANA_SSR_NOW - 4_000n;
    const resolveDeadline = SOLANA_SSR_NOW + 1_000n;
    const baseProps = {
      programId: SOLANA_PROGRAM,
      marketKind: "Pool" as const,
      marketPda: POOL_MARKET_PDA,
      observationStart,
      expiry,
      resolveDeadline,
      config: touchConfig,
      outcomeLabels: { outcome1: "Outcome 1", outcome2: "Outcome 2" },
      writeAllowed: true,
      onResolved: async () => {},
      cluster: "devnet" as const,
    };

    reactStateOverrides.queue = [undefined, undefined, undefined, undefined, false];
    let noTouchHtml: string;
    try {
      noTouchHtml = renderToStaticMarkup(
        React.createElement(SolanaPythStudio, baseProps),
      );
    } finally {
      reactStateOverrides.queue = null;
    }
    const noTouchButton = findButton(noTouchHtml, dict.solana.pyth.resolveAction);
    expect(isButtonDisabled(noTouchButton)).toBe(false);

    const expiryConfig: PythConfig = {
      feedId: SOLANA_VERIFIED_FEED,
      targetPrice: 1000_00000000n,
      expectedExpo: -8,
      maxConf: 1000_00000000n,
      mode: "ExpiryGte",
      maxStaleness: 3600n,
      touchChallengeWindow: 0n,
    };
    const expiryTime = SOLANA_SSR_NOW - 100n;
    const buildPriceUpdate = (
      overrides: {
        feedId?: string;
        price?: bigint;
        conf?: bigint;
        expo?: number;
        publishTime?: bigint;
        prevPublishTime?: bigint;
      } = {},
    ) => {
      const data = new Uint8Array(133);
      data.set(PRICE_UPDATE_V2_DISCRIMINATOR, 0);
      data.set(pubkeyToBytes(SOLANA_MAKER), 8);
      data[40] = 1;
      data.set(hexToBytes(overrides.feedId ?? SOLANA_VERIFIED_FEED), 41);
      data.set(encodeI64LE(overrides.price ?? 1000_00000000n), 73);
      data.set(encodeU64LE(overrides.conf ?? 1_00000000n), 81);
      data.set(encodeI32LE(overrides.expo ?? -8), 89);
      data.set(encodeI64LE(overrides.publishTime ?? expiryTime), 93);
      data.set(encodeI64LE(overrides.prevPublishTime ?? expiryTime - 1n), 101);
      data.set(encodeI64LE(1000_00000000n), 109);
      data.set(encodeU64LE(1_00000000n), 117);
      data.set(encodeU64LE(999n), 125);
      return decodePriceUpdateV2(data);
    };

    const renderExpiry = (inspected: ReturnType<typeof buildPriceUpdate>): string => {
      reactStateOverrides.queue = [
        POOL_MARKET_PDA,
        undefined,
        undefined,
        inspected,
        true,
      ];
      try {
        return renderToStaticMarkup(
          React.createElement(SolanaPythStudio, {
            ...baseProps,
            config: expiryConfig,
            observationStart: expiryTime - 3600n,
            expiry: expiryTime,
          }),
        );
      } finally {
        reactStateOverrides.queue = null;
      }
    };

    const validHtml = renderExpiry(buildPriceUpdate({}));
    expect(validHtml).toContain(renderedLabel(dict.solana.pyth.crossingAnchorValid));
    expect(isButtonDisabled(findButton(validHtml, dict.solana.pyth.resolveAction))).toBe(false);

    for (const invalidInspected of [
      buildPriceUpdate({ feedId: SOLANA_UNVERIFIED_FEED }),
      buildPriceUpdate({ expo: -7 }),
      buildPriceUpdate({ conf: 1000_00000001n }),
    ]) {
      const invalidHtml = renderExpiry(invalidInspected);
      expect(invalidHtml).not.toContain(renderedLabel(dict.solana.pyth.crossingAnchorValid));
      expect(invalidHtml).not.toContain("Valid unique crossing anchor");
      expect(invalidHtml).toContain(dict.errors.solana.InvalidPythAccount);
      expect(
        isButtonDisabled(findButton(invalidHtml, dict.solana.pyth.resolveAction)),
      ).toBe(true);
    }

    reactStateOverrides.queue = [
      POOL_MARKET_PDA,
      undefined,
      undefined,
      buildPriceUpdate({}),
      true,
    ];
    let overflowHtml: string;
    try {
      overflowHtml = renderToStaticMarkup(
        React.createElement(SolanaPythStudio, {
          ...baseProps,
          config: {
            ...expiryConfig,
            maxStaleness: (1n << 63n) - 1n,
          },
          observationStart: expiryTime - 3600n,
          expiry: expiryTime,
        }),
      );
    } finally {
      reactStateOverrides.queue = null;
    }
    expect(overflowHtml).not.toContain(renderedLabel(dict.solana.pyth.crossingAnchorValid));
    expect(overflowHtml).not.toContain("Valid unique crossing anchor");
    expect(overflowHtml).toContain(renderedLabel(dict.errors.solana.InvalidPythConfig));
    expect(
      isButtonDisabled(findButton(overflowHtml, dict.solana.pyth.resolveAction)),
    ).toBe(true);
  });

  it("R1-7: renders AmountOverflow and disables Create market when makerStake + takerStake exceeds u64", () => {
    const maxUint64 = (1n << 64n) - 1n;
    solanaMock.state.mintStateOverride = {
      parsedMint: SOLANA_MINT,
      mint: SOLANA_MINT,
      decimals: 6,
      totalAmount: maxUint64,
      primaryTokenAccount: ATA_B,
      accounts: [
        {
          tokenAccount: ATA_B,
          owner: SOLANA_WALLET_B,
          mint: SOLANA_MINT,
          amount: maxUint64,
        },
      ],
      isLoading: false,
      error: null,
      refresh: () => {},
    };

    const renderDesk = (makerStake: string, takerStake: string): string => {
      reactStateOverrides.queue = [
        SOLANA_MINT,
        "1",
        "",
        makerStake,
        takerStake,
      ];
      try {
        return renderToStaticMarkup(React.createElement(SolanaCoreDesk));
      } finally {
        reactStateOverrides.queue = null;
      }
    };

    const exactHtml = renderDesk("18446744073709.551614", "0.000001");
    expect(exactHtml).not.toContain(dict.errors.solana.AmountOverflow);

    const overflowHtml = renderDesk("18446744073709.551615", "0.000001");
    expect(overflowHtml).toContain(dict.errors.solana.AmountOverflow);
    expect(
      isButtonDisabled(findButton(overflowHtml, dict.solana.desks.common.createAction)),
    ).toBe(true);
  });

  it("R2-1: encodes positive Pyth expectedExpo by exact integer division and rejects non-divisible targets", () => {
    const baseState = {
      ...createInitialSolanaResolverFormState(),
      kind: "pyth",
      feedId: SOLANA_VERIFIED_FEED,
      maxConf: "100000000",
      mode: "ExpiryGte",
      maxStaleness: "3600",
      touchChallengeWindow: "0",
      pythPriceAccount: SOLANA_WITNESS,
    };
    const context = {
      numOutcomes: 2,
      expiry: 1_000_000_000n,
      resolveDeadline: 1_000_086_400n,
      dict,
    };

    const positive = resolveSolanaResolverForm(
      { ...baseState, expectedExpo: "2", targetPrice: "3000" },
      context,
    );
    expect(positive.ok).toBe(true);
    const positiveResolver = positive.resolver;
    if (positiveResolver === null || positiveResolver.kind !== "PythPrice") {
      throw new Error("expected PythPrice resolver");
    }
    expect(positiveResolver.config.targetPrice).toBe(30n);
    expect(formatPythPrice(30n, 2)).toBe("3000");
    expect(
      formatPythPrice(
        positiveResolver.config.targetPrice,
        positiveResolver.config.expectedExpo,
      ),
    ).toBe("3000");

    const nonDivisible = resolveSolanaResolverForm(
      { ...baseState, expectedExpo: "2", targetPrice: "3050" },
      context,
    );
    expect(nonDivisible.ok).toBe(false);
    expect(nonDivisible.resolver).toBeNull();

    const negativeExpo = resolveSolanaResolverForm(
      { ...baseState, expectedExpo: "-8", targetPrice: "3000" },
      context,
    );
    expect(negativeExpo.ok).toBe(true);
    if (negativeExpo.resolver?.kind === "PythPrice") {
      expect(negativeExpo.resolver.config.targetPrice).toBe(3000_00000000n);
    }
  });

  it("R2-2: rejects Expiry* Pyth configs whose expiry + maxStaleness exceeds MAX_INT64", () => {
    const maxInt64 = (1n << 63n) - 1n;
    const baseState = {
      ...createInitialSolanaResolverFormState(),
      kind: "pyth",
      feedId: SOLANA_VERIFIED_FEED,
      targetPrice: "1000",
      expectedExpo: "-8",
      maxConf: "100000000",
      mode: "ExpiryGte",
      maxStaleness: "3600",
      touchChallengeWindow: "0",
      pythPriceAccount: SOLANA_WITNESS,
    };
    const overflowContext = {
      numOutcomes: 2,
      expiry: maxInt64 - 10n,
      resolveDeadline: maxInt64,
      dict,
    };

    for (const mode of ["ExpiryGte", "ExpiryLte"] as const) {
      const rejected = resolveSolanaResolverForm(
        { ...baseState, mode },
        overflowContext,
      );
      expect(rejected.ok).toBe(false);
      expect(rejected.resolver).toBeNull();
      expect(rejected.errorMessage).toBe(dict.errors.solana.InvalidPythConfig);
    }

    const boundary = resolveSolanaResolverForm(baseState, {
      ...overflowContext,
      expiry: maxInt64 - 3600n,
    });
    expect(boundary.ok).toBe(true);

    const touch = resolveSolanaResolverForm(
      {
        ...baseState,
        mode: "TouchGte",
        maxStaleness: maxInt64.toString(),
        touchChallengeWindow: "3600",
      },
      {
        numOutcomes: 2,
        expiry: 1_000_000_000n,
        resolveDeadline: maxInt64,
        dict,
      },
    );
    expect(touch.ok).toBe(true);
  });

  it("R2-3: disables WitnessSet builder transactions when program writes are gated", () => {
    const manyWitnesses = Array.from(
      { length: MAX_WITNESS_SET_SIZE },
      (_, index) => makeSolanaKeypair(index + 1).pubkey,
    );
    const setState = {
      ...createInitialSolanaResolverFormState(),
      kind: "set",
      witnesses: manyWitnesses,
      threshold: 1,
      witnessSetPda: SOLANA_MAKER,
      witnessCount: String(manyWitnesses.length),
      setSeed: "7",
    };
    const builderLabels = [
      dict.solana.witness.initAction,
      dict.solana.witness.appendAction,
      dict.solana.witness.freezeAction,
    ];
    const renderForm = (writeAllowed?: boolean): string =>
      renderToStaticMarkup(
        React.createElement(SolanaResolverForm, {
          value: setState,
          onChange: () => {},
          numOutcomes: 2,
          expiry: null,
          resolveDeadline: null,
          ...(writeAllowed === undefined ? {} : { writeAllowed }),
        }),
      );

    const blockedForm = renderForm(false);
    for (const label of builderLabels) {
      expect(isButtonDisabled(findButton(blockedForm, label))).toBe(true);
    }
    expect(
      isButtonDisabled(findButton(blockedForm, dict.solana.witness.useSetAction)),
    ).toBe(false);

    const allowedForm = renderForm(true);
    for (const label of builderLabels) {
      expect(isButtonDisabled(findButton(allowedForm, label))).toBe(false);
    }
    expect(
      isButtonDisabled(
        findButton(renderForm(undefined), dict.solana.witness.initAction),
      ),
    ).toBe(false);

    const upgradeable = makeImmutability({
      upgradeAuthority: SOLANA_UPGRADE_AUTHORITY,
      isImmutable: false,
    });
    solanaMock.state.activeCluster = "mainnet-beta";
    solanaMock.state.resolvedSolanaDeployment = {
      cluster: "mainnet-beta",
      programId: SOLANA_PROGRAM,
      upgradeAuthority: null,
      source: "registry",
      isCustomOverride: false,
    };
    solanaMock.state.programImmutability = upgradeable;
    solanaMock.state.programImmutabilityByKey = {
      [`mainnet-beta:${SOLANA_PROGRAM}`]: upgradeable,
    };

    reactStateOverrides.queue = [
      ...Array.from({ length: 12 }, () => undefined),
      setState,
    ];
    let coreDeskHtml: string;
    try {
      coreDeskHtml = renderToStaticMarkup(React.createElement(SolanaCoreDesk));
    } finally {
      reactStateOverrides.queue = null;
    }
    expect(
      isButtonDisabled(findButton(coreDeskHtml, dict.solana.witness.initAction)),
    ).toBe(true);

    reactStateOverrides.queue = [
      ...Array.from({ length: 11 }, () => undefined),
      setState,
    ];
    let poolDeskHtml: string;
    try {
      poolDeskHtml = renderToStaticMarkup(React.createElement(SolanaPoolDesk));
    } finally {
      reactStateOverrides.queue = null;
    }
    expect(
      isButtonDisabled(findButton(poolDeskHtml, dict.solana.witness.initAction)),
    ).toBe(true);
  });

  it("R2-4: disables off-chain WitnessVote ticket signing alongside Direct and Batch writes when writes are blocked", () => {
    solanaMock.state.solanaWallet.publicKey = SOLANA_WITNESS;
    const witnessResolver = {
      kind: "SocialMultisigInline" as const,
      config: {
        witnesses: [SOLANA_WITNESS],
        threshold: 1,
        allowEarlyResolve: true,
        forbidStakedWitness: true,
      },
    };
    const expiry = SOLANA_SSR_NOW + 1000n;
    const resolveDeadline = SOLANA_SSR_NOW + 2000n;
    const renderStudio = (writeAllowed: boolean): string =>
      renderToStaticMarkup(
        React.createElement(SolanaWitnessStudio, {
          programId: SOLANA_PROGRAM,
          marketKind: "Core" as const,
          marketPda: CORE_MARKET_PDA,
          createdSlot: 4242n,
          numOutcomes: 2,
          expiry,
          resolveDeadline,
          resolver: witnessResolver,
          outcomeLabels: ["Outcome 1", "Outcome 2"],
          writeAllowed,
          cluster: "devnet" as const,
        }),
      );

    const blockedHtml = renderStudio(false);
    for (const label of [
      dict.solana.witness.directAction,
      dict.solana.witness.signTicketAction,
      dict.solana.witness.recordAction,
    ]) {
      expect(isButtonDisabled(findButton(blockedHtml, label))).toBe(true);
    }

    const allowedHtml = renderStudio(true);
    expect(
      isButtonDisabled(
        findButton(allowedHtml, dict.solana.witness.signTicketAction),
      ),
    ).toBe(false);
    expect(
      isButtonDisabled(findButton(allowedHtml, dict.solana.witness.directAction)),
    ).toBe(false);
  });

  it("R3-1: disables Pool Create when mintInput changes before useSplMintState clears the previous mint", () => {
    const MINT_A = SOLANA_MINT;
    const MINT_B = SOLANA_CREATOR;
    const validResolver = {
      ...createInitialSolanaResolverFormState(),
      kind: "inline",
      witnesses: [SOLANA_WITNESS],
      threshold: 1,
    };
    const renderPoolDesk = (
      mintInput: string,
      mintState: MockSplMintState,
    ): string => {
      solanaMock.state.mintStateOverride = mintState;
      reactStateOverrides.queue = [
        mintInput,
        "0",
        "2",
        ["Outcome 1", "Outcome 2"],
        "10",
        "",
        "2030-01-01T00:00",
        "2030-01-02T00:00",
        "2030-01-03T00:00",
        "Pool market",
        "",
        validResolver,
      ];
      try {
        return renderToStaticMarkup(React.createElement(SolanaPoolDesk));
      } finally {
        reactStateOverrides.queue = null;
      }
    };
    const readyMintState: MockSplMintState = {
      parsedMint: MINT_A,
      mint: MINT_A,
      decimals: 6,
      totalAmount: null,
      primaryTokenAccount: null,
      accounts: [],
      isLoading: false,
      error: null,
      refresh: () => {},
    };

    const matchingHtml = renderPoolDesk(MINT_A, readyMintState);
    expect(
      isButtonDisabled(
        findButton(matchingHtml, dict.solana.desks.common.createAction),
      ),
    ).toBe(false);

    const staleHtml = renderPoolDesk(MINT_B, readyMintState);
    expect(
      isButtonDisabled(
        findButton(staleHtml, dict.solana.desks.common.createAction),
      ),
    ).toBe(true);

    const errorHtml = renderPoolDesk(MINT_A, {
      ...readyMintState,
      error: "Mint RPC failed",
    });
    expect(
      isButtonDisabled(
        findButton(errorHtml, dict.solana.desks.common.createAction),
      ),
    ).toBe(true);
  });

  it("R3-2: disables Core Create when current resolverState is invalid even if a previous valid resolution existed", () => {
    solanaMock.state.mintStateOverride = {
      parsedMint: SOLANA_MINT,
      mint: SOLANA_MINT,
      decimals: 6,
      totalAmount: null,
      primaryTokenAccount: null,
      accounts: [],
      isLoading: false,
      error: null,
      refresh: () => {},
    };
    const validResolverState = {
      ...createInitialSolanaResolverFormState(),
      kind: "inline",
      witnesses: [SOLANA_WITNESS],
      threshold: 1,
    };
    const invalidResolverState = {
      ...validResolverState,
      witnesses: [""],
    };
    const previousValidResolution = resolveSolanaResolverForm(validResolverState, {
      numOutcomes: 2,
      expiry: null,
      resolveDeadline: null,
    });
    expect(previousValidResolution.ok).toBe(true);

    const renderCoreDesk = (
      resolverState: ReturnType<typeof createInitialSolanaResolverFormState>,
      previousResolution: ReturnType<typeof resolveSolanaResolverForm> | null,
    ): string => {
      reactStateOverrides.queue = [
        SOLANA_MINT,
        "1",
        "",
        "1",
        "1",
        "2030-01-01T00:00",
        "2030-01-02T00:00",
        "2030-01-03T00:00",
        "Core market",
        "",
        "Outcome 1",
        "Outcome 2",
        resolverState,
        previousResolution,
      ];
      try {
        return renderToStaticMarkup(React.createElement(SolanaCoreDesk));
      } finally {
        reactStateOverrides.queue = null;
      }
    };

    const validHtml = renderCoreDesk(validResolverState, null);
    expect(
      isButtonDisabled(
        findButton(validHtml, dict.solana.desks.common.createAction),
      ),
    ).toBe(false);

    const invalidHtml = renderCoreDesk(
      invalidResolverState,
      previousValidResolution,
    );
    expect(
      isButtonDisabled(
        findButton(invalidHtml, dict.solana.desks.common.createAction),
      ),
    ).toBe(true);
  });

  it("R3-3: disables Pyth Submit when the inspected account does not match the current priceUpdateAccount", () => {
    const ACCOUNT_A = SOLANA_POOL_PDA;
    const ACCOUNT_B = SOLANA_MAKER;
    const expiryTime = SOLANA_SSR_NOW - 100n;
    const expiryConfig: PythConfig = {
      feedId: SOLANA_VERIFIED_FEED,
      targetPrice: 1000_00000000n,
      expectedExpo: -8,
      maxConf: 1000_00000000n,
      mode: "ExpiryGte",
      maxStaleness: 3600n,
      touchChallengeWindow: 0n,
    };
    const inspected = {
      writeAuthority: SOLANA_MAKER,
      verificationLevel: "Full" as const,
      feedId: SOLANA_VERIFIED_FEED,
      price: 1000_00000000n,
      conf: 1_00000000n,
      expo: -8,
      publishTime: expiryTime,
      prevPublishTime: expiryTime - 1n,
      emaPrice: 1000_00000000n,
      emaConf: 1_00000000n,
      postedSlot: 999n,
      __inspectedAccount: ACCOUNT_A,
    };
    const renderStudio = (priceUpdateAccount: string): string => {
      reactStateOverrides.queue = [
        priceUpdateAccount,
        undefined,
        undefined,
        inspected,
        true,
      ];
      try {
        return renderToStaticMarkup(
          React.createElement(SolanaPythStudio, {
            programId: SOLANA_PROGRAM,
            marketKind: "Pool" as const,
            marketPda: POOL_MARKET_PDA,
            observationStart: expiryTime - 3600n,
            expiry: expiryTime,
            resolveDeadline: SOLANA_SSR_NOW + 1000n,
            config: expiryConfig,
            outcomeLabels: { outcome1: "Outcome 1", outcome2: "Outcome 2" },
            writeAllowed: true,
            onResolved: async () => {},
            cluster: "devnet" as const,
          }),
        );
      } finally {
        reactStateOverrides.queue = null;
      }
    };

    const matchingHtml = renderStudio(ACCOUNT_A);
    expect(
      isButtonDisabled(findButton(matchingHtml, dict.solana.pyth.resolveAction)),
    ).toBe(false);

    const staleHtml = renderStudio(ACCOUNT_B);
    expect(
      isButtonDisabled(findButton(staleHtml, dict.solana.pyth.resolveAction)),
    ).toBe(true);
  });
});

describe("v1.1 routing, post-resolution optimistic bond persistence, slippage, and portfolio SSR", () => {
  const dict = getDictionary("en");
  const OPTIMISTIC = addr("99");
  const TOKEN = addr("aa");
  const ARBITER = addr("bb");
  const CORE_MARKET_PDA = deriveBetPda(SOLANA_PROGRAM, SOLANA_MAKER, 1n);
  const CORE_VAULT_PDA = deriveBetVaultPda(SOLANA_PROGRAM, CORE_MARKET_PDA);
  const POOL_MARKET_PDA = derivePoolPda(SOLANA_PROGRAM, SOLANA_CREATOR, 7n);
  const POOL_VAULT_PDA = derivePoolVaultPda(SOLANA_PROGRAM, POOL_MARKET_PDA);

  beforeEach(() => {
    resetSolanaMock();
    mockState.chainNow = 1_500n;
    mockState.account = { address: BETTOR, isConnected: true, chainId: 8453 };
    mockState.deploymentOverride.activeChainId = 8453;
    mockState.deploymentOverride.walletChainId = 8453;
    mockState.deploymentOverride.resolvedDeployment = {
      chainId: 8453,
      contracts: {
        core: CORE,
        pool: POOL,
        socialMultisigResolver: SOCIAL,
        chainlinkPriceResolver: CHAINLINK,
        optimisticBondResolver: OPTIMISTIC,
      },
      source: "registry",
      isCustomOverride: false,
    };
    mockState.tokenInfo = {
      token: TOKEN,
      symbol: "USDC",
      decimals: 6,
      balance: 500_000_000n,
      allowance: 500_000_000n,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
    mockState.coreClaimed = { claimed: false, refresh: () => {} };
  });

  it("routes ?view=portfolio, ?family=solana&view=portfolio, and CIDv1 deep links while failing closed on malformed CIDs", () => {
    expect(resolveMarketRoute("?view=portfolio")).toEqual({ view: "portfolio" });
    expect(resolveMarketRoute("?family=solana&view=portfolio")).toEqual({
      view: "solana-portfolio",
    });

    const terms = encodeTermsPayload({
      v: 1,
      title: "CID Deep-Link Check",
      outcomes: ["YES", "NO"],
    });
    const cid = computeIpfsRawCidV1(encodeCanonicalTermsBytes(terms.envelope));

    const evmQuery = buildMarketQuery({
      chainId: 8453,
      kind: "core",
      contract: CORE,
      id: 9n,
      cid,
    });
    const evmRoute = resolveMarketRoute(evmQuery);
    expect(evmRoute.view).toBe("core-detail");
    if (evmRoute.view === "core-detail") {
      expect(evmRoute.market.cid).toBe(cid);
    }

    const solQuery = buildSolanaMarketQuery({
      cluster: "devnet",
      kind: "pool",
      program: SOLANA_PROGRAM,
      market: POOL_MARKET_PDA,
      cid,
    });
    const solRoute = resolveMarketRoute(`?family=solana&${solQuery}`);
    expect(solRoute.view).toBe("solana-pool-detail");
    if (solRoute.view === "solana-pool-detail") {
      expect(solRoute.market.cid).toBe(cid);
    }

    expect(
      resolveMarketRoute(`?chain=8453&kind=core&contract=${CORE}&id=9&cid=not-a-valid-cid`),
    ).toEqual({ view: "invalid", reason: "market-query" });
    expect(
      resolveMarketRoute(
        `?family=solana&cluster=devnet&kind=pool&program=${SOLANA_PROGRAM}&market=${POOL_MARKET_PDA}&cid=QmLegacyCidV0`,
      ),
    ).toEqual({ view: "invalid", reason: "market-query" });
  });

  it("keeps OptimisticBondStudio mounted after EVM Core and Pool markets enter RESOLVED", () => {
    const optimisticData = encodeOptimisticConfig({
      bondAmount: 25_000_000n,
      challengeWindow: 3600n,
      settlementBuffer: 3600n,
      arbiters: [ARBITER],
      arbiterThreshold: 1,
      allowEarlyPropose: true,
      forbidStakedArbiter: true,
    });

    mockState.coreBet = {
      bet: {
        maker: BETTOR,
        taker: OTHER,
        token: TOKEN,
        resolver: OPTIMISTIC,
        makerStake: 100_000_000n,
        takerStake: 100_000_000n,
        acceptDeadline: 500n,
        lockedAt: 600n,
        expiry: 2_000n,
        resolveDeadline: 12_000n,
        status: 4, // RESOLVED
        finalOutcome: 1,
        termsHash: zeroHash,
        resolverData: optimisticData,
      } satisfies CoreBetData,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };

    const resolvedCoreHtml = renderToStaticMarkup(
      React.createElement(CoreBetDetail, {
        market: { chainId: 8453, kind: "core", contract: CORE, id: 12n },
      }),
    );
    expect(resolvedCoreHtml).toContain(dict.resolvers.optimisticBond.title);
    expect(resolvedCoreHtml).toContain(dict.core.claim.title);

    mockState.poolData = {
      pool: {
        creator: BETTOR,
        token: TOKEN,
        resolver: OPTIMISTIC,
        gateSigner: ZERO,
        bettingCloseTime: 1_000n,
        expiry: 2_000n,
        resolveDeadline: 12_000n,
        numOutcomes: 2,
        activeOutcomesCount: 2,
        finalOutcome: 1,
        status: 2, // RESOLVED
        maxStakePerUser: 0n,
        totalPool: 200_000_000n,
        termsHash: zeroHash,
        resolverData: optimisticData,
      } satisfies PoolData,
      outcomePools: [120_000_000n, 80_000_000n],
      userStakes: [120_000_000n, 0n],
      userTotalStake: 120_000_000n,
      claimed: false,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };

    const resolvedPoolHtml = renderToStaticMarkup(
      React.createElement(PoolDetail, {
        market: { chainId: 8453, kind: "pool", contract: POOL, id: 15n },
      }),
    );
    expect(resolvedPoolHtml).toContain(dict.resolvers.optimisticBond.title);
    expect(resolvedPoolHtml).toContain(dict.pool.claim.title);
  });

  it("keeps SolanaOptimisticStudio mounted after Solana Core and Pool markets enter Resolved", () => {
    const optimisticSpec: ResolverSpec = {
      kind: "OptimisticBond",
      config: {
        bondAmount: 10_000_000n,
        challengeWindow: 3600n,
        settlementBuffer: 3600n,
        arbiters: { kind: "Inline", arbiters: [SOLANA_WITNESS] },
        arbiterThreshold: 1,
        allowEarlyPropose: true,
        forbidStakedArbiter: true,
      },
    };

    const resolvedSolanaBet: BetAccountData = {
      bump: 255,
      authBump: 254,
      vaultBump: 253,
      status: "Resolved",
      finalOutcome: "MakerWins",
      makerClaimed: false,
      takerClaimed: false,
      betSeed: 1n,
      createdSlot: 101n,
      createdAt: SOLANA_SSR_NOW - 1000n,
      maker: SOLANA_MAKER,
      taker: SOLANA_WALLET_B,
      mint: SOLANA_MINT,
      vault: CORE_VAULT_PDA,
      makerStake: 100_000n,
      takerStake: 100_000n,
      acceptDeadline: SOLANA_SSR_NOW - 500n,
      lockedAt: SOLANA_SSR_NOW - 400n,
      expiry: SOLANA_SSR_NOW + 1000n,
      resolveDeadline: SOLANA_SSR_NOW + 10_000n,
      termsHash: zeroHash,
      makerMutualOutcome: 255,
      makerMutualDeadline: 0n,
      takerMutualOutcome: 255,
      takerMutualDeadline: 0n,
      resolver: optimisticSpec,
    };

    const coreHtml = renderToStaticMarkup(
      React.createElement(SolanaCoreBetDetail, {
        market: {
          family: "solana",
          cluster: "devnet",
          kind: "core",
          program: SOLANA_PROGRAM,
          market: CORE_MARKET_PDA,
        },
        initialBet: resolvedSolanaBet,
      }),
    );
    expect(coreHtml).toContain(dict.resolvers.optimisticBond.title);
    expect(coreHtml).toContain(dict.solana.coreDetail.claimTitle);

    const outcomePools = Array.from({ length: 32 }, (_, idx) =>
      idx === 0 ? 60_000n : idx === 1 ? 40_000n : 0n,
    );
    const resolvedSolanaPool: PoolAccountData = {
      bump: 255,
      authBump: 254,
      vaultBump: 253,
      status: "Resolved",
      numOutcomes: 2,
      activeOutcomesCount: 2,
      finalOutcome: 1,
      poolSeed: 7n,
      createdSlot: 202n,
      createdAt: SOLANA_SSR_NOW - 1000n,
      creator: SOLANA_CREATOR,
      mint: SOLANA_MINT,
      vault: POOL_VAULT_PDA,
      gateSigner: SYS_PROGRAM_ID,
      bettingCloseTime: SOLANA_SSR_NOW - 200n,
      expiry: SOLANA_SSR_NOW + 1000n,
      resolveDeadline: SOLANA_SSR_NOW + 10_000n,
      maxStakePerUser: 0n,
      totalPool: 100_000n,
      outcomePools,
      termsHash: zeroHash,
      resolver: optimisticSpec,
    };

    const poolHtml = renderToStaticMarkup(
      React.createElement(SolanaPoolDetail, {
        market: {
          family: "solana",
          cluster: "devnet",
          kind: "pool",
          program: SOLANA_PROGRAM,
          market: POOL_MARKET_PDA,
        },
        initialPool: resolvedSolanaPool,
      }),
    );
    expect(poolHtml).toContain(dict.resolvers.optimisticBond.title);
    expect(poolHtml).toContain(dict.solana.poolDetail.claimTitle);
  });

  it("renders PortfolioDashboard and SolanaPortfolioDashboard SSR shells cleanly with all 4 sections", () => {
    const evmPortfolioHtml = renderToStaticMarkup(React.createElement(PortfolioDashboard));
    expect(evmPortfolioHtml).toContain(dict.portfolio.title);
    expect(evmPortfolioHtml).toContain(dict.portfolio.activePositions);
    expect(evmPortfolioHtml).toContain(dict.portfolio.pendingActions);
    expect(evmPortfolioHtml).toContain(dict.portfolio.claimablePayouts);
    expect(evmPortfolioHtml).toContain(dict.portfolio.reclaimableRent);

    const solanaPortfolioHtml = renderToStaticMarkup(
      React.createElement(SolanaPortfolioDashboard),
    );
    expect(solanaPortfolioHtml).toContain(dict.portfolio.title);
    expect(solanaPortfolioHtml).toContain(dict.portfolio.activePositions);
    expect(solanaPortfolioHtml).toContain(dict.portfolio.pendingActions);
    expect(solanaPortfolioHtml).toContain(dict.portfolio.claimablePayouts);
    expect(solanaPortfolioHtml).toContain(dict.portfolio.reclaimableRent);
  });
});

describe("v1.2 fixed-odds order routing, OBCLOSED tombstones, challenge banners, and stripped social links", () => {
  const dict = getDictionary("en");
  const ORDER_CONTRACT = addr("cc");
  const NATIVE_ROUTER = addr("dd");
  const ORDER_PDA = deriveOrderPda(SOLANA_PROGRAM, SOLANA_MAKER, 1n).address;
  const ORDER_FILL_PDA = deriveOrderFillPda(SOLANA_PROGRAM, ORDER_PDA, SOLANA_WALLET_B).address;

  function baseSig(): Hex {
    return `0x${"cd".repeat(65)}` as Hex;
  }

  function makeOrderAccount(overrides: Partial<OrderAccountData> = {}): OrderAccountData {
    return {
      bump: 255,
      authBump: 254,
      vaultBump: 253,
      status: "Open",
      finalOutcome: "Void",
      makerClaimed: false,
      unmatchedWithdrawn: false,
      fillerCount: 1,
      orderSeed: 1n,
      createdSlot: 777n,
      createdAt: SOLANA_SSR_NOW - 1000n,
      maker: SOLANA_MAKER,
      mint: SOLANA_MINT,
      vault: deriveOrderVaultPda(SOLANA_PROGRAM, ORDER_PDA).address,
      gateSigner: SYS_PROGRAM_ID,
      totalMakerStake: 200_000n,
      totalTakerStake: 200_000n,
      filledTakerStake: 100_000n,
      matchedMakerStake: 100_000n,
      claimedFillerStake: 0n,
      minFillAmount: 0n,
      maxFillPerUser: 0n,
      fillCloseTime: SOLANA_SSR_NOW + 2000n,
      expiry: SOLANA_SSR_NOW + 4000n,
      resolveDeadline: SOLANA_SSR_NOW + 8000n,
      termsHash: `0x${"11".repeat(32)}`,
      resolver: {
        kind: "SocialMultisigInline",
        config: {
          witnesses: [SOLANA_WITNESS],
          threshold: 1,
          allowEarlyResolve: false,
          forbidStakedWitness: true,
        },
      },
      ...overrides,
    };
  }

  function makeOrderFill(overrides: Partial<OrderFillAccountData> = {}): OrderFillAccountData {
    return {
      bump: 255,
      claimed: false,
      order: ORDER_PDA,
      filler: SOLANA_WALLET_B,
      takerStake: 100_000n,
      matchedMakerStake: 100_000n,
      ...overrides,
    };
  }

  beforeEach(() => {
    resetSolanaMock();
    mockState.chainNow = 500n;
    mockState.account = { address: BETTOR, isConnected: true, chainId: 8453 };
    mockState.deploymentOverride.activeChainId = 8453;
    mockState.deploymentOverride.walletChainId = 8453;
    mockState.deploymentOverride.resolvedDeployment = {
      chainId: 8453,
      contracts: {
        core: CORE,
        pool: POOL,
        socialMultisigResolver: SOCIAL,
        chainlinkPriceResolver: CHAINLINK,
        optimisticBondResolver: addr("99"),
        order: ORDER_CONTRACT,
        nativeRouter: NATIVE_ROUTER,
      },
      source: "registry",
      isCustomOverride: false,
    };
    mockState.tokenInfo = {
      token: addr("aa"),
      symbol: "USDC",
      decimals: 6,
      balance: 500_000_000n,
      allowance: 500_000_000n,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
    mockState.orderData = {
      order: null,
      userFill: 0n,
      userMatchedMaker: 0n,
      claimed: false,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
  });

  it("routes ?view=order and kind=order for EVM and Solana while failing closed on malformed queries", () => {
    expect(resolveMarketRoute("?view=order")).toEqual({ view: "order-desk" });
    expect(resolveMarketRoute("?family=solana&view=order")).toEqual({
      view: "solana-order-desk",
    });

    const evmQuery = buildMarketQuery({
      chainId: 8453,
      kind: "order",
      contract: ORDER_CONTRACT,
      id: 3n,
    });
    const evmRoute = resolveMarketRoute(evmQuery);
    expect(evmRoute.view).toBe("order-detail");
    if (evmRoute.view === "order-detail") {
      expect(evmRoute.market.kind).toBe("order");
      expect(evmRoute.market.contract).toBe(ORDER_CONTRACT);
      expect(evmRoute.market.id).toBe(3n);
    }

    const solanaQuery = buildSolanaMarketQuery({
      cluster: "devnet",
      kind: "order",
      program: SOLANA_PROGRAM,
      market: ORDER_PDA,
    });
    const solanaRoute = resolveMarketRoute(solanaQuery);
    expect(solanaRoute.view).toBe("solana-order-detail");
    if (solanaRoute.view === "solana-order-detail") {
      expect(solanaRoute.market.kind).toBe("order");
      expect(solanaRoute.market.program).toBe(SOLANA_PROGRAM);
      expect(solanaRoute.market.market).toBe(ORDER_PDA);
    }

    expect(resolveMarketRoute("?chain=8453&kind=order&contract=bad&id=1")).toEqual({
      view: "invalid",
      reason: "market-query",
    });
    expect(
      resolveMarketRoute(
        `?family=solana&cluster=devnet&kind=order&program=${SOLANA_PROGRAM}&market=bad`,
      ),
    ).toEqual({ view: "invalid", reason: "market-query" });
    expect(
      resolveMarketRoute(`?family=solana&chain=8453&kind=order&contract=${ORDER_CONTRACT}&id=1`),
    ).toEqual({ view: "invalid", reason: "market-query" });
  });

  it("renders OrderDesk and OrderDetail SSR shells cleanly", () => {
    const deskHtml = renderToStaticMarkup(React.createElement(OrderDesk));
    expect(deskHtml).toContain(dict.order.createTitle);
    expect(deskHtml).toContain(dict.order.createDescription);
    expect(deskHtml).toContain(dict.order.totalMakerStake);
    expect(deskHtml).toContain(dict.order.fillCloseTime);
    expect(deskHtml).toContain(dict.order.gateSignerLabel);

    mockState.orderData = {
      order: {
        maker: BETTOR,
        token: addr("aa"),
        resolver: SOCIAL,
        gateSigner: ZERO,
        totalMakerStake: 200_000_000n,
        totalTakerStake: 200_000_000n,
        filledTakerStake: 100_000_000n,
        matchedMakerStake: 100_000_000n,
        minFillAmount: 0n,
        maxFillPerUser: 0n,
        fillCloseTime: 900n,
        expiry: 1_000n,
        resolveDeadline: 2_000n,
        status: 1,
        finalOutcome: 0,
        unmatchedWithdrawn: false,
        fillerCount: 1,
        termsHash: zeroHash,
        resolverData: encodeMultisigConfig({
          witnesses: [OTHER],
          threshold: 1,
          allowEarlyResolve: false,
          forbidStakedWitness: true,
        }),
      },
      userFill: 50_000_000n,
      userMatchedMaker: 50_000_000n,
      claimed: false,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
    const detailHtml = renderToStaticMarkup(
      React.createElement(OrderDetail, {
        market: { chainId: 8453, kind: "order", contract: ORDER_CONTRACT, id: 5n },
      }),
    );
    expect(detailHtml).toContain(dict.order.detailTitle);
    expect(detailHtml).toContain(`${dict.order.orderIdLabel} #5`);
    expect(detailHtml).toContain(dict.order.fillAction);
    expect(detailHtml).toContain(dict.order.totalMakerStake);
    expect(detailHtml).toContain(dict.order.zeroDustNote);
  });

  it("renders SolanaOrderDesk and SolanaOrderDetail SSR including tombstoned 9-byte OBCLOSED child rent reclamation", () => {
    const deskHtml = renderToStaticMarkup(React.createElement(SolanaOrderDesk));
    expect(deskHtml).toContain(dict.order.createTitle);
    expect(deskHtml).toContain(dict.order.createDescription);
    expect(deskHtml).toContain(dict.order.zeroDustNote);

    const market = {
      family: "solana" as const,
      cluster: "devnet" as const,
      kind: "order" as const,
      program: SOLANA_PROGRAM,
      market: ORDER_PDA,
    };
    const orderHtml = renderToStaticMarkup(
      React.createElement(SolanaOrderDetail, {
        market,
        initialOrder: makeOrderAccount(),
        initialFill: makeOrderFill(),
      }),
    );
    expect(orderHtml).toContain(dict.order.detailTitle);
    expect(orderHtml).toContain(dict.order.title);
    expect(orderHtml).toContain(ORDER_PDA);
    expect(orderHtml).toContain(dict.order.fillAction);
    expect(orderHtml).toContain(dict.order.zeroDustNote);

    const tombstoneQueue = [
      null, // order
      makeOrderFill(), // orderFill
      { tombstoned: true, marketKind: 3, kindName: "order" }, // tombstone
      false, // isLoading
      null, // fetchError
      0, // refreshNonce
      false, // loadingChildren
      null, // childrenError
      [], // voteTallies
      [], // optimisticTallies
      null, // closingKey
      null, // actionError
      null, // actionSuccess
      0, // childRefreshKey
      "polling", // useSolanaLiveSync status
      0, // useSolanaLiveSync refreshCount
      false, // CopyButton copied
    ];
    reactStateOverrides.queue = tombstoneQueue;
    let tombstoneHtml: string;
    try {
      tombstoneHtml = renderToStaticMarkup(
        React.createElement(SolanaOrderDetail, {
          market,
          initialOrder: null,
          initialFill: makeOrderFill(),
        }),
      );
    } finally {
      reactStateOverrides.queue = null;
    }
    expect(tombstoneHtml).toContain(dict.rentReclaim.tombstonedBadge);
    expect(tombstoneHtml).toContain(dict.rentReclaim.title);
    expect(tombstoneHtml).toContain(dict.rentReclaim.closeOrderFill);
    expect(tombstoneHtml).toContain(ORDER_FILL_PDA);
    expect(tombstoneHtml).toContain(dict.rentReclaim.description);
    expect(
      isButtonDisabled(findButton(tombstoneHtml, dict.rentReclaim.closeOrderFill)),
    ).toBe(false);
    expect(findButton(tombstoneHtml, dict.rentReclaim.closeOrderFill)).not.toContain(
      "Close Order and",
    );
  });

  it("renders optimistic and touch ChallengeCountdownBanner alerts and hides expired banners", () => {
    const optimisticHtml = renderToStaticMarkup(
      React.createElement(ChallengeCountdownBanner, {
        variant: "optimistic",
        now: 1_000n,
        proposalStatus: 1,
        proposedOutcome: 1,
        proposedOutcomeLabel: "YES",
        proposer: BETTOR,
        challengeDeadline: 2_000n,
      }),
    );
    expect(optimisticHtml).toContain(dict.challengeAlert.optimisticTitle);
    expect(optimisticHtml).toContain("16m 40s");
    expect(optimisticHtml).toContain(dict.challengeAlert.urgentBadge);
    expect(optimisticHtml).toContain(dict.order.makerLabel);
    expect(optimisticHtml).toContain("0x4444");

    expect(
      renderToStaticMarkup(
        React.createElement(ChallengeCountdownBanner, {
          variant: "optimistic",
          now: 2_001n,
          proposalStatus: 1,
          challengeDeadline: 2_000n,
        }),
      ),
    ).toBe("");
    expect(
      renderToStaticMarkup(
        React.createElement(ChallengeCountdownBanner, {
          variant: "optimistic",
          now: 1_000n,
          proposalStatus: 0,
          challengeDeadline: 2_000n,
        }),
      ),
    ).toBe("");

    const touchHtml = renderToStaticMarkup(
      React.createElement(ChallengeCountdownBanner, {
        variant: "touch",
        now: 1_500n,
        expiry: 1_000n,
        touchChallengeWindow: 1_000n,
      }),
    );
    expect(touchHtml).toContain(dict.challengeAlert.touchTitle);
    expect(touchHtml).toContain(dict.errors.TouchChallengeWindowActive);
    expect(touchHtml).toContain("8m 20s");

    expect(
      renderToStaticMarkup(
        React.createElement(ChallengeCountdownBanner, {
          variant: "touch",
          now: null,
          expiry: 1_000n,
          touchChallengeWindow: 1_000n,
        }),
      ),
    ).toBe("");
  });

  it("strips invite secrets from ShareLinkCard social preview and OG PNG URLs", () => {
    const query = buildMarketQuery({
      chainId: 8453,
      kind: "pool",
      contract: POOL,
      id: 9n,
      inviteBettor: BETTOR,
      inviteDeadline: 1_900_000_000n,
      inviteSig: baseSig(),
    });
    const html = renderToStaticMarkup(
      React.createElement(ShareLinkCard, {
        query,
        companionUrl: "https://companion.example/",
        syncStatus: "connected",
      }),
    );

    const shareMatch = html.match(/https:\/\/companion\.example\/v1\/share\?[^<\s"]+/);
    const ogMatch = html.match(/https:\/\/companion\.example\/v1\/og\.png\?[^<\s"]+/);
    expect(shareMatch).not.toBeNull();
    expect(ogMatch).not.toBeNull();
    const shareUrl = shareMatch![0].replace(/&amp;/g, "&");
    const ogUrl = ogMatch![0].replace(/&amp;/g, "&");
    for (const url of [shareUrl, ogUrl]) {
      expect(url).toContain("chain=8453");
      expect(url).toContain("kind=pool");
      expect(url).toContain(`contract=${POOL}`);
      expect(url).toContain("id=9");
      expect(url).not.toContain("inviteBettor");
      expect(url).not.toContain("inviteDeadline");
      expect(url).not.toContain("inviteSig");
    }
    expect(html).toContain(dict.socialShare.title);
    expect(html).toContain(dict.socialShare.privacyNote);
  });
});

describe("Solana main-market close instructions for non-native SPL mints", () => {
  const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

  it("prepends idempotent ATA creation for USDC and USDT without closing the ATA", async () => {
    for (const mint of [SOLANA_MINT, USDT_MINT]) {
      for (const kind of ["core", "pool", "order"] as const) {
        const instructions = await buildMainMarketCloseInstructions({
          rpc: null,
          programId: SOLANA_PROGRAM,
          kind,
          marketPda: SOLANA_POOL_PDA,
          mint,
          signer: SOLANA_MAKER,
          destinationLamports: SOLANA_MAKER,
        });
        expect(instructions).toHaveLength(2);
        const [createAta, closeMarket] = instructions;
        const expectedAta = deriveAssociatedTokenAddress(SOLANA_MAKER, mint);
        expect(createAta!.programId).toBe(ASSOCIATED_TOKEN_PROGRAM_ID);
        expect(Array.from(createAta!.data)).toEqual([1]);
        expect(createAta!.keys[1]!.pubkey).toBe(expectedAta);
        expect(closeMarket!.programId).toBe(SOLANA_PROGRAM);
        expect(closeMarket!.data[0]).toBe(kind === "core" ? 27 : kind === "pool" ? 28 : 37);
        expect(
          instructions.some(
            (instruction) =>
              instruction.programId === SPL_TOKEN_PROGRAM_ID &&
              instruction.data.length === 1 &&
              instruction.data[0] === 9,
          ),
        ).toBe(false);
      }
    }
  });
});

describe("runtime endpoint settings persistence", () => {
  it("preserves stored autoPublishTerms when saving endpoint overrides", () => {
    const store = new Map<string, string>();
    const previousWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
      dispatchEvent: () => true,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    try {
      store.set(
        RUNTIME_ENDPOINTS_STORAGE_KEY,
        JSON.stringify({ autoPublishTerms: false, companionUrl: "http://127.0.0.1:8787" }),
      );
      const existing = readStoredEndpointOverrides();
      expect(existing.autoPublishTerms).toBe(false);
      writeRuntimeEndpoints(
        withPreservedAutoPublishTerms(
          {
            companionUrl: "http://127.0.0.1:9999",
            ipfsGatewayUrl: null,
            evmPaymasterUrl: null,
            pythHermesUrl: null,
          },
          existing,
        ),
      );
      const saved = readStoredEndpointOverrides();
      expect(saved.autoPublishTerms).toBe(false);
      expect(saved.companionUrl).toBe("http://127.0.0.1:9999");
    } finally {
      if (previousWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = previousWindow;
      }
    }
  });
});

describe("Solana companion portfolio normalization", () => {
  it("maps Companion main-market account types and preserves rent recovery fields", () => {
    const baseRent = {
      family: "solana",
      cluster: "localnet",
      programId: SOLANA_PROGRAM,
      marketId: SOLANA_POOL_PDA,
      address: SOLANA_POOL_PDA,
      owner: SOLANA_MAKER,
      lamports: "2039280",
      mint: SOLANA_MINT,
      marketKey: `solana:${SOLANA_PROGRAM}:${SOLANA_POOL_PDA}`,
    };
    const cases = [
      { accountType: "bet", kind: "core", expectedType: "bet_main", expectedKind: "core" },
      { accountType: "pool", kind: "pool", expectedType: "pool_main", expectedKind: "pool" },
      { accountType: "order", kind: "order", expectedType: "order_main", expectedKind: "order" },
    ] as const;
    for (const entry of cases) {
      const normalized = normalizeCompanionSolanaItem(
        {
          ...baseRent,
          kind: entry.kind,
          marketKind: entry.kind === "core" ? "Core" : entry.kind === "pool" ? "Pool" : "Order",
          accountType: entry.accountType,
          resolverKind: "OptimisticBondResolver",
        },
        "localnet",
        "rent",
        0,
      );
      expect(normalized).toMatchObject({
        kind: entry.expectedKind,
        accountType: entry.expectedType,
        market: SOLANA_POOL_PDA,
        account: SOLANA_POOL_PDA,
        mint: SOLANA_MINT,
        optimisticRequired: true,
        executable: true,
      });
    }

    const optimisticState = normalizeCompanionSolanaItem(
      {
        ...baseRent,
        kind: "pool",
        accountType: "optimistic_state",
        address: SOLANA_WALLET_A,
        owner: SOLANA_MAKER,
        optimisticStateProposer: SOLANA_MAKER,
      },
      "localnet",
      "rent",
      1,
    );
    expect(optimisticState).toMatchObject({
      kind: "pool",
      accountType: "optimistic_state",
      account: SOLANA_WALLET_A,
      optimisticStateProposer: SOLANA_MAKER,
      mint: SOLANA_MINT,
    });

    const optimisticTally = normalizeCompanionSolanaItem(
      {
        ...baseRent,
        kind: "order",
        accountType: "optimistic_tally",
        address: SOLANA_WALLET_B,
        owner: SOLANA_MAKER,
        mint: undefined,
        rulingOutcome: 2,
        refundBothBonds: true,
      },
      "localnet",
      "rent",
      2,
    );
    expect(optimisticTally).toEqual(
      expect.objectContaining({
        kind: "order",
        accountType: "optimistic_tally",
        account: SOLANA_WALLET_B,
        rulingOutcome: 2,
        refundBothBonds: true,
      }),
    );
    expect(optimisticTally).not.toHaveProperty("mint");
  });

  it("ignores Companion rows from another cluster", () => {
    const normalized = normalizeCompanionSolanaItem(
      {
        cluster: "devnet",
        programId: SOLANA_PROGRAM,
        kind: "core",
        marketId: SOLANA_POOL_PDA,
        accountType: "bet",
        address: SOLANA_POOL_PDA,
        owner: SOLANA_MAKER,
      },
      "localnet",
      "rent",
      0,
    );
    expect(normalized).toBeNull();
  });
});

describe("UI v2 prediction-market primitives, stateless step rails, and 3-slot sticky layout", () => {
  it("computes integer basis-point binary odds without NaN or dust overflow", () => {
    expect(computeBinaryOdds(0n, 0n)).toBeNull();

    const even = computeBinaryOdds(500_000n, 500_000n);
    expect(even).toEqual({
      sideABps: 5_000,
      sideBBps: 5_000,
      sideAMultiplierBps: 20_000n,
      sideBMultiplierBps: 20_000n,
    });

    const skewed = computeBinaryOdds(3_000_000n, 1_000_000n);
    expect(skewed).not.toBeNull();
    expect(skewed!.sideABps + skewed!.sideBBps).toBe(10_000);
    expect(skewed!.sideABps).toBe(7_500);
    expect(skewed!.sideBBps).toBe(2_500);

    const dustHtml = renderToStaticMarkup(
      React.createElement(OddsSplitBar, {
        sideAStake: 1n,
        sideBStake: 10_000_000n,
        sideALabel: "Longshot",
        sideBLabel: "Favorite",
        fillRatioBps: 6_250,
      }),
    );
    expect(dustHtml).toContain("&gt;999×");
    expect(dustHtml).toContain("62.5%");
  });

  it("renders multi-outcome and pool-total-only OddsSplitBar variants cleanly", () => {
    const multiHtml = renderToStaticMarkup(
      React.createElement(OddsSplitBar, {
        totalPool: 100_000_000n,
        winningOutcome: 1,
        outcomes: [
          { index: 1, label: "Yes", amount: 60_000_000n },
          { index: 2, label: "No", amount: 40_000_000n },
        ],
      }),
    );
    expect(multiHtml).toContain("Yes");
    expect(multiHtml).toContain("60%");
    expect(multiHtml).toContain("No");
    expect(multiHtml).toContain("40%");

    const poolOnlyHtml = renderToStaticMarkup(
      React.createElement(OddsSplitBar, {
        totalPoolLabel: "250 USDC",
        numOutcomes: 4,
      }),
    );
    expect(poolOnlyHtml).toContain("250 USDC");
  });

  it("preserves activeSlip -> main -> postResolutionSlip DOM order in StickyBetSlipLayout", () => {
    const html = renderToStaticMarkup(
      React.createElement(StickyBetSlipLayout, {
        hero: React.createElement("div", null, "HERO_SLOT"),
        activeSlip: React.createElement("div", null, "ACTIVE_SLIP_FIRST"),
        main: React.createElement("div", null, "MAIN_STUDIOS_SECOND"),
        postResolutionSlip: React.createElement("div", null, "POST_CLAIM_THIRD"),
      }),
    );
    const activeIdx = html.indexOf("ACTIVE_SLIP_FIRST");
    const mainIdx = html.indexOf("MAIN_STUDIOS_SECOND");
    const postIdx = html.indexOf("POST_CLAIM_THIRD");
    expect(activeIdx).toBeGreaterThan(-1);
    expect(mainIdx).toBeGreaterThan(activeIdx);
    expect(postIdx).toBeGreaterThan(mainIdx);
  });

  it("renders CreationStepRail, CreationStudioShell, and MarketSummaryCard without consuming useState or banner landmarks", () => {
    expect(normalizeSummaryTermsHash(zeroHash)).toBeNull();
    expect(normalizeSummaryTermsHash("0x1234")).toBeNull();
    expect(
      normalizeSummaryTermsHash(
        "0xABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789",
      ),
    ).toBe("0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789");
    expect(formatCompactDuration(7_500)).toBe("2h 5m");
    expect(formatPotLabel(1_500_000_000_000_000_000n, 18, "ETH")).toBe("1.5 ETH");

    const studioHtml = renderToStaticMarkup(
      React.createElement(
        CreationStudioShell,
        {
          rail: React.createElement(CreationStepRail, {
            steps: [
              { id: "step-1", number: "01", title: "Proposition", complete: true },
              { id: "step-2", number: "02", title: "Stakes", active: true },
              { id: "step-3", number: "03", title: "Resolution" },
            ],
          }),
          preview: React.createElement(MarketSummaryCard, {
            kindLabel: "1v1 Core",
            statusLabel: "Open",
            statusTone: "yes",
            title: "Will ETH break 4000?",
            marketLabel: "Bet #42",
            oracleCondition: "ETH / USD at expiry >= 4000",
            closeTime: 2_000n,
            expiry: 5_600n,
            nowSec: 1_000,
            potLabel: "1.5 ETH",
            odds: {
              sideAStake: 1_000_000n,
              sideBStake: 500_000n,
              sideALabel: "Yes",
              sideBLabel: "No",
            },
          }),
          children: [
            React.createElement("section", { key: "1", id: "step-1" }, "STEP_1_FORM"),
            React.createElement("section", { key: "2", id: "step-2" }, "STEP_2_FORM"),
            React.createElement("section", { key: "3", id: "step-3" }, "STEP_3_FORM"),
          ],
        },
      ),
    );
    expect(studioHtml).toContain('href="#step-1"');
    expect(studioHtml).toContain('href="#step-2"');
    expect(studioHtml).toContain('href="#step-3"');
    expect(studioHtml).toContain("STEP_1_FORM");
    expect(studioHtml).toContain("STEP_2_FORM");
    expect(studioHtml).toContain("STEP_3_FORM");
    expect(studioHtml).toContain("Will ETH break 4000?");
    expect(studioHtml).toContain("ETH / USD at expiry &gt;= 4000");
    expect(studioHtml).not.toContain("<header");
  });
});

describe("UI v2 round-1 acceptance regressions", () => {
  const dict = getDictionary("en");
  const ORDER_CONTRACT = addr("ab");
  const WSOL_MINT = "So11111111111111111111111111111111111111112";

  beforeEach(() => {
    resetSolanaMock();
    reactStateOverrides.queue = null;
    mockState.account = { address: BETTOR, isConnected: true, chainId: 8453 };
    mockState.chainNow = 500n;
    mockState.publicClient = {};
    mockState.walletClient = {};
    mockState.deploymentOverride.activeChainId = 8453;
    mockState.deploymentOverride.walletChainId = 8453;
    mockState.deploymentOverride.resolvedDeployment = {
      chainId: 8453,
      contracts: {
        core: CORE,
        pool: POOL,
        order: ORDER_CONTRACT,
        socialMultisigResolver: SOCIAL,
        chainlinkPriceResolver: CHAINLINK,
        optimisticBondResolver: addr("99"),
      },
      source: "registry",
      isCustomOverride: false,
    };
    mockState.tokenInfo = {
      token: addr("aa"),
      symbol: "USDC",
      decimals: 6,
      balance: 500_000_000n,
      allowance: 500_000_000n,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
  });

  function countOccurrences(html: string, needle: string): number {
    return html.split(needle).length - 1;
  }

  describe("U1: summary terms negative cache", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      forgetSummaryTermsMisses();
    });

    async function load(termsHash: string): Promise<string[]> {
      const titles: string[] = [];
      await loadSummaryTerms({
        termsHashes: [termsHash],
        companionUrl: "http://companion.test",
        signal: new AbortController().signal,
        onTerms: (_hash, envelope) => titles.push(envelope.title),
      });
      return titles;
    }

    it("never caches network, 429, or 5xx failures as misses", async () => {
      const terms = encodeTermsPayload({ v: 1, title: "U1 transient" });
      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("network down"))
        .mockResolvedValueOnce(new Response("{}", { status: 429 }))
        .mockResolvedValueOnce(new Response("{}", { status: 500 }))
        .mockResolvedValueOnce(Response.json({ payload: terms.payload }));
      vi.stubGlobal("fetch", fetchMock);
      expect(await load(terms.termsHash)).toEqual([]);
      expect(await load(terms.termsHash)).toEqual([]);
      expect(await load(terms.termsHash)).toEqual([]);
      expect(await load(terms.termsHash)).toEqual(["U1 transient"]);
      // Verified terms are cached for good.
      expect(await load(terms.termsHash)).toEqual(["U1 transient"]);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it("keeps loading the remaining hashes after one transient failure", async () => {
      const envelopes = Array.from({ length: 6 }, (_, index) =>
        encodeTermsPayload({ v: 1, title: `U1 batch ${index}` }),
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          const index = envelopes.findIndex((entry) => url.endsWith(entry.termsHash));
          return index < 4
            ? new Response("{}", { status: 503 })
            : Response.json({ payload: envelopes[index].payload });
        }),
      );
      const titles: string[] = [];
      await loadSummaryTerms({
        termsHashes: envelopes.map((entry) => entry.termsHash),
        companionUrl: "http://companion.test",
        signal: new AbortController().signal,
        onTerms: (_hash, envelope) => titles.push(envelope.title),
      });
      expect(titles.sort()).toEqual(["U1 batch 4", "U1 batch 5"]);
    });

    it("retries a 404 after forgetSummaryTermsMisses() and after its TTL", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
      const forgotten = encodeTermsPayload({ v: 1, title: "U1 forgotten miss" });
      const expired = encodeTermsPayload({ v: 1, title: "U1 expired miss" });
      let published = false;
      const fetchMock = vi.fn(async (url: string) =>
        published
          ? Response.json({
              payload: (url.endsWith(expired.termsHash) ? expired : forgotten).payload,
            })
          : new Response("{}", { status: 404 }),
      );
      vi.stubGlobal("fetch", fetchMock);

      expect(await load(forgotten.termsHash)).toEqual([]);
      published = true;
      expect(await load(forgotten.termsHash)).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      forgetSummaryTermsMisses();
      expect(await load(forgotten.termsHash)).toEqual(["U1 forgotten miss"]);

      published = false;
      expect(await load(expired.termsHash)).toEqual([]);
      published = true;
      vi.setSystemTime(1_009_999);
      expect(await load(expired.termsHash)).toEqual([]);
      vi.setSystemTime(1_010_000);
      expect(await load(expired.termsHash)).toEqual(["U1 expired miss"]);
    });

    it("drops a 404 that was in flight while misses were forgotten", async () => {
      const terms = encodeTermsPayload({ v: 1, title: "U1 in flight" });
      let respond: (response: Response) => void = () => {};
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              respond = resolve;
            }),
        )
        .mockResolvedValueOnce(Response.json({ payload: terms.payload }));
      vi.stubGlobal("fetch", fetchMock);
      const stale = load(terms.termsHash);
      forgetSummaryTermsMisses();
      respond(new Response("{}", { status: 404 }));
      expect(await stale).toEqual([]);
      expect(await load(terms.termsHash)).toEqual(["U1 in flight"]);
    });
  });

  describe("R2-1: summary terms queue fairness and body cap", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      forgetSummaryTermsMisses();
    });

    const makeTerms = (label: string, length: number) =>
      Array.from({ length }, (_, index) =>
        encodeTermsPayload({ v: 1, title: `R2-1 ${label} ${index + 1}` }),
      );

    /** Runs one pass and reports the 1-based positions requested, in order. */
    async function runPass(
      terms: ReturnType<typeof makeTerms>,
      published: ReadonlySet<number>,
    ): Promise<{ requested: number[]; titles: string[] }> {
      const requested: number[] = [];
      const titles: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        const position = terms.findIndex((entry) => url.endsWith(entry.termsHash)) + 1;
        requested.push(position);
        return published.has(position)
          ? Response.json({ payload: terms[position - 1].payload })
          : new Response("{}", { status: 404 });
      });
      await loadSummaryTerms({
        termsHashes: terms.map((entry) => entry.termsHash),
        companionUrl: "http://companion.test",
        signal: new AbortController().signal,
        onTerms: (_hash, envelope) => titles.push(envelope.title),
      });
      return { requested, titles };
    }

    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => from + index);
    const sorted = (values: readonly number[]) => [...values].sort((a, b) => a - b);

    it("requests never-answered hashes before forgotten 404s", async () => {
      const terms = makeTerms("unseen", 26);
      const published = new Set([26]);
      const first = await runPass(terms, published);
      expect(sorted(first.requested)).toEqual(range(1, 24));
      expect(first.titles).toEqual([]);

      forgetSummaryTermsMisses();
      const second = await runPass(terms, published);
      expect(second.requested.slice(0, 2)).toEqual([25, 26]);
      expect(second.requested).toHaveLength(24);
      expect(second.titles).toEqual(["R2-1 unseen 26"]);
    });

    it("rotates more than 24 misses across forgets and TTL expiry", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
      const terms = makeTerms("rotate", 60);
      const none = new Set<number>();
      expect(sorted((await runPass(terms, none)).requested)).toEqual(range(1, 24));
      forgetSummaryTermsMisses();
      expect(sorted((await runPass(terms, none)).requested)).toEqual(range(25, 48));
      forgetSummaryTermsMisses();
      // The last unseen hashes, then the oldest misses.
      expect(sorted((await runPass(terms, none)).requested)).toEqual([
        ...range(1, 12),
        ...range(49, 60),
      ]);
      vi.setSystemTime(1_010_000);
      expect(sorted((await runPass(terms, none)).requested)).toEqual(range(13, 36));
      vi.setSystemTime(1_020_000);
      const last = await runPass(terms, new Set([48]));
      // 49 to 60 went ahead of 1 to 12 in the third pass, so they are older.
      expect(sorted(last.requested)).toEqual(range(37, 60));
      expect(last.titles).toEqual(["R2-1 rotate 48"]);
    });

    function chunkedResponse(chunkAt: (index: number) => Uint8Array | null) {
      const stats = { pulls: 0, cancelled: false };
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = chunkAt(stats.pulls);
            if (chunk === null) {
              controller.close();
              return;
            }
            stats.pulls += 1;
            controller.enqueue(chunk);
          },
          cancel() {
            stats.cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return { response: new Response(body), stats };
    }

    async function loadOne(termsHash: string): Promise<string[]> {
      const titles: string[] = [];
      await loadSummaryTerms({
        termsHashes: [termsHash],
        companionUrl: "http://companion.test",
        signal: new AbortController().signal,
        onTerms: (_hash, envelope) => titles.push(envelope.title),
      });
      return titles;
    }

    it("cancels a chunked body as soon as it exceeds the byte cap", async () => {
      const [terms] = makeTerms("oversized", 1);
      const { response, stats } = chunkedResponse((index) =>
        index < 1_000 ? new Uint8Array(16_000).fill(0x20) : null,
      );
      expect(response.headers.get("content-length")).toBeNull();
      const text = vi.spyOn(response, "text");
      const fetchMock = vi.fn(async () => response);
      vi.stubGlobal("fetch", fetchMock);
      expect(await loadOne(terms.termsHash)).toEqual([]);
      // 3 * 16_000 bytes are exactly at the cap; the fourth chunk exceeds it.
      expect(stats).toEqual({ pulls: 4, cancelled: true });
      expect(text).not.toHaveBeenCalled();
      // Negatively cached like a 404.
      expect(await loadOne(terms.termsHash)).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("rejects an oversized declared length without reading the body", async () => {
      const [terms] = makeTerms("declared", 1);
      const { response, stats } = chunkedResponse(() => new Uint8Array(1));
      response.headers.set("content-length", "48001");
      vi.stubGlobal("fetch", async () => response);
      expect(await loadOne(terms.termsHash)).toEqual([]);
      expect(stats).toEqual({ pulls: 0, cancelled: true });
    });

    it("reassembles chunked bodies and still accepts body-less mocks", async () => {
      const [chunked, plain] = makeTerms("valid", 2);
      const bytes = new TextEncoder().encode(
        JSON.stringify({ note: "目标价格", payload: chunked.payload }),
      );
      const { response } = chunkedResponse((index) =>
        index * 7 < bytes.length ? bytes.slice(index * 7, index * 7 + 7) : null,
      );
      vi.stubGlobal("fetch", async () => response);
      expect(await loadOne(chunked.termsHash)).toEqual(["R2-1 valid 1"]);

      vi.stubGlobal("fetch", async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        text: async () => JSON.stringify({ payload: plain.payload }),
      }));
      expect(await loadOne(plain.termsHash)).toEqual(["R2-1 valid 2"]);
    });
  });

  describe("U2: Solana indexer portfolio mints", () => {
    const row = {
      family: "solana",
      cluster: "devnet",
      programId: SOLANA_PROGRAM,
      kind: "pool",
      marketId: SOLANA_POOL_PDA,
      marketKey: `solana:${SOLANA_PROGRAM}:${SOLANA_POOL_PDA}`,
    };
    const payload = {
      ok: true,
      activePositions: [{ ...row, totalStake: "400000000", statusName: "Open" }],
      pendingActions: [{ ...row, action: "ResolvePool" }],
      claimablePayouts: [{ ...row, action: "ClaimPool", amount: "400000000" }],
      reclaimableRent: [{ ...row, accountType: "pool_position", lamports: "2039280" }],
    };

    function renderSnapshot(snapshot: SolanaPortfolioSnapshot): string {
      reactStateOverrides.queue = ["indexer", snapshot];
      try {
        return renderToStaticMarkup(React.createElement(SolanaPortfolioDashboard));
      } finally {
        reactStateOverrides.queue = null;
      }
    }

    it("backfills mints from payload.markets into all four sections", () => {
      const market = { address: SOLANA_POOL_PDA, marketKey: row.marketKey, cluster: "devnet" };
      const snapshot = parseCompanionSolanaSnapshot(
        { ...payload, markets: [{ ...market, mint: WSOL_MINT }] },
        "devnet",
      );
      for (const section of Object.values(snapshot)) {
        expect(section).toHaveLength(1);
        expect(section[0].mint).toBe(WSOL_MINT);
      }
      const html = renderSnapshot(snapshot);
      // KPI total and row, for both the position and the payout.
      expect(countOccurrences(html, ">0.4 SOL<")).toBe(4);
      expect(html).not.toContain(">400000000<");
      expect(html).not.toContain(`${dict.common.unknown}: 1`);

      const rejected = parseCompanionSolanaSnapshot(
        { ...payload, markets: [{ ...market, mint: "not-base58!" }] },
        "devnet",
      );
      expect(rejected.activePositions[0]).not.toHaveProperty("mint");
      const foreign = parseCompanionSolanaSnapshot(
        { ...payload, markets: [{ ...market, cluster: "localnet", mint: WSOL_MINT }] },
        "devnet",
      );
      expect(foreign.activePositions[0]).not.toHaveProperty("mint");
    });

    it("reads mints from market accounts when the payload has no markets", async () => {
      const snapshot = parseCompanionSolanaSnapshot(payload, "devnet");
      expect(snapshot.activePositions[0]).not.toHaveProperty("mint");

      // Without a mint the raw base units never show up as an amount.
      const unresolvedHtml = renderSnapshot(snapshot);
      expect(unresolvedHtml).not.toContain(">400000000<");
      expect(unresolvedHtml).toContain(`${dict.common.unknown}: 1`);

      const data = encodePoolAccount({
        bump: 255,
        authBump: 254,
        vaultBump: 253,
        status: "Open",
        numOutcomes: 2,
        activeOutcomesCount: 1,
        finalOutcome: 0,
        poolSeed: 1n,
        createdSlot: 1n,
        createdAt: 1n,
        creator: SOLANA_CREATOR,
        mint: WSOL_MINT,
        vault: SOLANA_WALLET_A,
        gateSigner: SYS_PROGRAM_ID,
        bettingCloseTime: 10n,
        expiry: 20n,
        resolveDeadline: 30n,
        maxStakePerUser: 0n,
        totalPool: 400_000_000n,
        outcomePools: [400_000_000n, ...Array<bigint>(31).fill(0n)],
        termsHash: zeroHash,
        resolver: {
          kind: "SocialMultisigInline",
          config: {
            witnesses: [SOLANA_WITNESS],
            threshold: 1,
            allowEarlyResolve: false,
            forbidStakedWitness: true,
          },
        },
      });
      const getMultipleAccountsInfo = vi.fn(async (pubkeys: readonly string[]) =>
        pubkeys.map(() => ({
          data,
          owner: SOLANA_PROGRAM,
          lamports: 1n,
          executable: false,
          rentEpoch: 0n,
          space: data.length,
        })),
      );
      const rpc = { getMultipleAccountsInfo } as unknown as Parameters<
        typeof backfillSolanaPortfolioMints
      >[0];
      const backfilled = await backfillSolanaPortfolioMints(rpc, snapshot);
      expect(getMultipleAccountsInfo.mock.calls).toEqual([[[SOLANA_POOL_PDA]]]);
      expect(countOccurrences(renderSnapshot(backfilled), ">0.4 SOL<")).toBe(4);

      getMultipleAccountsInfo.mockRejectedValueOnce(new Error("rpc down"));
      expect(await backfillSolanaPortfolioMints(rpc, snapshot)).toBe(snapshot);
    });
  });

  describe("U3 and U4: EVM and Solana order detail", () => {
    function renderOrder(overrides: Record<string, unknown>): string {
      mockState.orderData = {
        order: {
          maker: OTHER,
          token: addr("aa"),
          resolver: SOCIAL,
          gateSigner: ZERO,
          totalMakerStake: 100_000_000n,
          totalTakerStake: 100_000_000n,
          filledTakerStake: 25_000_000n,
          matchedMakerStake: 25_000_000n,
          minFillAmount: 0n,
          maxFillPerUser: 0n,
          fillCloseTime: 900n,
          expiry: 1_000n,
          resolveDeadline: 2_000n,
          status: 1,
          finalOutcome: 0,
          unmatchedWithdrawn: false,
          fillerCount: 1,
          termsHash: zeroHash,
          resolverData: encodeMultisigConfig({
            witnesses: [OTHER],
            threshold: 1,
            allowEarlyResolve: false,
            forbidStakedWitness: true,
          }),
          ...overrides,
        },
        userFill: 0n,
        userMatchedMaker: 0n,
        claimed: false,
        isLoading: false,
        isError: false,
        refresh: () => {},
      };
      return renderToStaticMarkup(
        React.createElement(OrderDetail, {
          market: { chainId: 8453, kind: "order", contract: ORDER_CONTRACT, id: 5n },
        }),
      );
    }

    it("offers only quick fills the order contract accepts", () => {
      const quickFill = (percent: bigint, overrides: Record<string, bigint> = {}) =>
        computeQuickFillAmount({
          fillCapacity: 100n,
          effectiveMinFill: 0n,
          totalMakerStake: 2n,
          totalTakerStake: 100n,
          percent,
          ...overrides,
        });
      expect(quickFill(25n)).toBeNull();
      expect(quickFill(50n)).toBe(50n);
      expect(quickFill(100n)).toBe(100n);
      expect(quickFill(50n, { effectiveMinFill: 60n })).toBeNull();
      // Max is the exact capacity, even off the 50-unit step.
      expect(quickFill(100n, { fillCapacity: 99n })).toBe(99n);
      expect(quickFill(100n, { fillCapacity: 99n, effectiveMinFill: 60n })).toBe(99n);
      expect(quickFill(100n, { fillCapacity: 99n, effectiveMinFill: 100n })).toBeNull();
      // Floor of 49 * 2 / 100 matches no maker unit.
      expect(quickFill(100n, { fillCapacity: 49n })).toBeNull();
      const odds20To30 = { totalMakerStake: 20n, totalTakerStake: 30n };
      expect(
        quickFill(100n, { ...odds20To30, fillCapacity: 7n, effectiveMinFill: 7n }),
      ).toBe(7n);
      expect(quickFill(100n, { ...odds20To30, fillCapacity: 1n })).toBeNull();
      // Partial chips keep the raw share when snapping would miss the minimum.
      expect(quickFill(50n, { ...odds20To30, fillCapacity: 10n })).toBe(3n);
      expect(quickFill(50n, { ...odds20To30, fillCapacity: 10n, effectiveMinFill: 4n })).toBe(5n);
      expect(quickFill(100n, { fillCapacity: 0n })).toBeNull();
      // 2:3 odds move in steps of 3 taker units.
      expect(quickFill(25n, { totalMakerStake: 200n, totalTakerStake: 300n })).toBe(24n);
      // Coprime odds after a partial fill still allow Max when floor matchedSlice > 0.
      expect(
        quickFill(100n, {
          fillCapacity: 1_500_000n,
          totalMakerStake: 1_000_001n,
          totalTakerStake: 2_000_000n,
        }),
      ).toBe(1_500_000n);

      const html = renderOrder({
        totalMakerStake: 2n,
        totalTakerStake: 100n,
        filledTakerStake: 0n,
        matchedMakerStake: 0n,
      });
      expect(isButtonDisabled(findButton(html, dict.uiV2.quickFill25))).toBe(true);
      expect(isButtonDisabled(findButton(html, dict.uiV2.quickFill50))).toBe(false);
      expect(isButtonDisabled(findButton(html, dict.uiV2.quickFillMax))).toBe(false);
    });

    it("shows unfilled capacity in the EVM pot only while the order can fill", () => {
      expect(renderOrder({})).toContain(">50 / 200 USDC<");

      mockState.chainNow = 900n;
      const closed = renderOrder({});
      expect(closed).toContain(">50 USDC<");
      expect(closed).not.toContain("200 USDC");

      mockState.chainNow = 500n;
      const resolved = renderOrder({ status: 3, finalOutcome: 1, unmatchedWithdrawn: true });
      expect(resolved).toContain(">50 USDC<");
      expect(resolved).not.toContain("200 USDC");
      expect(renderOrder({ status: 2, filledTakerStake: 0n, matchedMakerStake: 0n })).toContain(
        ">0 USDC<",
      );
    });

    it("formats order pots for explorer cards and Solana details", () => {
      const order = {
        totalMakerStake: 100n,
        totalTakerStake: 100n,
        filledTakerStake: 25n,
        matchedMakerStake: 25n,
      };
      const format = (amount: bigint) => amount.toString();
      expect(formatOrderPotLabel(order, true, format, "USDC")).toBe("50 / 200 USDC");
      expect(formatOrderPotLabel(order, false, format, "USDC")).toBe("50 USDC");
      const full = { ...order, filledTakerStake: 100n, matchedMakerStake: 100n };
      expect(formatOrderPotLabel(full, true, format, "USDC")).toBe("200 USDC");

      const market = {
        family: "solana" as const,
        cluster: "devnet" as const,
        kind: "order" as const,
        program: SOLANA_PROGRAM,
        market: SOLANA_POOL_PDA,
      };
      const initialOrder: OrderAccountData = {
        ...order,
        bump: 255,
        authBump: 254,
        vaultBump: 253,
        status: "Open",
        finalOutcome: "Void",
        makerClaimed: false,
        unmatchedWithdrawn: false,
        fillerCount: 1,
        orderSeed: 1n,
        createdSlot: 1n,
        createdAt: SOLANA_SSR_NOW - 10n,
        maker: SOLANA_MAKER,
        mint: SOLANA_MINT,
        vault: SOLANA_WALLET_A,
        gateSigner: SYS_PROGRAM_ID,
        claimedFillerStake: 0n,
        minFillAmount: 0n,
        maxFillPerUser: 0n,
        fillCloseTime: SOLANA_SSR_NOW + 10n,
        expiry: SOLANA_SSR_NOW + 20n,
        resolveDeadline: SOLANA_SSR_NOW + 30n,
        termsHash: zeroHash,
        resolver: {
          kind: "SocialMultisigInline",
          config: {
            witnesses: [SOLANA_WITNESS],
            threshold: 1,
            allowEarlyResolve: false,
            forbidStakedWitness: true,
          },
        },
      };
      const render = () =>
        renderToStaticMarkup(
          React.createElement(SolanaOrderDetail, { market, initialOrder, initialFill: null }),
        );
      expect(render()).toContain('title="50 / 200"');
      solanaMock.state.solanaClockNow = SOLANA_SSR_NOW + 10n;
      const closed = render();
      expect(closed).toContain('title="50"');
      expect(closed).not.toContain('title="50 / 200"');
    });
  });

  it("U5: names Chainlink thresholds with feed decimals and fails closed to the raw target", () => {
    const renderExplorer = (
      targetPrice: bigint,
      feedMetadata: ReadonlyMap<string, { decimals: number; description: string | null }>,
    ): string => {
      const item = {
        chainId: 8453,
        kind: "core",
        id: 1n,
        status: 1,
        token: addr("aa"),
        resolver: CHAINLINK,
        primary: OTHER,
        contract: CORE,
        makerStake: 1n,
        takerStake: 1n,
        closeTime: 900n,
        expiry: 1_000n,
        finalOutcome: 0,
        termsHash: zeroHash,
        resolverData: encodeChainlinkConfig({
          priceFeed: FEED,
          targetPrice,
          mode: PRICE_MODE.EXPIRY_GTE,
          maxStaleness: 3600n,
          touchChallengeWindow: 0n,
        }),
      };
      reactStateOverrides.queue = [
        "all", // filter
        0, // page
        { bets: 1n, pools: 0n }, // counts
        true, // countsLoaded
        false, // countsError
        [item], // items
        false, // itemsError
        false, // isLoading
        0, // refreshKey
        "core", // jumpKind
        "", // jumpId
        null, // jumpError
        [], // companionItems
        {}, // termsByHash
        undefined, // useCompanionLiveSync syncStatus
        feedMetadata, // feedMetadata
      ];
      try {
        return renderToStaticMarkup(React.createElement(MarketExplorer));
      } finally {
        reactStateOverrides.queue = null;
      }
    };

    const metadata = new Map([
      [`8453:${FEED.toLowerCase()}`, { decimals: 8, description: "ETH / USD" }],
    ]);
    const loaded = renderExplorer(3000_00000000n, metadata);
    const shortFeed = `${FEED.slice(0, 6)}`;
    expect(loaded).toMatch(new RegExp(`${shortFeed}[^<]*\\(ETH / USD\\) at expiry ≥ 3000<`));
    expect(loaded).toMatch(new RegExp(`${shortFeed}[^<]*\\(ETH / USD\\) at expiry &lt; 3000<`));
    expect(loaded).toContain(dict.resolvers.chainlinkPrice.unverifiedFeedBadge);
    const targetPriceLabel = dict.resolvers.chainlinkPrice.targetPriceLabel;
    expect(loaded).not.toContain(`${targetPriceLabel}: `);

    const pending = renderExplorer(3000_00000000n, new Map());
    expect(pending).toContain(`${targetPriceLabel}: 300000000000<`);
    expect(pending).toContain("Outcome 1");
    expect(pending).toContain("Outcome 2");
    expect(renderExplorer(4000_00000000n, new Map())).toContain(
      `${targetPriceLabel}: 400000000000<`,
    );
  });

  describe("R2-3: Companion-only Chainlink rows", () => {
    const TITLE = "R2-3 creator title";
    const terms = { v: 1 as const, title: TITLE };
    const { termsHash } = encodeTermsPayload(terms);
    const resolverConfig = {
      priceFeed: FEED.toLowerCase(),
      targetPrice: "300000000000",
      mode: 0,
      modeName: "EXPIRY_GTE",
      maxStaleness: "3600",
      touchChallengeWindow: "0",
    };

    afterEach(() => {
      mockState.locale = "en";
    });

    /** Renders one row exactly as `GET /v1/markets` serves it, with no RPC rows. */
    function renderCompanionRow(
      overrides: Record<string, unknown>,
      feedMetadata: ReadonlyMap<string, { decimals: number; description: string | null }> = new Map(),
    ): string {
      const companionItems = parseCompanionMarkets(
        {
          ok: true,
          markets: [
            {
              family: "evm",
              chainId: 8453,
              kind: "core",
              contract: CORE.toLowerCase(),
              marketId: "41",
              status: 1,
              maker: OTHER.toLowerCase(),
              token: addr("aa").toLowerCase(),
              resolver: CHAINLINK.toLowerCase(),
              resolverKind: "chainlink",
              resolverConfig,
              makerStake: "1",
              takerStake: "1",
              acceptDeadline: "900",
              expiry: "1000",
              finalOutcome: 0,
              termsHash,
              ...overrides,
            },
          ],
        },
        8453,
      );
      expect(companionItems).toHaveLength(1);
      reactStateOverrides.queue = [
        "all", // filter
        0, // page
        { bets: 0n, pools: 0n }, // counts
        true, // countsLoaded
        false, // countsError
        [], // items
        false, // itemsError
        false, // isLoading
        0, // refreshKey
        "core", // jumpKind
        "", // jumpId
        null, // jumpError
        companionItems, // companionItems
        { [termsHash]: terms }, // termsByHash
        undefined, // useCompanionLiveSync syncStatus
        feedMetadata, // feedMetadata
      ];
      try {
        return renderToStaticMarkup(React.createElement(MarketExplorer));
      } finally {
        reactStateOverrides.queue = null;
      }
    }

    it("shows the protocol threshold from resolverConfig", () => {
      const metadata = new Map([
        [`8453:${FEED.toLowerCase()}`, { decimals: 8, description: "ETH / USD" }],
      ]);
      const html = renderCompanionRow({}, metadata);
      expect(html).toContain("(ETH / USD) at expiry ≥ 3000<");
      expect(html).toContain("(ETH / USD) at expiry &lt; 3000<");
      expect(html).toContain(dict.resolvers.chainlinkPrice.unverifiedFeedBadge);
      expect(html).toContain(TITLE);
    });

    it("localizes the raw target while feed decimals are unknown", () => {
      const labels = new Set<string>();
      for (const { code: locale } of LOCALES) {
        mockState.locale = locale;
        const copy = getDictionary(locale).resolvers.chainlinkPrice;
        labels.add(copy.targetPriceLabel);
        const html = renderCompanionRow({});
        expect(html).toContain(
          `${copy.modes.EXPIRY_GTE} · ${copy.targetPriceLabel}: 300000000000<`,
        );
        expect(html).not.toContain("raw targetPrice");
      }
      expect(labels.size).toBe(LOCALES.length);
    });

    it("hides the creator title until a valid threshold config is known", () => {
      const invalidConfigs = [
        null,
        undefined,
        [],
        { ...resolverConfig, priceFeed: "0x1234" },
        { ...resolverConfig, priceFeed: ZERO },
        { ...resolverConfig, targetPrice: "0" },
        { ...resolverConfig, targetPrice: "-5" },
        { ...resolverConfig, targetPrice: 1.5 },
        { ...resolverConfig, mode: 4 },
        { ...resolverConfig, maxStaleness: "-1" },
        { ...resolverConfig, touchChallengeWindow: null },
      ];
      for (const config of invalidConfigs) {
        const html = renderCompanionRow({ resolverConfig: config });
        expect(html).not.toContain(TITLE);
        expect(html).not.toContain(dict.uiV2.oracleConditionLabel);
        expect(html).toContain(`${dict.core.betIdLabel} #41`);
      }
      // Other resolvers settle on the creator's own proposition.
      const social = renderCompanionRow({
        resolver: SOCIAL.toLowerCase(),
        resolverConfig: { witnesses: [OTHER.toLowerCase()], threshold: 1 },
      });
      expect(social).toContain(TITLE);
    });
  });

  it("U6: cycles eight distinct colors with share tooltips across pool outcomes", () => {
    const html = renderToStaticMarkup(
      React.createElement(OddsSplitBar, {
        totalPool: 100n,
        outcomes: Array.from({ length: 10 }, (_, index) => ({
          index: index + 1,
          label: `Team ${index + 1}`,
          amount: 10n,
        })),
      }),
    );
    const segments = html.match(/<div title="[^"]*"[^>]*>/g) ?? [];
    expect(segments).toHaveLength(10);
    expect(segments[9]).toContain('title="Team 10: 10%"');
    const colors = segments.map((tag) => tag.match(/background-color:([^"]*)"/)?.[1]);
    expect(new Set(colors.slice(0, 8)).size).toBe(8);
    expect(colors[8]).toBe(colors[0]);
    expect(colors[9]).toBe(colors[1]);
  });

  it("U7: keeps a lone post-resolution slip sticky", () => {
    const slipClass = (activeSlip: React.ReactNode): string => {
      const html = renderToStaticMarkup(
        React.createElement(StickyBetSlipLayout, {
          activeSlip,
          main: "MAIN",
          postResolutionSlip: "CLAIM",
        }),
      );
      return html.match(/class="([^"]*)">CLAIM</)?.[1] ?? "";
    };
    expect(slipClass(null)).toContain("lg:sticky lg:top-24");
    expect(slipClass("ACTIVE")).toContain("lg:row-start-2");
    expect(slipClass("ACTIVE")).not.toContain("lg:sticky");
  });

  it("U8: totals the tracked entries in the fourth EVM KPI tile", () => {
    const item = (marketId: string) => ({
      key: marketId,
      kind: "core",
      contract: CORE,
      marketId,
      status: "OPEN",
      action: "",
      amount: "",
      reason: "",
    });
    reactStateOverrides.queue = [
      "indexer", // source
      {
        activePositions: [item("1"), item("2")],
        pendingActions: [item("3")],
        claimablePayouts: [item("4")],
        reclaimableRent: [],
        marketTokens: new Map(),
      },
    ];
    let html: string;
    try {
      html = renderToStaticMarkup(React.createElement(PortfolioDashboard));
    } finally {
      reactStateOverrides.queue = null;
    }
    const tiles = html.match(/<a href="#portfolio-[\s\S]*?<\/a>/g) ?? [];
    expect(tiles).toHaveLength(4);
    expect(tiles[3]).toContain(dict.portfolio.title);
    expect(tiles[3]).toContain(">4<");
    expect(html).not.toContain(dict.uiV2.kpiRentReclaimable);
    expect(html).toContain(dict.portfolio.reclaimableRent);
    expect(countOccurrences(html, `>${dict.portfolio.sourceIndexer}<`)).toBe(1);
  });

  it("R2-4: filters both portfolios by market kind without touching sections or KPIs", () => {
    const pills = [
      dict.uiV2.allMarketsTab,
      dict.nav.core,
      dict.nav.pool,
      dict.order.title,
    ];
    const headings = [
      dict.portfolio.activePositions,
      dict.portfolio.pendingActions,
      dict.portfolio.claimablePayouts,
      dict.portfolio.reclaimableRent,
    ];
    const render = (component: React.ComponentType, queue: unknown[]): string => {
      reactStateOverrides.queue = queue;
      try {
        return renderToStaticMarkup(React.createElement(component));
      } finally {
        reactStateOverrides.queue = null;
      }
    };
    const pressedPill = (html: string) =>
      pills.filter((label) => findButton(html, label).includes('aria-pressed="true"'));
    const expectShell = (html: string, activePill: string) => {
      expect(pressedPill(html)).toEqual([activePill]);
      for (const heading of headings) {
        expect(html).toMatch(new RegExp(`<h2[^>]*>${heading}</h2>`));
      }
      expect(countOccurrences(html, `>${dict.portfolio.sourceIndexer}<`)).toBe(1);
    };

    const evmItem = (kind: string, marketId: string) => ({
      key: `${kind}:${marketId}`,
      kind,
      contract: CORE,
      marketId,
      status: "OPEN",
      action: "",
      amount: "",
      reason: "",
    });
    const evmSnapshot = {
      activePositions: [evmItem("core", "11"), evmItem("pool", "12"), evmItem("order", "13")],
      pendingActions: [],
      claimablePayouts: [],
      reclaimableRent: [],
      marketTokens: new Map(),
    };
    const evmAll = render(PortfolioDashboard, ["indexer", evmSnapshot]);
    expectShell(evmAll, dict.uiV2.allMarketsTab);
    for (const row of ["CORE #11", "POOL #12", "ORDER #13"]) expect(evmAll).toContain(row);

    const evmPool = render(PortfolioDashboard, [
      "indexer", // source
      evmSnapshot, // snapshot
      false, // isLoading
      false, // loadError
      0, // refreshKey
      undefined, // useCompanionLiveSync syncStatus
      "pool", // kindFilter
    ]);
    expectShell(evmPool, dict.nav.pool);
    expect(evmPool).toContain("POOL #12");
    expect(evmPool).not.toContain("CORE #11");
    expect(evmPool).not.toContain("ORDER #13");
    const kpi = (html: string) => html.match(/<a href="#portfolio-[\s\S]*?<\/a>/g);
    expect(kpi(evmPool)).toEqual(kpi(evmAll));

    const solanaItem = (kind: string, market: string) => ({
      key: `${kind}:${market}`,
      kind,
      program: SOLANA_PROGRAM,
      market,
      account: null,
      status: "Open",
      action: "",
      amount: "",
      accountType: "",
      lamports: "",
    });
    const solanaSnapshot = {
      activePositions: [
        solanaItem("core", SOLANA_WALLET_A),
        solanaItem("order", SOLANA_POOL_PDA),
      ],
      pendingActions: [],
      claimablePayouts: [],
      reclaimableRent: [],
    };
    const solanaAll = render(SolanaPortfolioDashboard, ["indexer", solanaSnapshot]);
    expectShell(solanaAll, dict.uiV2.allMarketsTab);
    expect(solanaAll).toContain(`title="${SOLANA_WALLET_A}"`);
    expect(solanaAll).toContain(`title="${SOLANA_POOL_PDA}"`);

    const solanaOrder = render(SolanaPortfolioDashboard, [
      "indexer", // source
      solanaSnapshot, // snapshot
      false, // isLoading
      false, // loadError
      0, // refreshKey
      null, // reclaimingKey
      null, // reclaimError
      null, // reclaimNotice
      "order", // kindFilter
    ]);
    expectShell(solanaOrder, dict.order.title);
    expect(solanaOrder).not.toContain(`title="${SOLANA_WALLET_A}"`);
    expect(solanaOrder).toContain(`title="${SOLANA_POOL_PDA}"`);
    const kpis = (html: string) => html.match(/<dl[\s\S]*?<\/dl>/)?.[0];
    expect(kpis(solanaOrder)).toBe(kpis(solanaAll));
  });

  it("U9: keeps every outcome in oracle previews of pools with more than two outcomes", () => {
    const evmState = { ...createInitialResolverFormState(), kind: "chainlinkPrice" as const };
    const deployment = resolveDeployment(8453, {});
    const evm = (numOutcomes?: number) =>
      describeEvmResolverPreview(evmState, null, 8453, deployment, dict, numOutcomes);
    expect(evm().outcomeLabels).toEqual(["Outcome 1", "Outcome 2"]);
    expect(evm(2).outcomeLabels).toHaveLength(2);
    expect(evm(3).outcomeLabels).toBeNull();

    const solanaState = { ...createInitialSolanaResolverFormState(), resolverKind: "pyth" };
    const unresolved = { ok: false } as Parameters<typeof describeSolanaResolverPreview>[1];
    const solana = (numOutcomes?: number) =>
      describeSolanaResolverPreview(solanaState, unresolved, dict, numOutcomes);
    expect(solana().outcomeLabels).toEqual(["Outcome 1", "Outcome 2"]);
    expect(solana(3).outcomeLabels).toBeNull();
  });
});

describe("UI v2 round-3 convergence regressions", () => {
  const dict = getDictionary("en");
  const TOKEN = addr("aa");
  const ORDER_CONTRACT = addr("ab");
  const WSOL_MINT = "So11111111111111111111111111111111111111112";
  const CHIPS = [dict.uiV2.quickFill25, dict.uiV2.quickFill50, dict.uiV2.quickFillMax];

  beforeEach(() => {
    resetSolanaMock();
    reactStateOverrides.queue = null;
    mockState.locale = "en";
    mockState.account = { address: BETTOR, isConnected: true, chainId: 8453 };
    mockState.chainNow = 500n;
    mockState.publicClient = {};
    mockState.walletClient = {};
    mockState.deploymentOverride.activeChainId = 8453;
    mockState.deploymentOverride.walletChainId = 8453;
    mockState.deploymentOverride.resolvedDeployment = {
      chainId: 8453,
      contracts: {
        core: CORE,
        pool: POOL,
        order: ORDER_CONTRACT,
        socialMultisigResolver: SOCIAL,
        chainlinkPriceResolver: CHAINLINK,
        optimisticBondResolver: addr("99"),
      },
      source: "registry",
      isCustomOverride: false,
    };
    setTokenBalance(500_000_000n);
  });

  afterEach(() => {
    reactStateOverrides.queue = null;
    mockState.supportedUsdc = null;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    forgetSummaryTermsMisses();
  });

  function setTokenBalance(balance: bigint | null) {
    mockState.tokenInfo = {
      token: TOKEN,
      symbol: "USDC",
      decimals: 6,
      balance: balance as bigint,
      allowance: 500_000_000n,
      isLoading: false,
      isError: false,
      refresh: () => {},
    };
  }

  function renderWithState(element: React.ReactElement, queue: unknown[] | null = null): string {
    reactStateOverrides.queue = queue;
    try {
      return renderToStaticMarkup(element);
    } finally {
      reactStateOverrides.queue = null;
    }
  }

  /** The chip group is the only `role="group"` with exactly these three buttons. */
  function chipGroup(html: string): string {
    const group = (html.match(/<div role="group"[^>]*>[\s\S]*?<\/div>/g) ?? []).find((entry) =>
      CHIPS.every((label) => entry.includes(`>${label}</button>`)),
    );
    expect(group, "quick amount chips").toBeDefined();
    return group!;
  }
  const chipsDisabled = (html: string): boolean[] =>
    CHIPS.map((label) => isButtonDisabled(findButton(html, label)));

  function setSolanaMint(mint: string, amounts: bigint[] | null, decimals = 6) {
    solanaMock.state.mintStateOverride = {
      parsedMint: mint,
      mint,
      decimals,
      totalAmount: amounts === null ? null : amounts.reduce((sum, amount) => sum + amount, 0n),
      primaryTokenAccount: null,
      accounts: (amounts ?? []).map((amount, index) => ({
        tokenAccount: index === 0 ? SOLANA_WALLET_A : SOLANA_CREATOR,
        owner: SOLANA_WALLET_B,
        mint,
        amount,
      })),
      isLoading: false,
      error: null,
      refresh: () => {},
    };
  }

  const inlineResolver: ResolverSpec = {
    kind: "SocialMultisigInline",
    config: {
      witnesses: [SOLANA_WITNESS],
      threshold: 1,
      allowEarlyResolve: false,
      forbidStakedWitness: true,
    },
  };

  describe("R3-1: inline rent reclamation trusts only the resolved deployment", () => {
    const LEGACY_PROGRAM = SOLANA_WITNESS;

    /** Renders one Companion rent row; `isImmutable: null` means no report yet. */
    function renderRentRow(params: {
      program: string;
      cluster?: "devnet" | "mainnet-beta";
      immutability?: Partial<MockSolanaImmutability> | null;
    }): string {
      const cluster = params.cluster ?? "devnet";
      const state = solanaMock.state;
      state.activeCluster = cluster;
      state.resolvedSolanaDeployment = Object.assign(
        { ...state.resolvedSolanaDeployment, cluster },
        { legacyProgramIds: [LEGACY_PROGRAM] },
      );
      state.programImmutability = params.immutability
        ? {
            programId: SOLANA_PROGRAM,
            exists: true,
            executable: true,
            owner: BPF_UPGRADEABLE_LOADER_ID,
            programDataAddress: null,
            upgradeAuthority: null,
            isImmutable: true,
            rpcError: null,
            checking: false,
            ...params.immutability,
          }
        : null;
      const snapshot = parseCompanionSolanaSnapshot(
        {
          reclaimableRent: [
            {
              family: "solana",
              cluster,
              programId: params.program,
              kind: "pool",
              marketId: SOLANA_POOL_PDA,
              marketKey: `solana:${params.program}:${SOLANA_POOL_PDA}`,
              address: SOLANA_WALLET_A,
              accountType: "optimistic_state",
              lamports: "2039280",
              mint: SOLANA_MINT,
              proposer: SOLANA_WALLET_B,
            },
          ],
        },
        cluster,
      );
      expect(snapshot.reclaimableRent).toHaveLength(1);
      expect(snapshot.reclaimableRent[0].executable).toBe(true);
      const html = renderWithState(React.createElement(SolanaPortfolioDashboard), [
        "indexer",
        snapshot,
      ]);
      // The row itself always stays reachable through its detail link.
      expect(findButton(html, `title="${params.program}"`)).toContain(
        `title="${SOLANA_POOL_PDA}"`,
      );
      return html;
    }

    const offersReclaim = (html: string): boolean =>
      (html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? []).some((button) =>
        button.endsWith(`>${dict.rentReclaim.action}</button>`),
      );

    it("hides the inline action for a rogue Companion programId", () => {
      expect(offersReclaim(renderRentRow({ program: SOLANA_PROGRAM }))).toBe(true);
      expect(offersReclaim(renderRentRow({ program: LEGACY_PROGRAM }))).toBe(true);
      expect(offersReclaim(renderRentRow({ program: SOLANA_ROGUE_PROGRAM }))).toBe(false);
    });

    it("fails closed on mainnet until the canonical program is proven immutable", () => {
      const mainnet = (
        immutability: Partial<MockSolanaImmutability> | null,
        program = SOLANA_PROGRAM,
      ) => offersReclaim(renderRentRow({ program, cluster: "mainnet-beta", immutability }));
      expect(mainnet({})).toBe(true);
      expect(mainnet(null)).toBe(false);
      expect(mainnet({ checking: true })).toBe(false);
      expect(mainnet({ rpcError: "RPC down" })).toBe(false);
      expect(mainnet({ exists: false })).toBe(false);
      expect(
        mainnet({ isImmutable: false, upgradeAuthority: SOLANA_UPGRADE_AUTHORITY }),
      ).toBe(false);
      // A report about another program proves nothing about this one.
      expect(mainnet({ programId: SOLANA_ROGUE_PROGRAM })).toBe(false);
      expect(mainnet({}, LEGACY_PROGRAM)).toBe(false);
      expect(mainnet({}, SOLANA_ROGUE_PROGRAM)).toBe(false);
    });
  });

  describe("R3-2: transient failures never starve unseen hashes", () => {
    async function runPass(
      terms: ReadonlyArray<{ termsHash: string; payload: string }>,
      respond: (position: number) => Response | Promise<Response>,
      controller = new AbortController(),
    ): Promise<{ requested: number[]; titles: string[] }> {
      const requested: number[] = [];
      const titles: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        const position = terms.findIndex((entry) => url.endsWith(entry.termsHash)) + 1;
        requested.push(position);
        return respond(position);
      });
      await loadSummaryTerms({
        termsHashes: terms.map((entry) => entry.termsHash),
        companionUrl: "http://companion.test",
        signal: controller.signal,
        onTerms: (_hash, envelope) => titles.push(envelope.title),
      });
      return { requested, titles };
    }
    const makeTerms = (label: string, length: number) =>
      Array.from({ length }, (_, index) =>
        encodeTermsPayload({ v: 1, title: `R3-2 ${label} ${index + 1}` }),
      );
    const unavailable = () => new Response("{}", { status: 503 });

    it("requests hash 26 ahead of 25 hashes that keep returning 503", async () => {
      const terms = makeTerms("starved", 26);
      const respond = (position: number) =>
        position === 26 ? Response.json({ payload: terms[25].payload }) : unavailable();
      const first = await runPass(terms, respond);
      expect([...first.requested].sort((a, b) => a - b)).toEqual(
        Array.from({ length: 24 }, (_, index) => index + 1),
      );
      expect(first.titles).toEqual([]);

      const second = await runPass(terms, respond);
      expect(second.requested.slice(0, 2)).toEqual([25, 26]);
      expect(second.requested).toHaveLength(24);
      expect(second.titles).toEqual(["R3-2 starved 26"]);

      // The two hashes left out of the second pass are now the oldest attempts.
      const third = await runPass(terms, respond);
      expect([...third.requested.slice(0, 2)].sort((a, b) => a - b)).toEqual([23, 24]);
    });

    it("retries a single 503 hash on every back-to-back call", async () => {
      const terms = makeTerms("single", 1);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect((await runPass(terms, unavailable)).requested).toEqual([1]);
      }
      const last = await runPass(terms, () => Response.json({ payload: terms[0].payload }));
      expect(last.titles).toEqual(["R3-2 single 1"]);
    });

    it("keeps hashes of an aborted pass unseen", async () => {
      const [aborted, failed] = makeTerms("aborted", 2);
      await runPass([failed], unavailable);
      const controller = new AbortController();
      await runPass(
        [aborted],
        () => {
          controller.abort();
          throw new DOMException("Aborted", "AbortError");
        },
        controller,
      );
      // `failed` was tried first, so only an unrecorded abort can overtake it.
      expect((await runPass([failed, aborted], unavailable)).requested).toEqual([2, 1]);
    });
  });

  describe("R3-3: Solana quick fills", () => {
    function renderOrder(overrides: Partial<OrderAccountData>): string {
      setSolanaMint(SOLANA_MINT, [1_000n]);
      const initialOrder: OrderAccountData = {
        bump: 255,
        authBump: 254,
        vaultBump: 253,
        status: "Open",
        finalOutcome: "Void",
        makerClaimed: false,
        unmatchedWithdrawn: false,
        fillerCount: 0,
        orderSeed: 1n,
        createdSlot: 1n,
        createdAt: SOLANA_SSR_NOW - 10n,
        maker: SOLANA_MAKER,
        mint: SOLANA_MINT,
        vault: SOLANA_WALLET_A,
        gateSigner: SYS_PROGRAM_ID,
        totalMakerStake: 100n,
        totalTakerStake: 100n,
        filledTakerStake: 0n,
        matchedMakerStake: 0n,
        claimedFillerStake: 0n,
        minFillAmount: 0n,
        maxFillPerUser: 0n,
        fillCloseTime: SOLANA_SSR_NOW + 10n,
        expiry: SOLANA_SSR_NOW + 20n,
        resolveDeadline: SOLANA_SSR_NOW + 30n,
        termsHash: zeroHash,
        resolver: inlineResolver,
        ...overrides,
      };
      return renderWithState(
        React.createElement(SolanaOrderDetail, {
          market: {
            family: "solana",
            cluster: "devnet",
            kind: "order",
            program: SOLANA_PROGRAM,
            market: SOLANA_POOL_PDA,
          },
          initialOrder,
          initialFill: null,
        }),
      );
    }

    it("disables shares below the minimum fill instead of raising them", () => {
      expect(chipsDisabled(renderOrder({}))).toEqual([false, false, false]);
      expect(chipsDisabled(renderOrder({ minFillAmount: 40n }))).toEqual([true, false, false]);
      expect(chipsDisabled(renderOrder({ minFillAmount: 60n }))).toEqual([true, true, false]);
      // A per-user cap below the minimum fill leaves nothing to fill.
      expect(
        chipsDisabled(renderOrder({ minFillAmount: 60n, maxFillPerUser: 50n })),
      ).toEqual([true, true, true]);
      // 25 * 2 / 100 matches no maker unit.
      expect(chipsDisabled(renderOrder({ totalMakerStake: 2n }))).toEqual([true, false, false]);
    });
  });

  describe("R3-4: 1v1 Core pots follow the escrowed stakes", () => {
    const EVM_POTS = [
      [1, "100 / 150 USDC"],
      [2, "150 USDC"],
      [3, "0 USDC"],
      [4, "150 USDC"],
    ] as const;
    const SOLANA_POTS = [
      ["Open", "100 / 150 USDC"],
      ["Locked", "150 USDC"],
      ["Cancelled", "0 USDC"],
      ["Resolved", "150 USDC"],
    ] as const;
    /** Text of the element that follows the "Total pot" label, tags removed. */
    const potsIn = (html: string): string[] =>
      html
        .split(dict.uiV2.totalPotLabel)
        .slice(1)
        .map((rest) => rest.replace(/<[^>]*>/g, "\n").trim().split("\n")[0]);

    it.each(EVM_POTS)("EVM explorer and detail, status %i", (status, pot) => {
      const row = {
        chainId: 8453,
        kind: "core",
        id: 41n,
        status,
        token: TOKEN,
        resolver: SOCIAL,
        primary: OTHER,
        contract: CORE,
        makerStake: 100_000_000n,
        takerStake: 50_000_000n,
        closeTime: 900n,
        expiry: 1_000n,
        finalOutcome: 0,
      };
      mockState.supportedUsdc = TOKEN;
      const explorer = renderWithState(React.createElement(MarketExplorer), [
        "all", // filter
        0, // page
        { bets: 1n, pools: 0n }, // counts
        true, // countsLoaded
        false, // countsError
        [row], // items
      ]);
      expect(potsIn(explorer)).toEqual([pot]);

      mockState.coreBet = {
        bet: {
          maker: OTHER,
          taker: zeroAddress,
          token: TOKEN,
          resolver: SOCIAL,
          makerStake: 100_000_000n,
          takerStake: 50_000_000n,
          acceptDeadline: 900n,
          lockedAt: 0n,
          expiry: 1_000n,
          resolveDeadline: 2_000n,
          status,
          finalOutcome: 0,
          termsHash: zeroHash,
          resolverData: encodeMultisigConfig({
            witnesses: [OTHER],
            threshold: 1,
            allowEarlyResolve: false,
            forbidStakedWitness: true,
          }),
        },
        isLoading: false,
        isError: false,
        refresh: () => {},
      };
      const detail = renderWithState(
        React.createElement(CoreBetDetail, {
          market: { chainId: 8453, kind: "core", contract: CORE, id: 41n },
        }),
      );
      expect(potsIn(detail)).toEqual([pot]);
    });

    it.each(SOLANA_POTS)("Solana explorer and detail, status %s", (status, pot) => {
      setSolanaMint(SOLANA_MINT, null);
      const stakes = { makerStake: 100_000_000n, takerStake: 50_000_000n };
      const explorer = renderWithState(React.createElement(SolanaMarketExplorer), [
        "all", // filter
        [
          {
            kind: "core",
            address: SOLANA_POOL_PDA,
            status,
            mint: SOLANA_MINT,
            primary: SOLANA_MAKER,
            createdSlot: 1n,
            createdAt: 1n,
            ...stakes,
          },
        ],
      ]);
      expect(potsIn(explorer)).toEqual([pot]);

      const initialBet: BetAccountData = {
        bump: 255,
        authBump: 254,
        vaultBump: 253,
        status,
        finalOutcome: "Void",
        makerClaimed: false,
        takerClaimed: false,
        betSeed: 1n,
        createdSlot: 1n,
        createdAt: SOLANA_SSR_NOW - 10n,
        maker: SOLANA_MAKER,
        taker: SYS_PROGRAM_ID,
        mint: SOLANA_MINT,
        vault: SOLANA_WALLET_A,
        ...stakes,
        acceptDeadline: SOLANA_SSR_NOW + 10n,
        lockedAt: 0n,
        expiry: SOLANA_SSR_NOW + 20n,
        resolveDeadline: SOLANA_SSR_NOW + 30n,
        termsHash: zeroHash,
        makerMutualOutcome: 255,
        makerMutualDeadline: 0n,
        takerMutualOutcome: 255,
        takerMutualDeadline: 0n,
        resolver: inlineResolver,
      };
      const pots = potsIn(
        renderWithState(
          React.createElement(SolanaCoreBetDetail, {
            market: {
              family: "solana",
              cluster: "devnet",
              kind: "core",
              program: SOLANA_PROGRAM,
              market: SOLANA_POOL_PDA,
            },
            initialBet,
          }),
        ),
      );
      // The hero and, while the slip is shown, its summary row agree.
      expect(pots).toEqual(status === "Open" || status === "Locked" ? [pot, pot] : [pot]);
    });
  });

  describe("R3-5: pool quick stakes", () => {
    it("derives the budget from the balance and the remaining user limit", () => {
      const budget = (balance: bigint | null, maxStakePerUser = 0n, userTotalStake = 0n) =>
        computePoolStakeBudget({ balance, maxStakePerUser, userTotalStake });
      expect(budget(100n)).toBe(100n);
      expect(budget(100n, 80n, 30n)).toBe(50n);
      expect(budget(40n, 80n, 30n)).toBe(40n);
      expect(budget(null, 80n, 30n)).toBe(50n);
      expect(budget(100n, 80n, 90n)).toBe(0n);
      expect(budget(null)).toBe(0n);
    });

    function renderEvmPool(maxStakePerUser: bigint, queue: unknown[] | null = null): string {
      mockState.poolData = {
        pool: {
          creator: OTHER,
          token: TOKEN,
          resolver: SOCIAL,
          gateSigner: ZERO,
          bettingCloseTime: 900n,
          expiry: 1_000n,
          resolveDeadline: 2_000n,
          numOutcomes: 2,
          activeOutcomesCount: 2,
          finalOutcome: 0,
          status: 1,
          maxStakePerUser,
          totalPool: 100n,
          termsHash: zeroHash,
          resolverData: encodeMultisigConfig({
            witnesses: [OTHER],
            threshold: 1,
            allowEarlyResolve: false,
            forbidStakedWitness: true,
          }),
        },
        outcomePools: [50n, 50n],
        userStakes: [30n, 0n],
        userTotalStake: 30n,
        claimed: false,
        isLoading: false,
        isError: false,
        refresh: () => {},
      };
      return renderWithState(
        React.createElement(PoolDetail, {
          market: { chainId: 8453, kind: "pool", contract: POOL, id: 9n },
        }),
        queue,
      );
    }

    function renderSolanaPool(params: {
      mint?: string;
      maxStakePerUser?: bigint;
      queue?: unknown[];
    }): string {
      const pad = (values: bigint[]) => Array.from({ length: 32 }, (_, i) => values[i] ?? 0n);
      const initialPool: PoolAccountData = {
        bump: 255,
        authBump: 254,
        vaultBump: 253,
        status: "Open",
        numOutcomes: 2,
        activeOutcomesCount: 2,
        finalOutcome: 0,
        poolSeed: 7n,
        createdSlot: 1n,
        createdAt: SOLANA_SSR_NOW - 10n,
        creator: SOLANA_CREATOR,
        mint: params.mint ?? SOLANA_MINT,
        vault: SOLANA_WALLET_A,
        gateSigner: SYS_PROGRAM_ID,
        bettingCloseTime: SOLANA_SSR_NOW + 10n,
        expiry: SOLANA_SSR_NOW + 20n,
        resolveDeadline: SOLANA_SSR_NOW + 30n,
        maxStakePerUser: params.maxStakePerUser ?? 0n,
        totalPool: 100n,
        outcomePools: pad([50n, 50n]),
        termsHash: zeroHash,
        resolver: inlineResolver,
      };
      const initialPosition: PoolPositionAccountData = {
        bump: 255,
        claimed: false,
        pool: SOLANA_POOL_PDA,
        bettor: SOLANA_WALLET_B,
        totalStake: 30n,
        outcomeStakes: pad([30n]),
      };
      return renderWithState(
        React.createElement(SolanaPoolDetail, {
          market: {
            family: "solana",
            cluster: "devnet",
            kind: "pool",
            program: SOLANA_PROGRAM,
            market: SOLANA_POOL_PDA,
          },
          initialPool,
          initialPosition,
        }),
        params.queue ?? null,
      );
    }

    /** Clicks every chip of `render` and returns the amounts written to the input. */
    function clickChips(render: () => string): unknown[] {
      const written: unknown[] = [];
      const createElement = vi.spyOn(React, "createElement");
      try {
        render();
        for (const [type, props, ...children] of createElement.mock.calls as unknown as Array<
          [unknown, { onClick?: () => void; children?: unknown } | null, ...unknown[]]
        >) {
          const label = children.length > 0 ? children[0] : props?.children;
          if (type !== "button" || !CHIPS.includes(label as string)) continue;
          reactStateOverrides.onSet = (value) => written.push(value);
          props?.onClick?.();
          reactStateOverrides.onSet = null;
        }
      } finally {
        reactStateOverrides.onSet = null;
        createElement.mockRestore();
      }
      return written;
    }

    it("renders EVM chips from the token balance and the user limit", () => {
      expect(chipsDisabled(chipGroup(renderEvmPool(0n)))).toEqual([false, false, false]);
      expect(clickChips(() => renderEvmPool(0n))).toEqual(["125", "250", "500"]);
      expect(clickChips(() => renderEvmPool(200_000_030n))).toEqual(["50", "100", "200"]);

      setTokenBalance(null);
      expect(chipsDisabled(renderEvmPool(0n))).toEqual([true, true, true]);
      expect(clickChips(() => renderEvmPool(200_000_030n))).toEqual(["50", "100", "200"]);
      expect(chipsDisabled(renderEvmPool(30n))).toEqual([true, true, true]);

      setTokenBalance(500_000_000n);
      mockState.chainNow = 900n;
      expect(chipsDisabled(renderEvmPool(0n))).toEqual([true, true, true]);
    });

    it("renders Solana chips from one token account and the user limit", () => {
      setSolanaMint(SOLANA_MINT, [300_000_000n, 400_000_000n]);
      expect(chipsDisabled(chipGroup(renderSolanaPool({})))).toEqual([false, false, false]);
      // Both accounts hold 700 in total, but a stake is funded by one of them.
      expect(clickChips(() => renderSolanaPool({}))).toEqual(["100", "200", "400"]);
      expect(clickChips(() => renderSolanaPool({ maxStakePerUser: 200_000_030n }))).toEqual([
        "50",
        "100",
        "200",
      ]);

      setSolanaMint(SOLANA_MINT, null);
      expect(chipsDisabled(renderSolanaPool({}))).toEqual([true, true, true]);
      expect(chipsDisabled(renderSolanaPool({ maxStakePerUser: 1_030n }))).toEqual([
        false,
        false,
        false,
      ]);

      // Native staking is on by default and the wSOL balance says nothing about SOL.
      setSolanaMint(WSOL_MINT, [5_000_000_000n], 9);
      expect(chipsDisabled(renderSolanaPool({ mint: WSOL_MINT }))).toEqual([true, true, true]);
    });

    it("keeps the positional state slots of both pool details", () => {
      const amountInput = (html: string, label: string) =>
        inputValue(html.slice(html.indexOf(label)).match(/<input\b[^>]*>/)?.[0] ?? "");
      const evm = renderEvmPool(0n, [
        null, // cachedPayload
        "", // userPayload
        false, // customResolverAck
        false, // unverifiedContractAck
        false, // unverifiedFeedAck
        null, // pendingAction
        null, // actionError
        null, // actionSuccess
        2, // selectedOutcome
        "12.5", // betAmountInput
      ]);
      expect(amountInput(evm, `>${dict.pool.betAmountLabel}<`)).toBe("12.5");

      setSolanaMint(SOLANA_MINT, [400_000_000n]);
      const solana = renderSolanaPool({
        queue: [
          undefined, // pool
          undefined, // position
          false, // isLoading
          null, // fetchError
          0, // refreshNonce
          false, // unverifiedProgramAck
          false, // upgradeableProgramAck
          false, // unverifiedPythAck
          null, // cachedPayload
          "", // userPayload
          2, // selectedOutcome
          "12.5", // betAmountInput
        ],
      });
      expect(amountInput(solana, `>${dict.solana.poolDetail.betAmountLabel}<`)).toBe("12.5");
    });
  });

  describe("R3-6: order draft previews and publish notices", () => {
    const inlineResolverState = {
      ...createInitialSolanaResolverFormState(),
      kind: "inline",
      witnesses: [SOLANA_WITNESS],
      threshold: 1,
    };

    it("shows an unmatched pot and no fill progress on order drafts", () => {
      const evm = renderWithState(React.createElement(OrderDesk), [TOKEN, "100", "50"]);
      setSolanaMint(SOLANA_MINT, null);
      const solana = renderWithState(React.createElement(SolanaOrderDesk), [
        SOLANA_MINT, // mintInput
        "1", // orderSeedInput
        "", // gateSignerInput
        "100", // totalMakerStakeInput
        "50", // totalTakerStakeInput
      ]);
      for (const html of [evm, solana]) {
        expect(html).toContain(dict.uiV2.totalPotLabel);
        expect(html).not.toContain(dict.uiV2.fillProgressLabel);
        // Card and readout agree.
        expect(html.split("0 / 150 USDC")).toHaveLength(3);
      }
    });

    const NOTICE = "R3-6 publish notice";
    const RECEIPT_TERMS = encodeTermsPayload({ v: 1, title: "R3-6 created" });
    const created = {
      ref: { chainId: 8453, kind: "core", contract: CORE, id: 1n },
      query: "?view=core",
      payload: RECEIPT_TERMS.payload,
      termsHash: RECEIPT_TERMS.termsHash,
      cid: "cid",
      betId: 1n,
      poolId: 1n,
      orderId: 1n,
      betPda: SOLANA_POOL_PDA,
      vaultPda: SOLANA_WALLET_A,
      orderPda: SOLANA_POOL_PDA,
      orderAuthPda: SOLANA_WALLET_A,
      orderVaultPda: SOLANA_CREATOR,
      program: SOLANA_PROGRAM,
      market: SOLANA_POOL_PDA,
    };
    /** `[component, title slot, created slot, notice slot, resolver slot]`. */
    const DESKS: Array<[string, React.ComponentType, number, number, number, number | null]> = [
      ["CoreDesk", CoreDesk, 8, 14, 17, null],
      ["PoolDesk", PoolDesk, 7, 13, 15, null],
      ["OrderDesk", OrderDesk, 9, 17, 20, null],
      ["SolanaCoreDesk", SolanaCoreDesk, 8, 18, 21, 12],
      ["SolanaPoolDesk", SolanaPoolDesk, 9, 17, 19, 11],
      ["SolanaOrderDesk", SolanaOrderDesk, 10, 20, 23, 14],
    ];

    it.each(DESKS)(
      "%s scopes the publish notice to the published hash",
      async (name, component, titleSlot, createdSlot, noticeSlot, resolverSlot) => {
        vi.stubEnv("NEXT_PUBLIC_OPENBET_COMPANION_URL", "http://companion.test");
        setSolanaMint(SOLANA_MINT, null);
        let ok = true;
        const published: string[] = [];
        vi.stubGlobal("fetch", async (url: string) => {
          published.push(url.slice(url.lastIndexOf("/") + 1));
          return new Response("{}", { status: ok ? 200 : 503 });
        });
        // Refs survive from render to render exactly like in a mounted desk.
        const refs: Array<{ current: unknown }> = [];

        type Publish = { onPublish: () => void; message: string | null };
        const render = (title: string): { receipt: Publish; draft: Publish } => {
          const queue: unknown[] = Array.from({ length: noticeSlot + 1 }, () => undefined);
          queue[titleSlot] = title;
          queue[createdSlot] = created;
          queue[noticeSlot] = NOTICE;
          if (resolverSlot !== null) queue[resolverSlot] = inlineResolverState;
          if (name === "PoolDesk") queue[0] = ["Yes", "No"];
          if (name === "SolanaPoolDesk") queue[3] = ["Yes", "No"];
          if (name === "OrderDesk") queue.splice(11, 2, "Yes", "No");
          reactStateOverrides.refs = refs;
          reactStateOverrides.refCursor = 0;
          const createElement = vi.spyOn(React, "createElement");
          try {
            const html = renderWithState(React.createElement(component), queue);
            const calls = createElement.mock.calls as unknown as Array<
              [unknown, Record<string, unknown>]
            >;
            const receipt = calls.find(([type]) => type === CreationReceipt)?.[1].publish as Publish;
            // The receipt renders its own row, so the draft row is matched by handler.
            const draft = calls.find(
              ([type, props]) =>
                type === CompanionPublishRow && props.onPublish !== receipt.onPublish,
            )?.[1] as unknown as Publish;
            expect(draft, "draft publish row").toBeDefined();
            const shown = [receipt, draft].filter((row) => row.message === NOTICE).length;
            expect(html.split(NOTICE)).toHaveLength(shown + 1);
            return { receipt, draft };
          } finally {
            createElement.mockRestore();
            reactStateOverrides.refs = null;
          }
        };
        const messages = (title: string) => {
          const { receipt, draft } = render(title);
          return [receipt.message, draft.message];
        };
        const publish = async (row: Publish) => {
          row.onPublish();
          await vi.waitFor(() => expect(published.length).toBe(expectedPublishes));
          await new Promise((resolve) => setTimeout(resolve, 0));
        };
        let expectedPublishes = 0;

        expect(messages("Draft A")).toEqual([null, null]);

        expectedPublishes = 1;
        await publish(render("Draft A").receipt);
        expect(published[0]).toBe(RECEIPT_TERMS.termsHash);
        expect(messages("Draft A")).toEqual([NOTICE, null]);

        expectedPublishes = 2;
        await publish(render("Draft A").draft);
        expect(published[1]).not.toBe(RECEIPT_TERMS.termsHash);
        expect(messages("Draft A")).toEqual([null, NOTICE]);
        // Editing the draft changes its hash, so it is unpublished again.
        expect(messages("Draft B")).toEqual([null, null]);
        expect(messages("Draft A")).toEqual([null, NOTICE]);

        ok = false;
        expectedPublishes = 3;
        await publish(render("Draft A").receipt);
        // Solana desks report failures through the notice; EVM desks have an error slot.
        expect(messages("Draft A")).toEqual(
          name.startsWith("Solana") ? [NOTICE, null] : [null, NOTICE],
        );
      },
    );
  });
});
