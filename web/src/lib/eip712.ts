import {
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  isAddress,
  isHex,
  keccak256,
  recoverAddress,
  size,
  toBytes,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";

import { IERC1271ABI } from "../abi/IERC1271";
import { IERC20MetadataABI } from "../abi/IERC20Metadata";
import { IERC20PermitMinimalABI } from "../abi/IERC20PermitMinimal";
import {
  isByteHex,
  validateMultisigConfig,
  type MultisigConfig,
  type MultisigProof,
} from "./codecs";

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

export interface OrderInviteTypedDataParams {
  chainId: number;
  orderAddress: Address;
  orderId: bigint;
  filler: Address;
  deadline: bigint;
}

export interface OrderInviteTypedData {
  domain: {
    name: "OpenBetOrder";
    version: "1";
    chainId: number;
    verifyingContract: Address;
  };
  types: {
    readonly OrderInvite: readonly [
      { readonly name: "orderId"; readonly type: "uint256" },
      { readonly name: "filler"; readonly type: "address" },
      { readonly name: "deadline"; readonly type: "uint256" },
    ];
  };
  primaryType: "OrderInvite";
  message: {
    orderId: bigint;
    filler: Address;
    deadline: bigint;
  };
}

export function buildOrderInviteTypedData(
  params: OrderInviteTypedDataParams,
): OrderInviteTypedData {
  return {
    domain: {
      name: "OpenBetOrder",
      version: "1",
      chainId: assertChainId(params.chainId),
      verifyingContract: normalizeAddress(params.orderAddress, "orderAddress"),
    },
    types: {
      OrderInvite: [
        { name: "orderId", type: "uint256" },
        { name: "filler", type: "address" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "OrderInvite",
    message: {
      orderId: assertUint256(params.orderId, "orderId"),
      filler: normalizeAddress(params.filler, "filler"),
      deadline: assertUint256(params.deadline, "deadline"),
    },
  };
}

export function hashOrderInviteTypedData(params: OrderInviteTypedDataParams): Hex {
  return hashTypedData(buildOrderInviteTypedData(params));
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

export const SECP256K1_N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const SECP256K1_HALF_N =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

const IERC1271_MAGIC_VALUE = "0x1626ba7e";

/**
 * Raw 32-byte ABI return value accepted by OpenZeppelin v5
 * SignatureChecker.sol: `abi.decode(result, (bytes32)) == bytes32(selector)`.
 * The trailing 28 bytes must be zero, unlike a decoded `bytes4` return value.
 */
const IERC1271_MAGIC_RETURN_BYTES =
  "0x1626ba7e00000000000000000000000000000000000000000000000000000000" as const satisfies Hex;

/**
 * Matches OpenZeppelin v5 ECDSA.tryRecover's low-s, 65-byte, v-in-{27,28}
 * signature requirements for EOA witnesses.
 */
export function isValidLowSEcdsaSignatureShape(signature: Hex): boolean {
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    return false;
  }
  const r = BigInt(`0x${signature.slice(2, 66)}`);
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = Number.parseInt(signature.slice(130, 132), 16);
  return (
    r > 0n &&
    r < SECP256K1_N &&
    s > 0n &&
    s <= SECP256K1_HALF_N &&
    (v === 27 || v === 28)
  );
}

export interface OnChainCompatibleSignatureResult {
  valid: boolean;
  unwrappedSignature: Hex;
  undeployedErc6492: boolean;
}

/**
 * Verifies a typed-data signature with the same acceptance rules as
 * OpenZeppelin v5 SignatureChecker.isValidSignatureNow:
 *   - undeployed counterfactual ERC-6492 wallets are rejected,
 *   - deployed smart wallets must return the IERC1271 magic value from the
 *     unwrapped inner signature,
 *   - EOAs must produce a canonical 65-byte low-s ECDSA signature with v 27/28.
 */
export async function verifyOnChainCompatibleTypedSignature(params: {
  publicClient: PublicClient;
  signer: Address;
  digest: Hex;
  signature: Hex;
}): Promise<OnChainCompatibleSignatureResult> {
  const { publicClient, signer, digest, signature } = params;

  let deployed = false;
  try {
    const bytecode = await publicClient.getBytecode({ address: signer });
    deployed = Boolean(bytecode && bytecode !== "0x");
  } catch {
    deployed = false;
  }

  const inspected = inspectAndUnwrapSignature(signature, deployed);
  if (inspected.status === "undeployed-erc6492") {
    return {
      valid: false,
      unwrappedSignature: signature,
      undeployedErc6492: true,
    };
  }

  const rawSignature = inspected.unwrappedSignature;

  if (deployed) {
    let valid = false;
    try {
      if (typeof publicClient.call === "function") {
        const callResult = await publicClient.call({
          to: signer,
          data: encodeFunctionData({
            abi: IERC1271ABI,
            functionName: "isValidSignature",
            args: [digest, rawSignature],
          }),
        });
        const returnData = callResult?.data;
        valid =
          typeof returnData === "string" &&
          returnData.length >= 66 &&
          returnData.slice(0, 66).toLowerCase() === IERC1271_MAGIC_RETURN_BYTES;
      } else {
        // Graceful fallback for lightweight unit-test mocks without `call`.
        const result = await publicClient.readContract({
          address: signer,
          abi: IERC1271ABI,
          functionName: "isValidSignature",
          args: [digest, rawSignature],
        });
        valid =
          typeof result === "string" &&
          result.toLowerCase() === IERC1271_MAGIC_VALUE;
      }
    } catch {
      valid = false;
    }
    return {
      valid,
      unwrappedSignature: rawSignature,
      undeployedErc6492: false,
    };
  }

  if (!isValidLowSEcdsaSignatureShape(rawSignature)) {
    return {
      valid: false,
      unwrappedSignature: rawSignature,
      undeployedErc6492: false,
    };
  }

  try {
    const recovered = await recoverAddress({ hash: digest, signature: rawSignature });
    return {
      valid: recovered.toLowerCase() === signer.toLowerCase(),
      unwrappedSignature: rawSignature,
      undeployedErc6492: false,
    };
  } catch {
    return {
      valid: false,
      unwrappedSignature: rawSignature,
      undeployedErc6492: false,
    };
  }
}

export interface OptimisticResolverDomain {
  name: "OpenBetOptimisticBondResolver";
  version: "1";
  chainId: number;
  verifyingContract: Address;
}

export function optimisticResolverDomain(
  chainId: number,
  verifyingContract: Address,
): OptimisticResolverDomain {
  return {
    name: "OpenBetOptimisticBondResolver",
    version: "1",
    chainId: assertChainId(chainId),
    verifyingContract: normalizeAddress(verifyingContract, "verifyingContract"),
  };
}

export interface ArbitrateDisputeTypedDataParams {
  chainId: number;
  verifyingContract: Address;
  core: Address;
  marketId: bigint;
  rulingOutcome: number;
  refundBothBonds: boolean;
}

export interface ArbitrateDisputeTypedData {
  domain: OptimisticResolverDomain;
  types: {
    readonly ArbitrateDispute: readonly [
      { readonly name: "core"; readonly type: "address" },
      { readonly name: "marketId"; readonly type: "uint256" },
      { readonly name: "rulingOutcome"; readonly type: "uint8" },
      { readonly name: "refundBothBonds"; readonly type: "bool" },
    ];
  };
  primaryType: "ArbitrateDispute";
  message: {
    core: Address;
    marketId: bigint;
    rulingOutcome: number;
    refundBothBonds: boolean;
  };
}

export function buildArbitrateDisputeTypedData(
  params: ArbitrateDisputeTypedDataParams,
): ArbitrateDisputeTypedData {
  if (typeof params.refundBothBonds !== "boolean") {
    throw new Error("refundBothBonds must be a boolean");
  }
  return {
    domain: optimisticResolverDomain(params.chainId, params.verifyingContract),
    types: {
      ArbitrateDispute: [
        { name: "core", type: "address" },
        { name: "marketId", type: "uint256" },
        { name: "rulingOutcome", type: "uint8" },
        { name: "refundBothBonds", type: "bool" },
      ],
    },
    primaryType: "ArbitrateDispute",
    message: {
      core: normalizeAddress(params.core, "core"),
      marketId: assertUint256(params.marketId, "marketId"),
      rulingOutcome: assertOutcome(params.rulingOutcome),
      refundBothBonds: params.refundBothBonds,
    },
  };
}

export function hashArbitrateDisputeTypedData(
  params: ArbitrateDisputeTypedDataParams,
): Hex {
  return hashTypedData(buildArbitrateDisputeTypedData(params));
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * JSON ticket exchanged through the off-chain relay for an optimistic
 * arbitration signature. It is only a transport envelope: callers must rebuild
 * the EIP-712 digest locally and re-verify the signature before submission.
 */
export interface OptimisticArbitrateTicket {
  ticketKind?: string;
  kind?: string;
  chainId: number;
  resolver?: Address;
  verifyingContract?: Address;
  resolverAddress?: Address;
  core: Address;
  marketId: string;
  rulingOutcome: number;
  refundBothBonds: boolean;
  signer: Address;
  signature: Hex;
}

function parseTicketChainId(value: unknown): number {
  if (typeof value === "number") return assertChainId(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return assertChainId(Number(value.trim()));
  }
  throw new Error("OptimisticArbitrateTicket.chainId must be a positive safe integer");
}

function parseTicketMarketId(value: unknown): string {
  if (typeof value === "bigint" || typeof value === "number" || typeof value === "string") {
    return canonicalMarketId(value);
  }
  throw new Error("OptimisticArbitrateTicket.marketId must be a decimal integer string");
}

function parseTicketBool(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`${label} must be a boolean`);
  }
  return value;
}

function extractTicketResolverCandidates(ticket: {
  resolver?: unknown;
  verifyingContract?: unknown;
  resolverAddress?: unknown;
}): Address[] {
  const candidates: Address[] = [];
  if (ticket.resolver !== undefined) {
    candidates.push(normalizeAddress(String(ticket.resolver), "resolver"));
  }
  if (ticket.verifyingContract !== undefined) {
    candidates.push(normalizeAddress(String(ticket.verifyingContract), "verifyingContract"));
  }
  if (ticket.resolverAddress !== undefined) {
    candidates.push(normalizeAddress(String(ticket.resolverAddress), "resolverAddress"));
  }
  return candidates;
}

function resolveTicketResolver(ticket: {
  resolver?: unknown;
  verifyingContract?: unknown;
  resolverAddress?: unknown;
}): Address {
  const candidates = extractTicketResolverCandidates(ticket);
  if (candidates.length === 0) {
    throw new Error("OptimisticArbitrateTicket must include a resolver/verifyingContract address");
  }
  const first = candidates[0];
  for (const candidate of candidates) {
    if (candidate.toLowerCase() !== first.toLowerCase()) {
      throw new Error("OptimisticArbitrateTicket resolver fields disagree");
    }
  }
  return first;
}

export function serializeOptimisticArbitrateTicket(ticket: OptimisticArbitrateTicket): string {
  if (!ticket || typeof ticket !== "object") {
    throw new Error("OptimisticArbitrateTicket must be an object");
  }
  const resolver = resolveTicketResolver(ticket);
  const output: Record<string, unknown> = {};
  if (ticket.ticketKind !== undefined) {
    if (typeof ticket.ticketKind !== "string" || ticket.ticketKind.trim() === "") {
      throw new Error("ticketKind must be a non-empty string");
    }
    output.ticketKind = ticket.ticketKind;
  }
  if (ticket.kind !== undefined) {
    if (typeof ticket.kind !== "string" || ticket.kind.trim() === "") {
      throw new Error("kind must be a non-empty string");
    }
    output.kind = ticket.kind;
  }
  output.chainId = assertChainId(ticket.chainId);
  if (ticket.resolver !== undefined) output.resolver = resolver;
  if (ticket.verifyingContract !== undefined) output.verifyingContract = resolver;
  if (
    ticket.resolver === undefined &&
    ticket.verifyingContract === undefined &&
    ticket.resolverAddress !== undefined
  ) {
    output.resolverAddress = resolver;
  }
  output.core = normalizeAddress(ticket.core, "core");
  output.marketId = parseTicketMarketId(ticket.marketId);
  output.rulingOutcome = assertOutcome(ticket.rulingOutcome);
  output.refundBothBonds = parseTicketBool(ticket.refundBothBonds, "refundBothBonds");
  output.signer = normalizeAddress(ticket.signer, "signer");
  if (!isByteHex(ticket.signature, { allowEmpty: false })) {
    throw new Error("signature must be a non-empty even-length hex string");
  }
  output.signature = ticket.signature.toLowerCase();
  return JSON.stringify(output);
}

export function parseOptimisticArbitrateTicket(json: string): OptimisticArbitrateTicket {
  if (typeof json !== "string") {
    throw new Error("OptimisticArbitrateTicket must be a JSON string");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(`Failed to parse OptimisticArbitrateTicket JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OptimisticArbitrateTicket must be a JSON object");
  }
  const raw = parsed as Record<string, unknown>;
  const resolver = resolveTicketResolver({
    resolver: raw.resolver,
    verifyingContract: raw.verifyingContract,
    resolverAddress: raw.resolverAddress,
  });
  if (!isByteHex(raw.signature, { allowEmpty: false })) {
    throw new Error("OptimisticArbitrateTicket.signature must be a non-empty hex string");
  }
  const ticket: OptimisticArbitrateTicket = {
    chainId: parseTicketChainId(raw.chainId),
    core: normalizeAddress(String(raw.core), "core"),
    marketId: parseTicketMarketId(raw.marketId),
    rulingOutcome: assertOutcome(Number(raw.rulingOutcome)),
    refundBothBonds: parseTicketBool(raw.refundBothBonds, "refundBothBonds"),
    signer: normalizeAddress(String(raw.signer), "signer"),
    signature: raw.signature.toLowerCase() as Hex,
  };
  if (raw.ticketKind !== undefined) {
    if (typeof raw.ticketKind !== "string" || raw.ticketKind.trim() === "") {
      throw new Error("OptimisticArbitrateTicket.ticketKind must be a non-empty string");
    }
    ticket.ticketKind = raw.ticketKind;
  }
  if (raw.kind !== undefined) {
    if (typeof raw.kind !== "string" || raw.kind.trim() === "") {
      throw new Error("OptimisticArbitrateTicket.kind must be a non-empty string");
    }
    ticket.kind = raw.kind;
  }
  if (raw.resolver !== undefined) ticket.resolver = resolver;
  if (raw.verifyingContract !== undefined) ticket.verifyingContract = resolver;
  if (
    raw.resolver === undefined &&
    raw.verifyingContract === undefined &&
    raw.resolverAddress !== undefined
  ) {
    ticket.resolverAddress = resolver;
  }
  return ticket;
}

export interface VerifyOptimisticArbitrateSignatureParams {
  publicClient: PublicClient;
  ticket?: OptimisticArbitrateTicket;
  chainId?: number;
  verifyingContract?: Address;
  resolver?: Address;
  resolverAddress?: Address;
  core?: Address;
  marketId?: bigint | string | number;
  rulingOutcome?: number;
  refundBothBonds?: boolean;
  signer?: Address;
  signature?: Hex;
}

function isPublicClientLike(value: unknown): value is PublicClient {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as { getBytecode?: unknown }).getBytecode === "function",
  );
}

/**
 * Rebuilds the `ArbitrateDispute` EIP-712 digest locally from the ticket fields
 * and verifies the signature with the same low-s EOA / ERC-1271 rules as the
 * on-chain `SignatureChecker`. Relay-provided digests are never trusted.
 */
export async function verifyOptimisticArbitrateSignature(
  params: VerifyOptimisticArbitrateSignatureParams | OptimisticArbitrateTicket,
  maybePublicClient?: PublicClient | VerifyOptimisticArbitrateSignatureParams,
): Promise<OnChainCompatibleSignatureResult> {
  const container = params as VerifyOptimisticArbitrateSignatureParams;
  let publicClient: PublicClient | undefined = isRecordValue(container)
    ? container.publicClient
    : undefined;
  let ticket: OptimisticArbitrateTicket = container.ticket ?? (params as OptimisticArbitrateTicket);

  if (isPublicClientLike(params) && isRecordValue(maybePublicClient)) {
    publicClient = params;
    ticket = maybePublicClient as unknown as OptimisticArbitrateTicket;
  } else if (isPublicClientLike(maybePublicClient)) {
    publicClient = maybePublicClient;
  } else if (isRecordValue(maybePublicClient)) {
    const nestedClient = (maybePublicClient as { publicClient?: unknown }).publicClient;
    if (isPublicClientLike(nestedClient)) {
      publicClient = nestedClient;
    }
  }

  if (!publicClient || typeof publicClient.getBytecode !== "function") {
    throw new Error("verifyOptimisticArbitrateSignature requires a publicClient");
  }

  const resolver = resolveTicketResolver(ticket);
  const chainId = parseTicketChainId(ticket.chainId);
  const core = normalizeAddress(ticket.core, "core");
  const marketId = parseTicketMarketId(ticket.marketId);
  const rulingOutcome = assertOutcome(ticket.rulingOutcome);
  const refundBothBonds = parseTicketBool(ticket.refundBothBonds, "refundBothBonds");
  const signer = normalizeAddress(ticket.signer, "signer");
  if (!isByteHex(ticket.signature, { allowEmpty: false })) {
    throw new Error("OptimisticArbitrateTicket.signature must be a non-empty hex string");
  }

  const digest = hashArbitrateDisputeTypedData({
    chainId,
    verifyingContract: resolver,
    core,
    marketId: BigInt(marketId),
    rulingOutcome,
    refundBothBonds,
  });

  return verifyOnChainCompatibleTypedSignature({
    publicClient,
    signer,
    digest,
    signature: ticket.signature,
  });
}

export interface OrderInviteTicketV1 {
  type: "openbet-evm-order-invite-v1";
  chainId: number;
  orderAddress: Address;
  orderId: string;
  filler: Address;
  deadline: string;
  gateSigner: Address;
  signature: Hex;
}

function parseOrderInviteDecimal(value: unknown, label: string): string {
  if (typeof value === "bigint") {
    if (value < 0n) throw new Error(`${label} must be non-negative`);
    return value.toString();
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${label} must be a non-negative safe integer`);
    }
    return value.toString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`${label} must be a decimal integer string`);
    }
    return BigInt(trimmed).toString();
  }
  throw new Error(`${label} must be a decimal integer string`);
}

