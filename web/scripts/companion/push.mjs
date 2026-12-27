/**
 * Optional Web Push notifications for watched OpenBet markets.
 *
 * Disabled (all routes answer `enabled: false` / 503) unless a complete VAPID
 * key pair and subject are configured. Subscriptions live in the companion's
 * SQLite database (the same file as the indexer, or memory for `:memory:`)
 * and store only the push endpoint, its encryption keys, a locale, and the
 * watched market references.
 *
 * Dispatch model: the EVM and Solana indexers report which markets changed
 * (`market.updated`). For every watched market the service diffs the indexed
 * row against its last snapshot and derives lifecycle events (accepted,
 * filled, new pool stakes, resolved, voided, cancelled). A periodic scan adds
 * time-based events (expiry reached, resolve deadline within one hour) and
 * flushes throttled activity. Each (subscription, market, event) pair is sent
 * at most once.
 */

import crypto from "node:crypto";

import { CompanionHttpError, isPlainObject } from "./errors.mjs";
import { parseSolanaPubkey } from "../lib/solana-wire.mjs";

export const PUSH_LOCALES = ["en", "zh-CN", "zh-TW", "ja", "ko"];
export const MAX_PUSH_BODY_BYTES = 4096;
export const DEFAULT_MAX_WATCHES_PER_SUBSCRIPTION = 100;
export const DEFAULT_MAX_PUSH_SUBSCRIPTIONS = 10_000;
export const ACTIVITY_THROTTLE_SECONDS = 600;
export const RESOLVE_DEADLINE_WARNING_SECONDS = 3600;
export const DEFAULT_PUSH_SCAN_MS = 60_000;
export const PUSH_TTL_SECONDS = 24 * 60 * 60;
const MAX_ENDPOINT_LENGTH = 2048;
const SEND_CONCURRENCY = 8;
const SOLANA_CLUSTERS = new Set(["mainnet-beta", "devnet", "localnet"]);
const MARKET_KINDS = new Set(["core", "pool", "order"]);
const MAX_UINT256 = (1n << 256n) - 1n;

/**
 * Push services that browsers actually hand out endpoints for. Anything else
 * is rejected so a subscription cannot turn the companion into an SSRF proxy.
 */
export const PUSH_SERVICE_HOST_RULES = Object.freeze([
  { exact: "fcm.googleapis.com" },
  { exact: "updates.push.services.mozilla.com" },
  { suffix: ".push.services.mozilla.com" },
  { exact: "web.push.apple.com" },
  { suffix: ".push.apple.com" },
  { suffix: ".notify.windows.com" },
]);

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isAllowedPushEndpoint(endpoint) {
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > MAX_ENDPOINT_LENGTH) {
    return false;
  }
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port !== "" && url.port !== "443") return false;
  if (url.hash) return false;
  const host = url.hostname.toLowerCase();
  if (!host.split(".").every((label) => HOST_LABEL.test(label))) return false;
  return PUSH_SERVICE_HOST_RULES.some((rule) =>
    rule.exact ? host === rule.exact : host.endsWith(rule.suffix) && host.length > rule.suffix.length,
  );
}

function decodeBase64Url(value, expectedLength) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(value) || value.length > 256) return null;
  const bytes = Buffer.from(value.replace(/=+$/, ""), "base64url");
  if (bytes.length !== expectedLength) return null;
  return bytes;
}

function invalid(message) {
  return new CompanionHttpError(400, "invalid_push_request", message);
}

function assertExactKeys(value, allowed, label) {
  if (!isPlainObject(value)) throw invalid(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid(`${label} has unsupported field "${key}"`);
  }
}

export function normalizePushSubscription(raw) {
  assertExactKeys(raw, ["endpoint", "keys", "expirationTime"], "subscription");
  if (!isAllowedPushEndpoint(raw.endpoint)) {
    throw invalid("subscription.endpoint must be an https URL of a supported browser push service");
  }
  if (raw.expirationTime !== undefined && raw.expirationTime !== null && !Number.isFinite(raw.expirationTime)) {
    throw invalid("subscription.expirationTime must be null or a number");
  }
  assertExactKeys(raw.keys, ["p256dh", "auth"], "subscription.keys");
  const p256dh = decodeBase64Url(raw.keys.p256dh, 65);
  if (!p256dh || p256dh[0] !== 0x04) {
    throw invalid("subscription.keys.p256dh must be an uncompressed P-256 public key");
  }
  if (!decodeBase64Url(raw.keys.auth, 16)) {
    throw invalid("subscription.keys.auth must be a 16-byte base64url secret");
  }
  return {
    endpoint: raw.endpoint,
    p256dh: raw.keys.p256dh.replace(/=+$/, ""),
    auth: raw.keys.auth.replace(/=+$/, ""),
  };
}

