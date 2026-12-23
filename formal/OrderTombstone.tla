------------------------------ MODULE OrderTombstone ------------------------------
(*
 * OpenBet v1.2 fixed-odds partial-fill order + 9-byte OBCLOSED tombstone model:
 *   - OpenBetOrder / Solana OrderAccount additive per-fill fixed-odds escrow
 *   - two independent fillers (f1, f2), each filling 1 taker unit with
 *     MatchedSlice = 2 of maker stake matched per fill
 *   - optional optimistic proposal state (NONE -> PROPOSED ->
 *     SETTLED_UNCLAIMED -> CLOSED)
 *   - parent OrderAccount goes LIVE -> TOMBSTONED only after all owed payouts
 *     are settled, optimistic state is closed, and the vault is swept/closed
 *   - unclosed losing/claimed OrderFill child accounts and VoteTally accounts
 *     stay independently closable after tombstone
 *
 * The exact executable mirror of this transition relation is
 * formal/verify-statechart.mjs. The JS checker enumerates 100% of reachable
 * states, checks the five safety invariants below, performs three negative
 * mutation self-tests (F, G, H), and verifies the branching-time property
 * AG EF AllAccountsReclaimed by reverse reachability.
 *)

EXTENDS Naturals, FiniteSets

CONSTANTS
    TotalMakerStake,
    TotalTakerStake,
    MatchedSlice,
    Outcomes,
    MaxVaultDust

VARIABLES
    fillingOpen,
    cancelled,
    f1Filled,
    f2Filled,
    resolved,
    resolvedOutcome,
    optState,
    unmatchedWithdrawn,
    makerClaimed,
    f1Claimed,
    f2Claimed,
    f1ChildClosed,
    f2ChildClosed,
    tallyClosed,
    marketAccountState,
    vaultOpen,
    vaultDust,
    reinitSucceeded,
    unmatchedPaid,
    makerPaid,
    f1Paid,
    f2Paid

vars ==
    <<fillingOpen, cancelled, f1Filled, f2Filled, resolved, resolvedOutcome,
      optState, unmatchedWithdrawn, makerClaimed, f1Claimed, f2Claimed,
      f1ChildClosed, f2ChildClosed, tallyClosed, marketAccountState,
      vaultOpen, vaultDust, reinitSucceeded, unmatchedPaid, makerPaid,
      f1Paid, f2Paid>>

------------------------------------------------------------------------------
\* Derived accounting, entitlement, and lifecycle predicates
------------------------------------------------------------------------------

OptStates == {"NONE", "PROPOSED", "SETTLED_UNCLAIMED", "CLOSED"}
MarketAccountStates == {"LIVE", "TOMBSTONED"}

f1Stake == IF f1Filled THEN 1 ELSE 0
f2Stake == IF f2Filled THEN 1 ELSE 0
filledTakerStake == f1Stake + f2Stake

f1Matched == IF f1Filled THEN MatchedSlice ELSE 0
f2Matched == IF f2Filled THEN MatchedSlice ELSE 0
matchedMakerStake == f1Matched + f2Matched

unmatchedMakerStake == TotalMakerStake - matchedMakerStake
totalWithdrawn == unmatchedPaid + makerPaid + f1Paid + f2Paid

f1Entitlement ==
    IF resolvedOutcome = 0 THEN f1Stake
    ELSE IF resolvedOutcome = 2 THEN f1Stake + f1Matched
    ELSE 0

f2Entitlement ==
    IF resolvedOutcome = 0 THEN f2Stake
    ELSE IF resolvedOutcome = 2 THEN f2Stake + f2Matched
    ELSE 0

makerMatchedEntitlement ==
    IF resolvedOutcome = 0 THEN matchedMakerStake
    ELSE IF resolvedOutcome = 1 THEN matchedMakerStake + filledTakerStake
    ELSE 0

makerRemainingPayout ==
    makerMatchedEntitlement
        + (IF unmatchedWithdrawn THEN 0 ELSE unmatchedMakerStake)

optimisticStateClosed == optState \in {"NONE", "CLOSED"}

