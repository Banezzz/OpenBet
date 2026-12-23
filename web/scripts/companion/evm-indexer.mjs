/**
 * EVM block-pinned indexer for OpenBetCore, OpenBetPool, and OpenBetOrder
 * with block-hash reorg detection, lagging-fallback tolerance, confirmation
 * lag, and per-filler order position tracking.
 */

import { keccak256 } from "viem";

import {
  OPENBET_CORE_ABI,
  OPENBET_ORDER_ABI,
  OPENBET_POOL_ABI,
  OPTIMISTIC_BOND_RESOLVER_ABI,
} from "../lib/evm-abis.mjs";
import { RESOLVER_KIND, decodeResolverConfig, getResolverMembers } from "../lib/evm-resolvers.mjs";
import { utf8ToBytes } from "../lib/cid.mjs";

const ZERO_EVM_ADDRESS = "0x0000000000000000000000000000000000000000";
const PROPOSAL_STATUS_NAMES = ["NONE", "PROPOSED", "CHALLENGED", "ARBITRATED"];
const BET_PLACED_TOPIC = keccak256(
  utf8ToBytes("BetPlaced(uint256,address,uint8,uint256,uint256,uint256)"),
);
const ORDER_FILLED_TOPIC = keccak256(
  utf8ToBytes("OrderFilled(uint256,address,uint256,uint256,uint256,uint256)"),
);
const ORDER_CLAIMED_TOPIC = keccak256(
  utf8ToBytes("OrderClaimed(uint256,address,address,uint256)"),
);
const EVM_REORG_LOOKBACK_BLOCKS = 64n;
const BLOCK_HASH_WINDOW = 64n;
const BLOCK_HASH_RETENTION = 256n;

export const EVM_STATUS_NAMES = {
  core: ["NONE", "OPEN", "LOCKED", "CANCELLED", "RESOLVED"],
  pool: ["NONE", "OPEN", "RESOLVED"],
  order: ["NONE", "OPEN", "CANCELLED", "RESOLVED"],
};

export const EVM_ORDER_STATUS_CODES = {
  NONE: 0,
  OPEN: 1,
  CANCELLED: 2,
  RESOLVED: 3,
};

export function ensureEvmIndexerSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS evm_block_hashes (
      chain_id INTEGER NOT NULL,
      block_number INTEGER NOT NULL,
      block_hash TEXT NOT NULL,
      parent_hash TEXT,
      PRIMARY KEY (chain_id, block_number)
    );

    CREATE TABLE IF NOT EXISTS evm_order_positions (
      chain_id INTEGER NOT NULL,
      contract_address TEXT NOT NULL,
      contract TEXT NOT NULL,
      market_id TEXT NOT NULL,
      user_address TEXT NOT NULL,
      fill_amount TEXT NOT NULL DEFAULT '0',
      matched_maker TEXT NOT NULL DEFAULT '0',
      claimed INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (chain_id, contract_address, market_id, user_address)
    );
  `);

  const ensureColumn = (table, column, definition) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some((entry) => entry.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  };
  ensureColumn("evm_markets", "fill_close_time", "TEXT");
  ensureColumn("evm_markets", "unmatched_withdrawn", "INTEGER");
  ensureColumn("evm_markets", "filler_count", "INTEGER");
  ensureColumn("evm_markets", "filled_taker_stake", "TEXT");
  ensureColumn("evm_markets", "matched_maker_stake", "TEXT");
  ensureColumn("evm_markets", "min_fill_amount", "TEXT");
  ensureColumn("evm_markets", "max_fill_per_user", "TEXT");
  ensureColumn("evm_markets", "claimed_filler_stake", "TEXT");
  ensureColumn("evm_markets", "maker_claimed", "INTEGER NOT NULL DEFAULT 0");
  try {
    ensureColumn("evm_order_positions", "contract", "TEXT");
  } catch {
    // Ignore schema inspection failures on read-only fixtures.
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS evm_order_fillers (
      chain_id INTEGER NOT NULL,
      contract_address TEXT NOT NULL,
      order_id TEXT NOT NULL,
      filler TEXT NOT NULL,
      PRIMARY KEY (chain_id, contract_address, order_id, filler)
    );
  `);
}

function withTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Preserve the original error.
    }
    throw error;
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringifyJson(value) {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));
}

function isHex32(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
}

function toBlockNumber(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "string" && value.length > 0) {
    try {
      return BigInt(value);
    } catch {
      return 0n;
    }
  }
  return 0n;
}

function parseBlockObject(block, fallbackNumber) {
  if (!block || typeof block !== "object") return null;
  if (!isHex32(block.hash)) return null;
  let number = fallbackNumber;
  if (typeof block.number === "string" && /^0x[0-9a-fA-F]+$/.test(block.number)) {
    try {
      number = BigInt(block.number);
    } catch {
      // Keep fallback.
    }
  } else if (typeof block.number === "number" && Number.isFinite(block.number)) {
    number = BigInt(Math.floor(block.number));
  }
  if (number === null || number === undefined) return null;
  return {
    number,
    hash: block.hash.toLowerCase(),
    parentHash: isHex32(block.parentHash) ? block.parentHash.toLowerCase() : null,
  };
}

async function readOptimisticProposal(client, marketKind, marketResolver, targetContract, id, optimisticAddress, prevProposalByMarket) {
  const isKnownOptimistic = Boolean(
    optimisticAddress && marketResolver === optimisticAddress.toLowerCase(),
  );
  try {
    const rawProposal = await client.readContract({
      address: marketResolver,
      abi: OPTIMISTIC_BOND_RESOLVER_ABI,
      functionName: "getProposal",
      args: [targetContract, id],
    });
    return {
      marketKind: Number(rawProposal.marketKind),
      status: Number(rawProposal.status),
      proposedOutcome: Number(rawProposal.proposedOutcome),
      finalOutcome: Number(rawProposal.finalOutcome),
      refundBothBonds: Boolean(rawProposal.refundBothBonds),
      proposerClaimed: Boolean(rawProposal.proposerClaimed),
      challengerClaimed: Boolean(rawProposal.challengerClaimed),
      token: rawProposal.token,
      proposer: rawProposal.proposer,
      challenger: rawProposal.challenger,
      bondAmount: BigInt(rawProposal.bondAmount).toString(),
      observationStart: BigInt(rawProposal.observationStart).toString(),
      proposedAt: BigInt(rawProposal.proposedAt).toString(),
      challengeDeadline: BigInt(rawProposal.challengeDeadline).toString(),
      resolveDeadline: BigInt(rawProposal.resolveDeadline).toString(),
    };
  } catch (error) {
    if (!isKnownOptimistic) {
      return (
        prevProposalByMarket.get(`${marketKind}:${targetContract.toLowerCase()}:${id.toString()}`) ??
        null
      );
    }
    throw error;
  }
}

