import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildServiceWorker,
  collectPrecacheEntries,
  normalizeBasePath,
  renderServiceWorker,
  // @ts-ignore -- plain ESM Node build script without declarations.
} from "../../scripts/build-sw.mjs";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeFile(root: string, relative: string, contents: string) {
  const absolute = path.join(root, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, contents);
}

function makeFakeExport() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openbet-build-sw-"));
  tempDirs.push(root);
  const outDir = path.join(root, "out");
  const nextDir = path.join(root, ".next");
  writeFile(outDir, "index.html", "<!doctype html><title>OpenBet</title>");
  writeFile(outDir, "404.html", "<!doctype html><title>404</title>");
  writeFile(outDir, "index.txt", "rsc payload");
  writeFile(outDir, "manifest.webmanifest", "{}");
  writeFile(outDir, "icon.svg", "<svg/>");
  writeFile(outDir, "favicon.ico", "ico");
  writeFile(outDir, ".nojekyll", "");
  writeFile(outDir, "icons/icon-192.png", "png");
  writeFile(outDir, "_next/static/chunks/app-123.js", "console.log(1)");
  writeFile(outDir, "_next/static/chunks/app-123.js.map", "{}");
  writeFile(outDir, "_next/static/css/app-456.css", "body{}");
  writeFile(outDir, "_next/static/BUILD/_buildManifest.js", "self.__BUILD_MANIFEST={}");
  writeFile(outDir, "sw.js", "// stale worker");
  writeFile(nextDir, "BUILD_ID", "BUILD\n");
  return { outDir, nextDir };
}

/* -------------------------------------------------------------------------- */
/* Minimal service worker runtime harness                                     */
/* -------------------------------------------------------------------------- */

type Listener = (event: any) => void;

function createCacheStorage() {
  const stores = new Map<string, Map<string, Response>>();
  const keyOf = (input: any, ignoreSearch = false) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (ignoreSearch) url.search = "";
    return url.href;
  };
  const open = async (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name)!;
    return {
      addAll: async (requests: any[]) => {
        for (const request of requests) store.set(keyOf(request), new Response(`cached:${keyOf(request)}`));
      },
      put: async (request: any, response: Response) => {
        store.set(keyOf(request), response);
      },
      match: async (request: any, options: { ignoreSearch?: boolean } = {}) => {
        if (options.ignoreSearch) {
          const wanted = keyOf(request, true);
          for (const [key, value] of store) {
            const candidate = new URL(key);
            candidate.search = "";
            if (candidate.href === wanted) return value.clone();
          }
          return undefined;
        }
        return store.get(keyOf(request))?.clone();
      },
    };
  };
  return {
    stores,
    open,
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async (request: any, options: { ignoreSearch?: boolean } = {}) => {
      for (const name of stores.keys()) {
        const hit = await (await open(name)).match(request, options);
        if (hit) return hit;
      }
      return undefined;
    },
  };
}

