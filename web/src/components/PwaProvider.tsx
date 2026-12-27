"use client";

import { useEffect, useRef, useState } from "react";

import {
  PWA_STORAGE_KEYS,
  SKIP_WAITING_MESSAGE,
  canUseServiceWorker,
  currentPlatformHints,
  isIosSafari,
  isStandaloneDisplay,
  readStoredFlag,
  serviceWorkerScope,
  serviceWorkerUrl,
  writeStoredFlag,
} from "../lib/pwa";
import { useI18n } from "./Providers";
import { PRIMARY_BUTTON_CLASS, SMALL_BUTTON_CLASS } from "./ui";

/** Chromium-only install prompt event (not yet in lib.dom.d.ts). */
interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: string[];
  prompt: () => Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform?: string }>;
}

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

const BANNER_CARD_CLASS =
  "pointer-events-auto w-full max-w-md rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] p-4 text-sm text-[var(--fg)] shadow-[0_8px_24px_rgba(0,0,0,0.12)]";

function CloseGlyph() {
  return (
    <svg aria-hidden viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.75">
      <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
    </svg>
  );
}

function ShareGlyph() {
  return (
    <svg aria-hidden viewBox="0 0 20 20" className="inline h-4 w-4 align-text-bottom" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M10 2.5v10M6.5 6 10 2.5 13.5 6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M6 9H5a1.5 1.5 0 0 0-1.5 1.5v6A1.5 1.5 0 0 0 5 18h10a1.5 1.5 0 0 0 1.5-1.5v-6A1.5 1.5 0 0 0 15 9h-1" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Installable-PWA shell chrome: registers the generated service worker in
 * production, surfaces "new version" / install / iOS Home Screen hints, and an
 * offline banner. Renders nothing during SSR so the static export hydrates
 * without mismatches; every banner appears only after client effects run.
 */
export function PwaProvider() {
  const { dict } = useI18n();
  const [waitingWorker, setWaitingWorker] = useState<ServiceWorker | null>(null);
  const [installEvent, setInstallEvent] = useState<BeforeInstallPromptEvent | null>(null);
  const [showIosHint, setShowIosHint] = useState(false);
  const [offline, setOffline] = useState(false);
  const reloadOnControllerChange = useRef(false);

  useEffect(() => {
    if (!canUseServiceWorker()) return;
    const container = navigator.serviceWorker;
    let cancelled = false;
    let registration: ServiceWorkerRegistration | null = null;

    const trackInstalling = (worker: ServiceWorker) => {
      worker.addEventListener("statechange", () => {
        // An installed worker with an existing controller is a waiting update;
        // on first install there is no controller and nothing to announce.
        if (!cancelled && worker.state === "installed" && container.controller) {
          setWaitingWorker(worker);
        }
      });
    };
    const onUpdateFound = () => {
      if (registration?.installing) trackInstalling(registration.installing);
    };
    const onControllerChange = () => {
      // Only reload when the user accepted the update banner; the first-install
      // clients.claim() also fires controllerchange and must not reload.
      if (!reloadOnControllerChange.current) return;
      reloadOnControllerChange.current = false;
      window.location.reload();
    };
    const checkForUpdate = () => {
      registration?.update().catch(() => {});
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") checkForUpdate();
    };

    container.addEventListener("controllerchange", onControllerChange);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const interval = window.setInterval(checkForUpdate, UPDATE_CHECK_INTERVAL_MS);

    container
      .register(serviceWorkerUrl(), { scope: serviceWorkerScope(), updateViaCache: "none" })
      .then((reg) => {
        if (cancelled) return;
        registration = reg;
        if (reg.waiting && container.controller) setWaitingWorker(reg.waiting);
        if (reg.installing) trackInstalling(reg.installing);
        reg.addEventListener("updatefound", onUpdateFound);
      })
      .catch(() => {
        // Registration failures (e.g. blocked by browser policy) leave the app
        // fully functional as a regular website.
      });

    return () => {
      cancelled = true;
      container.removeEventListener("controllerchange", onControllerChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.clearInterval(interval);
      registration?.removeEventListener("updatefound", onUpdateFound);
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || readStoredFlag(PWA_STORAGE_KEYS.installDismissed)) return;
    const onBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallEvent(event as BeforeInstallPromptEvent);
    };
    const onInstalled = () => setInstallEvent(null);
    window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  useEffect(() => {
    const hints = currentPlatformHints();
    if (!hints || !isIosSafari(hints) || isStandaloneDisplay()) return;
    if (readStoredFlag(PWA_STORAGE_KEYS.iosHintDismissed)) return;
    setShowIosHint(true);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = () => setOffline(navigator.onLine === false);
    sync();
    window.addEventListener("online", sync);
    window.addEventListener("offline", sync);
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", sync);
    };
  }, []);

  const applyUpdate = () => {
    if (!waitingWorker) return;
    reloadOnControllerChange.current = true;
    waitingWorker.postMessage(SKIP_WAITING_MESSAGE);
    setWaitingWorker(null);
  };

  const promptInstall = async () => {
    const event = installEvent;
    if (!event) return;
    setInstallEvent(null);
    try {
      await event.prompt();
      const choice = await event.userChoice;
      if (choice.outcome === "dismissed") writeStoredFlag(PWA_STORAGE_KEYS.installDismissed);
    } catch {
      // The prompt can only be used once; a stale event simply disappears.
    }
  };

  const dismissInstall = () => {
    writeStoredFlag(PWA_STORAGE_KEYS.installDismissed);
    setInstallEvent(null);
  };

  const dismissIosHint = () => {
    writeStoredFlag(PWA_STORAGE_KEYS.iosHintDismissed);
    setShowIosHint(false);
  };

  const hasBottomBanner = Boolean(waitingWorker || installEvent || showIosHint);

  return (
    <>
      {offline ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="pwa-offline-banner"
          className="fixed inset-x-0 top-0 z-[70] border-b border-[var(--warn-border)] bg-[var(--surface-elevated)] text-[var(--fg)] shadow-[0_1px_3px_rgba(0,0,0,0.08)]"
          style={{
            paddingTop: "env(safe-area-inset-top)",
            paddingLeft: "env(safe-area-inset-left)",
            paddingRight: "env(safe-area-inset-right)",
          }}
        >
          <div className="mx-auto flex max-w-7xl items-start gap-2 px-4 py-2 text-xs sm:px-6">
            <span aria-hidden className="mt-1 h-2 w-2 shrink-0 rounded-full bg-[var(--warn)]" />
            <p className="leading-relaxed">
              <span className="font-semibold">{dict.pwa.offlineTitle}</span>{" "}
              <span className="text-[var(--muted)]">{dict.pwa.offlineDescription}</span>
            </p>
          </div>
        </div>
      ) : null}

      {hasBottomBanner ? (
        <div
          className="pointer-events-none fixed inset-x-0 bottom-0 z-[70] flex flex-col items-center gap-2 px-4 sm:items-start sm:px-6"
          style={{
            paddingBottom: "calc(env(safe-area-inset-bottom) + 1rem)",
            paddingLeft: "max(1rem, env(safe-area-inset-left))",
            paddingRight: "max(1rem, env(safe-area-inset-right))",
          }}
        >
          {waitingWorker ? (
            <div role="status" aria-live="polite" data-testid="pwa-update-banner" className={BANNER_CARD_CLASS}>
              <div className="flex items-center justify-between gap-3">
                <p className="font-medium">{dict.pwa.updateAvailable}</p>
                <button type="button" onClick={applyUpdate} className={`${PRIMARY_BUTTON_CLASS} shrink-0 px-3 py-1.5`}>
                  {dict.pwa.updateAction}
                </button>
              </div>
            </div>
          ) : null}

          {installEvent ? (
            <div role="dialog" aria-label={dict.pwa.installTitle} data-testid="pwa-install-banner" className={BANNER_CARD_CLASS}>
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="font-semibold">{dict.pwa.installTitle}</p>
                  <p className="text-xs leading-relaxed text-[var(--muted)]">{dict.pwa.installDescription}</p>
                </div>
                <button type="button" onClick={dismissInstall} aria-label={dict.pwa.dismiss} className={SMALL_BUTTON_CLASS}>
                  <CloseGlyph />
                </button>
              </div>
              <button type="button" onClick={promptInstall} className={`${PRIMARY_BUTTON_CLASS} mt-3 w-full py-2`}>
                {dict.pwa.installAction}
              </button>
            </div>
          ) : null}

          {showIosHint && !installEvent ? (
            <div role="dialog" aria-label={dict.pwa.iosHintTitle} data-testid="pwa-ios-hint" className={BANNER_CARD_CLASS}>
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="font-semibold">{dict.pwa.iosHintTitle}</p>
                  <p className="text-xs leading-relaxed text-[var(--muted)]">
                    <ShareGlyph /> {dict.pwa.iosHintBody}
                  </p>
                </div>
                <button type="button" onClick={dismissIosHint} aria-label={dict.pwa.dismiss} className={SMALL_BUTTON_CLASS}>
                  <CloseGlyph />
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
