/**
 * EVM resolverData decoding and membership helpers shared by the companion
 * server and keeper.
 */

import { decodeAbiParameters, getAddress, isAddress } from "viem";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export const RESOLVER_KIND = {
  SOCIAL_MULTISIG: "social-multisig",
  CHAINLINK: "chainlink",
  OPTIMISTIC: "optimistic",
  UNKNOWN: "unknown",
};

export const PRICE_MODE_NAMES = ["EXPIRY_GTE", "EXPIRY_LTE", "TOUCH_GTE", "TOUCH_LTE"];

export function normalizeEvmAddress(value, label = "address") {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error(`${label} is not a valid 20-byte address: ${String(value)}`);
  }
  const checksummed = getAddress(value);
  if (checksummed.toLowerCase() === ZERO_ADDRESS) {
    throw new Error(`${label} must not be the zero address`);
  }
  return checksummed.toLowerCase();
}

export function isZeroEvmAddress(value) {
  return typeof value === "string" && value.toLowerCase() === ZERO_ADDRESS;
}

export function tryNormalizeEvmAddress(value) {
  if (typeof value !== "string" || !isAddress(value)) return null;
  const normalized = value.toLowerCase();
  return normalized === ZERO_ADDRESS ? null : normalized;
}

const MULTISIG_TUPLE = {
  type: "tuple",
  components: [
    { name: "witnesses", type: "address[]" },
    { name: "threshold", type: "uint8" },
    { name: "allowEarlyResolve", type: "bool" },
    { name: "forbidStakedWitness", type: "bool" },
  ],
};

const CHAINLINK_TUPLE = {
  type: "tuple",
  components: [
    { name: "priceFeed", type: "address" },
    { name: "targetPrice", type: "int256" },
    { name: "mode", type: "uint8" },
    { name: "maxStaleness", type: "uint64" },
    { name: "touchChallengeWindow", type: "uint64" },
  ],
};

const OPTIMISTIC_TUPLE = {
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
};

export function decodeMultisigConfig(resolverData) {
  const [decoded] = decodeAbiParameters([MULTISIG_TUPLE], resolverData);
  return {
    witnesses: decoded.witnesses.map((address) => address.toLowerCase()),
    threshold: Number(decoded.threshold),
    allowEarlyResolve: Boolean(decoded.allowEarlyResolve),
    forbidStakedWitness: Boolean(decoded.forbidStakedWitness),
  };
}

export function decodeChainlinkConfig(resolverData) {
  const [decoded] = decodeAbiParameters([CHAINLINK_TUPLE], resolverData);
  const mode = Number(decoded.mode);
  return {
    priceFeed: decoded.priceFeed.toLowerCase(),
    targetPrice: BigInt(decoded.targetPrice),
    mode,
    modeName: PRICE_MODE_NAMES[mode] ?? "UNKNOWN",
    maxStaleness: BigInt(decoded.maxStaleness),
    touchChallengeWindow: BigInt(decoded.touchChallengeWindow),
  };
}

export function decodeOptimisticConfig(resolverData) {
  const [decoded] = decodeAbiParameters([OPTIMISTIC_TUPLE], resolverData);
  return {
    bondAmount: BigInt(decoded.bondAmount),
    challengeWindow: BigInt(decoded.challengeWindow),
    settlementBuffer: BigInt(decoded.settlementBuffer),
    arbiters: decoded.arbiters.map((address) => address.toLowerCase()),
    arbiterThreshold: Number(decoded.arbiterThreshold),
    allowEarlyPropose: Boolean(decoded.allowEarlyPropose),
    forbidStakedArbiter: Boolean(decoded.forbidStakedArbiter),
  };
}

/**
 * Resolves the resolver kind by matching configured deployment addresses, then
 * falls back to trying each config decoder.
 */
export function decodeResolverConfig({ resolverAddress, resolverData, deployments = {} }) {
  const normalizedResolver = resolverAddress ? resolverAddress.toLowerCase() : "";
  const contracts = deployments?.contracts ?? deployments ?? {};
  const matches = (key) =>
    contracts[key] && String(contracts[key]).toLowerCase() === normalizedResolver && normalizedResolver;

  const attempts = [];
  if (matches("optimisticBondResolver")) attempts.push(RESOLVER_KIND.OPTIMISTIC);
  if (matches("socialMultisigResolver")) attempts.push(RESOLVER_KIND.SOCIAL_MULTISIG);
  if (matches("chainlinkPriceResolver")) attempts.push(RESOLVER_KIND.CHAINLINK);
  attempts.push(
    RESOLVER_KIND.OPTIMISTIC,
    RESOLVER_KIND.SOCIAL_MULTISIG,
    RESOLVER_KIND.CHAINLINK,
  );

  const seen = new Set();
  for (const kind of attempts) {
    if (seen.has(kind)) continue;
    seen.add(kind);
    try {
      if (kind === RESOLVER_KIND.OPTIMISTIC) {
        return { kind, config: decodeOptimisticConfig(resolverData) };
      }
      if (kind === RESOLVER_KIND.SOCIAL_MULTISIG) {
        return { kind, config: decodeMultisigConfig(resolverData) };
      }
      if (kind === RESOLVER_KIND.CHAINLINK) {
        return { kind, config: decodeChainlinkConfig(resolverData) };
      }
    } catch {
      // Try next decoder.
    }
  }
  return { kind: RESOLVER_KIND.UNKNOWN, config: null };
}