export function serializeOrderInviteTicket(ticket: OrderInviteTicketV1): string {
  if (!ticket || typeof ticket !== "object") {
    throw new Error("OrderInviteTicketV1 must be an object");
  }
  if (ticket.type !== "openbet-evm-order-invite-v1") {
    throw new Error('OrderInviteTicketV1.type must be "openbet-evm-order-invite-v1"');
  }
  if (!isByteHex(ticket.signature, { allowEmpty: false })) {
    throw new Error("OrderInviteTicketV1.signature must be a non-empty even-length hex string");
  }
  return JSON.stringify({
    type: "openbet-evm-order-invite-v1",
    chainId: assertChainId(ticket.chainId),
    orderAddress: normalizeAddress(ticket.orderAddress, "orderAddress"),
    orderId: parseOrderInviteDecimal(ticket.orderId, "orderId"),
    filler: normalizeAddress(ticket.filler, "filler"),
    deadline: parseOrderInviteDecimal(ticket.deadline, "deadline"),
    gateSigner: normalizeAddress(ticket.gateSigner, "gateSigner"),
    signature: ticket.signature.toLowerCase(),
  });
}

export function parseOrderInviteTicket(json: string): OrderInviteTicketV1 {
  if (typeof json !== "string") {
    throw new Error("OrderInviteTicketV1 must be a JSON string");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(`Failed to parse OrderInviteTicketV1 JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OrderInviteTicketV1 must be a JSON object");
  }
  const raw = parsed as Record<string, unknown>;
  if (raw.type !== "openbet-evm-order-invite-v1") {
    throw new Error('OrderInviteTicketV1.type must be "openbet-evm-order-invite-v1"');
  }
  if (!isByteHex(raw.signature, { allowEmpty: false })) {
    throw new Error("OrderInviteTicketV1.signature must be a non-empty hex string");
  }
  return {
    type: "openbet-evm-order-invite-v1",
    chainId: parseTicketChainId(raw.chainId),
    orderAddress: normalizeAddress(String(raw.orderAddress), "orderAddress"),
    orderId: parseOrderInviteDecimal(raw.orderId, "orderId"),
    filler: normalizeAddress(String(raw.filler), "filler"),
    deadline: parseOrderInviteDecimal(raw.deadline, "deadline"),
    gateSigner: normalizeAddress(String(raw.gateSigner), "gateSigner"),
    signature: raw.signature.toLowerCase() as Hex,
  };
}

export interface VerifyOrderInviteSignatureParams {
  publicClient: PublicClient;
  ticket?: OrderInviteTicketV1;
  chainId?: number;
  orderAddress?: Address;
  orderId?: bigint | string | number;
  filler?: Address;
  deadline?: bigint | string | number;
  gateSigner?: Address;
  signature?: Hex;
}

/**
 * Rebuilds the OrderInvite EIP-712 digest locally and verifies the signature
 * with the contract's SignatureChecker semantics (EOA low-s, deployed
 * ERC-1271, and undeployed ERC-6492 detection).
 */
export async function verifyOrderInviteSignature(
  params: VerifyOrderInviteSignatureParams | OrderInviteTicketV1,
  maybePublicClient?: PublicClient | VerifyOrderInviteSignatureParams,
): Promise<OnChainCompatibleSignatureResult> {
  const container = params as VerifyOrderInviteSignatureParams;
  let publicClient: PublicClient | undefined = isRecordValue(container)
    ? container.publicClient
    : undefined;
  let ticket: Record<string, unknown> = isRecordValue(container) && container.ticket
    ? (container.ticket as unknown as Record<string, unknown>)
    : (params as unknown as Record<string, unknown>);

  if (isPublicClientLike(params) && isRecordValue(maybePublicClient)) {
    publicClient = params;
    const maybeRecord = maybePublicClient as unknown as Record<string, unknown>;
    ticket = isRecordValue(maybeRecord.ticket)
      ? (maybeRecord.ticket as Record<string, unknown>)
      : maybeRecord;
  } else if (isPublicClientLike(maybePublicClient)) {
    publicClient = maybePublicClient;
  } else if (isRecordValue(maybePublicClient)) {
    const maybeRecord = maybePublicClient as unknown as Record<string, unknown>;
    const nestedClient = maybeRecord.publicClient;
    if (isPublicClientLike(nestedClient)) {
      publicClient = nestedClient;
    }
    if (isRecordValue(maybeRecord.ticket)) {
      ticket = maybeRecord.ticket as Record<string, unknown>;
    }
  }

  if (!publicClient || typeof publicClient.getBytecode !== "function") {
    throw new Error("verifyOrderInviteSignature requires a publicClient");
  }

  const chainId = parseTicketChainId(ticket.chainId);
  const orderAddress = normalizeAddress(String(ticket.orderAddress), "orderAddress");
  const orderId = BigInt(parseOrderInviteDecimal(ticket.orderId, "orderId"));
  const filler = normalizeAddress(String(ticket.filler), "filler");
  const deadline = BigInt(parseOrderInviteDecimal(ticket.deadline, "deadline"));
  const gateSigner = normalizeAddress(String(ticket.gateSigner), "gateSigner");
  if (!isByteHex(ticket.signature, { allowEmpty: false })) {
    throw new Error("OrderInviteTicketV1.signature must be a non-empty even-length hex string");
  }

  const digest = hashOrderInviteTypedData({
    chainId,
    orderAddress,
    orderId,
    filler,
    deadline,
  });
  return verifyOnChainCompatibleTypedSignature({
    publicClient,
    signer: gateSigner,
    digest,
    signature: ticket.signature,
  });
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
    if (!isByteHex(vote.signature, { allowEmpty: false })) continue;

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

/* -------------------------------------------------------------------------- */
/* Dynamic EIP-2612 permit discovery and EIP-712 Permit typed data            */
/* -------------------------------------------------------------------------- */

const EIP712_DOMAIN_TYPEHASH = keccak256(
  toBytes("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
);

export const EIP5267_DOMAIN_ABI = [
  {
    type: "function",
    name: "eip712Domain",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "fields", type: "bytes1" },
      { name: "name", type: "string" },
      { name: "version", type: "string" },
      { name: "chainId", type: "uint256" },
      { name: "verifyingContract", type: "address" },
      { name: "salt", type: "bytes32" },
      { name: "extensions", type: "uint256[]" },
    ],
  },
] as const;

const ERC20_PERMIT_VERSION_ABI = [
  {
    type: "function",
    name: "version",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
] as const;

export interface ResolvedErc20PermitDomain {
  tokenAddress: Address;
  chainId: number;
  name: string;
  version: string;
  nonce: bigint;
  domainSeparator: Hex;
}

export interface Erc20PermitReadClient {
  // Broad signature so viem PublicClient and lightweight test mocks are both assignable.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readContract: (...args: any[]) => Promise<unknown>;
}

export interface ResolveErc20PermitDomainParams {
  publicClient: Erc20PermitReadClient;
  tokenAddress: Address | string;
  owner: Address | string;
  chainId: number;
}

function coerceUintBigint(value: unknown): bigint | null {
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return BigInt(trimmed);
  }
  return null;
}

function extractEip5267NameVersion(value: unknown): { name: string; version: string } | null {
  if (Array.isArray(value)) {
    const name = value[1];
    const version = value[2];
    if (typeof name === "string" && typeof version === "string") {
      return { name, version };
    }
    return null;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.name === "string" && typeof record.version === "string") {
      return { name: record.name, version: record.version };
    }
  }
  return null;
}

function computeErc20PermitDomainSeparator(
  name: string,
  version: string,
  chainId: number,
  tokenAddress: Address,
): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
      ],
      [
        EIP712_DOMAIN_TYPEHASH,
        keccak256(toBytes(name)),
        keccak256(toBytes(version)),
        BigInt(chainId),
        tokenAddress,
      ],
    ),
  );
}

/**
 * Resolves the EIP-2612 Permit domain for an ERC-20 token by probing
 * `DOMAIN_SEPARATOR()`, `nonces(owner)`, EIP-5267 `eip712Domain()` and the
 * legacy `name()`/`version()` getters. The locally recomputed EIP-712 domain
 * separator MUST match the on-chain value byte-for-byte; tokens with
 * non-standard or salt-based domains return null so callers fall back to
 * standard `approve`.
 */
export async function resolveErc20PermitDomain(
  params: ResolveErc20PermitDomainParams,
): Promise<ResolvedErc20PermitDomain | null> {
  if (!params || typeof params !== "object") {
    throw new TypeError("resolveErc20PermitDomain requires a params object");
  }
  const tokenAddress = normalizeAddress(params.tokenAddress, "tokenAddress");
  const owner = normalizeAddress(params.owner, "owner");
  const chainId = assertChainId(params.chainId);
  const publicClient = params.publicClient;
  if (!publicClient || typeof publicClient.readContract !== "function") return null;

  let rawSeparator: unknown;
  let rawNonce: unknown;
  try {
    [rawSeparator, rawNonce] = await Promise.all([
      publicClient.readContract({
        address: tokenAddress,
        abi: IERC20PermitMinimalABI,
        functionName: "DOMAIN_SEPARATOR",
      }),
      publicClient.readContract({
        address: tokenAddress,
        abi: IERC20PermitMinimalABI,
        functionName: "nonces",
        args: [owner],
      }),
    ]);
  } catch {
    return null;
  }
  if (typeof rawSeparator !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(rawSeparator)) {
    return null;
  }
  const onChainSeparator = rawSeparator as Hex;
  const expectedSeparator = onChainSeparator.toLowerCase();
  const nonce = coerceUintBigint(rawNonce);
  if (nonce === null) return null;

  const matches = (name: string, version: string): boolean =>
    computeErc20PermitDomainSeparator(name, version, chainId, tokenAddress).toLowerCase() ===
    expectedSeparator;

  try {
    const raw5267 = await publicClient.readContract({
      address: tokenAddress,
      abi: EIP5267_DOMAIN_ABI,
      functionName: "eip712Domain",
    });
    const domain5267 = extractEip5267NameVersion(raw5267);
    if (domain5267) {
      if (!matches(domain5267.name, domain5267.version)) return null;
      return {
        tokenAddress,
        chainId,
        name: domain5267.name,
        version: domain5267.version,
        nonce,
        domainSeparator: onChainSeparator,
      };
    }
  } catch {
    // Tokens without EIP-5267 fall through to name()/version() discovery.
  }

  let name: string;
  try {
    const rawName = await publicClient.readContract({
      address: tokenAddress,
      abi: IERC20MetadataABI,
      functionName: "name",
    });
    if (typeof rawName !== "string" || rawName.length === 0) return null;
    name = rawName;
  } catch {
    return null;
  }

  let probedVersion: string | null = null;
  try {
    const rawVersion = await publicClient.readContract({
      address: tokenAddress,
      abi: ERC20_PERMIT_VERSION_ABI,
      functionName: "version",
    });
    if (typeof rawVersion === "string" && rawVersion.length > 0) {
      probedVersion = rawVersion;
    }
  } catch {
    probedVersion = null;
  }

  const candidateVersions: string[] = [];
  if (probedVersion !== null) {
    candidateVersions.push(probedVersion);
    for (const fallback of ["2", "1"]) {
      if (!candidateVersions.includes(fallback)) candidateVersions.push(fallback);
    }
  } else {
    candidateVersions.push("1", "2");
  }

  for (const version of candidateVersions) {
    if (matches(name, version)) {
      return {
        tokenAddress,
        chainId,
        name,
        version,
        nonce,
        domainSeparator: onChainSeparator,
      };
    }
  }
  return null;
}

export interface Erc20PermitDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: Address;
}

export interface Erc20PermitDomainInput {
  name: string;
  version: string;
  chainId: number | string;
  verifyingContract?: Address | string;
  tokenAddress?: Address | string;
  [key: string]: unknown;
}

export interface BuildErc20PermitTypedDataParams {
  domain: ResolvedErc20PermitDomain | Erc20PermitDomain | Erc20PermitDomainInput;
  owner: Address | string;
  spender: Address | string;
  value: bigint | string | number;
  nonce: bigint | string | number;
  deadline: bigint | string | number;
}

export interface Erc20PermitTypedData {
  domain: Erc20PermitDomain;
  types: {
    readonly Permit: readonly [
      { readonly name: "owner"; readonly type: "address" },
      { readonly name: "spender"; readonly type: "address" },
      { readonly name: "value"; readonly type: "uint256" },
      { readonly name: "nonce"; readonly type: "uint256" },
      { readonly name: "deadline"; readonly type: "uint256" },
    ];
  };
  primaryType: "Permit";
  message: {
    owner: Address;
    spender: Address;
    value: bigint;
    nonce: bigint;
    deadline: bigint;
  };
}

function parseUint256Like(value: unknown, label: string): bigint {
  if (typeof value === "bigint") {
    return assertUint256(value, label);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${label} must be a non-negative safe integer`);
    }
    return assertUint256(BigInt(value), label);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
      return assertUint256(BigInt(trimmed), label);
    }
    if (/^\d+$/.test(trimmed)) {
      return assertUint256(BigInt(trimmed), label);
    }
  }
  throw new RangeError(`${label} must be a uint256`);
}

