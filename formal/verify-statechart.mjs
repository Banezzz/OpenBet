#!/usr/bin/env node
/**
 * Zero-dependency exhaustive model checker for OpenBet v1.1 + v1.2:
 *   - `formal/OptimisticEscrow.tla`: coupled Core/Pool escrow +
 *     OptimisticBondResolver + Solana optimistic-vault lifecycle.
 *   - `formal/OrderTombstone.tla`: fixed-odds partial-fill OrderAccount +
 *     9-byte OBCLOSED tombstone rent-reclamation lifecycle.
 *
 * The transition relations below are the executable mirrors of the two TLA+
 * specifications. Run without flags or with `--write` to regenerate
 * `formal/statechart.mmd`; run with `--check` to verify invariants, all eight
 * negative bug mutations (A-E, F-H), graph recovery properties, and
 * byte-for-byte Mermaid / SECURITY_AUDIT.md drift.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FORMAL_DIR = path.dirname(fileURLToPath(import.meta.url));
const TLA_PATH = path.join(FORMAL_DIR, "OptimisticEscrow.tla");
const CFG_PATH = path.join(FORMAL_DIR, "OptimisticEscrow.cfg");
const ORDER_TLA_PATH = path.join(FORMAL_DIR, "OrderTombstone.tla");
const ORDER_CFG_PATH = path.join(FORMAL_DIR, "OrderTombstone.cfg");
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

// ---------------------------------------------------------------------------
// v1.2 OrderTombstone model
// ---------------------------------------------------------------------------

const ORDER_C = Object.freeze({
  TotalMakerStake: 4,
  TotalTakerStake: 2,
  MatchedSlice: 2,
  Outcomes: Object.freeze([0, 1, 2]),
  MaxVaultDust: 1,
});

const ORDER_OPT_STATE_CODE = Object.freeze({
  NONE: 0,
  PROPOSED: 1,
  SETTLED_UNCLAIMED: 2,
  CLOSED: 3,
});

const ORDER_MARKET_ACCOUNT_STATE_CODE = Object.freeze({
  LIVE: 0,
  TOMBSTONED: 1,
  EMPTY: 2,
});

const ORDER_DEFAULT_PARAMS = Object.freeze({
  mutation: null,
});

function orderInitialState() {
  return {
    fillingOpen: true,
    cancelled: false,
    f1Filled: false,
    f2Filled: false,
    resolved: false,
    resolvedOutcome: 0,
    optState: "NONE",
    unmatchedWithdrawn: false,
    makerClaimed: false,
    f1Claimed: false,
    f2Claimed: false,
    f1ChildClosed: false,
    f2ChildClosed: false,
    tallyClosed: false,
    marketAccountState: "LIVE",
    vaultOpen: true,
    vaultDust: 0,
    reinitSucceeded: false,
    unmatchedPaid: 0,
    makerPaid: 0,
    f1Paid: 0,
    f2Paid: 0,
  };
}

/**
 * Collision-free 35-bit arithmetic state key for the OrderTombstone model.
 * Multiplication is used instead of 32-bit bitwise shifts so mutation states
 * with doubled unmatched payouts (e.g. unmatchedPaid = 8) cannot collide.
 */
function orderStateKey(s) {
  let key = 0;
  const add = (bits, value) => {
    key = key * 2 ** bits + value;
  };
  add(1, s.f1Filled ? 1 : 0);
  add(1, s.f2Filled ? 1 : 0);
  add(1, s.fillingOpen ? 1 : 0);
  add(1, s.cancelled ? 1 : 0);
  add(1, s.resolved ? 1 : 0);
  add(2, s.resolvedOutcome);
  add(2, ORDER_OPT_STATE_CODE[s.optState]);
  add(1, s.unmatchedWithdrawn ? 1 : 0);
  add(1, s.makerClaimed ? 1 : 0);
  add(1, s.f1Claimed ? 1 : 0);
  add(1, s.f2Claimed ? 1 : 0);
  add(1, s.f1ChildClosed ? 1 : 0);
  add(1, s.f2ChildClosed ? 1 : 0);
  add(1, s.tallyClosed ? 1 : 0);
  add(2, ORDER_MARKET_ACCOUNT_STATE_CODE[s.marketAccountState]);
  add(1, s.vaultOpen ? 1 : 0);
  add(1, s.vaultDust);
  add(1, s.reinitSucceeded ? 1 : 0);
  add(4, s.unmatchedPaid);
  add(4, s.makerPaid);
  add(3, s.f1Paid);
  add(3, s.f2Paid);
  return key;
}

function orderFilledTakerStake(s) {
  return (s.f1Filled ? 1 : 0) + (s.f2Filled ? 1 : 0);
}

function orderMatchedMakerStake(s) {
  return (
    (s.f1Filled ? ORDER_C.MatchedSlice : 0) +
    (s.f2Filled ? ORDER_C.MatchedSlice : 0)
  );
}

function orderUnmatchedMakerStake(s) {
  return ORDER_C.TotalMakerStake - orderMatchedMakerStake(s);
}

function orderTotalWithdrawn(s) {
  return s.unmatchedPaid + s.makerPaid + s.f1Paid + s.f2Paid;
}

function orderF1Entitlement(s) {
  if (!s.f1Filled) return 0;
  if (s.resolvedOutcome === 0) return 1;
  if (s.resolvedOutcome === 2) return 1 + ORDER_C.MatchedSlice;
  return 0;
}

function orderF2Entitlement(s) {
  if (!s.f2Filled) return 0;
  if (s.resolvedOutcome === 0) return 1;
  if (s.resolvedOutcome === 2) return 1 + ORDER_C.MatchedSlice;
  return 0;
}

function orderMakerMatchedEntitlement(s) {
  if (s.resolvedOutcome === 0) return orderMatchedMakerStake(s);
  if (s.resolvedOutcome === 1) {
    return orderMatchedMakerStake(s) + orderFilledTakerStake(s);
  }
  return 0;
}

function orderMakerRemainingPayout(s) {
  return (
    orderMakerMatchedEntitlement(s) +
    (s.unmatchedWithdrawn ? 0 : orderUnmatchedMakerStake(s))
  );
}

function orderOptimisticStateClosed(s) {
  return s.optState === "NONE" || s.optState === "CLOSED";
}

function orderAllOwedClaimsSettled(s) {
  const makerSettled =
    s.cancelled ||
    (s.resolved &&
      (s.makerClaimed || orderMakerRemainingPayout(s) === 0) &&
      (s.unmatchedWithdrawn || orderUnmatchedMakerStake(s) === 0));
  return (
    makerSettled &&
    (!s.f1Filled || s.f1Claimed || (s.resolved && s.resolvedOutcome === 1)) &&
    (!s.f2Filled || s.f2Claimed || (s.resolved && s.resolvedOutcome === 1))
  );
}

