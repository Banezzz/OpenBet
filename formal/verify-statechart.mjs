#!/usr/bin/env node
/**
 * Zero-dependency exhaustive model checker for the OpenBet v1.1 coupled
 * Core/Pool escrow + OptimisticBondResolver + Solana optimistic-vault lifecycle.
 *
 * The transition relation below is the executable mirror of
 * `formal/OptimisticEscrow.tla`. Run without flags to regenerate
 * `formal/statechart.mmd`; run with `--check` to verify invariants, all four
 * negative bug mutations, AG EF TerminalQuiescent, and byte-for-byte Mermaid
 * / SECURITY_AUDIT.md drift.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FORMAL_DIR = path.dirname(fileURLToPath(import.meta.url));
const TLA_PATH = path.join(FORMAL_DIR, "OptimisticEscrow.tla");
const CFG_PATH = path.join(FORMAL_DIR, "OptimisticEscrow.cfg");
const STATECHART_PATH = path.join(FORMAL_DIR, "statechart.mmd");
const AUDIT_PATH = path.join(FORMAL_DIR, "..", "SECURITY_AUDIT.md");

const C = Object.freeze({
  Outcomes: Object.freeze([0, 1, 2]),
  ExpiryEpoch: 2,
  ChallengeDuration: 1,
  SettlementBuffer: 1,
  ResolveDeadlineEpoch: 5,
  MaxClock: 6,
  ObservationUnset: 7,
  MarketDeposited: 10,
  RoundingDust: 1,
  WinnerCount: 2,
  ProposerBond: 2,
  ChallengerBond: 2,
  MaxVaultDust: 1,
});

const MARKET_PHASE_CODE = Object.freeze({
  OPEN_PARTICIPATION: 0,
  LOCKED_ACTIVE: 1,
  CANCELLED: 2,
  RESOLVED: 3,
});
const MARKET_PATH_CODE = Object.freeze({
  NONE: 0,
  CANCELLED: 1,
  UNMATCHED_VOID: 2,
  RESOLVER: 3,
  MUTUAL: 4,
  TIMEOUT_VOID: 5,
});
const OPT_STATUS_CODE = Object.freeze({
  NONE: 0,
  PROPOSED: 1,
  CHALLENGED: 2,
  ARBITRATED: 3,
});
const ARB_MODE_CODE = Object.freeze({ NONE: 0, WINNER: 1, SPLIT: 2 });

const DEFAULT_PARAMS = Object.freeze({
  settlementBuffer: C.SettlementBuffer,
  mutation: null,
});

function initialState(allowEarlyPropose) {
  return {
    clock: 0,
    allowEarlyPropose,
    marketPhase: "OPEN_PARTICIPATION",
    marketPath: "NONE",
    observationStart: C.ObservationUnset,
    optStatus: "NONE",
    propOutcome: 0,
    arbOutcome: 0,
    arbMode: "NONE",
    proposedAt: 0,
    challengeDeadline: 0,
    resolvedAt: 0,
    marketOutcome: 0,
    marketClaimed: 0,
    marketRoundingDust: 0,
    proposerClaimed: false,
    challengerClaimed: false,
    proposerPaid: 0,
    challengerPaid: 0,
    vaultDust: 0,
    vaultOpen: true,
  };
}

/**
 * Compact, collision-free 47-bit state key (low 31 bits + high 16 bits kept
 * below Number.MAX_SAFE_INTEGER) so the exhaustive BFS stays allocation-light.
 */
function stateKey(s) {
  const low = (
    s.clock |
    ((s.allowEarlyPropose ? 1 : 0) << 3) |
    (MARKET_PHASE_CODE[s.marketPhase] << 4) |
    (MARKET_PATH_CODE[s.marketPath] << 6) |
    (s.observationStart << 9) |
    (OPT_STATUS_CODE[s.optStatus] << 12) |
    (s.propOutcome << 14) |
    (s.arbOutcome << 16) |
    (ARB_MODE_CODE[s.arbMode] << 18) |
    (s.proposedAt << 20) |
    (s.challengeDeadline << 23) |
    (s.resolvedAt << 26) |
    (s.marketOutcome << 29)
  );
  const high = (
    s.marketClaimed |
    ((s.marketRoundingDust ? 1 : 0) << 4) |
    ((s.proposerClaimed ? 1 : 0) << 5) |
    ((s.challengerClaimed ? 1 : 0) << 6) |
    (s.proposerPaid << 7) |
    (s.challengerPaid << 10) |
    (s.vaultDust << 13) |
    ((s.vaultOpen ? 1 : 0) << 15)
  );
  return low + high * 2147483648;
}

function payableEscrow(s) {
  return C.MarketDeposited - s.marketRoundingDust;
}

function proposerBond(s) {
  return s.optStatus === "NONE" ? 0 : C.ProposerBond;
}

function challengerBond(s) {
  return s.optStatus === "CHALLENGED" || s.optStatus === "ARBITRATED"
    ? C.ChallengerBond
    : 0;
}

function bondDeposited(s) {
  return proposerBond(s) + challengerBond(s);
}

function bondClaimed(s) {
  return s.proposerPaid + s.challengerPaid;
}

function isTerminalMarket(s) {
  return s.marketPhase === "CANCELLED" || s.marketPhase === "RESOLVED";
}

