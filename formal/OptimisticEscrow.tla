------------------------------ MODULE OptimisticEscrow ------------------------------
(*
 * OpenBet v1.1 coupled formal model:
 *   - Core / Pool escrow lifecycle (OPEN_PARTICIPATION -> LOCKED_ACTIVE -> CANCELLED / RESOLVED)
 *   - OptimisticBondResolver lifecycle (NONE -> PROPOSED -> CHALLENGED -> ARBITRATED)
 *   - Solana optimistic vault dust / sweep-and-close semantics
 *
 * The exact executable mirror of this transition relation is
 * formal/verify-statechart.mjs. The JS checker enumerates 100% of reachable
 * states, checks the five safety invariants below, performs five negative
 * mutation self-tests, and verifies the branching-time property
 * AG EF TerminalQuiescent by reverse reachability (CTL AG EF is not directly
 * expressible in TLA+ LTL; TerminalQuiescent is the target state predicate).
 *)

EXTENDS Naturals, FiniteSets

CONSTANTS
    Outcomes,
    ExpiryEpoch,
    ChallengeDuration,
    SettlementBuffer,
    ResolveDeadlineEpoch,
    MaxClock,
    ObservationUnset,
    MarketDeposited,
    RoundingDust,
    WinnerCount,
    ProposerBond,
    ChallengerBond,
    MaxVaultDust

VARIABLES
    clock,
    allowEarlyPropose,
    marketPhase,
    marketPath,
    observationStart,
    optStatus,
    propOutcome,
    arbOutcome,
    arbMode,
    proposedAt,
    challengeDeadline,
    resolvedAt,
    marketOutcome,
    marketClaimed,
    marketRoundingDust,
    proposerClaimed,
    challengerClaimed,
    proposerPaid,
    challengerPaid,
    vaultDust,
    vaultOpen

vars ==
    <<clock, allowEarlyPropose, marketPhase, marketPath, observationStart,
      optStatus, propOutcome, arbOutcome, arbMode, proposedAt, challengeDeadline,
      resolvedAt, marketOutcome, marketClaimed, marketRoundingDust,
      proposerClaimed, challengerClaimed, proposerPaid, challengerPaid,
      vaultDust, vaultOpen>>

------------------------------------------------------------------------------
\* Derived accounting and lifecycle predicates
------------------------------------------------------------------------------

Phases == {"OPEN_PARTICIPATION", "LOCKED_ACTIVE", "CANCELLED", "RESOLVED"}
Paths == {"NONE", "CANCELLED", "UNMATCHED_VOID", "RESOLVER", "MUTUAL", "TIMEOUT_VOID"}
OptStatuses == {"NONE", "PROPOSED", "CHALLENGED", "ARBITRATED"}
ArbModes == {"NONE", "WINNER", "SPLIT"}

terminalMarket == marketPhase \in {"CANCELLED", "RESOLVED"}

proposerBond == IF optStatus = "NONE" THEN 0 ELSE ProposerBond

challengerBond ==
    IF optStatus \in {"CHALLENGED", "ARBITRATED"} THEN ChallengerBond ELSE 0

bondDeposited == proposerBond + challengerBond
bondClaimed == proposerPaid + challengerPaid

payableEscrow == MarketDeposited - marketRoundingDust

bondClaimable ==
    \/ (optStatus = "PROPOSED" /\ (clock > challengeDeadline \/ terminalMarket))
    \/ (optStatus = "CHALLENGED" /\ (clock > ResolveDeadlineEpoch \/ terminalMarket))
    \/ (optStatus = "ARBITRATED")

proposerWinsArbitration ==
    /\ optStatus = "ARBITRATED"
    /\ arbMode = "WINNER"
    /\ arbOutcome = propOutcome

challengerWinsArbitration ==
    /\ optStatus = "ARBITRATED"
    /\ arbMode = "WINNER"
    /\ arbOutcome /= propOutcome

proposerEntitlement ==
    IF proposerBond = 0 THEN 0
    ELSE IF challengerWinsArbitration THEN 0
    ELSE IF proposerWinsArbitration THEN proposerBond + challengerBond
    ELSE proposerBond

challengerEntitlement ==
    IF challengerBond = 0 THEN 0
    ELSE IF proposerWinsArbitration THEN 0
    ELSE IF challengerWinsArbitration THEN proposerBond + challengerBond
    ELSE challengerBond