allOwedClaimsSettled ==
    /\ (cancelled
        \/ (resolved
            /\ (makerClaimed \/ makerRemainingPayout = 0)
            /\ (unmatchedWithdrawn \/ unmatchedMakerStake = 0)))
    /\ (f1Filled => (f1Claimed \/ (resolved /\ resolvedOutcome = 1)))
    /\ (f2Filled => (f2Claimed \/ (resolved /\ resolvedOutcome = 1)))

f1ChildClosable ==
    /\ f1Filled
    /\ (f1Claimed \/ (resolved /\ resolvedOutcome = 1))

f2ChildClosable ==
    /\ f2Filled
    /\ (f2Claimed \/ (resolved /\ resolvedOutcome = 1))

tallyClosable ==
    cancelled
        \/ resolved
        \/ optState = "CLOSED"
        \/ marketAccountState = "TOMBSTONED"

AllAccountsReclaimed ==
    /\ marketAccountState = "TOMBSTONED"
    /\ ~vaultOpen
    /\ vaultDust = 0
    /\ optimisticStateClosed
    /\ (~f1Filled \/ f1ChildClosed)
    /\ (~f2Filled \/ f2ChildClosed)
    /\ tallyClosed
    /\ allOwedClaimsSettled

TerminalQuiescent == AllAccountsReclaimed

------------------------------------------------------------------------------
\* Initial state
------------------------------------------------------------------------------

Init ==
    /\ fillingOpen = TRUE
    /\ cancelled = FALSE
    /\ f1Filled = FALSE
    /\ f2Filled = FALSE
    /\ resolved = FALSE
    /\ resolvedOutcome = 0
    /\ optState = "NONE"
    /\ unmatchedWithdrawn = FALSE
    /\ makerClaimed = FALSE
    /\ f1Claimed = FALSE
    /\ f2Claimed = FALSE
    /\ f1ChildClosed = FALSE
    /\ f2ChildClosed = FALSE
    /\ tallyClosed = FALSE
    /\ marketAccountState = "LIVE"
    /\ vaultOpen = TRUE
    /\ vaultDust = 0
    /\ reinitSucceeded = FALSE
    /\ unmatchedPaid = 0
    /\ makerPaid = 0
    /\ f1Paid = 0
    /\ f2Paid = 0

------------------------------------------------------------------------------
\* Filling, cancellation, and window lifecycle
------------------------------------------------------------------------------

FillF1 ==
    /\ fillingOpen
    /\ ~cancelled
    /\ ~resolved
    /\ ~f1Filled
    /\ f1Filled' = TRUE
    /\ UNCHANGED <<fillingOpen, cancelled, f2Filled, resolved,
                    resolvedOutcome, optState, unmatchedWithdrawn,
                    makerClaimed, f1Claimed, f2Claimed, f1ChildClosed,
                    f2ChildClosed, tallyClosed, marketAccountState,
                    vaultOpen, vaultDust, reinitSucceeded, unmatchedPaid,
                    makerPaid, f1Paid, f2Paid>>

FillF2 ==
    /\ fillingOpen
    /\ ~cancelled
    /\ ~resolved
    /\ ~f2Filled
    /\ f2Filled' = TRUE
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, resolved,
                    resolvedOutcome, optState, unmatchedWithdrawn,
                    makerClaimed, f1Claimed, f2Claimed, f1ChildClosed,
                    f2ChildClosed, tallyClosed, marketAccountState,
                    vaultOpen, vaultDust, reinitSucceeded, unmatchedPaid,
                    makerPaid, f1Paid, f2Paid>>

CancelUnfilled ==
    /\ ~cancelled
    /\ ~resolved
    /\ ~f1Filled
    /\ ~f2Filled
    /\ vaultOpen
    /\ marketAccountState = "LIVE"
    /\ fillingOpen' = FALSE
    /\ cancelled' = TRUE
    /\ makerClaimed' = TRUE
    /\ unmatchedWithdrawn' = TRUE
    /\ unmatchedPaid' = unmatchedPaid + TotalMakerStake
    /\ UNCHANGED <<f1Filled, f2Filled, resolved, resolvedOutcome, optState,
                    f1Claimed, f2Claimed, f1ChildClosed, f2ChildClosed,
                    tallyClosed, marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, makerPaid, f1Paid, f2Paid>>

