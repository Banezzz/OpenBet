/**
 * Verified ticket relay logic for all 10 OpenBet ticket kinds:
 *   - 4 EVM kinds (mutual resolve, pool invite, witness vote, optimistic arbitrate)
 *   - 4 Solana kinds (mutual resolve, pool invite, witness vote, optimistic arbitrate)
 *   - EVM order invite (EIP-712 OpenBetOrder v1)
 *   - Solana order invite (Ed25519 OpenBetSolanaOrderInvite)
 */

import {
  encodeFunctionData,
  getAddress,
  hashTypedData,
  recoverAddress,
} from "viem";

import {
  IERC1271_ABI,
  OPENBET_CORE_ABI,
  OPENBET_ORDER_ABI,
  OPENBET_POOL_ABI,
} from "../lib/evm-abis.mjs";
import {
  RESOLVER_KIND,
  decodeResolverConfig,
  getResolverMembers,
  normalizeEvmAddress,
} from "../lib/evm-resolvers.mjs";
import {
  BET_DISCRIMINATOR,
  ORDER_DISCRIMINATOR,
  POOL_DISCRIMINATOR,
  bytesToHex,
  decodeBetAccount,
  decodeOrderAccount,
  decodeOrderFillAccount,
  decodePoolAccount,
  decodePoolPositionAccount,
  decodeWitnessSetAccount,
  deriveOrderFillPda,
  derivePositionPda,
  formatSolanaArbitrateVoteMessage,
  formatSolanaMutualResolveMessage,
  formatSolanaOrderInviteMessage,
  formatSolanaPoolInviteMessage,
  formatSolanaWitnessVoteMessage,
  parseSolanaPubkey,
  verifySolanaOffchainSignature,
} from "../lib/solana-wire.mjs";
import { CompanionHttpError } from "./errors.mjs";

const ZERO_EVM_ADDRESS = "0x0000000000000000000000000000000000000000";
const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
const IERC1271_MAGIC_RETURN =
  "0x1626ba7e00000000000000000000000000000000000000000000000000000000";
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

export const TICKET_KINDS = new Set([
  "evm-mutual-resolve",
  "evm-pool-invite",
  "evm-witness-vote",
  "evm-optimistic-arbitrate",
  "evm-order-invite",
  "solana-mutual-resolve",
  "solana-pool-invite",
  "solana-witness-vote",
  "solana-optimistic-arbitrate",
  "solana-order-invite",
]);

export const EVM_TICKET_KINDS = new Set([
  "evm-mutual-resolve",
  "evm-pool-invite",
  "evm-witness-vote",
  "evm-optimistic-arbitrate",
  "evm-order-invite",
]);

export function parseUintValue(value, label, max = (1n << 256n) - 1n) {
  if (value === undefined || value === null) {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} is required`);
  }
  let parsed;
  if (typeof value === "bigint") {
    parsed = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new CompanionHttpError(400, "invalid_ticket", `${label} must be a non-negative integer`);
    }
    parsed = BigInt(value);
  } else if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value.trim())) {
    parsed = BigInt(value.trim());
  } else {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} must be a non-negative integer`);
  }
  if (parsed < 0n || parsed > max) {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} is out of range`);
  }
  return parsed;
}

export function parseDeadlineValue(value, label) {
  if (value === undefined || value === null) {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} is required`);
  }
  if (typeof value === "bigint") {
    if (value < -(1n << 63n) || value > (1n << 63n) - 1n) {
      throw new CompanionHttpError(400, "invalid_ticket", `${label} is out of range`);
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      throw new CompanionHttpError(400, "invalid_ticket", `${label} must be an integer`);
    }
    return BigInt(value);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw new CompanionHttpError(400, "invalid_ticket", `${label} must be a decimal integer`);
}

export function parseChainId(value) {
  const parsed = parseUintValue(value, "chainId", BigInt(Number.MAX_SAFE_INTEGER));
  if (parsed <= 0n) throw new CompanionHttpError(400, "invalid_ticket", "chainId must be positive");
  return Number(parsed);
}

export function parseTickOutcome(value, label, { max = 255 } = {}) {
  const parsed = parseUintValue(value, label, BigInt(max));
  return Number(parsed);
}

export function parseEvmTicketAddress(value, label) {
  if (typeof value !== "string") {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} must be an EVM address`);
  }
  try {
    return normalizeEvmAddress(value, label);
  } catch (error) {
    throw new CompanionHttpError(400, "invalid_ticket", error.message);
  }
}

export function parseEvmBettor(value, label = "bettor") {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} must be a 20-byte EVM address`);
  }
  const checksummed = getAddress(value);
  if (checksummed.toLowerCase() === ZERO_EVM_ADDRESS) {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} must not be the zero address`);
  }
  return checksummed.toLowerCase();
}

export function parseSolanaPubkeyExact(value, label, { allowDefault = false } = {}) {
  if (typeof value !== "string") {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} must be a Base58 public key`);
  }
  const parsed = parseSolanaPubkey(value, { allowDefault });
  if (parsed === null || parsed !== value) {
    throw new CompanionHttpError(400, "invalid_ticket", `${label} is not a valid 32-byte Base58 public key`);
  }
  return value;
}

export function parseSolanaKind(ticket, label = "kind") {
  const raw = ticket.kind ?? ticket.marketKind;
  const kind = typeof raw === "string" ? raw.trim().toLowerCase() : raw;
  if (kind === "core" || kind === 1 || kind === "1") return "core";
  if (kind === "pool" || kind === 2 || kind === "2") return "pool";
  if (kind === "order" || kind === 3 || kind === "3") return "order";
  throw new CompanionHttpError(400, "invalid_ticket", `${label} must be "core", "pool", or "order"`);
}

export function canonicalTicketMarketId(ticket, names) {
  for (const name of names) {
    if (ticket[name] !== undefined && ticket[name] !== null) {
      return parseUintValue(ticket[name], name, (1n << 256n) - 1n).toString();
    }
  }
  throw new CompanionHttpError(400, "invalid_ticket", `${names[0]} is required`);
}

export function canonicalEvmSignature(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value) || value.length % 2 !== 0) {
    throw new CompanionHttpError(400, "invalid_ticket", "signature must be 0x-prefixed hex bytes");
  }
  if (value.length <= 2) {
    throw new CompanionHttpError(400, "invalid_ticket", "signature must not be empty");
  }
  return value;
}

export function isLowSEcdsaSignatureShape(signature) {
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) return false;
  const r = BigInt(`0x${signature.slice(2, 66)}`);
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = Number.parseInt(signature.slice(130, 132), 16);
  return r > 0n && r < SECP256K1_N && s > 0n && s <= SECP256K1_HALF_N && (v === 27 || v === 28);
}