bondsSettled ==
    /\ bondClaimed = bondDeposited
    /\ (proposerBond = 0 \/ proposerClaimed)
    /\ (challengerBond = 0 \/ challengerClaimed)

optimisticOutcome ==
    IF optStatus = "PROPOSED" THEN propOutcome ELSE arbOutcome

TerminalQuiescent ==
    /\ terminalMarket
    /\ marketClaimed = payableEscrow
    /\ bondsSettled
    /\ ~vaultOpen
    /\ vaultDust = 0

------------------------------------------------------------------------------
\* Initial state
------------------------------------------------------------------------------

Init ==
    /\ clock = 0
    /\ allowEarlyPropose \in BOOLEAN
    /\ marketPhase = "OPEN_PARTICIPATION"
    /\ marketPath = "NONE"
    /\ observationStart = ObservationUnset
    /\ optStatus = "NONE"
    /\ propOutcome = 0
    /\ arbOutcome = 0
    /\ arbMode = "NONE"
    /\ proposedAt = 0
    /\ challengeDeadline = 0
    /\ resolvedAt = 0
    /\ marketOutcome = 0
    /\ marketClaimed = 0
    /\ marketRoundingDust = 0
    /\ proposerClaimed = FALSE
    /\ challengerClaimed = FALSE
    /\ proposerPaid = 0
    /\ challengerPaid = 0
    /\ vaultDust = 0
    /\ vaultOpen = TRUE

------------------------------------------------------------------------------
\* Market lifecycle transitions
------------------------------------------------------------------------------

TickClock ==
    /\ clock < MaxClock
    /\ marketPhase \in {"OPEN_PARTICIPATION", "LOCKED_ACTIVE"}
    /\ clock' = clock + 1
    /\ UNCHANGED <<allowEarlyPropose, marketPhase, marketPath, observationStart,
                    optStatus, propOutcome, arbOutcome, arbMode, proposedAt,
                    challengeDeadline, resolvedAt, marketOutcome, marketClaimed,
                    marketRoundingDust, proposerClaimed, challengerClaimed,
                    proposerPaid, challengerPaid, vaultDust, vaultOpen>>

AcceptOrCloseBetting ==
    /\ marketPhase = "OPEN_PARTICIPATION"
    /\ clock < ExpiryEpoch
    /\ marketPhase' = "LOCKED_ACTIVE"
    /\ observationStart' = clock
    /\ UNCHANGED <<clock, allowEarlyPropose, marketPath, optStatus, propOutcome,
                    arbOutcome, arbMode, proposedAt, challengeDeadline,
                    resolvedAt, marketOutcome, marketClaimed, marketRoundingDust,
                    proposerClaimed, challengerClaimed, proposerPaid,
                    challengerPaid, vaultDust, vaultOpen>>

CancelOpenBet ==
    /\ marketPhase = "OPEN_PARTICIPATION"
    /\ marketPhase' = "CANCELLED"
    /\ marketPath' = "CANCELLED"
    /\ resolvedAt' = clock
    /\ marketOutcome' = 0
    /\ marketClaimed' = MarketDeposited
    /\ marketRoundingDust' = 0
    /\ UNCHANGED <<clock, allowEarlyPropose, observationStart, optStatus,
                    propOutcome, arbOutcome, arbMode, proposedAt,
                    challengeDeadline, proposerClaimed, challengerClaimed,
                    proposerPaid, challengerPaid, vaultDust, vaultOpen>>

VoidUnmatchedPool ==
    /\ marketPhase = "OPEN_PARTICIPATION"
    /\ marketPhase' = "RESOLVED"
    /\ marketPath' = "UNMATCHED_VOID"
    /\ resolvedAt' = clock
    /\ marketOutcome' = 0
    /\ marketRoundingDust' = 0
    /\ UNCHANGED <<clock, allowEarlyPropose, observationStart, optStatus,
                    propOutcome, arbOutcome, arbMode, proposedAt,
                    challengeDeadline, marketClaimed, proposerClaimed,
                    challengerClaimed, proposerPaid, challengerPaid,
                    vaultDust, vaultOpen>>