function isBondClaimable(s) {
  if (s.optStatus === "PROPOSED") {
    return s.clock > s.challengeDeadline || isTerminalMarket(s);
  }
  if (s.optStatus === "CHALLENGED") {
    return s.clock > C.ResolveDeadlineEpoch || isTerminalMarket(s);
  }
  return s.optStatus === "ARBITRATED";
}

function proposerWinsArbitration(s) {
  return (
    s.optStatus === "ARBITRATED" &&
    s.arbMode === "WINNER" &&
    s.arbOutcome === s.propOutcome
  );
}

function challengerWinsArbitration(s) {
  return (
    s.optStatus === "ARBITRATED" &&
    s.arbMode === "WINNER" &&
    s.arbOutcome !== s.propOutcome
  );
}

function proposerEntitlement(s) {
  if (proposerBond(s) === 0) return 0;
  if (challengerWinsArbitration(s)) return 0;
  if (proposerWinsArbitration(s)) return proposerBond(s) + challengerBond(s);
  return proposerBond(s);
}

function challengerEntitlement(s) {
  if (challengerBond(s) === 0) return 0;
  if (proposerWinsArbitration(s)) return 0;
  if (challengerWinsArbitration(s)) return proposerBond(s) + challengerBond(s);
  return challengerBond(s);
}

function bondsSettled(s) {
  return (
    bondClaimed(s) === bondDeposited(s) &&
    (proposerBond(s) === 0 || s.proposerClaimed) &&
    (challengerBond(s) === 0 || s.challengerClaimed)
  );
}

function isTerminalQuiescent(s) {
  return (
    isTerminalMarket(s) &&
    s.marketClaimed === payableEscrow(s) &&
    bondsSettled(s) &&
    s.vaultOpen === false &&
    s.vaultDust === 0
  );
}

const INVARIANTS = Object.freeze([
  {
    name: "MarketSolvency",
    check(s) {
      return (
        s.marketClaimed >= 0 &&
        s.marketRoundingDust >= 0 &&
        s.marketClaimed + s.marketRoundingDust <= C.MarketDeposited &&
        s.marketRoundingDust < C.WinnerCount &&
        s.marketClaimed <= payableEscrow(s)
      );
    },
  },
  {
    name: "BondVaultSolvency",
    check(s) {
      const deposited = bondDeposited(s);
      return (
        s.proposerPaid >= 0 &&
        s.challengerPaid >= 0 &&
        bondClaimed(s) <= deposited &&
        s.proposerPaid <= deposited &&
        s.challengerPaid <= deposited
      );
    },
  },
  {
    name: "NoPrematureProposal",
    check(s) {
      return s.optStatus === "NONE" || s.proposedAt >= s.observationStart;
    },
  },
  {
    name: "ChallengeWindowIntegrity",
    check(s) {
      if (s.marketPath !== "RESOLVER") return true;
      return (
        (s.optStatus === "PROPOSED" &&
          s.resolvedAt > s.challengeDeadline &&
          s.marketOutcome === s.propOutcome) ||
        (s.optStatus === "ARBITRATED" && s.marketOutcome === s.arbOutcome)
      );
    },
  },
  {
    name: "UnchallengedProposalResolvability",
    check(s, params) {
      if (!(s.optStatus === "PROPOSED" && s.marketPhase === "LOCKED_ACTIVE")) {
        return true;
      }
      const buffer = params?.settlementBuffer ?? C.SettlementBuffer;
      return (
        s.challengeDeadline < C.ResolveDeadlineEpoch &&
        C.ResolveDeadlineEpoch - s.challengeDeadline >= buffer
      );
    },
  },
]);

/**
 * Enumerates every enabled transition from `s`, mirroring `Next` in
 * `formal/OptimisticEscrow.tla`. `params.mutation` is only used by the
 * negative self-tests; normal verification runs with DEFAULT_PARAMS.
 */
function emitTransition(out, state, action, changes) {
  out.push({ action, next: { ...state, ...changes } });
}