function orderF1ChildClosable(s) {
  return (
    s.f1Filled &&
    (s.f1Claimed || (s.resolved && s.resolvedOutcome === 1))
  );
}

function orderF2ChildClosable(s) {
  return (
    s.f2Filled &&
    (s.f2Claimed || (s.resolved && s.resolvedOutcome === 1))
  );
}

function orderTallyClosable(s) {
  return (
    s.cancelled ||
    s.resolved ||
    s.optState === "CLOSED" ||
    s.marketAccountState === "TOMBSTONED"
  );
}

function orderAllAccountsReclaimed(s) {
  return (
    s.marketAccountState === "TOMBSTONED" &&
    s.vaultOpen === false &&
    s.vaultDust === 0 &&
    orderOptimisticStateClosed(s) &&
    (!s.f1Filled || s.f1ChildClosed) &&
    (!s.f2Filled || s.f2ChildClosed) &&
    s.tallyClosed &&
    orderAllOwedClaimsSettled(s)
  );
}

const ORDER_INVARIANTS = Object.freeze([
  {
    name: "OrderVaultSolvency",
    check(s) {
      const withdrawn = orderTotalWithdrawn(s);
      const liability =
        ORDER_C.TotalMakerStake + orderFilledTakerStake(s);
      return (
        withdrawn <= liability &&
        (s.vaultOpen || withdrawn === liability)
      );
    },
  },
  {
    name: "NoDoubleUnmatchedPayout",
    check(s) {
      const unmatched = orderUnmatchedMakerStake(s);
      return (
        s.unmatchedPaid <= unmatched &&
        (!s.unmatchedWithdrawn || s.unmatchedPaid === unmatched)
      );
    },
  },
  {
    name: "TombstoneAntiResurrection",
    check(s) {
      return (
        s.reinitSucceeded === false &&
        (s.marketAccountState !== "TOMBSTONED" ||
          s.reinitSucceeded === false)
      );
    },
  },
  {
    name: "NoPrematureTombstone",
    check(s) {
      if (s.marketAccountState !== "TOMBSTONED") return true;
      return (
        (s.cancelled || s.resolved) &&
        orderAllOwedClaimsSettled(s) &&
        orderOptimisticStateClosed(s) &&
        s.vaultOpen === false
      );
    },
  },
  {
    name: "OrderIndependentChildClosure",
    check(s) {
      if (s.marketAccountState !== "TOMBSTONED") return true;
      return (
        (!s.f1Filled || s.f1ChildClosed || orderF1ChildClosable(s)) &&
        (!s.f2Filled || s.f2ChildClosed || orderF2ChildClosable(s)) &&
        (s.tallyClosed || orderTallyClosable(s))
      );
    },
  },
]);

/**
 * Enumerates every enabled OrderTombstone transition, mirroring `Next` in
 * `formal/OrderTombstone.tla`. `params.mutation` injects mutations F, G, and H
 * only for the negative self-tests.
 */
function orderGenerateTransitions(s, params) {
  const out = [];
  const push = (action, changes) => emitTransition(out, s, action, changes);
  const mutation = params.mutation;

  if (s.fillingOpen && !s.cancelled && !s.resolved && !s.f1Filled) {
    push("FillF1", { f1Filled: true });
  }
  if (s.fillingOpen && !s.cancelled && !s.resolved && !s.f2Filled) {
    push("FillF2", { f2Filled: true });
  }
  if (
    !s.cancelled &&
    !s.resolved &&
    !s.f1Filled &&
    !s.f2Filled &&
    s.vaultOpen &&
    s.marketAccountState === "LIVE"
  ) {
    push("CancelUnfilled", {
      fillingOpen: false,
      cancelled: true,
      makerClaimed: true,
      unmatchedWithdrawn: true,
      unmatchedPaid: s.unmatchedPaid + ORDER_C.TotalMakerStake,
    });
  }
  if (s.fillingOpen) {
    push("CloseFillingWindow", { fillingOpen: false });
  }

  const filledTaker = orderFilledTakerStake(s);
  const unmatchedMaker = orderUnmatchedMakerStake(s);

  if (
    !s.cancelled &&
    filledTaker > 0 &&
    (!s.fillingOpen || (s.f1Filled && s.f2Filled)) &&
    unmatchedMaker > 0 &&
    !s.unmatchedWithdrawn &&
    s.vaultOpen &&
    s.marketAccountState === "LIVE"
  ) {
    push("WithdrawUnmatchedMaker", {
      unmatchedPaid: s.unmatchedPaid + unmatchedMaker,
      unmatchedWithdrawn: true,
    });
  }

  if (
    !s.fillingOpen &&
    !s.cancelled &&
    !s.resolved &&
    filledTaker > 0 &&
    s.optState === "NONE" &&
    s.marketAccountState === "LIVE" &&
    s.vaultOpen
  ) {
    push("OpenOptimisticProposal", { optState: "PROPOSED" });
  }

  if (
    s.optState === "PROPOSED" &&
    s.resolved &&
    s.marketAccountState === "LIVE" &&
    s.vaultOpen
  ) {
    push("SettleOptimisticBonds", { optState: "SETTLED_UNCLAIMED" });
  }

  if (
    s.optState === "SETTLED_UNCLAIMED" &&
    s.marketAccountState === "LIVE"
  ) {
    push("CloseOptimisticStateAnyCaller", { optState: "CLOSED" });
  }

  if (
    !s.fillingOpen &&
    !s.cancelled &&
    !s.resolved &&
    s.marketAccountState === "LIVE" &&
    s.vaultOpen
  ) {
    if (filledTaker > 0) {
      // Enumerate MAKER_WINS first so BFS shortest mutation-F traces violate
      // both NoDoubleUnmatchedPayout and OrderVaultSolvency simultaneously.
      for (const outcome of [1, 2, 0]) {
        push(`ResolveOrder(${outcome})`, {
          resolved: true,
          resolvedOutcome: outcome,
        });
      }
    }
    push("TriggerTimeoutVoid", {
      resolved: true,
      resolvedOutcome: 0,
    });
  }

  if (
    s.resolved &&
    !s.cancelled &&
    !s.makerClaimed &&
    orderMakerRemainingPayout(s) > 0 &&
    s.vaultOpen &&
    s.marketAccountState === "LIVE"
  ) {
    const claimChanges = {
      unmatchedPaid: s.unmatchedWithdrawn
        ? s.unmatchedPaid
        : s.unmatchedPaid + unmatchedMaker,
      makerPaid: s.makerPaid + orderMakerMatchedEntitlement(s),
      makerClaimed: true,
      unmatchedWithdrawn:
        mutation === "F" ? s.unmatchedWithdrawn : true,
    };
    push("ClaimMaker", claimChanges);
  }

  if (
    s.resolved &&
    !s.cancelled &&
    s.f1Filled &&
    !s.f1Claimed &&
    orderF1Entitlement(s) > 0 &&
    s.vaultOpen &&
    s.marketAccountState === "LIVE"
  ) {
    push("ClaimF1", {
      f1Paid: s.f1Paid + orderF1Entitlement(s),
      f1Claimed: true,
    });
  }

  if (
    s.resolved &&
    !s.cancelled &&
    s.f2Filled &&
    !s.f2Claimed &&
    orderF2Entitlement(s) > 0 &&
    s.vaultOpen &&
    s.marketAccountState === "LIVE"
  ) {
    push("ClaimF2", {
      f2Paid: s.f2Paid + orderF2Entitlement(s),
      f2Claimed: true,
    });
  }

  if (s.vaultOpen && s.vaultDust < ORDER_C.MaxVaultDust) {
    push("DonateVaultDust", { vaultDust: s.vaultDust + 1 });
  }

  const optimisticClosedForTombstone =
    s.optState === "NONE" ||
    s.optState === "CLOSED" ||
    (mutation === "H" && s.optState === "SETTLED_UNCLAIMED");
  if (
    s.marketAccountState === "LIVE" &&
    s.vaultOpen &&
    (s.cancelled || s.resolved) &&
    orderAllOwedClaimsSettled(s) &&
    optimisticClosedForTombstone
  ) {
    const nextMarketAccountState =
      mutation === "G" && !s.tallyClosed ? "EMPTY" : "TOMBSTONED";
    push("CloseOrderToTombstone", {
      marketAccountState: nextMarketAccountState,
      vaultOpen: false,
      vaultDust: 0,
    });
  }

  if (
    s.f1Filled &&
    !s.f1ChildClosed &&
    (s.f1Claimed || (s.resolved && s.resolvedOutcome === 1))
  ) {
    push("CloseF1Child", { f1ChildClosed: true });
  }

  if (
    s.f2Filled &&
    !s.f2ChildClosed &&
    (s.f2Claimed || (s.resolved && s.resolvedOutcome === 1))
  ) {
    push("CloseF2Child", { f2ChildClosed: true });
  }

  if (
    !s.tallyClosed &&
    (s.cancelled ||
      s.resolved ||
      s.optState === "CLOSED" ||
      s.marketAccountState === "TOMBSTONED")
  ) {
    push("CloseVoteTally", { tallyClosed: true });
  }

  if (
    s.marketAccountState === "EMPTY" &&
    !s.reinitSucceeded
  ) {
    push("AttemptReinitSameSeed", {
      marketAccountState: "LIVE",
      reinitSucceeded: true,
    });
  }

  if (orderAllAccountsReclaimed(s)) {
    push("TerminalStutter", {});
  }

  return out;
}