CloseFillingWindow ==
    /\ fillingOpen
    /\ fillingOpen' = FALSE
    /\ UNCHANGED <<cancelled, f1Filled, f2Filled, resolved, resolvedOutcome,
                    optState, unmatchedWithdrawn, makerClaimed, f1Claimed,
                    f2Claimed, f1ChildClosed, f2ChildClosed, tallyClosed,
                    marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, unmatchedPaid, makerPaid, f1Paid,
                    f2Paid>>

WithdrawUnmatchedMaker ==
    /\ ~cancelled
    /\ filledTakerStake > 0
    /\ (~fillingOpen \/ (f1Filled /\ f2Filled))
    /\ unmatchedMakerStake > 0
    /\ ~unmatchedWithdrawn
    /\ vaultOpen
    /\ marketAccountState = "LIVE"
    /\ unmatchedPaid' = unmatchedPaid + unmatchedMakerStake
    /\ unmatchedWithdrawn' = TRUE
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, resolved,
                    resolvedOutcome, optState, makerClaimed, f1Claimed,
                    f2Claimed, f1ChildClosed, f2ChildClosed, tallyClosed,
                    marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, makerPaid, f1Paid, f2Paid>>

------------------------------------------------------------------------------
\* Optional optimistic state lifecycle
------------------------------------------------------------------------------

OpenOptimisticProposal ==
    /\ ~fillingOpen
    /\ ~cancelled
    /\ ~resolved
    /\ filledTakerStake > 0
    /\ optState = "NONE"
    /\ marketAccountState = "LIVE"
    /\ vaultOpen
    /\ optState' = "PROPOSED"
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, resolved,
                    resolvedOutcome, unmatchedWithdrawn, makerClaimed,
                    f1Claimed, f2Claimed, f1ChildClosed, f2ChildClosed,
                    tallyClosed, marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, unmatchedPaid, makerPaid, f1Paid,
                    f2Paid>>

SettleOptimisticBonds ==
    /\ optState = "PROPOSED"
    /\ resolved
    /\ marketAccountState = "LIVE"
    /\ vaultOpen
    /\ optState' = "SETTLED_UNCLAIMED"
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, resolved,
                    resolvedOutcome, unmatchedWithdrawn, makerClaimed,
                    f1Claimed, f2Claimed, f1ChildClosed, f2ChildClosed,
                    tallyClosed, marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, unmatchedPaid, makerPaid, f1Paid,
                    f2Paid>>

CloseOptimisticStateAnyCaller ==
    /\ optState = "SETTLED_UNCLAIMED"
    /\ marketAccountState = "LIVE"
    /\ optState' = "CLOSED"
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, resolved,
                    resolvedOutcome, unmatchedWithdrawn, makerClaimed,
                    f1Claimed, f2Claimed, f1ChildClosed, f2ChildClosed,
                    tallyClosed, marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, unmatchedPaid, makerPaid, f1Paid,
                    f2Paid>>

------------------------------------------------------------------------------
\* Resolution, claims, dust, and tombstone closure
------------------------------------------------------------------------------

ResolveOrder(o) ==
    /\ o \in Outcomes
    /\ ~fillingOpen
    /\ ~cancelled
    /\ ~resolved
    /\ filledTakerStake > 0
    /\ marketAccountState = "LIVE"
    /\ vaultOpen
    /\ resolved' = TRUE
    /\ resolvedOutcome' = o
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, optState,
                    unmatchedWithdrawn, makerClaimed, f1Claimed, f2Claimed,
                    f1ChildClosed, f2ChildClosed, tallyClosed,
                    marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, unmatchedPaid, makerPaid, f1Paid,
                    f2Paid>>

TriggerTimeoutVoid ==
    /\ ~fillingOpen
    /\ ~cancelled
    /\ ~resolved
    /\ marketAccountState = "LIVE"
    /\ vaultOpen
    /\ resolved' = TRUE
    /\ resolvedOutcome' = 0
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, optState,
                    unmatchedWithdrawn, makerClaimed, f1Claimed, f2Claimed,
                    f1ChildClosed, f2ChildClosed, tallyClosed,
                    marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, unmatchedPaid, makerPaid, f1Paid,
                    f2Paid>>

