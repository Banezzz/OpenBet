import solanaDeploymentsJson from "./solana-deployments.json";
import { readPublicEnv, type EnvRecord } from "./env";
import { parseSolanaPubkey } from "../solana/base58";

/** All Solana clusters supported by the v1 deployment registry, in display order. */
export const SOLANA_CLUSTERS = ["mainnet-beta", "devnet", "localnet"] as const;

export type SolanaCluster = (typeof SOLANA_CLUSTERS)[number];

export const SOLANA_DEFAULT_RPC_URLS: Readonly<Record<SolanaCluster, string>> = {
  "mainnet-beta": "https://api.mainnet-beta.solana.com",
  devnet: "https://api.devnet.solana.com",
  localnet: "http://127.0.0.1:8899",
};

/** Cluster-keyed `NEXT_PUBLIC_*` RPC override variable names. */
export const SOLANA_CLUSTER_RPC_ENV_KEYS: Readonly<Record<SolanaCluster, string>> = {
  "mainnet-beta": "NEXT_PUBLIC_SOLANA_RPC_URL_MAINNET_BETA",
  devnet: "NEXT_PUBLIC_SOLANA_RPC_URL_DEVNET",
  localnet: "NEXT_PUBLIC_SOLANA_RPC_URL_LOCALNET",
};

/** Trusted production Pyth receiver program id (`solana/SPEC.md` §4). */
export const PYTH_SOLANA_RECEIVER_PROGRAM_ID = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";

export function isSolanaCluster(value: unknown): value is SolanaCluster {
  return typeof value === "string" && (SOLANA_CLUSTERS as readonly string[]).includes(value);
}

/**
 * Returns the per-cluster Solana RPC endpoint. An explicit cluster-scoped
 * `NEXT_PUBLIC_SOLANA_RPC_URL_*` always wins; otherwise the canonical public
 * (or localhost for localnet) endpoint is used.
 */
export function getSolanaRpcUrl(cluster: SolanaCluster, env: EnvRecord = readPublicEnv()): string {
  if (!isSolanaCluster(cluster)) {
    throw new Error(`Unsupported Solana cluster: ${String(cluster)}`);
  }
  const configured = env[SOLANA_CLUSTER_RPC_ENV_KEYS[cluster]]?.trim();
  if (configured) return configured;
  return SOLANA_DEFAULT_RPC_URLS[cluster];
}

/**
 * Shape of one cluster entry in `solana-deployments.json`, written by
 * `web/scripts/sync-solana-deployment.mjs` from a confirmed deployment receipt.
 */
export interface SolanaDeploymentRegistryEntry {
  cluster?: string;
  programId?: string;
  /**
   * Immutable legacy program ids (for example a finalized v1.0 deployment)
   * that remain valid for deep links after a cluster adds a v1.1 program id.
   */
  legacyProgramIds?: readonly string[];
  deploymentSignature?: string;
  slot?: number;
  executable?: boolean;
  dataLen?: number;
  upgradeAuthority?: string | null;
  genesisHash?: string;
  binarySha256?: string;
  deployedAt?: string;
  updatedAt?: string;
}

export type SolanaDeploymentRegistry = Readonly<
  Record<string, SolanaDeploymentRegistryEntry | undefined>
>;

export interface SolanaRuntimeDeploymentOverride {
  programId?: string;
  upgradeAuthority?: string | null;
  legacyProgramIds?: readonly string[];
}

export type RuntimeSolanaDeploymentOverrides = Readonly<
  Record<string, SolanaRuntimeDeploymentOverride | undefined>
>;

export type SolanaDeploymentSource = "runtime-override" | "env" | "registry" | "unconfigured";

export interface ResolvedSolanaDeployment {
  cluster: SolanaCluster;
  programId: string | null;
  upgradeAuthority: string | null;
  source: SolanaDeploymentSource;
  isCustomOverride: boolean;
  /**
   * Validated, deduplicated legacy program ids that stay accepted by
   * `verifySolanaProgram` alongside the active `programId`. Defaults to `[]`.
   */
  legacyProgramIds?: readonly string[];
}

