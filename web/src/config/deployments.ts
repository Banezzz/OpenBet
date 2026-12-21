import { getAddress, isAddress, zeroAddress } from "viem";

import deploymentsJson from "./deployments.json";
import { readPublicEnv, type EnvRecord } from "./env";

export interface ChainContracts {
  core: `0x${string}`;
  pool: `0x${string}`;
  socialMultisigResolver: `0x${string}`;
  chainlinkPriceResolver: `0x${string}`;
}

export interface DeploymentSamples {
  usdc?: `0x${string}`;
  weth?: `0x${string}`;
  ethUsdFeed?: `0x${string}`;
}

export type DeploymentSource = "runtime-override" | "env" | "registry" | "unconfigured";

export interface ResolvedDeployment {
  chainId: number;
  contracts: ChainContracts | null;
  samples?: { usdc?: `0x${string}`; weth?: `0x${string}`; ethUsdFeed?: `0x${string}` };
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
}

export type DeploymentRegistry = Readonly<Record<string, DeploymentRegistryEntry | undefined>>;

export type RuntimeDeploymentOverrides = Readonly<
  Record<string | number, Partial<ChainContracts> | undefined>
>;

export type ResolverClassification = "social-multisig" | "chainlink-price" | "custom-unknown";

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
  return { core, pool, socialMultisigResolver, chainlinkPriceResolver };
}

function parseSamples(value: unknown): DeploymentSamples | undefined {
  if (!isRecord(value)) return undefined;
  const samples: DeploymentSamples = {};
  const usdc = parseNonZeroAddress(value.usdc);
  const weth = parseNonZeroAddress(value.weth);
  const ethUsdFeed = parseNonZeroAddress(value.ethUsdFeed);
  if (usdc) samples.usdc = usdc;
  if (weth) samples.weth = weth;
  if (ethUsdFeed) samples.ethUsdFeed = ethUsdFeed;
  return Object.keys(samples).length > 0 ? samples : undefined;
}

function parseEnvContracts(env: EnvRecord): ChainContracts | null {
  return parseContracts({
    core: env.NEXT_PUBLIC_OPENBET_CORE_ADDRESS,
    pool: env.NEXT_PUBLIC_OPENBET_POOL_ADDRESS,
    socialMultisigResolver: env.NEXT_PUBLIC_OPENBET_MULTISIG_RESOLVER_ADDRESS,
    chainlinkPriceResolver: env.NEXT_PUBLIC_OPENBET_CHAINLINK_RESOLVER_ADDRESS,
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
  return "custom-unknown";
}
