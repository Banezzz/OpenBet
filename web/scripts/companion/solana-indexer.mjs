/**
 * Solana hybrid cold-start snapshot + incremental WebSocket indexer for the
 * OpenBet v1.2 program (bets, pools, orders, order fills, witness sets,
 * tallies, optimistic state/tallies, and 9-byte OBCLOSED tombstones).
 */

import {
  BET_DISCRIMINATOR,
  BET_STATUS_CODES,
  CLOSED_MARKET_DISCRIMINATOR,
  CLOSED_MARKET_TOMBSTONE_LEN,
  OPTIMISTIC_STATE_DISCRIMINATOR,
  OPTIMISTIC_TALLY_DISCRIMINATOR,
  ORDER_DISCRIMINATOR,
  ORDER_FILL_DISCRIMINATOR,
  POOL_DISCRIMINATOR,
  POOL_POSITION_DISCRIMINATOR,
  VOTE_TALLY_DISCRIMINATOR,
  WITNESS_SET_DISCRIMINATOR,
  base64ToBytes,
  bytesToHex,
  decodeBetAccount,
  decodeMarketTombstone,
  decodeOptimisticStateAccount,
  decodeOptimisticTallyAccount,
  decodeOrderAccount,
  decodeOrderFillAccount,
  decodePoolAccount,
  decodePoolPositionAccount,
  decodeVoteTallyAccount,
  decodeWitnessSetAccount,
  parseSolanaPubkey,
} from "../lib/solana-wire.mjs";

function stringifyJson(value) {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));
}

function toSqlSlot(slot) {
  if (slot === undefined || slot === null) return 0;
  try {
    const value = BigInt(slot);
    if (value < 0n) return 0;
    return Number(value);
  } catch {
    return 0;
  }
}

function toSqlLamports(lamports) {
  if (lamports === undefined || lamports === null) return "0";
  try {
    return BigInt(lamports).toString();
  } catch {
    return "0";
  }
}

export function ensureSolanaIndexerSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS solana_orders (
      cluster TEXT NOT NULL,
      program_id TEXT NOT NULL,
      address TEXT NOT NULL,
      status TEXT NOT NULL,
      final_outcome TEXT NOT NULL,
      maker TEXT NOT NULL,
      mint TEXT,
      vault TEXT,
      gate_signer TEXT,
      order_seed TEXT,
      created_slot TEXT NOT NULL,
      created_at TEXT,
      total_maker_stake TEXT,
      total_taker_stake TEXT,
      filled_taker_stake TEXT,
      matched_maker_stake TEXT,
      claimed_filler_stake TEXT,
      min_fill_amount TEXT,
      max_fill_per_user TEXT,
      fill_close_time TEXT,
      expiry TEXT,
      resolve_deadline TEXT,
      terms_hash TEXT,
      maker_claimed INTEGER NOT NULL DEFAULT 0,
      unmatched_withdrawn INTEGER NOT NULL DEFAULT 0,
      filler_count INTEGER NOT NULL DEFAULT 0,
      resolver_json TEXT NOT NULL,
      resolver_kind TEXT,
      members_json TEXT,
      lamports TEXT NOT NULL DEFAULT '0',
      sync_generation INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      updated_slot INTEGER NOT NULL DEFAULT 0,
      is_tombstoned INTEGER NOT NULL DEFAULT 0,
      rent_reclaimed INTEGER NOT NULL DEFAULT 0,
      tombstone_kind INTEGER,
      PRIMARY KEY(cluster, program_id, address)
    );

    CREATE TABLE IF NOT EXISTS solana_order_fills (
      cluster TEXT NOT NULL,
      program_id TEXT NOT NULL,
      address TEXT NOT NULL,
      "order" TEXT NOT NULL,
      filler TEXT NOT NULL,
      claimed INTEGER NOT NULL DEFAULT 0,
      taker_stake TEXT NOT NULL,
      matched_maker_stake TEXT NOT NULL,
      lamports TEXT NOT NULL DEFAULT '0',
      sync_generation INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      updated_slot INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(cluster, program_id, address)
    );
  `);

  const ensureColumn = (table, column, definition) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some((entry) => entry.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  };
  for (const table of ["solana_bets", "solana_pools", "solana_orders"]) {
    ensureColumn(table, "updated_slot", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(table, "is_tombstoned", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(table, "rent_reclaimed", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(table, "tombstone_kind", "INTEGER");
  }
  ensureColumn("solana_pools", "claimed_eligible_stake", "TEXT NOT NULL DEFAULT '0'");
  for (const table of [
    "solana_positions",
    "solana_witness_sets",
    "solana_vote_tallies",
    "solana_optimistic_states",
    "solana_optimistic_tallies",
    "solana_order_fills",
  ]) {
    ensureColumn(table, "updated_slot", "INTEGER NOT NULL DEFAULT 0");
  }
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
      // Preserve original error.
    }
    throw error;
  }
}

function enrichSolanaResolver(resolver, witnessSets) {
  if (!resolver) return { members: [] };
  if (resolver.kind === "SocialMultisigInline") {
    return { members: resolver.config.witnesses ?? [] };
  }
  if (resolver.kind === "SocialMultisigSet") {
    const set = witnessSets.get(resolver.config.witnessSet);
    return { members: set?.witnesses ?? [] };
  }
  if (resolver.kind === "OptimisticBond") {
    const arbiters = resolver.config.arbiters;
    if (arbiters.kind === "Inline") return { members: arbiters.witnesses ?? [] };
    if (arbiters.kind === "Set") {
      const set = witnessSets.get(arbiters.witnessSet);
      return { members: set?.witnesses ?? [] };
    }
  }
  return { members: [] };
}

function extractAccountData(account) {
  if (!account) return null;
  if (account.data instanceof Uint8Array) return account.data;
  if (account.dataBytes instanceof Uint8Array) return account.dataBytes;
  if (Array.isArray(account.data)) {
    try {
      return base64ToBytes(account.data[0]);
    } catch {
      return null;
    }
  }
  if (typeof account.data === "string") {
    try {
      return base64ToBytes(account.data);
    } catch {
      return null;
    }
  }
  if (typeof account.data === "object" && account.data !== null) {
    const inner = account.data.data ?? account.data[0];
    if (Array.isArray(inner) || typeof inner === "string") {
      try {
        return base64ToBytes(Array.isArray(inner) ? inner[0] : inner);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function normalizeWsUrl(url) {
  if (typeof url !== "string") return url;
  if (url.startsWith("http://")) return `ws://${url.slice(7)}`;
  if (url.startsWith("https://")) return `wss://${url.slice(8)}`;
  return url;
}

export function deriveSolanaWsUrl(httpUrl) {
  if (typeof httpUrl !== "string") return null;
  const trimmed = httpUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  const scheme = parsed.protocol === "https:" ? "wss" : "ws";
  // Match Agave / web3.js PubSub convention: when an explicit non-default HTTP
  // RPC port is configured (for example :8899 on localnet or self-hosted nodes),
  // derive the WebSocket PubSub port as rpc_port + 1 (:8900).
  let hostPart = parsed.host;
  if (parsed.port !== "") {
    const portNum = Number(parsed.port);
    if (
      Number.isInteger(portNum) &&
      portNum > 0 &&
      portNum < 65535 &&
      portNum !== 80 &&
      portNum !== 443
    ) {
      hostPart = `${parsed.hostname}:${portNum + 1}`;
    }
  }
  const auth =
    parsed.username || parsed.password
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ""}@`
      : "";
  const pathAndQuery = `${parsed.pathname === "/" && !trimmed.slice(trimmed.indexOf("://") + 3).includes("/") ? "" : parsed.pathname}${parsed.search}`;
  return `${scheme}://${auth}${hostPart}${pathAndQuery}`;
}