const SOLANA_DEPLOYMENT_REGISTRY = solanaDeploymentsJson as SolanaDeploymentRegistry;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseProgramId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return parseSolanaPubkey(value);
}

function parseUpgradeAuthority(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "none") return null;
  return parseSolanaPubkey(trimmed);
}

function parseLegacyProgramIds(value: unknown): string[] {
  let entries: unknown[];
  if (typeof value === "string") {
    entries = value.split(",");
  } else if (Array.isArray(value)) {
    entries = value;
  } else {
    return [];
  }
  const seen = new Set<string>();
  const parsed: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const programId = parseProgramId(trimmed);
    if (programId === null || seen.has(programId)) continue;
    seen.add(programId);
    parsed.push(programId);
  }
  return parsed;
}

function mergeLegacyProgramIds(
  activeProgramId: string,
  ...sources: ReadonlyArray<readonly string[]>
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const source of sources) {
    for (const programId of source) {
      if (programId === activeProgramId || seen.has(programId)) continue;
      seen.add(programId);
      merged.push(programId);
    }
  }
  return merged;
}

function readLegacyProgramIdsEnv(env: EnvRecord): string | undefined {
  const fromEnv = env.NEXT_PUBLIC_OPENBET_SOLANA_LEGACY_PROGRAM_IDS;
  if (fromEnv !== undefined) return fromEnv;
  if (typeof process !== "undefined" && process.env) {
    return process.env.NEXT_PUBLIC_OPENBET_SOLANA_LEGACY_PROGRAM_IDS;
  }
  return undefined;
}

function envMatchesCluster(env: EnvRecord, cluster: SolanaCluster): boolean {
  const raw = env.NEXT_PUBLIC_OPENBET_SOLANA_CLUSTER?.trim();
  return raw === cluster;
}

/**
 * Resolves the OpenBet Solana program id for `cluster` with the same 4-tier
 * precedence as the EVM resolver:
 *   1. explicit per-cluster runtime override (flagged as a custom override),
 *   2. NEXT_PUBLIC_OPENBET_SOLANA_PROGRAM_ID env ONLY when
 *      NEXT_PUBLIC_OPENBET_SOLANA_CLUSTER matches `cluster`,
 *   3. the checked-in `solana-deployments.json` registry,
 *   4. unconfigured.
 */
export function resolveSolanaDeployment(
  cluster: SolanaCluster,
  runtimeOverrides: RuntimeSolanaDeploymentOverrides = {},
  env: EnvRecord = readPublicEnv(),
  registry: SolanaDeploymentRegistry = SOLANA_DEPLOYMENT_REGISTRY,
): ResolvedSolanaDeployment {
  const clusterMatchedEnv = envMatchesCluster(env, cluster);
  const envLegacyProgramIds = clusterMatchedEnv
    ? parseLegacyProgramIds(readLegacyProgramIdsEnv(env))
    : [];

  const override = isRecord(runtimeOverrides) ? runtimeOverrides[cluster] : undefined;
  if (isRecord(override)) {
    const programId = parseProgramId(override.programId);
    if (programId !== null) {
      return {
        cluster,
        programId,
        upgradeAuthority: parseUpgradeAuthority(override.upgradeAuthority),
        source: "runtime-override",
        isCustomOverride: true,
        legacyProgramIds: mergeLegacyProgramIds(
          programId,
          parseLegacyProgramIds(override.legacyProgramIds),
          envLegacyProgramIds,
        ),
      };
    }
  }

  if (clusterMatchedEnv) {
    const envProgramId = parseProgramId(env.NEXT_PUBLIC_OPENBET_SOLANA_PROGRAM_ID);
    if (envProgramId !== null) {
      return {
        cluster,
        programId: envProgramId,
        upgradeAuthority: null,
        source: "env",
        isCustomOverride: false,
        legacyProgramIds: mergeLegacyProgramIds(envProgramId, envLegacyProgramIds),
      };
    }
  }

  const entry = isRecord(registry) ? registry[cluster] : undefined;
  if (isRecord(entry)) {
    const programId = parseProgramId(entry.programId);
    if (programId !== null) {
      return {
        cluster,
        programId,
        upgradeAuthority: parseUpgradeAuthority(entry.upgradeAuthority),
        source: "registry",
        isCustomOverride: false,
        legacyProgramIds: mergeLegacyProgramIds(
          programId,
          parseLegacyProgramIds(entry.legacyProgramIds),
          envLegacyProgramIds,
        ),
      };
    }
  }

  return {
    cluster,
    programId: null,
    upgradeAuthority: null,
    source: "unconfigured",
    isCustomOverride: false,
    legacyProgramIds: [],
  };
}

