import crypto from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";
// @ts-ignore -- web-push ships without bundled type declarations.
import * as webPushModule from "web-push";

// @ts-ignore -- plain ESM Node 22 companion server.
import { createCompanionServer, parseCompanionCliArgs } from "../../scripts/companion-server.mjs";
import {
  baselineSnapshot,
  buildPushPayload,
  buildWebPushOptions,
  createWebPushSender,
  deriveMarketEvents,
  isAllowedPushEndpoint,
  normalizePushWatch,
  PUSH_MESSAGES,
  // @ts-ignore -- declaration file is intentionally absent for this plain ESM module.
} from "../../scripts/companion/push.mjs";

const webPush = webPushModule as any;
const VAPID = webPush.generateVAPIDKeys() as { publicKey: string; privateKey: string };
const SUBJECT = "mailto:ops@openbet.example";
const WEB_URL = "https://openbet.example/OpenBet/";
const CHAIN_ID = 31337;
const CORE = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const POOL = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512";
const PROGRAM = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const ORDER_ACCOUNT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

interface SentMessage {
  endpoint: string;
  payload: { title: string; body: string; url: string; tag: string };
  options: Record<string, unknown>;
}

function makeKeys() {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: crypto.randomBytes(16).toString("base64url"),
  };
}

function makeSubscription(endpoint = `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`) {
  return { endpoint, expirationTime: null, keys: makeKeys() };
}

function evmWatch(kind: "core" | "pool" | "order", id: string, contract = kind === "pool" ? POOL : CORE) {
  return { family: "evm", chain: String(CHAIN_ID), kind, contract, id };
}

function solanaOrderWatch() {
  return { family: "solana", cluster: "localnet", program: PROGRAM, kind: "order", market: ORDER_ACCOUNT };
}

const activeCompanions: Array<{ stop: () => Promise<void> }> = [];

afterEach(async () => {
  while (activeCompanions.length > 0) {
    await activeCompanions.pop()?.stop();
  }
});

