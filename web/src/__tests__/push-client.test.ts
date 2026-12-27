import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDictionary } from "../i18n";
import type { MarketRef, SolanaMarketRef } from "../lib/links";

vi.mock("../components/Providers", () => ({
  useI18n: () => ({ locale: "en", setLocale: () => {}, dict: getDictionary("en") }),
}));
import {
  PUSH_WATCHES_STORAGE_KEY,
  PushClientError,
  clearPushConfigCache,
  detectPushSupport,
  disableMarketNotifications,
  enableMarketNotifications,
  fetchPushConfig,
  hasActiveBrowserSubscription,
  hasAnyLocalWatch,
  isMarketWatchedLocally,
  normalizeCompanionBase,
  pushWatchKey,
  setMarketWatchedLocally,
  toPushWatch,
  urlBase64ToUint8Array,
} from "../lib/push-client";
import { NotifyBell } from "../components/NotifyBell";

const SAMPLE_EVM_MARKET: MarketRef = {
  chainId: 8453,
  kind: "core",
  contract: "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01",
  id: 42n,
};

const SAMPLE_SOLANA_MARKET: SolanaMarketRef = {
  family: "solana",
  cluster: "devnet",
  program: "DT2fY4s3YqLpck2HsRCPkgirdB43xqmSyKEQo7EYjNDy",
  kind: "order",
  market: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
};

// Deterministic 65-byte uncompressed P-256 public key (0x04 prefix + 64 bytes).
const VAPID_BYTES = Uint8Array.from({ length: 65 }, (_, index) => (index === 0 ? 0x04 : (index * 7) & 0xff));
const VAPID_PUBLIC_KEY = Buffer.from(VAPID_BYTES).toString("base64url");
const ROTATED_BYTES = Uint8Array.from({ length: 65 }, (_, index) => (index === 0 ? 0x04 : (index * 11) & 0xff));

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
  };
}

interface FakeSubscription {
  endpoint: string;
  options: { applicationServerKey: ArrayBuffer | null };
  toJSON: () => { endpoint: string; expirationTime: null; keys: { p256dh: string; auth: string } };
  unsubscribe: ReturnType<typeof vi.fn>;
}

function makeFakeSubscription(keyBytes: Uint8Array, endpoint = "https://fcm.googleapis.com/fcm/send/sub-1"): FakeSubscription {
  const buffer = new ArrayBuffer(keyBytes.length);
  new Uint8Array(buffer).set(keyBytes);
  return {
    endpoint,
    options: { applicationServerKey: buffer },
    toJSON: () => ({
      endpoint,
      expirationTime: null,
      keys: {
        p256dh: Buffer.from(VAPID_BYTES).toString("base64url"),
        auth: Buffer.alloc(16, 0x22).toString("base64url"),
      },
    }),
    unsubscribe: vi.fn(async () => true),
  };
}

function stubBrowserEnv(options: {
  nodeEnv?: string;
  secureContext?: boolean;
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  hasServiceWorker?: boolean;
  hasPushManager?: boolean;
  hasNotification?: boolean;
  permission?: NotificationPermission;
  requestPermission?: () => Promise<NotificationPermission>;
  getSubscription?: () => Promise<FakeSubscription | null>;
  subscribe?: (init: { userVisibleOnly: boolean; applicationServerKey: Uint8Array<ArrayBuffer> }) => Promise<FakeSubscription>;
} = {}) {
  const {
    nodeEnv = "production",
    secureContext = true,
    userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/125.0.0.0 Safari/537.36",
    platform = "MacIntel",
    maxTouchPoints = 0,
    standalone = false,
    hasServiceWorker = true,
    hasPushManager = true,
    hasNotification = true,
    permission = "default",
    requestPermission = async () => "granted" as NotificationPermission,
    getSubscription = async () => null,
    subscribe = async ({ applicationServerKey }) => makeFakeSubscription(applicationServerKey),
  } = options;

  vi.stubEnv("NODE_ENV", nodeEnv);
  const storage = createMemoryStorage();
  vi.stubGlobal("localStorage", storage);

  const pushManager = {
    getSubscription: vi.fn(getSubscription),
    subscribe: vi.fn(subscribe),
  };

  const nav: Record<string, unknown> = {
    userAgent,
    platform,
    maxTouchPoints,
    standalone,
  };
  if (hasServiceWorker) {
    nav.serviceWorker = {
      ready: Promise.resolve({ pushManager }),
    };
  }

  const win: Record<string, unknown> = {
    isSecureContext: secureContext,
    navigator: nav,
    matchMedia: (query: string) => ({ matches: standalone && query.includes("standalone") }),
  };
  if (hasPushManager) win.PushManager = function PushManager() {};
  if (hasNotification) {
    const notificationMock = {
      permission,
      requestPermission: vi.fn(requestPermission),
    };
    win.Notification = notificationMock;
    vi.stubGlobal("Notification", notificationMock);
  } else {
    vi.stubGlobal("Notification", undefined);
  }

  vi.stubGlobal("window", win);
  vi.stubGlobal("navigator", nav);
  return { storage, pushManager, notification: win.Notification as { permission: NotificationPermission; requestPermission: ReturnType<typeof vi.fn> } | undefined };
}