function formatOrderTrace(trace) {
  if (!trace) return "<none>";
  return `[${trace.actions.join(" -> ")}]`;
}

function formatOrderStateSummary(s) {
  return JSON.stringify({
    fillingOpen: s.fillingOpen,
    cancelled: s.cancelled,
    f1Filled: s.f1Filled,
    f2Filled: s.f2Filled,
    resolved: s.resolved,
    resolvedOutcome: s.resolvedOutcome,
    optState: s.optState,
    unmatchedWithdrawn: s.unmatchedWithdrawn,
    makerClaimed: s.makerClaimed,
    f1Claimed: s.f1Claimed,
    f2Claimed: s.f2Claimed,
    f1ChildClosed: s.f1ChildClosed,
    f2ChildClosed: s.f2ChildClosed,
    tallyClosed: s.tallyClosed,
    marketAccountState: s.marketAccountState,
    vaultOpen: s.vaultOpen,
    vaultDust: s.vaultDust,
    reinitSucceeded: s.reinitSucceeded,
    unmatchedPaid: s.unmatchedPaid,
    makerPaid: s.makerPaid,
    f1Paid: s.f1Paid,
    f2Paid: s.f2Paid,
    totalWithdrawn: orderTotalWithdrawn(s),
    filledTakerStake: orderFilledTakerStake(s),
    matchedMakerStake: orderMatchedMakerStake(s),
    unmatchedMakerStake: orderUnmatchedMakerStake(s),
  });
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

function exploreModel(model, params = model.defaultParams, options = {}) {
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
      rootState: stateList[current],
      initialAllowEarlyPropose: stateList[current].allowEarlyPropose,
      actions,
    };
  };

  const register = (state, parentEdge, key = model.stateKey(state)) => {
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
    for (const invariant of model.invariants) {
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

  for (const initialStateValue of model.initialStates) {
    register(initialStateValue, null);
    if (stopped) break;
  }

  for (let qi = 0; qi < stateList.length && !stopped; qi += 1) {
    const state = stateList[qi];
    const transitions = model.generateTransitions(state, params);
    for (const { action, next } of transitions) {
      const nextKey = model.stateKey(next);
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
    if (model.isTerminalQuiescent(stateList[i])) {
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

const ESCROW_MODEL = Object.freeze({
  name: "OptimisticEscrow",
  tlaPath: TLA_PATH,
  cfgPath: CFG_PATH,
  constants: C,
  initialStates: Object.freeze([initialState(false), initialState(true)]),
  defaultParams: DEFAULT_PARAMS,
  invariants: INVARIANTS,
  stateKey,
  generateTransitions,
  isTerminalQuiescent,
  sortInitStates: (a, b) =>
    Number(a.allowEarlyPropose) - Number(b.allowEarlyPropose),
  invariantProbes: Object.freeze([
    {
      invName: "TypeOK",
      label: "TypeOK non-boolean vaultOpen probe",
      state: { ...initialState(false), vaultOpen: 1 },
    },
    {
      invName: "MarketSolvency",
      label: "MarketSolvency over-claim probe",
      state: {
        ...initialState(false),
        marketPhase: "RESOLVED",
        marketClaimed: C.MarketDeposited + 1,
      },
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
  ]),
  syntheticStates: Object.freeze([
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
  ]),
});

const ORDER_MODEL = Object.freeze({
  name: "OrderTombstone",
  tlaPath: ORDER_TLA_PATH,
  cfgPath: ORDER_CFG_PATH,
  constants: ORDER_C,
  initialStates: Object.freeze([orderInitialState()]),
  defaultParams: ORDER_DEFAULT_PARAMS,
  invariants: ORDER_INVARIANTS,
  stateKey: orderStateKey,
  generateTransitions: orderGenerateTransitions,
  isTerminalQuiescent: orderAllAccountsReclaimed,
  sortInitStates: () => 0,
  invariantProbes: Object.freeze([
    {
      invName: "TypeOK",
      label: "TypeOK non-boolean vaultOpen probe",
      state: { ...orderInitialState(), vaultOpen: 1 },
    },
    {
      invName: "OrderVaultSolvency",
      label: "OrderVaultSolvency over-withdraw probe",
      state: {
        ...orderInitialState(),
        makerPaid: ORDER_C.TotalMakerStake + 1,
      },
    },
    {
      invName: "NoDoubleUnmatchedPayout",
      label: "NoDoubleUnmatchedPayout duplicate unmatched probe",
      state: {
        ...orderInitialState(),
        unmatchedPaid: 1,
        unmatchedWithdrawn: true,
      },
    },
    {
      invName: "TombstoneAntiResurrection",
      label: "TombstoneAntiResurrection reinit probe",
      state: {
        ...orderInitialState(),
        reinitSucceeded: true,
      },
    },
    {
      invName: "NoPrematureTombstone",
      label: "NoPrematureTombstone unclaimed/open-vault probe",
      state: {
        ...orderInitialState(),
        marketAccountState: "TOMBSTONED",
        vaultOpen: false,
      },
    },
    {
      invName: "OrderIndependentChildClosure",
      label: "OrderIndependentChildClosure blocked child probe",
      state: {
        ...orderInitialState(),
        marketAccountState: "TOMBSTONED",
        resolved: true,
        resolvedOutcome: 0,
        makerClaimed: true,
        f1Filled: true,
        f1Claimed: false,
        f1ChildClosed: false,
        tallyClosed: true,
        vaultOpen: false,
      },
    },
  ]),
  syntheticStates: Object.freeze([
    {
      ...orderInitialState(),
      fillingOpen: false,
      cancelled: true,
      resolved: true,
      resolvedOutcome: 0,
      makerClaimed: true,
      optState: "SETTLED_UNCLAIMED",
    },
    {
      ...orderInitialState(),
      fillingOpen: false,
      cancelled: true,
      f1Filled: true,
      f1Claimed: true,
      f1ChildClosed: false,
      resolved: true,
      resolvedOutcome: 0,
      makerClaimed: true,
      optState: "CLOSED",
      marketAccountState: "TOMBSTONED",
      vaultOpen: false,
      vaultDust: 0,
      tallyClosed: false,
      unmatchedWithdrawn: true,
      unmatchedPaid: 2,
      makerPaid: 2,
      f1Paid: 1,
      f2Paid: 0,
    },
  ]),
});

function explore(params = DEFAULT_PARAMS, options = {}) {
  return exploreModel(ESCROW_MODEL, params, options);
}

function exploreOrder(params = ORDER_DEFAULT_PARAMS, options = {}) {
  return exploreModel(ORDER_MODEL, params, options);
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

const ORDER_MUTATIONS = Object.freeze([
  {
    id: "F",
    title: "Omit unmatchedWithdrawn latch inside ClaimMaker",
    mutation: "F",
    kind: "invariant",
    expected: "NoDoubleUnmatchedPayout",
    also: Object.freeze(["OrderVaultSolvency"]),
  },
  {
    id: "G",
    title: "Close OrderAccount to 0-byte EMPTY instead of 9-byte OBCLOSED while VoteTally is open",
    mutation: "G",
    kind: "invariant",
    expected: "TombstoneAntiResurrection",
  },
  {
    id: "H",
    title: "Allow CloseOrderToTombstone while optState = SETTLED_UNCLAIMED",
    mutation: "H",
    kind: "invariant",
    expected: "NoPrematureTombstone",
    also: Object.freeze(["UniversalRentRecovery"]),
    full: true,
  },
]);

function runMutationsForModel(model, specs) {
  return specs.map((spec) => {
    const params =
      model === ESCROW_MODEL
        ? {
            settlementBuffer: spec.id === "B" ? 0 : C.SettlementBuffer,
            mutation: spec.id,
          }
        : { ...model.defaultParams, mutation: spec.id };
    const result = spec.full
      ? exploreModel(model, params)
      : spec.kind === "invariant"
        ? exploreModel(model, params, { stopOnInvariant: spec.expected })
        : exploreModel(model, params);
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
    const also = (spec.also ?? []).map((property) => {
      if (
        property === "UniversalFundRecovery" ||
        property === "UniversalRentRecovery"
      ) {
        return { name: property, found: result.unrecoverableCount > 0 };
      }
      return {
        name: property,
        found: Boolean(result.violations[property]),
      };
    });
    return { ...spec, params, found, trace, state, also, result };
  });
}

function runMutations() {
  return runMutationsForModel(ESCROW_MODEL, MUTATIONS);
}

function runOrderMutations() {
  return runMutationsForModel(ORDER_MODEL, ORDER_MUTATIONS);
}

function renderStatechart(mainResult, orderResult) {
  return `%% OpenBet v1.2 coupled optimistic escrow + fixed-odds partial-fill Order + 9-byte OBCLOSED tombstone
%% Generated by formal/verify-statechart.mjs; edit the model or template, never this file.
%% OptimisticEscrow bounds: Outcomes={0,1,2}, ExpiryEpoch=${C.ExpiryEpoch}, ChallengeDuration=${C.ChallengeDuration}, SettlementBuffer=${C.SettlementBuffer}, ResolveDeadlineEpoch=${C.ResolveDeadlineEpoch}, clock=0..${C.MaxClock}
%% OptimisticEscrow allowEarlyPropose={false,true}; MarketDeposited=${C.MarketDeposited}; WinnerCount=${C.WinnerCount}; RoundingDust=${C.RoundingDust}; MaxVaultDust=${C.MaxVaultDust}
%% OptimisticEscrow reachable states: ${mainResult.statesCount}
%% OptimisticEscrow reachable transitions (including terminal stutter): ${mainResult.transitionsCount}
%% OptimisticEscrow terminal stutter self-loops: ${mainResult.stutterTransitions}
%% OptimisticEscrow deadlocked states: ${mainResult.deadlockedCount}
%% OptimisticEscrow unrecoverable states (AG EF TerminalQuiescent): ${mainResult.unrecoverableCount}
%% OrderTombstone bounds: TotalMakerStake=${ORDER_C.TotalMakerStake}, TotalTakerStake=${ORDER_C.TotalTakerStake}, MatchedSlice=${ORDER_C.MatchedSlice}, Outcomes={0,1,2}, MaxVaultDust=${ORDER_C.MaxVaultDust}
%% OrderTombstone reachable states: ${orderResult.statesCount}
%% OrderTombstone reachable transitions (including terminal stutter): ${orderResult.transitionsCount}
%% OrderTombstone terminal stutter self-loops: ${orderResult.stutterTransitions}
%% OrderTombstone deadlocked states: ${orderResult.deadlockedCount}
%% OrderTombstone unrecoverable states (AG EF AllAccountsReclaimed): ${orderResult.unrecoverableCount}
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

    state "OrderTombstone Lifecycle (OpenBetOrder / OrderAccount)" as OrderLifecycle {
        state "FILLING_OPEN (2 fillers, matchedSlice=2 per unit)" as ORDER_FILLING
        state "FILLING_CLOSED / CANCELLED" as ORDER_CLOSED
        state "RESOLVED (VOID / MAKER_WINS / TAKERS_WIN)" as ORDER_RESOLVED
        state "TOMBSTONED (9-byte OBCLOSED)" as ORDER_TOMBSTONED
        state "EMPTY (mutation G only)" as ORDER_EMPTY

        [*] --> ORDER_FILLING
        ORDER_FILLING --> ORDER_FILLING : FillF1 / FillF2 / DonateVaultDust
        ORDER_FILLING --> ORDER_CLOSED : CancelUnfilled / CloseFillingWindow
        ORDER_CLOSED --> ORDER_CLOSED : WithdrawUnmatchedMaker / DonateVaultDust / OpenOptimisticProposal
        ORDER_CLOSED --> ORDER_RESOLVED : ResolveOrder(0..2) / TriggerTimeoutVoid
        ORDER_RESOLVED --> ORDER_RESOLVED : ClaimMaker / ClaimF1 / ClaimF2 / DonateVaultDust
        ORDER_RESOLVED --> ORDER_TOMBSTONED : CloseOrderToTombstone (claims settled, opt closed, vault swept)
        ORDER_TOMBSTONED --> ORDER_TOMBSTONED : CloseF1Child / CloseF2Child / CloseVoteTally / TerminalStutter
        ORDER_TOMBSTONED --> ORDER_EMPTY : Mutation G (0-byte EMPTY while VoteTally open)
        ORDER_EMPTY --> ORDER_TOMBSTONED : AttemptReinitSameSeed rejected normally
    }

    state "Order Optional Optimistic State" as OrderOptimisticState {
        state "NONE" as ORDER_OPT_NONE
        state "PROPOSED" as ORDER_OPT_PROPOSED
        state "SETTLED_UNCLAIMED" as ORDER_OPT_SETTLED
        state "CLOSED" as ORDER_OPT_CLOSED

        ORDER_OPT_NONE --> ORDER_OPT_PROPOSED : OpenOptimisticProposal
        ORDER_OPT_PROPOSED --> ORDER_OPT_SETTLED : SettleOptimisticBonds (resolved)
        ORDER_OPT_SETTLED --> ORDER_OPT_CLOSED : CloseOptimisticStateAnyCaller
    }

    state "Order Tombstone Child Rent Recovery" as OrderChildren {
        state "F1 OrderFill open" as ORDER_F1_OPEN
        state "F1 OrderFill closed" as ORDER_F1_CLOSED
        state "F2 OrderFill open" as ORDER_F2_OPEN
        state "F2 OrderFill closed" as ORDER_F2_CLOSED
        state "VoteTally open" as ORDER_TALLY_OPEN
        state "VoteTally closed" as ORDER_TALLY_CLOSED

        ORDER_F1_OPEN --> ORDER_F1_CLOSED : CloseF1Child (claimed or losing; allowed after tombstone)
        ORDER_F2_OPEN --> ORDER_F2_CLOSED : CloseF2Child (claimed or losing; allowed after tombstone)
        ORDER_TALLY_OPEN --> ORDER_TALLY_CLOSED : CloseVoteTally (allowed after tombstone)
    }

    note right of OPT_PROPOSED
        Propose requires LOCKED_ACTIVE, (allowEarlyPropose or clock >= ExpiryEpoch),
        and clock + ChallengeDuration + SettlementBuffer <= ResolveDeadlineEpoch.
        Therefore challengeDeadline < ResolveDeadlineEpoch always holds.
    end note
    note right of RESOLVED
        OptimisticEscrow verified reachable states: ${mainResult.statesCount}
        Verified reachable transitions (incl. TerminalStutter): ${mainResult.transitionsCount}
        Invariants: MarketSolvency, BondVaultSolvency, NoPrematureProposal,
        ChallengeWindowIntegrity, UnchallengedProposalResolvability.
        Graph: deadlockedStates=${mainResult.deadlockedCount}, unrecoverableStates=${mainResult.unrecoverableCount}.
    end note
    note right of VAULT_CLOSED
        CloseOptimisticState sweeps all vaultDust before closing; gating on
        vaultDust == 0 without sweeping leaves adversarial dust unrecoverable.
    end note
    note right of ORDER_TOMBSTONED
        OrderTombstone verified reachable states: ${orderResult.statesCount}
        Verified reachable transitions (incl. TerminalStutter): ${orderResult.transitionsCount}
        Invariants: OrderVaultSolvency, NoDoubleUnmatchedPayout, TombstoneAntiResurrection,
        NoPrematureTombstone, OrderIndependentChildClosure.
        Graph: deadlockedStates=${orderResult.deadlockedCount}, unrecoverableStates=${orderResult.unrecoverableCount}.
        Normal close writes the 9-byte OBCLOSED tombstone; 0-byte EMPTY would allow seed reinit.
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

function tokenizeTla(source, fileName = "OptimisticEscrow.tla") {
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
    throw new Error(`Unclosed (* ... *) block comment in ${fileName}`);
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
          throw new Error(`Unterminated string literal at ${fileName}:${lineIdx + 1}`);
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
      throw new Error(`Unexpected character '${ch}' at ${fileName}:${lineIdx + 1}:${col + 1}`);
    }
  }
  return tokens;
}

function parseTlaModule(source, fileName = "OptimisticEscrow.tla") {
  const tokens = tokenizeTla(source, fileName);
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
    throw new Error(`Unexpected top-level token '${tok.value}' at ${fileName}:${tok.line}:${tok.col}`);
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
    throw new Error(`Unexpected token '${t.value}' at ${fileName}:${t.line}:${t.col}`);
  }

  return { constants, variables, operators };
}

function parseCfgFile(cfgText, fileName = "OptimisticEscrow.cfg") {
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
        throw new Error(`Invalid INVARIANT entry in ${fileName}: '${line}'`);
      }
      invariants.push(line);
      continue;
    }
    if (section === "constants") {
      const assignMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(line);
      if (!assignMatch) {
        throw new Error(`Invalid CONSTANT assignment in ${fileName}: '${line}'`);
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
    throw new Error(`Unrecognized line in ${fileName}: '${line}'`);
  }
  return { specName, constants, invariants };
}

function verifyTlaAndCfgParity(model, bfsResult, mutationResults = []) {
  const problems = [];
  const modelName = model.name;
  const modelConstants = model.constants;
  const modelInitialStates = model.initialStates;
  const modelDefaultParams = model.defaultParams;
  const modelInvariants = model.invariants;
  const modelStateKey = model.stateKey;
  const modelGenerateTransitions = model.generateTransitions;
  if (!fs.existsSync(model.tlaPath)) {
    return [`formal/${modelName}.tla is missing`];
  }
  if (!fs.existsSync(model.cfgPath)) {
    return [`formal/${modelName}.cfg is missing`];
  }

  const tla = fs.readFileSync(model.tlaPath, "utf8");
  const cfg = fs.readFileSync(model.cfgPath, "utf8");

  const moduleHeader = new RegExp(
    `^-{4,}\\s*MODULE\\s+${modelName}\\s*-{4,}`,
    "m",
  );
  if (!moduleHeader.test(tla)) {
    problems.push(`${modelName}.tla is missing valid MODULE ${modelName} header`);
  }
  if (!/^={4,}\s*$/m.test(tla)) {
    problems.push(`${modelName}.tla is missing closing ==== module delimiter`);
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
          `${modelName}.tla:${idx + 1} uses invalid '--' comment syntax instead of '\\*'`,
        );
      }
    }
    if (line.includes("*)")) inBlockComment = false;
  }
  if (problems.length > 0) return problems;

  let parsedTla;
  let parsedCfg;
  try {
    parsedTla = parseTlaModule(tla, `${modelName}.tla`);
    parsedCfg = parseCfgFile(cfg, `${modelName}.cfg`);
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }

  const constSet = new Set(parsedTla.constants);
  const varSet = new Set(parsedTla.variables);
  const jsVars = Object.keys(modelInitialStates[0]);
  for (const constantName of Object.keys(modelConstants)) {
    if (!constSet.has(constantName)) {
      problems.push(`${modelName}.tla is missing CONSTANT ${constantName}`);
    }
    if (!parsedCfg.constants.has(constantName)) {
      problems.push(`${modelName}.cfg is missing CONSTANT ${constantName}`);
    } else if (
      JSON.stringify(parsedCfg.constants.get(constantName)) !==
      JSON.stringify(modelConstants[constantName])
    ) {
      problems.push(
        `${modelName}.cfg CONSTANT ${constantName} (${JSON.stringify(parsedCfg.constants.get(constantName))}) does not match JS model (${JSON.stringify(modelConstants[constantName])})`,
      );
    }
  }
  for (const varName of jsVars) {
    if (!varSet.has(varName)) {
      problems.push(`${modelName}.tla is missing VARIABLE ${varName}`);
    }
  }
  if (parsedTla.variables.length !== jsVars.length) {
    problems.push(
      `${modelName}.tla declares ${parsedTla.variables.length} VARIABLES, expected ${jsVars.length}`,
    );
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
    problems.push(
      `${modelName}.cfg SPECIFICATION '${parsedCfg.specName ?? ""}' is not defined in ${modelName}.tla`,
    );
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

  const expectedInvariants = [
    "TypeOK",
    ...modelInvariants.map((i) => i.name),
  ];
  for (const invName of expectedInvariants) {
    if (!parsedCfg.invariants.includes(invName)) {
      problems.push(`${modelName}.cfg is missing INVARIANT ${invName}`);
    }
    if (!parsedTla.operators.has(invName)) {
      problems.push(`${modelName}.tla is missing invariant operator ${invName}`);
    }
  }
  if (problems.length > 0) return problems;

  // Execute parsed TLA+ / CFG operators directly across 100% of reachable states.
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
    throw new Error(`Unsupported UNCHANGED target in ${modelName}.tla`);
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
    const sortInitStates = model.sortInitStates ?? (() => 0);
    const rawTlaInitStates = evalAction(
      parsedTla.operators.get(initOpName).body,
      null,
      {},
      {},
    )
      .map((s) => finalizeNextState(s))
      .sort(sortInitStates);
    for (const initState of rawTlaInitStates) {
      for (const invName of parsedCfg.invariants) {
        const holds = Boolean(
          evalValue(parsedTla.operators.get(invName).body, initState, {}),
        );
        if (!holds) {
          problems.push(
            `${modelName}.tla Init state violates INVARIANT ${invName}`,
          );
          return problems;
        }
      }
    }
    const rawJsInitStates = modelInitialStates;
    if (JSON.stringify(rawTlaInitStates) !== JSON.stringify(rawJsInitStates)) {
      problems.push(
        `${modelName}.tla Init states diverge from verify-statechart.mjs initialState()`,
      );
      return problems;
    }

    const jsInvariantMap = new Map(
      modelInvariants.map((inv) => [inv.name, inv]),
    );
    const nextBody = parsedTla.operators.get(nextOpName).body;
    const syntheticAdversarialStates = model.syntheticStates ?? [];
    const statesToVerify = bfsResult?.stateList ?? [];
    for (const state of statesToVerify) {
      for (const invName of parsedCfg.invariants) {
        const tlaHolds = Boolean(evalValue(parsedTla.operators.get(invName).body, state, {}));
        const jsInv = jsInvariantMap.get(invName);
        if (jsInv) {
          const jsHolds = Boolean(
            jsInv.check(state, modelDefaultParams),
          );
          if (tlaHolds !== jsHolds) {
            problems.push(
              `${modelName}.tla INVARIANT ${invName} disagrees with JS check on state ${modelStateKey(state)} (tla=${tlaHolds}, js=${jsHolds})`,
            );
            return problems;
          }
        }
        if (!tlaHolds) {
          problems.push(
            `${modelName}.tla INVARIANT ${invName} failed on state ${modelStateKey(state)}`,
          );
          return problems;
        }
      }
      const tlaSuccs = evalAction(nextBody, state, {}, {})
        .map((nextPartial) =>
          modelStateKey(finalizeNextState(nextPartial)),
        )
        .sort();
      const jsSuccs = modelGenerateTransitions(state, modelDefaultParams)
        .map((edge) => modelStateKey(edge.next))
        .sort();
      if (
        tlaSuccs.length !== jsSuccs.length ||
        tlaSuccs.some((val, idx) => val !== jsSuccs[idx])
      ) {
        problems.push(
          `${modelName}.tla Next transition relation diverges from verify-statechart.mjs at state ${modelStateKey(state)} (tla=${tlaSuccs.length}, js=${jsSuccs.length})`,
        );
        return problems;
      }
    }

    // Reverse-prove every TLA+ invariant so weakening any formula (e.g. setting
    // an invariant to TRUE) fails --check deterministically.
    const negativeInvariantProbes = [
      ...(model.invariantProbes ?? []),
      ...mutationResults
        .filter((m) => m.kind === "invariant" && m.state)
        .map((m) => ({
          invName: m.expected,
          label: `Mutation ${m.id} violating state`,
          state: m.state,
          params: m.params,
        })),
    ];
    for (const probe of negativeInvariantProbes) {
      const tlaHolds = Boolean(
        evalValue(
          parsedTla.operators.get(probe.invName).body,
          probe.state,
          {},
        ),
      );
      if (tlaHolds) {
        problems.push(
          `${modelName}.tla INVARIANT ${probe.invName} unexpectedly passed on ${probe.label} (formula weakened or tautological)`,
        );
        return problems;
      }
      const jsInv = jsInvariantMap.get(probe.invName);
      if (jsInv && probe.invName !== "UnchallengedProposalResolvability") {
        const jsHolds = Boolean(
          jsInv.check(probe.state, probe.params ?? modelDefaultParams),
        );
        if (tlaHolds !== jsHolds) {
          problems.push(
            `${modelName}.tla INVARIANT ${probe.invName} disagrees with JS check on ${probe.label}`,
          );
          return problems;
        }
      }
    }
    for (const advState of syntheticAdversarialStates) {
      const tlaSuccs = evalAction(nextBody, advState, {}, {})
        .map((nextPartial) =>
          modelStateKey(finalizeNextState(nextPartial)),
        )
        .sort();
      const jsSuccs = modelGenerateTransitions(
        advState,
        modelDefaultParams,
      )
        .map((edge) => modelStateKey(edge.next))
        .sort();
      if (
        tlaSuccs.length !== jsSuccs.length ||
        tlaSuccs.some((val, idx) => val !== jsSuccs[idx])
      ) {
        problems.push(
          `${modelName}.tla transition guard diverges from verify-statechart.mjs on synthetic state ${modelStateKey(advState)} (tla=${tlaSuccs.length}, js=${jsSuccs.length})`,
        );
        return problems;
      }
    }
  } catch (err) {
    problems.push(`TLA+ evaluation error: ${err instanceof Error ? err.message : String(err)}`);
  }

  return problems;
}

function verifyAuditCounts(
  escrowResult,
  orderResult,
  escrowMutationResults,
  orderMutationResults,
) {
  const problems = [];
  if (!fs.existsSync(AUDIT_PATH)) return ["SECURITY_AUDIT.md is missing"];
  const audit = fs.readFileSync(AUDIT_PATH, "utf8");

  const escrowMarker =
    /<!--\s*formal-verify-counts:\s*states=(\d+)\s+transitions=(\d+)\s*-->/;
  const escrowMatch = escrowMarker.exec(audit);
  if (!escrowMatch) {
    problems.push(
      "SECURITY_AUDIT.md is missing <!-- formal-verify-counts: states=N transitions=M -->",
    );
  } else if (
    Number(escrowMatch[1]) !== escrowResult.statesCount ||
    Number(escrowMatch[2]) !== escrowResult.transitionsCount
  ) {
    problems.push(
      `SECURITY_AUDIT.md formal-verify-counts marker says states=${escrowMatch[1]} transitions=${escrowMatch[2]}, expected states=${escrowResult.statesCount} transitions=${escrowResult.transitionsCount}`,
    );
  }

  const orderMarker =
    /<!--\s*formal-verify-order-counts:\s*states=(\d+)\s+transitions=(\d+)\s*-->/;
  const orderMatch = orderMarker.exec(audit);
  if (!orderMatch) {
    problems.push(
      "SECURITY_AUDIT.md is missing <!-- formal-verify-order-counts: states=N transitions=M -->",
    );
  } else if (
    Number(orderMatch[1]) !== orderResult.statesCount ||
    Number(orderMatch[2]) !== orderResult.transitionsCount
  ) {
    problems.push(
      `SECURITY_AUDIT.md formal-verify-order-counts marker says states=${orderMatch[1]} transitions=${orderMatch[2]}, expected states=${orderResult.statesCount} transitions=${orderResult.transitionsCount}`,
    );
  }

  const mutationMarker =
    /<!--\s*formal-verify-mutations:\s*optimistic=(\d+)\/(\d+)\s+order=(\d+)\/(\d+)\s+total=(\d+)\/(\d+)\s*-->/;
  const mutationMatch = mutationMarker.exec(audit);
  const escrowCaught = escrowMutationResults.filter((m) => m.found).length;
  const orderCaught = orderMutationResults.filter((m) => m.found).length;
  const expectedMutationValues = [
    escrowCaught,
    escrowMutationResults.length,
    orderCaught,
    orderMutationResults.length,
    escrowCaught + orderCaught,
    escrowMutationResults.length + orderMutationResults.length,
  ];
  if (!mutationMatch) {
    problems.push(
      "SECURITY_AUDIT.md is missing <!-- formal-verify-mutations: optimistic=N/N order=N/N total=N/N -->",
    );
  } else {
    const actualValues = mutationMatch.slice(1, 7).map(Number);
    if (
      actualValues.some(
        (value, index) => value !== expectedMutationValues[index],
      )
    ) {
      problems.push(
        `SECURITY_AUDIT.md formal-verify-mutations marker says ${actualValues.join("/")}, expected ${expectedMutationValues.join("/")}`,
      );
    }
  }

  return problems;
}

function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter(
    (arg) => arg !== "--check" && arg !== "--write",
  );
  if (unknown.length > 0) {
    console.error(`Unknown argument(s): ${unknown.join(", ")}`);
    process.exit(1);
  }
  const checkMode = args.includes("--check");
  const explicitWriteMode = args.includes("--write");
  if (checkMode && explicitWriteMode) {
    console.error("Cannot combine --check and --write");
    process.exit(1);
  }
  const failures = [];

  if (C.SettlementBuffer < 1) {
    failures.push("Static config error: SettlementBuffer must be >= 1");
  }

  const escrowResult = explore(DEFAULT_PARAMS);
  const orderResult = exploreOrder(ORDER_DEFAULT_PARAMS);

  for (const invariant of INVARIANTS) {
    if (escrowResult.violations[invariant.name]) {
      const violation = escrowResult.violations[invariant.name];
      failures.push(
        `OptimisticEscrow invariant ${invariant.name} violated: trace=${formatTrace(violation.trace)} state=${formatStateSummary(violation.state)}`,
      );
    }
  }
  if (escrowResult.deadlockedCount > 0) {
    failures.push(
      `OptimisticEscrow NoDeadlock violated: deadlockedStates=${escrowResult.deadlockedCount}`,
    );
  }
  if (escrowResult.unrecoverableCount > 0) {
    const bad = escrowResult.shortestUnrecoverable;
    failures.push(
      `OptimisticEscrow UniversalFundRecovery (AG EF TerminalQuiescent) violated: unrecoverableStates=${escrowResult.unrecoverableCount} shortestTrace=${formatTrace(bad?.trace)} state=${formatStateSummary(bad?.state ?? {})}`,
    );
  }

  for (const invariant of ORDER_INVARIANTS) {
    if (orderResult.violations[invariant.name]) {
      const violation = orderResult.violations[invariant.name];
      failures.push(
        `OrderTombstone invariant ${invariant.name} violated: trace=${formatOrderTrace(violation.trace)} state=${formatOrderStateSummary(violation.state)}`,
      );
    }
  }
  if (orderResult.deadlockedCount > 0) {
    failures.push(
      `OrderTombstone NoDeadlock violated: deadlockedStates=${orderResult.deadlockedCount}`,
    );
  }
  if (orderResult.unrecoverableCount > 0) {
    const bad = orderResult.shortestUnrecoverable;
    failures.push(
      `OrderTombstone UniversalRentRecovery (AG EF AllAccountsReclaimed) violated: unrecoverableStates=${orderResult.unrecoverableCount} shortestTrace=${formatOrderTrace(bad?.trace)} state=${formatOrderStateSummary(bad?.state ?? {})}`,
    );
  }

  const escrowMutationResults = runMutations();
  const orderMutationResults = runOrderMutations();
  const allMutationResults = [
    ...escrowMutationResults,
    ...orderMutationResults,
  ];
  for (const mutation of allMutationResults) {
    if (!mutation.found) {
      failures.push(
        `Negative mutation ${mutation.id} (${mutation.title}) was NOT caught by ${mutation.expected}`,
      );
    }
    for (const extra of mutation.also ?? []) {
      if (!extra.found) {
        failures.push(
          `Negative mutation ${mutation.id} (${mutation.title}) was NOT additionally caught by ${extra.name}`,
        );
      }
    }
  }

  const generated = renderStatechart(escrowResult, orderResult);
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
        "formal/statechart.mmd is out of date (run node formal/verify-statechart.mjs --write to regenerate)",
      );
      statechartStatus = "DRIFT";
    } else {
      statechartStatus = "up-to-date";
    }
  } else {
    fs.writeFileSync(STATECHART_PATH, generated, "utf8");
    statechartStatus = "written";
  }

  const escrowTlaProblems = verifyTlaAndCfgParity(
    ESCROW_MODEL,
    escrowResult,
    escrowMutationResults,
  );
  const orderTlaProblems = verifyTlaAndCfgParity(
    ORDER_MODEL,
    orderResult,
    orderMutationResults,
  );
  const auditProblems = verifyAuditCounts(
    escrowResult,
    orderResult,
    escrowMutationResults,
    orderMutationResults,
  );
  const auditDiagramProblems = verifyAuditDocument(generated);
  failures.push(
    ...escrowTlaProblems,
    ...orderTlaProblems,
    ...auditProblems,
    ...auditDiagramProblems,
  );

  console.log(
    "OpenBet v1.2 formal model checker (zero-dependency exhaustive BFS)",
  );
  console.log(
    `  OptimisticEscrow bounds: Outcomes={0,1,2}, ExpiryEpoch=${C.ExpiryEpoch}, ChallengeDuration=${C.ChallengeDuration}, SettlementBuffer=${C.SettlementBuffer}, ResolveDeadlineEpoch=${C.ResolveDeadlineEpoch}, clock=0..${C.MaxClock}, MaxVaultDust=${C.MaxVaultDust}`,
  );
  console.log(
    `  OptimisticEscrow reachable states: ${escrowResult.statesCount} | transitions: ${escrowResult.transitionsCount} (terminal stutter self-loops: ${escrowResult.stutterTransitions})`,
  );
  console.log(
    `  OptimisticEscrow quiescent terminal states: ${escrowResult.quiescentCount} | deadlockedStates: ${escrowResult.deadlockedCount} | unrecoverableStates: ${escrowResult.unrecoverableCount}`,
  );
  console.log("  OptimisticEscrow safety invariants:");
  for (const invariant of INVARIANTS) {
    const ok = !escrowResult.violations[invariant.name];
    console.log(`    [${ok ? "PASS" : "FAIL"}] ${invariant.name}`);
  }
  console.log(
    `    [${escrowResult.deadlockedCount === 0 ? "PASS" : "FAIL"}] NoDeadlock`,
  );
  console.log(
    `    [${escrowResult.unrecoverableCount === 0 ? "PASS" : "FAIL"}] UniversalFundRecovery (AG EF TerminalQuiescent via reverse BFS)`,
  );

  console.log(
    `  OrderTombstone bounds: TotalMakerStake=${ORDER_C.TotalMakerStake}, TotalTakerStake=${ORDER_C.TotalTakerStake}, MatchedSlice=${ORDER_C.MatchedSlice}, Outcomes={0,1,2}, MaxVaultDust=${ORDER_C.MaxVaultDust}`,
  );
  console.log(
    `  OrderTombstone reachable states: ${orderResult.statesCount} | transitions: ${orderResult.transitionsCount} (terminal stutter self-loops: ${orderResult.stutterTransitions})`,
  );
  console.log(
    `  OrderTombstone quiescent terminal states: ${orderResult.quiescentCount} | deadlockedStates: ${orderResult.deadlockedCount} | unrecoverableStates: ${orderResult.unrecoverableCount}`,
  );
  console.log("  OrderTombstone safety invariants:");
  for (const invariant of ORDER_INVARIANTS) {
    const ok = !orderResult.violations[invariant.name];
    console.log(`    [${ok ? "PASS" : "FAIL"}] ${invariant.name}`);
  }
  console.log(
    `    [${orderResult.deadlockedCount === 0 ? "PASS" : "FAIL"}] NoDeadlock`,
  );
  console.log(
    `    [${orderResult.unrecoverableCount === 0 ? "PASS" : "FAIL"}] UniversalRentRecovery (AG EF AllAccountsReclaimed via reverse BFS)`,
  );

  console.log("  Negative mutation self-tests:");
  for (const mutation of allMutationResults) {
    const isEscrow = MUTATIONS.some((item) => item.id === mutation.id);
    const extraSuffix = (mutation.also ?? [])
      .map((extra) => ` (+ ${extra.name})`)
      .join("");
    console.log(
      `    [${mutation.found ? "PASS" : "FAIL"}] ${mutation.id}: ${mutation.title} -> caught by ${mutation.expected}${extraSuffix}`,
    );
    if (mutation.trace) {
      console.log(
        `      shortest counterexample: ${isEscrow ? formatTrace(mutation.trace) : formatOrderTrace(mutation.trace)}`,
      );
      if (mutation.state) {
        console.log(
          `      violating state: ${isEscrow ? formatStateSummary(mutation.state) : formatOrderStateSummary(mutation.state)}`,
        );
      }
    }
  }

  console.log(`  formal/statechart.mmd: ${statechartStatus}`);
  for (const [model, result, problems] of [
    [ESCROW_MODEL, escrowResult, escrowTlaProblems],
    [ORDER_MODEL, orderResult, orderTlaProblems],
  ]) {
    if (problems.length === 0) {
      console.log(
        `  formal/${model.name}.{tla,cfg}: AST parsed, scope-checked, and directly evaluated across all ${result.statesCount} states (100% transition & invariant parity)`,
      );
    } else {
      for (const problem of problems) {
        console.log(`  formal/${model.name}.{tla,cfg}: ${problem}`);
      }
    }
  }
  if (auditProblems.length === 0 && auditDiagramProblems.length === 0) {
    console.log(
      "  SECURITY_AUDIT.md: counts and embedded Mermaid diagram up to date",
    );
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
  const caughtTotal = allMutationResults.filter((m) => m.found).length;
  console.log(
    `\nRESULT: PASS (${checkMode ? "check mode" : "write mode"}) — OptimisticEscrow states=${escrowResult.statesCount}, transitions=${escrowResult.transitionsCount}; OrderTombstone states=${orderResult.statesCount}, transitions=${orderResult.transitionsCount}; mutations=${caughtTotal}/${allMutationResults.length} caught, deadlockedStates=0, unrecoverableStates=0`,
  );
}

main();
