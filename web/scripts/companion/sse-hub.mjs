/**
 * Server-Sent Events (SSE) fan-out hub for companion real-time updates.
 */

function normalizeLower(value) {
  return typeof value === "string" ? value.toLowerCase() : value;
}

const BASE58_PUBKEY_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function isEvmAddress(value) {
  return typeof value === "string" && value.startsWith("0x");
}

function isBase58Pubkey(value) {
  return (
    typeof value === "string" &&
    !value.startsWith("0x") &&
    BASE58_PUBKEY_PATTERN.test(value)
  );
}

/**
 * Expand a canonical marketKey into the alias forms used across indexer
 * payloads, SSE subscriptions, and market detail views.
 */
export function expandSseMarketKeyAliases(key, { cluster = null } = {}) {
  if (typeof key !== "string" || key.length === 0) return [];
  const parts = key.split(":");
  const family = (parts[0] ?? "").toLowerCase();
  if (family === "evm") {
    if (parts.length === 5) {
      const [, chainId, kind, contract, marketId] = parts;
      if (!chainId || !kind || !contract || !marketId) return [key.toLowerCase()];
      const normalizedKind = kind.toLowerCase();
      const normalizedContract = contract.toLowerCase();
      if (normalizedKind === "market") {
        return [
          `evm:${chainId}:${normalizedContract}:${marketId}`,
          `evm:${chainId}:core:${normalizedContract}:${marketId}`,
          `evm:${chainId}:pool:${normalizedContract}:${marketId}`,
          `evm:${chainId}:order:${normalizedContract}:${marketId}`,
        ];
      }
      return [
        `evm:${chainId}:${normalizedKind}:${normalizedContract}:${marketId}`,
        `evm:${chainId}:${normalizedContract}:${marketId}`,
      ];
    }
    if (parts.length === 4) {
      const [, chainId, contract, marketId] = parts;
      if (!chainId || !contract || !marketId) return [key.toLowerCase()];
      const normalizedContract = contract.toLowerCase();
      return [
        `evm:${chainId}:${normalizedContract}:${marketId}`,
        `evm:${chainId}:core:${normalizedContract}:${marketId}`,
        `evm:${chainId}:pool:${normalizedContract}:${marketId}`,
        `evm:${chainId}:order:${normalizedContract}:${marketId}`,
      ];
    }
    return [key.toLowerCase()];
  }
  if (family === "solana") {
    if (parts.length === 4) {
      const [, rawCluster, programId, marketAddress] = parts;
      if (!rawCluster || !programId || !marketAddress) return [key];
      return [
        `solana:${rawCluster.toLowerCase()}:${programId}:${marketAddress}`,
        `solana:${programId}:${marketAddress}`,
      ];
    }
    if (parts.length === 3) {
      const [, programId, marketAddress] = parts;
      if (!programId || !marketAddress) return [key];
      const aliases = [`solana:${programId}:${marketAddress}`];
      const knownCluster =
        typeof cluster === "string" && cluster.trim().length > 0
          ? cluster.trim().toLowerCase()
          : null;
      if (knownCluster) {
        aliases.push(`solana:${knownCluster}:${programId}:${marketAddress}`);
      }
      return aliases;
    }
    return [key];
  }
  return [key];
}

function parseSseEvmMarketKey(key) {
  if (typeof key !== "string") return null;
  const parts = key.split(":");
  if ((parts[0] ?? "").toLowerCase() !== "evm") return null;
  if (parts.length === 4) {
    const [, chainId, contract, marketId] = parts;
    if (!chainId || !contract || !marketId) return null;
    return {
      family: "evm",
      chainId,
      kind: null,
      contract: contract.toLowerCase(),
      marketId,
    };
  }
  if (parts.length === 5) {
    const [, chainId, kind, contract, marketId] = parts;
    if (!chainId || !kind || !contract || !marketId) return null;
    const normalizedKind = kind.toLowerCase();
    return {
      family: "evm",
      chainId,
      kind: normalizedKind === "market" ? null : normalizedKind,
      contract: contract.toLowerCase(),
      marketId,
    };
  }
  return null;
}

function parseSseSolanaMarketKey(key) {
  if (typeof key !== "string") return null;
  const parts = key.split(":");
  if ((parts[0] ?? "").toLowerCase() !== "solana") return null;
  if (parts.length === 3) {
    const [, programId, marketAddress] = parts;
    if (!programId || !marketAddress) return null;
    return { family: "solana", cluster: null, programId, marketAddress };
  }
  if (parts.length === 4) {
    const [, cluster, programId, marketAddress] = parts;
    if (!cluster || !programId || !marketAddress) return null;
    return {
      family: "solana",
      cluster: cluster.toLowerCase(),
      programId,
      marketAddress,
    };
  }
  return null;
}

export function sseMarketKeysMatch(
  filterKey,
  payloadKey,
  { payloadCluster = null } = {},
) {
  if (typeof filterKey !== "string" || typeof payloadKey !== "string") return false;
  const filterFamily = (filterKey.split(":")[0] ?? "").toLowerCase();
  const payloadFamily = (payloadKey.split(":")[0] ?? "").toLowerCase();
  if (filterFamily !== payloadFamily) return false;
  if (filterFamily === "solana") {
    const filter = parseSseSolanaMarketKey(filterKey);
    const candidate = parseSseSolanaMarketKey(payloadKey);
    if (!filter || !candidate) return false;
    if (filter.programId !== candidate.programId) return false;
    if (filter.marketAddress !== candidate.marketAddress) return false;
    const candidateCluster =
      candidate.cluster ?? (payloadCluster ? String(payloadCluster).toLowerCase() : null);
    if (
      filter.cluster !== null &&
      candidateCluster !== null &&
      filter.cluster !== candidateCluster
    ) {
      return false;
    }
    return true;
  }
  if (filterFamily === "evm") {
    const filter = parseSseEvmMarketKey(filterKey);
    const candidate = parseSseEvmMarketKey(payloadKey);
    if (!filter || !candidate) return false;
    if (filter.chainId !== candidate.chainId) return false;
    if (filter.contract !== candidate.contract) return false;
    if (filter.marketId !== candidate.marketId) return false;
    if (filter.kind !== null && candidate.kind !== null && filter.kind !== candidate.kind) {
      return false;
    }
    return true;
  }
  return filterKey === payloadKey;
}

