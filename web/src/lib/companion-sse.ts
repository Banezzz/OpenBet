export type CompanionSseStatus =
  | "connected"
  | "reconnecting"
  | "polling-fallback"
  | "disabled";

export type CompanionEventType =
  | "connected"
  | "market.updated"
  | "proposal.updated"
  | "ticket.published"
  | "terms.published";

const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set([
  "connected",
  "market.updated",
  "proposal.updated",
  "ticket.published",
  "terms.published",
]);

const NAMED_EVENT_TYPES = [
  "connected",
  "market.updated",
  "proposal.updated",
  "ticket.published",
  "terms.published",
] as const;

export interface CompanionSseEvent {
  type: CompanionEventType;
  data: Record<string, unknown>;
  /** Same parsed payload as `data`; exposed for callers that use SSE terminology. */
  payload?: Record<string, unknown>;
  /** Raw JSON frame string, when received as a string. */
  raw?: string;
  [key: string]: unknown;
}

export interface CompanionEventSourceLike {
  addEventListener?: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
  onopen?: ((event: unknown) => void) | null;
  onmessage?: ((event: unknown) => void) | null;
  onerror?: ((event: unknown) => void) | null;
  onclose?: ((event: unknown) => void) | null;
  close?: () => void;
  readyState?: number;
}

export type CompanionEventSourceFactory =
  | (new (url: string) => CompanionEventSourceLike)
  | ((url: string) => CompanionEventSourceLike);