ClaimMaker ==
    /\ resolved
    /\ ~cancelled
    /\ ~makerClaimed
    /\ makerRemainingPayout > 0
    /\ vaultOpen
    /\ marketAccountState = "LIVE"
    /\ unmatchedPaid' =
        IF unmatchedWithdrawn THEN unmatchedPaid
        ELSE unmatchedPaid + unmatchedMakerStake
    /\ makerPaid' = makerPaid + makerMatchedEntitlement
    /\ makerClaimed' = TRUE
    /\ unmatchedWithdrawn' = TRUE
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled,
                    resolved, resolvedOutcome, optState, f1Claimed,
                    f2Claimed, f1ChildClosed, f2ChildClosed, tallyClosed,
                    marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, f1Paid, f2Paid>>

ClaimF1 ==
    /\ resolved
    /\ ~cancelled
    /\ f1Filled
    /\ ~f1Claimed
    /\ f1Entitlement > 0
    /\ vaultOpen
    /\ marketAccountState = "LIVE"
    /\ f1Paid' = f1Paid + f1Entitlement
    /\ f1Claimed' = TRUE
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, resolved,
                    resolvedOutcome, optState, unmatchedWithdrawn,
                    makerClaimed, f2Claimed, f1ChildClosed, f2ChildClosed,
                    tallyClosed, marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, unmatchedPaid, makerPaid, f2Paid>>

ClaimF2 ==
    /\ resolved
    /\ ~cancelled
    /\ f2Filled
    /\ ~f2Claimed
    /\ f2Entitlement > 0
    /\ vaultOpen
    /\ marketAccountState = "LIVE"
    /\ f2Paid' = f2Paid + f2Entitlement
    /\ f2Claimed' = TRUE
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, resolved,
                    resolvedOutcome, optState, unmatchedWithdrawn,
                    makerClaimed, f1Claimed, f1ChildClosed, f2ChildClosed,
                    tallyClosed, marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, unmatchedPaid, makerPaid, f1Paid>>

DonateVaultDust ==
    /\ vaultOpen
    /\ vaultDust < MaxVaultDust
    /\ vaultDust' = vaultDust + 1
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, resolved,
                    resolvedOutcome, optState, unmatchedWithdrawn,
                    makerClaimed, f1Claimed, f2Claimed, f1ChildClosed,
                    f2ChildClosed, tallyClosed, marketAccountState,
                    vaultOpen, reinitSucceeded, unmatchedPaid, makerPaid,
                    f1Paid, f2Paid>>

CloseOrderToTombstone ==
    /\ marketAccountState = "LIVE"
    /\ vaultOpen
    /\ (cancelled \/ resolved)
    /\ allOwedClaimsSettled
    /\ optimisticStateClosed
    /\ marketAccountState' = "TOMBSTONED"
    /\ vaultOpen' = FALSE
    /\ vaultDust' = 0
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, resolved,
                    resolvedOutcome, optState, unmatchedWithdrawn,
                    makerClaimed, f1Claimed, f2Claimed, f1ChildClosed,
                    f2ChildClosed, tallyClosed, reinitSucceeded,
                    unmatchedPaid, makerPaid, f1Paid, f2Paid>>

CloseF1Child ==
    /\ f1ChildClosable
    /\ ~f1ChildClosed
    /\ f1ChildClosed' = TRUE
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, resolved,
                    resolvedOutcome, optState, unmatchedWithdrawn,
                    makerClaimed, f1Claimed, f2Claimed, f2ChildClosed,
                    tallyClosed, marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, unmatchedPaid, makerPaid, f1Paid,
                    f2Paid>>

CloseF2Child ==
    /\ f2ChildClosable
    /\ ~f2ChildClosed
    /\ f2ChildClosed' = TRUE
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, resolved,
                    resolvedOutcome, optState, unmatchedWithdrawn,
                    makerClaimed, f1Claimed, f2Claimed, f1ChildClosed,
                    tallyClosed, marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, unmatchedPaid, makerPaid, f1Paid,
                    f2Paid>>

CloseVoteTally ==
    /\ ~tallyClosed
    /\ tallyClosable
    /\ tallyClosed' = TRUE
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, resolved,
                    resolvedOutcome, optState, unmatchedWithdrawn,
                    makerClaimed, f1Claimed, f2Claimed, f1ChildClosed,
                    f2ChildClosed, marketAccountState, vaultOpen, vaultDust,
                    reinitSucceeded, unmatchedPaid, makerPaid, f1Paid,
                    f2Paid>>

