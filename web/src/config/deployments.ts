import { getAddress, isAddress, zeroAddress } from "viem";

import deploymentsJson from "./deployments.json";
import { readPublicEnv, type EnvRecord } from "./env";

export interface ChainContracts {
  core: `0x${string}`;
  pool: `0x${string}`;
  socialMultisigResolver: `0x${string}`;
  chainlinkPriceResolver: `0x${string}`;
  /** Optional v1.1 OptimisticBondResolver slot; v1.0 fixtures omit it. */
  optimisticBondResolver?: `0x${string}`;
  /** Optional v1.2 OpenBetOrder slot; v1.0/v1.1 fixtures omit it. */
  order?: `0x${string}`;
  /** Optional v1.2 OpenBetNativeRouter slot; v1.0/v1.1 fixtures omit it. */
  nativeRouter?: `0x${string}`;
  /**
   * Template-literal index signature kept so callers that accept
   * `optimistic${string}` fields remain assignable from the four canonical v1
   * addresses without forcing every later extension key.
   */
  [key: `optimistic${string}`]: `0x${string}` | undefined;
}

export interface DeploymentSamples {
  usdc?: `0x${string}`;
  usdt?: `0x${string}`;
  weth?: `0x${string}`;
  weth9?: `0x${string}`;
  ethUsdFeed?: `0x${string}`;
}

export type DeploymentSource = "runtime-override" | "env" | "registry" | "unconfigured";

export interface ResolvedDeployment {
  chainId: number;
  contracts: ChainContracts | null;
  samples?: {
    usdc?: `0x${string}`;
    usdt?: `0x${string}`;
    weth?: `0x${string}`;
    weth9?: `0x${string}`;
    ethUsdFeed?: `0x${string}`;
  };
  source: DeploymentSource;
  isCustomOverride: boolean;
}

/**
 * Shape of one chain entry in `deployments.json`. The resolver accepts either
 * a nested `{ contracts, samples }` entry or flat contract keys so deployment
 * sync scripts can populate either layout.
 */
export interface DeploymentRegistryEntry {
  chainId?: number;
  contracts?: Partial<Record<keyof ChainContracts, string>>;
  samples?: DeploymentSamples;
  core?: string;
  pool?: string;
  socialMultisigResolver?: string;
  chainlinkPriceResolver?: string;
  optimisticBondResolver?: string;
  order?: string;
  nativeRouter?: string;
}

export type DeploymentRegistry = Readonly<Record<string, DeploymentRegistryEntry | undefined>>;

export type RuntimeDeploymentOverrides = Readonly<
  Record<string | number, Partial<ChainContracts> | undefined>
>;

export type ResolverClassification =
  | "social-multisig"
  | "chainlink-price"
  | "optimistic-bond"
  | "custom-unknown";

const DEPLOYMENT_REGISTRY = deploymentsJson as DeploymentRegistry;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates an address string and returns its EIP-55 checksummed form. Lowercase
 * input is accepted; mixed-case input must already carry a valid checksum.
 */
function parseNonZeroAddress(value: unknown): `0x${string}` | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === zeroAddress) return null;
  if (!isAddress(trimmed)) return null;
  try {
    const checksummed = getAddress(trimmed);
    return checksummed === zeroAddress ? null : checksummed;
  } catch {
    return null;
  }
}

function parseContracts(value: unknown): ChainContracts | null {
  if (!isRecord(value)) return null;
  const core = parseNonZeroAddress(value.core);
  const pool = parseNonZeroAddress(value.pool);
  const socialMultisigResolver = parseNonZeroAddress(value.socialMultisigResolver);
  const chainlinkPriceResolver = parseNonZeroAddress(value.chainlinkPriceResolver);
  if (!core || !pool || !socialMultisigResolver || !chainlinkPriceResolver) return null;

  // Optional v1.1/v1.2 slots remain absent for v1.0 fixtures and overrides.
  // When a non-empty value is supplied it must be a valid non-zero address;
  // malformed values fail closed instead of silently dropping them.
  const optional = (raw: unknown): { ok: boolean; address?: `0x${string}` } => {
    if (raw === undefined || raw === null) return { ok: true };
    if (typeof raw !== "string") return { ok: false };
    if (raw.trim() === "") return { ok: true };
    const parsed = parseNonZeroAddress(raw);
    return parsed ? { ok: true, address: parsed } : { ok: false };
  };
  const optimisticBondResolver = optional(value.optimisticBondResolver);
  const order = optional(value.order);
  const nativeRouter = optional(value.nativeRouter);
  if (!optimisticBondResolver.ok || !order.ok || !nativeRouter.ok) return null;

  return {
    core,
    pool,
    socialMultisigResolver,
    chainlinkPriceResolver,
    ...(optimisticBondResolver.address
      ? { optimisticBondResolver: optimisticBondResolver.address }
      : {}),
    ...(order.address ? { order: order.address } : {}),
    ...(nativeRouter.address ? { nativeRouter: nativeRouter.address } : {}),
  };
}