DonateUnsolicitedVaultDust ==
    /\ vaultOpen
    /\ vaultDust < MaxVaultDust
    /\ vaultDust' = vaultDust + 1
    /\ UNCHANGED <<clock, allowEarlyPropose, marketPhase, marketPath,
                    observationStart, optStatus, propOutcome, arbOutcome,
                    arbMode, proposedAt, challengeDeadline, resolvedAt,
                    marketOutcome, marketClaimed, marketRoundingDust,
                    proposerClaimed, challengerClaimed, proposerPaid,
                    challengerPaid, vaultOpen>>

------------------------------------------------------------------------------
\* OptimisticBondResolver transitions
------------------------------------------------------------------------------

Propose(o) ==
    /\ o \in Outcomes
    /\ marketPhase = "LOCKED_ACTIVE"
    /\ optStatus = "NONE"
    /\ (allowEarlyPropose \/ clock >= ExpiryEpoch)
    /\ clock + ChallengeDuration + SettlementBuffer <= ResolveDeadlineEpoch
    /\ optStatus' = "PROPOSED"
    /\ propOutcome' = o
    /\ proposedAt' = clock
    /\ challengeDeadline' = clock + ChallengeDuration
    /\ UNCHANGED <<clock, allowEarlyPropose, marketPhase, marketPath,
                    observationStart, arbOutcome, arbMode, resolvedAt,
                    marketOutcome, marketClaimed, marketRoundingDust,
                    proposerClaimed, challengerClaimed, proposerPaid,
                    challengerPaid, vaultDust, vaultOpen>>

Challenge ==
    /\ marketPhase = "LOCKED_ACTIVE"
    /\ optStatus = "PROPOSED"
    /\ ~proposerClaimed
    /\ ~challengerClaimed
    /\ clock <= challengeDeadline
    /\ optStatus' = "CHALLENGED"
    /\ UNCHANGED <<clock, allowEarlyPropose, marketPhase, marketPath,
                    observationStart, propOutcome, arbOutcome, arbMode,
                    proposedAt, challengeDeadline, resolvedAt, marketOutcome,
                    marketClaimed, marketRoundingDust, proposerClaimed,
                    challengerClaimed, proposerPaid, challengerPaid,
                    vaultDust, vaultOpen>>

ArbitrateWinner(o) ==
    /\ o \in Outcomes
    /\ marketPhase = "LOCKED_ACTIVE"
    /\ optStatus = "CHALLENGED"
    /\ ~proposerClaimed
    /\ ~challengerClaimed
    /\ clock <= ResolveDeadlineEpoch
    /\ optStatus' = "ARBITRATED"
    /\ arbOutcome' = o
    /\ arbMode' = "WINNER"
    /\ UNCHANGED <<clock, allowEarlyPropose, marketPhase, marketPath,
                    observationStart, propOutcome, proposedAt,
                    challengeDeadline, resolvedAt, marketOutcome,
                    marketClaimed, marketRoundingDust, proposerClaimed,
                    challengerClaimed, proposerPaid, challengerPaid,
                    vaultDust, vaultOpen>>

ArbitrateSplit(o) ==
    /\ o \in Outcomes
    /\ marketPhase = "LOCKED_ACTIVE"
    /\ optStatus = "CHALLENGED"
    /\ ~proposerClaimed
    /\ ~challengerClaimed
    /\ clock <= ResolveDeadlineEpoch
    /\ optStatus' = "ARBITRATED"
    /\ arbOutcome' = o
    /\ arbMode' = "SPLIT"
    /\ UNCHANGED <<clock, allowEarlyPropose, marketPhase, marketPath,
                    observationStart, propOutcome, proposedAt,
                    challengeDeadline, resolvedAt, marketOutcome,
                    marketClaimed, marketRoundingDust, proposerClaimed,
                    challengerClaimed, proposerPaid, challengerPaid,
                    vaultDust, vaultOpen>>