function generateTransitions(s, params) {
  const out = [];
  const push = (action, changes) => emitTransition(out, s, action, changes);

  const terminal = isTerminalMarket(s);

  // TickClock: concrete time advances only while the market is not terminal.
  if (
    s.clock < C.MaxClock &&
    (s.marketPhase === "OPEN_PARTICIPATION" || s.marketPhase === "LOCKED_ACTIVE")
  ) {
    push("TickClock", { clock: s.clock + 1 });
  }

  if (s.marketPhase === "OPEN_PARTICIPATION") {
    if (s.clock < C.ExpiryEpoch) {
      push("AcceptOrCloseBetting", {
        marketPhase: "LOCKED_ACTIVE",
        observationStart: s.clock,
      });
    }
    push("CancelOpenBet", {
      marketPhase: "CANCELLED",
      marketPath: "CANCELLED",
      marketOutcome: 0,
      marketClaimed: C.MarketDeposited,
      marketRoundingDust: 0,
      resolvedAt: s.clock,
    });
    push("VoidUnmatchedPool", {
      marketPhase: "RESOLVED",
      marketPath: "UNMATCHED_VOID",
      marketOutcome: 0,
      marketRoundingDust: 0,
      resolvedAt: s.clock,
    });
  }

  // Solana optimistic vault: anyone may transfer unsolicited SPL dust while open.
  if (s.vaultOpen && s.vaultDust < C.MaxVaultDust) {
    push("DonateUnsolicitedVaultDust", { vaultDust: s.vaultDust + 1 });
  }

  // Propose(o): mutation A deliberately allows OPEN_PARTICIPATION; mutation B
  // deliberately shrinks the settlement buffer to zero.
  const proposePhaseOk =
    s.marketPhase === "LOCKED_ACTIVE" ||
    (params.mutation === "A" && s.marketPhase === "OPEN_PARTICIPATION");
  const buffer = params.settlementBuffer;
  if (
    proposePhaseOk &&
    s.optStatus === "NONE" &&
    (s.allowEarlyPropose || s.clock >= C.ExpiryEpoch) &&
    s.clock + C.ChallengeDuration + buffer <= C.ResolveDeadlineEpoch
  ) {
    for (const outcome of C.Outcomes) {
      push(`Propose(${outcome})`, {
        optStatus: "PROPOSED",
        propOutcome: outcome,
        proposedAt: s.clock,
        challengeDeadline: s.clock + C.ChallengeDuration,
      });
    }
  }

  if (
    s.marketPhase === "LOCKED_ACTIVE" &&
    s.optStatus === "PROPOSED" &&
    !s.proposerClaimed &&
    !s.challengerClaimed &&
    s.clock <= s.challengeDeadline
  ) {
    push("Challenge", { optStatus: "CHALLENGED" });
  }

  const arbitrateClaimLatchOk =
    params.mutation === "E" || (!s.proposerClaimed && !s.challengerClaimed);
  if (
    s.marketPhase === "LOCKED_ACTIVE" &&
    s.optStatus === "CHALLENGED" &&
    arbitrateClaimLatchOk &&
    s.clock <= C.ResolveDeadlineEpoch
  ) {
    for (const outcome of C.Outcomes) {
      push(`ArbitrateWinner(${outcome})`, {
        optStatus: "ARBITRATED",
        arbOutcome: outcome,
        arbMode: "WINNER",
      });
    }
    push("ArbitrateSplit", {
      optStatus: "ARBITRATED",
      arbOutcome: 0,
      arbMode: "SPLIT",
    });
  }

  // Mutation E models a malicious FakeCore reopening RESOLVED -> LOCKED_ACTIVE
  // without the claimed-flag latch in arbitrateDispute.
  if (
    params.mutation === "E" &&
    s.marketPhase === "RESOLVED" &&
    s.optStatus === "CHALLENGED" &&
    s.proposerClaimed &&
    !s.challengerClaimed
  ) {
    push("FakeCoreReopenAfterRefund", {
      marketPhase: "LOCKED_ACTIVE",
      marketPath: "NONE",
    });
  }

  if (
    s.marketPhase === "LOCKED_ACTIVE" &&
    s.clock <= C.ResolveDeadlineEpoch &&
    ((s.optStatus === "PROPOSED" && s.clock > s.challengeDeadline) ||
      s.optStatus === "ARBITRATED")
  ) {
    const outcome =
      s.optStatus === "PROPOSED" ? s.propOutcome : s.arbOutcome;
    push("ResolveViaOptimistic", {
      marketPhase: "RESOLVED",
      marketPath: "RESOLVER",
      resolvedAt: s.clock,
      marketOutcome: outcome,
      marketRoundingDust: outcome === 0 ? 0 : C.RoundingDust,
    });
  }

  if (s.marketPhase === "LOCKED_ACTIVE") {
    for (const outcome of C.Outcomes) {
      push(`MutualResolve(${outcome})`, {
        marketPhase: "RESOLVED",
        marketPath: "MUTUAL",
        resolvedAt: s.clock,
        marketOutcome: outcome,
        marketRoundingDust: outcome === 0 ? 0 : C.RoundingDust,
      });
    }
  }

  if (s.marketPhase === "LOCKED_ACTIVE" && s.clock > C.ResolveDeadlineEpoch) {
    push("TriggerTimeoutVoid", {
      marketPhase: "RESOLVED",
      marketPath: "TIMEOUT_VOID",
      resolvedAt: s.clock,
      marketOutcome: 0,
      marketRoundingDust: 0,
    });
  }

  if (s.marketPhase === "RESOLVED" && s.marketClaimed < payableEscrow(s)) {
    push("ClaimMarketEscrow", { marketClaimed: payableEscrow(s) });
  }

  const claimable = isBondClaimable(s);
  if (
    claimable &&
    proposerBond(s) > 0 &&
    !s.proposerClaimed &&
    proposerEntitlement(s) > 0
  ) {
    const winnerTakesAll = proposerWinsArbitration(s);
    const omitClaimed =
      params.mutation === "C" && s.marketPath === "TIMEOUT_VOID";
    const changes = {
      proposerPaid: s.proposerPaid + proposerEntitlement(s),
      proposerClaimed: omitClaimed ? s.proposerClaimed : true,
    };
    if (winnerTakesAll) changes.challengerClaimed = true;
    push("ClaimProposerBond", changes);
  }

  if (
    claimable &&
    challengerBond(s) > 0 &&
    !s.challengerClaimed &&
    challengerEntitlement(s) > 0
  ) {
    const winnerTakesAll = challengerWinsArbitration(s);
    const changes = {
      challengerPaid: s.challengerPaid + challengerEntitlement(s),
      challengerClaimed: true,
    };
    if (winnerTakesAll) changes.proposerClaimed = true;
    push("ClaimChallengerBond", changes);
  }

  if (s.vaultOpen && terminal && bondsSettled(s)) {
    if (params.mutation === "D") {
      // Bug D: require the vault token balance to already be zero instead of
      // sweeping unsolicited dust atomically during close.
      if (s.vaultDust === 0) {
        push("SweepDustAndCloseOptimisticVault", { vaultOpen: false });
      }
    } else {
      push("SweepDustAndCloseOptimisticVault", {
        vaultOpen: false,
        vaultDust: 0,
      });
    }
  }

  if (isTerminalQuiescent(s)) {
    push("TerminalStutter", {});
  }

  return out;
}