function collectWalletCandidates(payload) {
  const candidates = [];
  const push = (value) => {
    if (typeof value === "string" && value.length > 0) {
      candidates.push(value);
    } else if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "string" && entry.length > 0) candidates.push(entry);
      }
    }
  };
  push(payload.wallet);
  push(payload.wallets);
  push(payload.account);
  push(payload.accounts);
  for (const field of [
    "signer",
    "maker",
    "taker",
    "creator",
    "bettor",
    "filler",
    "proposer",
    "challenger",
  ]) {
    push(payload[field]);
  }
  if (payload.proposal && typeof payload.proposal === "object") {
    push(payload.proposal.proposer);
    push(payload.proposal.challenger);
  }
  if (payload.ticket && typeof payload.ticket === "object") {
    push(payload.ticket.signer);
    push(payload.ticket.maker);
    push(payload.ticket.taker);
  }
  return candidates;
}

function walletMatches(candidate, filter) {
  if (
    typeof candidate !== "string" ||
    typeof filter !== "string" ||
    candidate.length === 0 ||
    filter.length === 0
  ) {
    return false;
  }
  if (isEvmAddress(candidate) || isEvmAddress(filter)) {
    return candidate.toLowerCase() === filter.toLowerCase();
  }
  if (isBase58Pubkey(candidate) && isBase58Pubkey(filter)) {
    return candidate === filter;
  }
  return candidate.toLowerCase() === filter.toLowerCase();
}

function matchesFilters(filters, payload) {
  if (!payload || typeof payload !== "object") return true;
  const activeFilters = filters && typeof filters === "object" ? filters : {};
  const marketKeys = Array.isArray(payload.marketKeys)
    ? payload.marketKeys.filter((value) => typeof value === "string")
    : typeof payload.marketKey === "string"
      ? [payload.marketKey]
      : [];

  const hasMarketFilter = Boolean(activeFilters.marketKey);
  const hasTermsFilter = Boolean(activeFilters.termsHash);
  const payloadHasMarketKeys = marketKeys.length > 0;
  const payloadHasTermsHash =
    typeof payload.termsHash === "string" && payload.termsHash.length > 0;
  const termsMatched =
    hasTermsFilter &&
    payloadHasTermsHash &&
    normalizeLower(payload.termsHash) === normalizeLower(activeFilters.termsHash);

  if (activeFilters.family) {
    const family = normalizeLower(String(activeFilters.family));
    if (payload.family) {
      if (normalizeLower(String(payload.family)) !== family) return false;
    } else if (marketKeys.length > 0) {
      if (!marketKeys.some((key) => key.toLowerCase().startsWith(`${family}:`))) return false;
    } else if (!termsMatched) {
      return false;
    }
  }
  if (activeFilters.chainId) {
    if (payload.chainId !== undefined && payload.chainId !== null) {
      if (String(payload.chainId) !== String(activeFilters.chainId)) return false;
    } else if (marketKeys.length > 0) {
      const prefix = `evm:${activeFilters.chainId}:`;
      if (!marketKeys.some((key) => key.toLowerCase().startsWith(prefix))) return false;
    } else if (!termsMatched) {
      return false;
    }
  }
  if (activeFilters.cluster) {
    const wantedCluster = normalizeLower(String(activeFilters.cluster));
    if (payload.cluster !== undefined && payload.cluster !== null) {
      if (normalizeLower(String(payload.cluster)) !== wantedCluster) {
        return false;
      }
    } else if (marketKeys.length > 0) {
      const matchesClusterOrUnscoped = marketKeys.some((key) => {
        const parts = key.split(":");
        if ((parts[0] ?? "").toLowerCase() !== "solana") return false;
        if (parts.length === 3) return true;
        if (parts.length >= 4) return (parts[1] ?? "").toLowerCase() === wantedCluster;
        return false;
      });
      if (!matchesClusterOrUnscoped) return false;
    } else if (!termsMatched) {
      return false;
    }
  }
  if (activeFilters.wallet) {
    const candidates = collectWalletCandidates(payload);
    if (!candidates.some((candidate) => walletMatches(candidate, activeFilters.wallet))) {
      return false;
    }
  }

  const clusterHint = payload.cluster ?? activeFilters.cluster ?? null;
  let marketMatched = false;
  if (hasMarketFilter && payloadHasMarketKeys) {
    for (const payloadKey of marketKeys) {
      if (
        sseMarketKeysMatch(activeFilters.marketKey, payloadKey, {
          payloadCluster: clusterHint,
        })
      ) {
        marketMatched = true;
        break;
      }
    }
  }

  if (hasMarketFilter && hasTermsFilter) {
    if (payloadHasTermsHash && !termsMatched && !marketMatched) return false;
    if (!marketMatched && !termsMatched) return false;
  } else if (hasMarketFilter) {
    if (!marketMatched) return false;
  } else if (hasTermsFilter) {
    if (!termsMatched) return false;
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
      wallet: read("wallet"),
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