export function getResolverMembers(kind, config) {
  if (!config) return [];
  if (kind === RESOLVER_KIND.SOCIAL_MULTISIG) return config.witnesses ?? [];
  if (kind === RESOLVER_KIND.OPTIMISTIC) return config.arbiters ?? [];
  return [];
}

export function computeEvmPoolPayout(pool, position) {
  if (!pool || !position) return 0n;
  const finalOutcome = Number(pool.finalOutcome);
  if (finalOutcome === 0) return BigInt(position.totalStake ?? 0n);
  if (finalOutcome > 32) return 0n;
  const index = finalOutcome - 1;
  const winStake = BigInt(position.outcomeStakes?.[index] ?? 0n);
  if (winStake === 0n) return 0n;
  const totalPool = BigInt(pool.totalPool ?? 0n);
  const outcomeTotal = BigInt(pool.outcomePools?.[index] ?? pool.outcomePool?.[index] ?? 0n);
  if (outcomeTotal === 0n) return 0n;
  return (winStake * totalPool) / outcomeTotal;
}

/**
 * Computes the claimable payout for `account` on a resolved OpenBetOrder.
 *
 * - RESOLVED orders only (`status === 3`), otherwise `0n`.
 * - Maker: unmatched remainder (unless already withdrawn) + matched maker stake,
 *   plus the filled taker stake when the maker wins.
 * - Filler: filled taker stake for VOID, taker + matched maker stake for
 *   TAKERS_WIN, and `0n` when the maker wins.
 */
export function computeEvmOrderPayout(order, userFill, userMatchedMaker, account) {
  if (!order || typeof account !== "string" || account.length === 0) return 0n;
  if (Number(order.status) !== 3) return 0n;
  const normalizedAccount = account.toLowerCase();
  const maker = order.maker ? String(order.maker).toLowerCase() : "";
  const finalOutcome = Number(order.finalOutcome ?? order.final_outcome ?? 0);
  const totalMakerStake = BigInt(order.totalMakerStake ?? order.total_maker_stake ?? 0n);
  const matchedMakerStake = BigInt(order.matchedMakerStake ?? order.matched_maker_stake ?? 0n);
  const filledTakerStake = BigInt(order.filledTakerStake ?? order.filled_taker_stake ?? 0n);
  const unmatchedWithdrawn = Boolean(
    order.unmatchedWithdrawn ?? order.unmatched_withdrawn ?? false,
  );

  if (normalizedAccount === maker) {
    const unmatchedRem = unmatchedWithdrawn ? 0n : totalMakerStake - matchedMakerStake;
    if (finalOutcome === 0) return unmatchedRem + matchedMakerStake;
    if (finalOutcome === 1) return unmatchedRem + matchedMakerStake + filledTakerStake;
    if (finalOutcome === 2) return unmatchedRem;
    return 0n;
  }

  const filled = BigInt(userFill ?? 0n);
  const matched = BigInt(userMatchedMaker ?? 0n);
  if (finalOutcome === 0) return filled;
  if (finalOutcome === 2) return filled + matched;
  return 0n;
}

export function computeEvmCorePayout(bet, account) {
  if (!bet || !account) return 0n;
  const normalized = account.toLowerCase();
  const maker = String(bet.maker).toLowerCase();
  const taker = String(bet.taker).toLowerCase();
  const finalOutcome = Number(bet.finalOutcome);
  if (finalOutcome === 0) {
    if (normalized === maker) return BigInt(bet.makerStake ?? 0n);
    if (normalized === taker) return BigInt(bet.takerStake ?? 0n);
    return 0n;
  }
  const winner = finalOutcome === 1 ? maker : taker;
  if (normalized !== winner) return 0n;
  return BigInt(bet.makerStake ?? 0n) + BigInt(bet.takerStake ?? 0n);
}
