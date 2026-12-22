/**
 * Server-Sent Events (SSE) fan-out hub for companion real-time updates.
 */

function normalizeLower(value) {
  return typeof value === "string" ? value.toLowerCase() : value;
}

function matchesFilters(filters, payload) {
  if (!payload || typeof payload !== "object") return true;
  const marketKeys = Array.isArray(payload.marketKeys)
    ? payload.marketKeys.filter((value) => typeof value === "string")
    : payload.marketKey
      ? [payload.marketKey]
      : [];

  if (filters.marketKey) {
    if (!marketKeys.includes(filters.marketKey)) return false;
  }
  if (filters.termsHash) {
    if (normalizeLower(payload.termsHash) !== normalizeLower(filters.termsHash)) return false;
  }
  if (filters.family) {
    if (payload.family) {
      if (payload.family !== filters.family) return false;
    } else if (marketKeys.length > 0) {
      if (!marketKeys.some((key) => key.startsWith(`${filters.family}:`))) return false;
    } else {
      return false;
    }
  }
  if (filters.chainId) {
    if (payload.chainId !== undefined && payload.chainId !== null) {
      if (String(payload.chainId) !== String(filters.chainId)) return false;
    } else if (marketKeys.length > 0) {
      const prefix = `evm:${filters.chainId}:`;
      if (!marketKeys.some((key) => key.startsWith(prefix))) return false;
    } else {
      return false;
    }
  }
  if (filters.cluster) {
    if (payload.cluster !== undefined && payload.cluster !== null) {
      if (String(payload.cluster) !== String(filters.cluster)) return false;
    } else if (marketKeys.length > 0) {
      const prefix = `solana:${filters.cluster}:`;
      if (!marketKeys.some((key) => key.startsWith(prefix))) return false;
    } else {
      return false;
    }
  }
  return true;
}

export function createSseHub({
  maxConnectionsPerIp = 16,
  corsOrigin = "*",
  setCorsHeaders = null,
  heartbeatMs = 15_000,
} = {}) {
  const clients = new Set();
  const countsByIp = new Map();
  let heartbeatTimer = null;
  let closed = false;

  function applyCors(res) {
    if (typeof setCorsHeaders === "function") {
      setCorsHeaders(res);
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", corsOrigin);
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }

  function ensureHeartbeat() {
    if (heartbeatTimer || clients.size === 0) return;
    heartbeatTimer = setInterval(() => {
      const frame = ": heartbeat\n\n";
      for (const client of clients) {
        try {
          if (!client.res.writableEnded) client.res.write(frame);
        } catch {
          // Cleanup runs on close.
        }
      }
    }, Math.max(10, Number(heartbeatMs) || 15_000));
    heartbeatTimer.unref?.();
  }

  function stopHeartbeatIfIdle() {
    if (clients.size === 0 && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function parseFilters(searchParams) {
    const read = (name) => {
      if (!searchParams) return null;
      const raw = typeof searchParams.get === "function" ? searchParams.get(name) : searchParams[name];
      if (raw === null || raw === undefined) return null;
      const value = String(raw).trim();
      return value.length > 0 ? value : null;
    };
    return {
      marketKey: read("marketKey"),
      termsHash: read("termsHash"),
      family: read("family"),
      chainId: read("chainId"),
      cluster: read("cluster"),
    };
  }

  function handleRequest(req, res, { ip = "unknown", searchParams = null } = {}) {
    if (closed) return false;
    const limit = Math.max(1, Number(maxConnectionsPerIp) || 16);
    const current = countsByIp.get(ip) ?? 0;
    if (current >= limit) {
      return false;
    }
    const filters = parseFilters(searchParams);
    const client = { res, ip, filters, connectedAt: Date.now(), closed: false };
    clients.add(client);
    countsByIp.set(ip, current + 1);
    ensureHeartbeat();

    applyCors(res);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") {
      try {
        res.flushHeaders();
      } catch {
        // Ignore.
      }
    }
    try {
      res.write(
        `event: connected\ndata: ${JSON.stringify({
          ok: true,
          filters,
          connectedAt: client.connectedAt,
        })}\n\n`,
      );
    } catch {
      // Cleanup runs below.
    }

    const cleanup = () => {
      if (client.closed) return;
      client.closed = true;
      clients.delete(client);
      const nextCount = Math.max(0, (countsByIp.get(ip) ?? 1) - 1);
      if (nextCount === 0) countsByIp.delete(ip);
      else countsByIp.set(ip, nextCount);
      stopHeartbeatIfIdle();
    };
    try {
      res.on("close", cleanup);
      res.on("error", cleanup);
      req.on("close", cleanup);
      req.on("error", cleanup);
    } catch {
      // Minimal test doubles may omit event emitter hooks.
    }
    return true;
  }

  function broadcast(eventName, payload) {
    if (closed) return 0;
    if (typeof eventName !== "string" || eventName.length === 0) return 0;
    const data = JSON.stringify(payload ?? {});
    const frame = `event: ${eventName}\ndata: ${data}\n\n`;
    let delivered = 0;
    for (const client of [...clients]) {
      if (client.closed) continue;
      if (!matchesFilters(client.filters, payload)) continue;
      try {
        if (client.res.writableEnded) continue;
        client.res.write(frame);
        delivered += 1;
      } catch {
        // Close listener cleans up failed clients.
      }
    }
    return delivered;
  }

  function closeAll() {
    closed = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const client of [...clients]) {
      client.closed = true;
      try {
        if (!client.res.writableEnded) client.res.end();
      } catch {
        // Ignore.
      }
      try {
        client.res.destroy?.();
      } catch {
        // Ignore.
      }
    }
    clients.clear();
    countsByIp.clear();
  }

  function getStats() {
    return {
      connections: clients.size,
      ips: countsByIp.size,
      maxConnectionsPerIp: Math.max(1, Number(maxConnectionsPerIp) || 16),
    };
  }

  return { handleRequest, broadcast, closeAll, getStats, parseFilters };
}

export { matchesFilters };