function formatTrace(trace) {
  if (!trace) return "<none>";
  return `allowEarlyPropose=${trace.initialAllowEarlyPropose}; [${trace.actions.join(" -> ")}]`;
}

function formatStateSummary(s) {
  return JSON.stringify({
    clock: s.clock,
    marketPhase: s.marketPhase,
    marketPath: s.marketPath,
    optStatus: s.optStatus,
    proposedAt: s.proposedAt,
    observationStart: s.observationStart,
    challengeDeadline: s.challengeDeadline,
    resolvedAt: s.resolvedAt,
    marketOutcome: s.marketOutcome,
    propOutcome: s.propOutcome,
    arbOutcome: s.arbOutcome,
    marketClaimed: s.marketClaimed,
    marketRoundingDust: s.marketRoundingDust,
    bondClaimed: bondClaimed(s),
    bondDeposited: bondDeposited(s),
    proposerPaid: s.proposerPaid,
    challengerPaid: s.challengerPaid,
    vaultDust: s.vaultDust,
    vaultOpen: s.vaultOpen,
  });
}

function explore(params = DEFAULT_PARAMS, options = {}) {
  const keyToIndex = new Map();
  const stateList = [];
  const parentList = [];
  const depthList = [];
  const reverseAdj = [];
  const outgoingNonStutter = [];
  const outgoingTotal = [];
  const violations = {};
  let transitionsCount = 0;
  let stutterTransitions = 0;
  let stopped = false;

  const stopOnInvariant = options.stopOnInvariant ?? null;

  const traceForIndex = (index) => {
    const actions = [];
    let current = index;
    let guard = 0;
    while (parentList[current] !== null && guard < 1000) {
      actions.push(parentList[current].action);
      current = parentList[current].prev;
      guard += 1;
    }
    actions.reverse();
    return {
      initialAllowEarlyPropose: stateList[current].allowEarlyPropose,
      actions,
    };
  };

  const register = (state, parentEdge, key = stateKey(state)) => {
    const index = stateList.length;
    keyToIndex.set(key, index);
    stateList.push(state);
    parentList.push(parentEdge);
    depthList.push(
      parentEdge === null ? 0 : depthList[parentEdge.prev] + 1,
    );
    reverseAdj.push([]);
    outgoingNonStutter.push(0);
    outgoingTotal.push(0);
    for (const invariant of INVARIANTS) {
      if (!violations[invariant.name] && !invariant.check(state, params)) {
        violations[invariant.name] = {
          state,
          index,
          trace: traceForIndex(index),
        };
      }
    }
    if (stopOnInvariant && violations[stopOnInvariant]) stopped = true;
    return index;
  };

  for (const allowEarlyPropose of [false, true]) {
    register(initialState(allowEarlyPropose), null);
    if (stopped) break;
  }

  for (let qi = 0; qi < stateList.length && !stopped; qi += 1) {
    const state = stateList[qi];
    const transitions = generateTransitions(state, params);
    for (const { action, next } of transitions) {
      const nextKey = stateKey(next);
      const toIndex = keyToIndex.get(nextKey);
      if (toIndex === undefined) {
        register(next, { prev: qi, action }, nextKey);
        const registeredIndex = stateList.length - 1;
        transitionsCount += 1;
        outgoingTotal[qi] += 1;
        if (action === "TerminalStutter") stutterTransitions += 1;
        else outgoingNonStutter[qi] += 1;
        reverseAdj[registeredIndex].push(qi);
        if (stopped) break;
      } else {
        transitionsCount += 1;
        outgoingTotal[qi] += 1;
        if (action === "TerminalStutter") stutterTransitions += 1;
        else outgoingNonStutter[qi] += 1;
        reverseAdj[toIndex].push(qi);
      }
    }
  }

  const stateCount = stateList.length;
  const quiescent = new Uint8Array(stateCount);
  const recoverable = new Uint8Array(stateCount);
  const reverseQueue = [];
  let quiescentCount = 0;
  for (let i = 0; i < stateCount; i += 1) {
    if (isTerminalQuiescent(stateList[i])) {
      quiescent[i] = 1;
      recoverable[i] = 1;
      reverseQueue.push(i);
      quiescentCount += 1;
    }
  }
  for (let qi = 0; qi < reverseQueue.length; qi += 1) {
    const index = reverseQueue[qi];
    const predecessors = reverseAdj[index];
    for (let pi = 0; pi < predecessors.length; pi += 1) {
      const predecessor = predecessors[pi];
      if (!recoverable[predecessor]) {
        recoverable[predecessor] = 1;
        reverseQueue.push(predecessor);
      }
    }
  }

  let deadlockedCount = 0;
  let unrecoverableCount = 0;
  let shortestUnrecoverable = null;
  for (let i = 0; i < stateCount; i += 1) {
    const hasAny = outgoingTotal[i] > 0;
    const hasProgress = outgoingNonStutter[i] > 0;
    if (!hasAny || (!hasProgress && !quiescent[i])) deadlockedCount += 1;
    if (!recoverable[i]) {
      unrecoverableCount += 1;
      if (
        shortestUnrecoverable === null ||
        depthList[i] < depthList[shortestUnrecoverable.index]
      ) {
        shortestUnrecoverable = {
          index: i,
          state: stateList[i],
          trace: traceForIndex(i),
        };
      }
    }
  }

  return {
    statesCount: stateCount,
    transitionsCount,
    stutterTransitions,
    violations,
    deadlockedCount,
    quiescentCount,
    unrecoverableCount,
    shortestUnrecoverable,
  };
}