function parseChainId(value) {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^[1-9]\d{0,15}$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseUint256(value) {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== "string" || !/^\d{1,78}$/.test(text)) return null;
  const parsed = BigInt(text);
  return parsed <= MAX_UINT256 ? parsed.toString() : null;
}

function parseExactPubkey(value) {
  if (typeof value !== "string") return null;
  const parsed = parseSolanaPubkey(value);
  return parsed !== null && parsed === value ? value : null;
}

/**
 * Validates a market reference expressed with the web app's canonical deep
 * link fields and returns its storage key, indexer match key, and query.
 */
export function normalizePushWatch(raw) {
  if (!isPlainObject(raw)) throw invalid("watch must be an object");
  if (raw.family === "evm") {
    assertExactKeys(raw, ["family", "chain", "kind", "contract", "id"], "watch");
    const chain = parseChainId(raw.chain);
    if (chain === null) throw invalid("watch.chain must be a positive chain id");
    if (!MARKET_KINDS.has(raw.kind)) throw invalid("watch.kind must be core, pool, or order");
    if (typeof raw.contract !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(raw.contract)) {
      throw invalid("watch.contract must be a 20-byte hex address");
    }
    const contract = raw.contract.toLowerCase();
    if (/^0x0{40}$/.test(contract)) throw invalid("watch.contract must not be the zero address");
    const id = parseUint256(raw.id);
    if (id === null) throw invalid("watch.id must be a uint256 decimal string");
    const key = `evm:${chain}:${raw.kind}:${contract}:${id}`;
    return {
      key,
      matchKey: key,
      watch: { family: "evm", chain, kind: raw.kind, contract, id },
      query: new URLSearchParams({ chain: String(chain), kind: raw.kind, contract, id }).toString(),
    };
  }
  if (raw.family === "solana") {
    assertExactKeys(raw, ["family", "cluster", "program", "kind", "market"], "watch");
    if (!SOLANA_CLUSTERS.has(raw.cluster)) {
      throw invalid("watch.cluster must be mainnet-beta, devnet, or localnet");
    }
    if (!MARKET_KINDS.has(raw.kind)) throw invalid("watch.kind must be core, pool, or order");
    const program = parseExactPubkey(raw.program);
    const market = parseExactPubkey(raw.market);
    if (!program || !market) throw invalid("watch.program and watch.market must be Base58 public keys");
    return {
      key: `solana:${raw.cluster}:${program}:${market}`,
      // Solana indexer events always carry the cluster-less alias.
      matchKey: `solana:${program}:${market}`,
      watch: { family: "solana", cluster: raw.cluster, program, kind: raw.kind, market },
      query: new URLSearchParams({
        family: "solana",
        cluster: raw.cluster,
        kind: raw.kind,
        program,
        market,
      }).toString(),
    };
  }
  throw invalid('watch.family must be "evm" or "solana"');
}

function validateAccount(value) {
  if (value === undefined || value === null) return;
  if (
    typeof value !== "string" ||
    !(/^0x[0-9a-fA-F]{40}$/.test(value) || parseExactPubkey(value) !== null)
  ) {
    throw invalid("account must be an EVM address or Solana public key");
  }
}

