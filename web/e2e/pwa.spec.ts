/**
 * Installable PWA shell E2E: manifest, service worker registration and
 * control, offline navigation fallback, and cross-origin bypass.
 *
 * Order of operations: this spec serves the static export in `web/out`. When
 * `out/sw.js` is missing (e.g. on CI, where the dual-stack spec restores its
 * own build snapshot afterwards) it runs `npm run build` first; set
 * `OPENBET_PWA_E2E_REBUILD=1` to force a fresh build. The base path is read
 * back from the generated worker, so both root and `NEXT_PUBLIC_BASE_PATH`
 * builds are served exactly where they expect to live.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test, type Page } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(WEB_ROOT, "out");

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

interface StaticServer {
  origin: string;
  baseUrl: string;
  basePath: string;
  /** While true every connection is reset, emulating a dropped network. */
  setOffline: (offline: boolean) => void;
  close: () => Promise<void>;
}

interface CrossOriginServer {
  origin: string;
  hits: Array<{ method: string; url: string }>;
  close: () => Promise<void>;
}

function ensureStaticExport(): void {
  const hasBuild =
    fs.existsSync(path.join(OUT_DIR, "index.html")) && fs.existsSync(path.join(OUT_DIR, "sw.js"));
  if (hasBuild && !process.env.OPENBET_PWA_E2E_REBUILD) return;
  execFileSync("npm", ["run", "build"], { cwd: WEB_ROOT, stdio: "inherit", env: process.env });
}

function readBasePathFromWorker(root: string): string {
  const source = fs.readFileSync(path.join(root, "sw.js"), "utf8");
  const match = source.match(/const BASE_PATH = ("(?:[^"\\]|\\.)*");/);
  if (!match) throw new Error("out/sw.js does not declare BASE_PATH");
  return JSON.parse(match[1]) as string;
}

function closeServer(server: http.Server, sockets: Set<Socket>): Promise<void> {
  for (const socket of sockets) socket.destroy();
  return new Promise((resolve) => server.close(() => resolve()));
}

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

async function startStaticServer(root: string, basePath: string): Promise<StaticServer> {
  let offline = false;
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    if (offline) {
      req.socket.destroy();
      return;
    }
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const decoded = decodeURIComponent(url.pathname);
      if (basePath && decoded !== basePath && !decoded.startsWith(`${basePath}/`)) {
        res.writeHead(404, { "Content-Type": "text/plain" }).end("Not Found");
        return;
      }
      const rel = path.posix.normalize(decoded.slice(basePath.length)).replace(/^\/+/, "");
      let candidate = path.resolve(root, rel);
      if (!candidate.startsWith(root)) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        candidate = path.join(candidate, "index.html");
      }
      if (!fs.existsSync(candidate)) {
        res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
        fs.createReadStream(path.join(root, "404.html")).pipe(res);
        return;
      }
      const ext = path.extname(candidate).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream",
        "Cache-Control": "no-store",
      });
      fs.createReadStream(candidate).pipe(res);
    } catch {
      res.writeHead(500).end("Internal Server Error");
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const origin = await listen(server);
  return {
    origin,
    basePath,
    baseUrl: `${origin}${basePath}/`,
    setOffline: (value) => {
      offline = value;
      if (value) for (const socket of sockets) socket.destroy();
    },
    close: () => closeServer(server, sockets),
  };
}

async function startCrossOriginServer(): Promise<CrossOriginServer> {
  const hits: CrossOriginServer["hits"] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors).end();
      return;
    }
    hits.push({ method: req.method ?? "GET", url: req.url ?? "/" });
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { ...cors, "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, method: req.method }));
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const origin = await listen(server);
  return { origin, hits, close: () => closeServer(server, sockets) };
}

function pngSize(bytes: Buffer): { width: number; height: number } {
  expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

async function waitForControl(page: Page): Promise<string> {
  const scope = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    return registration.scope;
  });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  return scope;
}