const MUTATIONS = Object.freeze([
  {
    id: "A",
    title: "Allow Propose during OPEN_PARTICIPATION",
    mutation: "A",
    kind: "invariant",
    expected: "NoPrematureProposal",
  },
  {
    id: "B",
    title: "Allow Propose with SettlementBuffer = 0",
    mutation: "B",
    kind: "invariant",
    expected: "UnchallengedProposalResolvability",
  },
  {
    id: "C",
    title: "Forget proposerClaimed on TIMEOUT_VOID refund",
    mutation: "C",
    kind: "invariant",
    expected: "BondVaultSolvency",
  },
  {
    id: "D",
    title: "Gate vault close on vaultDust == 0 without sweeping",
    mutation: "D",
    kind: "recovery",
    expected: "UniversalFundRecovery",
  },
  {
    id: "E",
    title: "Allow non-monotonic FakeCore reopen + arbitrate after early CHALLENGED refund",
    mutation: "E",
    kind: "invariant",
    expected: "BondVaultSolvency",
  },
]);

function runMutations() {
  return MUTATIONS.map((spec) => {
    const params = {
      settlementBuffer: spec.id === "B" ? 0 : C.SettlementBuffer,
      mutation: spec.id,
    };
    const result =
      spec.kind === "invariant"
        ? explore(params, { stopOnInvariant: spec.expected })
        : explore(params);
    let found;
    let trace;
    let state;
    if (spec.kind === "invariant") {
      const violation = result.violations[spec.expected];
      found = Boolean(violation);
      trace = violation?.trace ?? null;
      state = violation?.state ?? null;
    } else {
      found = result.unrecoverableCount > 0;
      trace = result.shortestUnrecoverable?.trace ?? null;
      state = result.shortestUnrecoverable?.state ?? null;
    }
    return { ...spec, found, trace, state, result };
  });
}

