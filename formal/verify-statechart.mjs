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
      push(`ArbitrateSplit(${outcome})`, {
        optStatus: "ARBITRATED",
        arbOutcome: outcome,
        arbMode: "SPLIT",
      });
    }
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
    stateList,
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
        OPT_CHALLENGED --> OPT_ARBITRATED : ArbitrateWinner(outcome) / ArbitrateSplit(outcome)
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

function tokenizeTla(source) {
  // Replace block comments (* ... *) and line comments \* ... with spaces preserving line/column coordinates.
  let cleaned = "";
  let i = 0;
  let blockDepth = 0;
  while (i < source.length) {
    if (blockDepth > 0) {
      if (source[i] === "(" && source[i + 1] === "*") {
        blockDepth += 1;
        cleaned += "  ";
        i += 2;
      } else if (source[i] === "*" && source[i + 1] === ")") {
        blockDepth -= 1;
        cleaned += "  ";
        i += 2;
      } else {
        cleaned += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    if (source[i] === "(" && source[i + 1] === "*") {
      blockDepth += 1;
      cleaned += "  ";
      i += 2;
      continue;
    }
    if (source[i] === "\\" && source[i + 1] === "*") {
      while (i < source.length && source[i] !== "\n") {
        cleaned += " ";
        i += 1;
      }
      continue;
    }
    cleaned += source[i];
    i += 1;
  }
  if (blockDepth !== 0) {
    throw new Error("Unclosed (* ... *) block comment in OptimisticEscrow.tla");
  }

  const lines = cleaned.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (/^-{4,}\s*MODULE\b/.test(trimmed) || /^-{4,}$/.test(trimmed) || /^={4,}$/.test(trimmed)) {
      return " ".repeat(line.length);
    }
    return line;
  });

  const tokens = [];
  const multiSymbols = ["==", "/\\", "\\/", "=>", "/=", "<=", ">=", "..", "<<", ">>"];
  const singleSymbols = new Set(["=", "<", ">", "+", "-", "~", "'", "(", ")", "{", "}", "[", "]", ",", ":", "_"]);

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    let col = 0;
    while (col < line.length) {
      const ch = line[col];
      if (/\s/.test(ch)) {
        col += 1;
        continue;
      }
      if (ch === '"') {
        let end = col + 1;
        while (end < line.length && line[end] !== '"') end += 1;
        if (end >= line.length) {
          throw new Error(`Unterminated string literal at OptimisticEscrow.tla:${lineIdx + 1}`);
        }
        tokens.push({ type: "string", value: line.slice(col + 1, end), line: lineIdx + 1, col: col + 1 });
        col = end + 1;
        continue;
      }
      if (/\d/.test(ch)) {
        let end = col;
        while (end < line.length && /\d/.test(line[end])) end += 1;
        tokens.push({ type: "number", value: Number(line.slice(col, end)), line: lineIdx + 1, col: col + 1 });
        col = end;
        continue;
      }
      if (ch === "\\") {
        const rest = line.slice(col);
        const bsMatch = /^\\(in|E|A)\b/.exec(rest);
        if (bsMatch) {
          tokens.push({ type: "sym", value: `\\${bsMatch[1]}`, line: lineIdx + 1, col: col + 1 });
          col += bsMatch[0].length;
          continue;
        }
      }
      const two = line.slice(col, col + 2);
      if (multiSymbols.includes(two)) {
        tokens.push({ type: "sym", value: two, line: lineIdx + 1, col: col + 1 });
        col += 2;
        continue;
      }
      if (singleSymbols.has(ch)) {
        tokens.push({ type: "sym", value: ch, line: lineIdx + 1, col: col + 1 });
        col += 1;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        let end = col;
        while (end < line.length && /[A-Za-z0-9_]/.test(line[end])) end += 1;
        tokens.push({ type: "ident", value: line.slice(col, end), line: lineIdx + 1, col: col + 1 });
        col = end;
        continue;
      }
      throw new Error(`Unexpected character '${ch}' at OptimisticEscrow.tla:${lineIdx + 1}:${col + 1}`);
    }
  }
  return tokens;
}