function normalizeLocale(value) {
  if (value === undefined || value === null) return "en";
  if (typeof value !== "string" || !PUSH_LOCALES.includes(value)) {
    throw invalid(`locale must be one of ${PUSH_LOCALES.join(", ")}`);
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Localized notification copy                                                */
/* -------------------------------------------------------------------------- */

export const PUSH_MESSAGES = {
  en: {
    kinds: { core: "1v1 bet", pool: "Pool", order: "Order" },
    accepted: { title: "Bet accepted", body: "{market} was accepted and is now locked." },
    orderFilledPartial: { title: "Order partially filled", body: "{market} is {percent}% filled." },
    orderFilled: { title: "Order fully filled", body: "{market} is completely filled." },
    poolBet: { title: "New stakes in your pool", body: "{market} received new bets." },
    resolved: { title: "Market resolved", body: "{market} has been resolved. If you won, you can claim now." },
    voided: { title: "Market voided", body: "{market} was voided. Stakes can be claimed back as refunds." },
    timeoutVoid: {
      title: "Market voided after timeout",
      body: "{market} was not resolved before its deadline and was voided. Claim your refund.",
    },
    cancelled: { title: "Market cancelled", body: "{market} was cancelled." },
    expiryReached: { title: "Ready to resolve", body: "{market} reached its expiry and can now be resolved." },
    resolveDeadlineSoon: {
      title: "Resolve deadline in under 1 hour",
      body: "{market} must be resolved within the hour or it can be voided.",
    },
  },
  "zh-CN": {
    kinds: { core: "1v1 对赌", pool: "奖池", order: "订单" },
    accepted: { title: "对赌已被接受", body: "{market} 已被接受，现已锁定。" },
    orderFilledPartial: { title: "订单部分成交", body: "{market} 已成交 {percent}%。" },
    orderFilled: { title: "订单已全部成交", body: "{market} 已全部成交。" },
    poolBet: { title: "奖池有新下注", body: "{market} 收到了新的下注。" },
    resolved: { title: "市场已结算", body: "{market} 已结算。如果你赢了，现在即可领取。" },
    voided: { title: "市场已作废", body: "{market} 已作废，可领回本金退款。" },
    timeoutVoid: { title: "市场超时作废", body: "{market} 未在截止时间前结算，已作废。请领回退款。" },
    cancelled: { title: "市场已取消", body: "{market} 已取消。" },
    expiryReached: { title: "可以结算了", body: "{market} 已到期，现在可以结算。" },
    resolveDeadlineSoon: { title: "结算截止不足 1 小时", body: "{market} 须在一小时内结算，否则可被作废。" },
  },
  "zh-TW": {
    kinds: { core: "1v1 對賭", pool: "獎池", order: "訂單" },
    accepted: { title: "對賭已被接受", body: "{market} 已被接受，現已鎖定。" },
    orderFilledPartial: { title: "訂單部分成交", body: "{market} 已成交 {percent}%。" },
    orderFilled: { title: "訂單已全部成交", body: "{market} 已全部成交。" },
    poolBet: { title: "獎池有新下注", body: "{market} 收到了新的下注。" },
    resolved: { title: "市場已結算", body: "{market} 已結算。如果你贏了，現在即可領取。" },
    voided: { title: "市場已作廢", body: "{market} 已作廢，可領回本金退款。" },
    timeoutVoid: { title: "市場逾時作廢", body: "{market} 未在截止時間前結算，已作廢。請領回退款。" },
    cancelled: { title: "市場已取消", body: "{market} 已取消。" },
    expiryReached: { title: "可以結算了", body: "{market} 已到期，現在可以結算。" },
    resolveDeadlineSoon: { title: "結算截止不足 1 小時", body: "{market} 須在一小時內結算，否則可被作廢。" },
  },
  ja: {
    kinds: { core: "1対1ベット", pool: "プール", order: "オーダー" },
    accepted: { title: "ベットが受諾されました", body: "{market} が受諾され、ロックされました。" },
    orderFilledPartial: { title: "オーダーが一部約定", body: "{market} は {percent}% 約定しました。" },
    orderFilled: { title: "オーダーが全量約定", body: "{market} はすべて約定しました。" },
    poolBet: { title: "プールに新しいベット", body: "{market} に新しいベットが入りました。" },
    resolved: { title: "マーケットが確定しました", body: "{market} の結果が確定しました。勝った場合は今すぐ受け取れます。" },
    voided: { title: "マーケットが無効になりました", body: "{market} は無効になりました。ステークを返金として受け取れます。" },
    timeoutVoid: {
      title: "期限切れでマーケットが無効に",
      body: "{market} は期限までに確定せず無効になりました。返金を受け取ってください。",
    },
    cancelled: { title: "マーケットがキャンセルされました", body: "{market} はキャンセルされました。" },
    expiryReached: { title: "確定できます", body: "{market} が満期に達し、結果を確定できるようになりました。" },
    resolveDeadlineSoon: {
      title: "確定期限まで1時間未満",
      body: "{market} は1時間以内に確定しないと無効化される可能性があります。",
    },
  },
  ko: {
    kinds: { core: "1대1 베팅", pool: "풀", order: "주문" },
    accepted: { title: "베팅이 수락되었습니다", body: "{market}이(가) 수락되어 잠겼습니다." },
    orderFilledPartial: { title: "주문 일부 체결", body: "{market}이(가) {percent}% 체결되었습니다." },
    orderFilled: { title: "주문 전량 체결", body: "{market}이(가) 모두 체결되었습니다." },
    poolBet: { title: "풀에 새 베팅", body: "{market}에 새 베팅이 들어왔습니다." },
    resolved: { title: "마켓이 정산되었습니다", body: "{market}이(가) 정산되었습니다. 이겼다면 지금 수령할 수 있습니다." },
    voided: { title: "마켓이 무효 처리되었습니다", body: "{market}이(가) 무효 처리되었습니다. 스테이크를 환불받을 수 있습니다." },
    timeoutVoid: {
      title: "기한 초과로 마켓 무효",
      body: "{market}이(가) 기한 내에 정산되지 않아 무효 처리되었습니다. 환불을 받으세요.",
    },
    cancelled: { title: "마켓이 취소되었습니다", body: "{market}이(가) 취소되었습니다." },
    expiryReached: { title: "정산 가능", body: "{market}이(가) 만기에 도달해 이제 정산할 수 있습니다." },
    resolveDeadlineSoon: {
      title: "정산 기한 1시간 미만",
      body: "{market}은(는) 1시간 이내에 정산하지 않으면 무효 처리될 수 있습니다.",
    },
  },
};

function fillTemplate(template, vars) {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match,
  );
}

export function marketLabel(watch, locale) {
  const messages = PUSH_MESSAGES[locale] ?? PUSH_MESSAGES.en;
  const kind = messages.kinds[watch.kind] ?? watch.kind;
  if (watch.family === "evm") return `${kind} #${watch.id}`;
  return `${kind} ${watch.market.slice(0, 4)}…${watch.market.slice(-4)}`;
}

export function buildPushPayload({ watch, query, marketKey, event, locale, webUrl }) {
  const messages = PUSH_MESSAGES[locale] ?? PUSH_MESSAGES.en;
  const copy = messages[event.type] ?? PUSH_MESSAGES.en[event.type];
  const vars = { market: marketLabel(watch, locale), ...(event.vars ?? {}) };
  return {
    title: fillTemplate(copy.title, vars),
    body: fillTemplate(copy.body, vars),
    // Without a configured web URL the worker resolves this against its scope.
    url: webUrl ? `${webUrl}/?${query}` : `./?${query}`,
    tag: `openbet:${marketKey}`,
  };
}

/* -------------------------------------------------------------------------- */
/* Market state snapshots and event derivation                                */
/* -------------------------------------------------------------------------- */

function toBigInt(value) {
  if (value === null || value === undefined || value === "") return 0n;
  try {
    return BigInt(String(value));
  } catch {
    return 0n;
  }
}

function toSeconds(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

const SOLANA_OUTCOME_CODES = { Void: 0, MakerWins: 1, TakerWins: 2, TakersWin: 2 };

function solanaOutcome(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value in SOLANA_OUTCOME_CODES) return SOLANA_OUTCOME_CODES[value];
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

/** Reads the indexed row behind a watch into a family-agnostic state. */
export function loadIndexedMarketState(db, watch) {
  if (watch.family === "evm") {
    const row = db
      .prepare(
        `SELECT status_name, final_outcome, expiry, resolve_deadline, total_pool, taker_stake, filled_taker_stake
         FROM evm_markets WHERE chain_id = ? AND kind = ? AND lower(contract_address) = ? AND market_id = ?`,
      )
      .get(watch.chain, watch.kind, watch.contract, watch.id);
    if (!row) return null;
    const status = String(row.status_name ?? "").toLowerCase();
    if (!status || status === "none" || status === "unknown") return null;
    return {
      status,
      outcome: row.final_outcome === null || row.final_outcome === undefined ? null : Number(row.final_outcome),
      expiry: toSeconds(row.expiry),
      resolveDeadline: toSeconds(row.resolve_deadline),
      activity:
        watch.kind === "pool"
          ? toBigInt(row.total_pool).toString()
          : watch.kind === "order"
            ? toBigInt(row.filled_taker_stake).toString()
            : "0",
      capacity: watch.kind === "order" ? toBigInt(row.taker_stake).toString() : "0",
    };
  }
  const table =
    watch.kind === "core" ? "solana_bets" : watch.kind === "pool" ? "solana_pools" : "solana_orders";
  const columns =
    watch.kind === "core"
      ? "status, final_outcome, expiry, resolve_deadline, is_tombstoned, NULL AS activity, NULL AS capacity"
      : watch.kind === "pool"
        ? "status, final_outcome, expiry, resolve_deadline, is_tombstoned, total_pool AS activity, NULL AS capacity"
        : "status, final_outcome, expiry, resolve_deadline, is_tombstoned, filled_taker_stake AS activity, total_taker_stake AS capacity";
  const row = db
    .prepare(
      `SELECT ${columns} FROM ${table} WHERE program_id = ? AND address = ?
       ORDER BY CASE WHEN cluster = ? THEN 0 ELSE 1 END LIMIT 1`,
    )
    .get(watch.program, watch.market, watch.cluster);
  if (!row) return null;
  // Closed (rent-reclaimed) markets keep a placeholder row; never diff those.
  if (Number(row.is_tombstoned ?? 0) === 1) return null;
  return {
    status: String(row.status ?? "").toLowerCase(),
    outcome: solanaOutcome(row.final_outcome),
    expiry: toSeconds(row.expiry),
    resolveDeadline: toSeconds(row.resolve_deadline),
    activity: toBigInt(row.activity).toString(),
    capacity: toBigInt(row.capacity).toString(),
  };
}

function isActiveForDeadlines(kind, state) {
  if (kind === "core") return state.status === "locked";
  if (kind === "order") return state.status === "open" && toBigInt(state.activity) > 0n;
  return state.status === "open";
}

/** Snapshot stored for a market the first time it is observed: no events. */
export function baselineSnapshot(kind, state, nowSec) {
  const active = isActiveForDeadlines(kind, state);
  return {
    ...state,
    activityMark: state.activity,
    activityAt: 0,
    expiryNotified: active && state.expiry !== null && nowSec >= state.expiry ? state.expiry : null,
    deadlineNotified:
      active && state.resolveDeadline !== null && state.resolveDeadline - nowSec <= RESOLVE_DEADLINE_WARNING_SECONDS
        ? state.resolveDeadline
        : null,
  };
}

/**
 * Pure transition function: compares the previous snapshot with the current
 * indexed state and returns the events to send plus the next snapshot.
 */
export function deriveMarketEvents(kind, previous, state, nowSec) {
  const events = [];
  const next = {
    ...state,
    activityMark: previous.activityMark ?? previous.activity ?? state.activity,
    activityAt: previous.activityAt ?? 0,
    expiryNotified: previous.expiryNotified ?? null,
    deadlineNotified: previous.deadlineNotified ?? null,
  };

  if (state.status !== previous.status) {
    if (kind === "core" && previous.status === "open" && state.status === "locked") {
      events.push({ type: "accepted", key: "accepted" });
    }
    if (state.status === "cancelled") {
      events.push({ type: "cancelled", key: "cancelled" });
    }
    if (state.status === "resolved") {
      if (state.outcome === 0) {
        const timedOut = state.resolveDeadline !== null && nowSec > state.resolveDeadline;
        events.push(timedOut ? { type: "timeoutVoid", key: "timeoutVoid" } : { type: "voided", key: "voided" });
      } else {
        events.push({ type: "resolved", key: "resolved" });
      }
    }
  }

  const current = toBigInt(state.activity);
  const mark = toBigInt(next.activityMark);
  if ((kind === "order" || kind === "pool") && current > mark && state.status === "open") {
    const capacity = toBigInt(state.capacity);
    const complete = kind === "order" && capacity > 0n && current >= capacity;
    const throttleOpen = nowSec - Number(next.activityAt ?? 0) >= ACTIVITY_THROTTLE_SECONDS;
    if (complete) {
      events.push({ type: "orderFilled", key: "filled:complete" });
    } else if (throttleOpen) {
      if (kind === "order") {
        const percent = capacity > 0n ? Number((current * 100n) / capacity) : 0;
        events.push({ type: "orderFilledPartial", key: `filled:${current}`, vars: { percent } });
      } else {
        events.push({ type: "poolBet", key: `pool:${current}` });
      }
    }
    if (complete || throttleOpen) {
      next.activityMark = current.toString();
      next.activityAt = nowSec;
    }
  } else if (current < mark) {
    // Reorg or state rewind: follow the chain without notifying.
    next.activityMark = current.toString();
  }

  if (isActiveForDeadlines(kind, state)) {
    if (state.expiry !== null && nowSec >= state.expiry && next.expiryNotified !== state.expiry) {
      events.push({ type: "expiryReached", key: `expiry:${state.expiry}` });
      next.expiryNotified = state.expiry;
    }
    if (
      state.resolveDeadline !== null &&
      state.resolveDeadline > nowSec &&
      state.resolveDeadline - nowSec <= RESOLVE_DEADLINE_WARNING_SECONDS &&
      next.deadlineNotified !== state.resolveDeadline
    ) {
      events.push({ type: "resolveDeadlineSoon", key: `deadline:${state.resolveDeadline}` });
      next.deadlineNotified = state.resolveDeadline;
    }
  }

  return { events, next };
}

/* -------------------------------------------------------------------------- */
/* Sender                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Real sender backed by the `web-push` package (VAPID JWT + aes128gcm). The
 * module is loaded lazily so a companion without push configured never needs
 * it. Rejections carry the push service `statusCode` when available.
 */
export function buildWebPushOptions({ publicKey, privateKey, subject, timeoutMs = 10_000 }, sendOptions = {}) {
  const { ttl = PUSH_TTL_SECONDS, urgency = "normal", topic } = sendOptions;
  return {
    vapidDetails: { subject, publicKey, privateKey },
    TTL: ttl,
    urgency,
    ...(topic ? { topic } : {}),
    timeout: timeoutMs,
    contentEncoding: "aes128gcm",
  };
}

export function createWebPushSender({ publicKey, privateKey, subject, timeoutMs = 10_000, webPush: injected }) {
  let modulePromise = injected ? Promise.resolve(injected) : null;
  const load = () => {
    modulePromise ??= import("web-push").then((mod) => mod.default ?? mod);
    return modulePromise;
  };
  return {
    async send(subscription, payload, sendOptions = {}) {
      const webPush = await load();
      const result = await webPush.sendNotification(
        subscription,
        payload,
        buildWebPushOptions({ publicKey, privateKey, subject, timeoutMs }, sendOptions),
      );
      return { statusCode: result?.statusCode ?? 201 };
    },
  };
}

function validateVapid({ publicKey, privateKey, subject }) {
  const problems = [];
  if (!decodeBase64Url(publicKey, 65) || decodeBase64Url(publicKey, 65)[0] !== 0x04) {
    problems.push("OPENBET_VAPID_PUBLIC_KEY must be a base64url uncompressed P-256 public key");
  }
  if (!decodeBase64Url(privateKey, 32)) {
    problems.push("OPENBET_VAPID_PRIVATE_KEY must be a base64url 32-byte P-256 private key");
  }
  if (typeof subject !== "string" || !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(subject)) {
    problems.push("OPENBET_VAPID_SUBJECT must be a mailto: or https: URL");
  }
  return problems;
}

export function normalizePushWebUrl(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  try {
    const url = new URL(String(raw));
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    url.search = "";
    url.hash = "";
    return url.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Service                                                                    */
/* -------------------------------------------------------------------------- */

const PUSH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  locale TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS push_watches (
  endpoint TEXT NOT NULL REFERENCES push_subscriptions(endpoint) ON DELETE CASCADE,
  market_key TEXT NOT NULL,
  match_key TEXT NOT NULL,
  watch_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (endpoint, market_key)
);
CREATE INDEX IF NOT EXISTS idx_push_watches_match ON push_watches(match_key);
CREATE INDEX IF NOT EXISTS idx_push_watches_market ON push_watches(market_key);
CREATE TABLE IF NOT EXISTS push_market_state (
  market_key TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS push_deliveries (
  endpoint TEXT NOT NULL REFERENCES push_subscriptions(endpoint) ON DELETE CASCADE,
  market_key TEXT NOT NULL,
  event_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (endpoint, market_key, event_key)
);
`;

function topicForMarket(marketKey) {
  // RFC 8030 Topic: at most 32 URL-safe base64 characters.
  return crypto.createHash("sha256").update(marketKey).digest("base64url").slice(0, 32);
}

export function createPushService({
  db,
  vapidPublicKey,
  vapidPrivateKey,
  vapidSubject,
  webUrl,
  sender,
  resolveNowSeconds = () => Math.floor(Date.now() / 1000),
  maxWatchesPerSubscription = DEFAULT_MAX_WATCHES_PER_SUBSCRIPTION,
  maxSubscriptions = DEFAULT_MAX_PUSH_SUBSCRIPTIONS,
  scanMs = 0,
  disabled = false,
  logger = console,
  verbose = false,
} = {}) {
  const anyVapid = Boolean(vapidPublicKey || vapidPrivateKey || vapidSubject);
  const problems = anyVapid
    ? validateVapid({ publicKey: vapidPublicKey, privateKey: vapidPrivateKey, subject: vapidSubject })
    : ["VAPID keys are not configured"];
  const enabled = !disabled && problems.length === 0;
  if (!disabled && anyVapid && problems.length > 0) {
    logger.warn?.(`[companion] Web Push disabled: ${problems.join("; ")}`);
  }
  const publicKey = enabled ? vapidPublicKey.replace(/=+$/, "") : null;
  const normalizedWebUrl = normalizePushWebUrl(webUrl);
  if (enabled && webUrl && !normalizedWebUrl) {
    logger.warn?.("[companion] OPENBET_WEB_URL is not a valid http(s) URL; notifications use relative links");
  }
  const watchLimit =
    Number.isInteger(maxWatchesPerSubscription) && maxWatchesPerSubscription > 0
      ? maxWatchesPerSubscription
      : DEFAULT_MAX_WATCHES_PER_SUBSCRIPTION;
  const subscriptionLimit =
    Number.isInteger(maxSubscriptions) && maxSubscriptions > 0 ? maxSubscriptions : DEFAULT_MAX_PUSH_SUBSCRIPTIONS;
  const pushSender =
    sender ?? (enabled ? createWebPushSender({ publicKey, privateKey: vapidPrivateKey, subject: vapidSubject }) : null);

  if (enabled) db.exec(PUSH_SCHEMA_SQL);

  let queue = Promise.resolve();
  let scanTimer = null;
  let stopped = false;
  const stats = { sent: 0, failed: 0, removed: 0 };

  function enqueue(task) {
    queue = queue
      .then(() => (stopped ? undefined : task()))
      .catch((error) => {
        if (verbose) logger.error?.(`[companion] Web Push dispatch failed: ${error?.message ?? error}`);
      });
    return queue;
  }

  function requireEnabled() {
    if (!enabled) throw new CompanionHttpError(503, "push_disabled", "Web Push is not configured on this companion");
  }

  function withTransaction(fn) {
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

  function readSnapshot(marketKey) {
    const row = db.prepare("SELECT state_json FROM push_market_state WHERE market_key = ?").get(marketKey);
    if (!row) return null;
    try {
      return JSON.parse(row.state_json);
    } catch {
      return null;
    }
  }

  function writeSnapshot(marketKey, snapshot, nowSec) {
    db.prepare(
      `INSERT INTO push_market_state (market_key, state_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(market_key) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
    ).run(marketKey, JSON.stringify(snapshot), nowSec);
  }

  function ensureBaseline(marketKey, watch, nowSec) {
    if (readSnapshot(marketKey)) return;
    const state = loadIndexedMarketState(db, watch);
    if (state) writeSnapshot(marketKey, baselineSnapshot(watch.kind, state, nowSec), nowSec);
  }

  function pruneOrphans() {
    db.prepare(
      "DELETE FROM push_market_state WHERE market_key NOT IN (SELECT DISTINCT market_key FROM push_watches)",
    ).run();
    db.prepare("DELETE FROM push_subscriptions WHERE endpoint NOT IN (SELECT DISTINCT endpoint FROM push_watches)").run();
  }

  function subscribe(body) {
    requireEnabled();
    assertExactKeys(body, ["subscription", "locale", "watch", "account"], "request body");
    const subscription = normalizePushSubscription(body.subscription);
    const locale = normalizeLocale(body.locale);
    const target = normalizePushWatch(body.watch);
    // Accepted for client symmetry but deliberately never stored.
    validateAccount(body.account);
    const nowSec = resolveNowSeconds();
    const result = withTransaction(() => {
      const existing = db
        .prepare("SELECT endpoint FROM push_subscriptions WHERE endpoint = ?")
        .get(subscription.endpoint);
      if (!existing) {
        const total = Number(db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").get()?.n ?? 0);
        if (total >= subscriptionLimit) {
          throw new CompanionHttpError(503, "push_capacity", "push subscription capacity reached");
        }
      }
      db.prepare(
        `INSERT INTO push_subscriptions (endpoint, p256dh, auth, locale, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth,
           locale = excluded.locale, updated_at = excluded.updated_at`,
      ).run(subscription.endpoint, subscription.p256dh, subscription.auth, locale, nowSec, nowSec);
      const watched = db
        .prepare("SELECT 1 FROM push_watches WHERE endpoint = ? AND market_key = ?")
        .get(subscription.endpoint, target.key);
      let added = false;
      if (!watched) {
        const count = Number(
          db.prepare("SELECT COUNT(*) AS n FROM push_watches WHERE endpoint = ?").get(subscription.endpoint)?.n ?? 0,
        );
        if (count >= watchLimit) {
          throw new CompanionHttpError(409, "too_many_watches", `at most ${watchLimit} markets per subscription`);
        }
        db.prepare(
          `INSERT INTO push_watches (endpoint, market_key, match_key, watch_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(subscription.endpoint, target.key, target.matchKey, JSON.stringify(target.watch), nowSec);
        added = true;
      }
      ensureBaseline(target.key, target.watch, nowSec);
      const watches = Number(
        db.prepare("SELECT COUNT(*) AS n FROM push_watches WHERE endpoint = ?").get(subscription.endpoint)?.n ?? 0,
      );
      return { added, watches };
    });
    return { market: target.key, ...result };
  }

  function unsubscribe(body) {
    requireEnabled();
    assertExactKeys(body, ["endpoint", "watch"], "request body");
    if (!isAllowedPushEndpoint(body.endpoint)) throw invalid("endpoint must be a supported push service URL");
    const target = body.watch === undefined || body.watch === null ? null : normalizePushWatch(body.watch);
    return withTransaction(() => {
      let removed = 0;
      if (target) {
        removed = Number(
          db
            .prepare("DELETE FROM push_watches WHERE endpoint = ? AND market_key = ?")
            .run(body.endpoint, target.key).changes ?? 0,
        );
        db.prepare("DELETE FROM push_deliveries WHERE endpoint = ? AND market_key = ?").run(body.endpoint, target.key);
      } else {
        removed = Number(
          db.prepare("SELECT COUNT(*) AS n FROM push_watches WHERE endpoint = ?").get(body.endpoint)?.n ?? 0,
        );
        db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(body.endpoint);
      }
      // A subscription without watches is deleted: nothing is kept around.
      pruneOrphans();
      const watches = Number(
        db.prepare("SELECT COUNT(*) AS n FROM push_watches WHERE endpoint = ?").get(body.endpoint)?.n ?? 0,
      );
      return { removed, watches, subscribed: watches > 0 };
    });
  }

  function removeSubscription(endpoint) {
    withTransaction(() => {
      db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
      pruneOrphans();
    });
    stats.removed += 1;
  }

  async function deliver(marketKey, watch, query, event) {
    const subscribers = db
      .prepare(
        `SELECT s.endpoint, s.p256dh, s.auth, s.locale FROM push_watches w
         JOIN push_subscriptions s ON s.endpoint = w.endpoint WHERE w.market_key = ?`,
      )
      .all(marketKey);
    const claim = db.prepare(
      "INSERT OR IGNORE INTO push_deliveries (endpoint, market_key, event_key, created_at) VALUES (?, ?, ?, ?)",
    );
    const nowSec = resolveNowSeconds();
    const pending = subscribers.filter(
      (subscriber) => Number(claim.run(subscriber.endpoint, marketKey, event.key, nowSec).changes ?? 0) > 0,
    );
    const urgency = event.type === "resolveDeadlineSoon" || event.type === "expiryReached" ? "high" : "normal";
    const topic = topicForMarket(marketKey);
    for (let offset = 0; offset < pending.length; offset += SEND_CONCURRENCY) {
      await Promise.all(
        pending.slice(offset, offset + SEND_CONCURRENCY).map(async (subscriber) => {
          const payload = buildPushPayload({
            watch,
            query,
            marketKey,
            event,
            locale: subscriber.locale,
            webUrl: normalizedWebUrl,
          });
          try {
            await pushSender.send(
              { endpoint: subscriber.endpoint, keys: { p256dh: subscriber.p256dh, auth: subscriber.auth } },
              JSON.stringify(payload),
              { ttl: PUSH_TTL_SECONDS, urgency, topic },
            );
            stats.sent += 1;
          } catch (error) {
            stats.failed += 1;
            const statusCode = Number(error?.statusCode ?? 0);
            if (statusCode === 404 || statusCode === 410) {
              // The browser unsubscribed or the endpoint expired.
              removeSubscription(subscriber.endpoint);
            } else if (verbose) {
              logger.error?.(`[companion] Web Push send failed (${statusCode || "network"}): ${error?.message ?? error}`);
            }
          }
        }),
      );
    }
  }

  async function evaluateMarket(marketKey, watch, nowSec) {
    const state = loadIndexedMarketState(db, watch);
    if (!state) return;
    const previous = readSnapshot(marketKey);
    if (!previous) {
      writeSnapshot(marketKey, baselineSnapshot(watch.kind, state, nowSec), nowSec);
      return;
    }
    const { events, next } = deriveMarketEvents(watch.kind, previous, state, nowSec);
    writeSnapshot(marketKey, next, nowSec);
    if (events.length === 0) return;
    const query = normalizePushWatch(watch).query;
    for (const event of events) {
      await deliver(marketKey, watch, query, event);
    }
  }

  function watchedMarkets(filter) {
    const rows = db
      .prepare("SELECT market_key, match_key, MIN(watch_json) AS watch_json FROM push_watches GROUP BY market_key")
      .all();
    const markets = [];
    for (const row of rows) {
      if (filter && !filter(row)) continue;
      try {
        markets.push({ marketKey: row.market_key, watch: JSON.parse(row.watch_json) });
      } catch {
        // Skip corrupt rows.
      }
    }
    return markets;
  }

  async function processMarketUpdate(payload) {
    if (!isPlainObject(payload)) return;
    const keys = new Set();
    for (const key of Array.isArray(payload.marketKeys) ? payload.marketKeys : []) {
      if (typeof key === "string") keys.add(key.toLowerCase().startsWith("evm:") ? key.toLowerCase() : key);
    }
    if (typeof payload.marketKey === "string") keys.add(payload.marketKey);
    let filter;
    if (keys.size > 0) {
      filter = (row) => keys.has(row.match_key);
    } else if (payload.family === "evm" && payload.chainId !== undefined) {
      const prefix = `evm:${payload.chainId}:`;
      filter = (row) => row.match_key.startsWith(prefix);
    } else {
      return;
    }
    const nowSec = resolveNowSeconds();
    for (const { marketKey, watch } of watchedMarkets(filter)) {
      await evaluateMarket(marketKey, watch, nowSec);
    }
  }

  async function scanAll() {
    const nowSec = resolveNowSeconds();
    for (const { marketKey, watch } of watchedMarkets(null)) {
      await evaluateMarket(marketKey, watch, nowSec);
    }
    // Dedupe rows only need to outlive the events that produced them.
    db.prepare("DELETE FROM push_deliveries WHERE created_at < ?").run(nowSec - 90 * 24 * 60 * 60);
  }

  return {
    enabled,
    getConfig: () => ({ enabled, publicKey }),
    subscribe,
    unsubscribe,
    /** Indexer hook: never throws, work is serialized on an internal queue. */
    handleMarketUpdate(payload) {
      if (!enabled) return Promise.resolve();
      return enqueue(() => processMarketUpdate(payload));
    },
    scanDeadlines() {
      if (!enabled) return Promise.resolve();
      return enqueue(() => scanAll());
    },
    flush: () => queue,
    start() {
      if (!enabled || scanTimer || !(Number.isFinite(scanMs) && scanMs > 0)) return;
      scanTimer = setInterval(() => {
        enqueue(() => scanAll());
      }, scanMs);
      scanTimer.unref?.();
    },
    stop() {
      stopped = true;
      if (scanTimer) {
        clearInterval(scanTimer);
        scanTimer = null;
      }
    },
    getStats() {
      if (!enabled) return { enabled: false };
      return {
        enabled: true,
        subscriptions: Number(db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").get()?.n ?? 0),
        watches: Number(db.prepare("SELECT COUNT(*) AS n FROM push_watches").get()?.n ?? 0),
        ...stats,
      };
    },
  };
}