function loadWorker(source: string, { scope, online = true }: { scope: string; online?: boolean }) {
  const listeners = new Map<string, Listener[]>();
  const shown: Array<{ title: string; options: any }> = [];
  const opened: string[] = [];
  const fetchLog: string[] = [];
  const caches = createCacheStorage();
  const state = { online, skipWaitingCalls: 0, claimCalls: 0, windows: [] as any[] };
  const scopeUrl = new URL(scope);
  const self: any = {
    location: { origin: scopeUrl.origin },
    registration: {
      scope,
      navigationPreload: null,
      showNotification: async (title: string, options: any) => {
        shown.push({ title, options });
      },
    },
    clients: {
      claim: async () => {
        state.claimCalls += 1;
      },
      matchAll: async () => state.windows,
      openWindow: async (url: string) => {
        opened.push(url);
        return null;
      },
    },
    skipWaiting: () => {
      state.skipWaitingCalls += 1;
    },
    addEventListener: (type: string, listener: Listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
  };
  const context = vm.createContext({
    self,
    caches,
    URL,
    Request,
    Response,
    Set,
    Promise,
    fetch: async (input: any) => {
      const url = typeof input === "string" ? input : input.url;
      fetchLog.push(url);
      if (!state.online) throw new TypeError("Failed to fetch");
      return new Response(`network:${url}`, { status: 200 });
    },
  });
  vm.runInContext(source, context);

  async function dispatch(type: string, event: any) {
    const pending: Promise<unknown>[] = [];
    let responded: Promise<Response> | null = null;
    const fullEvent = {
      ...event,
      waitUntil: (promise: Promise<unknown>) => pending.push(promise),
      respondWith: (promise: Promise<Response>) => {
        responded = Promise.resolve(promise);
      },
    };
    for (const listener of listeners.get(type) ?? []) listener(fullEvent);
    await Promise.all(pending);
    return responded as Promise<Response> | null;
  }

  function fetchEvent(url: string, init: { method?: string; mode?: string } = {}) {
    return dispatch("fetch", {
      request: { url, method: init.method ?? "GET", mode: init.mode ?? "cors", headers: new Headers() },
      preloadResponse: Promise.resolve(undefined),
    });
  }

  return { self, state, caches, shown, opened, fetchLog, dispatch, fetchEvent };
}

describe("build-sw generator", () => {
  it("scans the export shell and _next/static while skipping maps, RSC payloads, and sw.js", () => {
    const { outDir } = makeFakeExport();
    expect(collectPrecacheEntries(outDir)).toEqual([
      "404.html",
      "_next/static/BUILD/_buildManifest.js",
      "_next/static/chunks/app-123.js",
      "_next/static/css/app-456.css",
      "favicon.ico",
      "icon.svg",
      "icons/icon-192.png",
      "index.html",
      "manifest.webmanifest",
    ]);
  });

  it("fails fast when index.html is missing", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openbet-build-sw-empty-"));
    tempDirs.push(root);
    expect(() => collectPrecacheEntries(root)).toThrow(/index\.html is missing/);
  });

  it("writes out/sw.js with a deterministic content-hash version that changes with content", () => {
    const { outDir, nextDir } = makeFakeExport();
    const first = buildServiceWorker({ outDir, nextDir, basePath: "" });
    const second = buildServiceWorker({ outDir, nextDir, basePath: "" });
    expect(first.version).toMatch(/^[0-9a-f]{16}$/);
    expect(second.version).toBe(first.version);
    const source = fs.readFileSync(path.join(outDir, "sw.js"), "utf8");
    expect(source).toContain(`const VERSION = "${first.version}";`);
    expect(source).toContain('"_next/static/chunks/app-123.js"');
    expect(source).not.toContain("app-123.js.map");
    expect(source).not.toContain('"sw.js"');
    expect(fs.readdirSync(outDir).some((name) => name.endsWith(".tmp"))).toBe(false);

    writeFile(outDir, "_next/static/chunks/app-123.js", "console.log(2)");
    const contentChanged = buildServiceWorker({ outDir, nextDir, basePath: "" }).version;
    expect(contentChanged).not.toBe(first.version);
    fs.writeFileSync(path.join(nextDir, "BUILD_ID"), "OTHER");
    expect(buildServiceWorker({ outDir, nextDir, basePath: "" }).version).not.toBe(contentChanged);
  });

  it("embeds a normalized basePath and rejects unsafe values", () => {
    const { outDir, nextDir } = makeFakeExport();
    expect(buildServiceWorker({ outDir, nextDir, basePath: "/OpenBet/" }).basePath).toBe("/OpenBet");
    expect(fs.readFileSync(path.join(outDir, "sw.js"), "utf8")).toContain('const BASE_PATH = "/OpenBet";');
    expect(normalizeBasePath(undefined)).toBe("");
    expect(() => normalizeBasePath('/x"; alert(1); "')).toThrow(/Invalid NEXT_PUBLIC_BASE_PATH/);
  });

  it("only calls skipWaiting from the SKIP_WAITING message handler", () => {
    const source = renderServiceWorker({ version: "v", basePath: "", precache: ["index.html"] });
    expect(source.match(/skipWaiting\(\)/g)).toHaveLength(1);
    expect(() => new vm.Script(source)).not.toThrow();
  });
});