function parseTlaModule(source) {
  const tokens = tokenizeTla(source);
  let pos = 0;
  const peek = (offset = 0) => tokens[pos + offset] ?? null;
  const consume = () => tokens[pos++] ?? null;
  const expectSym = (val) => {
    const tok = consume();
    if (!tok || tok.type !== "sym" || tok.value !== val) {
      throw new Error(`Expected '${val}' at line ${tok?.line ?? "EOF"}, got '${tok?.value ?? "EOF"}'`);
    }
    return tok;
  };
  const expectIdent = (val) => {
    const tok = consume();
    if (!tok || tok.type !== "ident" || (val !== undefined && tok.value !== val)) {
      throw new Error(`Expected identifier ${val ?? ""} at line ${tok?.line ?? "EOF"}, got '${tok?.value ?? "EOF"}'`);
    }
    return tok;
  };

  const isTopDefStart = (idx = pos) => {
    const t0 = tokens[idx];
    if (!t0 || t0.type !== "ident") return false;
    if (["EXTENDS", "CONSTANTS", "CONSTANT", "VARIABLES", "VARIABLE", "IF", "THEN", "ELSE", "UNCHANGED", "TRUE", "FALSE", "BOOLEAN"].includes(t0.value)) {
      return false;
    }
    const t1 = tokens[idx + 1];
    if (t1 && t1.type === "sym" && t1.value === "==") return true;
    if (t1 && t1.type === "sym" && t1.value === "(") {
      let k = idx + 2;
      while (k < tokens.length && !(tokens[k].type === "sym" && tokens[k].value === ")")) k += 1;
      return Boolean(tokens[k + 1] && tokens[k + 1].type === "sym" && tokens[k + 1].value === "==");
    }
    return false;
  };

  const constants = [];
  const variables = [];
  const operators = new Map();

  while (peek()) {
    const tok = peek();
    if (tok.type === "ident" && tok.value === "EXTENDS") {
      consume();
      expectIdent();
      while (peek()?.type === "sym" && peek().value === ",") {
        consume();
        expectIdent();
      }
      continue;
    }
    if (tok.type === "ident" && (tok.value === "CONSTANTS" || tok.value === "CONSTANT")) {
      consume();
      constants.push(expectIdent().value);
      while (peek()?.type === "sym" && peek().value === ",") {
        consume();
        constants.push(expectIdent().value);
      }
      continue;
    }
    if (tok.type === "ident" && (tok.value === "VARIABLES" || tok.value === "VARIABLE")) {
      consume();
      variables.push(expectIdent().value);
      while (peek()?.type === "sym" && peek().value === ",") {
        consume();
        variables.push(expectIdent().value);
      }
      continue;
    }
    if (isTopDefStart()) {
      const nameTok = expectIdent();
      const params = [];
      if (peek()?.type === "sym" && peek().value === "(") {
        consume();
        if (!(peek()?.type === "sym" && peek().value === ")")) {
          params.push(expectIdent().value);
          while (peek()?.type === "sym" && peek().value === ",") {
            consume();
            params.push(expectIdent().value);
          }
        }
        expectSym(")");
      }
      expectSym("==");
      const body = parseExpr(1);
      if (operators.has(nameTok.value)) {
        throw new Error(`Duplicate operator definition '${nameTok.value}' at line ${nameTok.line}`);
      }
      operators.set(nameTok.value, { name: nameTok.value, params, body, line: nameTok.line });
      continue;
    }
    throw new Error(`Unexpected top-level token '${tok.value}' at OptimisticEscrow.tla:${tok.line}:${tok.col}`);
  }

  function canContinue(minCol) {
    const t = peek();
    if (!t) return false;
    if (minCol > 0 && isTopDefStart()) return false;
    if (minCol > 0 && t.col < minCol) return false;
    return true;
  }

  function parseExpr(minCol) {
    const t = peek();
    if (t && t.type === "sym" && (t.value === "/\\" || t.value === "\\/") && t.col >= minCol) {
      const bulletOp = t.value;
      const bulletCol = t.col;
      const items = [];
      while (
        peek() &&
        !isTopDefStart() &&
        peek().type === "sym" &&
        peek().value === bulletOp &&
        peek().col === bulletCol
      ) {
        consume();
        items.push(parseExpr(bulletCol + 1));
      }
      return { kind: bulletOp === "/\\" ? "and" : "or", items };
    }
    return parseImplies(minCol);
  }

  function parseImplies(minCol) {
    const left = parseOr(minCol);
    if (canContinue(minCol) && peek()?.type === "sym" && peek().value === "=>") {
      consume();
      const right = parseExpr(minCol);
      return { kind: "implies", left, right };
    }
    return left;
  }

  function parseOr(minCol) {
    const items = [parseAnd(minCol)];
    while (canContinue(minCol) && peek()?.type === "sym" && peek().value === "\\/") {
      consume();
      items.push(parseAnd(minCol));
    }
    return items.length === 1 ? items[0] : { kind: "or", items };
  }

  function parseAnd(minCol) {
    const items = [parsePrefix(minCol)];
    while (canContinue(minCol) && peek()?.type === "sym" && peek().value === "/\\") {
      consume();
      items.push(parsePrefix(minCol));
    }
    return items.length === 1 ? items[0] : { kind: "and", items };
  }

  function parsePrefix(minCol) {
    const t = peek();
    if (!t) throw new Error("Unexpected EOF in TLA+ expression");
    if (t.type === "sym" && t.value === "~") {
      consume();
      return { kind: "not", expr: parsePrefix(minCol) };
    }
    if (t.type === "ident" && t.value === "UNCHANGED") {
      consume();
      return { kind: "unchanged", target: parsePrimary(minCol) };
    }
    if (t.type === "sym" && (t.value === "\\E" || t.value === "\\A")) {
      const quant = consume().value;
      const param = expectIdent().value;
      expectSym("\\in");
      const domain = parseRange(0);
      expectSym(":");
      const body = parseExpr(minCol);
      return { kind: quant === "\\E" ? "exists" : "forall", param, domain, body };
    }
    return parseRel(minCol);
  }

  function parseRel(minCol) {
    const left = parseRange(minCol);
    const relOps = new Set(["=", "/=", "<", "<=", ">", ">=", "\\in"]);
    if (canContinue(minCol) && peek()?.type === "sym" && relOps.has(peek().value)) {
      const op = consume().value;
      const right = parseRange(minCol);
      return { kind: "rel", op, left, right };
    }
    return left;
  }

  function parseRange(minCol) {
    const left = parseAdd(minCol);
    if (canContinue(minCol) && peek()?.type === "sym" && peek().value === "..") {
      consume();
      const right = parseAdd(minCol);
      return { kind: "range", left, right };
    }
    return left;
  }

  function parseAdd(minCol) {
    let node = parsePrimary(minCol);
    while (canContinue(minCol) && peek()?.type === "sym" && (peek().value === "+" || peek().value === "-")) {
      const op = consume().value;
      const right = parsePrimary(minCol);
      node = { kind: "bin", op, left: node, right };
    }
    return node;
  }

  function parsePrimary(minCol) {
    const t = peek();
    if (!t) throw new Error("Unexpected EOF in TLA+ primary expression");
    if (t.type === "number") {
      consume();
      return { kind: "lit", value: t.value };
    }
    if (t.type === "string") {
      consume();
      return { kind: "lit", value: t.value };
    }
    if (t.type === "sym" && t.value === "[") {
      // Temporal [][Action]_vars
      consume();
      expectSym("]");
      expectSym("[");
      const action = expectIdent().value;
      expectSym("]");
      expectSym("_");
      const varsName = expectIdent().value;
      return { kind: "boxAction", action, varsName };
    }
    if (t.type === "sym" && t.value === "(") {
      consume();
      const inner = parseExpr(0);
      expectSym(")");
      return inner;
    }
    if (t.type === "sym" && t.value === "{") {
      consume();
      const items = [];
      if (!(peek()?.type === "sym" && peek().value === "}")) {
        items.push(parseExpr(0));
        while (peek()?.type === "sym" && peek().value === ",") {
          consume();
          items.push(parseExpr(0));
        }
      }
      expectSym("}");
      return { kind: "set", items };
    }
    if (t.type === "sym" && t.value === "<<") {
      consume();
      const items = [];
      if (!(peek()?.type === "sym" && peek().value === ">>")) {
        items.push(parseExpr(0));
        while (peek()?.type === "sym" && peek().value === ",") {
          consume();
          items.push(parseExpr(0));
        }
      }
      expectSym(">>");
      return { kind: "tuple", items };
    }
    if (t.type === "ident") {
      if (t.value === "IF") {
        consume();
        const cond = parseExpr(0);
        expectIdent("THEN");
        const thenBranch = parseExpr(0);
        expectIdent("ELSE");
        const elseBranch = parseExpr(minCol);
        return { kind: "if", cond, thenBranch, elseBranch };
      }
      consume();
      if (t.value === "TRUE") return { kind: "lit", value: true };
      if (t.value === "FALSE") return { kind: "lit", value: false };
      if (t.value === "BOOLEAN") return { kind: "lit", value: [false, true] };
      if (peek()?.type === "sym" && peek().value === "'") {
        consume();
        return { kind: "prime", name: t.value, line: t.line };
      }
      if (canContinue(minCol) && peek()?.type === "sym" && peek().value === "(") {
        consume();
        const args = [];
        if (!(peek()?.type === "sym" && peek().value === ")")) {
          args.push(parseExpr(0));
          while (peek()?.type === "sym" && peek().value === ",") {
            consume();
            args.push(parseExpr(0));
          }
        }
        expectSym(")");
        return { kind: "call", name: t.value, args, line: t.line };
      }
      return { kind: "ident", name: t.value, line: t.line };
    }
    throw new Error(`Unexpected token '${t.value}' at OptimisticEscrow.tla:${t.line}:${t.col}`);
  }

  return { constants, variables, operators };
}