export class SolanaWsManager {
  constructor({
    cluster,
    programId,
    wsUrl,
    WebSocketImpl,
    commitment = "confirmed",
    onOpen = null,
    onProgramNotification = null,
    onLogsNotification = null,
    onError = null,
    reconnectBaseMs = 100,
    reconnectMaxMs = 5000,
  }) {
    this.cluster = cluster;
    this.programId = programId;
    this.wsUrl = wsUrl;
    this.WebSocketImpl = WebSocketImpl;
    this.commitment = commitment;
    this.onOpen = onOpen;
    this.onProgramNotification = onProgramNotification;
    this.onLogsNotification = onLogsNotification;
    this.onError = onError;
    this.reconnectBaseMs = reconnectBaseMs;
    this.reconnectMaxMs = reconnectMaxMs;
    this.socket = null;
    this.opened = false;
    this.stopped = false;
    this.attempt = 0;
    this.reconnectTimer = null;
    this.subscriptionIds = [];
    this.sentSubscriptions = false;
    this.hasConnectedOnce = false;
  }

  start() {
    if (this.stopped) return;
    if (this.WebSocketImpl === undefined || this.WebSocketImpl === null) return;
    this.connect();
  }

  connect() {
    if (this.stopped) return;
    let socket;
    try {
      socket = new this.WebSocketImpl(normalizeWsUrl(this.wsUrl));
    } catch (error) {
      this.handleError(error);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.opened = false;
    this.sentSubscriptions = false;

    const handleOpen = () => {
      if (this.stopped || this.socket !== socket) return;
      if (this.opened) return;
      this.opened = true;
      this.attempt = 0;
      const isReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.subscribe(socket);
      if (typeof this.onOpen === "function") {
        try {
          this.onOpen({ isReconnect, cluster: this.cluster, programId: this.programId });
        } catch {
          // Ignore observer failures.
        }
      }
    };

    const handleMessage = (event) => {
      if (this.stopped || this.socket !== socket) return;
      let text = event;
      if (event && typeof event === "object" && "data" in event) {
        text = event.data;
      }
      if (text && typeof text === "object" && typeof text.text === "function") {
        void text
          .text()
          .then((value) => this.handleMessageText(socket, value))
          .catch(() => {});
        return;
      }
      if (text instanceof Uint8Array) {
        text = new TextDecoder().decode(text);
      } else if (text instanceof ArrayBuffer) {
        text = new TextDecoder().decode(new Uint8Array(text));
      }
      this.handleMessageText(socket, text);
    };

    const handleClose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.scheduleReconnect();
    };

    const handleError = (error) => {
      this.handleError(error);
    };

    let attachedViaListeners = false;
    if (typeof socket.addEventListener === "function") {
      try {
        socket.addEventListener("open", handleOpen);
        socket.addEventListener("message", handleMessage);
        socket.addEventListener("close", handleClose);
        socket.addEventListener("error", handleError);
        attachedViaListeners = true;
      } catch {
        attachedViaListeners = false;
      }
    }
    if (!attachedViaListeners) {
      try {
        socket.onopen = handleOpen;
        socket.onmessage = handleMessage;
        socket.onclose = handleClose;
        socket.onerror = handleError;
      } catch {
        // Some minimal test doubles may not accept property assignment.
      }
    }
    if (socket.readyState === 1) {
      handleOpen();
    }
  }

  subscribe(socket) {
    if (this.sentSubscriptions) return;
    this.sentSubscriptions = true;
    const payloads = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "programSubscribe",
        params: [this.programId, { encoding: "base64", commitment: this.commitment }],
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "logsSubscribe",
        params: [{ mentions: [this.programId] }, { commitment: this.commitment }],
      },
    ];
    for (const payload of payloads) {
      try {
        const result = socket.send(JSON.stringify(payload));
        if (result && typeof result.catch === "function") result.catch(() => {});
      } catch (error) {
        this.handleError(error);
      }
    }
  }

  handleMessageText(socket, text) {
    if (this.socket !== socket) return;
    if (typeof text !== "string" || text.length === 0) return;
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return;
    }
    if (!payload || typeof payload !== "object") return;
    if (payload.id === 1 || payload.id === 2) {
      if (payload.result !== undefined) {
        this.subscriptionIds.push(payload.result);
      }
      if (payload.error) {
        this.handleError(new Error(`Solana WS subscription ${payload.id} failed: ${payload.error.message ?? "unknown"}`));
      }
      return;
    }
    if (payload.method === "programNotification") {
      const result = payload.params?.result ?? payload.params;
      const context = result?.context ?? payload.params?.context ?? {};
      const value = result?.value ?? result;
      const account = value?.account ?? value;
      const pubkey = value?.pubkey ?? account?.pubkey;
      const slot = toSqlSlot(context?.slot ?? value?.slot ?? 0);
      if (typeof this.onProgramNotification === "function" && pubkey && account) {
        try {
          const maybePromise = this.onProgramNotification({ pubkey, account, slot });
          if (maybePromise && typeof maybePromise.catch === "function") maybePromise.catch(() => {});
        } catch (error) {
          this.handleError(error);
        }
      }
      return;
    }
    if (payload.method === "logsNotification") {
      const result = payload.params?.result ?? payload.params;
      const context = result?.context ?? {};
      const value = result?.value ?? {};
      const slot = toSqlSlot(context?.slot ?? 0);
      const logs = Array.isArray(value?.logs) ? value.logs : [];
      if (typeof this.onLogsNotification === "function") {
        try {
          const maybePromise = this.onLogsNotification({
            slot,
            logs,
            signature: value?.signature ?? null,
            err: value?.err ?? null,
          });
          if (maybePromise && typeof maybePromise.catch === "function") maybePromise.catch(() => {});
        } catch (error) {
          this.handleError(error);
        }
      }
    }
  }

  handleError(error) {
    if (typeof this.onError === "function") {
      try {
        this.onError(error);
      } catch {
        // Ignore observer failures.
      }
    }
  }

  scheduleReconnect() {
    if (this.stopped) return;
    if (this.reconnectTimer) return;
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * 2 ** Math.min(this.attempt, 6),
    );
    const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(delay / 2)));
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay + jitter);
    this.reconnectTimer.unref?.();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        // Best-effort close.
      }
    }
  }
}