function renderStatechart(mainResult) {
  return `%% OpenBet v1.1 coupled optimistic escrow + optimistic bond resolver + Solana vault dust/close
%% Generated by formal/verify-statechart.mjs; edit the model or template, never this file.
%% Bounds: Outcomes={0,1,2}, ExpiryEpoch=${C.ExpiryEpoch}, ChallengeDuration=${C.ChallengeDuration}, SettlementBuffer=${C.SettlementBuffer}, ResolveDeadlineEpoch=${C.ResolveDeadlineEpoch}, clock=0..${C.MaxClock}
%% allowEarlyPropose={false,true}; MarketDeposited=${C.MarketDeposited}; WinnerCount=${C.WinnerCount}; RoundingDust=${C.RoundingDust}; MaxVaultDust=${C.MaxVaultDust}
%% Reachable states: ${mainResult.statesCount}
%% Reachable transitions (including terminal stutter): ${mainResult.transitionsCount}
%% Terminal stutter self-loops: ${mainResult.stutterTransitions}
%% Deadlocked states: ${mainResult.deadlockedCount}
%% Unrecoverable states (AG EF TerminalQuiescent): ${mainResult.unrecoverableCount}
stateDiagram-v2
    direction LR

    state "Market Lifecycle (Core / Pool)" as MarketLifecycle {
        state "OPEN_PARTICIPATION (Core OPEN / Pool OPEN)" as OPEN_PARTICIPATION
        state "LOCKED_ACTIVE (observationStart set)" as LOCKED_ACTIVE
        state "CANCELLED (maker refunded)" as CANCELLED
        state "RESOLVED (claims + vault close)" as RESOLVED

        [*] --> OPEN_PARTICIPATION
        OPEN_PARTICIPATION --> LOCKED_ACTIVE : AcceptOrCloseBetting
        OPEN_PARTICIPATION --> CANCELLED : CancelOpenBet (immediate refund)
        OPEN_PARTICIPATION --> RESOLVED : VoidUnmatchedPool (UNMATCHED_VOID)
        LOCKED_ACTIVE --> RESOLVED : ResolveViaOptimistic
        LOCKED_ACTIVE --> RESOLVED : MutualResolve(0..2) (any clock)
        LOCKED_ACTIVE --> RESOLVED : TriggerTimeoutVoid (clock > ResolveDeadlineEpoch)
        RESOLVED --> RESOLVED : ClaimMarketEscrow
        RESOLVED --> RESOLVED : ClaimProposerBond / ClaimChallengerBond
        RESOLVED --> RESOLVED : TerminalStutter (quiescent)
        CANCELLED --> CANCELLED : TerminalStutter (quiescent)
        OPEN_PARTICIPATION --> OPEN_PARTICIPATION : TickClock / DonateUnsolicitedVaultDust
        LOCKED_ACTIVE --> LOCKED_ACTIVE : TickClock / DonateUnsolicitedVaultDust / ArbitrateWinner / ArbitrateSplit
    }

    state "OptimisticBondResolver" as OptimisticBondResolver {
        state "NONE" as OPT_NONE
        state "PROPOSED (proposer bond locked)" as OPT_PROPOSED
        state "CHALLENGED (challenger bond locked)" as OPT_CHALLENGED
        state "ARBITRATED (winner or split)" as OPT_ARBITRATED

        OPT_NONE --> OPT_PROPOSED : Propose(outcome) only in LOCKED_ACTIVE + buffer check
        OPT_PROPOSED --> OPT_CHALLENGED : Challenge (clock <= challengeDeadline)
        OPT_CHALLENGED --> OPT_ARBITRATED : ArbitrateWinner(outcome) / ArbitrateSplit
        OPT_PROPOSED --> RESOLVED : unchallenged finality (clock > challengeDeadline)
        OPT_ARBITRATED --> RESOLVED : ResolveViaOptimistic (clock <= ResolveDeadlineEpoch)
    }

    state "Solana Optimistic Vault" as SolanaOptimisticVault {
        state "OPEN (unsolicited dust possible)" as VAULT_OPEN
        state "CLOSED (dust swept, rent reclaimed)" as VAULT_CLOSED

        [*] --> VAULT_OPEN
        VAULT_OPEN --> VAULT_OPEN : DonateUnsolicitedVaultDust (+1 SPL unit)
        VAULT_OPEN --> VAULT_CLOSED : SweepDustAndCloseOptimisticVault (terminal + bonds settled)
    }

    note right of OPT_PROPOSED
        Propose requires LOCKED_ACTIVE, (allowEarlyPropose or clock >= ExpiryEpoch),
        and clock + ChallengeDuration + SettlementBuffer <= ResolveDeadlineEpoch.
        Therefore challengeDeadline < ResolveDeadlineEpoch always holds.
    end note
    note right of RESOLVED
        Verified reachable states: ${mainResult.statesCount}
        Verified reachable transitions (incl. TerminalStutter): ${mainResult.transitionsCount}
        Invariants: MarketSolvency, BondVaultSolvency, NoPrematureProposal,
        ChallengeWindowIntegrity, UnchallengedProposalResolvability.
        Graph: deadlockedStates=${mainResult.deadlockedCount}, unrecoverableStates=${mainResult.unrecoverableCount}.
    end note
    note right of VAULT_CLOSED
        CloseOptimisticState sweeps all vaultDust before closing; gating on
        vaultDust == 0 without sweeping leaves adversarial dust unrecoverable.
    end note
`;
}

function extractMermaidBlocks(markdown) {
  const blocks = [];
  const regex = /```mermaid\r?\n([\s\S]*?)```/g;
  let match;
  while ((match = regex.exec(markdown)) !== null) blocks.push(match[1]);
  return blocks;
}

function normalizeBlock(text) {
  return text.replace(/\r\n/g, "\n").trim();
}

function verifyAuditDocument(generated) {
  const problems = [];
  if (!fs.existsSync(AUDIT_PATH)) {
    problems.push("SECURITY_AUDIT.md is missing");
    return problems;
  }
  const audit = fs.readFileSync(AUDIT_PATH, "utf8");
  const blocks = extractMermaidBlocks(audit);
  const expected = normalizeBlock(generated);
  const hasMatchingDiagram = blocks.some(
    (block) => normalizeBlock(block) === expected,
  );
  if (!hasMatchingDiagram) {
    problems.push(
      "SECURITY_AUDIT.md embedded Mermaid stateDiagram-v2 is out of sync with formal/statechart.mmd",
    );
  }
  return problems;
}