export function buildErc20PermitTypedData(
  params: BuildErc20PermitTypedDataParams,
): Erc20PermitTypedData {
  if (!params || typeof params !== "object") {
    throw new TypeError("buildErc20PermitTypedData requires a params object");
  }
  const rawDomain = params.domain as unknown as Record<string, unknown>;
  if (!rawDomain || typeof rawDomain !== "object") {
    throw new Error("domain must be an EIP-712 permit domain");
  }
  if (typeof rawDomain.name !== "string" || rawDomain.name.length === 0) {
    throw new Error("domain.name must be a non-empty string");
  }
  if (typeof rawDomain.version !== "string") {
    throw new Error("domain.version must be a string");
  }
  const verifyingRaw =
    typeof rawDomain.verifyingContract === "string"
      ? rawDomain.verifyingContract
      : rawDomain.tokenAddress;
  if (typeof verifyingRaw !== "string") {
    throw new Error("domain.verifyingContract (or domain.tokenAddress) is required");
  }
  const domain: Erc20PermitDomain = {
    name: rawDomain.name,
    version: rawDomain.version,
    chainId: parseTicketChainId(rawDomain.chainId),
    verifyingContract: normalizeAddress(verifyingRaw, "domain.verifyingContract"),
  };

  return {
    domain,
    types: {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Permit",
    message: {
      owner: normalizeAddress(params.owner, "owner"),
      spender: normalizeAddress(params.spender, "spender"),
      value: parseUint256Like(params.value, "value"),
      nonce: parseUint256Like(params.nonce, "nonce"),
      deadline: parseUint256Like(params.deadline, "deadline"),
    },
  };
}

export function hashErc20PermitTypedData(
  params: BuildErc20PermitTypedDataParams,
): Hex {
  return hashTypedData(buildErc20PermitTypedData(params));
}

export interface SplitPermitSignature {
  value: bigint;
  deadline: bigint;
  v: number;
  r: Hex;
  s: Hex;
}

/**
 * Splits a canonical 65-byte low-s EOA signature into the flat `permit(v,r,s)`
 * tuple expected by OpenBetNativeRouter. Non-65-byte ERC-1271/ERC-6492 smart
 * wallet signatures return null so callers use EIP-5792 or standard approve.
 */
export function splitPermitSignature(
  signatureHex: Hex | string,
  value: bigint | string | number,
  deadline: bigint | string | number,
): SplitPermitSignature | null {
  const parsedValue = parseUint256Like(value, "value");
  const parsedDeadline = parseUint256Like(deadline, "deadline");
  if (typeof signatureHex !== "string" || !isValidLowSEcdsaSignatureShape(signatureHex as Hex)) {
    return null;
  }
  const v = Number.parseInt(signatureHex.slice(130, 132), 16);
  return {
    value: parsedValue,
    deadline: parsedDeadline,
    v,
    r: `0x${signatureHex.slice(2, 66)}` as Hex,
    s: `0x${signatureHex.slice(66, 130)}` as Hex,
  };
}
