import {
  decodeAbiParameters,
  getAddress,
  hashTypedData,
  isAddress,
  isHex,
  size,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";

import { validateMultisigConfig, type MultisigConfig, type MultisigProof } from "./codecs";

const MAX_UINT8 = 255;
const MAX_UINT256 = (1n << 256n) - 1n;

export const ERC6492_MAGIC_BYTES =
  "0x6492649264926492649264926492649264926492649264926492649264926492" as const satisfies Hex;

export function assertChainId(chainId: number): number {
  if (!Number.isInteger(chainId) || chainId <= 0 || chainId > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`Invalid chainId: ${String(chainId)}`);
  }
  return chainId;
}

function normalizeAddress(value: string, label: string): Address {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new Error(`Invalid ${label} address: ${String(value)}`);
  }
  const checksummed = getAddress(value);
  if (checksummed === zeroAddress) {
    throw new Error(`${label} must not be the zero address`);
  }
  return checksummed;
}

function assertUint256(value: bigint, label: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > MAX_UINT256) {
    throw new RangeError(`${label} must fit in uint256`);
  }
  return value;
}

function assertOutcome(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > MAX_UINT8) {
    throw new RangeError("outcome must be a uint8");
  }
  return value;
}

export interface MutualResolveTypedDataParams {
  chainId: number;
  coreAddress: Address;
  betId: bigint;
  outcome: number;
  deadline: bigint;
}

export interface MutualResolveTypedData {
  domain: {
    name: "OpenBetCore";
    version: "1";
    chainId: number;
    verifyingContract: Address;
  };
  types: {
    readonly MutualResolve: readonly [
      { readonly name: "betId"; readonly type: "uint256" },
      { readonly name: "outcome"; readonly type: "uint8" },
      { readonly name: "deadline"; readonly type: "uint256" },
    ];
  };
  primaryType: "MutualResolve";
  message: {
    betId: bigint;
    outcome: number;
    deadline: bigint;
  };
}

