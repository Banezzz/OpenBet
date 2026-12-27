"use client";

import { useEffect, useReducer } from "react";

import type { MarketRef, SolanaMarketRef } from "../lib/links";
import {
  PushClientError,
  detectPushSupport,
  disableMarketNotifications,
  enableMarketNotifications,
  fetchPushConfig,
  hasActiveBrowserSubscription,
  isMarketWatchedLocally,
  normalizeCompanionBase,
  pushWatchKey,
  setMarketWatchedLocally,
  toPushWatch,
  type PushSupport,
} from "../lib/push-client";
import { useI18n } from "./Providers";
import { useRuntimeEndpoints } from "./runtime-settings";
import { SMALL_BUTTON_CLASS } from "./ui";

type CompanionPushState = "unknown" | "enabled" | "disabled" | "missing";
type NoticeKey =
  | "enabledNotice"
  | "disabledNotice"
  | "unsupported"
  | "iosInstallFirst"
  | "permissionDenied"
  | "companionDisabled"
  | "noCompanion"
  | "noServiceWorker"
  | "failed";

interface BellState {
  /** False during SSR and the first client render: nothing is rendered. */
  mounted: boolean;
  support: PushSupport;
  companion: CompanionPushState;
  publicKey: string | null;
  watching: boolean;
  busy: boolean;
  notice: NoticeKey | null;
}

type BellAction =
  | { type: "mounted"; support: PushSupport; watching: boolean; companion: CompanionPushState }
  | { type: "config"; enabled: boolean; publicKey: string | null }
  | { type: "watching"; watching: boolean }
  | { type: "busy" }
  | { type: "done"; watching: boolean; notice: NoticeKey | null }
  | { type: "notice"; notice: NoticeKey | null };

const INITIAL_STATE: BellState = {
  mounted: false,
  support: "unsupported",
  companion: "unknown",
  publicKey: null,
  watching: false,
  busy: false,
  notice: null,
};

function reducer(state: BellState, action: BellAction): BellState {
  switch (action.type) {
    case "mounted":
      return { ...state, mounted: true, support: action.support, watching: action.watching, companion: action.companion };
    case "config":
      return { ...state, companion: action.enabled ? "enabled" : "disabled", publicKey: action.publicKey };
    case "watching":
      return { ...state, watching: action.watching };
    case "busy":
      return { ...state, busy: true, notice: null };
    case "done":
      return { ...state, busy: false, watching: action.watching, notice: action.notice };
    case "notice":
      return { ...state, notice: action.notice };
    default:
      return state;
  }
}

function noticeForError(error: unknown): NoticeKey {
  if (error instanceof PushClientError) {
    if (error.code === "permission-denied") return "permissionDenied";
    if (error.code === "companion-disabled") return "companionDisabled";
    if (error.code === "no-service-worker") return "noServiceWorker";
    if (error.code === "unsupported") return "unsupported";
  }
  return "failed";
}

