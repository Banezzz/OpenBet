import {
  decodeAbiParameters,
  encodeAbiParameters,
  getAddress,
  isAddress,
  isHex,
  size,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";

import { formatTokenAmount } from "./math";

export const MAX_MULTISIG_WITNESSES = 32;
export const MIN_MAX_STALENESS = 60n;
export const MIN_TOUCH_CHALLENGE_WINDOW = 3600n;
export const MIN_OPTIMISTIC_CHALLENGE_WINDOW = 3600n;
export const MIN_OPTIMISTIC_SETTLEMENT_BUFFER = 3600n;
export const MAX_UINT8 = 255;
export const MAX_UINT64 = (1n << 64n) - 1n;
export const MAX_UINT80 = (1n << 80n) - 1n;
export const MAX_UINT128 = (1n << 128n) - 1n;
export const MIN_INT256 = -(1n << 255n);
export const MAX_INT256 = (1n << 255n) - 1n;

/**
 * True only for 0x-prefixed byte-aligned hex strings. `allowEmpty` permits the
 * empty byte string "0x" (for zero-length bytes fields); otherwise at least one
 * full byte is required. Odd-length hex such as "0x1" is always rejected.
 */
export function isByteHex(value: unknown, options: { allowEmpty?: boolean } = {}): value is Hex {
  if (typeof value !== "string" || !isHex(value) || value.length % 2 !== 0) return false;
  return options.allowEmpty ? value.length >= 2 : value.length >= 4;
}

export type PriceMode = 0 | 1 | 2 | 3;

export const PRICE_MODE = {
  EXPIRY_GTE: 0,
  EXPIRY_LTE: 1,
  TOUCH_GTE: 2,
  TOUCH_LTE: 3,
} as const satisfies Record<string, PriceMode>;

export interface MultisigConfig {
  witnesses: Address[];
  threshold: number;
  allowEarlyResolve: boolean;
  forbidStakedWitness: boolean;
}

export interface MultisigProof {
  outcome: number;
  signers: Address[];
  signatures: Hex[];
}

export interface ChainlinkConfig {
  priceFeed: Address;
  targetPrice: bigint;
  mode: PriceMode;
  maxStaleness: bigint;
  touchChallengeWindow: bigint;
}

export interface ChainlinkProof {
  isTouchClaim: boolean;
  roundId: bigint;
  nextRoundId: bigint;
}

export interface OptimisticConfig {
  bondAmount: bigint;
  challengeWindow: bigint;
  settlementBuffer: bigint;
  arbiters: Address[];
  arbiterThreshold: number;
  allowEarlyPropose: boolean;
  forbidStakedArbiter: boolean;
}

const MULTISIG_CONFIG_PARAM = {
  type: "tuple",
  components: [
    { name: "witnesses", type: "address[]" },
    { name: "threshold", type: "uint8" },
    { name: "allowEarlyResolve", type: "bool" },
    { name: "forbidStakedWitness", type: "bool" },
  ],
} as const;

const MULTISIG_PROOF_PARAM = {
  type: "tuple",
  components: [
    { name: "outcome", type: "uint8" },
    { name: "signers", type: "address[]" },
    { name: "signatures", type: "bytes[]" },
  ],
} as const;

const CHAINLINK_CONFIG_PARAM = {
  type: "tuple",
  components: [
    { name: "priceFeed", type: "address" },
    { name: "targetPrice", type: "int256" },
    { name: "mode", type: "uint8" },
    { name: "maxStaleness", type: "uint64" },
    { name: "touchChallengeWindow", type: "uint64" },
  ],
} as const;

const CHAINLINK_PROOF_PARAM = {
  type: "tuple",
  components: [
    { name: "isTouchClaim", type: "bool" },
    { name: "roundId", type: "uint80" },
    { name: "nextRoundId", type: "uint80" },
  ],
} as const;

const OPTIMISTIC_CONFIG_PARAM = {
  type: "tuple",
  components: [
    { name: "bondAmount", type: "uint256" },
    { name: "challengeWindow", type: "uint64" },
    { name: "settlementBuffer", type: "uint64" },
    { name: "arbiters", type: "address[]" },
    { name: "arbiterThreshold", type: "uint8" },
    { name: "allowEarlyPropose", type: "bool" },
    { name: "forbidStakedArbiter", type: "bool" },
  ],
} as const;

function normalizeAddress(value: string, label: string): Address {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new Error(`Invalid ${label} address: ${String(value)}`);
  }
  const checksummed = getAddress(value);
  if (checksummed === zeroAddress) {
    throw new Error(`${label} address must not be the zero address`);
  }
  return checksummed;
}

