/**
 * Browser side of Companion Web Push: capability detection, the VAPID
 * subscription handshake, and per-market watch persistence. The Companion
 * never learns anything beyond the push endpoint, its keys, the UI locale,
 * and the watched market references.
 */

import type { MarketKind, MarketRef, SolanaMarketRef } from "./links";
import { canUseServiceWorker, currentPlatformHints, isIosDevice, isStandaloneDisplay } from "./pwa";

export interface EvmPushWatch {
  family: "evm";
  chain: string;
  kind: MarketKind;
  contract: string;
  id: string;
}

export interface SolanaPushWatch {
  family: "solana";
  cluster: string;
  program: string;
  kind: MarketKind;
  market: string;
}

export type PushWatch = EvmPushWatch | SolanaPushWatch;

export type PushSupport = "supported" | "unsupported" | "ios-needs-install";

export interface PushConfig {
  enabled: boolean;
  publicKey: string | null;
}

export const PUSH_WATCHES_STORAGE_KEY = "openbet.push.watches.v1";
const SERVICE_WORKER_READY_TIMEOUT_MS = 8_000;
const CONFIG_CACHE_TTL_MS = 5 * 60 * 1000;

export class PushClientError extends Error {
  constructor(
    readonly code:
      | "unsupported"
      | "permission-denied"
      | "companion-disabled"
      | "no-service-worker"
      | "request-failed",
    message?: string,
  ) {
    super(message ?? code);
    this.name = "PushClientError";
  }
}

export function toPushWatch(market: MarketRef | SolanaMarketRef): PushWatch {
  if ("family" in market && market.family === "solana") {
    return {
      family: "solana",
      cluster: market.cluster,
      program: market.program,
      kind: market.kind,
      market: market.market,
    };
  }
  const evm = market as MarketRef;
  return {
    family: "evm",
    chain: String(evm.chainId),
    kind: evm.kind,
    contract: evm.contract.toLowerCase(),
    id: evm.id.toString(),
  };
}

/** Mirrors the Companion's storage key so local state and server watches line up. */
export function pushWatchKey(watch: PushWatch): string {
  return watch.family === "evm"
    ? `evm:${watch.chain}:${watch.kind}:${watch.contract.toLowerCase()}:${watch.id}`
    : `solana:${watch.cluster}:${watch.program}:${watch.market}`;
}

export function normalizeCompanionBase(url: string | null | undefined): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim().replace(/\/+$/, "");
  return trimmed ? trimmed : null;
}

export function urlBase64ToUint8Array(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const view = new Uint8Array(a);
  if (view.length !== b.length) return false;
  return view.every((byte, index) => byte === b[index]);
}

export function detectPushSupport(): PushSupport {
  if (typeof window === "undefined") return "unsupported";
  const hints = currentPlatformHints();
  // iOS/iPadOS 16.4+ exposes Web Push only to Home Screen web apps.
  if (hints && isIosDevice(hints) && !isStandaloneDisplay()) return "ios-needs-install";
  if (!canUseServiceWorker()) return "unsupported";
  if (!("PushManager" in window) || !("Notification" in window)) return "unsupported";
  return "supported";
}

/* -------------------------------------------------------------------------- */
/* Local watch persistence                                                    */
/* -------------------------------------------------------------------------- */

function readWatchMap(): Record<string, 1> {
  try {
    const raw = localStorage.getItem(PUSH_WATCHES_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, 1> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === 1) result[key] = 1;
    }
    return result;
  } catch {
    return {};
  }
}