export function buildMutualResolveTypedData(params: MutualResolveTypedDataParams): MutualResolveTypedData {
  return {
    domain: {
      name: "OpenBetCore",
      version: "1",
      chainId: assertChainId(params.chainId),
      verifyingContract: normalizeAddress(params.coreAddress, "coreAddress"),
    },
    types: {
      MutualResolve: [
        { name: "betId", type: "uint256" },
        { name: "outcome", type: "uint8" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "MutualResolve",
    message: {
      betId: assertUint256(params.betId, "betId"),
      outcome: assertOutcome(params.outcome),
      deadline: assertUint256(params.deadline, "deadline"),
    },
  };
}

export function hashMutualResolveTypedData(params: MutualResolveTypedDataParams): Hex {
  return hashTypedData(buildMutualResolveTypedData(params));
}

export interface PoolInviteTypedDataParams {
  chainId: number;
  poolAddress: Address;
  poolId: bigint;
  bettor: Address;
  deadline: bigint;
}

export interface PoolInviteTypedData {
  domain: {
    name: "OpenBetPool";
    version: "1";
    chainId: number;
    verifyingContract: Address;
  };
  types: {
    readonly PoolInvite: readonly [
      { readonly name: "poolId"; readonly type: "uint256" },
      { readonly name: "bettor"; readonly type: "address" },
      { readonly name: "deadline"; readonly type: "uint256" },
    ];
  };
  primaryType: "PoolInvite";
  message: {
    poolId: bigint;
    bettor: Address;
    deadline: bigint;
  };
}

export function buildPoolInviteTypedData(params: PoolInviteTypedDataParams): PoolInviteTypedData {
  return {
    domain: {
      name: "OpenBetPool",
      version: "1",
      chainId: assertChainId(params.chainId),
      verifyingContract: normalizeAddress(params.poolAddress, "poolAddress"),
    },
    types: {
      PoolInvite: [
        { name: "poolId", type: "uint256" },
        { name: "bettor", type: "address" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "PoolInvite",
    message: {
      poolId: assertUint256(params.poolId, "poolId"),
      bettor: normalizeAddress(params.bettor, "bettor"),
      deadline: assertUint256(params.deadline, "deadline"),
    },
  };
}

export function hashPoolInviteTypedData(params: PoolInviteTypedDataParams): Hex {
  return hashTypedData(buildPoolInviteTypedData(params));
}

export interface WitnessVoteTypedDataParams {
  chainId: number;
  resolverAddress: Address;
  coreAddress: Address;
  marketId: bigint;
  outcome: number;
}

export interface WitnessVoteTypedData {
  domain: {
    name: "OpenBetSocialMultisigResolver";
    version: "1";
    chainId: number;
    verifyingContract: Address;
  };
  types: {
    readonly WitnessVote: readonly [
      { readonly name: "core"; readonly type: "address" },
      { readonly name: "marketId"; readonly type: "uint256" },
      { readonly name: "outcome"; readonly type: "uint8" },
    ];
  };
  primaryType: "WitnessVote";
  message: {
    core: Address;
    marketId: bigint;
    outcome: number;
  };
}

export function buildWitnessVoteTypedData(params: WitnessVoteTypedDataParams): WitnessVoteTypedData {
  return {
    domain: {
      name: "OpenBetSocialMultisigResolver",
      version: "1",
      chainId: assertChainId(params.chainId),
      verifyingContract: normalizeAddress(params.resolverAddress, "resolverAddress"),
    },
    types: {
      WitnessVote: [
        { name: "core", type: "address" },
        { name: "marketId", type: "uint256" },
        { name: "outcome", type: "uint8" },
      ],
    },
    primaryType: "WitnessVote",
    message: {
      core: normalizeAddress(params.coreAddress, "coreAddress"),
      marketId: assertUint256(params.marketId, "marketId"),
      outcome: assertOutcome(params.outcome),
    },
  };
}

export function hashWitnessVoteTypedData(params: WitnessVoteTypedDataParams): Hex {
  return hashTypedData(buildWitnessVoteTypedData(params));
}

export type SignatureInspectionStatus = "ready" | "undeployed-erc6492";

export interface UnwrappedSignatureResult {
  status: SignatureInspectionStatus;
  unwrappedSignature: Hex;
  wasErc6492: boolean;
}

const ERC6492_TUPLE_PARAMS = [
  { type: "address" },
  { type: "bytes" },
  { type: "bytes" },
] as const;

/**
 * Detects an ERC-6492 wrapped signature. OpenZeppelin v5.1 SignatureChecker
 * does not accept the `...6492...` suffix on-chain, so deployed smart wallets
 * must have the wrapper stripped first. Counterfactual (undeployed) smart
 * wallets cannot be validated by the contracts yet and receive a distinct
 * status so the UI can ask the user to deploy their wallet first.
 */
export function inspectAndUnwrapSignature(
  signature: Hex,
  isDeployedContract: boolean,
): UnwrappedSignatureResult {
  if (typeof signature !== "string" || !isHex(signature)) {
    throw new Error("Signature must be a hex string");
  }

  const bytesLength = size(signature);
  if (bytesLength < 32) {
    return { status: "ready", unwrappedSignature: signature, wasErc6492: false };
  }

  const suffix = `0x${signature.slice(-64)}`.toLowerCase();
  if (suffix !== ERC6492_MAGIC_BYTES) {
    return { status: "ready", unwrappedSignature: signature, wasErc6492: false };
  }

  if (!isDeployedContract) {
    return { status: "undeployed-erc6492", unwrappedSignature: signature, wasErc6492: true };
  }

  const body = `0x${signature.slice(2, -64)}` as Hex;
  try {
    const [, , innerSignature] = decodeAbiParameters(ERC6492_TUPLE_PARAMS, body);
    return {
      status: "ready",
      unwrappedSignature: innerSignature as Hex,
      wasErc6492: true,
    };
  } catch (error) {
    throw new Error("Malformed ERC-6492 wrapped signature", { cause: error });
  }
}

export interface WitnessVoteTicket {
  chainId: number;
  resolver: Address;
  core: Address;
  marketId: string;
  outcome: number;
  signer: Address;
  signature: Hex;
}

export interface WitnessVoteTarget {
  chainId: number;
  resolver: Address;
  core: Address;
  marketId: bigint | string | number;
  outcome: number;
}

function canonicalMarketId(value: bigint | string | number): string {
  if (typeof value === "bigint") {
    if (value < 0n) throw new RangeError("marketId must be non-negative");
    return value.toString();
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError("marketId must be a non-negative safe integer");
    }
    return value.toString();
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new RangeError("marketId must be a decimal integer string");
  }
  return BigInt(trimmed).toString();
}

function tryCanonicalVoteMarketId(value: string): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return BigInt(trimmed).toString();
}

/**
 * bundles witness votes into a MultisigProof using only votes for the exact
 * target market/outcome, configured witnesses, and (when forbidStakedWitness
 * is enabled) non-staked signers. Signers are taken in config.witnesses order,
 * duplicates are ignored, and the result is sliced to exactly config.threshold.
 * Returns null when quorum cannot be reached.
 */
export function aggregateWitnessVotes(
  config: MultisigConfig,
  target: WitnessVoteTarget,
  votes: readonly WitnessVoteTicket[],
  stakedSigners: ReadonlySet<string> = new Set(),
): MultisigProof | null {
  const validConfig = validateMultisigConfig(config);
  const targetChainId = assertChainId(target.chainId);
  const targetResolver = target.resolver.toLowerCase();
  const targetCore = target.core.toLowerCase();
  const targetMarketId = canonicalMarketId(target.marketId);
  const targetOutcome = assertOutcome(target.outcome);

  const stakedLower = new Set<string>();
  for (const signer of stakedSigners) {
    stakedLower.add(signer.toLowerCase());
  }

  // First matching vote wins for each signer; later duplicates are ignored.
  const voteBySigner = new Map<string, WitnessVoteTicket>();
  for (const vote of votes) {
    if (!vote || typeof vote !== "object") continue;
    if (vote.chainId !== targetChainId) continue;
    if (typeof vote.resolver !== "string" || vote.resolver.toLowerCase() !== targetResolver) continue;
    if (typeof vote.core !== "string" || vote.core.toLowerCase() !== targetCore) continue;
    if (typeof vote.signer !== "string") continue;
    if (vote.outcome !== targetOutcome) continue;
    const voteMarketId = tryCanonicalVoteMarketId(vote.marketId);
    if (voteMarketId === null || voteMarketId !== targetMarketId) continue;
    if (typeof vote.signature !== "string" || !isHex(vote.signature)) continue;
    if (vote.signature.length <= 2) continue;

    const signerKey = vote.signer.toLowerCase();
    if (!voteBySigner.has(signerKey)) {
      voteBySigner.set(signerKey, vote);
    }
  }

  const selectedSigners: Address[] = [];
  const selectedSignatures: Hex[] = [];

  for (const witness of validConfig.witnesses) {
    const witnessKey = witness.toLowerCase();
    if (validConfig.forbidStakedWitness && stakedLower.has(witnessKey)) {
      continue;
    }
    const vote = voteBySigner.get(witnessKey);
    if (!vote) continue;

    selectedSigners.push(witness);
    selectedSignatures.push(vote.signature);
    if (selectedSigners.length === validConfig.threshold) {
      return {
        outcome: targetOutcome,
        signers: selectedSigners,
        signatures: selectedSignatures,
      };
    }
  }

  return null;
}