export function createEvmIndexer({
  db,
  getClient,
  deployments,
  options = {},
  resolveNowMs,
  onMarketUpdate = null,
  onProposalUpdate = null,
}) {
  ensureEvmIndexerSchema(db);

  function getConfirmations(chainId, deployment) {
    const raw =
      deployment?.evmConfirmations ??
      deployment?.confirmations ??
      (isPlainObject(options.evmConfirmations)
        ? options.evmConfirmations[String(chainId)]
        : options.evmConfirmations) ??
      (isPlainObject(options.confirmations)
        ? options.confirmations[String(chainId)]
        : undefined);
    if (raw === undefined || raw === null || raw === "") {
      const numericChainId = Number(chainId);
      return numericChainId === 31337 || numericChainId === 1337 ? 0 : 2;
    }
    const numeric = Number(raw);
    if (!Number.isFinite(numeric) || numeric <= 0) return 0;
    return Math.floor(numeric);
  }

  function getStoredBlock(chainId, number) {
    const row = db
      .prepare(
        "SELECT block_number, block_hash, parent_hash FROM evm_block_hashes WHERE chain_id = ? AND block_number = ?",
      )
      .get(chainId, Number(number));
    if (!row) return null;
    return {
      number: toBlockNumber(row.block_number),
      hash: String(row.block_hash).toLowerCase(),
      parentHash: row.parent_hash ? String(row.parent_hash).toLowerCase() : null,
    };
  }

  function getStoredTip(chainId) {
    const row = db
      .prepare(
        "SELECT block_number FROM evm_block_hashes WHERE chain_id = ? ORDER BY block_number DESC LIMIT 1",
      )
      .get(chainId);
    return row ? toBlockNumber(row.block_number) : null;
  }

  function storeBlockHashes(chainId, blocks) {
    if (!Array.isArray(blocks) || blocks.length === 0) return;
    const stmt = db.prepare(
      `INSERT INTO evm_block_hashes (chain_id, block_number, block_hash, parent_hash)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(chain_id, block_number) DO UPDATE SET
         block_hash = excluded.block_hash,
         parent_hash = excluded.parent_hash`,
    );
    for (const block of blocks) {
      stmt.run(chainId, Number(block.number), block.hash, block.parentHash);
    }
  }

  async function syncEvmOnce(chainIdInput) {
    const chainId = Number(chainIdInput);
    if (!Number.isSafeInteger(chainId) || chainId <= 0) {
      throw new Error(`Invalid chainId: ${String(chainIdInput)}`);
    }
    const client = getClient(chainId);
    if (!client) throw new Error(`No EVM RPC configured for chain ${chainId}`);
    const deployment = deployments[String(chainId)];
    const contracts = deployment?.contracts ?? {};
    if (!contracts.core && !contracts.pool && !contracts.order) {
      throw new Error(`No EVM deployment configured for chain ${chainId}`);
    }
    const coreAddress = contracts.core ?? null;
    const poolAddress = contracts.pool ?? null;
    const orderAddress = contracts.order ?? null;
    const optimisticAddress = contracts.optimisticBondResolver ?? null;

    const maxLogChunk = BigInt(
      Number.isInteger(options.evmLogChunkSize) && options.evmLogChunkSize > 0
        ? options.evmLogChunkSize
        : 2000,
    );
    const cursorKey = `evm:${chainId}:${(poolAddress ?? coreAddress ?? orderAddress).toLowerCase()}:bet_placed`;

    let latestBlock = null;
    try {
      latestBlock = await client.getBlockNumber();
    } catch (error) {
      const code = error?.code ?? error?.rpcError?.code ?? null;
      const msg = String(error?.message ?? "");
      if (code === -32601 || /unknown|unsupported|not found|not implemented/i.test(msg)) {
        try {
          const blk = await client.getBlockByNumber("latest", false);
          if (blk && typeof blk.number === "string" && blk.number.startsWith("0x")) {
            latestBlock = BigInt(blk.number);
          }
        } catch {
          latestBlock = null;
        }
      } else {
        throw error;
      }
    }

    const confirmations = getConfirmations(chainId, deployment);
    if (confirmations > 0 && latestBlock === null) {
      return {
        chainId,
        nextBetId: "0",
        nextPoolId: "0",
        nextOrderId: "0",
        markets: 0,
        positions: 0,
        orderPositions: 0,
        lagging: true,
        reorg: false,
        safeTip: null,
      };
    }
    const safeTip =
      latestBlock !== null
        ? latestBlock > BigInt(confirmations)
          ? latestBlock - BigInt(confirmations)
          : 0n
        : null;
    let pinnedBlockTag = null;
    let pinningDisabled = false;
    const callBlockTag = () =>
      pinnedBlockTag && !pinningDisabled ? pinnedBlockTag : "latest";

    async function readContractAt(params) {
      const blockTag = callBlockTag();
      try {
        return await client.readContract({ ...params, blockTag });
      } catch (error) {
        if (blockTag !== "latest" && confirmations === 0) {
          pinningDisabled = true;
          return client.readContract({ ...params, blockTag: "latest" });
        }
        throw error;
      }
    }

    if (confirmations > 0 && latestBlock !== null && latestBlock <= BigInt(confirmations)) {
      const lagBetId = coreAddress
        ? BigInt(
            await readContractAt({
              address: coreAddress,
              abi: OPENBET_CORE_ABI,
              functionName: "nextBetId",
              args: [],
            }),
          )
        : 1n;
      const lagPoolId = poolAddress
        ? BigInt(
            await readContractAt({
              address: poolAddress,
              abi: OPENBET_POOL_ABI,
              functionName: "nextPoolId",
              args: [],
            }),
          )
        : 1n;
      const lagOrderId = orderAddress
        ? BigInt(
            await readContractAt({
              address: orderAddress,
              abi: OPENBET_ORDER_ABI,
              functionName: "nextOrderId",
              args: [],
            }),
          )
        : 1n;
      return {
        chainId,
        nextBetId: lagBetId.toString(),
        nextPoolId: lagPoolId.toString(),
        nextOrderId: lagOrderId.toString(),
        markets: 0,
        positions: 0,
        lagging: true,
        reorg: false,
        safeTip: "0",
      };
    }
    const blockCache = new Map();

    async function fetchBlock(number) {
      if (!isPlainObject(options) || number === null || number === undefined) return null;
      const key = number.toString();
      if (blockCache.has(key)) return blockCache.get(key);
      const tag = `0x${number.toString(16)}`;
      let block = null;
      try {
        const result = await client.getBlockByNumber(tag, false);
        block = parseBlockObject(result, number);
      } catch {
        block = null;
      }
      blockCache.set(key, block);
      return block;
    }

    let supportsBlockHashes = false;
    let lagging = false;
    let reorgAncestor = null;
    let hashesToStore = [];

    if (safeTip !== null) {
      const tipBlock = await fetchBlock(safeTip);
      if (tipBlock) {
        supportsBlockHashes = true;
        const storedTip = getStoredTip(chainId);
        const cursorRowForTip = db
          .prepare("SELECT cursor_value FROM sync_cursors WHERE cursor_key = ?")
          .get(cursorKey);
        const lastIndexedBlock =
          cursorRowForTip && /^\d+$/.test(String(cursorRowForTip.cursor_value))
            ? BigInt(cursorRowForTip.cursor_value)
            : storedTip;

        const findCommonAncestor = async (fromBlock) => {
          let candidate = fromBlock;
          const lowerBound =
            fromBlock > BLOCK_HASH_RETENTION ? fromBlock - BLOCK_HASH_RETENTION : 0n;
          while (candidate > 0n) {
            const stored = getStoredBlock(chainId, candidate);
            if (stored) {
              const fresh = await fetchBlock(candidate);
              if (fresh && stored.hash === fresh.hash) {
                if (
                  !stored.parentHash ||
                  !fresh.parentHash ||
                  stored.parentHash === fresh.parentHash
                ) {
                  return candidate;
                }
              }
            }
            if (candidate <= lowerBound) break;
            candidate -= 1n;
          }
          return 0n;
        };

        if (storedTip !== null && safeTip < storedTip) {
          // A fallback endpoint can legitimately lag behind the primary tip.
          // Only treat this as a reorg when the stored hash at `safeTip`
          // actually mismatches the fresh block hash.
          const storedAtSafeTip = getStoredBlock(chainId, safeTip);
          if (!storedAtSafeTip) {
            lagging = true;
          } else if (storedAtSafeTip.hash === tipBlock.hash) {
            lagging = true;
          } else {
            reorgAncestor = await findCommonAncestor(safeTip);
          }
        } else if (storedTip !== null) {
          if (safeTip === storedTip) {
            const storedAtTip = getStoredBlock(chainId, storedTip);
            if (storedAtTip && storedAtTip.hash !== tipBlock.hash) {
              reorgAncestor = await findCommonAncestor(storedTip);
            }
          } else {
            const storedAtStoredTip = getStoredBlock(chainId, storedTip);
            const freshAtStoredTip = await fetchBlock(storedTip);
            if (storedAtStoredTip && freshAtStoredTip) {
              if (storedAtStoredTip.hash !== freshAtStoredTip.hash) {
                reorgAncestor = await findCommonAncestor(storedTip);
              } else if (
                safeTip === storedTip + 1n &&
                tipBlock.parentHash &&
                tipBlock.parentHash !== storedAtStoredTip.hash
              ) {
                reorgAncestor = await findCommonAncestor(storedTip);
              }
            }
          }
        } else if (lastIndexedBlock !== null && safeTip < lastIndexedBlock) {
          lagging = true;
        }

        if (!lagging) {
          // Seed a short block-hash window so future reorgs can walk back to
          // a verified common ancestor.
          const windowStart =
            safeTip > BLOCK_HASH_WINDOW ? safeTip - BLOCK_HASH_WINDOW + 1n : 0n;
          for (let n = windowStart; n <= safeTip; n += 1n) {
            const block = n === safeTip ? tipBlock : await fetchBlock(n);
            if (block) hashesToStore.push(block);
          }
        }
      }
    }

    if (
      latestBlock !== null &&
      safeTip !== null &&
      !lagging &&
      (supportsBlockHashes || confirmations > 0)
    ) {
      pinnedBlockTag = `0x${safeTip.toString(16)}`;
    }

    const nextBetId = coreAddress
      ? BigInt(
          await readContractAt({
            address: coreAddress,
            abi: OPENBET_CORE_ABI,
            functionName: "nextBetId",
            args: [],
          }),
        )
      : 1n;
    const nextPoolId = poolAddress
      ? BigInt(
          await readContractAt({
            address: poolAddress,
            abi: OPENBET_POOL_ABI,
            functionName: "nextPoolId",
            args: [],
          }),
        )
      : 1n;
    const nextOrderId = orderAddress
      ? BigInt(
          await readContractAt({
            address: orderAddress,
            abi: OPENBET_ORDER_ABI,
            functionName: "nextOrderId",
            args: [],
          }),
        )
      : 1n;

    if (lagging) {
      return {
        chainId,
        nextBetId: nextBetId.toString(),
        nextPoolId: nextPoolId.toString(),
        nextOrderId: nextOrderId.toString(),
        markets: 0,
        positions: 0,
        lagging: true,
        reorg: false,
        safeTip: safeTip !== null ? safeTip.toString() : null,
      };
    }

    async function readOptimisticProposalAt(marketKind, marketResolver, targetContract, id, prevMap) {
      const blockTag = callBlockTag();
      try {
        return await readOptimisticProposal(
          {
            readContract: (params) => client.readContract({ ...params, blockTag }),
          },
          marketKind,
          marketResolver,
          targetContract,
          id,
          optimisticAddress,
          prevMap,
        );
      } catch (error) {
        if (blockTag !== "latest" && confirmations === 0) {
          pinningDisabled = true;
          try {
            return await readOptimisticProposal(
              client,
              marketKind,
              marketResolver,
              targetContract,
              id,
              optimisticAddress,
              prevMap,
            );
          } catch (fallbackError) {
            throw fallbackError;
          }
        }
        throw error;
      }
    }

    const bettorsByPool = new Map();
    const persistedBettors = poolAddress
      ? db
          .prepare(
            "SELECT pool_id, bettor FROM evm_pool_bettors WHERE chain_id = ? AND contract_address = ?",
          )
          .all(chainId, poolAddress.toLowerCase())
      : [];
    for (const row of persistedBettors) {
      if (!bettorsByPool.has(row.pool_id)) bettorsByPool.set(row.pool_id, new Map());
      const map = bettorsByPool.get(row.pool_id);
      if (!map.has(row.bettor)) map.set(row.bettor, new Set());
    }

    const persistedOrderFillers = new Map();
    if (orderAddress) {
      const rows = db
        .prepare(
          "SELECT market_id, user_address FROM evm_order_positions WHERE chain_id = ? AND contract_address = ?",
        )
        .all(chainId, orderAddress.toLowerCase());
      for (const row of rows) {
        if (!persistedOrderFillers.has(row.market_id)) {
          persistedOrderFillers.set(row.market_id, new Set());
        }
        persistedOrderFillers.get(row.market_id).add(String(row.user_address).toLowerCase());
      }
      if (reorgAncestor === null) {
        const cachedFillerRows = db
          .prepare(
            "SELECT order_id, filler FROM evm_order_fillers WHERE chain_id = ? AND contract_address = ?",
          )
          .all(chainId, orderAddress.toLowerCase());
        for (const row of cachedFillerRows) {
          if (!persistedOrderFillers.has(row.order_id)) {
            persistedOrderFillers.set(row.order_id, new Set());
          }
          persistedOrderFillers.get(row.order_id).add(String(row.filler).toLowerCase());
        }
      }
    }

    const allLogs = [];
    const orderLogs = [];
    const toBlockNum = safeTip !== null ? safeTip : latestBlock;
    const orderLogsCursorKey = orderAddress
      ? `evm_order_logs:${chainId}:${orderAddress.toLowerCase()}`
      : null;
    let storedOrderLogsCursor = null;
    if (orderLogsCursorKey) {
      const orderCursorRow = db
        .prepare("SELECT cursor_value FROM sync_cursors WHERE cursor_key = ?")
        .get(orderLogsCursorKey);
      if (orderCursorRow && /^\d+$/.test(String(orderCursorRow.cursor_value))) {
        storedOrderLogsCursor = BigInt(orderCursorRow.cursor_value);
      }
    }

    async function getLogsWithFallback(filter) {
      try {
        return await client.getLogs(filter);
      } catch (error) {
        const message = String(error?.message ?? "");
        if (filter.toBlock !== "latest" && /block|tag|range|unsupported|invalid params/i.test(message)) {
          if (!/range limit/i.test(message)) {
            return client.getLogs({ ...filter, toBlock: "latest" });
          }
        }
        throw error;
      }
    }

    if (toBlockNum !== null) {
      const cursorRow = db
        .prepare("SELECT cursor_value FROM sync_cursors WHERE cursor_key = ?")
        .get(cursorKey);
      const prevCursor =
        cursorRow && /^\d+$/.test(String(cursorRow.cursor_value))
          ? BigInt(cursorRow.cursor_value)
          : null;
      const baseCursor = reorgAncestor !== null ? reorgAncestor : prevCursor;
      const startBlock =
        baseCursor !== null
          ? baseCursor > EVM_REORG_LOOKBACK_BLOCKS
            ? baseCursor - EVM_REORG_LOOKBACK_BLOCKS
            : 0n
          : deployment?.startBlock !== undefined
            ? BigInt(deployment.startBlock)
            : nextPoolId <= 1n && nextBetId <= 1n && nextOrderId <= 1n
              ? toBlockNum
              : 0n;
      for (let fromBlock = startBlock; fromBlock <= toBlockNum; fromBlock += maxLogChunk) {
        const toBlock =
          fromBlock + maxLogChunk - 1n < toBlockNum ? fromBlock + maxLogChunk - 1n : toBlockNum;
        if (poolAddress) {
          const chunkLogs = await getLogsWithFallback({
            address: poolAddress,
            fromBlock: `0x${fromBlock.toString(16)}`,
            toBlock: `0x${toBlock.toString(16)}`,
            topics: [BET_PLACED_TOPIC],
          });
          for (const item of chunkLogs) allLogs.push(item);
        }
      }
    } else if (poolAddress) {
      const fullLogs = await getLogsWithFallback({
        address: poolAddress,
        fromBlock: "0x0",
        toBlock: "latest",
        topics: [BET_PLACED_TOPIC],
      });
      for (const item of fullLogs) allLogs.push(item);
    }

    if (orderAddress) {
      const isUnsupportedLogMethodError = (logErr) => {
        const code =
          logErr?.code ??
          logErr?.cause?.code ??
          logErr?.cause?.data?.code ??
          logErr?.data?.code ??
          logErr?.rpcError?.code ??
          null;
        const message = `${String(logErr?.message ?? logErr)} ${String(logErr?.cause?.message ?? "")}`;
        return code === -32601 || /method not found|unsupported|not implemented/i.test(message);
      };
      const canIgnoreUnsupportedOrderLogs = async (logErr) => {
        if (!isUnsupportedLogMethodError(logErr)) return false;
        if (typeof client.getLogs !== "function") return true;
        for (let id = 1n; id < nextOrderId; id += 1n) {
          try {
            const order = await readContractAt({
              address: orderAddress,
              abi: OPENBET_ORDER_ABI,
              functionName: "getOrder",
              args: [id],
            });
            if (Number(order?.fillerCount ?? 0) > 0) return false;
          } catch {
            // Fail closed when order state cannot be inspected.
            return false;
          }
        }
        return true;
      };
      const fetchOrderLogs = async (filter) => {
        if (typeof client.getLogs !== "function") return [];
        try {
          return await getLogsWithFallback(filter);
        } catch (logErr) {
          if (await canIgnoreUnsupportedOrderLogs(logErr)) return [];
          throw logErr;
        }
      };

      let logsFromBlock;
      if (reorgAncestor !== null) {
        logsFromBlock =
          storedOrderLogsCursor !== null && storedOrderLogsCursor < reorgAncestor
            ? storedOrderLogsCursor
            : reorgAncestor;
      } else if (storedOrderLogsCursor !== null) {
        logsFromBlock = storedOrderLogsCursor + 1n;
      } else if (deployment?.startBlock !== undefined) {
        logsFromBlock = BigInt(deployment.startBlock);
      } else if (nextOrderId <= 1n) {
        logsFromBlock = toBlockNum ?? 0n;
      } else {
        logsFromBlock = 0n;
      }

      if (toBlockNum === null) {
        for (const topic of [ORDER_FILLED_TOPIC, ORDER_CLAIMED_TOPIC]) {
          const fullOrderLogs = await fetchOrderLogs({
            address: orderAddress,
            fromBlock: "0x0",
            toBlock: "latest",
            topics: [topic],
          });
          for (const item of fullOrderLogs) orderLogs.push(item);
        }
      } else if (logsFromBlock <= toBlockNum) {
        const checkpointNowMs = resolveNowMs();
        const insertChunkFiller = db.prepare(
          "INSERT OR IGNORE INTO evm_order_fillers (chain_id, contract_address, order_id, filler) VALUES (?, ?, ?, ?)",
        );
        const upsertChunkCursor = db.prepare(
          `INSERT INTO sync_cursors (cursor_key, chain_or_cluster, cursor_value, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(cursor_key) DO UPDATE SET cursor_value=excluded.cursor_value, updated_at=excluded.updated_at`,
        );
        for (let fromBlock = logsFromBlock; fromBlock <= toBlockNum; fromBlock += maxLogChunk) {
          const toBlock =
            fromBlock + maxLogChunk - 1n < toBlockNum
              ? fromBlock + maxLogChunk - 1n
              : toBlockNum;
          const chunkAccum = [];
          for (const topic of [ORDER_FILLED_TOPIC, ORDER_CLAIMED_TOPIC]) {
            const chunkOrderLogs = await fetchOrderLogs({
              address: orderAddress,
              fromBlock: `0x${fromBlock.toString(16)}`,
              toBlock: `0x${toBlock.toString(16)}`,
              topics: [topic],
            });
            for (const item of chunkOrderLogs) {
              orderLogs.push(item);
              chunkAccum.push(item);
            }
          }
          if (reorgAncestor === null && orderLogsCursorKey) {
            withTransaction(db, () => {
              for (const log of chunkAccum) {
                if (!log || !Array.isArray(log.topics) || log.topics.length < 3) continue;
                try {
                  const oid = BigInt(log.topics[1]).toString();
                  const rawTopic = String(log.topics[2]);
                  if (/^0x[0-9a-fA-F]{64}$/.test(rawTopic)) {
                    const addr = `0x${rawTopic.slice(-40)}`.toLowerCase();
                    if (/^0x[0-9a-f]{40}$/.test(addr)) {
                      insertChunkFiller.run(chainId, orderAddress.toLowerCase(), oid, addr);
                    }
                  }
                } catch {
                  // Ignore malformed log topics.
                }
              }
              upsertChunkCursor.run(
                orderLogsCursorKey,
                String(chainId),
                toBlock.toString(),
                checkpointNowMs,
              );
            });
          }
        }
      }
    }

    for (const log of allLogs) {
      if (!log || !Array.isArray(log.topics) || log.topics.length < 4) continue;
      if (String(log.topics[0]).toLowerCase() !== BET_PLACED_TOPIC.toLowerCase()) continue;
      let poolId;
      let outcomeId;
      try {
        poolId = BigInt(log.topics[1]).toString();
        outcomeId = Number(BigInt(log.topics[3]));
      } catch {
        continue;
      }
      const bettorTopic = String(log.topics[2]);
      if (!/^0x[0-9a-fA-F]{64}$/.test(bettorTopic)) continue;
      const bettor = `0x${bettorTopic.slice(-40)}`.toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(bettor)) continue;
      if (!bettorsByPool.has(poolId)) bettorsByPool.set(poolId, new Map());
      const map = bettorsByPool.get(poolId);
      if (!map.has(bettor)) map.set(bettor, new Set());
      map.get(bettor).add(outcomeId);
    }

    const orderFillersByOrder = new Map();
    const orderClaimedByOrder = new Map();
    const addFiller = (orderId, filler) => {
      if (!orderFillersByOrder.has(orderId)) orderFillersByOrder.set(orderId, new Set());
      orderFillersByOrder.get(orderId).add(filler);
    };
    for (const log of orderLogs) {
      if (!log || !Array.isArray(log.topics) || log.topics.length < 3) continue;
      const topic0 = String(log.topics[0]).toLowerCase();
      let orderId;
      try {
        orderId = BigInt(log.topics[1]).toString();
      } catch {
        continue;
      }
      if (topic0 === ORDER_FILLED_TOPIC.toLowerCase()) {
        const fillerTopic = String(log.topics[2]);
        if (!/^0x[0-9a-fA-F]{64}$/.test(fillerTopic)) continue;
        const filler = `0x${fillerTopic.slice(-40)}`.toLowerCase();
        if (/^0x[0-9a-f]{40}$/.test(filler)) addFiller(orderId, filler);
      } else if (topic0 === ORDER_CLAIMED_TOPIC.toLowerCase()) {
        // OrderClaimed(orderId, account, recipient, amount): account is topic[2].
        const accountTopic = String(log.topics[2]);
        if (!/^0x[0-9a-fA-F]{64}$/.test(accountTopic)) continue;
        const account = `0x${accountTopic.slice(-40)}`.toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(account)) continue;
        if (!orderClaimedByOrder.has(orderId)) orderClaimedByOrder.set(orderId, new Set());
        orderClaimedByOrder.get(orderId).add(account);
        addFiller(orderId, account);
      }
    }
    for (const [orderId, fillers] of persistedOrderFillers.entries()) {
      for (const filler of fillers) addFiller(orderId, filler);
    }

    const markets = [];
    const positions = [];
    const orderPositions = [];
    const nowMs = resolveNowMs();
    const proposalUpdates = [];

    const prevProposalByMarket = new Map();
    const existingProposalRows = db
      .prepare(
        "SELECT kind, contract_address, market_id, proposal_json FROM evm_markets WHERE chain_id = ? AND proposal_json IS NOT NULL",
      )
      .all(chainId);
    for (const row of existingProposalRows) {
      try {
        prevProposalByMarket.set(
          `${row.kind}:${String(row.contract_address).toLowerCase()}:${row.market_id}`,
          JSON.parse(row.proposal_json),
        );
      } catch {
        // Ignore malformed legacy proposal_json.
      }
    }

    for (let id = 1n; coreAddress && id < nextBetId; id += 1n) {
      const marketId = id.toString();
      const bet = await readContractAt({
        address: coreAddress,
        abi: OPENBET_CORE_ABI,
        functionName: "getBet",
        args: [id],
      });
      const status = Number(bet.status);
      if (status === 0) continue;
      const resolver = String(bet.resolver).toLowerCase();
      const decodedResolver = decodeResolverConfig({
        resolverAddress: resolver,
        resolverData: bet.resolverData,
        deployments: deployment,
      });
      let proposal = null;
      let proposalStatus = null;
      if (
        status !== 3 &&
        (decodedResolver.kind === RESOLVER_KIND.OPTIMISTIC ||
          (optimisticAddress && resolver === optimisticAddress.toLowerCase()))
      ) {
        proposal = await readOptimisticProposalAt("core", resolver, coreAddress, id, prevProposalByMarket);
        if (proposal) proposalStatus = proposal.status;
      }
      markets.push({
        chainId,
        kind: "core",
        contract: coreAddress,
        marketId,
        status,
        statusName: EVM_STATUS_NAMES.core[status] ?? "UNKNOWN",
        finalOutcome: Number(bet.finalOutcome),
        maker: String(bet.maker).toLowerCase(),
        taker: String(bet.taker).toLowerCase(),
        token: String(bet.token).toLowerCase(),
        resolver,
        resolverKind: decodedResolver.kind,
        resolverData: bet.resolverData,
        resolverConfig: decodedResolver.config,
        members: getResolverMembers(decodedResolver.kind, decodedResolver.config),
        acceptDeadline: BigInt(bet.acceptDeadline).toString(),
        lockedAt: BigInt(bet.lockedAt).toString(),
        expiry: BigInt(bet.expiry).toString(),
        resolveDeadline: BigInt(bet.resolveDeadline).toString(),
        makerStake: BigInt(bet.makerStake).toString(),
        takerStake: BigInt(bet.takerStake).toString(),
        termsHash: bet.termsHash,
        proposal,
        proposalStatus,
      });

      const accounts = [
        { account: String(bet.maker).toLowerCase(), stake: BigInt(bet.makerStake).toString() },
      ];
      const taker = String(bet.taker).toLowerCase();
      if (taker !== ZERO_EVM_ADDRESS && (status === 2 || status === 4)) {
        accounts.push({ account: taker, stake: BigInt(bet.takerStake).toString() });
      }
      for (const entry of accounts) {
        const claimed = Boolean(
          await readContractAt({
            address: coreAddress,
            abi: OPENBET_CORE_ABI,
            functionName: "claimed",
            args: [id, entry.account],
          }),
        );
        positions.push({
          chainId,
          kind: "core",
          contract: coreAddress,
          marketId,
          account: entry.account,
          totalStake: entry.stake,
          outcomeStakes: null,
          claimed,
        });
      }
    }

    for (let id = 1n; poolAddress && id < nextPoolId; id += 1n) {
      const marketId = id.toString();
      const pool = await readContractAt({
        address: poolAddress,
        abi: OPENBET_POOL_ABI,
        functionName: "getPool",
        args: [id],
      });
      const status = Number(pool.status);
      if (status === 0) continue;
      const resolver = String(pool.resolver).toLowerCase();
      const decodedResolver = decodeResolverConfig({
        resolverAddress: resolver,
        resolverData: pool.resolverData,
        deployments: deployment,
      });
      let proposal = null;
      let proposalStatus = null;
      if (
        decodedResolver.kind === RESOLVER_KIND.OPTIMISTIC ||
        (optimisticAddress && resolver === optimisticAddress.toLowerCase())
      ) {
        proposal = await readOptimisticProposalAt("pool", resolver, poolAddress, id, prevProposalByMarket);
        if (proposal) proposalStatus = proposal.status;
      }

      const numOutcomes = Number(pool.numOutcomes);
      const bettors = bettorsByPool.get(marketId) ?? new Map();
      const outcomeTotals = Array.from({ length: numOutcomes }, () => 0n);
      for (const [bettor] of bettors.entries()) {
        const totalStake = BigInt(
          await readContractAt({
            address: poolAddress,
            abi: OPENBET_POOL_ABI,
            functionName: "userTotalStake",
            args: [id, bettor],
          }),
        );
        const outcomeStakes = [];
        for (let outcomeId = 1; outcomeId <= numOutcomes; outcomeId += 1) {
          const stake = BigInt(
            await readContractAt({
              address: poolAddress,
              abi: OPENBET_POOL_ABI,
              functionName: "userOutcomeStake",
              args: [id, outcomeId, bettor],
            }),
          );
          outcomeStakes.push(stake.toString());
          outcomeTotals[outcomeId - 1] += stake;
        }
        const claimed = Boolean(
          await readContractAt({
            address: poolAddress,
            abi: OPENBET_POOL_ABI,
            functionName: "claimed",
            args: [id, bettor],
          }),
        );
        if (totalStake > 0n) {
          positions.push({
            chainId,
            kind: "pool",
            contract: poolAddress,
            marketId,
            account: bettor,
            totalStake: totalStake.toString(),
            outcomeStakes,
            claimed,
          });
        }
      }

      markets.push({
        chainId,
        kind: "pool",
        contract: poolAddress,
        marketId,
        status,
        statusName: EVM_STATUS_NAMES.pool[status] ?? "UNKNOWN",
        finalOutcome: Number(pool.finalOutcome),
        creator: String(pool.creator).toLowerCase(),
        gateSigner: String(pool.gateSigner).toLowerCase(),
        token: String(pool.token).toLowerCase(),
        resolver,
        resolverKind: decodedResolver.kind,
        resolverData: pool.resolverData,
        resolverConfig: decodedResolver.config,
        members: getResolverMembers(decodedResolver.kind, decodedResolver.config),
        numOutcomes,
        activeOutcomesCount: Number(pool.activeOutcomesCount),
        bettingCloseTime: BigInt(pool.bettingCloseTime).toString(),
        expiry: BigInt(pool.expiry).toString(),
        resolveDeadline: BigInt(pool.resolveDeadline).toString(),
        maxStakePerUser: BigInt(pool.maxStakePerUser).toString(),
        totalPool: BigInt(pool.totalPool).toString(),
        outcomePools: outcomeTotals.map((value) => value.toString()),
        termsHash: pool.termsHash,
        proposal,
        proposalStatus,
      });
    }

    if (orderAddress) {
      const claimLogSet = orderClaimedByOrder;
      for (let id = 1n; id < nextOrderId; id += 1n) {
        const marketId = id.toString();
        const order = await readContractAt({
          address: orderAddress,
          abi: OPENBET_ORDER_ABI,
          functionName: "getOrder",
          args: [id],
        });
        const status = Number(order.status);
        if (status === 0) continue;
        const resolver = String(order.resolver).toLowerCase();
        const decodedResolver = decodeResolverConfig({
          resolverAddress: resolver,
          resolverData: order.resolverData,
          deployments: deployment,
        });
        let proposal = null;
        let proposalStatus = null;
        if (
          (status === 1 || status === 3) &&
          (decodedResolver.kind === RESOLVER_KIND.OPTIMISTIC ||
            (optimisticAddress && resolver === optimisticAddress.toLowerCase()))
        ) {
          proposal = await readOptimisticProposalAt(
            "order",
            resolver,
            orderAddress,
            id,
            prevProposalByMarket,
          );
          if (proposal) proposalStatus = proposal.status;
        }

        markets.push({
          chainId,
          kind: "order",
          contract: orderAddress,
          marketId,
          status,
          statusName: EVM_STATUS_NAMES.order[status] ?? "UNKNOWN",
          finalOutcome: Number(order.finalOutcome),
          maker: String(order.maker).toLowerCase(),
          gateSigner: String(order.gateSigner).toLowerCase(),
          token: String(order.token).toLowerCase(),
          resolver,
          resolverKind: decodedResolver.kind,
          resolverData: order.resolverData,
          resolverConfig: decodedResolver.config,
          members: getResolverMembers(decodedResolver.kind, decodedResolver.config),
          makerStake: BigInt(order.totalMakerStake).toString(),
          takerStake: BigInt(order.totalTakerStake).toString(),
          filledTakerStake: BigInt(order.filledTakerStake).toString(),
          matchedMakerStake: BigInt(order.matchedMakerStake).toString(),
          claimedFillerStake: BigInt(order.claimedFillerStake ?? 0n).toString(),
          minFillAmount: BigInt(order.minFillAmount).toString(),
          maxFillPerUser: BigInt(order.maxFillPerUser).toString(),
          fillCloseTime: BigInt(order.fillCloseTime).toString(),
          expiry: BigInt(order.expiry).toString(),
          resolveDeadline: BigInt(order.resolveDeadline).toString(),
          unmatchedWithdrawn: Boolean(order.unmatchedWithdrawn),
          makerClaimed: Boolean(
            await readContractAt({
              address: orderAddress,
              abi: OPENBET_ORDER_ABI,
              functionName: "claimed",
              args: [id, order.maker],
            }),
          ),
          fillerCount: Number(order.fillerCount),
          termsHash: order.termsHash,
          proposal,
          proposalStatus,
        });

        const makerAddress = String(order.maker).toLowerCase();
        const fillers = new Set(orderFillersByOrder.get(marketId) ?? []);
        for (const filler of claimLogSet.get(marketId) ?? []) fillers.add(filler);
        for (const filler of fillers) {
          if (filler.toLowerCase() === makerAddress) continue;
          const fillAmount = BigInt(
            await readContractAt({
              address: orderAddress,
              abi: OPENBET_ORDER_ABI,
              functionName: "userFill",
              args: [id, filler],
            }),
          );
          const matchedMaker = BigInt(
            await readContractAt({
              address: orderAddress,
              abi: OPENBET_ORDER_ABI,
              functionName: "userMatchedMaker",
              args: [id, filler],
            }),
          );
          if (fillAmount === 0n && matchedMaker === 0n) continue;
          const claimed = Boolean(
            await readContractAt({
              address: orderAddress,
              abi: OPENBET_ORDER_ABI,
              functionName: "claimed",
              args: [id, filler],
            }),
          );
          orderPositions.push({
            chainId,
            contract: orderAddress,
            marketId,
            account: filler,
            fillAmount: fillAmount.toString(),
            matchedMaker: matchedMaker.toString(),
            claimed,
          });
        }
      }
    }

    for (const market of markets) {
      if (!market.proposal) continue;
      const key = `${market.kind}:${market.contract.toLowerCase()}:${market.marketId}`;
      const prev = prevProposalByMarket.get(key) ?? null;
      try {
        if (JSON.stringify(prev) !== JSON.stringify(market.proposal)) {
          proposalUpdates.push({
            family: "evm",
            chainId,
            kind: market.kind,
            contract: market.contract,
            marketId: market.marketId,
            marketKey: `evm:${chainId}:${market.kind}:${market.contract}:${market.marketId}`,
            proposal: market.proposal,
          });
        }
      } catch {
        // Ignore serialization differences.
      }
    }

    const walletSet = new Set();
    const addWallet = (value) => {
      if (typeof value !== "string") return;
      const normalized = value.trim().toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(normalized) || normalized === ZERO_EVM_ADDRESS) return;
      walletSet.add(normalized);
    };
    for (const market of markets) {
      addWallet(market.maker);
      addWallet(market.taker);
      addWallet(market.creator);
      if (market.proposal) {
        addWallet(market.proposal.proposer);
        addWallet(market.proposal.challenger);
      }
    }
    for (const position of positions) addWallet(position.account);
    for (const position of orderPositions) addWallet(position.account);
    const wallets = Array.from(walletSet);

    const orderedBlocks = hashesToStore.sort((a, b) =>
      a.number === b.number ? 0 : a.number < b.number ? -1 : 1,
    );

    withTransaction(db, () => {
      db.prepare("DELETE FROM evm_positions WHERE chain_id = ?").run(chainId);
      db.prepare("DELETE FROM evm_order_positions WHERE chain_id = ?").run(chainId);
      db.prepare("DELETE FROM evm_markets WHERE chain_id = ?").run(chainId);
      if (poolAddress) {
        db.prepare("DELETE FROM evm_pool_bettors WHERE chain_id = ? AND contract_address = ?").run(
          chainId,
          poolAddress.toLowerCase(),
        );
      }

      const insertMarket = db.prepare(
        `INSERT INTO evm_markets (
          chain_id, kind, contract_address, market_id, status, status_name, final_outcome,
          creator, maker, taker, gate_signer, token, resolver, resolver_kind, resolver_data,
          resolver_config_json, members_json, accept_deadline, locked_at, betting_close_time,
          fill_close_time, expiry, resolve_deadline, active_outcomes_count, num_outcomes,
          max_stake_per_user, total_pool, outcome_pools_json, maker_stake, taker_stake,
          filled_taker_stake, matched_maker_stake, min_fill_amount, max_fill_per_user,
          claimed_filler_stake, unmatched_withdrawn, maker_claimed, filler_count, terms_hash,
          proposal_status, proposal_proposed_outcome, proposal_final_outcome,
          proposal_refund_both_bonds, proposal_proposed_at, proposal_challenge_deadline,
          proposal_resolve_deadline, proposal_proposer, proposal_challenger, proposal_bond_amount,
          proposal_json, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );
      for (const market of markets) {
        const proposal = market.proposal;
        insertMarket.run(
          market.chainId,
          market.kind,
          market.contract,
          market.marketId,
          market.status,
          market.statusName,
          market.finalOutcome ?? null,
          market.creator ?? null,
          market.maker ?? null,
          market.taker ?? null,
          market.gateSigner ?? null,
          market.token ?? null,
          market.resolver ?? null,
          market.resolverKind ?? null,
          market.resolverData ?? null,
          market.resolverConfig ? stringifyJson(market.resolverConfig) : null,
          JSON.stringify(market.members ?? []),
          market.acceptDeadline ?? null,
          market.lockedAt ?? null,
          market.bettingCloseTime ?? null,
          market.fillCloseTime ?? null,
          market.expiry ?? null,
          market.resolveDeadline ?? null,
          market.activeOutcomesCount ?? null,
          market.numOutcomes ?? null,
          market.maxStakePerUser ?? null,
          market.totalPool ?? null,
          market.outcomePools ? JSON.stringify(market.outcomePools) : null,
          market.makerStake ?? null,
          market.takerStake ?? null,
          market.filledTakerStake ?? null,
          market.matchedMakerStake ?? null,
          market.minFillAmount ?? null,
          market.maxFillPerUser ?? null,
          market.claimedFillerStake ?? null,
          market.unmatchedWithdrawn ? 1 : 0,
          market.makerClaimed ? 1 : 0,
          market.fillerCount ?? null,
          market.termsHash ?? null,
          proposal ? proposal.status : null,
          proposal ? proposal.proposedOutcome : null,
          proposal ? proposal.finalOutcome : null,
          proposal ? (proposal.refundBothBonds ? 1 : 0) : null,
          proposal ? proposal.proposedAt : null,
          proposal ? proposal.challengeDeadline : null,
          proposal ? proposal.resolveDeadline : null,
          proposal ? String(proposal.proposer ?? "").toLowerCase() : null,
          proposal ? String(proposal.challenger ?? "").toLowerCase() : null,
          proposal ? proposal.bondAmount : null,
          proposal ? JSON.stringify(proposal) : null,
          nowMs,
        );
      }

      const insertPosition = db.prepare(
        `INSERT OR REPLACE INTO evm_positions (
          chain_id, kind, contract_address, market_id, account, total_stake,
          outcome_stakes_json, claimed, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?)`,
      );
      for (const position of positions) {
        insertPosition.run(
          position.chainId,
          position.kind,
          position.contract,
          position.marketId,
          position.account,
          position.totalStake,
          position.outcomeStakes ? JSON.stringify(position.outcomeStakes) : null,
          position.claimed ? 1 : 0,
          nowMs,
        );
      }

      const insertOrderPosition = db.prepare(
        `INSERT OR REPLACE INTO evm_order_positions (
          chain_id, contract_address, contract, market_id, user_address, fill_amount,
          matched_maker, claimed, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?)`,
      );
      for (const position of orderPositions) {
        insertOrderPosition.run(
          position.chainId,
          position.contract,
          position.contract,
          position.marketId,
          position.account,
          position.fillAmount,
          position.matchedMaker,
          position.claimed ? 1 : 0,
          nowMs,
        );
      }

      if (poolAddress) {
        const insertPoolBettor = db.prepare(
          "INSERT OR IGNORE INTO evm_pool_bettors (chain_id, contract_address, pool_id, bettor) VALUES (?, ?, ?, ?)",
        );
        for (const position of positions) {
          if (position.kind === "pool") {
            insertPoolBettor.run(chainId, poolAddress.toLowerCase(), position.marketId, position.account);
          }
        }
      }

      if (orderAddress) {
        db.prepare("DELETE FROM evm_order_fillers WHERE chain_id = ? AND contract_address = ?").run(
          chainId,
          orderAddress.toLowerCase(),
        );
        const insertOrderFiller = db.prepare(
          "INSERT OR IGNORE INTO evm_order_fillers (chain_id, contract_address, order_id, filler) VALUES (?, ?, ?, ?)",
        );
        for (const position of orderPositions) {
          insertOrderFiller.run(
            chainId,
            orderAddress.toLowerCase(),
            position.marketId,
            position.account,
          );
        }
      }

      if (reorgAncestor !== null) {
        db.prepare(
          "DELETE FROM evm_block_hashes WHERE chain_id = ? AND block_number > ?",
        ).run(chainId, Number(reorgAncestor));
      }

      if (orderedBlocks.length > 0) {
        storeBlockHashes(chainId, orderedBlocks);
        if (safeTip !== null && safeTip > BLOCK_HASH_RETENTION) {
          db.prepare(
            "DELETE FROM evm_block_hashes WHERE chain_id = ? AND block_number < ?",
          ).run(chainId, Number(safeTip - BLOCK_HASH_RETENTION));
        }
      }

      if (safeTip !== null) {
        const upsertCursor = db.prepare(
          `INSERT INTO sync_cursors (cursor_key, chain_or_cluster, cursor_value, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(cursor_key) DO UPDATE SET cursor_value=excluded.cursor_value, updated_at=excluded.updated_at`,
        );
        upsertCursor.run(cursorKey, String(chainId), safeTip.toString(), nowMs);
        if (orderLogsCursorKey) {
          upsertCursor.run(orderLogsCursorKey, String(chainId), safeTip.toString(), nowMs);
        }
      }
    });

    if (typeof onMarketUpdate === "function") {
      try {
        onMarketUpdate({
          family: "evm",
          chainId,
          markets: markets.length,
          marketKeys: markets.map(
            (market) =>
              `evm:${chainId}:${market.kind}:${market.contract.toLowerCase()}:${market.marketId}`,
          ),
          positions: positions.length,
          orderPositions: orderPositions.length,
          wallets,
          reorg: reorgAncestor !== null,
        });
      } catch {
        // SSE notifications are best-effort.
      }
    }
    if (typeof onProposalUpdate === "function") {
      for (const update of proposalUpdates) {
        try {
          onProposalUpdate(update);
        } catch {
          // Ignore notification failures.
        }
      }
    }

    return {
      chainId,
      nextBetId: nextBetId.toString(),
      nextPoolId: nextPoolId.toString(),
      nextOrderId: nextOrderId.toString(),
      markets: markets.length,
      positions: positions.length,
      orderPositions: orderPositions.length,
      reorg: reorgAncestor !== null,
      reorgAncestor: reorgAncestor !== null ? reorgAncestor.toString() : null,
      lagging: false,
      safeTip: safeTip !== null ? safeTip.toString() : null,
    };
  }

  function getBlockHashes(chainId) {
    return db
      .prepare(
        "SELECT block_number, block_hash, parent_hash FROM evm_block_hashes WHERE chain_id = ? ORDER BY block_number ASC",
      )
      .all(Number(chainId));
  }

  return { syncEvmOnce, getBlockHashes, ensureSchema: () => ensureEvmIndexerSchema(db) };
}

export { PROPOSAL_STATUS_NAMES };