ResolveViaOptimistic ==
    /\ marketPhase = "LOCKED_ACTIVE"
    /\ clock <= ResolveDeadlineEpoch
    /\ ((optStatus = "PROPOSED" /\ clock > challengeDeadline)
        \/ optStatus = "ARBITRATED")
    /\ marketPhase' = "RESOLVED"
    /\ marketPath' = "RESOLVER"
    /\ resolvedAt' = clock
    /\ marketOutcome' = optimisticOutcome
    /\ marketRoundingDust' = IF optimisticOutcome = 0 THEN 0 ELSE RoundingDust
    /\ UNCHANGED <<clock, allowEarlyPropose, observationStart, optStatus,
                    propOutcome, arbOutcome, arbMode, proposedAt,
                    challengeDeadline, marketClaimed, proposerClaimed,
                    challengerClaimed, proposerPaid, challengerPaid,
                    vaultDust, vaultOpen>>

MutualResolve(o) ==
    /\ o \in Outcomes
    /\ marketPhase = "LOCKED_ACTIVE"
    /\ marketPhase' = "RESOLVED"
    /\ marketPath' = "MUTUAL"
    /\ resolvedAt' = clock
    /\ marketOutcome' = o
    /\ marketRoundingDust' = IF o = 0 THEN 0 ELSE RoundingDust
    /\ UNCHANGED <<clock, allowEarlyPropose, observationStart, optStatus,
                    propOutcome, arbOutcome, arbMode, proposedAt,
                    challengeDeadline, marketClaimed, proposerClaimed,
                    challengerClaimed, proposerPaid, challengerPaid,
                    vaultDust, vaultOpen>>

TriggerTimeoutVoid ==
    /\ marketPhase = "LOCKED_ACTIVE"
    /\ clock > ResolveDeadlineEpoch
    /\ marketPhase' = "RESOLVED"
    /\ marketPath' = "TIMEOUT_VOID"
    /\ resolvedAt' = clock
    /\ marketOutcome' = 0
    /\ marketRoundingDust' = 0
    /\ UNCHANGED <<clock, allowEarlyPropose, observationStart, optStatus,
                    propOutcome, arbOutcome, arbMode, proposedAt,
                    challengeDeadline, marketClaimed, proposerClaimed,
                    challengerClaimed, proposerPaid, challengerPaid,
                    vaultDust, vaultOpen>>

------------------------------------------------------------------------------
\* Pull claims and dust-proof vault closure
------------------------------------------------------------------------------

ClaimMarketEscrow ==
    /\ marketPhase = "RESOLVED"
    /\ marketClaimed < payableEscrow
    /\ marketClaimed' = payableEscrow
    /\ UNCHANGED <<clock, allowEarlyPropose, marketPhase, marketPath,
                    observationStart, optStatus, propOutcome, arbOutcome,
                    arbMode, proposedAt, challengeDeadline, resolvedAt,
                    marketOutcome, marketRoundingDust, proposerClaimed,
                    challengerClaimed, proposerPaid, challengerPaid,
                    vaultDust, vaultOpen>>

ClaimProposerBond ==
    /\ bondClaimable
    /\ proposerBond > 0
    /\ ~proposerClaimed
    /\ proposerEntitlement > 0
    /\ proposerPaid' = proposerPaid + proposerEntitlement
    /\ proposerClaimed' = TRUE
    /\ challengerClaimed' = (challengerClaimed \/ proposerWinsArbitration)
    /\ UNCHANGED <<clock, allowEarlyPropose, marketPhase, marketPath,
                    observationStart, optStatus, propOutcome, arbOutcome,
                    arbMode, proposedAt, challengeDeadline, resolvedAt,
                    marketOutcome, marketClaimed, marketRoundingDust,
                    challengerPaid, vaultDust, vaultOpen>>

ClaimChallengerBond ==
    /\ bondClaimable
    /\ challengerBond > 0
    /\ ~challengerClaimed
    /\ challengerEntitlement > 0
    /\ challengerPaid' = challengerPaid + challengerEntitlement
    /\ challengerClaimed' = TRUE
    /\ proposerClaimed' = (proposerClaimed \/ challengerWinsArbitration)
    /\ UNCHANGED <<clock, allowEarlyPropose, marketPhase, marketPath,
                    observationStart, optStatus, propOutcome, arbOutcome,
                    arbMode, proposedAt, challengeDeadline, resolvedAt,
                    marketOutcome, marketClaimed, marketRoundingDust,
                    proposerPaid, vaultDust, vaultOpen>>