function parseCfgFile(cfgText) {
  let specName = null;
  const constants = new Map();
  const invariants = [];
  let section = null;
  for (const rawLine of cfgText.split(/\r?\n/)) {
    const line = rawLine.replace(/\\\*.*$/, "").trim();
    if (!line) continue;
    const specMatch = /^SPECIFICATION\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(line);
    if (specMatch) {
      specName = specMatch[1];
      section = null;
      continue;
    }
    if (/^CONSTANTS?$/.test(line)) {
      section = "constants";
      continue;
    }
    if (/^INVARIANTS?$/.test(line)) {
      section = "invariants";
      continue;
    }
    const invMatch = /^INVARIANTS?\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(line);
    if (invMatch) {
      invariants.push(invMatch[1]);
      section = null;
      continue;
    }
    if (section === "invariants") {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(line)) {
        throw new Error(`Invalid INVARIANT entry in OptimisticEscrow.cfg: '${line}'`);
      }
      invariants.push(line);
      continue;
    }
    if (section === "constants") {
      const assignMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(line);
      if (!assignMatch) {
        throw new Error(`Invalid CONSTANT assignment in OptimisticEscrow.cfg: '${line}'`);
      }
      const [, key, rhs] = assignMatch;
      const trimmedRhs = rhs.trim();
      if (trimmedRhs.startsWith("{") && trimmedRhs.endsWith("}")) {
        const inner = trimmedRhs.slice(1, -1).trim();
        constants.set(
          key,
          inner === "" ? [] : inner.split(",").map((part) => Number(part.trim())),
        );
      } else if (/^-?\d+$/.test(trimmedRhs)) {
        constants.set(key, Number(trimmedRhs));
      } else {
        throw new Error(`Unsupported CONSTANT literal '${trimmedRhs}' for ${key}`);
      }
      continue;
    }
    throw new Error(`Unrecognized line in OptimisticEscrow.cfg: '${line}'`);
  }
  return { specName, constants, invariants };
}