export type SolanaProgramVerification = "canonical" | "custom-override" | "unverified-program";

/**
 * Gate 1 — verifies that a URL- or caller-supplied program id matches the
 * resolved deployment for `cluster` via a case-sensitive Base58 comparison.
 * Marking mismatches as `unverified-program` defeats `?program=<FakeDrainer>`.
 */
export function verifySolanaProgram(
  cluster: SolanaCluster,
  programId: string | null | undefined,
  resolvedDeployment: ResolvedSolanaDeployment,
): SolanaProgramVerification {
  if (resolvedDeployment.cluster !== cluster) return "unverified-program";
  const resolved = resolvedDeployment.programId;
  if (resolved === null || typeof programId !== "string") return "unverified-program";
  const parsed = parseSolanaPubkey(programId);
  if (parsed === null) return "unverified-program";
  const matchesActive = parsed === resolved;
  const matchesLegacy = (resolvedDeployment.legacyProgramIds ?? []).some(
    (legacyProgramId) => parseSolanaPubkey(legacyProgramId) === parsed,
  );
  if (!matchesActive && !matchesLegacy) return "unverified-program";
  return resolvedDeployment.isCustomOverride ? "custom-override" : "canonical";
}

/**
 * True when `programId` matches one of the resolved deployment's immutable
 * legacy program ids (for example a finalized v1.0 deployment) rather than the
 * active program id. UI desks use this to restrict legacy markets to variants
 * `0..=2` and instruction tags `0..=19`.
 */
export function isLegacySolanaProgram(
  programId: string | null | undefined,
  resolvedDeployment: ResolvedSolanaDeployment,
): boolean {
  if (typeof programId !== "string") return false;
  const parsed = parseSolanaPubkey(programId);
  if (parsed === null) return false;
  if (resolvedDeployment.programId !== null && parsed === resolvedDeployment.programId) {
    return false;
  }
  return (resolvedDeployment.legacyProgramIds ?? []).some(
    (legacyProgramId) => parseSolanaPubkey(legacyProgramId) === parsed,
  );
}

/** Curated official Pyth pull-oracle feed ids (32-byte lowercase `0x` hex). */
export const KNOWN_PYTH_PRICE_FEEDS: Readonly<Record<string, string>> = {
  "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace": "ETH / USD",
  "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43": "BTC / USD",
  "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d": "SOL / USD",
};

export interface PythFeedClassification {
  verified: boolean;
  pair: string | null;
}

/**
 * Gate 2 — classifies a 32-byte Pyth feed id as a curated official universal
 * feed. Accepts upper/lowercase hex with or without the `0x` prefix.
 */
export function classifyPythFeed(feedIdHex: string | null | undefined): PythFeedClassification {
  if (typeof feedIdHex !== "string") {
    return { verified: false, pair: null };
  }
  const trimmed = feedIdHex.trim();
  const body = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed;
  if (!/^[0-9a-fA-F]{64}$/.test(body)) {
    return { verified: false, pair: null };
  }
  const normalized = `0x${body.toLowerCase()}`;
  const pair = KNOWN_PYTH_PRICE_FEEDS[normalized];
  if (pair === undefined) {
    return { verified: false, pair: null };
  }
  return { verified: true, pair };
}
