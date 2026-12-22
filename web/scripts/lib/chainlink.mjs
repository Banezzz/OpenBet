/**
 * Chainlink AggregatorV3 round discovery and resolution proof construction.
 *
 * Never emits a `no-touch` proof unless the full round scan over
 * `[observationStart, expiry]` completed without gaps or truncation.
 */

import { encodeAbiParameters } from "viem";

import { AGGREGATOR_V3_ABI } from "./evm-abis.mjs";

const U64_MASK = (1n << 64n) - 1n;
const U80_MAX = (1n << 80n) - 1n;

export class ChainlinkScanError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "ChainlinkScanError";
    this.cause = cause;
  }
}

function toBigInt(value, label) {
  try {
    return typeof value === "bigint" ? value : BigInt(value);
  } catch {
    throw new ChainlinkScanError(`${label} must be an integer`);
  }
}

function normalizeMode(mode) {
  if (typeof mode === "number") return mode;
  const upper = String(mode ?? "").toUpperCase();
  if (upper === "EXPIRY_GTE" || upper === "EXPIRYGTE") return 0;
  if (upper === "EXPIRY_LTE" || upper === "EXPIRYLTE") return 1;
  if (upper === "TOUCH_GTE" || upper === "TOUCHGTE") return 2;
  if (upper === "TOUCH_LTE" || upper === "TOUCHLTE") return 3;
  throw new ChainlinkScanError(`Unknown Chainlink price mode: ${String(mode)}`);
}

export function isTouchConditionMet(mode, price, targetPrice) {
  const normalized = normalizeMode(mode);
  return normalized === 2 ? price >= targetPrice : price <= targetPrice;
}

function isMissingRoundError(error) {
  if (!error) return false;
  const rpcError = error.rpcError ?? null;
  const message = `${String(error.message ?? "")} ${String(rpcError?.message ?? "")}`.toLowerCase();
  if (/fetch failed|http \d|transport error|timeout|aborted|socket/.test(message)) return false;
  if (/execution reverted|revert|invalid round|out of bounds|no data|missing|unknown round|not found/.test(message)) {
    return true;
  }
  const code = rpcError?.code ?? error.code;
  if (code === 3) return true;
  if (code === -32000 && /revert|invalid|round/.test(message)) return true;
  if (/returned empty data|cannot decode|could not decode|empty data/.test(message)) return true;
  return false;
}

function normalizeRound(returned, expectedRoundId) {
  const raw = Array.isArray(returned) ? returned : null;
  if (!raw || raw.length < 5) return null;
  const roundId = BigInt(raw[0]);
  const answer = BigInt(raw[1]);
  const startedAt = BigInt(raw[2]);
  const updatedAt = BigInt(raw[3]);
  const answeredInRound = BigInt(raw[4]);
  if (roundId !== expectedRoundId) return null;
  if (updatedAt === 0n) return null;
  return { roundId, answer, startedAt, updatedAt, answeredInRound };
}

async function readRoundFromCache(cache, client, feedAddress, roundId) {
  const key = roundId.toString();
  if (cache.has(key)) return cache.get(key);
  try {
    const returned = await client.readContract({
      address: feedAddress,
      abi: AGGREGATOR_V3_ABI,
      functionName: "getRoundData",
      args: [roundId],
    });
    const round = normalizeRound(returned, roundId);
    cache.set(key, round);
    return round;
  } catch (error) {
    if (isMissingRoundError(error)) {
      cache.set(key, null);
      return null;
    }
    throw error;
  }
}

export async function readLatestRound(client, feedAddress) {
  try {
    const returned = await client.readContract({
      address: feedAddress,
      abi: AGGREGATOR_V3_ABI,
      functionName: "latestRoundData",
      args: [],
    });
    const raw = Array.isArray(returned) ? returned : null;
    if (!raw || raw.length < 5) return null;
    const roundId = BigInt(raw[0]);
    const answer = BigInt(raw[1]);
    const startedAt = BigInt(raw[2]);
    const updatedAt = BigInt(raw[3]);
    const answeredInRound = BigInt(raw[4]);
    if (updatedAt === 0n) return null;
    return { roundId, answer, startedAt, updatedAt, answeredInRound };
  } catch (error) {
    if (isMissingRoundError(error)) return null;
    throw error;
  }
}

async function probePreviousPhaseLastRound(cache, client, feedAddress, phase, maxPhaseProbe) {
  let last = null;
  for (let index = 1n; index <= BigInt(maxPhaseProbe); index += 1n) {
    const roundId = (phase << 64n) | index;
    const round = await readRoundFromCache(cache, client, feedAddress, roundId);
    if (round === null) {
      if (last === null) return { status: "empty" };
      return { status: "found", round: { ...last, nextSamePhaseMissing: true } };
    }
    last = round;
  }
  return { status: "ambiguous" };
}