function verifyTlaAndCfgParity(bfsResult, mutationResults = []) {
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
  if (problems.length > 0) return problems;

  let parsedTla;
  let parsedCfg;
  try {
    parsedTla = parseTlaModule(tla);
    parsedCfg = parseCfgFile(cfg);
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }

  const constSet = new Set(parsedTla.constants);
  const varSet = new Set(parsedTla.variables);
  const jsVars = Object.keys(initialState(false));
  for (const constantName of Object.keys(C)) {
    if (!constSet.has(constantName)) {
      problems.push(`OptimisticEscrow.tla is missing CONSTANT ${constantName}`);
    }
    if (!parsedCfg.constants.has(constantName)) {
      problems.push(`OptimisticEscrow.cfg is missing CONSTANT ${constantName}`);
    } else if (JSON.stringify(parsedCfg.constants.get(constantName)) !== JSON.stringify(C[constantName])) {
      problems.push(
        `OptimisticEscrow.cfg CONSTANT ${constantName} (${JSON.stringify(parsedCfg.constants.get(constantName))}) does not match JS model (${JSON.stringify(C[constantName])})`,
      );
    }
  }
  for (const varName of jsVars) {
    if (!varSet.has(varName)) {
      problems.push(`OptimisticEscrow.tla is missing VARIABLE ${varName}`);
    }
  }
  if (parsedTla.variables.length !== jsVars.length) {
    problems.push(`OptimisticEscrow.tla declares ${parsedTla.variables.length} VARIABLES, expected ${jsVars.length}`);
  }

  // Static identifier & arity validation across every operator body in OptimisticEscrow.tla.
  const checkScope = (node, localScope, opName) => {
    if (!node) return;
    switch (node.kind) {
      case "lit":
        return;
      case "ident":
        if (
          !localScope.has(node.name) &&
          !constSet.has(node.name) &&
          !varSet.has(node.name) &&
          !(parsedTla.operators.has(node.name) && parsedTla.operators.get(node.name).params.length === 0)
        ) {
          problems.push(`Undefined identifier '${node.name}' in operator '${opName}' (line ${node.line ?? "?"})`);
        }
        return;
      case "prime":
        if (!varSet.has(node.name)) {
          problems.push(`Primed non-variable '${node.name}' in operator '${opName}' (line ${node.line ?? "?"})`);
        }
        return;
      case "call": {
        const target = parsedTla.operators.get(node.name);
        if (!target) {
          problems.push(`Undefined operator '${node.name}' called in '${opName}' (line ${node.line ?? "?"})`);
        } else if (target.params.length !== node.args.length) {
          problems.push(
            `Arity mismatch calling '${node.name}' in '${opName}': expected ${target.params.length}, got ${node.args.length}`,
          );
        }
        for (const arg of node.args) checkScope(arg, localScope, opName);
        return;
      }
      case "boxAction":
        if (!parsedTla.operators.has(node.action)) {
          problems.push(`Undefined action operator '${node.action}' in '${opName}'`);
        }
        if (!parsedTla.operators.has(node.varsName) && !varSet.has(node.varsName)) {
          problems.push(`Undefined vars tuple '${node.varsName}' in '${opName}'`);
        }
        return;
      case "and":
      case "or":
      case "set":
      case "tuple":
        for (const item of node.items) checkScope(item, localScope, opName);
        return;
      case "not":
        checkScope(node.expr, localScope, opName);
        return;
      case "unchanged":
        checkScope(node.target, localScope, opName);
        return;
      case "if":
        checkScope(node.cond, localScope, opName);
        checkScope(node.thenBranch, localScope, opName);
        checkScope(node.elseBranch, localScope, opName);
        return;
      case "implies":
      case "rel":
      case "range":
      case "bin":
        checkScope(node.left, localScope, opName);
        checkScope(node.right, localScope, opName);
        return;
      case "exists":
      case "forall": {
        checkScope(node.domain, localScope, opName);
        const nextScope = new Set(localScope);
        nextScope.add(node.param);
        checkScope(node.body, nextScope, opName);
        return;
      }
      default:
        problems.push(`Unsupported AST node kind '${node.kind}' in '${opName}'`);
    }
  };

  for (const [opName, opDef] of parsedTla.operators.entries()) {
    checkScope(opDef.body, new Set(opDef.params), opName);
  }

  if (!parsedCfg.specName || !parsedTla.operators.has(parsedCfg.specName)) {
    problems.push(`OptimisticEscrow.cfg SPECIFICATION '${parsedCfg.specName ?? ""}' is not defined in OptimisticEscrow.tla`);
    return problems;
  }
  const specBody = parsedTla.operators.get(parsedCfg.specName).body;
  let initOpName = null;
  let nextOpName = null;
  if (
    specBody.kind === "and" &&
    specBody.items.length === 2 &&
    specBody.items[0].kind === "ident" &&
    specBody.items[1].kind === "boxAction"
  ) {
    initOpName = specBody.items[0].name;
    nextOpName = specBody.items[1].action;
  } else {
    problems.push(`SPECIFICATION '${parsedCfg.specName}' must have canonical form 'Init /\\ [][Next]_vars'`);
  }

  const expectedInvariants = ["TypeOK", ...INVARIANTS.map((i) => i.name)];
  for (const invName of expectedInvariants) {
    if (!parsedCfg.invariants.includes(invName)) {
      problems.push(`OptimisticEscrow.cfg is missing INVARIANT ${invName}`);
    }
    if (!parsedTla.operators.has(invName)) {
      problems.push(`OptimisticEscrow.tla is missing invariant operator ${invName}`);
    }
  }
  if (problems.length > 0) return problems;

  // Execute parsed OptimisticEscrow.tla + OptimisticEscrow.cfg directly across 100% of reachable states!
  const constEnv = Object.fromEntries(parsedCfg.constants.entries());
  const tlaEquals = (a, b) =>
    Array.isArray(a) || Array.isArray(b) ? JSON.stringify(a) === JSON.stringify(b) : a === b;
  const tlaIn = (elem, setVal) => Array.isArray(setVal) && setVal.some((item) => tlaEquals(elem, item));

  const evalValue = (node, state, env) => {
    switch (node.kind) {
      case "lit":
        return node.value;
      case "ident": {
        if (Object.prototype.hasOwnProperty.call(env, node.name)) return env[node.name];
        if (Object.prototype.hasOwnProperty.call(constEnv, node.name)) return constEnv[node.name];
        if (state && Object.prototype.hasOwnProperty.call(state, node.name)) return state[node.name];
        const op = parsedTla.operators.get(node.name);
        if (op && op.params.length === 0) return evalValue(op.body, state, env);
        throw new Error(`Unbound identifier '${node.name}' during TLA+ evaluation`);
      }
      case "call": {
        const op = parsedTla.operators.get(node.name);
        const callEnv = { ...env };
        for (let idx = 0; idx < op.params.length; idx += 1) {
          callEnv[op.params[idx]] = evalValue(node.args[idx], state, env);
        }
        return evalValue(op.body, state, callEnv);
      }
      case "set":
      case "tuple":
        return node.items.map((item) => evalValue(item, state, env));
      case "range": {
        const lo = evalValue(node.left, state, env);
        const hi = evalValue(node.right, state, env);
        const out = [];
        for (let v = lo; v <= hi; v += 1) out.push(v);
        return out;
      }
      case "bin": {
        const l = evalValue(node.left, state, env);
        const r = evalValue(node.right, state, env);
        return node.op === "+" ? l + r : l - r;
      }
      case "not":
        return !evalValue(node.expr, state, env);
      case "and":
        return node.items.every((item) => Boolean(evalValue(item, state, env)));
      case "or":
        return node.items.some((item) => Boolean(evalValue(item, state, env)));
      case "implies":
        return !evalValue(node.left, state, env) || Boolean(evalValue(node.right, state, env));
      case "if":
        return evalValue(node.cond, state, env)
          ? evalValue(node.thenBranch, state, env)
          : evalValue(node.elseBranch, state, env);
      case "exists": {
        const dom = evalValue(node.domain, state, env);
        return dom.some((val) => Boolean(evalValue(node.body, state, { ...env, [node.param]: val })));
      }
      case "forall": {
        const dom = evalValue(node.domain, state, env);
        return dom.every((val) => Boolean(evalValue(node.body, state, { ...env, [node.param]: val })));
      }
      case "rel": {
        const l = evalValue(node.left, state, env);
        const r = evalValue(node.right, state, env);
        if (node.op === "=") return tlaEquals(l, r);
        if (node.op === "/=") return !tlaEquals(l, r);
        if (node.op === "<") return l < r;
        if (node.op === "<=") return l <= r;
        if (node.op === ">") return l > r;
        if (node.op === ">=") return l >= r;
        if (node.op === "\\in") return tlaIn(l, r);
        throw new Error(`Unsupported relational op '${node.op}'`);
      }
      default:
        throw new Error(`Cannot evaluate action node '${node.kind}' as pure value`);
    }
  };

  const resolveUnchangedVars = (targetNode) => {
    if (targetNode.kind === "tuple") {
      return targetNode.items.map((item) => {
        if (item.kind !== "ident") throw new Error("UNCHANGED tuple item must be variable identifier");
        return item.name;
      });
    }
    if (targetNode.kind === "ident") {
      if (varSet.has(targetNode.name)) return [targetNode.name];
      const op = parsedTla.operators.get(targetNode.name);
      if (op) return resolveUnchangedVars(op.body);
    }
    throw new Error("Unsupported UNCHANGED target in OptimisticEscrow.tla");
  };

  const bindNextVar = (partialNext, varName, value) => {
    if (Object.prototype.hasOwnProperty.call(partialNext, varName)) {
      return tlaEquals(partialNext[varName], value) ? partialNext : null;
    }
    return { ...partialNext, [varName]: value };
  };

  const opBindsNextMemo = new Map();
  const nodeBindsNext = (node) => {
    if (!node || typeof node !== "object") return false;
    if (node.kind === "prime" || node.kind === "unchanged") return true;
    if (node.kind === "ident" && parsedTla.operators.has(node.name)) {
      if (opBindsNextMemo.has(node.name)) return opBindsNextMemo.get(node.name);
      opBindsNextMemo.set(node.name, false);
      const res = nodeBindsNext(parsedTla.operators.get(node.name).body);
      opBindsNextMemo.set(node.name, res);
      return res;
    }
    if (node.kind === "call" && parsedTla.operators.has(node.name)) {
      const opRes = opBindsNextMemo.has(node.name)
        ? opBindsNextMemo.get(node.name)
        : nodeBindsNext(parsedTla.operators.get(node.name).body);
      opBindsNextMemo.set(node.name, opRes);
      return opRes || node.args.some(nodeBindsNext);
    }
    for (const val of Object.values(node)) {
      if (Array.isArray(val) && val.some(nodeBindsNext)) return true;
      if (val && typeof val === "object" && nodeBindsNext(val)) return true;
    }
    return false;
  };

  const evalAction = (node, state, partialNext, env) => {
    if (state !== null && !nodeBindsNext(node)) {
      return evalValue(node, state, env) ? [partialNext] : [];
    }
    if (node.kind === "and") {
      let branches = [partialNext];
      for (const item of node.items) {
        const nextBranches = [];
        for (const branch of branches) {
          for (const out of evalAction(item, state, branch, env)) {
            nextBranches.push(out);
          }
        }
        branches = nextBranches;
        if (branches.length === 0) break;
      }
      return branches;
    }
    if (node.kind === "or") {
      const out = [];
      for (const item of node.items) {
        for (const branch of evalAction(item, state, partialNext, env)) out.push(branch);
      }
      return out;
    }
    if (node.kind === "exists") {
      const dom = evalValue(node.domain, state ?? partialNext, env);
      const out = [];
      for (const val of dom) {
        for (const branch of evalAction(node.body, state, partialNext, { ...env, [node.param]: val })) {
          out.push(branch);
        }
      }
      return out;
    }
    if (node.kind === "unchanged") {
      const names = resolveUnchangedVars(node.target);
      let next = partialNext;
      for (const v of names) {
        next = bindNextVar(next, v, state[v]);
        if (!next) return [];
      }
      return [next];
    }
    if (node.kind === "ident" && parsedTla.operators.has(node.name)) {
      const op = parsedTla.operators.get(node.name);
      return evalAction(op.body, state, partialNext, env);
    }
    if (node.kind === "call") {
      const op = parsedTla.operators.get(node.name);
      const callEnv = { ...env };
      for (let idx = 0; idx < op.params.length; idx += 1) {
        callEnv[op.params[idx]] = evalValue(node.args[idx], state ?? partialNext, env);
      }
      return evalAction(op.body, state, partialNext, callEnv);
    }
    if (node.kind === "rel") {
      if (state === null && node.left.kind === "ident" && varSet.has(node.left.name)) {
        if (node.op === "=") {
          const val = evalValue(node.right, partialNext, env);
          const next = bindNextVar(partialNext, node.left.name, val);
          return next ? [next] : [];
        }
        if (node.op === "\\in") {
          const dom = evalValue(node.right, partialNext, env);
          const out = [];
          for (const val of dom) {
            const next = bindNextVar(partialNext, node.left.name, val);
            if (next) out.push(next);
          }
          return out;
        }
      }
      if (state !== null && node.left.kind === "prime") {
        if (node.op === "=") {
          const val = evalValue(node.right, state, env);
          const next = bindNextVar(partialNext, node.left.name, val);
          return next ? [next] : [];
        }
        if (node.op === "\\in") {
          const dom = evalValue(node.right, state, env);
          const out = [];
          for (const val of dom) {
            const next = bindNextVar(partialNext, node.left.name, val);
            if (next) out.push(next);
          }
          return out;
        }
      }
    }
    return evalValue(node, state ?? partialNext, env) ? [partialNext] : [];
  };

  const finalizeNextState = (partial) => {
    const ordered = {};
    for (const v of jsVars) {
      if (!Object.prototype.hasOwnProperty.call(partial, v)) {
        throw new Error(`TLA+ transition left state variable '${v}' unassigned`);
      }
      ordered[v] = partial[v];
    }
    return ordered;
  };

  try {
    const rawTlaInitStates = evalAction(parsedTla.operators.get(initOpName).body, null, {}, {})
      .map((s) => finalizeNextState(s))
      .sort((a, b) => Number(a.allowEarlyPropose) - Number(b.allowEarlyPropose));
    for (const initState of rawTlaInitStates) {
      for (const invName of parsedCfg.invariants) {
        const holds = Boolean(evalValue(parsedTla.operators.get(invName).body, initState, {}));
        if (!holds) {
          problems.push(`OptimisticEscrow.tla Init state violates INVARIANT ${invName}`);
          return problems;
        }
      }
    }
    const rawJsInitStates = [initialState(false), initialState(true)];
    if (JSON.stringify(rawTlaInitStates) !== JSON.stringify(rawJsInitStates)) {
      problems.push("OptimisticEscrow.tla Init states diverge from verify-statechart.mjs initialState()");
      return problems;
    }

    const jsInvariantMap = new Map(INVARIANTS.map((inv) => [inv.name, inv]));
    const nextBody = parsedTla.operators.get(nextOpName).body;
    const syntheticAdversarialStates = [
      {
        ...initialState(true),
        clock: 0,
        marketPhase: "LOCKED_ACTIVE",
        observationStart: 0,
        optStatus: "PROPOSED",
        challengeDeadline: 1,
        proposerClaimed: true,
        proposerPaid: C.ProposerBond,
      },
      {
        ...initialState(true),
        clock: 0,
        marketPhase: "LOCKED_ACTIVE",
        observationStart: 0,
        optStatus: "CHALLENGED",
        challengeDeadline: 1,
        proposerClaimed: true,
        proposerPaid: C.ProposerBond,
      },
      {
        ...initialState(true),
        clock: 0,
        marketPhase: "LOCKED_ACTIVE",
        observationStart: 0,
        optStatus: "CHALLENGED",
        challengeDeadline: 1,
        challengerClaimed: true,
        challengerPaid: C.ChallengerBond,
      },
    ];
    const statesToVerify = bfsResult?.stateList ?? [];
    for (const state of statesToVerify) {
      for (const invName of parsedCfg.invariants) {
        const tlaHolds = Boolean(evalValue(parsedTla.operators.get(invName).body, state, {}));
        const jsInv = jsInvariantMap.get(invName);
        if (jsInv) {
          const jsHolds = Boolean(jsInv.check(state, DEFAULT_PARAMS));
          if (tlaHolds !== jsHolds) {
            problems.push(
              `OptimisticEscrow.tla INVARIANT ${invName} disagrees with JS check on state ${stateKey(state)} (tla=${tlaHolds}, js=${jsHolds})`,
            );
            return problems;
          }
        }
        if (!tlaHolds) {
          problems.push(
            `OptimisticEscrow.tla INVARIANT ${invName} failed on state ${stateKey(state)}`,
          );
          return problems;
        }
      }
      const tlaSuccs = evalAction(nextBody, state, {}, {})
        .map((nextPartial) => stateKey(finalizeNextState(nextPartial)))
        .sort();
      const jsSuccs = generateTransitions(state, DEFAULT_PARAMS)
        .map((edge) => stateKey(edge.next))
        .sort();
      if (tlaSuccs.length !== jsSuccs.length || tlaSuccs.some((val, idx) => val !== jsSuccs[idx])) {
        problems.push(
          `OptimisticEscrow.tla Next transition relation diverges from verify-statechart.mjs at state ${stateKey(state)} (tla=${tlaSuccs.length}, js=${jsSuccs.length})`,
        );
        return problems;
      }
    }

    // Reverse-prove every TLA+ invariant in OptimisticEscrow.tla so weakening any
    // formula (e.g. setting an invariant to TRUE) fails --check deterministically.
    const negativeInvariantProbes = [
      {
        invName: "TypeOK",
        label: "TypeOK non-boolean vaultOpen probe",
        state: { ...initialState(false), vaultOpen: 1 },
      },
      {
        invName: "MarketSolvency",
        label: "MarketSolvency over-claim probe",
        state: { ...initialState(false), marketPhase: "RESOLVED", marketClaimed: C.MarketDeposited + 1 },
      },
      {
        invName: "ChallengeWindowIntegrity",
        label: "ChallengeWindowIntegrity premature resolver finality probe",
        state: {
          ...initialState(false),
          clock: 1,
          marketPhase: "RESOLVED",
          marketPath: "RESOLVER",
          observationStart: 0,
          optStatus: "PROPOSED",
          challengeDeadline: 2,
          resolvedAt: 1,
        },
      },
      ...mutationResults
        .filter((m) => m.kind === "invariant" && m.state)
        .map((m) => ({
          invName: m.expected,
          label: `Mutation ${m.id} violating state`,
          state: m.state,
          params: { settlementBuffer: m.id === "B" ? 0 : C.SettlementBuffer },
        })),
    ];
    for (const probe of negativeInvariantProbes) {
      const tlaHolds = Boolean(evalValue(parsedTla.operators.get(probe.invName).body, probe.state, {}));
      if (tlaHolds) {
        problems.push(
          `OptimisticEscrow.tla INVARIANT ${probe.invName} unexpectedly passed on ${probe.label} (formula weakened or tautological)`,
        );
        return problems;
      }
      const jsInv = jsInvariantMap.get(probe.invName);
      if (jsInv && probe.invName !== "UnchallengedProposalResolvability") {
        const jsHolds = Boolean(jsInv.check(probe.state, probe.params ?? DEFAULT_PARAMS));
        if (tlaHolds !== jsHolds) {
          problems.push(
            `OptimisticEscrow.tla INVARIANT ${probe.invName} disagrees with JS check on ${probe.label}`,
          );
          return problems;
        }
      }
    }
    for (const advState of syntheticAdversarialStates) {
      const tlaSuccs = evalAction(nextBody, advState, {}, {})
        .map((nextPartial) => stateKey(finalizeNextState(nextPartial)))
        .sort();
      const jsSuccs = generateTransitions(advState, DEFAULT_PARAMS)
        .map((edge) => stateKey(edge.next))
        .sort();
      if (tlaSuccs.length !== jsSuccs.length || tlaSuccs.some((val, idx) => val !== jsSuccs[idx])) {
        problems.push(
          `OptimisticEscrow.tla claimed-latch guard diverges from verify-statechart.mjs on adversarial reopened state ${stateKey(advState)} (tla=${tlaSuccs.length}, js=${jsSuccs.length})`,
        );
        return problems;
      }
    }
  } catch (err) {
    problems.push(`TLA+ evaluation error: ${err instanceof Error ? err.message : String(err)}`);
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

  const tlaCfgProblems = verifyTlaAndCfgParity(mainResult, mutationResults);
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
    console.log(
      `  formal/OptimisticEscrow.{tla,cfg}: AST parsed, scope-checked, and directly evaluated across all ${mainResult.statesCount} states (100% transition & invariant parity)`,
    );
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