function assertUint(value: bigint, bits: number, label: string): void {
  const max = (1n << BigInt(bits)) - 1n;
  if (typeof value !== "bigint" || value < 0n || value > max) {
    throw new Error(`${label} must be a uint${bits}`);
  }
}

function assertUint8Number(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_UINT8) {
    throw new Error(`${label} must be an integer between 0 and ${MAX_UINT8}`);
  }
}

function validateWitnesses(witnesses: readonly string[]): Address[] {
  if (!Array.isArray(witnesses) || witnesses.length === 0 || witnesses.length > MAX_MULTISIG_WITNESSES) {
    throw new Error(`witnesses must contain between 1 and ${MAX_MULTISIG_WITNESSES} addresses`);
  }
  const normalized: Address[] = [];
  const seen = new Set<string>();
  for (const witness of witnesses) {
    const address = normalizeAddress(witness, "witness");
    const key = address.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`Duplicate witness address: ${address}`);
    }
    seen.add(key);
    normalized.push(address);
  }
  return normalized;
}

export function validateMultisigConfig(config: MultisigConfig): MultisigConfig {
  const witnesses = validateWitnesses(config.witnesses);
  if (
    !Number.isInteger(config.threshold) ||
    config.threshold < 1 ||
    config.threshold > witnesses.length
  ) {
    throw new Error(`threshold must be between 1 and witnesses.length (${witnesses.length})`);
  }
  if (typeof config.allowEarlyResolve !== "boolean" || typeof config.forbidStakedWitness !== "boolean") {
    throw new Error("allowEarlyResolve and forbidStakedWitness must be booleans");
  }
  return {
    witnesses,
    threshold: config.threshold,
    allowEarlyResolve: config.allowEarlyResolve,
    forbidStakedWitness: config.forbidStakedWitness,
  };
}

export function validateMultisigProof(proof: MultisigProof): MultisigProof {
  assertUint8Number(proof.outcome, "outcome");
  if (!Array.isArray(proof.signers) || !Array.isArray(proof.signatures)) {
    throw new Error("signers and signatures must be arrays");
  }
  if (proof.signers.length !== proof.signatures.length) {
    throw new Error("signers and signatures must have the same length");
  }
  const signers = proof.signers.map((signer, index) => normalizeAddress(signer, `signers[${index}]`));
  const signatures = proof.signatures.map((signature, index) => {
    if (!isByteHex(signature, { allowEmpty: false })) {
      throw new Error(`signatures[${index}] must be a non-empty even-length hex string`);
    }
    return signature.toLowerCase() as Hex;
  });
  return {
    outcome: proof.outcome,
    signers,
    signatures,
  };
}

function validateChainlinkMode(mode: number): PriceMode {
  if (mode !== 0 && mode !== 1 && mode !== 2 && mode !== 3) {
    throw new Error("mode must be one of 0 (EXPIRY_GTE), 1 (EXPIRY_LTE), 2 (TOUCH_GTE), 3 (TOUCH_LTE)");
  }
  return mode;
}

export function validateChainlinkConfig(config: ChainlinkConfig): ChainlinkConfig {
  const priceFeed = normalizeAddress(config.priceFeed, "priceFeed");
  if (typeof config.targetPrice !== "bigint" || config.targetPrice <= 0n) {
    throw new Error("targetPrice must be a positive int256");
  }
  if (config.targetPrice < MIN_INT256 || config.targetPrice > MAX_INT256) {
    throw new Error("targetPrice must fit in int256");
  }
  const mode = validateChainlinkMode(config.mode);
  if (typeof config.maxStaleness !== "bigint") {
    throw new Error("maxStaleness must be a bigint");
  }
  assertUint(config.maxStaleness, 64, "maxStaleness");
  if (config.maxStaleness < MIN_MAX_STALENESS) {
    throw new Error(`maxStaleness must be at least ${MIN_MAX_STALENESS.toString()} seconds`);
  }
  if (typeof config.touchChallengeWindow !== "bigint") {
    throw new Error("touchChallengeWindow must be a bigint");
  }
  assertUint(config.touchChallengeWindow, 64, "touchChallengeWindow");
  if (mode === 0 || mode === 1) {
    if (config.touchChallengeWindow !== 0n) {
      throw new Error("touchChallengeWindow must be 0 for EXPIRY_* modes");
    }
  } else if (config.touchChallengeWindow < MIN_TOUCH_CHALLENGE_WINDOW) {
    throw new Error(
      `touchChallengeWindow must be at least ${MIN_TOUCH_CHALLENGE_WINDOW.toString()} seconds for TOUCH_* modes`,
    );
  }
  return {
    priceFeed,
    targetPrice: config.targetPrice,
    mode,
    maxStaleness: config.maxStaleness,
    touchChallengeWindow: config.touchChallengeWindow,
  };
}