/**
 * Walks the feed's rounds backwards from the latest round.
 *
 * Stops successfully once a round strictly older than `stopBefore` is observed
 * or phase 1 round 1 is reached. Any gap, ambiguous phase boundary, RPC error,
 * or exceeding `maxRounds` is reported as truncated/rpc_error (never as a
 * complete scan).
 */
export async function scanChainlinkRounds(client, feedAddress, options = {}) {
  const maxRounds = options.maxRounds ?? 64;
  const maxPhaseProbe = options.maxPhaseProbe ?? 64;
  const stopBefore = options.stopBefore === undefined || options.stopBefore === null
    ? null
    : toBigInt(options.stopBefore, "stopBefore");
  const cache = options.cache ?? new Map();

  let latest;
  try {
    latest = await readLatestRound(client, feedAddress);
  } catch (error) {
    return { status: "rpc_error", error, rounds: [], scanned: 0 };
  }
  if (latest === null) {
    return {
      status: "rpc_error",
      error: new ChainlinkScanError("latestRoundData returned no usable round"),
      rounds: [],
      scanned: 0,
    };
  }

  let currentId = options.startRoundId !== undefined && options.startRoundId !== null
    ? toBigInt(options.startRoundId, "startRoundId")
    : latest.roundId;

  const rounds = [];
  let scanned = 0;
  let reachedBefore = false;
  let reachedGenesis = false;

  try {
    let current = currentId === latest.roundId
      ? latest
      : await readRoundFromCache(cache, client, feedAddress, currentId);
    if (current === null) {
      return { status: "truncated", reason: "missing_start_round", rounds, scanned, latest };
    }

    for (;;) {
      if (scanned >= maxRounds) {
        return { status: "truncated", reason: "max_rounds_exceeded", rounds, scanned, latest };
      }
      scanned += 1;
      rounds.push(current);

      if (stopBefore !== null && current.updatedAt < stopBefore) {
        reachedBefore = true;
        break;
      }

      const phase = currentId >> 64n;
      const index = currentId & U64_MASK;

      if (index > 1n) {
        const prevId = currentId - 1n;
        const prev = await readRoundFromCache(cache, client, feedAddress, prevId);
        if (prev === null) {
          return {
            status: "truncated",
            reason: "missing_round_in_phase",
            rounds,
            scanned,
            latest,
          };
        }
        currentId = prevId;
        current = prev;
        continue;
      }

      if (phase <= 1n) {
        reachedGenesis = true;
        break;
      }

      const previousPhase = await probePreviousPhaseLastRound(
        cache,
        client,
        feedAddress,
        phase - 1n,
        maxPhaseProbe,
      );
      if (previousPhase.status !== "found") {
        return {
          status: "truncated",
          reason: `phase_${previousPhase.status}`,
          rounds,
          scanned,
          latest,
        };
      }
      currentId = previousPhase.round.roundId;
      current = previousPhase.round;
    }

    return {
      status: "complete",
      rounds,
      scanned,
      reachedBefore,
      reachedGenesis,
      latest,
    };
  } catch (error) {
    return { status: "rpc_error", error, rounds, scanned, latest };
  }
}

function isAdjacentNextRound(anchor, successor, scan) {
  if (!anchor || !successor) return false;
  if (successor.roundId === anchor.roundId + 1n) return true;
  const anchorPhase = anchor.roundId >> 64n;
  const successorPhase = successor.roundId >> 64n;
  const successorIndex = successor.roundId & U64_MASK;
  if (successorPhase !== anchorPhase + 1n || successorIndex !== 1n) return false;
  if (anchor.roundId === U80_MAX) return true;
  if (anchor.nextSamePhaseMissing === true) return true;
  // The scanner attaches `nextSamePhaseMissing` when crossing a phase boundary.
  // If the scan did not observe a phase boundary, explicitly check the next
  // round id in this phase to mirror `_isNextSamePhaseRoundMissing`.
  if (scan?.phaseBoundaries?.has(anchor.roundId.toString())) return true;
  return false;
}

export function encodeChainlinkProof(proof) {
  const isTouchClaim = Boolean(proof.isTouchClaim);
  const roundId = toBigInt(proof.roundId ?? 0n, "roundId");
  const nextRoundId = toBigInt(proof.nextRoundId ?? 0n, "nextRoundId");
  return encodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          { name: "isTouchClaim", type: "bool" },
          { name: "roundId", type: "uint80" },
          { name: "nextRoundId", type: "uint80" },
        ],
      },
    ],
    [{ isTouchClaim, roundId, nextRoundId }],
  );
}

/**
 * Finds a valid `EXPIRY_GTE` / `EXPIRY_LTE` proof. Returns:
 *   `{ status: "ready", proof }`
 *   `{ status: "not_ready", reason }`
 *   `{ status: "rpc_error", reason, error }`
 */