function BellGlyph({ active }: { active: boolean }) {
  return (
    <svg aria-hidden viewBox="0 0 20 20" className="h-3.5 w-3.5" fill={active ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.6">
      <path d="M10 2.75a4.75 4.75 0 0 0-4.75 4.75v2.4c0 .6-.2 1.2-.57 1.67L3.5 13.1v.9h13v-.9l-1.18-1.53a2.75 2.75 0 0 1-.57-1.67V7.5A4.75 4.75 0 0 0 10 2.75Z" strokeLinejoin="round" />
      <path d="M8 16a2 2 0 0 0 4 0" strokeLinecap="round" fill="none" />
    </svg>
  );
}

/**
 * Per-market Web Push toggle backed by the Companion. Uses a reducer instead
 * of `useState`/`useRef` so mounting it inside existing detail views never
 * shifts their positional state slots (SSR tests rely on that ordering).
 */
export function NotifyBell({ market }: { market: MarketRef | SolanaMarketRef }) {
  const { dict, locale } = useI18n();
  const { companionUrl } = useRuntimeEndpoints();
  const companionBase = normalizeCompanionBase(companionUrl);
  const watch = toPushWatch(market);
  const watchKey = pushWatchKey(watch);
  const [state, dispatch] = useReducer(reducer, INITIAL_STATE);

  useEffect(() => {
    const support = detectPushSupport();
    const locallyWatched = companionBase ? isMarketWatchedLocally(companionBase, toPushWatch(market)) : false;
    dispatch({
      type: "mounted",
      support,
      watching: locallyWatched && support === "supported",
      companion: companionBase ? "unknown" : "missing",
    });
    if (!companionBase || support !== "supported") return;
    const controller = new AbortController();
    let cancelled = false;
    fetchPushConfig(companionBase, controller.signal)
      .then((config) => {
        if (!cancelled) dispatch({ type: "config", enabled: config.enabled, publicKey: config.publicKey });
      })
      .catch(() => {
        if (!cancelled) dispatch({ type: "config", enabled: false, publicKey: null });
      });
    if (locallyWatched) {
      // The browser may have dropped the subscription (cleared site data,
      // revoked permission); reflect that instead of a stale "on" state.
      hasActiveBrowserSubscription().then((active) => {
        if (cancelled || active) return;
        setMarketWatchedLocally(companionBase, toPushWatch(market), false);
        dispatch({ type: "watching", watching: false });
      });
    }
    return () => {
      cancelled = true;
      controller.abort();
    };
    // `market` is identified by `watchKey`; re-run only when the market changes.
  }, [companionBase, watchKey]);

  useEffect(() => {
    if (state.notice !== "enabledNotice" && state.notice !== "disabledNotice") return;
    const timer = window.setTimeout(() => dispatch({ type: "notice", notice: null }), 4000);
    return () => window.clearTimeout(timer);
  }, [state.notice]);

  if (!state.mounted) return null;

  /** Why enabling cannot proceed right now, or null when it can. */
  const blocker = (): NoticeKey | null => {
    if (state.watching) return null;
    if (state.support === "ios-needs-install") return "iosInstallFirst";
    if (state.support !== "supported") return "unsupported";
    if (!companionBase || state.companion === "missing") return "noCompanion";
    if (state.companion !== "enabled" || !state.publicKey) return "companionDisabled";
    if (typeof Notification !== "undefined" && Notification.permission === "denied") return "permissionDenied";
    return null;
  };

  const onClick = async () => {
    if (state.busy) return;
    const blocked = blocker();
    if (blocked) {
      // A second click on the same explanation dismisses it.
      dispatch({ type: "notice", notice: state.notice === blocked ? null : blocked });
      return;
    }
    if (!companionBase) return;
    dispatch({ type: "busy" });
    try {
      if (state.watching) {
        await disableMarketNotifications({ companionBase, watch });
        dispatch({ type: "done", watching: false, notice: "disabledNotice" });
      } else {
        await enableMarketNotifications({ companionBase, publicKey: state.publicKey!, watch, locale });
        dispatch({ type: "done", watching: true, notice: "enabledNotice" });
      }
    } catch (error) {
      dispatch({ type: "done", watching: state.watching, notice: noticeForError(error) });
    }
  };

  const unavailable =
    state.support !== "supported" || state.companion === "missing" || state.companion === "disabled";
  const label = state.watching ? dict.push.enabled : dict.push.enable;
  const activeClass = state.watching
    ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)] hover:bg-[var(--accent)] hover:opacity-90"
    : unavailable
      ? "text-[var(--muted)]"
      : "";

  return (
    <span className="relative inline-flex" data-testid="notify-bell">
      <button
        type="button"
        onClick={onClick}
        disabled={state.busy}
        aria-pressed={state.watching}
        aria-label={state.watching ? dict.push.disableAria : dict.push.enableAria}
        title={state.watching ? dict.push.disableAria : dict.push.enableAria}
        className={`${SMALL_BUTTON_CLASS} ${activeClass}`}
      >
        <BellGlyph active={state.watching} />
        <span>{state.busy ? dict.push.working : label}</span>
      </button>
      {state.notice ? (
        <span
          role="status"
          aria-live="polite"
          className="absolute right-0 top-full z-30 mt-2 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] p-3 text-xs leading-relaxed text-[var(--fg)] shadow-[0_8px_24px_rgba(0,0,0,0.12)]"
        >
          {dict.push[state.notice]}
        </span>
      ) : null}
    </span>
  );
}