export function validateOptimisticConfig(config: OptimisticConfig): OptimisticConfig {
  if (typeof config.bondAmount !== "bigint") {
    throw new Error("bondAmount must be a bigint");
  }
  if (config.bondAmount <= 0n || config.bondAmount > MAX_UINT128) {
    throw new Error("bondAmount must be greater than 0 and at most uint128 max");
  }
  if (typeof config.challengeWindow !== "bigint") {
    throw new Error("challengeWindow must be a bigint");
  }
  assertUint(config.challengeWindow, 64, "challengeWindow");
  if (config.challengeWindow < MIN_OPTIMISTIC_CHALLENGE_WINDOW) {
    throw new Error(
      `challengeWindow must be at least ${MIN_OPTIMISTIC_CHALLENGE_WINDOW.toString()} seconds`,
    );
  }
  if (typeof config.settlementBuffer !== "bigint") {
    throw new Error("settlementBuffer must be a bigint");
  }
  assertUint(config.settlementBuffer, 64, "settlementBuffer");
  if (config.settlementBuffer < MIN_OPTIMISTIC_SETTLEMENT_BUFFER) {
    throw new Error(
      `settlementBuffer must be at least ${MIN_OPTIMISTIC_SETTLEMENT_BUFFER.toString()} seconds`,
    );
  }
  const arbiters = validateWitnesses(config.arbiters);
  if (
    !Number.isInteger(config.arbiterThreshold) ||
    config.arbiterThreshold < 1 ||
    config.arbiterThreshold > arbiters.length
  ) {
    throw new Error(
      `arbiterThreshold must be between 1 and arbiters.length (${arbiters.length})`,
    );
  }
  if (typeof config.allowEarlyPropose !== "boolean" || typeof config.forbidStakedArbiter !== "boolean") {
    throw new Error("allowEarlyPropose and forbidStakedArbiter must be booleans");
  }
  return {
    bondAmount: config.bondAmount,
    challengeWindow: config.challengeWindow,
    settlementBuffer: config.settlementBuffer,
    arbiters,
    arbiterThreshold: config.arbiterThreshold,
    allowEarlyPropose: config.allowEarlyPropose,
    forbidStakedArbiter: config.forbidStakedArbiter,
  };
}

export function validateChainlinkProof(proof: ChainlinkProof): ChainlinkProof {
  if (typeof proof.isTouchClaim !== "boolean") {
    throw new Error("isTouchClaim must be a boolean");
  }
  if (
    typeof proof.roundId !== "bigint" ||
    proof.roundId < 0n ||
    proof.roundId > MAX_UINT80
  ) {
    throw new Error("roundId must be a uint80");
  }
  if (
    typeof proof.nextRoundId !== "bigint" ||
    proof.nextRoundId < 0n ||
    proof.nextRoundId > MAX_UINT80
  ) {
    throw new Error("nextRoundId must be a uint80");
  }
  return {
    isTouchClaim: proof.isTouchClaim,
    roundId: proof.roundId,
    nextRoundId: proof.nextRoundId,
  };
}

/**
 * Encodes a single dynamic tuple argument `(BetTypes.MultisigConfig)` exactly
 * like Solidity `abi.encode(config)`. Because the struct contains a dynamic
 * array, the outer tuple starts with the 0x20 offset word expected by
 * `abi.decode(resolverData, (BetTypes.MultisigConfig))`.
 */
export function encodeMultisigConfig(config: MultisigConfig): Hex {
  const valid = validateMultisigConfig(config);
  return encodeAbiParameters([MULTISIG_CONFIG_PARAM], [valid]);
}

export function decodeMultisigConfig(data: Hex): MultisigConfig {
  if (typeof data !== "string" || !isHex(data)) {
    throw new Error("MultisigConfig data must be a hex string");
  }
  const [decoded] = decodeAbiParameters([MULTISIG_CONFIG_PARAM], data);
  return validateMultisigConfig({
    witnesses: [...decoded.witnesses],
    threshold: Number(decoded.threshold),
    allowEarlyResolve: decoded.allowEarlyResolve,
    forbidStakedWitness: decoded.forbidStakedWitness,
  });
}