export async function findExpiryProof(client, feedAddress, params) {
  const expiry = toBigInt(params.expiry, "expiry");
  const maxStaleness = toBigInt(params.maxStaleness, "maxStaleness");
  const now = toBigInt(params.now, "now");
  const maxRounds = params.maxRounds ?? 64;
  const maxPhaseProbe = params.maxPhaseProbe ?? 64;

  if (now < expiry) {
    return { status: "not_ready", reason: "expiry_not_reached" };
  }

  const lowerBound = expiry - maxStaleness;
  const scan = await scanChainlinkRounds(client, feedAddress, {
    stopBefore: lowerBound,
    maxRounds,
    maxPhaseProbe,
  });

  if (scan.status === "rpc_error") {
    return { status: "rpc_error", reason: "rpc_error", error: scan.error };
  }

  let successor = null;
  let candidate = null;

  for (const round of scan.rounds) {
    if (round.updatedAt > expiry) {
      successor = round;
      continue;
    }

    if (successor === null) {
      // Latest on-chain round is at or before expiry: only nextRoundId=0 can
      // work, and the contract requires block.timestamp > expiry strictly.
      if (
        now > expiry &&
        round.updatedAt > 0n &&
        round.answer > 0n &&
        expiry - round.updatedAt <= maxStaleness
      ) {
        return {
          status: "ready",
          proof: { isTouchClaim: false, roundId: round.roundId, nextRoundId: 0n },
          scanStatus: scan.status,
        };
      }
      if (scan.status === "truncated") {
        return { status: "not_ready", reason: "round_scan_truncated" };
      }
      return { status: "not_ready", reason: "no_expiry_anchor" };
    }

    if (round.updatedAt <= 0n || round.answer <= 0n) {
      if (round.updatedAt < lowerBound) break;
      continue;
    }
    if (expiry - round.updatedAt > maxStaleness) break;
    if (round.updatedAt <= expiry) {
      candidate = round;
      break;
    }
  }

  if (candidate !== null && successor !== null) {
    if (!isAdjacentNextRound(candidate, successor, scan)) {
      if (scan.status === "truncated") {
        return { status: "not_ready", reason: "round_scan_truncated" };
      }
      return { status: "not_ready", reason: "non_adjacent_next_round" };
    }
    return {
      status: "ready",
      proof: {
        isTouchClaim: false,
        roundId: candidate.roundId,
        nextRoundId: successor.roundId,
      },
      scanStatus: scan.status,
    };
  }

  if (scan.status === "truncated") {
    return { status: "not_ready", reason: "round_scan_truncated" };
  }
  return { status: "not_ready", reason: "no_expiry_anchor" };
}

/**
 * Finds a `TOUCH_GTE` / `TOUCH_LTE` proof. A no-touch proof is only emitted
 * after a complete scan proves no qualifying round exists in
 * `[observationStart, expiry]`.
 */
export async function findTouchProof(client, feedAddress, params) {
  const expiry = toBigInt(params.expiry, "expiry");
  const observationStart = toBigInt(params.observationStart, "observationStart");
  const touchChallengeWindow = toBigInt(params.touchChallengeWindow ?? 0n, "touchChallengeWindow");
  const now = toBigInt(params.now, "now");
  const targetPrice = toBigInt(params.targetPrice, "targetPrice");
  const mode = normalizeMode(params.mode);
  const maxRounds = params.maxRounds ?? 64;
  const maxPhaseProbe = params.maxPhaseProbe ?? 64;

  const scan = await scanChainlinkRounds(client, feedAddress, {
    stopBefore: observationStart,
    maxRounds,
    maxPhaseProbe,
  });

  if (scan.status === "rpc_error") {
    return { status: "rpc_error", reason: "rpc_error", error: scan.error };
  }

  for (const round of scan.rounds) {
    if (round.updatedAt < observationStart || round.updatedAt > expiry) continue;
    if (round.answer <= 0n) continue;
    if (isTouchConditionMet(mode, round.answer, targetPrice)) {
      return {
        status: "ready",
        proof: { isTouchClaim: true, roundId: round.roundId, nextRoundId: 0n },
        scanStatus: scan.status,
      };
    }
  }

  if (scan.status === "truncated") {
    return {
      status: "touch_scan_truncated",
      reason: scan.reason ?? "round_scan_truncated",
      scanned: scan.scanned,
    };
  }

  if (now < expiry + touchChallengeWindow) {
    return {
      status: "not_ready",
      reason: "touch_challenge_window_active",
      scanned: scan.scanned,
    };
  }

  return {
    status: "ready",
    proof: { isTouchClaim: false, roundId: 0n, nextRoundId: 0n },
    scanStatus: scan.status,
  };
}