export function createTicketVerifier({
  db,
  getEvmClient,
  getSolanaClient,
  evmDeployments,
  solanaPrograms,
  solanaRpcs,
  resolveNowSeconds,
}) {
  function evmDeploymentContracts(chainId) {
    return evmDeployments[String(chainId)]?.contracts ?? {};
  }

  async function verifyEvmSigner({ chainId, signer, signature, digest }) {
    let recovered = null;
    if (isLowSEcdsaSignatureShape(signature)) {
      try {
        recovered = (await recoverAddress({ hash: digest, signature })).toLowerCase();
      } catch {
        recovered = null;
      }
    }
    if (recovered !== null && recovered === signer) {
      return { scheme: "eoa", recovered };
    }

    const client = getEvmClient(chainId);
    if (!client) {
      throw new CompanionHttpError(
        400,
        "erc1271_rpc_required",
        "signature does not recover to signer and no EVM RPC is configured for ERC-1271 verification",
      );
    }
    let code;
    try {
      code = await client.getCode(signer);
    } catch {
      throw new CompanionHttpError(400, "erc1271_validation_failed", "failed to read signer bytecode");
    }
    if (!code || code === "0x") {
      throw new CompanionHttpError(400, "invalid_signature", "invalid signature and signer has no contract bytecode");
    }
    let rawReturn;
    try {
      const data = encodeFunctionData({
        abi: IERC1271_ABI,
        functionName: "isValidSignature",
        args: [digest, signature],
      });
      rawReturn = await client.call(signer, data);
    } catch {
      throw new CompanionHttpError(400, "erc1271_validation_failed", "IERC1271.isValidSignature call failed");
    }
    if (
      typeof rawReturn !== "string" ||
      rawReturn.length !== 66 ||
      rawReturn.toLowerCase() !== IERC1271_MAGIC_RETURN
    ) {
      throw new CompanionHttpError(400, "invalid_signature", "IERC1271 magic value mismatch");
    }
    return { scheme: "erc1271", recovered: null };
  }

  function normalizeKindHint(kindHint) {
    if (kindHint === "core" || kindHint === "Core" || kindHint === 1 || kindHint === "1") return "core";
    if (kindHint === "pool" || kindHint === "Pool" || kindHint === 2 || kindHint === "2") return "pool";
    if (kindHint === "order" || kindHint === "Order" || kindHint === 3 || kindHint === "3") return "order";
    return null;
  }

  async function fetchEvmMarketForMembership({ chainId, contractAddress, marketId, kindHint }) {
    kindHint = normalizeKindHint(kindHint);
    const client = getEvmClient(chainId);
    if (!client) return null;
    const tryCore = async () => {
      const bet = await client.readContract({
        address: contractAddress,
        abi: OPENBET_CORE_ABI,
        functionName: "getBet",
        args: [BigInt(marketId)],
      });
      if (!bet || Number(bet.status) === 0) return null;
      return {
        kind: "core",
        market: bet,
        resolver: bet.resolver.toLowerCase(),
        resolverData: bet.resolverData,
      };
    };
    const tryPool = async () => {
      const pool = await client.readContract({
        address: contractAddress,
        abi: OPENBET_POOL_ABI,
        functionName: "getPool",
        args: [BigInt(marketId)],
      });
      if (!pool || Number(pool.status) === 0) return null;
      return {
        kind: "pool",
        market: pool,
        resolver: pool.resolver.toLowerCase(),
        resolverData: pool.resolverData,
      };
    };
    const tryOrder = async () => {
      const order = await client.readContract({
        address: contractAddress,
        abi: OPENBET_ORDER_ABI,
        functionName: "getOrder",
        args: [BigInt(marketId)],
      });
      if (!order || Number(order.status) === 0) return null;
      return {
        kind: "order",
        market: order,
        resolver: order.resolver.toLowerCase(),
        resolverData: order.resolverData,
      };
    };

    if (kindHint === "core") {
      try {
        return await tryCore();
      } catch {
        return null;
      }
    }
    if (kindHint === "pool") {
      try {
        return await tryPool();
      } catch {
        return null;
      }
    }
    if (kindHint === "order") {
      try {
        return await tryOrder();
      } catch {
        return null;
      }
    }
    for (const attempt of [tryCore, tryPool, tryOrder]) {
      try {
        const found = await attempt();
        if (found) return found;
      } catch {
        // Try next ABI.
      }
    }
    return null;
  }

  function isEvmAccountStakedOnIndexedMarket(row, accountLower) {
    if (row.kind === "core") {
      const status = Number(row.status);
      const maker = row.maker ? row.maker.toLowerCase() : "";
      const taker = row.taker ? row.taker.toLowerCase() : "";
      if (status === 1) return accountLower === maker;
      if (status === 2 || status === 4) {
        return accountLower === maker || (taker !== ZERO_EVM_ADDRESS && accountLower === taker);
      }
      return false;
    }
    if (row.kind === "order") {
      if (row.maker && row.maker.toLowerCase() === accountLower) return true;
      const pos = db
        .prepare(
          "SELECT fill_amount FROM evm_order_positions WHERE chain_id = ? AND contract_address = ? AND market_id = ? AND user_address = ?",
        )
        .get(row.chain_id, row.contract_address, row.market_id, accountLower);
      return Boolean(pos && BigInt(pos.fill_amount ?? "0") > 0n);
    }
    const pos = db
      .prepare(
        "SELECT total_stake FROM evm_positions WHERE chain_id = ? AND kind = 'pool' AND contract_address = ? AND market_id = ? AND account = ?",
      )
      .get(row.chain_id, row.contract_address, row.market_id, accountLower);
    return Boolean(pos && BigInt(pos.total_stake ?? "0") > 0n);
  }

  async function verifyEvmMembership(context) {
    const { ticketKind, chainId, signer, marketContract, marketId, ticketResolver, kindHint } = context;
    const rows = db
      .prepare(
        "SELECT * FROM evm_markets WHERE chain_id = ? AND contract_address = ? AND market_id = ?",
      )
      .all(chainId, marketContract.toLowerCase(), marketId);
    const row = rows.find((candidate) =>
      ticketKind === "evm-mutual-resolve"
        ? candidate.kind === "core"
        : ticketKind === "evm-pool-invite"
          ? candidate.kind === "pool"
          : ticketKind === "evm-order-invite"
            ? candidate.kind === "order"
            : true,
    );

    if (row) {
      if (ticketKind === "evm-mutual-resolve") {
        const maker = row.maker ? row.maker.toLowerCase() : "";
        const taker = row.taker ? row.taker.toLowerCase() : "";
        if (signer !== maker && signer !== taker) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the bet maker or taker");
        }
        return;
      }
      if (ticketKind === "evm-pool-invite") {
        const gateSigner = row.gate_signer ? row.gate_signer.toLowerCase() : "";
        if (!gateSigner || gateSigner === ZERO_EVM_ADDRESS || signer !== gateSigner) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the pool gateSigner");
        }
        return;
      }
      if (ticketKind === "evm-order-invite") {
        const gateSigner = row.gate_signer ? row.gate_signer.toLowerCase() : "";
        if (!gateSigner || gateSigner === ZERO_EVM_ADDRESS || signer !== gateSigner) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the order gateSigner");
        }
        if (Number(row.status) !== 1) {
          throw new CompanionHttpError(400, "order_not_open", "order is not open");
        }
        return;
      }
      if (ticketKind === "evm-witness-vote") {
        if (ticketResolver && row.resolver && row.resolver.toLowerCase() !== ticketResolver) {
          throw new CompanionHttpError(400, "resolver_mismatch", "ticket resolver does not match market resolver");
        }
        const members = JSON.parse(row.members_json || "[]").map((address) => address.toLowerCase());
        if (row.resolver_kind !== RESOLVER_KIND.SOCIAL_MULTISIG) {
          throw new CompanionHttpError(403, "unauthorized_signer", "market does not use a social multisig resolver");
        }
        if (!members.includes(signer)) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not a configured witness");
        }
        const cfg = row.resolver_config_json ? JSON.parse(row.resolver_config_json) : null;
        if (cfg?.forbidStakedWitness && isEvmAccountStakedOnIndexedMarket(row, signer)) {
          throw new CompanionHttpError(403, "staked_member_forbidden", "staked witness is forbidden by market config");
        }
        return;
      }
      if (ticketKind === "evm-optimistic-arbitrate") {
        if (ticketResolver && row.resolver && row.resolver.toLowerCase() !== ticketResolver) {
          throw new CompanionHttpError(400, "resolver_mismatch", "ticket resolver does not match market resolver");
        }
        const members = JSON.parse(row.members_json || "[]").map((address) => address.toLowerCase());
        if (row.resolver_kind !== RESOLVER_KIND.OPTIMISTIC) {
          throw new CompanionHttpError(403, "unauthorized_signer", "market does not use OptimisticBondResolver");
        }
        if (!members.includes(signer)) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not a configured arbiter");
        }
        const cfg = row.resolver_config_json ? JSON.parse(row.resolver_config_json) : null;
        if (cfg?.forbidStakedArbiter && isEvmAccountStakedOnIndexedMarket(row, signer)) {
          throw new CompanionHttpError(403, "staked_member_forbidden", "staked arbiter is forbidden by market config");
        }
        return;
      }
    }

    const client = getEvmClient(chainId);
    if (!client) return; // Not indexed and no RPC configured: signature-only acceptance.

    let fetched;
    try {
      if (ticketKind === "evm-mutual-resolve") {
        const bet = await client.readContract({
          address: marketContract,
          abi: OPENBET_CORE_ABI,
          functionName: "getBet",
          args: [BigInt(marketId)],
        });
        if (bet && Number(bet.status) !== 0) {
          fetched = { kind: "core", market: bet, resolver: bet.resolver.toLowerCase(), resolverData: bet.resolverData };
        }
      } else if (ticketKind === "evm-pool-invite") {
        const pool = await client.readContract({
          address: marketContract,
          abi: OPENBET_POOL_ABI,
          functionName: "getPool",
          args: [BigInt(marketId)],
        });
        if (pool && Number(pool.status) !== 0) {
          fetched = { kind: "pool", market: pool, resolver: pool.resolver.toLowerCase(), resolverData: pool.resolverData };
        }
      } else if (ticketKind === "evm-order-invite") {
        const order = await client.readContract({
          address: marketContract,
          abi: OPENBET_ORDER_ABI,
          functionName: "getOrder",
          args: [BigInt(marketId)],
        });
        if (order && Number(order.status) !== 0) {
          fetched = { kind: "order", market: order, resolver: order.resolver.toLowerCase(), resolverData: order.resolverData };
        }
      } else {
        fetched = await fetchEvmMarketForMembership({
          chainId,
          contractAddress: marketContract,
          marketId,
          kindHint,
        });
      }
    } catch {
      throw new CompanionHttpError(400, "membership_check_failed", "failed to read market for membership verification");
    }

    if (!fetched) {
      throw new CompanionHttpError(403, "unauthorized_signer", "market not found for membership verification");
    }

    if (ticketKind === "evm-mutual-resolve") {
      const maker = String(fetched.market.maker).toLowerCase();
      const taker = String(fetched.market.taker).toLowerCase();
      if (signer !== maker && signer !== taker) {
        throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the bet maker or taker");
      }
      return;
    }
    if (ticketKind === "evm-pool-invite") {
      const gateSigner = String(fetched.market.gateSigner ?? fetched.market.gate_signer ?? "").toLowerCase();
      if (!gateSigner || gateSigner === ZERO_EVM_ADDRESS || signer !== gateSigner) {
        throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the pool gateSigner");
      }
      return;
    }
    if (ticketKind === "evm-order-invite") {
      const gateSigner = String(fetched.market.gateSigner ?? fetched.market.gate_signer ?? "").toLowerCase();
      if (!gateSigner || gateSigner === ZERO_EVM_ADDRESS || signer !== gateSigner) {
        throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the order gateSigner");
      }
      if (Number(fetched.market.status) !== 1) {
        throw new CompanionHttpError(400, "order_not_open", "order is not open");
      }
      return;
    }

    if (ticketResolver && fetched.resolver !== ticketResolver) {
      throw new CompanionHttpError(400, "resolver_mismatch", "ticket resolver does not match market resolver");
    }
    const decoded = decodeResolverConfig({
      resolverAddress: fetched.resolver,
      resolverData: fetched.resolverData,
      deployments: evmDeployments[String(chainId)],
    });
    if (ticketKind === "evm-witness-vote") {
      if (decoded.kind !== RESOLVER_KIND.SOCIAL_MULTISIG) {
        throw new CompanionHttpError(403, "unauthorized_signer", "market does not use a social multisig resolver");
      }
    } else if (ticketKind === "evm-optimistic-arbitrate") {
      if (decoded.kind !== RESOLVER_KIND.OPTIMISTIC) {
        throw new CompanionHttpError(403, "unauthorized_signer", "market does not use OptimisticBondResolver");
      }
    }
    const members = getResolverMembers(decoded.kind, decoded.config);
    if (!members.includes(signer)) {
      throw new CompanionHttpError(403, "unauthorized_signer", "signer is not an authorized member");
    }
    const forbidStaked =
      ticketKind === "evm-witness-vote"
        ? Boolean(decoded.config?.forbidStakedWitness)
        : Boolean(decoded.config?.forbidStakedArbiter);
    if (forbidStaked) {
      let hasStake = false;
      if (fetched.kind === "core") {
        const status = Number(fetched.market.status);
        const maker = String(fetched.market.maker).toLowerCase();
        const taker = String(fetched.market.taker).toLowerCase();
        hasStake =
          (status === 1 && signer === maker) ||
          ((status === 2 || status === 4) && (signer === maker || signer === taker));
      } else if (fetched.kind === "order") {
        const maker = String(fetched.market.maker).toLowerCase();
        if (signer === maker) {
          hasStake = true;
        } else {
          try {
            hasStake = Boolean(
              await client.readContract({
                address: marketContract,
                abi: OPENBET_ORDER_ABI,
                functionName: "hasStake",
                args: [BigInt(marketId), signer],
              }),
            );
          } catch {
            const fill = BigInt(
              await client.readContract({
                address: marketContract,
                abi: OPENBET_ORDER_ABI,
                functionName: "userFill",
                args: [BigInt(marketId), signer],
              }),
            );
            hasStake = fill > 0n;
          }
        }
      } else {
        try {
          hasStake = Boolean(
            await client.readContract({
              address: marketContract,
              abi: OPENBET_POOL_ABI,
              functionName: "hasStake",
              args: [BigInt(marketId), signer],
            }),
          );
        } catch {
          const stake = BigInt(
            await client.readContract({
              address: marketContract,
              abi: OPENBET_POOL_ABI,
              functionName: "userTotalStake",
              args: [BigInt(marketId), signer],
            }),
          );
          hasStake = stake > 0n;
        }
      }
      if (hasStake) {
        throw new CompanionHttpError(403, "staked_member_forbidden", "staked member is forbidden by market config");
      }
    }
  }

  async function verifyAndNormalizeEvmTicket(ticket) {
    const ticketKind = ticket.ticketKind;
    const chainId = parseChainId(ticket.chainId);
    const contracts = evmDeploymentContracts(chainId);
    const signer = parseEvmTicketAddress(ticket.signer, "signer");
    const signature = canonicalEvmSignature(ticket.signature);

    let digest;
    let normalized;
    let marketKeyDefault;
    let membership;
    let outcomeForIntent = null;
    let refundForIntent = null;
    let bettorCanonical = null;

    const nowSec = BigInt(resolveNowSeconds());

    if (ticketKind === "evm-mutual-resolve") {
      const core = parseEvmTicketAddress(
        ticket.core ?? ticket.coreAddress ?? ticket.verifyingContract ?? contracts.core,
        "core",
      );
      const betId = canonicalTicketMarketId(ticket, ["betId", "marketId"]);
      const outcome = parseTickOutcome(ticket.outcome, "outcome", { max: 2 });
      const deadlineVal = parseUintValue(ticket.deadline, "deadline");
      if (deadlineVal < nowSec) {
        throw new CompanionHttpError(400, "signature_expired", "mutual resolve ticket deadline has expired");
      }
      const deadline = deadlineVal.toString();
      digest = hashTypedData({
        domain: { name: "OpenBetCore", version: "1", chainId, verifyingContract: getAddress(core) },
        types: {
          MutualResolve: [
            { name: "betId", type: "uint256" },
            { name: "outcome", type: "uint8" },
            { name: "deadline", type: "uint256" },
          ],
        },
        primaryType: "MutualResolve",
        message: { betId: BigInt(betId), outcome, deadline: BigInt(deadline) },
      });
      normalized = {
        ...ticket,
        ticketKind,
        chainId,
        core,
        betId,
        outcome,
        deadline,
        signer,
        signature,
      };
      marketKeyDefault = `evm:${chainId}:core:${core}:${betId}`;
      membership = {
        ticketKind,
        chainId,
        signer,
        marketContract: core,
        marketId: betId,
        kindHint: "core",
      };
      outcomeForIntent = String(outcome);
    } else if (ticketKind === "evm-pool-invite") {
      const pool = parseEvmTicketAddress(
        ticket.pool ?? ticket.poolAddress ?? ticket.verifyingContract ?? contracts.pool,
        "pool",
      );
      const poolId = canonicalTicketMarketId(ticket, ["poolId", "marketId"]);
      const bettor = parseEvmBettor(ticket.bettor, "bettor");
      const deadlineVal = parseUintValue(ticket.deadline, "deadline");
      if (deadlineVal < nowSec) {
        throw new CompanionHttpError(400, "signature_expired", "pool invite ticket deadline has expired");
      }
      const deadline = deadlineVal.toString();
      digest = hashTypedData({
        domain: { name: "OpenBetPool", version: "1", chainId, verifyingContract: getAddress(pool) },
        types: {
          PoolInvite: [
            { name: "poolId", type: "uint256" },
            { name: "bettor", type: "address" },
            { name: "deadline", type: "uint256" },
          ],
        },
        primaryType: "PoolInvite",
        message: { poolId: BigInt(poolId), bettor: getAddress(bettor), deadline: BigInt(deadline) },
      });
      normalized = {
        ...ticket,
        ticketKind,
        chainId,
        pool,
        poolId,
        bettor,
        deadline,
        signer,
        signature,
      };
      marketKeyDefault = `evm:${chainId}:pool:${pool}:${poolId}`;
      membership = {
        ticketKind,
        chainId,
        signer,
        marketContract: pool,
        marketId: poolId,
        kindHint: "pool",
      };
      bettorCanonical = bettor;
    } else if (ticketKind === "evm-witness-vote") {
      const resolver = parseEvmTicketAddress(
        ticket.resolver ??
          ticket.resolverAddress ??
          ticket.verifyingContract ??
          contracts.socialMultisigResolver,
        "resolver",
      );
      const core = parseEvmTicketAddress(ticket.core ?? ticket.coreAddress ?? ticket.marketContract, "core");
      const marketId = canonicalTicketMarketId(ticket, ["marketId", "betId", "poolId", "orderId"]);
      const outcome = parseTickOutcome(ticket.outcome, "outcome");
      digest = hashTypedData({
        domain: {
          name: "OpenBetSocialMultisigResolver",
          version: "1",
          chainId,
          verifyingContract: getAddress(resolver),
        },
        types: {
          WitnessVote: [
            { name: "core", type: "address" },
            { name: "marketId", type: "uint256" },
            { name: "outcome", type: "uint8" },
          ],
        },
        primaryType: "WitnessVote",
        message: { core: getAddress(core), marketId: BigInt(marketId), outcome },
      });
      normalized = {
        ...ticket,
        ticketKind,
        chainId,
        resolver,
        core,
        marketId,
        outcome,
        signer,
        signature,
      };
      marketKeyDefault = `evm:${chainId}:market:${core}:${marketId}`;
      membership = {
        ticketKind,
        chainId,
        signer,
        marketContract: core,
        marketId,
        ticketResolver: resolver,
        kindHint: ticket.marketKind ?? ticket.kind,
      };
      outcomeForIntent = String(outcome);
    } else if (ticketKind === "evm-optimistic-arbitrate") {
      const resolver = parseEvmTicketAddress(
        ticket.resolver ??
          ticket.optimisticBondResolver ??
          ticket.resolverAddress ??
          ticket.verifyingContract ??
          contracts.optimisticBondResolver,
        "resolver",
      );
      const core = parseEvmTicketAddress(ticket.core ?? ticket.coreAddress ?? ticket.marketContract, "core");
      const marketId = canonicalTicketMarketId(ticket, ["marketId", "betId", "poolId", "orderId"]);
      const rulingOutcome = parseTickOutcome(ticket.rulingOutcome ?? ticket.outcome, "rulingOutcome");
      if (typeof ticket.refundBothBonds !== "boolean") {
        throw new CompanionHttpError(400, "invalid_ticket", "refundBothBonds must be a boolean");
      }
      const refundBothBonds = ticket.refundBothBonds;
      digest = hashTypedData({
        domain: {
          name: "OpenBetOptimisticBondResolver",
          version: "1",
          chainId,
          verifyingContract: getAddress(resolver),
        },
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
          core: getAddress(core),
          marketId: BigInt(marketId),
          rulingOutcome,
          refundBothBonds,
        },
      });
      normalized = {
        ...ticket,
        ticketKind,
        chainId,
        resolver,
        core,
        marketId,
        rulingOutcome,
        refundBothBonds,
        signer,
        signature,
      };
      marketKeyDefault = `evm:${chainId}:market:${core}:${marketId}`;
      membership = {
        ticketKind,
        chainId,
        signer,
        marketContract: core,
        marketId,
        ticketResolver: resolver,
        kindHint: ticket.marketKind ?? ticket.kind,
      };
      outcomeForIntent = String(rulingOutcome);
      refundForIntent = refundBothBonds ? "1" : "0";
    } else if (ticketKind === "evm-order-invite") {
      const order = parseEvmTicketAddress(
        ticket.order ??
          ticket.orderAddress ??
          ticket.marketContract ??
          ticket.verifyingContract ??
          contracts.order,
        "order",
      );
      const orderId = canonicalTicketMarketId(ticket, ["orderId", "marketId"]);
      const filler = parseEvmBettor(ticket.filler, "filler");
      const deadlineVal = parseUintValue(ticket.deadline, "deadline");
      if (deadlineVal < nowSec) {
        throw new CompanionHttpError(400, "signature_expired", "order invite ticket deadline has expired");
      }
      const deadline = deadlineVal.toString();
      digest = hashTypedData({
        domain: { name: "OpenBetOrder", version: "1", chainId, verifyingContract: getAddress(order) },
        types: {
          OrderInvite: [
            { name: "orderId", type: "uint256" },
            { name: "filler", type: "address" },
            { name: "deadline", type: "uint256" },
          ],
        },
        primaryType: "OrderInvite",
        message: { orderId: BigInt(orderId), filler: getAddress(filler), deadline: BigInt(deadline) },
      });
      normalized = {
        ...ticket,
        ticketKind,
        chainId,
        order,
        orderId,
        filler,
        deadline,
        signer,
        signature,
      };
      marketKeyDefault = `evm:${chainId}:${order}:${orderId}`;
      membership = {
        ticketKind,
        chainId,
        signer,
        marketContract: order,
        marketId: orderId,
        kindHint: "order",
      };
      bettorCanonical = filler;
    } else {
      throw new CompanionHttpError(400, "unsupported_ticket_kind", `unsupported ticketKind: ${String(ticketKind)}`);
    }

    if (typeof digest !== "string") {
      throw new CompanionHttpError(400, "invalid_ticket", "failed to build EIP-712 digest");
    }
    const signatureInfo = await verifyEvmSigner({ chainId, signer, signature, digest });
    normalized.signatureScheme = signatureInfo.scheme;
    await verifyEvmMembership(membership);

    return {
      normalized,
      signerCanonical: signer,
      marketKeyDefault,
      outcomeForIntent,
      refundForIntent,
      bettorCanonical,
      deadlineCanonical: normalized.deadline ?? null,
    };
  }

  function findSolanaClusterForProgram(programId, preferredCluster) {
    const configuredClustersForProgram = Object.entries(solanaPrograms)
      .filter(([, configuredProgram]) => configuredProgram === programId)
      .map(([cluster]) => cluster);

    if (preferredCluster && typeof preferredCluster === "string") {
      const configuredOnPreferred = solanaPrograms[preferredCluster];
      if (configuredOnPreferred && configuredOnPreferred !== programId) {
        throw new CompanionHttpError(
          400,
          "cluster_mismatch",
          `programId does not match configured program for Solana cluster ${preferredCluster}`,
        );
      }
      if (
        configuredClustersForProgram.length > 0 &&
        !configuredClustersForProgram.includes(preferredCluster)
      ) {
        throw new CompanionHttpError(
          400,
          "cluster_mismatch",
          `ticket cluster ${preferredCluster} does not match configured cluster for programId`,
        );
      }
      return preferredCluster;
    }

    if (configuredClustersForProgram.length > 0) {
      const withRpc = configuredClustersForProgram.find((c) => Boolean(solanaRpcs[c]));
      return withRpc ?? configuredClustersForProgram[0];
    }

    const rpcClusters = Object.keys(solanaRpcs);
    if (Object.keys(solanaPrograms).length === 0 && rpcClusters.length === 1) {
      return rpcClusters[0];
    }
    return null;
  }

  function indexedSolanaMarket(programId, address, preferredCluster) {
    if (preferredCluster) {
      const bet = db
        .prepare("SELECT * FROM solana_bets WHERE cluster = ? AND program_id = ? AND address = ?")
        .get(preferredCluster, programId, address);
      if (bet) return { kind: "core", row: bet, cluster: preferredCluster };
      const pool = db
        .prepare("SELECT * FROM solana_pools WHERE cluster = ? AND program_id = ? AND address = ?")
        .get(preferredCluster, programId, address);
      if (pool) return { kind: "pool", row: pool, cluster: preferredCluster };
      const order = db
        .prepare("SELECT * FROM solana_orders WHERE cluster = ? AND program_id = ? AND address = ?")
        .get(preferredCluster, programId, address);
      if (order) return { kind: "order", row: order, cluster: preferredCluster };
    }
    const bet = db
      .prepare("SELECT * FROM solana_bets WHERE program_id = ? AND address = ? LIMIT 1")
      .get(programId, address);
    if (bet) return { kind: "core", row: bet, cluster: bet.cluster };
    const pool = db
      .prepare("SELECT * FROM solana_pools WHERE program_id = ? AND address = ? LIMIT 1")
      .get(programId, address);
    if (pool) return { kind: "pool", row: pool, cluster: pool.cluster };
    const order = db
      .prepare("SELECT * FROM solana_orders WHERE program_id = ? AND address = ? LIMIT 1")
      .get(programId, address);
    if (order) return { kind: "order", row: order, cluster: order.cluster };
    return null;
  }

  async function fetchSolanaAccountSafe(client, address) {
    try {
      const info = await client.getAccountInfo(address);
      if (!info) return null;
      return info;
    } catch {
      return null;
    }
  }

  async function resolveSolanaAccountMembers({ resolver, programId, client }) {
    if (!resolver) return [];
    if (resolver.kind === "SocialMultisigInline") {
      return resolver.config.witnesses ?? [];
    }
    if (resolver.kind === "SocialMultisigSet") {
      if (!client) return [];
      const info = await fetchSolanaAccountSafe(client, resolver.config.witnessSet);
      if (!info || info.owner !== programId) return [];
      try {
        return decodeWitnessSetAccount(info.data).witnesses;
      } catch {
        return [];
      }
    }
    if (resolver.kind === "OptimisticBond") {
      const arbiters = resolver.config.arbiters;
      if (arbiters.kind === "Inline") return arbiters.witnesses ?? [];
      if (arbiters.kind === "Set") {
        if (!client) return [];
        const info = await fetchSolanaAccountSafe(client, arbiters.witnessSet);
        if (!info || info.owner !== programId) return [];
        try {
          return decodeWitnessSetAccount(info.data).witnesses;
        } catch {
          return [];
        }
      }
    }
    return [];
  }

  function isSolanaAccountStakedOnIndexedMarket(indexed, account) {
    if (indexed.kind === "core") {
      const status = indexed.row.status;
      if (status === "Open") return account === indexed.row.maker;
      if (status === "Locked" || status === "Resolved") {
        return (
          account === indexed.row.maker ||
          (indexed.row.taker !== SYSTEM_PROGRAM_ID && account === indexed.row.taker)
        );
      }
      return false;
    }
    if (indexed.kind === "order") {
      if (account === indexed.row.maker) return true;
      const fill = db
        .prepare(
          "SELECT taker_stake FROM solana_order_fills WHERE cluster = ? AND program_id = ? AND \"order\" = ? AND filler = ?",
        )
        .get(indexed.cluster, indexed.row.program_id, indexed.row.address, account);
      return Boolean(fill && BigInt(fill.taker_stake ?? "0") > 0n);
    }
    const pos = db
      .prepare(
        "SELECT total_stake FROM solana_positions WHERE cluster = ? AND program_id = ? AND pool = ? AND bettor = ?",
      )
      .get(indexed.cluster, indexed.row.program_id, indexed.row.address, account);
    return Boolean(pos && BigInt(pos.total_stake ?? "0") > 0n);
  }

  async function verifySolanaMembership(context) {
    const {
      ticketKind,
      programId,
      marketAddress,
      createdSlot,
      signer,
      preferredCluster,
      bettor,
    } = context;

    const resolvedCluster = findSolanaClusterForProgram(programId, preferredCluster);

    const indexed = indexedSolanaMarket(programId, marketAddress, preferredCluster);
    if (indexed) {
      if (preferredCluster && indexed.cluster && preferredCluster !== indexed.cluster) {
        throw new CompanionHttpError(
          400,
          "cluster_mismatch",
          `ticket cluster ${preferredCluster} does not match indexed market cluster ${indexed.cluster}`,
        );
      }
      if (ticketKind === "solana-mutual-resolve") {
        if (indexed.kind !== "core") {
          throw new CompanionHttpError(400, "invalid_ticket", "mutual resolve ticket must target a BetAccount");
        }
        if (String(indexed.row.created_slot) !== createdSlot) {
          throw new CompanionHttpError(400, "invalid_ticket", "createdSlot does not match indexed bet");
        }
        const maker = indexed.row.maker;
        const taker = indexed.row.taker;
        if (signer !== maker && !(taker !== SYSTEM_PROGRAM_ID && signer === taker)) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the bet maker or taker");
        }
        return;
      }
      if (ticketKind === "solana-pool-invite") {
        if (indexed.kind !== "pool") {
          throw new CompanionHttpError(400, "invalid_ticket", "pool invite ticket must target a PoolAccount");
        }
        if (String(indexed.row.created_slot) !== createdSlot) {
          throw new CompanionHttpError(400, "invalid_ticket", "createdSlot does not match indexed pool");
        }
        const gateSigner = indexed.row.gate_signer;
        if (!gateSigner || gateSigner === SYSTEM_PROGRAM_ID || signer !== gateSigner) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the pool gateSigner");
        }
        if (bettor !== undefined && bettor === SYSTEM_PROGRAM_ID) {
          throw new CompanionHttpError(400, "invalid_ticket", "bettor must not be the default pubkey");
        }
        return;
      }
      if (ticketKind === "solana-order-invite") {
        if (indexed.kind !== "order") {
          throw new CompanionHttpError(400, "invalid_ticket", "order invite ticket must target an OrderAccount");
        }
        if (String(indexed.row.created_slot) !== createdSlot) {
          throw new CompanionHttpError(400, "invalid_ticket", "createdSlot does not match indexed order");
        }
        const gateSigner = indexed.row.gate_signer;
        if (!gateSigner || gateSigner === SYSTEM_PROGRAM_ID || signer !== gateSigner) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the order gateSigner");
        }
        if (indexed.row.status !== "Open" || Number(indexed.row.is_tombstoned) === 1) {
          throw new CompanionHttpError(400, "order_not_open", "order is not open");
        }
        return;
      }
      if (indexed.kind === "core" && String(indexed.row.created_slot) !== createdSlot) {
        throw new CompanionHttpError(400, "invalid_ticket", "createdSlot does not match indexed bet");
      }
      if (indexed.kind === "pool" && String(indexed.row.created_slot) !== createdSlot) {
        throw new CompanionHttpError(400, "invalid_ticket", "createdSlot does not match indexed pool");
      }
      if (indexed.kind === "order" && String(indexed.row.created_slot) !== createdSlot) {
        throw new CompanionHttpError(400, "invalid_ticket", "createdSlot does not match indexed order");
      }
      const resolver = JSON.parse(indexed.row.resolver_json || "null");
      let members = JSON.parse(indexed.row.members_json || "[]");
      if (ticketKind === "solana-witness-vote") {
        if (!resolver || !["SocialMultisigInline", "SocialMultisigSet"].includes(resolver.kind)) {
          throw new CompanionHttpError(403, "unauthorized_signer", "market does not use a social multisig resolver");
        }
        if (members.length === 0) {
          const client = getSolanaClient(indexed.cluster);
          members = await resolveSolanaAccountMembers({ resolver, programId, client });
        }
        if (!members.includes(signer)) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not a configured witness");
        }
        if (resolver.config?.forbidStakedWitness && isSolanaAccountStakedOnIndexedMarket(indexed, signer)) {
          throw new CompanionHttpError(403, "staked_member_forbidden", "staked witness is forbidden by market config");
        }
        return;
      }
      if (ticketKind === "solana-optimistic-arbitrate") {
        if (!resolver || resolver.kind !== "OptimisticBond") {
          throw new CompanionHttpError(403, "unauthorized_signer", "market does not use OptimisticBond");
        }
        if (members.length === 0) {
          const client = getSolanaClient(indexed.cluster);
          members = await resolveSolanaAccountMembers({ resolver, programId, client });
        }
        if (!members.includes(signer)) {
          throw new CompanionHttpError(403, "unauthorized_signer", "signer is not a configured arbiter");
        }
        if (resolver.config?.forbidStakedArbiter && isSolanaAccountStakedOnIndexedMarket(indexed, signer)) {
          throw new CompanionHttpError(403, "staked_member_forbidden", "staked arbiter is forbidden by market config");
        }
        return;
      }
    }

    const client = resolvedCluster ? getSolanaClient(resolvedCluster) : null;
    if (!client) {
      if (Object.keys(solanaRpcs).length > 0) {
        if (preferredCluster && !solanaRpcs[preferredCluster]) {
          throw new CompanionHttpError(
            400,
            "cluster_mismatch",
            `no Solana RPC is configured for requested cluster ${preferredCluster}`,
          );
        }
        throw new CompanionHttpError(
          403,
          "unauthorized_signer",
          "ticket programId is not configured on this companion server",
        );
      }
      return; // Not indexed and no Solana RPC configured: signature-only acceptance.
    }

    const info = await fetchSolanaAccountSafe(client, marketAddress);
    if (!info || info.owner !== programId) {
      throw new CompanionHttpError(403, "unauthorized_signer", "market account not found for membership verification");
    }

    let kind = null;
    let account = null;
    const header = bytesToHex(info.data.subarray(0, 8));
    if (header === bytesToHex(BET_DISCRIMINATOR)) {
      kind = "core";
      try {
        account = decodeBetAccount(info.data);
      } catch {
        throw new CompanionHttpError(400, "membership_check_failed", "malformed BetAccount data");
      }
    } else if (header === bytesToHex(POOL_DISCRIMINATOR)) {
      kind = "pool";
      try {
        account = decodePoolAccount(info.data);
      } catch {
        throw new CompanionHttpError(400, "membership_check_failed", "malformed PoolAccount data");
      }
    } else if (header === bytesToHex(ORDER_DISCRIMINATOR)) {
      kind = "order";
      try {
        account = decodeOrderAccount(info.data);
      } catch {
        throw new CompanionHttpError(400, "membership_check_failed", "malformed OrderAccount data");
      }
    } else {
      throw new CompanionHttpError(403, "unauthorized_signer", "market account discriminator mismatch");
    }

    if (String(account.createdSlot) !== createdSlot) {
      throw new CompanionHttpError(400, "invalid_ticket", "createdSlot does not match on-chain market");
    }

    if (ticketKind === "solana-mutual-resolve") {
      if (kind !== "core") {
        throw new CompanionHttpError(400, "invalid_ticket", "mutual resolve ticket must target a BetAccount");
      }
      const maker = account.maker;
      const taker = account.taker;
      if (signer !== maker && !(taker !== SYSTEM_PROGRAM_ID && signer === taker)) {
        throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the bet maker or taker");
      }
      return;
    }
    if (ticketKind === "solana-pool-invite") {
      if (kind !== "pool") {
        throw new CompanionHttpError(400, "invalid_ticket", "pool invite ticket must target a PoolAccount");
      }
      const gateSigner = account.gateSigner;
      if (!gateSigner || gateSigner === SYSTEM_PROGRAM_ID || signer !== gateSigner) {
        throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the pool gateSigner");
      }
      if (bettor !== undefined && bettor === SYSTEM_PROGRAM_ID) {
        throw new CompanionHttpError(400, "invalid_ticket", "bettor must not be the default pubkey");
      }
      return;
    }
    if (ticketKind === "solana-order-invite") {
      if (kind !== "order") {
        throw new CompanionHttpError(400, "invalid_ticket", "order invite ticket must target an OrderAccount");
      }
      const gateSigner = account.gateSigner;
      if (!gateSigner || gateSigner === SYSTEM_PROGRAM_ID || signer !== gateSigner) {
        throw new CompanionHttpError(403, "unauthorized_signer", "signer is not the order gateSigner");
      }
      if (account.status !== "Open") {
        throw new CompanionHttpError(400, "order_not_open", "order is not open");
      }
      return;
    }

    let members = [];
    if (ticketKind === "solana-witness-vote") {
      if (!["SocialMultisigInline", "SocialMultisigSet"].includes(account.resolver.kind)) {
        throw new CompanionHttpError(403, "unauthorized_signer", "market does not use a social multisig resolver");
      }
      members = await resolveSolanaAccountMembers({ resolver: account.resolver, programId, client });
    } else if (ticketKind === "solana-optimistic-arbitrate") {
      if (account.resolver.kind !== "OptimisticBond") {
        throw new CompanionHttpError(403, "unauthorized_signer", "market does not use OptimisticBond");
      }
      members = await resolveSolanaAccountMembers({ resolver: account.resolver, programId, client });
    }
    if (!members.includes(signer)) {
      throw new CompanionHttpError(403, "unauthorized_signer", "signer is not an authorized member");
    }
    const forbidStaked =
      ticketKind === "solana-witness-vote"
        ? Boolean(account.resolver.config?.forbidStakedWitness)
        : Boolean(account.resolver.config?.forbidStakedArbiter);
    if (forbidStaked) {
      let hasStake = false;
      if (kind === "core") {
        hasStake =
          (account.status === "Open" && signer === account.maker) ||
          ((account.status === "Locked" || account.status === "Resolved") &&
            (signer === account.maker || (account.taker !== SYSTEM_PROGRAM_ID && signer === account.taker)));
      } else if (kind === "order") {
        if (signer === account.maker) {
          hasStake = true;
        } else {
          const fillPda = deriveOrderFillPda(programId, marketAddress, signer);
          const fillInfo = await fetchSolanaAccountSafe(client, fillPda);
          if (fillInfo && fillInfo.owner === programId && fillInfo.data.length >= 8) {
            try {
              hasStake = decodeOrderFillAccount(fillInfo.data).takerStake > 0n;
            } catch {
              hasStake = false;
            }
          }
        }
      } else {
        const posPda = derivePositionPda(programId, marketAddress, signer);
        const posInfo = await fetchSolanaAccountSafe(client, posPda);
        if (posInfo && posInfo.owner === programId && posInfo.data.length >= 8) {
          try {
            hasStake = decodePoolPositionAccount(posInfo.data).totalStake > 0n;
          } catch {
            hasStake = false;
          }
        }
      }
      if (hasStake) {
        throw new CompanionHttpError(403, "staked_member_forbidden", "staked member is forbidden by market config");
      }
    }
  }

  async function inferSolanaTicketKind(programId, marketPda, preferredCluster) {
    const indexed = indexedSolanaMarket(programId, marketPda, preferredCluster);
    if (indexed) return indexed.kind;
    const cluster = findSolanaClusterForProgram(programId, preferredCluster);
    const client = cluster ? getSolanaClient(cluster) : null;
    if (!client) return null;
    const info = await fetchSolanaAccountSafe(client, marketPda);
    if (!info || (info.owner && info.owner !== programId) || info.data.length < 8) return null;
    const header = bytesToHex(info.data.subarray(0, 8));
    if (header === bytesToHex(BET_DISCRIMINATOR)) return "core";
    if (header === bytesToHex(POOL_DISCRIMINATOR)) return "pool";
    if (header === bytesToHex(ORDER_DISCRIMINATOR)) return "order";
    return null;
  }

  function resolveClusterForDefaultMarketKey(programId, preferredCluster) {
    if (preferredCluster && typeof preferredCluster === "string" && preferredCluster.length > 0) {
      const configured = solanaPrograms[preferredCluster];
      if (!configured || configured === programId) return preferredCluster;
    }
    const configuredClusters = Object.entries(solanaPrograms)
      .filter(([, configuredProgram]) => configuredProgram === programId)
      .map(([cluster]) => cluster);
    if (configuredClusters.length > 0) {
      const withRpc = configuredClusters.find((cluster) => Boolean(solanaRpcs[cluster]));
      return withRpc ?? configuredClusters[0];
    }
    const rpcClusters = Object.keys(solanaRpcs);
    if (Object.keys(solanaPrograms).length === 0 && rpcClusters.length === 1) {
      return rpcClusters[0];
    }
    return null;
  }

  async function verifyAndNormalizeSolanaTicket(ticket) {
    const ticketKind = ticket.ticketKind;
    const programId = parseSolanaPubkeyExact(ticket.programId, "programId");
    const signer = parseSolanaPubkeyExact(ticket.signer, "signer");
    if (typeof ticket.signature !== "string" || ticket.signature.length === 0) {
      throw new CompanionHttpError(400, "invalid_ticket", "signature is required");
    }
    const signature = ticket.signature;
    const preferredCluster =
      typeof ticket.cluster === "string" && ticket.cluster.length > 0 ? ticket.cluster : null;
    const createdSlot = parseUintValue(
      ticket.createdSlot ?? ticket.slot,
      "createdSlot",
      (1n << 64n) - 1n,
    ).toString();
    const nowSec = BigInt(resolveNowSeconds());

    let normalized;
    let message;
    let marketKeyDefault;
    let marketAddress;
    let outcomeForIntent = null;
    let refundForIntent = null;
    let bettorCanonical = null;
    let deadlineCanonical = null;

    if (ticketKind === "solana-mutual-resolve") {
      const betPda = parseSolanaPubkeyExact(
        ticket.betPda ?? ticket.bet ?? ticket.marketPda ?? ticket.market,
        "betPda",
      );
      const outcome = parseTickOutcome(ticket.outcome, "outcome", { max: 2 });
      const deadline = parseDeadlineValue(ticket.deadline, "deadline");
      if (deadline < nowSec) {
        throw new CompanionHttpError(400, "signature_expired", "mutual resolve ticket deadline has expired");
      }
      deadlineCanonical = deadline.toString();
      message = formatSolanaMutualResolveMessage({
        programId,
        betPda,
        createdSlot,
        outcome,
        deadline,
      });
      normalized = {
        ...ticket,
        ticketKind,
        programId,
        bet: betPda,
        betPda,
        createdSlot,
        outcome,
        deadline: deadline.toString(),
        signer,
        signature,
      };
      marketAddress = betPda;
      marketKeyDefault = `solana:${programId}:${betPda}`;
      outcomeForIntent = String(outcome);
    } else if (ticketKind === "solana-pool-invite") {
      const poolPda = parseSolanaPubkeyExact(
        ticket.poolPda ?? ticket.pool ?? ticket.marketPda ?? ticket.market,
        "poolPda",
      );
      const bettor = parseSolanaPubkeyExact(ticket.bettor, "bettor");
      const deadline = parseDeadlineValue(ticket.deadline, "deadline");
      if (deadline < nowSec) {
        throw new CompanionHttpError(400, "signature_expired", "pool invite ticket deadline has expired");
      }
      deadlineCanonical = deadline.toString();
      message = formatSolanaPoolInviteMessage({
        programId,
        poolPda,
        createdSlot,
        bettor,
        deadline,
      });
      normalized = {
        ...ticket,
        ticketKind,
        programId,
        pool: poolPda,
        poolPda,
        createdSlot,
        bettor,
        deadline: deadline.toString(),
        signer,
        signature,
      };
      marketAddress = poolPda;
      marketKeyDefault = `solana:${programId}:${poolPda}`;
      bettorCanonical = bettor;
    } else if (ticketKind === "solana-order-invite") {
      const orderPda = parseSolanaPubkeyExact(
        ticket.orderPda ?? ticket.order ?? ticket.marketPda ?? ticket.market,
        "orderPda",
      );
      const filler = parseSolanaPubkeyExact(ticket.filler, "filler");
      const deadline = parseDeadlineValue(ticket.deadline, "deadline");
      if (deadline < nowSec) {
        throw new CompanionHttpError(400, "signature_expired", "order invite ticket deadline has expired");
      }
      deadlineCanonical = deadline.toString();
      message = formatSolanaOrderInviteMessage({
        programId,
        order: orderPda,
        createdSlot,
        filler,
        deadline,
      });
      normalized = {
        ...ticket,
        ticketKind,
        programId,
        order: orderPda,
        orderPda,
        createdSlot,
        filler,
        deadline: deadline.toString(),
        signer,
        signature,
      };
      marketAddress = orderPda;
      const clusterForKey =
        preferredCluster ??
        indexedSolanaMarket(programId, orderPda, preferredCluster)?.cluster ??
        resolveClusterForDefaultMarketKey(programId, preferredCluster);
      marketKeyDefault = clusterForKey
        ? `solana:${clusterForKey}:${programId}:${orderPda}`
        : `solana:${programId}:${orderPda}`;
      bettorCanonical = filler;
    } else if (ticketKind === "solana-witness-vote") {
      const marketPda = parseSolanaPubkeyExact(
        ticket.marketPda ?? ticket.market ?? ticket.betPda ?? ticket.poolPda ?? ticket.orderPda,
        "marketPda",
      );
      let kind;
      if (ticket.kind !== undefined || ticket.marketKind !== undefined) {
        kind = parseSolanaKind(ticket);
      } else {
        kind = await inferSolanaTicketKind(programId, marketPda, preferredCluster);
      }
      const outcome = parseTickOutcome(ticket.outcome, "outcome");
      if (kind) {
        message = formatSolanaWitnessVoteMessage({
          programId,
          kind,
          marketPda,
          createdSlot,
          outcome,
        });
      } else {
        for (const candidate of ["core", "pool", "order"]) {
          const candidateMessage = formatSolanaWitnessVoteMessage({
            programId,
            kind: candidate,
            marketPda,
            createdSlot,
            outcome,
          });
          if (verifySolanaOffchainSignature(signer, candidateMessage, signature)) {
            kind = candidate;
            message = candidateMessage;
            break;
          }
        }
        if (!kind) {
          throw new CompanionHttpError(
            400,
            "invalid_signature",
            "Ed25519 signature does not match canonical WitnessVote message",
          );
        }
      }
      normalized = {
        ...ticket,
        ticketKind,
        programId,
        kind,
        market: marketPda,
        marketPda,
        createdSlot,
        outcome,
        signer,
        signature,
      };
      marketAddress = marketPda;
      marketKeyDefault = `solana:${programId}:${marketPda}`;
      outcomeForIntent = String(outcome);
    } else if (ticketKind === "solana-optimistic-arbitrate") {
      const marketPda = parseSolanaPubkeyExact(
        ticket.marketPda ?? ticket.market ?? ticket.betPda ?? ticket.poolPda ?? ticket.orderPda,
        "marketPda",
      );
      let kind;
      if (ticket.kind !== undefined || ticket.marketKind !== undefined) {
        kind = parseSolanaKind(ticket);
      } else {
        kind = await inferSolanaTicketKind(programId, marketPda, preferredCluster);
      }
      const rulingOutcome = parseTickOutcome(ticket.rulingOutcome ?? ticket.outcome, "rulingOutcome");
      if (typeof ticket.refundBothBonds !== "boolean") {
        throw new CompanionHttpError(400, "invalid_ticket", "refundBothBonds must be a boolean");
      }
      const refundBothBonds = ticket.refundBothBonds;
      if (kind) {
        message = formatSolanaArbitrateVoteMessage({
          programId,
          kind,
          marketPda,
          createdSlot,
          rulingOutcome,
          refundBothBonds,
        });
      } else {
        for (const candidate of ["core", "pool", "order"]) {
          const candidateMessage = formatSolanaArbitrateVoteMessage({
            programId,
            kind: candidate,
            marketPda,
            createdSlot,
            rulingOutcome,
            refundBothBonds,
          });
          if (verifySolanaOffchainSignature(signer, candidateMessage, signature)) {
            kind = candidate;
            message = candidateMessage;
            break;
          }
        }
        if (!kind) {
          throw new CompanionHttpError(
            400,
            "invalid_signature",
            "Ed25519 signature does not match canonical ArbitrateVote message",
          );
        }
      }
      normalized = {
        ...ticket,
        ticketKind,
        programId,
        kind,
        market: marketPda,
        marketPda,
        createdSlot,
        rulingOutcome,
        refundBothBonds,
        signer,
        signature,
      };
      marketAddress = marketPda;
      marketKeyDefault = `solana:${programId}:${marketPda}`;
      outcomeForIntent = String(rulingOutcome);
      refundForIntent = refundBothBonds ? "1" : "0";
    } else {
      throw new CompanionHttpError(400, "unsupported_ticket_kind", `unsupported ticketKind: ${String(ticketKind)}`);
    }

    if (!verifySolanaOffchainSignature(signer, message, signature)) {
      throw new CompanionHttpError(400, "invalid_signature", "Ed25519 signature does not match canonical message");
    }

    await verifySolanaMembership({
      ticketKind,
      programId,
      marketAddress,
      createdSlot,
      signer,
      preferredCluster,
      bettor: normalized.bettor,
    });

    return {
      normalized,
      signerCanonical: signer,
      marketKeyDefault,
      outcomeForIntent,
      refundForIntent,
      bettorCanonical,
      deadlineCanonical,
    };
  }

  return {
    verifyAndNormalizeEvmTicket,
    verifyAndNormalizeSolanaTicket,
    findSolanaClusterForProgram,
    indexedSolanaMarket,
    inferSolanaTicketKind,
    normalizeKindHint,
    isEvmAccountStakedOnIndexedMarket,
    isSolanaAccountStakedOnIndexedMarket,
  };
}