/** Encodes `(BetTypes.MultisigProof)` as a single outer tuple (leading offset 0x20). */
export function encodeMultisigProof(proof: MultisigProof): Hex {
  const valid = validateMultisigProof(proof);
  return encodeAbiParameters([MULTISIG_PROOF_PARAM], [valid]);
}

export function decodeMultisigProof(data: Hex): MultisigProof {
  if (typeof data !== "string" || !isHex(data)) {
    throw new Error("MultisigProof data must be a hex string");
  }
  const [decoded] = decodeAbiParameters([MULTISIG_PROOF_PARAM], data);
  return validateMultisigProof({
    outcome: Number(decoded.outcome),
    signers: [...decoded.signers],
    signatures: decoded.signatures.map((signature) => signature as Hex),
  });
}

/** Encodes `(BetTypes.ChainlinkConfig)`; all fields are static so the tuple is flat. */
export function encodeChainlinkConfig(config: ChainlinkConfig): Hex {
  const valid = validateChainlinkConfig(config);
  return encodeAbiParameters([CHAINLINK_CONFIG_PARAM], [valid]);
}

export function decodeChainlinkConfig(data: Hex): ChainlinkConfig {
  if (typeof data !== "string" || !isHex(data)) {
    throw new Error("ChainlinkConfig data must be a hex string");
  }
  if (size(data) !== 160) {
    throw new Error("ChainlinkConfig data must be exactly 160 bytes");
  }
  const [decoded] = decodeAbiParameters([CHAINLINK_CONFIG_PARAM], data);
  return validateChainlinkConfig({
    priceFeed: decoded.priceFeed,
    targetPrice: decoded.targetPrice,
    mode: decoded.mode as number as PriceMode,
    maxStaleness: decoded.maxStaleness,
    touchChallengeWindow: decoded.touchChallengeWindow,
  });
}

/** Encodes `(BetTypes.ChainlinkProof)`; all fields are static so the tuple is flat. */
export function encodeChainlinkProof(proof: ChainlinkProof): Hex {
  const valid = validateChainlinkProof(proof);
  return encodeAbiParameters([CHAINLINK_PROOF_PARAM], [valid]);
}

export function decodeChainlinkProof(data: Hex): ChainlinkProof {
  if (typeof data !== "string" || !isHex(data)) {
    throw new Error("ChainlinkProof data must be a hex string");
  }
  if (size(data) !== 96) {
    throw new Error("ChainlinkProof data must be exactly 96 bytes");
  }
  const [decoded] = decodeAbiParameters([CHAINLINK_PROOF_PARAM], data);
  return validateChainlinkProof({
    isTouchClaim: decoded.isTouchClaim,
    roundId: decoded.roundId,
    nextRoundId: decoded.nextRoundId,
  });
}

/**
 * Encodes a single dynamic tuple argument `(IOptimisticBondResolver.OptimisticConfig)`
 * exactly like Solidity `abi.encode(config)`. The dynamic `arbiters` array makes
 * the struct dynamic, so the outer tuple starts with the 0x20 offset word expected
 * by `abi.decode(resolverData, (OptimisticConfig))`.
 */
export function encodeOptimisticConfig(config: OptimisticConfig): Hex {
  const valid = validateOptimisticConfig(config);
  return encodeAbiParameters([OPTIMISTIC_CONFIG_PARAM], [valid]);
}

export function decodeOptimisticConfig(data: Hex): OptimisticConfig {
  if (typeof data !== "string" || !isHex(data)) {
    throw new Error("OptimisticConfig data must be a hex string");
  }
  const [decoded] = decodeAbiParameters([OPTIMISTIC_CONFIG_PARAM], data);
  return validateOptimisticConfig({
    bondAmount: decoded.bondAmount,
    challengeWindow: decoded.challengeWindow,
    settlementBuffer: decoded.settlementBuffer,
    arbiters: [...decoded.arbiters],
    arbiterThreshold: Number(decoded.arbiterThreshold),
    allowEarlyPropose: decoded.allowEarlyPropose,
    forbidStakedArbiter: decoded.forbidStakedArbiter,
  });
}

/**
 * Formats a Chainlink target price for display using the feed's decimals.
 * Re-exported from math for convenience so callers can derive labels and
 * prices from the same amount formatter.
 */
export function formatChainlinkTargetPrice(targetPrice: bigint, decimals: number): string {
  return formatTokenAmount(targetPrice, decimals);
}