export function createSolanaIndexer({
  db,
  getClient,
  programs = {},
  options = {},
  resolveNowMs,
  onMarketUpdate = null,
  onProposalUpdate = null,
}) {
  ensureSolanaIndexerSchema(db);

  const activeSyncs = new Set();
  const SOLANA_SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
  const SOLANA_PUBKEY_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const SOLANA_PARTICIPANT_FIELDS = [
    "maker",
    "taker",
    "creator",
    "bettor",
    "filler",
    "proposer",
    "challenger",
  ];

  function addSolanaParticipantWallets(target, source) {
    if (!source || typeof source !== "object") return;
    for (const field of SOLANA_PARTICIPANT_FIELDS) {
      const value = source[field];
      if (typeof value !== "string" || value.length === 0) continue;
      if (value === SOLANA_SYSTEM_PROGRAM_ID) continue;
      if (!SOLANA_PUBKEY_PATTERN.test(value)) continue;
      if (!target.includes(value)) target.push(value);
    }
  }

  function buildSolanaMarketKeyList(cluster, programId, addresses) {
    const keys = [];
    const push = (value) => {
      if (typeof value !== "string" || value.length === 0) return;
      if (!keys.includes(value)) keys.push(value);
    };
    for (const address of addresses) {
      if (typeof address !== "string" || address.length === 0) continue;
      push(`solana:${cluster}:${programId}:${address}`);
      push(`solana:${programId}:${address}`);
    }
    return keys;
  }

  function recordConcurrentWsMutation(cluster, programId, pubkey, slot = 0, tombstoned = false) {
    if (activeSyncs.size === 0) return;
    const sqlSlot = toSqlSlot(slot);
    for (const context of activeSyncs) {
      if (context.cluster !== cluster) continue;
      if (String(context.programId) !== String(programId)) continue;
      const previous = context.concurrentWsUpdates.get(pubkey);
      context.concurrentWsUpdates.set(pubkey, {
        slot: Math.max(previous?.slot ?? 0, sqlSlot),
        tombstoned: Boolean(previous?.tombstoned || tombstoned),
      });
    }
  }

  function currentGeneration(cluster, programId) {
    const row = db
      .prepare("SELECT generation FROM solana_sync_state WHERE cluster = ? AND program_id = ?")
      .get(cluster, programId);
    return Number(row?.generation ?? 0);
  }

  function loadWitnessSetMap(cluster, programId) {
    const map = new Map();
    const rows = db
      .prepare(
        "SELECT address, witnesses_json FROM solana_witness_sets WHERE cluster = ? AND program_id = ?",
      )
      .all(cluster, programId);
    for (const row of rows) {
      try {
        map.set(row.address, { witnesses: JSON.parse(row.witnesses_json || "[]") });
      } catch {
        map.set(row.address, { witnesses: [] });
      }
    }
    return map;
  }

  function upsertSolanaBet(cluster, programId, address, bet, lamports, generation, nowMs, slot) {
    const witnessSetMap = loadWitnessSetMap(cluster, programId);
    const enriched = enrichSolanaResolver(bet.resolver, witnessSetMap);
    const result = db
      .prepare(
        `INSERT INTO solana_bets (
          cluster, program_id, address, status, final_outcome, maker, taker, mint, vault,
          bet_seed, created_slot, created_at, maker_stake, taker_stake, accept_deadline,
          locked_at, expiry, resolve_deadline, terms_hash, maker_claimed, taker_claimed,
          resolver_json, resolver_kind, members_json, lamports, sync_generation, updated_at,
          updated_slot, is_tombstoned, rent_reclaimed
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          status=excluded.status, final_outcome=excluded.final_outcome, maker=excluded.maker,
          taker=excluded.taker, mint=excluded.mint, vault=excluded.vault, bet_seed=excluded.bet_seed,
          created_slot=excluded.created_slot, created_at=excluded.created_at, maker_stake=excluded.maker_stake,
          taker_stake=excluded.taker_stake, accept_deadline=excluded.accept_deadline, locked_at=excluded.locked_at,
          expiry=excluded.expiry, resolve_deadline=excluded.resolve_deadline, terms_hash=excluded.terms_hash,
          maker_claimed=excluded.maker_claimed, taker_claimed=excluded.taker_claimed,
          resolver_json=excluded.resolver_json, resolver_kind=excluded.resolver_kind,
          members_json=excluded.members_json, lamports=excluded.lamports,
          sync_generation=excluded.sync_generation, updated_at=excluded.updated_at,
          updated_slot=excluded.updated_slot, is_tombstoned=0, rent_reclaimed=0
        WHERE excluded.updated_slot >= solana_bets.updated_slot AND solana_bets.is_tombstoned = 0`,
      )
      .run(
        cluster,
        programId,
        address,
        bet.status,
        bet.finalOutcome,
        bet.maker,
        bet.taker,
        bet.mint,
        bet.vault,
        bet.betSeed.toString(),
        bet.createdSlot.toString(),
        bet.createdAt.toString(),
        bet.makerStake.toString(),
        bet.takerStake.toString(),
        bet.acceptDeadline.toString(),
        bet.lockedAt.toString(),
        bet.expiry.toString(),
        bet.resolveDeadline.toString(),
        bet.termsHash,
        bet.makerClaimed ? 1 : 0,
        bet.takerClaimed ? 1 : 0,
        stringifyJson(bet.resolver),
        bet.resolver.kind,
        JSON.stringify(enriched.members),
        lamports,
        generation,
        nowMs,
        slot,
      );
    return result.changes > 0;
  }

  function upsertSolanaPool(cluster, programId, address, pool, lamports, generation, nowMs, slot) {
    const witnessSetMap = loadWitnessSetMap(cluster, programId);
    const enriched = enrichSolanaResolver(pool.resolver, witnessSetMap);
    const result = db
      .prepare(
        `INSERT INTO solana_pools (
          cluster, program_id, address, status, final_outcome, num_outcomes, active_outcomes_count,
          creator, mint, vault, gate_signer, pool_seed, created_slot, created_at,
          betting_close_time, expiry, resolve_deadline, max_stake_per_user, total_pool,
          outcome_pools_json, terms_hash, resolver_json, resolver_kind, members_json,
          claimed_eligible_stake,
          lamports, sync_generation, updated_at, updated_slot, is_tombstoned, rent_reclaimed
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          status=excluded.status, final_outcome=excluded.final_outcome, num_outcomes=excluded.num_outcomes,
          active_outcomes_count=excluded.active_outcomes_count, creator=excluded.creator, mint=excluded.mint,
          vault=excluded.vault, gate_signer=excluded.gate_signer, pool_seed=excluded.pool_seed,
          created_slot=excluded.created_slot, created_at=excluded.created_at,
          betting_close_time=excluded.betting_close_time, expiry=excluded.expiry,
          resolve_deadline=excluded.resolve_deadline, max_stake_per_user=excluded.max_stake_per_user,
          total_pool=excluded.total_pool, outcome_pools_json=excluded.outcome_pools_json,
          terms_hash=excluded.terms_hash, resolver_json=excluded.resolver_json,
          resolver_kind=excluded.resolver_kind, members_json=excluded.members_json,
          claimed_eligible_stake=excluded.claimed_eligible_stake,
          lamports=excluded.lamports, sync_generation=excluded.sync_generation, updated_at=excluded.updated_at,
          updated_slot=excluded.updated_slot, is_tombstoned=0, rent_reclaimed=0
        WHERE excluded.updated_slot >= solana_pools.updated_slot AND solana_pools.is_tombstoned = 0`,
      )
      .run(
        cluster,
        programId,
        address,
        pool.status,
        pool.finalOutcome,
        pool.numOutcomes,
        pool.activeOutcomesCount,
        pool.creator,
        pool.mint,
        pool.vault,
        pool.gateSigner,
        pool.poolSeed.toString(),
        pool.createdSlot.toString(),
        pool.createdAt.toString(),
        pool.bettingCloseTime.toString(),
        pool.expiry.toString(),
        pool.resolveDeadline.toString(),
        pool.maxStakePerUser.toString(),
        pool.totalPool.toString(),
        JSON.stringify(pool.outcomePools.map((value) => value.toString())),
        pool.termsHash,
        stringifyJson(pool.resolver),
        pool.resolver.kind,
        JSON.stringify(enriched.members),
        (pool.claimedEligibleStake ?? 0n).toString(),
        lamports,
        generation,
        nowMs,
        slot,
      );
    return result.changes > 0;
  }

  function upsertSolanaOrder(cluster, programId, address, order, lamports, generation, nowMs, slot) {
    const witnessSetMap = loadWitnessSetMap(cluster, programId);
    const enriched = enrichSolanaResolver(order.resolver, witnessSetMap);
    const result = db
      .prepare(
        `INSERT INTO solana_orders (
          cluster, program_id, address, status, final_outcome, maker, mint, vault, gate_signer,
          order_seed, created_slot, created_at, total_maker_stake, total_taker_stake,
          filled_taker_stake, matched_maker_stake, claimed_filler_stake, min_fill_amount,
          max_fill_per_user, fill_close_time, expiry, resolve_deadline, terms_hash,
          maker_claimed, unmatched_withdrawn, filler_count, resolver_json, resolver_kind,
          members_json, lamports, sync_generation, updated_at, updated_slot, is_tombstoned,
          rent_reclaimed
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          status=excluded.status, final_outcome=excluded.final_outcome, maker=excluded.maker,
          mint=excluded.mint, vault=excluded.vault, gate_signer=excluded.gate_signer,
          order_seed=excluded.order_seed, created_slot=excluded.created_slot,
          created_at=excluded.created_at, total_maker_stake=excluded.total_maker_stake,
          total_taker_stake=excluded.total_taker_stake, filled_taker_stake=excluded.filled_taker_stake,
          matched_maker_stake=excluded.matched_maker_stake,
          claimed_filler_stake=excluded.claimed_filler_stake, min_fill_amount=excluded.min_fill_amount,
          max_fill_per_user=excluded.max_fill_per_user, fill_close_time=excluded.fill_close_time,
          expiry=excluded.expiry, resolve_deadline=excluded.resolve_deadline,
          terms_hash=excluded.terms_hash, maker_claimed=excluded.maker_claimed,
          unmatched_withdrawn=excluded.unmatched_withdrawn, filler_count=excluded.filler_count,
          resolver_json=excluded.resolver_json, resolver_kind=excluded.resolver_kind,
          members_json=excluded.members_json, lamports=excluded.lamports,
          sync_generation=excluded.sync_generation, updated_at=excluded.updated_at,
          updated_slot=excluded.updated_slot, is_tombstoned=0, rent_reclaimed=0
        WHERE excluded.updated_slot >= solana_orders.updated_slot AND solana_orders.is_tombstoned = 0`,
      )
      .run(
        cluster,
        programId,
        address,
        order.status,
        order.finalOutcome,
        order.maker,
        order.mint,
        order.vault,
        order.gateSigner,
        order.orderSeed.toString(),
        order.createdSlot.toString(),
        order.createdAt.toString(),
        order.totalMakerStake.toString(),
        order.totalTakerStake.toString(),
        order.filledTakerStake.toString(),
        order.matchedMakerStake.toString(),
        order.claimedFillerStake.toString(),
        order.minFillAmount.toString(),
        order.maxFillPerUser.toString(),
        order.fillCloseTime.toString(),
        order.expiry.toString(),
        order.resolveDeadline.toString(),
        order.termsHash,
        order.makerClaimed ? 1 : 0,
        order.unmatchedWithdrawn ? 1 : 0,
        order.fillerCount,
        stringifyJson(order.resolver),
        order.resolver.kind,
        JSON.stringify(enriched.members),
        lamports,
        generation,
        nowMs,
        slot,
      );
    return result.changes > 0;
  }

  function upsertSolanaOrderFill(cluster, programId, address, fill, lamports, generation, nowMs, slot) {
    const result = db
      .prepare(
        `INSERT INTO solana_order_fills (
          cluster, program_id, address, "order", filler, claimed, taker_stake,
          matched_maker_stake, lamports, sync_generation, updated_at, updated_slot
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          "order"=excluded."order", filler=excluded.filler, claimed=excluded.claimed,
          taker_stake=excluded.taker_stake, matched_maker_stake=excluded.matched_maker_stake,
          lamports=excluded.lamports, sync_generation=excluded.sync_generation,
          updated_at=excluded.updated_at, updated_slot=excluded.updated_slot
        WHERE excluded.updated_slot >= solana_order_fills.updated_slot`,
      )
      .run(
        cluster,
        programId,
        address,
        fill.order,
        fill.filler,
        fill.claimed ? 1 : 0,
        fill.takerStake.toString(),
        fill.matchedMakerStake.toString(),
        lamports,
        generation,
        nowMs,
        slot,
      );
    return result.changes > 0;
  }

  function upsertSolanaPosition(cluster, programId, address, position, lamports, generation, nowMs, slot) {
    const result = db
      .prepare(
        `INSERT INTO solana_positions (
          cluster, program_id, address, pool, bettor, claimed, total_stake,
          outcome_stakes_json, lamports, sync_generation, updated_at, updated_slot
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          pool=excluded.pool, bettor=excluded.bettor, claimed=excluded.claimed,
          total_stake=excluded.total_stake, outcome_stakes_json=excluded.outcome_stakes_json,
          lamports=excluded.lamports, sync_generation=excluded.sync_generation,
          updated_at=excluded.updated_at, updated_slot=excluded.updated_slot
        WHERE excluded.updated_slot >= solana_positions.updated_slot`,
      )
      .run(
        cluster,
        programId,
        address,
        position.pool,
        position.bettor,
        position.claimed ? 1 : 0,
        position.totalStake.toString(),
        JSON.stringify(position.outcomeStakes.map((value) => value.toString())),
        lamports,
        generation,
        nowMs,
        slot,
      );
    return result.changes > 0;
  }

  function upsertSolanaWitnessSet(cluster, programId, address, set, lamports, generation, nowMs, slot) {
    const result = db
      .prepare(
        `INSERT INTO solana_witness_sets (
          cluster, program_id, address, frozen, set_seed, creator, witnesses_json,
          lamports, sync_generation, updated_at, updated_slot
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          frozen=excluded.frozen, set_seed=excluded.set_seed, creator=excluded.creator,
          witnesses_json=excluded.witnesses_json, lamports=excluded.lamports,
          sync_generation=excluded.sync_generation, updated_at=excluded.updated_at,
          updated_slot=excluded.updated_slot
        WHERE excluded.updated_slot >= solana_witness_sets.updated_slot`,
      )
      .run(
        cluster,
        programId,
        address,
        set.frozen ? 1 : 0,
        set.setSeed.toString(),
        set.creator,
        JSON.stringify(set.witnesses),
        lamports,
        generation,
        nowMs,
        slot,
      );
    return result.changes > 0;
  }

  function upsertSolanaVoteTally(cluster, programId, address, tally, lamports, generation, nowMs, slot) {
    const result = db
      .prepare(
        `INSERT INTO solana_vote_tallies (
          cluster, program_id, address, market_kind, outcome, payer, market, seen_mask,
          lamports, sync_generation, updated_at, updated_slot
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          market_kind=excluded.market_kind, outcome=excluded.outcome, payer=excluded.payer,
          market=excluded.market, seen_mask=excluded.seen_mask, lamports=excluded.lamports,
          sync_generation=excluded.sync_generation, updated_at=excluded.updated_at,
          updated_slot=excluded.updated_slot
        WHERE excluded.updated_slot >= solana_vote_tallies.updated_slot`,
      )
      .run(
        cluster,
        programId,
        address,
        tally.marketKind,
        tally.outcome,
        tally.payer,
        tally.market,
        tally.seenMask,
        lamports,
        generation,
        nowMs,
        slot,
      );
    return result.changes > 0;
  }

  function upsertSolanaOptimisticState(cluster, programId, address, state, lamports, generation, nowMs, slot) {
    const result = db
      .prepare(
        `INSERT INTO solana_optimistic_states (
          cluster, program_id, address, market_kind, status, proposed_outcome, final_outcome,
          refund_both_bonds, proposer_claimed, challenger_claimed, market, proposer, challenger,
          bond_amount, proposed_at, challenge_deadline, lamports, sync_generation, updated_at,
          updated_slot
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          market_kind=excluded.market_kind, status=excluded.status,
          proposed_outcome=excluded.proposed_outcome, final_outcome=excluded.final_outcome,
          refund_both_bonds=excluded.refund_both_bonds, proposer_claimed=excluded.proposer_claimed,
          challenger_claimed=excluded.challenger_claimed, market=excluded.market,
          proposer=excluded.proposer, challenger=excluded.challenger,
          bond_amount=excluded.bond_amount, proposed_at=excluded.proposed_at,
          challenge_deadline=excluded.challenge_deadline, lamports=excluded.lamports,
          sync_generation=excluded.sync_generation, updated_at=excluded.updated_at,
          updated_slot=excluded.updated_slot
        WHERE excluded.updated_slot >= solana_optimistic_states.updated_slot`,
      )
      .run(
        cluster,
        programId,
        address,
        state.marketKind,
        state.status,
        state.proposedOutcome,
        state.finalOutcome,
        state.refundBothBonds ? 1 : 0,
        state.proposerClaimed ? 1 : 0,
        state.challengerClaimed ? 1 : 0,
        state.market,
        state.proposer,
        state.challenger,
        state.bondAmount.toString(),
        state.proposedAt.toString(),
        state.challengeDeadline.toString(),
        lamports,
        generation,
        nowMs,
        slot,
      );
    return result.changes > 0;
  }

  function upsertSolanaOptimisticTally(cluster, programId, address, tally, lamports, generation, nowMs, slot) {
    const result = db
      .prepare(
        `INSERT INTO solana_optimistic_tallies (
          cluster, program_id, address, market_kind, ruling_outcome, refund_both_bonds,
          payer, market, seen_mask, lamports, sync_generation, updated_at, updated_slot
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cluster, program_id, address) DO UPDATE SET
          market_kind=excluded.market_kind, ruling_outcome=excluded.ruling_outcome,
          refund_both_bonds=excluded.refund_both_bonds, payer=excluded.payer,
          market=excluded.market, seen_mask=excluded.seen_mask, lamports=excluded.lamports,
          sync_generation=excluded.sync_generation, updated_at=excluded.updated_at,
          updated_slot=excluded.updated_slot
        WHERE excluded.updated_slot >= solana_optimistic_tallies.updated_slot`,
      )
      .run(
        cluster,
        programId,
        address,
        tally.marketKind,
        tally.rulingOutcome,
        tally.refundBothBonds ? 1 : 0,
        tally.payer,
        tally.market,
        tally.seenMask,
        lamports,
        generation,
        nowMs,
        slot,
      );
    return result.changes > 0;
  }

  function applyTombstone(cluster, programId, address, marketKind, lamports, slot, nowMs, generation = null) {
    const table =
      marketKind === 1
        ? "solana_bets"
        : marketKind === 2
          ? "solana_pools"
          : marketKind === 3
            ? "solana_orders"
            : null;
    if (!table) return false;
    const existing = db
      .prepare(
        `SELECT updated_slot, is_tombstoned FROM ${table}
         WHERE cluster = ? AND program_id = ? AND address = ?`,
      )
      .get(cluster, programId, address);
    if (existing) {
      if (Number(existing.is_tombstoned) === 0) {
        db.prepare(
          `UPDATE ${table}
           SET is_tombstoned = 1, rent_reclaimed = 1, tombstone_kind = ?, status = 'Resolved',
               sync_generation = COALESCE(?, sync_generation),
               lamports = COALESCE(?, lamports),
               updated_at = ?, updated_slot = MAX(updated_slot, ?)
           WHERE cluster = ? AND program_id = ? AND address = ?`,
        ).run(marketKind, generation, lamports, nowMs, slot, cluster, programId, address);
        return true;
      }
      db.prepare(
        `UPDATE ${table}
         SET sync_generation = COALESCE(?, sync_generation),
             lamports = COALESCE(?, lamports),
             updated_at = ?, updated_slot = MAX(updated_slot, ?)
         WHERE cluster = ? AND program_id = ? AND address = ?`,
      ).run(generation, lamports, nowMs, slot, cluster, programId, address);
      return false;
    }
    // A tombstone can arrive before the live account was ever observed (for
    // example on a cold-start snapshot). Keep a tombstoned placeholder row so
    // closed children still discover their parent through LEFT JOIN semantics.
    if (marketKind === 1) {
      db.prepare(
        `INSERT INTO solana_bets (
          cluster, program_id, address, status, final_outcome, maker, taker,
          created_slot, resolver_json, lamports, sync_generation, updated_at,
          updated_slot, is_tombstoned, rent_reclaimed, tombstone_kind
        ) VALUES (?, ?, ?, 'Resolved', 'Void', '', '11111111111111111111111111111111',
          '0', 'null', ?, ?, ?, ?, 1, 1, ?)`,
      ).run(
        cluster,
        programId,
        address,
        lamports ?? "0",
        generation ?? 0,
        nowMs,
        slot,
        marketKind,
      );
      return true;
    }
    if (marketKind === 2) {
      db.prepare(
        `INSERT INTO solana_pools (
          cluster, program_id, address, status, final_outcome, num_outcomes,
          active_outcomes_count, creator, created_slot, resolver_json, lamports,
          sync_generation, updated_at, updated_slot, is_tombstoned, rent_reclaimed,
          tombstone_kind
        ) VALUES (?, ?, ?, 'Resolved', 0, 2, 0, '', '0', 'null', ?, ?, ?, ?, 1, 1, ?)`,
      ).run(
        cluster,
        programId,
        address,
        lamports ?? "0",
        generation ?? 0,
        nowMs,
        slot,
        marketKind,
      );
      return true;
    }
    db.prepare(
      `INSERT INTO solana_orders (
        cluster, program_id, address, status, final_outcome, maker, created_slot,
        resolver_json, lamports, sync_generation, updated_at, updated_slot,
        is_tombstoned, rent_reclaimed, tombstone_kind
      ) VALUES (?, ?, ?, 'Resolved', 'Void', '', '0', 'null', ?, ?, ?, ?, 1, 1, ?)`,
    ).run(
      cluster,
      programId,
      address,
      lamports ?? "0",
      generation ?? 0,
      nowMs,
      slot,
      marketKind,
    );
    return true;
  }

  async function reconcileClosedChildAccounts(cluster, programId) {
    const client = getClient(cluster);
    if (!client) return { checked: 0, pruned: 0 };
    const childTables = [
      "solana_positions",
      "solana_order_fills",
      "solana_vote_tallies",
      "solana_optimistic_states",
      "solana_optimistic_tallies",
    ];
    let checked = 0;
    let pruned = 0;
    for (const table of childTables) {
      const rows = db
        .prepare(
          `SELECT address, lamports FROM ${table} WHERE cluster = ? AND program_id = ?`,
        )
        .all(cluster, programId);
      for (const row of rows) {
        checked += 1;
        let closed = false;
        try {
          if (BigInt(row.lamports ?? "0") === 0n) {
            closed = true;
          } else {
            const info = await client.getAccountInfo(row.address);
            if (!info || BigInt(info.lamports ?? 0n) === 0n) closed = true;
          }
        } catch {
          closed = false;
        }
        if (!closed) continue;
        try {
          const result = db
            .prepare(
              `DELETE FROM ${table} WHERE cluster = ? AND program_id = ? AND address = ?`,
            )
            .run(cluster, programId, row.address);
          pruned += result.changes;
        } catch {
          // Ignore prune races.
        }
      }
    }
    return { checked, pruned };
  }

  async function syncSolanaOnce(clusterInput, programIdInput) {
    const cluster = String(clusterInput ?? "");
    if (!cluster) throw new Error("solana cluster is required");
    const programRaw = programIdInput ?? programs[cluster];
    const programId = parseSolanaPubkey(programRaw);
    if (!programId) throw new Error(`Invalid Solana programId for cluster ${cluster}: ${String(programRaw)}`);
    const client = getClient(cluster);
    if (!client) throw new Error(`No Solana RPC configured for cluster ${cluster}`);

    const syncContext = {
      cluster,
      programId,
      concurrentWsUpdates: new Map(),
    };
    activeSyncs.add(syncContext);
    try {
      return await runSolanaSnapshot({ cluster, programId, client, syncContext });
    } finally {
      activeSyncs.delete(syncContext);
    }
  }

  async function runSolanaSnapshot({ cluster, programId, client, syncContext }) {
    let snapshotSlot = 0;
    try {
      if (typeof client.getSlot === "function") {
        snapshotSlot = toSqlSlot(await client.getSlot(options.solanaCommitment ?? "confirmed"));
      }
    } catch {
      snapshotSlot = 0;
    }
    const entries = await client.getProgramAccounts(programId);

    const snapshot = {
      bets: [],
      pools: [],
      orders: [],
      positions: [],
      orderFills: [],
      witnessSets: [],
      voteTallies: [],
      optimisticStates: [],
      optimisticTallies: [],
      tombstones: [],
    };
    const witnessSetMap = new Map();

    for (const entry of entries) {
      if (entry.owner !== programId) continue;
      if (!(entry.data instanceof Uint8Array) || entry.data.length < 8) continue;
      const tombstone = decodeMarketTombstone(entry.data);
      if (tombstone) {
        snapshot.tombstones.push({
          address: entry.pubkey,
          marketKind: tombstone.marketKind,
          lamports: entry.lamports,
        });
        continue;
      }
      const header = bytesToHex(entry.data.subarray(0, 8));
      try {
        if (header === bytesToHex(BET_DISCRIMINATOR)) {
          snapshot.bets.push({ address: entry.pubkey, lamports: entry.lamports, data: decodeBetAccount(entry.data) });
        } else if (header === bytesToHex(POOL_DISCRIMINATOR)) {
          snapshot.pools.push({ address: entry.pubkey, lamports: entry.lamports, data: decodePoolAccount(entry.data) });
        } else if (header === bytesToHex(ORDER_DISCRIMINATOR)) {
          snapshot.orders.push({ address: entry.pubkey, lamports: entry.lamports, data: decodeOrderAccount(entry.data) });
        } else if (header === bytesToHex(ORDER_FILL_DISCRIMINATOR)) {
          snapshot.orderFills.push({
            address: entry.pubkey,
            lamports: entry.lamports,
            data: decodeOrderFillAccount(entry.data),
          });
        } else if (header === bytesToHex(POOL_POSITION_DISCRIMINATOR)) {
          snapshot.positions.push({
            address: entry.pubkey,
            lamports: entry.lamports,
            data: decodePoolPositionAccount(entry.data),
          });
        } else if (header === bytesToHex(WITNESS_SET_DISCRIMINATOR)) {
          const decoded = decodeWitnessSetAccount(entry.data);
          witnessSetMap.set(entry.pubkey, decoded);
          snapshot.witnessSets.push({ address: entry.pubkey, lamports: entry.lamports, data: decoded });
        } else if (header === bytesToHex(VOTE_TALLY_DISCRIMINATOR)) {
          snapshot.voteTallies.push({
            address: entry.pubkey,
            lamports: entry.lamports,
            data: decodeVoteTallyAccount(entry.data),
          });
        } else if (header === bytesToHex(OPTIMISTIC_STATE_DISCRIMINATOR)) {
          snapshot.optimisticStates.push({
            address: entry.pubkey,
            lamports: entry.lamports,
            data: decodeOptimisticStateAccount(entry.data),
          });
        } else if (header === bytesToHex(OPTIMISTIC_TALLY_DISCRIMINATOR)) {
          snapshot.optimisticTallies.push({
            address: entry.pubkey,
            lamports: entry.lamports,
            data: decodeOptimisticTallyAccount(entry.data),
          });
        }
      } catch (error) {
        throw new Error(`Failed to decode Solana account ${entry.pubkey}: ${error.message}`);
      }
    }

    const nowMs = resolveNowMs();
    const concurrentWsUpdates = syncContext.concurrentWsUpdates;
    const wsSupersedesSnapshot = (address) => {
      const ws = concurrentWsUpdates.get(address);
      return Boolean(ws && (ws.tombstoned || ws.slot >= snapshotSlot));
    };
    withTransaction(db, () => {
      const stateRow = db
        .prepare("SELECT generation FROM solana_sync_state WHERE cluster = ? AND program_id = ?")
        .get(cluster, programId);
      const nextGeneration = Number(stateRow?.generation ?? 0) + 1;

      for (const item of snapshot.witnessSets) {
        if (wsSupersedesSnapshot(item.address)) continue;
        upsertSolanaWitnessSet(
          cluster,
          programId,
          item.address,
          item.data,
          item.lamports === undefined ? "0" : String(item.lamports),
          nextGeneration,
          nowMs,
          snapshotSlot,
        );
      }
      for (const item of snapshot.bets) {
        if (wsSupersedesSnapshot(item.address)) continue;
        upsertSolanaBet(
          cluster,
          programId,
          item.address,
          item.data,
          item.lamports === undefined ? "0" : String(item.lamports),
          nextGeneration,
          nowMs,
          snapshotSlot,
        );
      }
      for (const item of snapshot.pools) {
        if (wsSupersedesSnapshot(item.address)) continue;
        upsertSolanaPool(
          cluster,
          programId,
          item.address,
          item.data,
          item.lamports === undefined ? "0" : String(item.lamports),
          nextGeneration,
          nowMs,
          snapshotSlot,
        );
      }
      for (const item of snapshot.orders) {
        if (wsSupersedesSnapshot(item.address)) continue;
        upsertSolanaOrder(
          cluster,
          programId,
          item.address,
          item.data,
          item.lamports === undefined ? "0" : String(item.lamports),
          nextGeneration,
          nowMs,
          snapshotSlot,
        );
      }
      for (const item of snapshot.orderFills) {
        if (wsSupersedesSnapshot(item.address)) continue;
        upsertSolanaOrderFill(
          cluster,
          programId,
          item.address,
          item.data,
          item.lamports === undefined ? "0" : String(item.lamports),
          nextGeneration,
          nowMs,
          snapshotSlot,
        );
      }
      for (const item of snapshot.positions) {
        if (wsSupersedesSnapshot(item.address)) continue;
        upsertSolanaPosition(
          cluster,
          programId,
          item.address,
          item.data,
          item.lamports === undefined ? "0" : String(item.lamports),
          nextGeneration,
          nowMs,
          snapshotSlot,
        );
      }
      for (const item of snapshot.voteTallies) {
        if (wsSupersedesSnapshot(item.address)) continue;
        upsertSolanaVoteTally(
          cluster,
          programId,
          item.address,
          item.data,
          item.lamports === undefined ? "0" : String(item.lamports),
          nextGeneration,
          nowMs,
          snapshotSlot,
        );
      }
      for (const item of snapshot.optimisticStates) {
        if (wsSupersedesSnapshot(item.address)) continue;
        upsertSolanaOptimisticState(
          cluster,
          programId,
          item.address,
          item.data,
          item.lamports === undefined ? "0" : String(item.lamports),
          nextGeneration,
          nowMs,
          snapshotSlot,
        );
      }
      for (const item of snapshot.optimisticTallies) {
        if (wsSupersedesSnapshot(item.address)) continue;
        upsertSolanaOptimisticTally(
          cluster,
          programId,
          item.address,
          item.data,
          item.lamports === undefined ? "0" : String(item.lamports),
          nextGeneration,
          nowMs,
          snapshotSlot,
        );
      }
      for (const item of snapshot.tombstones) {
        applyTombstone(
          cluster,
          programId,
          item.address,
          item.marketKind,
          item.lamports === undefined ? null : String(item.lamports),
          snapshotSlot,
          nowMs,
          nextGeneration,
        );
      }

      const tables = [
        "solana_bets",
        "solana_pools",
        "solana_orders",
        "solana_positions",
        "solana_order_fills",
        "solana_witness_sets",
        "solana_vote_tallies",
        "solana_optimistic_states",
        "solana_optimistic_tallies",
      ];
      const concurrentAddresses = [];
      for (const [address, ws] of concurrentWsUpdates.entries()) {
        if (ws.tombstoned || ws.slot >= snapshotSlot) concurrentAddresses.push(address);
      }
      const concurrentGuard =
        concurrentAddresses.length > 0
          ? ` AND address NOT IN (${concurrentAddresses.map(() => "?").join(", ")})`
          : "";
      for (const table of tables) {
        db.prepare(
          `DELETE FROM ${table} WHERE cluster = ? AND program_id = ? AND sync_generation <> ? AND updated_slot <= ?${concurrentGuard}`,
        ).run(cluster, programId, nextGeneration, snapshotSlot, ...concurrentAddresses);
      }
      db.prepare(
        `INSERT INTO solana_sync_state (cluster, program_id, generation, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(cluster, program_id) DO UPDATE SET generation=excluded.generation, updated_at=excluded.updated_at`,
      ).run(cluster, programId, nextGeneration, nowMs);
      db.prepare(
        `INSERT INTO sync_cursors (cursor_key, chain_or_cluster, cursor_value, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(cursor_key) DO UPDATE SET cursor_value=excluded.cursor_value, updated_at=excluded.updated_at`,
      ).run(`solana:${cluster}:${programId}`, cluster, String(nextGeneration), nowMs);
    });

    if (typeof onMarketUpdate === "function") {
      try {
        const marketKeys = buildSolanaMarketKeyList(cluster, programId, [
          ...snapshot.bets.map((item) => item.address),
          ...snapshot.pools.map((item) => item.address),
          ...snapshot.orders.map((item) => item.address),
          ...snapshot.tombstones.map((item) => item.address),
        ]);
        const wallets = [];
        for (const group of [
          snapshot.bets,
          snapshot.pools,
          snapshot.orders,
          snapshot.positions,
          snapshot.orderFills,
          snapshot.witnessSets,
          snapshot.optimisticStates,
        ]) {
          for (const item of group) addSolanaParticipantWallets(wallets, item.data);
        }
        onMarketUpdate({
          family: "solana",
          cluster,
          programId,
          marketKeys,
          wallets,
          markets:
            snapshot.bets.length + snapshot.pools.length + snapshot.orders.length,
          orders: snapshot.orders.length,
          orderFills: snapshot.orderFills.length,
          tombstones: snapshot.tombstones.length,
        });
      } catch {
        // Best-effort notification.
      }
    }

    return {
      cluster,
      programId,
      accounts: entries.length,
      bets: snapshot.bets.length,
      pools: snapshot.pools.length,
      orders: snapshot.orders.length,
      orderFills: snapshot.orderFills.length,
      positions: snapshot.positions.length,
      optimisticStates: snapshot.optimisticStates.length,
      tombstones: snapshot.tombstones.length,
    };
  }

  function applyProgramNotification({ cluster, programId, pubkey, account, slot }) {
    if (!pubkey || !account) return { changed: false, type: null };
    if (typeof account.owner === "string" && account.owner && account.owner !== programId) {
      return { changed: false, type: null };
    }
    const data = extractAccountData(account);
    if (!(data instanceof Uint8Array) || data.length < 8) {
      return { changed: false, type: null };
    }
    const nowMs = resolveNowMs();
    const sqlSlot = toSqlSlot(slot);
    const lamports = toSqlLamports(account.lamports);
    const generation = currentGeneration(cluster, programId);

    const tombstone = decodeMarketTombstone(data);
    if (tombstone) {
      const changed = applyTombstone(
        cluster,
        programId,
        pubkey,
        tombstone.marketKind,
        lamports,
        sqlSlot,
        nowMs,
      );
      recordConcurrentWsMutation(cluster, programId, pubkey, sqlSlot, true);
      if (changed && typeof onMarketUpdate === "function") {
        try {
          onMarketUpdate({
            family: "solana",
            cluster,
            programId,
            address: pubkey,
            marketKey: `solana:${programId}:${pubkey}`,
            marketKeys: [
              `solana:${cluster}:${programId}:${pubkey}`,
              `solana:${programId}:${pubkey}`,
            ],
            wallets: [],
            tombstoned: true,
            marketKind: tombstone.marketKind,
          });
        } catch {
          // Ignore.
        }
      }
      return { changed, type: "tombstone", marketKind: tombstone.marketKind };
    }

    const header = bytesToHex(data.subarray(0, 8));
    let changed = false;
    let type = null;
    let parentMarket = null;
    let participantSource = null;
    try {
      if (header === bytesToHex(BET_DISCRIMINATOR)) {
        const decoded = decodeBetAccount(data);
        participantSource = decoded;
        changed = upsertSolanaBet(
          cluster,
          programId,
          pubkey,
          decoded,
          lamports,
          generation,
          nowMs,
          sqlSlot,
        );
        type = "bet";
      } else if (header === bytesToHex(POOL_DISCRIMINATOR)) {
        const decoded = decodePoolAccount(data);
        participantSource = decoded;
        changed = upsertSolanaPool(
          cluster,
          programId,
          pubkey,
          decoded,
          lamports,
          generation,
          nowMs,
          sqlSlot,
        );
        type = "pool";
      } else if (header === bytesToHex(ORDER_DISCRIMINATOR)) {
        const decoded = decodeOrderAccount(data);
        participantSource = decoded;
        changed = upsertSolanaOrder(
          cluster,
          programId,
          pubkey,
          decoded,
          lamports,
          generation,
          nowMs,
          sqlSlot,
        );
        type = "order";
      } else if (header === bytesToHex(ORDER_FILL_DISCRIMINATOR)) {
        const decoded = decodeOrderFillAccount(data);
        participantSource = decoded;
        parentMarket = decoded.order ?? null;
        changed = upsertSolanaOrderFill(
          cluster,
          programId,
          pubkey,
          decoded,
          lamports,
          generation,
          nowMs,
          sqlSlot,
        );
        type = "order_fill";
      } else if (header === bytesToHex(POOL_POSITION_DISCRIMINATOR)) {
        const decoded = decodePoolPositionAccount(data);
        participantSource = decoded;
        parentMarket = decoded.pool ?? null;
        changed = upsertSolanaPosition(
          cluster,
          programId,
          pubkey,
          decoded,
          lamports,
          generation,
          nowMs,
          sqlSlot,
        );
        type = "pool_position";
      } else if (header === bytesToHex(WITNESS_SET_DISCRIMINATOR)) {
        const decoded = decodeWitnessSetAccount(data);
        participantSource = decoded;
        changed = upsertSolanaWitnessSet(
          cluster,
          programId,
          pubkey,
          decoded,
          lamports,
          generation,
          nowMs,
          sqlSlot,
        );
        type = "witness_set";
      } else if (header === bytesToHex(VOTE_TALLY_DISCRIMINATOR)) {
        const decoded = decodeVoteTallyAccount(data);
        parentMarket = decoded.market ?? null;
        changed = upsertSolanaVoteTally(
          cluster,
          programId,
          pubkey,
          decoded,
          lamports,
          generation,
          nowMs,
          sqlSlot,
        );
        type = "vote_tally";
      } else if (header === bytesToHex(OPTIMISTIC_STATE_DISCRIMINATOR)) {
        const decoded = decodeOptimisticStateAccount(data);
        participantSource = decoded;
        parentMarket = decoded.market ?? null;
        changed = upsertSolanaOptimisticState(
          cluster,
          programId,
          pubkey,
          decoded,
          lamports,
          generation,
          nowMs,
          sqlSlot,
        );
        type = "optimistic_state";
      } else if (header === bytesToHex(OPTIMISTIC_TALLY_DISCRIMINATOR)) {
        const decoded = decodeOptimisticTallyAccount(data);
        parentMarket = decoded.market ?? null;
        changed = upsertSolanaOptimisticTally(
          cluster,
          programId,
          pubkey,
          decoded,
          lamports,
          generation,
          nowMs,
          sqlSlot,
        );
        type = "optimistic_tally";
      }
    } catch (error) {
      if (typeof options.onDecodeError === "function") options.onDecodeError(error);
      return { changed: false, type: null, error };
    }

    let eventMarketKey = null;
    let eventMarketKeys = [];
    const wallets = [];
    addSolanaParticipantWallets(wallets, participantSource);
    recordConcurrentWsMutation(cluster, programId, pubkey, sqlSlot, false);
    if (changed) {
      const targetMarket = parentMarket ?? pubkey;
      eventMarketKey = `solana:${cluster}:${programId}:${targetMarket}`;
      eventMarketKeys = buildSolanaMarketKeyList(
        cluster,
        programId,
        parentMarket ? [parentMarket, pubkey] : [pubkey],
      );
    }

    if (changed && typeof onMarketUpdate === "function") {
      try {
        onMarketUpdate({
          family: "solana",
          cluster,
          programId,
          address: pubkey,
          marketKey: eventMarketKey,
          marketKeys: eventMarketKeys,
          wallets,
          type,
          slot: sqlSlot,
        });
      } catch {
        // Ignore.
      }
    }
    if (changed && type === "optimistic_state" && typeof onProposalUpdate === "function") {
      try {
        onProposalUpdate({
          family: "solana",
          cluster,
          programId,
          address: pubkey,
          marketKey: eventMarketKey,
          marketKeys: eventMarketKeys,
          slot: sqlSlot,
        });
      } catch {
        // Ignore.
      }
    }
    return { changed, type };
  }

  async function catchUpReconnect(clusterInput, programIdInput, lastSignature = null) {
    const cluster = String(clusterInput ?? "");
    if (!cluster) throw new Error("solana cluster is required");
    const programRaw = programIdInput ?? programs[cluster];
    const programId = parseSolanaPubkey(programRaw);
    if (!programId) throw new Error(`Invalid Solana programId for cluster ${cluster}: ${String(programRaw)}`);
    const client = getClient(cluster);
    const requestOptions = lastSignature
      ? { until: lastSignature, limit: 100 }
      : { limit: 100 };
    try {
      if (typeof client?.getSignaturesForAddress === "function") {
        await client.getSignaturesForAddress(programId, requestOptions);
      } else if (typeof client?.request === "function") {
        await client.request("getSignaturesForAddress", [programId, requestOptions]);
      }
    } catch {
      // Best-effort gap scan; the snapshot below still reconciles state.
    }
    return syncSolanaOnce(cluster, programId);
  }

  const reconcileByKey = new Map();
  async function handleLogsNotification({ cluster, programId, slot, logs, signature }) {
    // Close instructions (CloseBet/ClosePool/CloseOrder/CloseOrderFill/
    // CloseClaimedPosition/CloseVoteTally/CloseOptimisticTally/CloseOptimisticState)
    // shrink or delete child accounts; re-fetch and prune closed children per
    // (cluster, programId) and rerun once if an overlapping log arrives mid-scan.
    const key = `${String(cluster ?? "")}:${String(programId ?? "")}`;
    const existing = reconcileByKey.get(key);
    if (existing) {
      existing.rerun = true;
      existing.nextArgs = { cluster, programId, slot, logs, signature };
      return existing.promise;
    }
    const state = {
      rerun: false,
      nextArgs: { cluster, programId, slot, logs, signature },
      promise: null,
    };
    state.promise = (async () => {
      let lastResult;
      try {
        do {
          state.rerun = false;
          const args = state.nextArgs;
          lastResult = await reconcileClosedChildAccounts(
            args.cluster,
            args.programId,
            args.slot,
            args.logs,
            args.signature,
          );
        } while (state.rerun);
        return lastResult;
      } finally {
        reconcileByKey.delete(key);
      }
    })();
    reconcileByKey.set(key, state);
    return state.promise;
  }

  return {
    syncSolanaOnce,
    applyProgramNotification,
    catchUpReconnect,
    handleLogsNotification,
    reconcileClosedChildAccounts,
    ensureSchema: () => ensureSolanaIndexerSchema(db),
  };
}