AttemptReinitSameSeed ==
    /\ marketAccountState = "EMPTY"
    /\ ~reinitSucceeded
    /\ marketAccountState' = "LIVE"
    /\ reinitSucceeded' = TRUE
    /\ UNCHANGED <<fillingOpen, cancelled, f1Filled, f2Filled, resolved,
                    resolvedOutcome, optState, unmatchedWithdrawn,
                    makerClaimed, f1Claimed, f2Claimed, f1ChildClosed,
                    f2ChildClosed, tallyClosed, vaultOpen, vaultDust,
                    unmatchedPaid, makerPaid, f1Paid, f2Paid>>

TerminalStutter ==
    /\ AllAccountsReclaimed
    /\ UNCHANGED vars

------------------------------------------------------------------------------
\* Next-state relation and specification
------------------------------------------------------------------------------

Next ==
    \/ FillF1
    \/ FillF2
    \/ CancelUnfilled
    \/ CloseFillingWindow
    \/ WithdrawUnmatchedMaker
    \/ OpenOptimisticProposal
    \/ SettleOptimisticBonds
    \/ CloseOptimisticStateAnyCaller
    \/ (\E o \in Outcomes : ResolveOrder(o))
    \/ TriggerTimeoutVoid
    \/ ClaimMaker
    \/ ClaimF1
    \/ ClaimF2
    \/ DonateVaultDust
    \/ CloseOrderToTombstone
    \/ CloseF1Child
    \/ CloseF2Child
    \/ CloseVoteTally
    \/ AttemptReinitSameSeed
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars

------------------------------------------------------------------------------
\* Safety invariants
------------------------------------------------------------------------------

TypeOK ==
    /\ fillingOpen \in BOOLEAN
    /\ cancelled \in BOOLEAN
    /\ f1Filled \in BOOLEAN
    /\ f2Filled \in BOOLEAN
    /\ resolved \in BOOLEAN
    /\ resolvedOutcome \in Outcomes
    /\ optState \in OptStates
    /\ unmatchedWithdrawn \in BOOLEAN
    /\ makerClaimed \in BOOLEAN
    /\ f1Claimed \in BOOLEAN
    /\ f2Claimed \in BOOLEAN
    /\ f1ChildClosed \in BOOLEAN
    /\ f2ChildClosed \in BOOLEAN
    /\ tallyClosed \in BOOLEAN
    /\ marketAccountState \in MarketAccountStates
    /\ vaultOpen \in BOOLEAN
    /\ vaultDust \in 0..MaxVaultDust
    /\ reinitSucceeded \in BOOLEAN
    /\ unmatchedPaid \in 0..TotalMakerStake
    /\ makerPaid \in 0..(TotalMakerStake + TotalTakerStake)
    /\ f1Paid \in 0..(1 + MatchedSlice)
    /\ f2Paid \in 0..(1 + MatchedSlice)

OrderVaultSolvency ==
    /\ totalWithdrawn <= TotalMakerStake + filledTakerStake
    /\ (~vaultOpen => totalWithdrawn = TotalMakerStake + filledTakerStake)

NoDoubleUnmatchedPayout ==
    /\ unmatchedPaid <= unmatchedMakerStake
    /\ (unmatchedWithdrawn => unmatchedPaid = unmatchedMakerStake)

TombstoneAntiResurrection ==
    /\ reinitSucceeded = FALSE
    /\ (marketAccountState = "TOMBSTONED" => reinitSucceeded = FALSE)

NoPrematureTombstone ==
    (marketAccountState = "TOMBSTONED") =>
        /\ (cancelled \/ resolved)
        /\ allOwedClaimsSettled
        /\ optimisticStateClosed
        /\ ~vaultOpen

OrderIndependentChildClosure ==
    (marketAccountState = "TOMBSTONED") =>
        /\ (~f1Filled \/ f1ChildClosed \/ f1ChildClosable)
        /\ (~f2Filled \/ f2ChildClosed \/ f2ChildClosable)
        /\ (tallyClosed \/ tallyClosable)

\* Branching-time CTL property AG EF AllAccountsReclaimed is exhaustively
\* checked by formal/verify-statechart.mjs via reverse BFS over 100% of the
\* reachable state graph; AllAccountsReclaimed is its target state predicate.

==============================================================================