afterEach(() => {
  clearPushConfigCache();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("push-client utilities", () => {
  it("decodes URL-safe base64 VAPID keys with and without padding", () => {
    const decoded = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
    expect(decoded).toBeInstanceOf(Uint8Array);
    expect(decoded.length).toBe(65);
    expect(Array.from(decoded)).toEqual(Array.from(VAPID_BYTES));

    // Explicit `-` and `_` URL-safe characters: bytes [0xfb, 0xff, 0xfe] -> "-__-"
    const urlSafe = urlBase64ToUint8Array("-__-");
    expect(Array.from(urlSafe)).toEqual([0xfb, 0xff, 0xfe]);
  });

  it("serializes EVM and Solana market watches and keys to match Companion storage", () => {
    const evmWatch = toPushWatch(SAMPLE_EVM_MARKET);
    expect(evmWatch).toEqual({
      family: "evm",
      chain: "8453",
      kind: "core",
      contract: "0xabcdef0123456789abcdef0123456789abcdef01",
      id: "42",
    });
    expect(pushWatchKey(evmWatch)).toBe("evm:8453:core:0xabcdef0123456789abcdef0123456789abcdef01:42");

    const solWatch = toPushWatch(SAMPLE_SOLANA_MARKET);
    expect(solWatch).toEqual({
      family: "solana",
      cluster: "devnet",
      program: SAMPLE_SOLANA_MARKET.program,
      kind: "order",
      market: SAMPLE_SOLANA_MARKET.market,
    });
    expect(pushWatchKey(solWatch)).toBe(
      `solana:devnet:${SAMPLE_SOLANA_MARKET.program}:${SAMPLE_SOLANA_MARKET.market}`,
    );
  });

  it("normalizes Companion base URLs", () => {
    expect(normalizeCompanionBase("https://companion.example///")).toBe("https://companion.example");
    expect(normalizeCompanionBase("  http://127.0.0.1:8787/  ")).toBe("http://127.0.0.1:8787");
    expect(normalizeCompanionBase("   ")).toBeNull();
    expect(normalizeCompanionBase(null)).toBeNull();
  });

  it("persists local market watches per Companion base and tolerates corrupt storage", () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    const watch = toPushWatch(SAMPLE_EVM_MARKET);

    expect(hasAnyLocalWatch()).toBe(false);
    expect(isMarketWatchedLocally("https://a.example", watch)).toBe(false);

    setMarketWatchedLocally("https://a.example", watch, true);
    expect(hasAnyLocalWatch()).toBe(true);
    expect(isMarketWatchedLocally("https://a.example", watch)).toBe(true);
    expect(isMarketWatchedLocally("https://b.example", watch)).toBe(false);

    setMarketWatchedLocally("https://a.example", watch, false);
    expect(hasAnyLocalWatch()).toBe(false);
    expect(storage.getItem(PUSH_WATCHES_STORAGE_KEY)).toBeNull();

    storage.setItem(PUSH_WATCHES_STORAGE_KEY, "{not-valid-json");
    expect(isMarketWatchedLocally("https://a.example", watch)).toBe(false);
  });
});

describe("detectPushSupport", () => {
  it("returns unsupported in SSR, dev builds, insecure contexts, or browsers missing PushManager", () => {
    expect(detectPushSupport()).toBe("unsupported");

    stubBrowserEnv({ nodeEnv: "development" });
    expect(detectPushSupport()).toBe("unsupported");

    stubBrowserEnv({ secureContext: false });
    expect(detectPushSupport()).toBe("unsupported");

    stubBrowserEnv({ hasPushManager: false });
    expect(detectPushSupport()).toBe("unsupported");

    stubBrowserEnv({ hasNotification: false });
    expect(detectPushSupport()).toBe("unsupported");
  });

  it("requires Home Screen installation on iOS and iPadOS before enabling push", () => {
    stubBrowserEnv({
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
      standalone: false,
    });
    expect(detectPushSupport()).toBe("ios-needs-install");

    // Once launched from the Home Screen, iOS 16.4+ exposes PushManager and becomes supported.
    stubBrowserEnv({
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
      standalone: true,
    });
    expect(detectPushSupport()).toBe("supported");
  });

  it("returns supported in production secure contexts with SW, PushManager, and Notification", () => {
    stubBrowserEnv();
    expect(detectPushSupport()).toBe("supported");
  });
});

describe("Companion Web Push handshake", () => {
  it("fetches and caches /v1/push/config and throws on HTTP failure", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ enabled: true, publicKey: VAPID_PUBLIC_KEY }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ enabled: false, publicKey: null }), { status: 200 }))
      .mockResolvedValueOnce(new Response("boom", { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);

    const first = await fetchPushConfig("https://c1.example");
    const cached = await fetchPushConfig("https://c1.example");
    expect(first).toEqual({ enabled: true, publicKey: VAPID_PUBLIC_KEY });
    expect(cached).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const disabled = await fetchPushConfig("https://c2.example");
    expect(disabled).toEqual({ enabled: false, publicKey: null });

    await expect(fetchPushConfig("https://c3.example")).rejects.toMatchObject({
      name: "PushClientError",
      code: "request-failed",
    });
  });

  it("rejects with permission-denied when Notification permission is refused", async () => {
    stubBrowserEnv({
      permission: "default",
      requestPermission: async () => "denied",
    });
    await expect(
      enableMarketNotifications({
        companionBase: "https://companion.example",
        publicKey: VAPID_PUBLIC_KEY,
        watch: toPushWatch(SAMPLE_EVM_MARKET),
        locale: "en",
      }),
    ).rejects.toMatchObject({ code: "permission-denied" });
  });

  it("subscribes, POSTs /v1/push/subscribe, and records local watch", async () => {
    const { pushManager } = stubBrowserEnv({ permission: "default" });
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const watch = toPushWatch(SAMPLE_EVM_MARKET);
    await enableMarketNotifications({
      companionBase: "https://companion.example",
      publicKey: VAPID_PUBLIC_KEY,
      watch,
      locale: "zh-CN",
    });

    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
    const subArg = pushManager.subscribe.mock.calls[0][0];
    expect(subArg.userVisibleOnly).toBe(true);
    expect(Array.from(subArg.applicationServerKey)).toEqual(Array.from(VAPID_BYTES));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://companion.example/v1/push/subscribe");
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      locale: "zh-CN",
      watch,
      subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/sub-1",
      },
    });
    expect(isMarketWatchedLocally("https://companion.example", watch)).toBe(true);
  });

  it("re-subscribes when the Companion rotates its VAPID key and surfaces companion-disabled errors", async () => {
    const staleSub = makeFakeSubscription(ROTATED_BYTES);
    const { pushManager } = stubBrowserEnv({
      permission: "granted",
      getSubscription: async () => staleSub,
    });
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ ok: false, error: "push_disabled" }), { status: 503 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const watch = toPushWatch(SAMPLE_SOLANA_MARKET);
    await expect(
      enableMarketNotifications({
        companionBase: "https://companion.example",
        publicKey: VAPID_PUBLIC_KEY,
        watch,
        locale: "en",
      }),
    ).rejects.toEqual(new PushClientError("companion-disabled"));

    expect(staleSub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
    expect(isMarketWatchedLocally("https://companion.example", watch)).toBe(false);
  });

  it("unsubscribes market watches and drops browser PushSubscription only after the last watch", async () => {
    const activeSub = makeFakeSubscription(VAPID_BYTES);
    stubBrowserEnv({
      permission: "granted",
      getSubscription: async () => activeSub,
    });
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const watchA = toPushWatch(SAMPLE_EVM_MARKET);
    const watchB = toPushWatch(SAMPLE_SOLANA_MARKET);
    setMarketWatchedLocally("https://companion.example", watchA, true);
    setMarketWatchedLocally("https://companion.example", watchB, true);

    await disableMarketNotifications({ companionBase: "https://companion.example", watch: watchA });
    expect(isMarketWatchedLocally("https://companion.example", watchA)).toBe(false);
    expect(isMarketWatchedLocally("https://companion.example", watchB)).toBe(true);
    expect(activeSub.unsubscribe).not.toHaveBeenCalled();

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://companion.example/v1/push/unsubscribe");
    expect(JSON.parse(String(init?.body))).toEqual({ endpoint: activeSub.endpoint, watch: watchA });

    await disableMarketNotifications({ companionBase: "https://companion.example", watch: watchB });
    expect(hasAnyLocalWatch()).toBe(false);
    expect(activeSub.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("reports whether the browser holds an active push subscription", async () => {
    const activeSub = makeFakeSubscription(VAPID_BYTES);
    stubBrowserEnv({ permission: "granted", getSubscription: async () => activeSub });
    expect(await hasActiveBrowserSubscription()).toBe(true);

    stubBrowserEnv({ permission: "denied", getSubscription: async () => activeSub });
    expect(await hasActiveBrowserSubscription()).toBe(false);
  });

  it("renders null during SSR for NotifyBell without shifting hook slots", () => {
    expect(renderToStaticMarkup(React.createElement(NotifyBell, { market: SAMPLE_EVM_MARKET }))).toBe("");
    expect(renderToStaticMarkup(React.createElement(NotifyBell, { market: SAMPLE_SOLANA_MARKET }))).toBe("");
  });
});