async function startPushCompanion(options: Record<string, unknown> = {}) {
  const clock = { now: 1_800_000_000 };
  const sent: SentMessage[] = [];
  const failures = new Map<string, number>();
  const sender = {
    async send(subscription: { endpoint: string }, payload: string, sendOptions: Record<string, unknown>) {
      const status = failures.get(subscription.endpoint);
      if (status) {
        throw Object.assign(new Error(`push service returned ${status}`), { statusCode: status });
      }
      sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload), options: sendOptions });
      return { statusCode: 201 };
    },
  };
  const companion = createCompanionServer({
    dbPath: ":memory:",
    rateLimit: false,
    pollMs: 0,
    now: () => clock.now,
    vapidPublicKey: VAPID.publicKey,
    vapidPrivateKey: VAPID.privateKey,
    vapidSubject: SUBJECT,
    webUrl: WEB_URL,
    pushSender: sender,
    ...options,
  });
  activeCompanions.push(companion);
  const port = await companion.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const post = async (route: string, body: unknown) => {
    const response = await fetch(`${baseUrl}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  return { companion, baseUrl, clock, sent, failures, post };
}

function upsertEvmMarket(
  db: any,
  row: {
    kind: "core" | "pool" | "order";
    id: string;
    contract?: string;
    status: number;
    statusName: string;
    finalOutcome?: number | null;
    expiry?: string;
    resolveDeadline?: string;
    totalPool?: string;
    takerStake?: string;
    filledTakerStake?: string;
  },
) {
  db.prepare(
    `INSERT INTO evm_markets (chain_id, kind, contract_address, market_id, status, status_name, final_outcome,
       expiry, resolve_deadline, total_pool, taker_stake, filled_taker_stake, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(chain_id, kind, contract_address, market_id) DO UPDATE SET status = excluded.status,
       status_name = excluded.status_name, final_outcome = excluded.final_outcome, expiry = excluded.expiry,
       resolve_deadline = excluded.resolve_deadline, total_pool = excluded.total_pool,
       taker_stake = excluded.taker_stake, filled_taker_stake = excluded.filled_taker_stake`,
  ).run(
    CHAIN_ID,
    row.kind,
    row.contract ?? (row.kind === "pool" ? POOL : CORE),
    row.id,
    row.status,
    row.statusName,
    row.finalOutcome ?? null,
    row.expiry ?? null,
    row.resolveDeadline ?? null,
    row.totalPool ?? null,
    row.takerStake ?? null,
    row.filledTakerStake ?? null,
  );
}

function evmMarketKey(kind: string, id: string, contract = kind === "pool" ? POOL : CORE) {
  return `evm:${CHAIN_ID}:${kind}:${contract.toLowerCase()}:${id}`;
}

async function indexerTick(companion: any, payload: Record<string, unknown>) {
  await companion.pushService.handleMarketUpdate(payload);
  await companion.pushService.flush();
}

describe("Companion Web Push: configuration and endpoint security", () => {
  it("stays disabled without a complete VAPID configuration", async () => {
    const { baseUrl, post } = await startPushCompanion({ vapidPublicKey: undefined, vapidPrivateKey: undefined });
    const config = await (await fetch(`${baseUrl}/v1/push/config`)).json();
    expect(config).toEqual({ enabled: false, publicKey: null });
    const subscribe = await post("/v1/push/subscribe", {
      subscription: makeSubscription(),
      watch: evmWatch("core", "1"),
    });
    expect(subscribe).toMatchObject({ status: 503, body: { error: "push_disabled" } });
    const health = await (await fetch(`${baseUrl}/v1/health`)).json();
    expect(health.push).toEqual({ enabled: false });

    const partial = await startPushCompanion({ vapidSubject: "not-a-subject" });
    const partialConfig = await (await fetch(`${partial.baseUrl}/v1/push/config`)).json();
    expect(partialConfig.enabled).toBe(false);
    expect(createCompanionServer({ dbPath: ":memory:", push: false, ...{
      vapidPublicKey: VAPID.publicKey, vapidPrivateKey: VAPID.privateKey, vapidSubject: SUBJECT,
    } }).pushService.enabled).toBe(false);
  });

  it("publishes the VAPID public key when enabled", async () => {
    const { baseUrl } = await startPushCompanion();
    const config = await (await fetch(`${baseUrl}/v1/push/config`)).json();
    expect(config).toEqual({ enabled: true, publicKey: VAPID.publicKey });
  });

  it("only accepts https endpoints of real browser push services", () => {
    for (const endpoint of [
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://web.push.apple.com/QAbc",
      "https://api.push.apple.com/3/device/abc",
      "https://wns2-par02p.notify.windows.com/w/?token=abc",
      "https://fcm.googleapis.com:443/fcm/send/abc",
    ]) {
      expect(isAllowedPushEndpoint(endpoint), endpoint).toBe(true);
    }
    for (const endpoint of [
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://127.0.0.1/push",
      "https://[::1]/push",
      "https://localhost/push",
      "https://169.254.169.254/latest/meta-data",
      "https://fcm.googleapis.com:8443/fcm/send/abc",
      "https://user:pass@fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com.evil.example/x",
      "https://evilpush.apple.com/x",
      "https://push.apple.com/x",
      "https://notify.windows.com/x",
      "https://fcm.googleapis.com./fcm/send/abc",
      "https://fcm.googleapis.com/fcm/send/abc#frag",
      `https://fcm.googleapis.com/${"a".repeat(2100)}`,
      "javascript:alert(1)",
    ]) {
      expect(isAllowedPushEndpoint(endpoint), endpoint).toBe(false);
    }
  });

  it("rejects SSRF endpoints, malformed keys, unknown fields, oversized bodies, and bad watches", async () => {
    const { post } = await startPushCompanion();
    const ssrf = await post("/v1/push/subscribe", {
      subscription: makeSubscription("https://169.254.169.254/latest/meta-data"),
      watch: evmWatch("core", "1"),
    });
    expect(ssrf).toMatchObject({ status: 400, body: { error: "invalid_push_request" } });

    const badKey = makeSubscription();
    badKey.keys.p256dh = Buffer.alloc(65, 1).toString("base64url");
    expect((await post("/v1/push/subscribe", { subscription: badKey, watch: evmWatch("core", "1") })).status).toBe(400);
    const badAuth = makeSubscription();
    badAuth.keys.auth = "short";
    expect((await post("/v1/push/subscribe", { subscription: badAuth, watch: evmWatch("core", "1") })).status).toBe(400);

    const extraField = await post("/v1/push/subscribe", {
      subscription: makeSubscription(),
      watch: evmWatch("core", "1"),
      email: "user@example.com",
    });
    expect(extraField).toMatchObject({ status: 400, body: { error: "invalid_push_request" } });

    const mixedWatch = await post("/v1/push/subscribe", {
      subscription: makeSubscription(),
      watch: { ...evmWatch("core", "1"), cluster: "devnet" },
    });
    expect(mixedWatch.status).toBe(400);
    for (const watch of [
      evmWatch("core", "-1"),
      { ...evmWatch("core", "1"), contract: "0x0000000000000000000000000000000000000000" },
      { ...evmWatch("core", "1"), kind: "mode" },
      { ...solanaOrderWatch(), cluster: "testnet" },
      { ...solanaOrderWatch(), market: "not-base58!" },
    ]) {
      expect((await post("/v1/push/subscribe", { subscription: makeSubscription(), watch })).status).toBe(400);
    }
    const badLocale = await post("/v1/push/subscribe", {
      subscription: makeSubscription(),
      watch: evmWatch("core", "1"),
      locale: "fr",
    });
    expect(badLocale.status).toBe(400);
    const badAccount = await post("/v1/push/subscribe", {
      subscription: makeSubscription(),
      watch: evmWatch("core", "1"),
      account: "<script>",
    });
    expect(badAccount.status).toBe(400);

    const oversized = await post("/v1/push/subscribe", JSON.stringify({ pad: "x".repeat(5000) }));
    expect(oversized).toMatchObject({ status: 413, body: { error: "payload_too_large" } });
    const invalidJson = await post("/v1/push/subscribe", "{");
    expect(invalidJson).toMatchObject({ status: 400, body: { error: "invalid_push_request" } });
  });

  it("enforces the per-subscription watch cap and the global subscription cap", async () => {
    const { post } = await startPushCompanion({ maxPushWatchesPerSubscription: 2, maxPushSubscriptions: 1 });
    const subscription = makeSubscription();
    expect((await post("/v1/push/subscribe", { subscription, watch: evmWatch("core", "1") })).status).toBe(200);
    expect((await post("/v1/push/subscribe", { subscription, watch: evmWatch("core", "2") })).status).toBe(200);
    // Re-adding an existing watch stays idempotent at the cap.
    expect((await post("/v1/push/subscribe", { subscription, watch: evmWatch("core", "2") })).status).toBe(200);
    const third = await post("/v1/push/subscribe", { subscription, watch: evmWatch("core", "3") });
    expect(third).toMatchObject({ status: 409, body: { error: "too_many_watches" } });
    const otherDevice = await post("/v1/push/subscribe", {
      subscription: makeSubscription(),
      watch: evmWatch("core", "1"),
    });
    expect(otherDevice).toMatchObject({ status: 503, body: { error: "push_capacity" } });
  });

  it("applies the shared write rate limit to push writes", async () => {
    const { post } = await startPushCompanion({ rateLimit: 1 });
    const subscription = makeSubscription();
    expect((await post("/v1/push/subscribe", { subscription, watch: evmWatch("core", "1") })).status).toBe(200);
    const limited = await post("/v1/push/subscribe", { subscription, watch: evmWatch("core", "1") });
    expect(limited).toMatchObject({ status: 429, body: { error: "rate_limited" } });
  });
});