function verifyTlaAndCfgParity() {
  const problems = [];
  if (!fs.existsSync(TLA_PATH)) {
    return ["formal/OptimisticEscrow.tla is missing"];
  }
  if (!fs.existsSync(CFG_PATH)) {
    return ["formal/OptimisticEscrow.cfg is missing"];
  }

  const tla = fs.readFileSync(TLA_PATH, "utf8");
  const cfg = fs.readFileSync(CFG_PATH, "utf8");

  if (!/^-{4,}\s*MODULE\s+OptimisticEscrow\s*-{4,}/m.test(tla)) {
    problems.push("OptimisticEscrow.tla is missing valid MODULE OptimisticEscrow header");
  }
  if (!/^={4,}\s*$/m.test(tla)) {
    problems.push("OptimisticEscrow.tla is missing closing ==== module delimiter");
  }

  // Detect invalid Ada/SQL-style `--` comments outside `(* ... *)` block comments.
  let inBlockComment = false;
  const tlaLines = tla.split(/\r?\n/);
  for (let idx = 0; idx < tlaLines.length; idx += 1) {
    const line = tlaLines[idx];
    if (line.includes("(*")) inBlockComment = true;
    if (!inBlockComment) {
      const trimmed = line.trim();
      if (
        trimmed.startsWith("--") &&
        !/^-+$/.test(trimmed) &&
        !/^-{4,}\s*MODULE\b/.test(trimmed)
      ) {
        problems.push(
          `OptimisticEscrow.tla:${idx + 1} uses invalid '--' comment syntax instead of '\\*'`,
        );
      }
    }
    if (line.includes("*)")) inBlockComment = false;
  }

  for (const constantName of Object.keys(C)) {
    if (!new RegExp(`\\b${constantName}\\b`).test(tla)) {
      problems.push(`OptimisticEscrow.tla is missing CONSTANT ${constantName}`);
    }
  }

  for (const varName of Object.keys(initialState(false))) {
    if (!new RegExp(`\\b${varName}\\b`).test(tla)) {
      problems.push(`OptimisticEscrow.tla is missing VARIABLE ${varName}`);
    }
  }

  const expectedActions = [
    "TickClock",
    "AcceptOrCloseBetting",
    "CancelOpenBet",
    "VoidUnmatchedPool",
    "DonateUnsolicitedVaultDust",
    "Propose",
    "Challenge",
    "ArbitrateWinner",
    "ArbitrateSplit",
    "ResolveViaOptimistic",
    "MutualResolve",
    "TriggerTimeoutVoid",
    "ClaimMarketEscrow",
    "ClaimProposerBond",
    "ClaimChallengerBond",
    "SweepDustAndCloseOptimisticVault",
    "TerminalStutter",
  ];
  for (const action of expectedActions) {
    if (!new RegExp(`^${action}(?:\\([^)]*\\))?\\s*==`, "m").test(tla)) {
      problems.push(`OptimisticEscrow.tla is missing operator definition ${action}`);
    }
  }

  if (!/^bondClaimable\s*==/m.test(tla)) {
    problems.push("OptimisticEscrow.tla is missing bondClaimable operator");
  }
  if (/proposerWinsArbitration[\s\S]{0,120}marketPath\s*=\s*"RESOLVER"/.test(tla)) {
    problems.push(
      "OptimisticEscrow.tla proposerWinsArbitration must not depend on marketPath = \"RESOLVER\"",
    );
  }

  const expectedInvariants = ["TypeOK", ...INVARIANTS.map((i) => i.name)];
  for (const invName of expectedInvariants) {
    if (!new RegExp(`^${invName}\\s*==`, "m").test(tla)) {
      problems.push(`OptimisticEscrow.tla is missing invariant ${invName}`);
    }
  }

  if (!/^SPECIFICATION\s+Spec\s*$/m.test(cfg)) {
    problems.push("OptimisticEscrow.cfg is missing 'SPECIFICATION Spec'");
  }

  for (const [key, value] of Object.entries(C)) {
    const expectedLiteral = Array.isArray(value)
      ? `{${value.join(", ")}}`
      : String(value);
    const escaped = expectedLiteral.replace(/[{}]/g, "\\$&").replace(/,\s*/g, ",\\s*");
    const re = new RegExp(`^\\s*${key}\\s*=\\s*${escaped}\\s*$`, "m");
    if (!re.test(cfg)) {
      problems.push(
        `OptimisticEscrow.cfg CONSTANT ${key} does not match expected '${expectedLiteral}'`,
      );
    }
  }

  for (const invName of expectedInvariants) {
    if (!new RegExp(`^\\s*${invName}\\s*$`, "m").test(cfg)) {
      problems.push(`OptimisticEscrow.cfg is missing INVARIANT ${invName}`);
    }
  }

  return problems;
}

function verifyAuditCounts(result) {
  const problems = [];
  if (!fs.existsSync(AUDIT_PATH)) return ["SECURITY_AUDIT.md is missing"];
  const audit = fs.readFileSync(AUDIT_PATH, "utf8");
  const marker =
    /<!--\s*formal-verify-counts:\s*states=(\d+)\s+transitions=(\d+)\s*-->/;
  const match = marker.exec(audit);
  if (!match) {
    problems.push(
      "SECURITY_AUDIT.md is missing <!-- formal-verify-counts: states=N transitions=M -->",
    );
  } else if (
    Number(match[1]) !== result.statesCount ||
    Number(match[2]) !== result.transitionsCount
  ) {
    problems.push(
      `SECURITY_AUDIT.md formal-verify-counts marker says states=${match[1]} transitions=${match[2]}, expected states=${result.statesCount} transitions=${result.transitionsCount}`,
    );
  }
  return problems;
}