test.describe("OpenBet installable PWA shell", () => {
  test.use({ serviceWorkers: "allow" });

  let tmpDir = "";
  let site: StaticServer;
  let remote: CrossOriginServer;

  test.beforeAll(async () => {
    test.setTimeout(600_000);
    ensureStaticExport();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbet-pwa-e2e-"));
    const root = path.join(tmpDir, "out");
    fs.cpSync(OUT_DIR, root, { recursive: true });
    site = await startStaticServer(root, readBasePathFromWorker(root));
    remote = await startCrossOriginServer();
  });

  test.afterAll(async () => {
    await site?.close();
    await remote?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("serves a valid web app manifest whose icons resolve", async ({ request }) => {
    const html = await (await request.get(site.baseUrl)).text();
    expect(html).toContain(`<link rel="manifest" href="${site.basePath}/manifest.webmanifest"/>`);
    expect(html).toContain(`<link rel="apple-touch-icon" href="${site.basePath}/icons/apple-touch-icon.png"`);
    expect(html).toContain('name="theme-color"');

    const manifestUrl = `${site.baseUrl}manifest.webmanifest`;
    const response = await request.get(manifestUrl);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("application/manifest+json");
    const manifest = await response.json();
    expect(manifest).toMatchObject({
      id: "./",
      start_url: "./",
      scope: "./",
      display: "standalone",
      short_name: "OpenBet",
    });
    expect(new URL(manifest.start_url, manifestUrl).href).toBe(site.baseUrl);
    expect(new URL(manifest.scope, manifestUrl).href).toBe(site.baseUrl);

    const purposes = new Set<string>();
    for (const icon of manifest.icons as Array<{ src: string; sizes: string; type: string; purpose: string }>) {
      const iconResponse = await request.get(new URL(icon.src, manifestUrl).href);
      expect(iconResponse.status(), icon.src).toBe(200);
      expect(iconResponse.headers()["content-type"]).toBe(icon.type);
      if (icon.type === "image/png") {
        const [width, height] = icon.sizes.split("x").map(Number);
        expect(pngSize(await iconResponse.body())).toEqual({ width, height });
        purposes.add(`${icon.purpose}:${icon.sizes}`);
      }
    }
    expect(purposes).toEqual(new Set(["any:192x192", "any:512x512", "maskable:512x512"]));

    for (const shortcut of manifest.shortcuts as Array<{ url: string }>) {
      expect(new URL(shortcut.url, manifestUrl).href.startsWith(site.baseUrl)).toBe(true);
    }
  });

  test("registers the service worker under the base path and takes control", async ({ page }) => {
    await page.goto(site.baseUrl);
    const scope = await waitForControl(page);
    expect(scope).toBe(site.baseUrl);
    const scriptUrl = await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null);
    expect(scriptUrl).toBe(`${site.baseUrl}sw.js`);

    const cacheNames = await page.evaluate(() => caches.keys());
    expect(cacheNames.some((name) => name.startsWith("openbet-precache-"))).toBe(true);
    await expect(page.getByTestId("pwa-update-banner")).toHaveCount(0);
  });

  test("reloads and navigates offline from the precached shell", async ({ page, context }) => {
    await page.goto(site.baseUrl);
    await waitForControl(page);
    const title = await page.title();
    expect(title).toContain("OpenBet");

    site.setOffline(true);
    try {
      await page.reload();
      await expect(page).toHaveTitle(title);
      await expect(page.locator("main")).toBeVisible();

      await page.goto(`${site.baseUrl}?view=portfolio`);
      await expect(page).toHaveTitle(title);
      await expect(page.locator("main")).toBeVisible();

      await context.setOffline(true);
      await expect(page.getByTestId("pwa-offline-banner")).toBeVisible();
      await context.setOffline(false);
      await expect(page.getByTestId("pwa-offline-banner")).toHaveCount(0);
    } finally {
      site.setOffline(false);
      await context.setOffline(false);
    }
  });

  test("never intercepts cross-origin requests from a controlled page", async ({ page }) => {
    await page.goto(site.baseUrl);
    await waitForControl(page);

    const staticAsset = await page.evaluate(() => {
      const script = Array.from(document.scripts).find((item) => item.src.includes("/_next/static/"));
      return script?.src ?? null;
    });
    expect(staticAsset).not.toBeNull();
    const [sameOrigin] = await Promise.all([
      page.waitForResponse((response) => response.url() === staticAsset),
      page.evaluate((url) => fetch(url!).then((response) => response.status), staticAsset),
    ]);
    expect(sameOrigin.fromServiceWorker()).toBe(true);

    const getUrl = `${remote.origin}/v1/push/config?probe=get`;
    const postUrl = `${remote.origin}/rpc?probe=post`;
    const [getResponse, postResponse] = await Promise.all([
      page.waitForResponse((response) => response.url() === getUrl),
      page.waitForResponse((response) => response.url() === postUrl && response.request().method() === "POST"),
      page.evaluate(
        async ({ getUrl: g, postUrl: p }) => {
          const a = await fetch(g).then((response) => response.json());
          const b = await fetch(p, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId" }),
          }).then((response) => response.json());
          return [a, b];
        },
        { getUrl, postUrl },
      ),
    ]);
    expect(getResponse.fromServiceWorker()).toBe(false);
    expect(postResponse.fromServiceWorker()).toBe(false);
    expect(remote.hits).toEqual([
      { method: "GET", url: "/v1/push/config?probe=get" },
      { method: "POST", url: "/rpc?probe=post" },
    ]);
  });
});
