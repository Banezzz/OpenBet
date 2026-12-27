/**
 * Shared helpers for the installable PWA shell (service worker registration,
 * platform detection, and persisted one-time hints). Pure functions take their
 * inputs explicitly so they stay unit-testable outside a browser.
 */

/** Static-export base path without a trailing slash ("" or e.g. "/OpenBet"). */
export const PWA_BASE_PATH = (process.env.NEXT_PUBLIC_BASE_PATH ?? "").replace(/\/+$/, "");

export const PWA_STORAGE_KEYS = {
  installDismissed: "openbet.pwa.installDismissed.v1",
  iosHintDismissed: "openbet.pwa.iosHintDismissed.v1",
} as const;

export const SKIP_WAITING_MESSAGE = { type: "SKIP_WAITING" } as const;

export function serviceWorkerUrl(basePath: string = PWA_BASE_PATH): string {
  return `${basePath}/sw.js`;
}

export function serviceWorkerScope(basePath: string = PWA_BASE_PATH): string {
  return `${basePath}/`;
}

/**
 * The service worker is only registered from production builds served over a
 * secure context (HTTPS or localhost) in browsers that implement it. Dev
 * builds never register it, so HMR and local debugging stay cache-free.
 */
export function canUseServiceWorker(): boolean {
  if (process.env.NODE_ENV !== "production") return false;
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (!window.isSecureContext) return false;
  return "serviceWorker" in navigator;
}

export interface PlatformHints {
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
}

/** iPhone, iPod, and iPad (including iPadOS that reports a desktop Mac UA). */
export function isIosDevice({ userAgent, platform = "", maxTouchPoints = 0 }: PlatformHints): boolean {
  if (/iPad|iPhone|iPod/.test(userAgent)) return true;
  return platform === "MacIntel" && maxTouchPoints > 1;
}

/**
 * Mobile Safari proper. Third-party iOS browsers (Chrome, Firefox, Edge, Opera)
 * share WebKit but expose "Add to Home Screen" differently, so the hint only
 * targets Safari.
 */
export function isIosSafari(hints: PlatformHints): boolean {
  if (!isIosDevice(hints)) return false;
  const ua = hints.userAgent;
  if (/CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|GSA\/|YaBrowser|DuckDuckGo/i.test(ua)) return false;
  return /Safari\//.test(ua) || /Version\/[\d.]+.*Mobile/.test(ua);
}

/** True when the document runs as an installed app (any platform). */
export function isStandaloneDisplay(): boolean {
  if (typeof window === "undefined") return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  try {
    return (
      window.matchMedia("(display-mode: standalone)").matches ||
      window.matchMedia("(display-mode: fullscreen)").matches ||
      window.matchMedia("(display-mode: minimal-ui)").matches
    );
  } catch {
    return false;
  }
}

export function currentPlatformHints(): PlatformHints | null {
  if (typeof navigator === "undefined") return null;
  return {
    userAgent: navigator.userAgent ?? "",
    platform: navigator.platform ?? "",
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
  };
}

export function readStoredFlag(key: string): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function writeStoredFlag(key: string): void {
  try {
    localStorage.setItem(key, "1");
  } catch {
    // Private mode or storage quota: the hint simply reappears next visit.
  }
}