export interface SubscribeCompanionEventsParams {
  companionUrl?: string | null;
  marketKey?: string;
  termsHash?: string;
  family?: string;
  chainId?: number | string;
  cluster?: string;
  EventSourceImpl?: CompanionEventSourceFactory;
  onEvent?: (event: CompanionSseEvent) => void;
  onStatusChange?: (status: CompanionSseStatus) => void;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export interface CompanionEventsSubscription {
  unsubscribe(): void;
  readonly status: CompanionSseStatus;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeBaseUrl(companionUrl: string | null | undefined): string {
  if (typeof companionUrl !== "string") return "";
  return companionUrl.trim().replace(/\/+$/, "");
}

function buildEventsUrl(params: SubscribeCompanionEventsParams, base: string): string {
  const query = new URLSearchParams();
  if (typeof params.marketKey === "string" && params.marketKey.trim() !== "") {
    query.set("marketKey", params.marketKey.trim());
  }
  if (typeof params.termsHash === "string" && params.termsHash.trim() !== "") {
    query.set("termsHash", params.termsHash.trim());
  }
  if (typeof params.family === "string" && params.family.trim() !== "") {
    query.set("family", params.family.trim());
  }
  if (params.chainId !== undefined && params.chainId !== null && String(params.chainId).trim() !== "") {
    query.set("chainId", String(params.chainId).trim());
  }
  if (typeof params.cluster === "string" && params.cluster.trim() !== "") {
    query.set("cluster", params.cluster.trim());
  }
  const search = query.toString();
  return search ? `${base}/v1/events?${search}` : `${base}/v1/events`;
}

function resolveEventSourceFactory(
  explicit: CompanionEventSourceFactory | undefined,
): CompanionEventSourceFactory | undefined {
  if (typeof explicit === "function") return explicit;
  const globalFactory = (globalThis as { EventSource?: unknown }).EventSource;
  return typeof globalFactory === "function"
    ? (globalFactory as CompanionEventSourceFactory)
    : undefined;
}

function constructEventSource(
  factory: CompanionEventSourceFactory,
  url: string,
): CompanionEventSourceLike {
  const prototype = (factory as { prototype?: unknown }).prototype;
  if (typeof prototype !== "undefined") {
    return new (factory as new (url: string) => CompanionEventSourceLike)(url);
  }
  return (factory as (url: string) => CompanionEventSourceLike)(url);
}

function resolveDelay(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

function readFrameData(event: unknown): { raw?: string; parsed: unknown } | null {
  if (typeof event === "string") {
    try {
      return { raw: event, parsed: JSON.parse(event) };
    } catch {
      return null;
    }
  }
  if (!isRecord(event)) return null;
  const data = event.data;
  if (typeof data === "string") {
    try {
      return { raw: data, parsed: JSON.parse(data) };
    } catch {
      return null;
    }
  }
  if (data && typeof data === "object") {
    return { parsed: data };
  }
  if (
    data === undefined &&
    typeof event.type === "string" &&
    KNOWN_EVENT_TYPES.has(event.type)
  ) {
    return { parsed: event };
  }
  return null;
}

function makeEventEnvelope(
  type: CompanionEventType,
  parsed: unknown,
  raw: string | undefined,
): CompanionSseEvent {
  const data = isRecord(parsed) ? parsed : { value: parsed };
  const envelope: CompanionSseEvent = { type, data };
  if (isRecord(parsed)) {
    try {
      Object.defineProperty(envelope, "payload", {
        value: parsed,
        enumerable: false,
        configurable: true,
      });
      for (const [key, value] of Object.entries(parsed)) {
        if (key === "type" || key === "data" || key === "payload" || key === "raw") continue;
        if (Object.prototype.hasOwnProperty.call(envelope, key)) continue;
        Object.defineProperty(envelope, key, {
          value,
          enumerable: false,
          configurable: true,
        });
      }
    } catch {
      // Ignore non-extensible callbacks; `data` remains authoritative.
    }
  }
  if (raw !== undefined) {
    try {
      Object.defineProperty(envelope, "raw", {
        value: raw,
        enumerable: false,
        configurable: true,
      });
    } catch {
      // Ignore non-extensible callbacks; the parsed frame was still delivered.
    }
  }
  return envelope;
}

/**
 * Subscribes to Companion SSE updates with bounded exponential-backoff
 * reconnection. When the stream is unavailable or disconnected the reported
 * status switches to `polling-fallback` so the UI can keep polling seamlessly.
 * Malformed frames are ignored without throwing, and `unsubscribe()` removes
 * every listener and pending reconnect timer.
 */
export function subscribeCompanionEvents(
  params: SubscribeCompanionEventsParams,
): CompanionEventsSubscription {
  const options = params ?? {};
  const base = normalizeBaseUrl(options.companionUrl);
  let status: CompanionSseStatus | null = null;
  let closed = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let currentSource: CompanionEventSourceLike | null = null;
  let cleanupCurrentSource: (() => void) | null = null;

  const emitStatus = (next: CompanionSseStatus): void => {
    if (status === next) return;
    status = next;
    try {
      options.onStatusChange?.(next);
    } catch {
      // Listener failures must never break reconnect scheduling.
    }
  };

  if (!base) {
    emitStatus("disabled");
    return {
      unsubscribe: () => {
        closed = true;
      },
      get status() {
        return status ?? "disabled";
      },
    };
  }

  const factory = resolveEventSourceFactory(options.EventSourceImpl);
  if (!factory) {
    emitStatus("polling-fallback");
    return {
      unsubscribe: () => {
        closed = true;
      },
      get status() {
        return status ?? "disabled";
      },
    };
  }

  const eventsUrl = buildEventsUrl(options, base);
  const baseDelayMs = resolveDelay(options.baseDelayMs, 1_000);
  const maxDelayMs = Math.max(baseDelayMs, resolveDelay(options.maxDelayMs, 30_000));

  const scheduleRetry = (): void => {
    if (closed || retryTimer !== null) return;
    const exponent = Math.min(attempt, 10);
    const delayMs = Math.min(baseDelayMs * 2 ** exponent, maxDelayMs);
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (closed) return;
      emitStatus("reconnecting");
      connect();
    }, delayMs);
    const handle = retryTimer as unknown as { unref?: () => void };
    if (typeof handle.unref === "function") handle.unref();
  };

  const detachCurrent = (): void => {
    if (cleanupCurrentSource) {
      try {
        cleanupCurrentSource();
      } catch {
        // Best-effort listener removal.
      }
      cleanupCurrentSource = null;
    }
    currentSource = null;
  };

  const handleDisconnect = (source: CompanionEventSourceLike): void => {
    if (closed || source !== currentSource) return;
    detachCurrent();
    emitStatus("polling-fallback");
    scheduleRetry();
  };

  function connect(): void {
    if (closed) return;
    let source: CompanionEventSourceLike;
    try {
      source = constructEventSource(factory!, eventsUrl);
    } catch {
      emitStatus("polling-fallback");
      scheduleRetry();
      return;
    }
    currentSource = source;

    const cleanups: Array<() => void> = [];
    let lastMessageEvent: unknown = null;

    const handleOpen = (): void => {
      if (closed || source !== currentSource) return;
      attempt = 0;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      emitStatus("connected");
    };

    const handleFrame = (explicitType: string | null, event: unknown): void => {
      if (closed || source !== currentSource) return;
      const frame = readFrameData(event);
      if (!frame) return;
      let eventType: CompanionEventType | null = null;
      if (isRecord(frame.parsed)) {
        if (typeof frame.parsed.type === "string" && KNOWN_EVENT_TYPES.has(frame.parsed.type)) {
          eventType = frame.parsed.type as CompanionEventType;
        } else if (
          typeof frame.parsed.event === "string" &&
          KNOWN_EVENT_TYPES.has(frame.parsed.event)
        ) {
          eventType = frame.parsed.event as CompanionEventType;
        }
      }
      if (!eventType && explicitType && KNOWN_EVENT_TYPES.has(explicitType)) {
        eventType = explicitType as CompanionEventType;
      }
      if (!eventType) return;

      if (eventType === "connected") {
        attempt = 0;
        emitStatus("connected");
      }
      const envelope = makeEventEnvelope(eventType, frame.parsed, frame.raw);
      try {
        options.onEvent?.(envelope);
      } catch {
        // Consumer callback failures must not tear down the stream parser.
      }
    };

    const handleMessage = (event: unknown): void => {
      if (event === lastMessageEvent) return;
      lastMessageEvent = event;
      handleFrame(null, event);
    };

    const addPropertyHandler = (
      key: "onopen" | "onmessage" | "onerror" | "onclose",
      handler: (event: unknown) => void,
    ): void => {
      try {
        source[key] = handler;
        cleanups.push(() => {
          try {
            if (source[key] === handler) source[key] = null;
          } catch {
            // Ignore readonly mocks.
          }
        });
      } catch {
        // Mocks without writable handlers still work via addEventListener.
      }
    };

    addPropertyHandler("onopen", () => handleOpen());
    addPropertyHandler("onmessage", handleMessage);
    const handleError = (event: unknown): void => handleDisconnect(source);
    addPropertyHandler("onerror", handleError);
    addPropertyHandler("onclose", handleError);

    if (typeof source.addEventListener === "function") {
      const addListener = (type: string, listener: (event: unknown) => void): void => {
        try {
          source.addEventListener?.(type, listener);
          cleanups.push(() => {
            try {
              source.removeEventListener?.(type, listener);
            } catch {
              // Best-effort cleanup.
            }
          });
        } catch {
          // Ignore listener registration failures on partial mocks.
        }
      };
      addListener("open", handleOpen);
      addListener("error", handleError);
      addListener("close", handleError);
      addListener("message", handleMessage);
      for (const type of NAMED_EVENT_TYPES) {
        addListener(type, (event) => handleFrame(type, event));
      }
    }

    if (source.readyState === 1) {
      handleOpen();
    }

    cleanupCurrentSource = () => {
      for (const cleanup of cleanups.reverse()) {
        try {
          cleanup();
        } catch {
          // Ignore individual cleanup errors.
        }
      }
      cleanups.length = 0;
      try {
        source.close?.();
      } catch {
        // Ignore close errors.
      }
    };
  }

  status = "reconnecting";
  connect();

  const unsubscribe = (): void => {
    if (closed) return;
    closed = true;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    detachCurrent();
  };

  return {
    unsubscribe,
    get status() {
      return status ?? "disabled";
    },
  };
}