function writeWatchMap(map: Record<string, 1>): void {
  try {
    if (Object.keys(map).length === 0) localStorage.removeItem(PUSH_WATCHES_STORAGE_KEY);
    else localStorage.setItem(PUSH_WATCHES_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Storage unavailable: the bell falls back to "off" on the next visit.
  }
}

function storageKey(companionBase: string, watch: PushWatch): string {
  return `${companionBase}|${pushWatchKey(watch)}`;
}

export function isMarketWatchedLocally(companionBase: string, watch: PushWatch): boolean {
  return readWatchMap()[storageKey(companionBase, watch)] === 1;
}

export function setMarketWatchedLocally(companionBase: string, watch: PushWatch, watched: boolean): void {
  const map = readWatchMap();
  const key = storageKey(companionBase, watch);
  if (watched) map[key] = 1;
  else delete map[key];
  writeWatchMap(map);
}

export function hasAnyLocalWatch(): boolean {
  return Object.keys(readWatchMap()).length > 0;
}

/* -------------------------------------------------------------------------- */
/* Companion + Push API handshake                                             */
/* -------------------------------------------------------------------------- */

const configCache = new Map<string, { at: number; config: PushConfig }>();

export function clearPushConfigCache(): void {
  configCache.clear();
}

export async function fetchPushConfig(companionBase: string, signal?: AbortSignal): Promise<PushConfig> {
  const cached = configCache.get(companionBase);
  if (cached && Date.now() - cached.at < CONFIG_CACHE_TTL_MS) return cached.config;
  const response = await fetch(`${companionBase}/v1/push/config`, { signal, cache: "no-store" });
  if (!response.ok) throw new PushClientError("request-failed", `push config HTTP ${response.status}`);
  const body = (await response.json()) as Partial<PushConfig>;
  const config: PushConfig = {
    enabled: body.enabled === true && typeof body.publicKey === "string" && body.publicKey.length > 0,
    publicKey: typeof body.publicKey === "string" ? body.publicKey : null,
  };
  configCache.set(companionBase, { at: Date.now(), config });
  return config;
}

async function serviceWorkerRegistration(): Promise<ServiceWorkerRegistration> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PushClientError("no-service-worker")), SERVICE_WORKER_READY_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function postJson(url: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let payload: Record<string, unknown> = {};
  try {
    payload = (await response.json()) as Record<string, unknown>;
  } catch {
    payload = {};
  }
  if (!response.ok) {
    if (payload.error === "push_disabled") throw new PushClientError("companion-disabled");
    throw new PushClientError("request-failed", String(payload.error ?? `HTTP ${response.status}`));
  }
  return payload;
}

/**
 * Must be invoked from a user gesture: the permission prompt is the first
 * awaited step so Safari still treats it as user-initiated.
 */
export async function enableMarketNotifications(params: {
  companionBase: string;
  publicKey: string;
  watch: PushWatch;
  locale: string;
}): Promise<void> {
  if (detectPushSupport() !== "supported") throw new PushClientError("unsupported");
  let permission = Notification.permission;
  if (permission === "default") permission = await Notification.requestPermission();
  if (permission !== "granted") throw new PushClientError("permission-denied");

  const registration = await serviceWorkerRegistration();
  const applicationServerKey = urlBase64ToUint8Array(params.publicKey);
  let subscription = await registration.pushManager.getSubscription();
  if (subscription && !sameBytes(subscription.options?.applicationServerKey, applicationServerKey)) {
    // The Companion rotated its VAPID keys; re-subscribe with the new key.
    await subscription.unsubscribe().catch(() => false);
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });

  await postJson(`${params.companionBase}/v1/push/subscribe`, {
    subscription: subscription.toJSON(),
    locale: params.locale,
    watch: params.watch,
  });
  setMarketWatchedLocally(params.companionBase, params.watch, true);
}

export async function disableMarketNotifications(params: {
  companionBase: string;
  watch: PushWatch;
}): Promise<void> {
  setMarketWatchedLocally(params.companionBase, params.watch, false);
  if (detectPushSupport() !== "supported") return;
  const registration = await serviceWorkerRegistration();
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return;
  await postJson(`${params.companionBase}/v1/push/unsubscribe`, {
    endpoint: subscription.endpoint,
    watch: params.watch,
  });
  // Drop the browser subscription once no market on any Companion is watched.
  if (!hasAnyLocalWatch()) await subscription.unsubscribe().catch(() => false);
}

/** True when this device still holds a push subscription and permission. */
export async function hasActiveBrowserSubscription(): Promise<boolean> {
  if (detectPushSupport() !== "supported" || Notification.permission !== "granted") return false;
  try {
    const registration = await serviceWorkerRegistration();
    return (await registration.pushManager.getSubscription()) !== null;
  } catch {
    return false;
  }
}