describe("Companion Web Push: subscriptions", () => {
  it("adds watches idempotently and removes one watch or the whole subscription", async () => {
    const { companion, post } = await startPushCompanion();
    const subscription = makeSubscription();
    const first = await post("/v1/push/subscribe", { subscription, watch: evmWatch("core", "7"), locale: "ja" });
    expect(first).toMatchObject({ status: 200, body: { ok: true, added: true, watches: 1 } });
    const again = await post("/v1/push/subscribe", { subscription, watch: evmWatch("core", "7"), locale: "ja" });
    expect(again).toMatchObject({ status: 200, body: { added: false, watches: 1 } });
    await post("/v1/push/subscribe", { subscription, watch: solanaOrderWatch(), locale: "ko" });

    const stored = companion.db.prepare("SELECT * FROM push_subscriptions").all();
    expect(stored).toHaveLength(1);
    expect(Object.keys(stored[0]).sort()).toEqual(["auth", "created_at", "endpoint", "locale", "p256dh", "updated_at"]);
    expect(stored[0].locale).toBe("ko");

    const removeOne = await post("/v1/push/unsubscribe", {
      endpoint: subscription.endpoint,
      watch: evmWatch("core", "7"),
    });
    expect(removeOne).toMatchObject({ status: 200, body: { removed: 1, watches: 1, subscribed: true } });
    const removeAgain = await post("/v1/push/unsubscribe", {
      endpoint: subscription.endpoint,
      watch: evmWatch("core", "7"),
    });
    expect(removeAgain).toMatchObject({ status: 200, body: { removed: 0, watches: 1 } });

    const removeAll = await post("/v1/push/unsubscribe", { endpoint: subscription.endpoint });
    expect(removeAll).toMatchObject({ status: 200, body: { removed: 1, watches: 0, subscribed: false } });
    expect(companion.db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").get().n).toBe(0);
    expect(companion.db.prepare("SELECT COUNT(*) AS n FROM push_market_state").get().n).toBe(0);

    // Removing the last watch deletes the subscription row as well.
    await post("/v1/push/subscribe", { subscription, watch: evmWatch("core", "8") });
    await post("/v1/push/unsubscribe", { endpoint: subscription.endpoint, watch: evmWatch("core", "8") });
    expect(companion.db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").get().n).toBe(0);
    expect((await post("/v1/push/unsubscribe", { endpoint: "https://evil.example/" })).status).toBe(400);
  });

  it("reads VAPID and web URL settings from the documented environment variables", () => {
    const saved = { ...process.env };
    try {
      process.env.OPENBET_VAPID_PUBLIC_KEY = VAPID.publicKey;
      process.env.OPENBET_VAPID_PRIVATE_KEY = VAPID.privateKey;
      process.env.OPENBET_VAPID_SUBJECT = SUBJECT;
      process.env.OPENBET_WEB_URL = WEB_URL;
      expect(parseCompanionCliArgs([])).toMatchObject({
        vapidPublicKey: VAPID.publicKey,
        vapidPrivateKey: VAPID.privateKey,
        vapidSubject: SUBJECT,
        webUrl: WEB_URL,
      });
      expect(parseCompanionCliArgs(["--web-url", "https://override.example"]).webUrl).toBe(
        "https://override.example",
      );
    } finally {
      process.env = saved;
    }
  });
});

describe("Companion Web Push: dispatch", () => {
  it("notifies watchers on indexed EVM state changes with localized, deduplicated payloads", async () => {
    const { companion, clock, sent, post } = await startPushCompanion();
    const db = companion.db;
    upsertEvmMarket(db, {
      kind: "core",
      id: "1",
      status: 1,
      statusName: "OPEN",
      expiry: String(clock.now + 86_400),
      resolveDeadline: String(clock.now + 172_800),
    });
    const zh = makeSubscription();
    const en = makeSubscription("https://web.push.apple.com/QAbcDef");
    await post("/v1/push/subscribe", { subscription: zh, watch: evmWatch("core", "1"), locale: "zh-CN" });
    await post("/v1/push/subscribe", { subscription: en, watch: evmWatch("core", "1"), locale: "en" });

    const key = evmMarketKey("core", "1");
    await indexerTick(companion, { family: "evm", chainId: CHAIN_ID, marketKeys: [key] });
    expect(sent).toHaveLength(0);

    upsertEvmMarket(db, {
      kind: "core",
      id: "1",
      status: 2,
      statusName: "LOCKED",
      expiry: String(clock.now + 86_400),
      resolveDeadline: String(clock.now + 172_800),
    });
    await indexerTick(companion, { family: "evm", chainId: CHAIN_ID, marketKeys: [key, evmMarketKey("core", "99")] });
    expect(sent).toHaveLength(2);
    const zhMessage = sent.find((message) => message.endpoint === zh.endpoint)!;
    expect(zhMessage.payload).toEqual({
      title: PUSH_MESSAGES["zh-CN"].accepted.title,
      body: "1v1 对赌 #1 已被接受，现已锁定。",
      url: `https://openbet.example/OpenBet/?chain=${CHAIN_ID}&kind=core&contract=${CORE.toLowerCase()}&id=1`,
      tag: `openbet:${key}`,
    });
    expect(zhMessage.options).toMatchObject({ ttl: 86_400, urgency: "normal" });
    expect(String(zhMessage.options.topic)).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(sent.find((message) => message.endpoint === en.endpoint)!.payload.title).toBe("Bet accepted");

    // Re-delivering the same indexer snapshot (or a reorg flap) never re-sends.
    await indexerTick(companion, { family: "evm", chainId: CHAIN_ID, marketKeys: [key] });
    upsertEvmMarket(db, { kind: "core", id: "1", status: 1, statusName: "OPEN" });
    await indexerTick(companion, { family: "evm", chainId: CHAIN_ID, marketKeys: [key] });
    upsertEvmMarket(db, { kind: "core", id: "1", status: 2, statusName: "LOCKED" });
    await indexerTick(companion, { family: "evm", chainId: CHAIN_ID, marketKeys: [key] });
    expect(sent).toHaveLength(2);

    upsertEvmMarket(db, { kind: "core", id: "1", status: 4, statusName: "RESOLVED", finalOutcome: 1 });
    await indexerTick(companion, { family: "evm", chainId: CHAIN_ID });
    expect(sent.map((message) => message.payload.title).slice(2).sort()).toEqual(
      ["Market resolved", PUSH_MESSAGES["zh-CN"].resolved.title].sort(),
    );
  });

  it("distinguishes cancelled, voided, and timeout-void outcomes", async () => {
    const { companion, clock, sent, post } = await startPushCompanion();
    const db = companion.db;
    const subscription = makeSubscription();
    for (const id of ["10", "11", "12"]) {
      upsertEvmMarket(db, {
        kind: "core",
        id,
        status: 2,
        statusName: "LOCKED",
        resolveDeadline: String(clock.now + 100),
      });
      await post("/v1/push/subscribe", { subscription, watch: evmWatch("core", id) });
    }
    upsertEvmMarket(db, { kind: "core", id: "10", status: 3, statusName: "CANCELLED" });
    upsertEvmMarket(db, {
      kind: "core",
      id: "11",
      status: 4,
      statusName: "RESOLVED",
      finalOutcome: 0,
      resolveDeadline: String(clock.now + 100),
    });
    await indexerTick(companion, { family: "evm", chainId: CHAIN_ID });
    clock.now += 200;
    upsertEvmMarket(db, {
      kind: "core",
      id: "12",
      status: 4,
      statusName: "RESOLVED",
      finalOutcome: 0,
      resolveDeadline: String(clock.now - 100),
    });
    await indexerTick(companion, { family: "evm", chainId: CHAIN_ID });
    const byTag = Object.fromEntries(sent.map((message) => [message.payload.tag, message.payload.title]));
    expect(byTag).toEqual({
      [`openbet:${evmMarketKey("core", "10")}`]: "Market cancelled",
      [`openbet:${evmMarketKey("core", "11")}`]: "Market voided",
      [`openbet:${evmMarketKey("core", "12")}`]: "Market voided after timeout",
    });
  });

  it("throttles pool activity to one notification per window and flushes it on the scan", async () => {
    const { companion, clock, sent, post } = await startPushCompanion();
    const db = companion.db;
    const key = evmMarketKey("pool", "3");
    upsertEvmMarket(db, { kind: "pool", id: "3", status: 1, statusName: "OPEN", totalPool: "100" });
    await post("/v1/push/subscribe", { subscription: makeSubscription(), watch: evmWatch("pool", "3") });

    upsertEvmMarket(db, { kind: "pool", id: "3", status: 1, statusName: "OPEN", totalPool: "150" });
    await indexerTick(companion, { family: "evm", chainId: CHAIN_ID, marketKeys: [key] });
    expect(sent.map((message) => message.payload.title)).toEqual(["New stakes in your pool"]);

    clock.now += 60;
    upsertEvmMarket(db, { kind: "pool", id: "3", status: 1, statusName: "OPEN", totalPool: "175" });
    await indexerTick(companion, { family: "evm", chainId: CHAIN_ID, marketKeys: [key] });
    clock.now += 60;
    upsertEvmMarket(db, { kind: "pool", id: "3", status: 1, statusName: "OPEN", totalPool: "200" });
    await indexerTick(companion, { family: "evm", chainId: CHAIN_ID, marketKeys: [key] });
    expect(sent).toHaveLength(1);

    clock.now += 600;
    await companion.pushService.scanDeadlines();
    expect(sent).toHaveLength(2);
    await companion.pushService.scanDeadlines();
    expect(sent).toHaveLength(2);
  });

  it("scans deadlines for expiry-reached and resolve-deadline-within-an-hour reminders", async () => {
    const { companion, clock, sent, post } = await startPushCompanion();
    const db = companion.db;
    const expiry = clock.now + 30;
    const resolveDeadline = expiry + 2 * 3600;
    upsertEvmMarket(db, {
      kind: "core",
      id: "5",
      status: 2,
      statusName: "LOCKED",
      expiry: String(expiry),
      resolveDeadline: String(resolveDeadline),
    });
    await post("/v1/push/subscribe", { subscription: makeSubscription(), watch: evmWatch("core", "5"), locale: "ko" });
    await companion.pushService.scanDeadlines();
    expect(sent).toHaveLength(0);

    clock.now = expiry;
    await companion.pushService.scanDeadlines();
    expect(sent.map((message) => message.payload.title)).toEqual([PUSH_MESSAGES.ko.expiryReached.title]);
    expect(sent[0].options.urgency).toBe("high");

    clock.now = resolveDeadline - 3599;
    await companion.pushService.scanDeadlines();
    await companion.pushService.scanDeadlines();
    expect(sent.map((message) => message.payload.title)).toEqual([
      PUSH_MESSAGES.ko.expiryReached.title,
      PUSH_MESSAGES.ko.resolveDeadlineSoon.title,
    ]);
  });

  it("follows Solana order fills from partial to complete", async () => {
    const { companion, sent, post } = await startPushCompanion();
    const db = companion.db;
    const upsertOrder = (filled: string) =>
      db
        .prepare(
          `INSERT INTO solana_orders (cluster, program_id, address, status, final_outcome, maker, created_slot,
             resolver_json, total_taker_stake, filled_taker_stake, updated_at)
           VALUES ('localnet', ?, ?, 'Open', 'Void', ?, '1', '{}', '1000', ?, 0)
           ON CONFLICT(cluster, program_id, address) DO UPDATE SET filled_taker_stake = excluded.filled_taker_stake`,
        )
        .run(PROGRAM, ORDER_ACCOUNT, PROGRAM, filled);
    upsertOrder("0");
    const subscription = makeSubscription("https://updates.push.services.mozilla.com/wpush/v2/abc");
    await post("/v1/push/subscribe", { subscription, watch: solanaOrderWatch() });

    const tick = { family: "solana", cluster: "localnet", programId: PROGRAM };
    upsertOrder("250");
    await indexerTick(companion, { ...tick, marketKeys: [`solana:localnet:${PROGRAM}:${ORDER_ACCOUNT}`, `solana:${PROGRAM}:${ORDER_ACCOUNT}`] });
    upsertOrder("1000");
    await indexerTick(companion, { ...tick, marketKey: `solana:${PROGRAM}:${ORDER_ACCOUNT}` });
    expect(sent.map((message) => message.payload)).toEqual([
      expect.objectContaining({ title: "Order partially filled", body: "Order 9xQe…VFin is 25% filled." }),
      expect.objectContaining({ title: "Order fully filled" }),
    ]);
    expect(sent[0].payload.url).toBe(
      `https://openbet.example/OpenBet/?family=solana&cluster=localnet&kind=order&program=${PROGRAM}&market=${ORDER_ACCOUNT}`,
    );
  });

  it("deletes subscriptions the push service reports as gone (404/410)", async () => {
    const { companion, sent, failures, post } = await startPushCompanion();
    const db = companion.db;
    upsertEvmMarket(db, { kind: "core", id: "20", status: 1, statusName: "OPEN" });
    const gone = makeSubscription();
    const live = makeSubscription();
    const flaky = makeSubscription();
    for (const subscription of [gone, live, flaky]) {
      await post("/v1/push/subscribe", { subscription, watch: evmWatch("core", "20") });
    }
    failures.set(gone.endpoint, 410);
    failures.set(flaky.endpoint, 500);
    upsertEvmMarket(db, { kind: "core", id: "20", status: 2, statusName: "LOCKED" });
    await indexerTick(companion, { family: "evm", chainId: CHAIN_ID, marketKeys: [evmMarketKey("core", "20")] });

    expect(sent.map((message) => message.endpoint)).toEqual([live.endpoint]);
    const endpoints = db
      .prepare("SELECT endpoint FROM push_subscriptions ORDER BY endpoint")
      .all()
      .map((row: { endpoint: string }) => row.endpoint);
    expect(endpoints).toEqual([live.endpoint, flaky.endpoint].sort());
    expect(companion.pushService.getStats()).toMatchObject({ subscriptions: 2, sent: 1, failed: 2, removed: 1 });
  });
});

describe("Companion Web Push: pure helpers and real sender wiring", () => {
  it("derives no events for a baseline and builds relative links without a web URL", () => {
    const watch = normalizePushWatch(evmWatch("order", "4"));
    const state = { status: "open", outcome: null, expiry: null, resolveDeadline: null, activity: "0", capacity: "10" };
    const baseline = baselineSnapshot("order", state, 0);
    expect(deriveMarketEvents("order", baseline, state, 0).events).toEqual([]);
    const payload = buildPushPayload({
      watch: watch.watch,
      query: watch.query,
      marketKey: watch.key,
      event: { type: "orderFilled", key: "filled:complete" },
      locale: "zh-TW",
      webUrl: null,
    });
    expect(payload).toEqual({
      title: "訂單已全部成交",
      body: "訂單 #4 已全部成交。",
      url: `./?${watch.query}`,
      tag: `openbet:${watch.key}`,
    });
  });

  it("produces web-push options that the library accepts and encrypts with aes128gcm + VAPID", async () => {
    const calls: unknown[][] = [];
    const sender = createWebPushSender({
      publicKey: VAPID.publicKey,
      privateKey: VAPID.privateKey,
      subject: SUBJECT,
      webPush: {
        sendNotification: async (...args: unknown[]) => {
          calls.push(args);
          return { statusCode: 201 };
        },
      },
    });
    const subscription = makeSubscription();
    await expect(
      sender.send(subscription, '{"title":"t"}', { ttl: 60, urgency: "high", topic: "abc" }),
    ).resolves.toEqual({ statusCode: 201 });
    expect(calls[0][2]).toEqual(
      buildWebPushOptions(
        { publicKey: VAPID.publicKey, privateKey: VAPID.privateKey, subject: SUBJECT },
        { ttl: 60, urgency: "high", topic: "abc" },
      ),
    );
    const details = webPush.generateRequestDetails(subscription, '{"title":"t"}', calls[0][2]);
    expect(details.endpoint).toBe(subscription.endpoint);
    expect(details.headers).toMatchObject({ "Content-Encoding": "aes128gcm", TTL: 60, Urgency: "high", Topic: "abc" });
    expect(String(details.headers.Authorization)).toMatch(/^vapid t=.+, k=/);
  });
});