\* Proposer-signed Tag 25 CloseOptimisticState on Solana once market is terminal and bonds are settled
SweepDustAndCloseOptimisticVault ==
    /\ vaultOpen
    /\ terminalMarket
    /\ bondsSettled
    /\ vaultOpen' = FALSE
    /\ vaultDust' = 0
    /\ UNCHANGED <<clock, allowEarlyPropose, marketPhase, marketPath,
                    observationStart, optStatus, propOutcome, arbOutcome,
                    arbMode, proposedAt, challengeDeadline, resolvedAt,
                    marketOutcome, marketClaimed, marketRoundingDust,
                    proposerClaimed, challengerClaimed, proposerPaid,
                    challengerPaid>>

TerminalStutter ==
    /\ TerminalQuiescent
    /\ UNCHANGED vars

------------------------------------------------------------------------------
\* Next-state relation and specification
------------------------------------------------------------------------------

Next ==
    \/ TickClock
    \/ AcceptOrCloseBetting
    \/ CancelOpenBet
    \/ VoidUnmatchedPool
    \/ DonateUnsolicitedVaultDust
    \/ (\E o \in Outcomes : Propose(o))
    \/ Challenge
    \/ (\E o \in Outcomes : ArbitrateWinner(o))
    \/ (\E o \in Outcomes : ArbitrateSplit(o))
    \/ ResolveViaOptimistic
    \/ (\E o \in Outcomes : MutualResolve(o))
    \/ TriggerTimeoutVoid
    \/ ClaimMarketEscrow
    \/ ClaimProposerBond
    \/ ClaimChallengerBond
    \/ SweepDustAndCloseOptimisticVault
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars

------------------------------------------------------------------------------
\* Safety invariants
------------------------------------------------------------------------------

TypeOK ==
    /\ clock \in 0..MaxClock
    /\ allowEarlyPropose \in BOOLEAN
    /\ marketPhase \in Phases
    /\ marketPath \in Paths
    /\ observationStart \in {0, 1, ObservationUnset}
    /\ optStatus \in OptStatuses
    /\ propOutcome \in Outcomes
    /\ arbOutcome \in Outcomes
    /\ arbMode \in ArbModes
    /\ proposedAt \in 0..MaxClock
    /\ challengeDeadline \in 0..MaxClock
    /\ resolvedAt \in 0..MaxClock
    /\ marketOutcome \in Outcomes
    /\ marketClaimed \in {0, MarketDeposited - RoundingDust, MarketDeposited}
    /\ marketRoundingDust \in {0, RoundingDust}
    /\ proposerClaimed \in BOOLEAN
    /\ challengerClaimed \in BOOLEAN
    /\ proposerPaid \in 0..(ProposerBond + ChallengerBond)
    /\ challengerPaid \in 0..(ProposerBond + ChallengerBond)
    /\ vaultDust \in 0..MaxVaultDust
    /\ vaultOpen \in BOOLEAN

MarketSolvency ==
    /\ marketClaimed >= 0
    /\ marketRoundingDust >= 0
    /\ marketClaimed + marketRoundingDust <= MarketDeposited
    /\ marketRoundingDust < WinnerCount
    /\ marketClaimed <= payableEscrow

BondVaultSolvency ==
    /\ proposerPaid >= 0
    /\ challengerPaid >= 0
    /\ bondClaimed <= bondDeposited
    /\ proposerPaid <= bondDeposited
    /\ challengerPaid <= bondDeposited

NoPrematureProposal ==
    optStatus /= "NONE" => proposedAt >= observationStart

ChallengeWindowIntegrity ==
    marketPath = "RESOLVER" =>
        \/ (optStatus = "PROPOSED"
            /\ resolvedAt > challengeDeadline
            /\ marketOutcome = propOutcome)
        \/ (optStatus = "ARBITRATED" /\ marketOutcome = arbOutcome)

UnchallengedProposalResolvability ==
    (optStatus = "PROPOSED" /\ marketPhase = "LOCKED_ACTIVE") =>
        /\ challengeDeadline < ResolveDeadlineEpoch
        /\ ResolveDeadlineEpoch - challengeDeadline >= SettlementBuffer

\* Branching-time CTL property AG EF TerminalQuiescent is exhaustively
\* checked by formal/verify-statechart.mjs via reverse BFS over 100% of the
\* reachable state graph; TerminalQuiescent is its target state predicate.

==============================================================================