function parseSamples(value: unknown): DeploymentSamples | undefined {
  if (!isRecord(value)) return undefined;
  const samples: DeploymentSamples = {};
  const usdc = parseNonZeroAddress(value.usdc);
  const usdt = parseNonZeroAddress(value.usdt);
  const weth = parseNonZeroAddress(value.weth);
  const weth9 = parseNonZeroAddress(value.weth9);
  const ethUsdFeed = parseNonZeroAddress(value.ethUsdFeed);
  if (usdc) samples.usdc = usdc;
  if (usdt) samples.usdt = usdt;
  if (weth) samples.weth = weth;
  if (weth9) samples.weth9 = weth9;
  if (ethUsdFeed) samples.ethUsdFeed = ethUsdFeed;
  return Object.keys(samples).length > 0 ? samples : undefined;
}

function parseEnvContracts(env: EnvRecord): ChainContracts | null {
  return parseContracts({
    core: env.NEXT_PUBLIC_OPENBET_CORE_ADDRESS,
    pool: env.NEXT_PUBLIC_OPENBET_POOL_ADDRESS,
    socialMultisigResolver: env.NEXT_PUBLIC_OPENBET_MULTISIG_RESOLVER_ADDRESS,
    chainlinkPriceResolver: env.NEXT_PUBLIC_OPENBET_CHAINLINK_RESOLVER_ADDRESS,
    optimisticBondResolver: env.NEXT_PUBLIC_OPENBET_OPTIMISTIC_RESOLVER_ADDRESS,
    order: env.NEXT_PUBLIC_OPENBET_ORDER_ADDRESS,
    nativeRouter: env.NEXT_PUBLIC_OPENBET_NATIVE_ROUTER_ADDRESS,
  });
}

function envMatchesChain(env: EnvRecord, chainId: number): boolean {
  const raw = env.NEXT_PUBLIC_OPENBET_CHAIN_ID?.trim();
  if (!raw || !/^\d+$/.test(raw)) return false;
  return Number(raw) === chainId;
}

/**
 * Resolves deployment addresses for `chainId` with deterministic precedence:
 *   1. explicit per-chain runtime override (flagged as a custom override),
 *   2. NEXT_PUBLIC_OPENBET_* env addresses ONLY when NEXT_PUBLIC_OPENBET_CHAIN_ID
 *      matches `chainId` (otherwise Chain A's env values would leak to Chain B),
 *   3. the checked-in deployment registry,
 *   4. unconfigured.
 */
export function resolveDeployment(
  chainId: number,
  runtimeOverrides: RuntimeDeploymentOverrides = {},
  env: EnvRecord = readPublicEnv(),
  registry: DeploymentRegistry = DEPLOYMENT_REGISTRY,
): ResolvedDeployment {
  const override = runtimeOverrides[chainId];
  const overrideContracts = parseContracts(override);
  if (overrideContracts) {
    return {
      chainId,
      contracts: overrideContracts,
      source: "runtime-override",
      isCustomOverride: true,
    };
  }

  if (envMatchesChain(env, chainId)) {
    const envContracts = parseEnvContracts(env);
    if (envContracts) {
      return {
        chainId,
        contracts: envContracts,
        source: "env",
        isCustomOverride: false,
      };
    }
  }

  const entry = registry[String(chainId)];
  if (isRecord(entry)) {
    const contractsSource = isRecord(entry.contracts) ? entry.contracts : entry;
    const registryContracts = parseContracts(contractsSource);
    if (registryContracts) {
      const samples = parseSamples(entry.samples);
      return {
        chainId,
        contracts: registryContracts,
        ...(samples ? { samples } : {}),
        source: "registry",
        isCustomOverride: false,
      };
    }
  }

  return {
    chainId,
    contracts: null,
    source: "unconfigured",
    isCustomOverride: false,
  };
}

/**
 * Identifies whether a resolver address is one of the two canonical v1
 * resolvers for the resolved deployment. Any other address (including a
 * lookalike) is treated as an unverified custom resolver.
 */