function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--check");
  if (unknown.length > 0) {
    console.error(`Unknown argument(s): ${unknown.join(", ")}`);
    process.exit(1);
  }
  const checkMode = args.includes("--check");
  const failures = [];

  if (C.SettlementBuffer < 1) {
    failures.push("Static config error: SettlementBuffer must be >= 1");
  }

  const mainResult = explore(DEFAULT_PARAMS);

  for (const invariant of INVARIANTS) {
    if (mainResult.violations[invariant.name]) {
      const violation = mainResult.violations[invariant.name];
      failures.push(
        `Invariant ${invariant.name} violated: trace=${formatTrace(violation.trace)} state=${formatStateSummary(violation.state)}`,
      );
    }
  }
  if (mainResult.deadlockedCount > 0) {
    failures.push(
      `NoDeadlock violated: deadlockedStates=${mainResult.deadlockedCount}`,
    );
  }
  if (mainResult.unrecoverableCount > 0) {
    const bad = mainResult.shortestUnrecoverable;
    failures.push(
      `UniversalFundRecovery (AG EF TerminalQuiescent) violated: unrecoverableStates=${mainResult.unrecoverableCount} shortestTrace=${formatTrace(bad?.trace)} state=${formatStateSummary(bad?.state ?? {})}`,
    );
  }

  const mutationResults = runMutations();
  for (const mutation of mutationResults) {
    if (!mutation.found) {
      failures.push(
        `Negative mutation ${mutation.id} (${mutation.title}) was NOT caught by ${mutation.expected}`,
      );
    }
  }

  const generated = renderStatechart(mainResult);
  const statechartExists = fs.existsSync(STATECHART_PATH);
  const existing = statechartExists
    ? fs.readFileSync(STATECHART_PATH, "utf8")
    : null;

  let statechartStatus;
  if (checkMode) {
    if (!statechartExists) {
      failures.push("formal/statechart.mmd is missing");
      statechartStatus = "missing";
    } else if (existing !== generated) {
      failures.push(
        "formal/statechart.mmd is out of date (run node formal/verify-statechart.mjs to regenerate)",
      );
      statechartStatus = "DRIFT";
    } else {
      statechartStatus = "up-to-date";
    }
  } else {
    fs.writeFileSync(STATECHART_PATH, generated, "utf8");
    statechartStatus = "written";
  }

  const tlaCfgProblems = verifyTlaAndCfgParity();
  const auditProblems = verifyAuditCounts(mainResult);
  const auditDiagramProblems = verifyAuditDocument(generated);
  failures.push(...tlaCfgProblems, ...auditProblems, ...auditDiagramProblems);

  console.log("OpenBet v1.1 formal model checker (zero-dependency exhaustive BFS)");
  console.log(
    `  Bounds: Outcomes={0,1,2}, ExpiryEpoch=${C.ExpiryEpoch}, ChallengeDuration=${C.ChallengeDuration}, SettlementBuffer=${C.SettlementBuffer}, ResolveDeadlineEpoch=${C.ResolveDeadlineEpoch}, clock=0..${C.MaxClock}, MaxVaultDust=${C.MaxVaultDust}`,
  );
  console.log(
    `  Reachable states: ${mainResult.statesCount} | transitions: ${mainResult.transitionsCount} (terminal stutter self-loops: ${mainResult.stutterTransitions})`,
  );
  console.log(
    `  Quiescent terminal states: ${mainResult.quiescentCount} | deadlockedStates: ${mainResult.deadlockedCount} | unrecoverableStates: ${mainResult.unrecoverableCount}`,
  );
  console.log("  Safety invariants:");
  for (const invariant of INVARIANTS) {
    const ok = !mainResult.violations[invariant.name];
    console.log(`    [${ok ? "PASS" : "FAIL"}] ${invariant.name}`);
  }
  console.log(
    `    [${mainResult.deadlockedCount === 0 ? "PASS" : "FAIL"}] NoDeadlock`,
  );
  console.log(
    `    [${mainResult.unrecoverableCount === 0 ? "PASS" : "FAIL"}] UniversalFundRecovery (AG EF TerminalQuiescent via reverse BFS)`,
  );
  console.log("  Negative mutation self-tests:");
  for (const mutation of mutationResults) {
    console.log(
      `    [${mutation.found ? "PASS" : "FAIL"}] ${mutation.id}: ${mutation.title} -> caught by ${mutation.expected}`,
    );
    if (mutation.trace) {
      console.log(
        `      shortest counterexample: ${formatTrace(mutation.trace)}`,
      );
      if (mutation.state) {
        console.log(`      violating state: ${formatStateSummary(mutation.state)}`);
      }
    }
  }
  console.log(`  formal/statechart.mmd: ${statechartStatus}`);
  if (tlaCfgProblems.length === 0) {
    console.log("  formal/OptimisticEscrow.{tla,cfg}: syntax, constants, actions, and invariants verified");
  } else {
    for (const problem of tlaCfgProblems) {
      console.log(`  formal/OptimisticEscrow.{tla,cfg}: ${problem}`);
    }
  }
  if (auditProblems.length === 0 && auditDiagramProblems.length === 0) {
    console.log("  SECURITY_AUDIT.md: counts and embedded Mermaid diagram up to date");
  } else {
    for (const problem of [...auditProblems, ...auditDiagramProblems]) {
      console.log(`  SECURITY_AUDIT.md: ${problem}`);
    }
  }

  if (failures.length > 0) {
    console.error("\nFAILURES:");
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log(
    `\nRESULT: PASS (${checkMode ? "check mode" : "write mode"}) — states=${mainResult.statesCount}, transitions=${mainResult.transitionsCount}, mutations=${MUTATIONS.length}/${MUTATIONS.length} caught, deadlockedStates=0, unrecoverableStates=0`,
  );
}

main();