describe("generated service worker runtime", () => {
  const scope = "https://app.example/OpenBet/";
  const precache = ["index.html", "404.html", "manifest.webmanifest", "_next/static/chunks/a.js"];
  const source = renderServiceWorker({ version: "test", basePath: "/OpenBet", precache });

  it("precaches scope-relative URLs on install and purges stale caches on activate", async () => {
    const sw = loadWorker(source, { scope });
    await sw.caches.open("openbet-precache-old");
    await sw.caches.open("unrelated-cache");
    await sw.dispatch("install", {});
    const precached = [...sw.caches.stores.get("openbet-precache-test")!.keys()];
    expect(precached).toContain("https://app.example/OpenBet/index.html");
    expect(precached).toContain("https://app.example/OpenBet/_next/static/chunks/a.js");
    expect(sw.state.skipWaitingCalls).toBe(0);
    await sw.dispatch("activate", {});
    expect(await sw.caches.keys()).toEqual(["unrelated-cache", "openbet-precache-test"]);
    expect(sw.state.claimCalls).toBe(1);
  });

  it("waits for an explicit SKIP_WAITING message", async () => {
    const sw = loadWorker(source, { scope });
    await sw.dispatch("message", { data: { type: "OTHER" } });
    expect(sw.state.skipWaitingCalls).toBe(0);
    await sw.dispatch("message", { data: { type: "SKIP_WAITING" } });
    expect(sw.state.skipWaitingCalls).toBe(1);
  });

  it("never intercepts cross-origin, out-of-scope, or non-GET requests", async () => {
    const sw = loadWorker(source, { scope });
    expect(await sw.fetchEvent("https://rpc.example/v1/eth")).toBeNull();
    expect(await sw.fetchEvent("https://companion.example/v1/push/config")).toBeNull();
    expect(await sw.fetchEvent("https://app.example/other-app/index.html")).toBeNull();
    expect(await sw.fetchEvent("https://app.example/OpenBet/_next/static/chunks/a.js", { method: "POST" })).toBeNull();
    expect(await sw.fetchEvent("https://app.example/OpenBet/index.txt?_rsc=1")).toBeNull();
    expect(sw.fetchLog).toEqual([]);
  });

  it("serves navigations network-first and falls back to the cached shell ignoring the query", async () => {
    const sw = loadWorker(source, { scope });
    await sw.dispatch("install", {});
    const online = await sw.fetchEvent(`${scope}?view=portfolio`, { mode: "navigate" });
    expect(await (await online!).text()).toBe(`network:${scope}?view=portfolio`);

    sw.state.online = false;
    const offline = await sw.fetchEvent(`${scope}?family=solana&view=order`, { mode: "navigate" });
    expect(await (await offline!).text()).toBe(`cached:${scope}index.html`);
    const offline404 = await sw.fetchEvent(`${scope}404.html?x=1`, { mode: "navigate" });
    expect(await (await offline404!).text()).toBe(`cached:${scope}404.html`);
  });

  it("serves _next/static cache-first and runtime-caches misses", async () => {
    const sw = loadWorker(source, { scope });
    await sw.dispatch("install", {});
    const hit = await sw.fetchEvent(`${scope}_next/static/chunks/a.js`);
    expect(await (await hit!).text()).toBe(`cached:${scope}_next/static/chunks/a.js`);
    const miss = await sw.fetchEvent(`${scope}_next/static/chunks/lazy.js`);
    expect(await (await miss!).text()).toBe(`network:${scope}_next/static/chunks/lazy.js`);
    expect([...sw.caches.stores.get("openbet-runtime-test")!.keys()]).toEqual([
      `${scope}_next/static/chunks/lazy.js`,
    ]);
  });

  it("shows push notifications and keeps click targets inside the scope", async () => {
    const sw = loadWorker(source, { scope });
    await sw.dispatch("push", {
      data: {
        json: () => ({ title: "Market resolved", body: "Claim now", url: "https://evil.example/", tag: "openbet:m" }),
        text: () => "",
      },
    });
    expect(sw.shown[0]).toMatchObject({
      title: "Market resolved",
      options: {
        body: "Claim now",
        tag: "openbet:m",
        icon: `${scope}icons/icon-192.png`,
        badge: `${scope}icons/badge-96.png`,
        data: { url: scope },
      },
    });

    const navigated: string[] = [];
    sw.state.windows = [
      { url: "https://app.example/elsewhere/", focus: async () => ({ navigate: async () => {} }) },
      {
        url: `${scope}?view=portfolio`,
        focus: async function () {
          return { navigate: async (target: string) => navigated.push(target) };
        },
      },
    ];
    const target = `${scope}?chain=1&kind=core&contract=0x1&id=2`;
    await sw.dispatch("notificationclick", { notification: { close: () => {}, data: { url: target } } });
    expect(navigated).toEqual([target]);
    expect(sw.opened).toEqual([]);

    sw.state.windows = [];
    await sw.dispatch("notificationclick", { notification: { close: () => {}, data: { url: "javascript:alert(1)" } } });
    expect(sw.opened).toEqual([scope]);
  });
});