export function classifyResolver(
  resolverAddress: string | null | undefined,
  resolvedDeployment: ResolvedDeployment,
): ResolverClassification {
  const contracts = resolvedDeployment.contracts;
  if (!contracts || typeof resolverAddress !== "string") return "custom-unknown";

  const candidate = resolverAddress.trim().toLowerCase();
  if (!candidate) return "custom-unknown";
  if (candidate === contracts.socialMultisigResolver.toLowerCase()) return "social-multisig";
  if (candidate === contracts.chainlinkPriceResolver.toLowerCase()) return "chainlink-price";
  if (
    contracts.optimisticBondResolver &&
    candidate === contracts.optimisticBondResolver.toLowerCase()
  ) {
    return "optimistic-bond";
  }
  return "custom-unknown";
}

export type MarketContractVerification = "canonical" | "custom-override" | "unverified-contract";

/**
 * Verifies that a URL-supplied market contract address matches the resolved
 * deployment for that chain. Marking mismatches as unverified defeats
 * `?contract=<FakeDrainer>` UI spoofing.
 */
export function verifyMarketContract(
  kind: "core" | "pool" | "order",
  marketContract: string | null | undefined,
  resolvedDeployment: ResolvedDeployment,
): MarketContractVerification {
  const contracts = resolvedDeployment.contracts;
  if (!contracts || typeof marketContract !== "string") return "unverified-contract";

  const candidate = marketContract.trim().toLowerCase();
  const expected = contracts[kind];
  if (!candidate || !expected) return "unverified-contract";
  if (candidate !== expected.toLowerCase()) return "unverified-contract";
  return resolvedDeployment.isCustomOverride ? "custom-override" : "canonical";
}

export interface KnownPriceFeedEntry {
  address: `0x${string}`;
  pair: string;
}

export interface PriceFeedClassification {
  verified: boolean;
  pair: string | null;
  source: "official" | "deployment-sample" | "unverified";
}

export const KNOWN_CHAINLINK_PRICE_FEEDS: Readonly<Record<number, readonly KnownPriceFeedEntry[]>> = {
  1: [
    { address: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", pair: "ETH / USD" },
    { address: "0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c", pair: "BTC / USD" },
  ],
  8453: [
    { address: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70", pair: "ETH / USD" },
    { address: "0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F", pair: "BTC / USD" },
  ],
  42161: [
    { address: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612", pair: "ETH / USD" },
    { address: "0x6ce185860a4963106506C203335A2910413708e9", pair: "BTC / USD" },
  ],
  10: [
    { address: "0x13e3Ee699D1909E989722E753853AE30b17e08c5", pair: "ETH / USD" },
    { address: "0xD702DD976Fb76Fffc2D3963D037dfDae5b04E593", pair: "BTC / USD" },
  ],
  84532: [
    { address: "0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1", pair: "ETH / USD" },
    { address: "0x0FB99723Aee6f420beAD13e6bBB79b7E6F034298", pair: "BTC / USD" },
  ],
  421614: [
    { address: "0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165", pair: "ETH / USD" },
    { address: "0x56a43EB56Da12C0dc1D972ACb089c06a5dEF8e69", pair: "BTC / USD" },
  ],
  11155420: [
    { address: "0x61Ec26aA57019C486B10502285c5A3D4A4750AD7", pair: "ETH / USD" },
    { address: "0x31997222792d34A62135a8Cb25769000E755928c", pair: "BTC / USD" },
  ],
  11155111: [
    { address: "0x694AA1769357215DE4FAC081bf1f309aDC325306", pair: "ETH / USD" },
    { address: "0x1b44F3514812d835EB1BDB0acB33d3fA3351Ee43", pair: "BTC / USD" },
  ],
};

/**
 * Classifies a Chainlink price feed address as a curated official feed, the
 * checked-in deployment's local sample feed, or an unverified custom feed.
 */
export function classifyPriceFeed(
  chainId: number,
  feedAddress: string | null | undefined,
  resolvedDeployment?: ResolvedDeployment,
): PriceFeedClassification {
  if (typeof feedAddress !== "string") {
    return { verified: false, pair: null, source: "unverified" };
  }
  const candidate = feedAddress.trim().toLowerCase();
  if (!candidate) {
    return { verified: false, pair: null, source: "unverified" };
  }

  if (
    resolvedDeployment &&
    resolvedDeployment.chainId === chainId &&
    !resolvedDeployment.isCustomOverride &&
    typeof resolvedDeployment.samples?.ethUsdFeed === "string" &&
    resolvedDeployment.samples.ethUsdFeed.toLowerCase() === candidate
  ) {
    return { verified: true, pair: "ETH / USD", source: "deployment-sample" };
  }

  const officialEntries = KNOWN_CHAINLINK_PRICE_FEEDS[chainId] ?? [];
  const official = officialEntries.find((entry) => entry.address.toLowerCase() === candidate);
  if (official) {
    return { verified: true, pair: official.pair, source: "official" };
  }

  return { verified: false, pair: null, source: "unverified" };
}
