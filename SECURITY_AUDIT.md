# OpenBet v1.2 Security Specification & Formal Verification Report

**Repository:** `OpenBet` (Dual-Stack EVM + Solana)
**Baseline commit:** `ad34be74ff0ccfeaf7c70b5dc7670e1a0e3f6889`
**Document status:** Engineering audit specification and exhaustive formal verification report for OpenBet v1.2 (coupled Core/Pool escrow, `OptimisticBondResolver`, Solana optimistic-vault dust/close semantics, fixed-odds partial-fill `OpenBetOrder` / `OrderAccount`, `OpenBetNativeRouter`, and 9-byte `OBCLOSED` tombstone rent reclamation).
**Verification gate:** `node formal/verify-statechart.mjs --check` (zero npm dependencies, Node.js 22+).

<!-- formal-verify-counts: states=78578 transitions=186680 -->
<!-- formal-verify-order-counts: states=1486 transitions=4601 -->
<!-- formal-verify-mutations: optimistic=5/5 order=3/3 total=8/8 -->

---

## 1. Executive Summary

OpenBet is an adminless, non-upgradeable, zero-external-protocol-dependency prediction and peer-to-peer wagering protocol. It ships two execution stacks sharing one protocol model:

* **EVM (`src/`)**: `OpenBetCore` (1v1 fixed-odds escrow), `OpenBetPool` (2..32-outcome pari-mutuel pool), `SocialMultisigResolver` (M-of-N off-chain witnesses), `ChainlinkPriceResolver` (European expiry anchoring and American touch mode), the v1.1 `OptimisticBondResolver` (bonded optimistic proposal, challenge, arbitration, unchallenged finality, and deadlock timeout), and the v1.2 `OpenBetOrder` fixed-odds partial-fill order core with the immutable `OpenBetNativeRouter` bidirectional binding.
* **Solana (`solana/programs/openbet-solana`)**: native Rust program mirroring the 1v1 Core, multi-outcome Pool, and v1.2 `OrderAccount` on Classic SPL Token accounts, with Ed25519/M-of-N witnesses, Pyth `PriceUpdateV2` resolution, v1.1 optimistic-vault dust sweep and close semantics, and v1.2 9-byte `OBCLOSED` tombstone rent reclamation.

There are no owner roles, no upgrade proxies, no pause switches, no protocol fees, no emergency withdrawal functions, and no privileged deployment scripts. All payouts are pull-based, and every deposit enforces exact token-account balance deltas.

### 1.1 Exhaustive Formal Verification Result

The coupled protocol lifecycle is specified in `formal/OptimisticEscrow.tla` (+ `formal/OptimisticEscrow.cfg`) and the v1.2 order/tombstone lifecycle in `formal/OrderTombstone.tla` (+ `formal/OrderTombstone.cfg`), and exhaustively checked by the zero-dependency executable model checker `formal/verify-statechart.mjs`. The checker parses both `.tla`/`.cfg` pairs into full ASTs, validates lexical scope across all operators (including `Spec`), directly evaluates the parsed TLA+ `Init`/`Next`/invariant ASTs 1-for-1 against 100% of reachable states and transitions, runs eight intentional negative bug mutations (A-E and F-H), and proves both branching-time recovery properties by reverse reachability:

| Metric | Verified value |
| --- | --- |
| Model bounds | `Outcomes = {0,1,2}`, `ExpiryEpoch = 2`, `ChallengeDuration = 1`, `SettlementBuffer = 1`, `ResolveDeadlineEpoch = 5`, `clock = 0..6`, `allowEarlyPropose ∈ {false, true}` |
| Accounting bounds | `MarketDeposited = 10`, `RoundingDust = 1`, `WinnerCount = 2`, `ProposerBond = 2`, `ChallengerBond = 2`, `MaxVaultDust = 1` |
| Reachable states | **78,578** |
| Reachable transitions (including terminal stutter self-loops) | **186,680** |
| Non-stutter transitions (`186,680 - 5,192`) | **181,488** |
| Terminal stutter self-loops | **5,192** |
| Quiescent terminal states | **5,192** |
| Deadlocked states (`NoDeadlock`) | **0** |
| Unrecoverable states (`AG EF TerminalQuiescent`) | **0** |
| Safety invariants (`MarketSolvency`, `BondVaultSolvency`, `NoPrematureProposal`, `ChallengeWindowIntegrity`, `UnchallengedProposalResolvability`) | **5 / 5 PASS** |
| Negative mutation self-tests (A–E) | **5 / 5 caught with shortest counterexample traces** |

Machine-readable count markers (verified by `--check` against the generated models and mutation suite):

`states=78578 transitions=186680` (OptimisticEscrow), `states=1486 transitions=4601` (OrderTombstone), `optimistic=5/5 order=3/3 total=8/8` (negative mutations).

### 1.1.1 Exhaustive v1.2 Order + Tombstone Verification Result

`formal/OrderTombstone.tla` (+ `formal/OrderTombstone.cfg`) is exhaustively checked by the same zero-dependency checker using direct TLA+ AST parity across 100% of reachable states:

| Metric | Verified value |
| --- | --- |
| Model bounds | `TotalMakerStake = 4`, `TotalTakerStake = 2`, `MatchedSlice = 2`, `Outcomes = {0,1,2}`, `MaxVaultDust = 1`, two independent fillers `f1`/`f2`, optional `OptimisticState ∈ {NONE, PROPOSED, SETTLED_UNCLAIMED, CLOSED}` |
| Reachable states | **1,486** |
| Reachable transitions (including terminal stutter self-loops) | **4,601** |
| Non-stutter transitions (`4,601 - 24`) | **4,577** |
| Terminal stutter self-loops | **24** |
| Quiescent terminal states (`AllAccountsReclaimed`) | **24** |
| Deadlocked states (`NoDeadlock`) | **0** |
| Unrecoverable states (`AG EF AllAccountsReclaimed`) | **0** |
| Safety invariants (`OrderVaultSolvency`, `NoDoubleUnmatchedPayout`, `TombstoneAntiResurrection`, `NoPrematureTombstone`, `OrderIndependentChildClosure`) | **5 / 5 PASS** |
| Negative mutation self-tests (F–H) | **3 / 3 caught with shortest counterexample traces** |
| Combined negative mutation self-tests (A–H) | **8 / 8 caught** |

### 1.2 Key Conclusions

1. **Premature optimistic proposals are impossible.** A proposal cannot be created while the market is in `OPEN_PARTICIPATION`; `Propose` requires `LOCKED_ACTIVE` and `proposedAt >= observationStart` holds on every reachable state. Mutation A (allowing `Propose` in `OPEN_PARTICIPATION`) is caught immediately by `NoPrematureProposal` with trace `[Propose(0)]`.
2. **Every unchallenged proposal has a non-empty settlement window.** `Propose` requires `clock + ChallengeDuration + SettlementBuffer <= ResolveDeadlineEpoch`, so every reachable `PROPOSED` state in `LOCKED_ACTIVE` satisfies `challengeDeadline < ResolveDeadlineEpoch` and `ResolveDeadlineEpoch - challengeDeadline >= SettlementBuffer`. Mutation B (`SettlementBuffer = 0`) is caught by `UnchallengedProposalResolvability` at `clock = 4`, `challengeDeadline = ResolveDeadlineEpoch = 5`.
3. **Bond and market-locked funds are conserved and cannot be double-claimed.** `bondClaimed <= bondDeposited` and per-party payouts never exceed deposited bonds. Mutation C (omitting `proposerClaimed = true` on a `TIMEOUT_VOID` refund) is caught by `BondVaultSolvency` after a second `ClaimProposerBond` (`bondClaimed = 4 > bondDeposited = 2`).
4. **Adversarial Solana vault dust cannot strand funds or brick account closure.** `CloseOptimisticState` / `SweepDustAndCloseOptimisticVault` atomically sweeps all unsolicited SPL token dust and closes the vault after owed bonds are settled, rather than requiring the token balance to already be zero. Mutation D (gating close on `vaultDust == 0` without sweeping) is caught by `UniversalFundRecovery` (`AG EF TerminalQuiescent`) with shortest trace `[DonateUnsolicitedVaultDust]`.
5. **Every reachable state can eventually reach a fully settled quiescent state.** Reverse BFS over the complete 78,578-state graph reaches 100% of states from the 5,192 quiescent terminal states (`unrecoverableStates = 0`), and no state is deadlocked (`deadlockedStates = 0`).
6. **v1.2 partial-fill fixed-odds accounting is zero-dust and non-double-payable.** Each fill matches an additive `matchedSlice = 2` against maker stake and `1` taker unit; across VOID, `MAKER_WINS`, and `TAKERS_WIN`, total withdrawals equal `TotalMakerStake + filledTakerStake` exactly when the vault closes (`OrderVaultSolvency`). `WithdrawUnmatchedMaker` and `ClaimMaker` share the `unmatchedWithdrawn` latch in either order (`NoDoubleUnmatchedPayout`). Mutation F (omitting the latch inside `ClaimMaker`) is caught with trace `[FillF1 -> CloseFillingWindow -> ResolveOrder(1) -> ClaimMaker -> WithdrawUnmatchedMaker]` (`unmatchedPaid = 4 > 2`, `totalWithdrawn = 7 > 5`).
7. **9-byte `OBCLOSED` tombstone prevents same-seed resurrection.** Normal closure writes the 9-byte `OBCLOSED` tombstone instead of closing to a 0-byte `system_program` `EMPTY` account, so `AttemptReinitSameSeed` is permanently rejected (`TombstoneAntiResurrection`: `reinitSucceeded = FALSE` in every state). Mutation G (closing to 0-byte `EMPTY` while `VoteTally` is open) is caught with trace `[CancelUnfilled -> CloseOrderToTombstone -> AttemptReinitSameSeed]`.
8. **Tombstoning cannot strand optimistic rent or child-account rent.** `NoPrematureTombstone` requires `(cancelled \/ resolved)`, all owed maker/filler payouts settled, `optState ∈ {NONE, CLOSED}`, and `vaultOpen = FALSE`; `CloseF1Child`, `CloseF2Child`, and `CloseVoteTally` remain callable after tombstone (`OrderIndependentChildClosure`), and reverse BFS proves `AG EF AllAccountsReclaimed` (`unrecoverableStates = 0`). Mutation H (allowing `CloseOrderToTombstone` while `optState = SETTLED_UNCLAIMED`) is caught by both `NoPrematureTombstone` and `UniversalRentRecovery`.

---

## 2. Audit Scope, Components, and Trust Model

### 2.1 Component Inventory

| Component | Location | Role | Admin / Upgrade Surface |
| --- | --- | --- | --- |
| `OpenBetCore` | `src/OpenBetCore.sol` | 1v1 fixed-odds escrow with asymmetric stakes, designated/open takers, mutual dual-signature resolution, timeout void, pull claims | None; immutable, no proxy |
| `OpenBetPool` | `src/OpenBetPool.sol` | 2..32-outcome pari-mutuel pool, per-user cap, optional EIP-712 invite gate, unmatched-single-sided void, floor-rounded `Math.mulDiv` payouts | None; immutable, no proxy |
| `SocialMultisigResolver` | `src/resolvers/SocialMultisigResolver.sol` | Stateless M-of-N witness resolver with EIP-712 domain binding, duplicate-signer bitmap, optional staked-witness exclusion | None; immutable, no proxy |
| `ChainlinkPriceResolver` | `src/resolvers/ChainlinkPriceResolver.sol` | Stateless price resolver: `EXPIRY_GTE/LTE` with successor-round anchoring and cross-phase migrations; `TOUCH_GTE/LTE` with challenge window; L2 sequencer grace checks | None; immutable, no proxy |
| `OptimisticBondResolver` (v1.1) | v1.1 optimistic layer, formally specified in `formal/OptimisticEscrow.tla` | Bonded optimistic proposal -> challenge -> arbitration; unchallenged finality after challenge deadline; `MutualResolve` 1v1 bypass; `TriggerTimeoutVoid` after `ResolveDeadlineEpoch`; proposer/challenger bond claims | None; immutable, no proxy |
| `OpenBetOrder` / `OrderAccount` (v1.2) | EVM order core + Solana `OrderAccount`; formally specified in `formal/OrderTombstone.tla` | Fixed-odds partial-fill order with additive `matchedSlice = 2` per 1-unit fill, independent `OrderFill` children, `WithdrawUnmatchedMaker`/`ClaimMaker` shared latch, optional optimistic state, and 9-byte `OBCLOSED` tombstone rent reclamation | None; immutable, no admin |
| `OpenBetNativeRouter` (v1.2) | v1.2 immutable native-asset router | Bidirectional immutable binding between router and `OpenBetOrder`; exact native/wrapped-token forwarding; no custody of user funds between calls; rejects mismatched or unbound counterparties | None; immutable, no proxy |
| `openbet-solana` | `solana/programs/openbet-solana/src/*` | Native Solana program: Core/Pool, Classic SPL Token vaults, Ed25519/M-of-N witnesses, Pyth `PriceUpdateV2`, closed-account rent reclaim | None; mainnet `ProgramData.upgrade_authority_address == None` enforced |
| Web / SDK / Relay clients | `web/src/`, off-chain Companion/Relay | Client-side codecs, EIP-712/Ed25519 construction and re-verification, RPC/deployment checks, transaction submission | Untrusted coordination only; never custodial |

### 2.2 Trust Model and Assumptions

The protocol's security rests on the following explicit assumptions:

1. **Adminless, immutable contracts and program.** No privileged role can pause, upgrade, drain, censor, or modify market rules after deployment. Every user action is authorized solely by on-chain state, signatures, and protocol invariants.
2. **Classic token semantics.**
   * EVM: `SafeERC20` plus exact balance-delta checks (`balanceAfter - balanceBefore == amount`) rejects fee-on-transfer, rebasing, and non-standard transfers. Contracts rely on ERC-20 `balanceOf`, `transfer`, and `transferFrom` returning/reverting correctly.
   * Solana: only the Classic SPL Token program (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`) is accepted for mints and token accounts. Token-2022 mints/accounts (transfer fees, hooks, permanent delegate, pausable, confidential transfers) are rejected at the owner check.
3. **Oracle and witness assumptions.**
   * Chainlink feeds and the configured L2 sequencer uptime feed provide honest, monotonic round metadata and prices within the configured staleness limits.
   * Pyth `PriceUpdateV2` accounts are owned by the trusted Pyth Receiver program and carry `VerificationLevel::Full`.
   * SocialMultisig witnesses and optimistic arbitrators satisfy their configured threshold/arbitration trust model; bond economics are assumed to make false proposals/challenges uneconomic at deployment time (bond sizing is an operational parameter, not proven economically here).
4. **Cryptographic assumptions.** EIP-712 typed-data digests, ECDSA, ERC-1271 smart-wallet validation, Solana Ed25519, and SHA-256/Pyth verification behave as specified.
5. **Off-chain infrastructure is untrusted.** RPC providers, indexers, API servers, Companion/Relay coordinators, and the web frontend can censor, delay, or lie, but cannot forge signatures or bypass on-chain validation. Clients and on-chain programs must independently recompute hashes/messages and validate proofs.
6. **Finite formal model abstraction.** The TLA+ models and JS checker verify two complete abstract state machines: OptimisticEscrow over discrete epochs `0..6`, outcomes `{0,1,2}`, one aggregated market escrow, one optimistic proposal lifecycle, and bounded unsolicited vault dust; and OrderTombstone over fixed `TotalMakerStake = 4`, `TotalTakerStake = 2`, `MatchedSlice = 2`, two independent fillers, outcomes `{0,1,2}`, optional optimistic state, bounded vault dust, and one parent order account with two `OrderFill` children plus one `VoteTally`. See §9 for scope limits.

### 2.3 Adminless and Immutability Guarantees

#### EVM

* No `Ownable`, `AccessControl`, `Pausable`, upgradeability proxy, delegatecall surface, protocol fee, or emergency withdrawal path exists in `OpenBetCore`, `OpenBetPool`, `SocialMultisigResolver`, `ChainlinkPriceResolver`, the v1.1 `OptimisticBondResolver`, or the v1.2 `OpenBetOrder` / `OpenBetNativeRouter`.
* Resolver parameters are committed per market at creation (`validateConfig` fails fast at creation; resolver contracts are stateless and immutable once deployed).
* The only state-changing entry points are user-driven market lifecycle actions (`create*`, `accept*`/`placeBet`, `cancel*`, `voidUnmatchedPool`, optimistic `Propose`/`Challenge`/`Arbitrate*`/`ResolveViaOptimistic`/`MutualResolve`/`TriggerTimeoutVoid`, and pull claims). Funds can leave only through explicitly authorized refund/claim paths.
* EIP-712 domains bind `chainId` and `verifyingContract`; resolver vote domains additionally bind the calling core contract (`ctx.core`) and `marketId`/outcome.
* Deployment scripts are deterministic broadcast scripts with no privileged writes; `DEPLOYMENT.md` and receipt verification tools bind addresses and code to the expected deployment.

#### Solana

* No admin, pause, fee, or emergency instruction exists in the `OpenBetInstruction` enum (v1.1 tags `0..26` plus the v1.2 order, native-router arrival accounting, and tombstone/child rent-reclamation instructions).
* Mainnet immutability is enforced operationally and programmatically: `solana program deploy --final` / `set-upgrade-authority --final` clears `ProgramData.upgrade_authority_address`; `web/scripts/sync-solana-deployment.mjs` refuses to publish a mainnet receipt with a non-null upgrade authority; the web app inspects live `BPFLoaderUpgradeable` `ProgramData` and flags any active upgrade authority.
* Deterministic PDA seeds, 8-byte ASCII account discriminators, permanent tombstones for `BetAccount`/`PoolAccount`, the v1.2 9-byte `OBCLOSED` `OrderAccount` tombstone, and frozen `WitnessSetAccount` prevent account substitution or seed replay.
* v1.1/v1.2 optimistic bond recovery and vault closure have zero admin keys: `ClaimOptimisticBond` (`Tag 24`) is independently pull-claimable by proposer and challenger as soon as their entitlement becomes finalizable, and `CloseOptimisticState` (`Tag 25`) is callable by `state.proposer` (to any destination) or permissionlessly by any signer when `destination == state.proposer` once the market is terminal and all owed bonds are settled, atomically sweeping any unsolicited SPL token dust and reclaiming the state and vault rent lamports without letting an unresponsive proposer block `CloseBet` / `ClosePool` / `CloseOrder`.
* v1.2 `OpenBetNativeRouter` binding is immutable and bidirectional (`WETH`, `CORE`, `POOL`, `ORDER`, `OPTIMISTIC_RESOLVER` immutables on the router; `TRUSTED_ROUTER` immutable on `OpenBetCore`, `OpenBetPool`, `OpenBetOrder`, and `OptimisticBondResolver`); both directions are checked on every native routed path, and no contract has an admin or upgrade surface.

---

## 3. Fund Conservation Equations

### 3.1 1v1 Fixed-Odds Escrow (`OpenBetCore` / Solana Core)

Let a locked bet have maker stake `M > 0` and taker stake `T > 0`, with total deposited `D = M + T`:

* **Cancel while `OPEN`:** `makerStake = M` is refunded exactly once to a non-zero `recipient`; `CANCELLED` state prevents accept/resolve/claim. Conservation: `refunded = M <= D`.
* **Locked `VOID` (resolver outcome `0` or `triggerTimeoutVoid`):**
  * maker claim: `M`
  * taker claim: `T`
  * total claims: `M + T = D`
* **Locked winner (`MAKER_WINS = 1` or `TAKER_WINS = 2`):**
  * winner claim: `M + T = D`; loser claim: `0`
  * total claims: `D`
* **Mutual resolution (`outcome ∈ {0,1,2}`):** same payout function as above after both maker and taker signatures are verified; `sigDeadline` is enforced.
* **Invariant:** each party's `claimed[betId][account]` bit is set before transfer; sum of all claims/refunds never exceeds `D`; contract token balance is always at least the sum of unclaimed locked liabilities across live bets.

### 3.2 Pari-Mutuel Pool (`OpenBetPool` / Solana Pool)

Let `P = totalPool` be the sum of all user stakes, `W = outcomePool[finalOutcome] > 0` be the winning outcome's total stake, `K = WinnerCount` be the number of users with positive winning stake `s_i > 0`, and `sum_{i=1..K} s_i = W`.

Winning user `i` receives:

```
payout_i = floor(s_i * P / W) = Math.mulDiv(s_i, P, W)
```

Define the integer remainders:

```
r_i = s_i * P - payout_i * W,   0 <= r_i < W
```

Summing over all `K` winners:

```
sum_i (s_i * P) = P * sum_i s_i = P * W
sum_i payout_i * W + sum_i r_i = P * W
sum_i payout_i = P - (sum_i r_i) / W
```

Because `0 <= sum_i r_i < K * W`, the residual rounding dust

```
dust = P - sum_i payout_i = (sum_i r_i) / W
```

is an integer satisfying:

```
0 <= dust < K_winners = WinnerCount
```
(equivalently, `marketRoundingDust < WinnerCount = 2` in the coupled formal model).

This proves the exact bound required by the formal model (`marketRoundingDust < WinnerCount`) and `MarketSolvency` (`marketClaimed + marketRoundingDust <= P`). It also guarantees that the final winner's claim never reverts due to insufficient pool balance: total claims are `P - dust <= P`.

* **`VOID` outcome:** every bettor claims `userTotalStake`; total claims equal `P`; `dust = 0`.
* **Empty-winner auto-downgrade:** if a resolver returns a winning outcome with `outcomePool == 0`, `OpenBetPool` and Solana Pool downgrade `finalOutcome` to `0 (VOID)` so funds remain claimable.
* **Unmatched single-sided pool (`activeOutcomesCount < 2`, after `bettingCloseTime`):** `voidUnmatchedPool` sets `VOID`; bettors pull refunds equal to `userTotalStake`; total claims equal `P`.
* **Math safety:** EVM uses OpenZeppelin `Math.mulDiv` (512-bit intermediate product, floor division); Solana uses `u128` intermediate `mul_div_floor` with checked arithmetic (`u64` totals, matching SPL supply).

### 3.3 Optimistic Bond Conservation (`OptimisticBondResolver`)

Bond accounting is isolated from market escrow and unsolicited vault dust. Let:

* `proposerBond = ProposerBond` if a proposal exists (`optStatus != NONE`), else `0`.
* `challengerBond = ChallengerBond` if a challenge exists (`optStatus ∈ {CHALLENGED, ARBITRATED}`), else `0`.
* `bondDeposited = proposerBond + challengerBond`.
* `bondClaimed = proposerPaid + challengerPaid`.

Settlement rules modelled and verified:

| Proposal / arbitration state | Proposer entitlement | Challenger entitlement |
| --- | --- | --- |
| `PROPOSED` with `clock > challengeDeadline` or terminal market (including unchallenged `ResolveViaOptimistic`, `MutualResolve`, or `TriggerTimeoutVoid`) | own `proposerBond` | none (`0`) |
| `CHALLENGED` (unarbitrated) with `clock > ResolveDeadlineEpoch` or terminal market (`MutualResolve` / `TriggerTimeoutVoid`) | own `proposerBond` | own `challengerBond` |
| `ARBITRATED` after `ArbitrateWinner(o)` with `o == propOutcome` (claimable immediately; invariant across subsequent `ResolveViaOptimistic`, `MutualResolve`, or `TriggerTimeoutVoid`) | `proposerBond + challengerBond` (winner takes both) | `0` (bond settled by proposer claim) |
| `ARBITRATED` after `ArbitrateWinner(o)` with `o != propOutcome` (claimable immediately; invariant across subsequent `ResolveViaOptimistic`, `MutualResolve`, or `TriggerTimeoutVoid`) | `0` (bond settled by challenger claim) | `proposerBond + challengerBond` (winner takes both) |
| `ARBITRATED` after `ArbitrateSplit(o)` (`o ∈ Outcomes`; claimable immediately; invariant across subsequent market resolution paths) | own `proposerBond` | own `challengerBond` |

Required invariants (proven on every reachable state):

* `bondClaimed <= bondDeposited` (`BondVaultSolvency`).
* Per-party payouts never exceed total deposited bonds: `proposerPaid <= bondDeposited`, `challengerPaid <= bondDeposited`.
* Each deposited bond is claimable exactly once; the winner-takes-all branch atomically settles both bond flags when it pays both bonds, preventing the losing party from claiming a second time.
* Withdrawals are bounded by explicit liability accounting, never by raw token balance of a shared contract or Solana vault that may also contain market escrow or unsolicited dust.
* After every resolution path, both deposited bonds can be claimed and the vault can be closed; no bond is permanently stranded.

### 3.4 Solana Rent, Vault Rent, and Unsolicited SPL Dust Sweep

* Solana SPL token accounts and program PDAs require rent-exempt lamport balances. `BetVault` and `PoolVault` are PDAs owned by the Classic SPL Token program; their token accounts cannot be closed while the SPL token balance is non-zero.
* Classic SPL Token allows any holder of the mint to transfer arbitrary token units to any initialized token account, including the protocol vault. An attacker can therefore send `1` unit of unsolicited SPL token dust to an optimistic vault at any time while it exists.
* **Mitigation (`CloseOptimisticState` / `SweepDustAndCloseOptimisticVault`):** closure is authorized by `state.proposer` (the original rent payer) and gated on market terminality and all owed bonds being settled, then atomically transfers the entire remaining vault token balance (`vaultDust`) to a designated destination token account and closes both the SPL token account and `OptimisticStateAccount`, reclaiming their rent lamports. Because `ClaimOptimisticBond` (`Tag 24`) is an independent pull claim, challenger bond payouts never depend on `proposer` closing the state account. Gating closure on `vaultBalance == 0` without sweeping would permanently strand any state containing unsolicited dust and make closure unrecoverable — exactly the bug exposed by Mutation D.
* Rent-exempt PDA creation uses `create_pda_account_safe`: it tolerates pre-existing lamports on a 0-byte system-owned account (`account.lamports() > 0 && account.data_is_empty() && account.owner == system_program::ID`), tops up only `rent_minimum.saturating_sub(current_lamports)`, and then performs signed `allocate` + `assign`. This defeats 1-lamport pre-funding griefing.
* Closed accounts are restricted:
  * `PoolPositionAccount` only after `pool.status == Resolved` and either `position.claimed` or `compute_pool_payout(pool, position) == 0`.
  * `VoteTallyAccount` only after the market is `Resolved` or `Cancelled`.
  * `BetAccount` and `PoolAccount` are never closed (permanent tombstones prevent seed replay).
  * `WitnessSetAccount` is never closed once frozen.
  * v1.2 `OrderAccount` is closed only into a 9-byte `OBCLOSED` tombstone (`system_program`-owned `EMPTY` is forbidden); `OrderFill` children and `VoteTally` remain independently closeable before or after the parent tombstone.

### 3.5 Fixed-Odds Partial-Fill Order Zero-Dust Conservation (`OpenBetOrder` / `OrderAccount`)

Let an order have:

* maker stake `M = TotalMakerStake` (formal bound `M = 4`);
* total taker stake `T = TotalTakerStake` (formal bound `T = 2`, i.e. 2:1 odds);
* two independent fillers `f1`, `f2`, each filling `t_i = 1` taker unit and matching an additive maker `matchedSlice = 2` per fill;
* filled taker stake `F = sum_i t_i ∈ {0,1,2}`;
* matched maker stake `M_matched = sum_i m_i = 2F` (where `m_i = 2` if filler `i` filled, else `0`);
* unmatched maker stake `M_unmatched = M - M_matched = 4 - 2F` (values `4, 2, 0`).

Outcome payouts:

| Outcome | Maker entitlement | Filler `i` entitlement | Total payout |
| --- | --- | --- | --- |
| `VOID (0)` | `M` (`4`) | `t_i` (`1`) | `M + F` |
| `MAKER_WINS (1)` | `M + F` (`4 + F`) | `0` | `M + F` |
| `TAKERS_WIN (2)` | `M_unmatched` (`4 - 2F`) | `t_i + m_i` (`3`) | `M + F` |

Every path distributes exactly `M + F = TotalMakerStake + filledTakerStake` with zero rounding dust:

* `VOID`: `4 + F`.
* `MAKER_WINS`: maker `4 + F`, fillers `0`.
* `TAKERS_WIN`: maker `(4 - 2F) + 3F = 4 + F`.

The cumulative accounting variables are `unmatchedPaid`, `makerPaid`, `f1Paid`, `f2Paid`:

```
totalWithdrawn = unmatchedPaid + makerPaid + f1Paid + f2Paid
OrderVaultSolvency:
    totalWithdrawn <= TotalMakerStake + filledTakerStake
    (~vaultOpen) => totalWithdrawn = TotalMakerStake + filledTakerStake
```

`WithdrawUnmatchedMaker` pays `M_unmatched` and latches `unmatchedWithdrawn = TRUE`. `ClaimMaker` pays the remaining `unmatched` component (if not already withdrawn) plus `makerMatchedEntitlement` (`M_matched` for VOID, `M_matched + F` for MAKER_WINS, `0` for TAKERS_WIN) and also latches `unmatchedWithdrawn = TRUE`. Therefore:

```
NoDoubleUnmatchedPayout:
    unmatchedPaid <= M_unmatched
    unmatchedWithdrawn => unmatchedPaid = M_unmatched
```

holds for either ordering of `WithdrawUnmatchedMaker` and `ClaimMaker`. A losing filler (`MAKER_WINS`, entitlement `0`) is considered settled for tombstone gating; a child account may be closed if claimed or losing.

### 3.6 9-Byte `OBCLOSED` Tombstone and Rent-Reclamation Lifecycle

* **Tombstone anti-resurrection:** normal `CloseOrderToTombstone` transitions the parent `OrderAccount` from `LIVE` to a **9-byte `OBCLOSED` tombstone** owned by the program, not to a 0-byte `EMPTY` account owned by `system_program`. The 9-byte tombstone prevents any later `AttemptReinitSameSeed`/PDA reallocation at the same deterministic seed. `TombstoneAntiResurrection` requires `reinitSucceeded = FALSE` in every reachable state; Mutation G (closing to 0-byte `EMPTY`) is caught when `AttemptReinitSameSeed` succeeds.
* **No premature tombstone:** `CloseOrderToTombstone` requires `(cancelled \/ resolved)`, all owed maker/filler claims settled, `optState ∈ {NONE, CLOSED}`, and an open vault ready for atomic dust sweep. It atomically sweeps `vaultDust` and sets `vaultOpen = FALSE` while writing the tombstone. `NoPrematureTombstone` enforces `marketAccountState = TOMBSTONED ⇒ (cancelled ∨ resolved) ∧ allOwedClaimsSettled ∧ optState ∈ {NONE,CLOSED} ∧ ¬vaultOpen`.
* **Optional optimistic lifecycle:** `NONE -> PROPOSED` (`OpenOptimisticProposal`), `PROPOSED -> SETTLED_UNCLAIMED` (`SettleOptimisticBonds` after resolution), `SETTLED_UNCLAIMED -> CLOSED` (`CloseOptimisticStateAnyCaller`, permissionless). A tombstone cannot be written while optimistic state is merely `SETTLED_UNCLAIMED`; Mutation H is caught by `NoPrematureTombstone` and `UniversalRentRecovery`.
* **Order-independent child closure:** `OrderFill` child accounts for `f1`/`f2` and the `VoteTally` account remain independently closeable regardless of parent `marketAccountState`, including after `TOMBSTONED`. `CloseF1Child`/`CloseF2Child` require the child to be filled and either claimed or losing; `CloseVoteTally` requires cancellation, resolution, closed optimistic state, or tombstone. The target `AllAccountsReclaimed` is reached from 100% of the 1,486 reachable states (`deadlockedStates = 0`, `unrecoverableStates = 0`).

---

## 4. Formal Specification: `OptimisticEscrow.tla`, `OrderTombstone.tla`, and `verify-statechart.mjs`

### 4.1 Artifacts and Executable Mirror

| File | Purpose |
| --- | --- |
| `formal/OptimisticEscrow.tla` | Standard TLA+ coupled state machine (`EXTENDS Naturals, FiniteSets`): market phases, optimistic resolver lifecycle, pull claims, bond entitlements, unsolicited vault dust donation, sweep-and-close, and terminal stutter |
| `formal/OptimisticEscrow.cfg` | TLC configuration matching all OptimisticEscrow JS bounds and safety invariants |
| `formal/OrderTombstone.tla` | Standard TLA+ v1.2 state machine: fixed-odds partial-fill `OpenBetOrder`/`OrderAccount`, two independent fillers, additive `MatchedSlice = 2`, optional optimistic state, 9-byte `OBCLOSED` tombstone closure, child/tally rent recovery, and terminal stutter |
| `formal/OrderTombstone.cfg` | TLC configuration matching all OrderTombstone JS bounds and safety invariants |
| `formal/verify-statechart.mjs` | Zero-dependency Node.js 22 ES module implementing full `.tla`/`.cfg` AST parsing, scope checking, direct 1-for-1 TLA+ transition & invariant evaluation against both JS transition relations, exhaustive forward BFS for both models, all ten safety invariants, eight negative mutation self-tests (A-E, F-H), reverse BFS for `AG EF TerminalQuiescent` and `AG EF AllAccountsReclaimed`, and deterministic `formal/statechart.mmd` generation/checking (`--write` / `--check`) |
| `formal/statechart.mmd` | Generated business-readable grouped Mermaid `stateDiagram-v2` covering both v1.1 OptimisticEscrow and v1.2 OrderTombstone with verified counts |

### 4.2 Model State and Bounds

The formal model joins the market escrow lifecycle and the optimistic resolver/vault lifecycle into one coupled state machine so reachability, resolution, and recovery are checked across all interleavings.

**Finite bounds (TLA+ constants and JS constants):**

```
Outcomes               = {0, 1, 2}
ExpiryEpoch            = 2
ChallengeDuration      = 1
SettlementBuffer       = 1
ResolveDeadlineEpoch   = 5
MaxClock               = 6          (discrete epochs 0..6)
ObservationUnset       = 7
MarketDeposited        = 10
RoundingDust           = 1
WinnerCount            = 2
ProposerBond           = 2
ChallengerBond         = 2
MaxVaultDust           = 1          (one adversarial 1-unit SPL dust transfer)
```

**State variables:**

`clock`, `allowEarlyPropose`, `marketPhase`, `marketPath`, `observationStart`, `optStatus`, `propOutcome`, `arbOutcome`, `arbMode`, `proposedAt`, `challengeDeadline`, `resolvedAt`, `marketOutcome`, `marketClaimed`, `marketRoundingDust`, `proposerClaimed`, `challengerClaimed`, `proposerPaid`, `challengerPaid`, `vaultDust`, `vaultOpen`.

**Derived accounting:**

* `proposerBond = (optStatus != "NONE") ? ProposerBond : 0`
* `challengerBond = (optStatus ∈ {"CHALLENGED", "ARBITRATED"}) ? ChallengerBond : 0`
* `bondDeposited = proposerBond + challengerBond`
* `bondClaimed = proposerPaid + challengerPaid`
* `payableEscrow = MarketDeposited - marketRoundingDust`

### 4.3 Transition Relation

All transitions in `formal/OptimisticEscrow.tla` and `formal/verify-statechart.mjs`:

| Action | Guards | Effects |
| --- | --- | --- |
| `TickClock` | `clock < 6` and `marketPhase ∈ {OPEN_PARTICIPATION, LOCKED_ACTIVE}` | `clock' = clock + 1` |
| `AcceptOrCloseBetting` | `marketPhase = OPEN_PARTICIPATION`, `clock < ExpiryEpoch` | `marketPhase' = LOCKED_ACTIVE`, `observationStart' = clock` |
| `CancelOpenBet` | `marketPhase = OPEN_PARTICIPATION` | `marketPhase' = CANCELLED`, `marketPath' = CANCELLED`, `marketClaimed' = MarketDeposited`, `marketRoundingDust' = 0`, `marketOutcome' = 0`, `resolvedAt' = clock` (immediate maker refund) |
| `VoidUnmatchedPool` | `marketPhase = OPEN_PARTICIPATION` | `marketPhase' = RESOLVED`, `marketPath' = UNMATCHED_VOID`, `marketOutcome' = 0`, `marketRoundingDust' = 0`, `resolvedAt' = clock` (single-sided refund via `ClaimMarketEscrow`) |
| `DonateUnsolicitedVaultDust` | `vaultOpen`, `vaultDust < MaxVaultDust` | `vaultDust' = vaultDust + 1` (allowed at any time while vault is open) |
| `Propose(o)` | `o ∈ Outcomes`, `marketPhase = LOCKED_ACTIVE`, `optStatus = NONE`, `(allowEarlyPropose \/ clock >= ExpiryEpoch)`, `clock + ChallengeDuration + SettlementBuffer <= ResolveDeadlineEpoch` | `optStatus' = PROPOSED`, `propOutcome' = o`, `proposedAt' = clock`, `challengeDeadline' = clock + ChallengeDuration` |
| `Challenge` | `marketPhase = LOCKED_ACTIVE`, `optStatus = PROPOSED`, `~proposerClaimed`, `~challengerClaimed`, `clock <= challengeDeadline` | `optStatus' = CHALLENGED` |
| `ArbitrateWinner(o)` | `o ∈ Outcomes`, `marketPhase = LOCKED_ACTIVE`, `optStatus = CHALLENGED`, `~proposerClaimed`, `~challengerClaimed`, `clock <= ResolveDeadlineEpoch` | `optStatus' = ARBITRATED`, `arbOutcome' = o`, `arbMode' = WINNER` |
| `ArbitrateSplit(o)` | `o ∈ Outcomes`, `marketPhase = LOCKED_ACTIVE`, `optStatus = CHALLENGED`, `~proposerClaimed`, `~challengerClaimed`, `clock <= ResolveDeadlineEpoch` | `optStatus' = ARBITRATED`, `arbOutcome' = o`, `arbMode' = SPLIT` |
| `ResolveViaOptimistic` | `marketPhase = LOCKED_ACTIVE`, `clock <= ResolveDeadlineEpoch`, `((optStatus = PROPOSED /\ clock > challengeDeadline) \/ optStatus = ARBITRATED)` | `marketPhase' = RESOLVED`, `marketPath' = RESOLVER`, `resolvedAt' = clock`, `marketOutcome' = optimisticOutcome`, `marketRoundingDust' = (outcome == 0 ? 0 : RoundingDust)` |
| `MutualResolve(o)` | `o ∈ Outcomes`, `marketPhase = LOCKED_ACTIVE` (any `clock`) | `marketPhase' = RESOLVED`, `marketPath' = MUTUAL`, `resolvedAt' = clock`, `marketOutcome' = o`, `marketRoundingDust' = (o == 0 ? 0 : RoundingDust)` |
| `TriggerTimeoutVoid` | `marketPhase = LOCKED_ACTIVE`, `clock > ResolveDeadlineEpoch` | `marketPhase' = RESOLVED`, `marketPath' = TIMEOUT_VOID`, `resolvedAt' = clock`, `marketOutcome' = 0`, `marketRoundingDust' = 0` |
| `ClaimMarketEscrow` | `marketPhase = RESOLVED`, `marketClaimed < payableEscrow` | `marketClaimed' = payableEscrow` (aggregate pull claim of all payable escrow; rounding dust is never claimed) |
| `ClaimProposerBond` | `bondClaimable` (`PROPOSED /\ (clock > challengeDeadline \/ terminalMarket)`, `CHALLENGED /\ (clock > ResolveDeadlineEpoch \/ terminalMarket)`, or `ARBITRATED`), `proposerBond > 0`, `!proposerClaimed`, `proposerEntitlement > 0` | adds entitlement to `proposerPaid`, sets `proposerClaimed' = TRUE`, and if proposer wins arbitration sets `challengerClaimed' = TRUE` (winner takes both bonds) |
| `ClaimChallengerBond` | `bondClaimable`, `challengerBond > 0`, `!challengerClaimed`, `challengerEntitlement > 0` | adds entitlement to `challengerPaid`, sets `challengerClaimed' = TRUE`, and if challenger wins arbitration sets `proposerClaimed' = TRUE` |
| `SweepDustAndCloseOptimisticVault` | `vaultOpen`, terminal market, `bondsSettled` | `vaultOpen' = FALSE`, `vaultDust' = 0` (atomic dust sweep and close) |
| `TerminalStutter` | `TerminalQuiescent` | state unchanged (self-loop only on valid quiescent states) |

`TerminalQuiescent` is the exact target of `UniversalFundRecovery`:

```
TerminalQuiescent ==
    terminalMarket
    /\ marketClaimed = payableEscrow
    /\ bondClaimed = bondDeposited
    /\ (proposerBond = 0 \/ proposerClaimed)
    /\ (challengerBond = 0 \/ challengerClaimed)
    /\ ~vaultOpen
    /\ vaultDust = 0
```

`TerminalStutter` is enabled only when `TerminalQuiescent` holds. Therefore it prevents false deadlocks at genuinely settled terminal states without masking any unexpected deadlock (a non-quiescent terminal state with no remaining progress action would be reported as deadlocked; verified count is `0`).

### 4.4 Mandatory Safety Invariants and Graph Properties

1. **`MarketSolvency`**
   ```
   marketClaimed + marketRoundingDust <= MarketDeposited
   /\ marketRoundingDust < WinnerCount
   /\ marketClaimed <= payableEscrow
   ```
2. **`BondVaultSolvency`**
   ```
   bondClaimed <= bondDeposited
   /\ proposerPaid <= bondDeposited
   /\ challengerPaid <= bondDeposited
   ```
3. **`NoPrematureProposal`**
   ```
   optStatus != "NONE" => proposedAt >= observationStart
   ```
   `observationStart` is initialized to `ObservationUnset = 7` while the market is `OPEN_PARTICIPATION` and is set to `clock` only by `AcceptOrCloseBetting`. Thus any proposal while still `OPEN_PARTICIPATION` violates this invariant, including when `allowEarlyPropose = TRUE`.
4. **`ChallengeWindowIntegrity`**
   ```
   marketPath = "RESOLVER" =>
       (optStatus = "PROPOSED" /\ resolvedAt > challengeDeadline /\ marketOutcome = propOutcome)
       \/ (optStatus = "ARBITRATED" /\ marketOutcome = arbOutcome)
   ```
5. **`UnchallengedProposalResolvability`**
   ```
   (optStatus = "PROPOSED" /\ marketPhase = "LOCKED_ACTIVE") =>
       challengeDeadline < ResolveDeadlineEpoch
       /\ ResolveDeadlineEpoch - challengeDeadline >= SettlementBuffer
   ```
   Guaranteed by the `Propose` guard `clock + ChallengeDuration + SettlementBuffer <= ResolveDeadlineEpoch`; verified on every reachable state.
6. **`UniversalFundRecovery` (`CTL: AG EF TerminalQuiescent`)**
   Reverse BFS from all reachable `TerminalQuiescent` states over the complete transition graph marks every reachable state as recoverable. Verified result: 5,192 quiescent states, 78,578 reachable states, `unrecoverableStates = 0`, `deadlockedStates = 0`.

In TLA+, `TerminalQuiescent` is the target predicate and the CTL branching-time property is checked by the reverse-reachability algorithm in `formal/verify-statechart.mjs` (standard TLA+ LTL cannot directly express `AG EF`). TLC can consume `formal/OptimisticEscrow.tla` + `formal/OptimisticEscrow.cfg` for independent safety-invariant checking.

### 4.5 Reverse-Proven Negative Mutation Self-Tests

`formal/verify-statechart.mjs` injects five intentional bugs into its in-memory transition relation and verifies that the corresponding property fails with a concrete shortest counterexample trace (BFS discovery order). A checker that passes these mutations would be tautological; all five are caught:

| ID | Injected bug | Caught by | Shortest counterexample trace (from `verify-statechart.mjs`) | Violating state evidence |
| --- | --- | --- | --- | --- |
| A | Allow `Propose` during `OPEN_PARTICIPATION` | `NoPrematureProposal` | `allowEarlyPropose=true; [Propose(0)]` | `clock=0`, `marketPhase=OPEN_PARTICIPATION`, `optStatus=PROPOSED`, `proposedAt=0 < observationStart=7` |
| B | Allow `Propose` with `SettlementBuffer = 0` | `UnchallengedProposalResolvability` | `allowEarlyPropose=false; [TickClock -> AcceptOrCloseBetting -> TickClock -> TickClock -> TickClock -> Propose(0)]` | `clock=4`, `marketPhase=LOCKED_ACTIVE`, `optStatus=PROPOSED`, `challengeDeadline=5 == ResolveDeadlineEpoch` |
| C | Forget to set `proposerClaimed = true` on `TIMEOUT_VOID` refund | `BondVaultSolvency` | `allowEarlyPropose=false; [TickClock -> AcceptOrCloseBetting -> TickClock -> TickClock -> Propose(0) -> TickClock -> TickClock -> TickClock -> TriggerTimeoutVoid -> ClaimProposerBond -> ClaimProposerBond]` | `clock=6`, `marketPath=TIMEOUT_VOID`, `optStatus=PROPOSED`, `bondClaimed=4 > bondDeposited=2`, `proposerPaid=4` |
| D | Gate vault close on `vaultDust == 0` without sweeping unsolicited dust | `UniversalFundRecovery` (`AG EF TerminalQuiescent`) | `allowEarlyPropose=false; [DonateUnsolicitedVaultDust]` | `clock=0`, `marketPhase=OPEN_PARTICIPATION`, `vaultDust=1`, `vaultOpen=true`; no action can reduce dust or close the vault, so the state is unrecoverable |
| E | Allow non-monotonic `FakeCore` reopen + arbitrate after early `CHALLENGED` refund without claimed-flag latch | `BondVaultSolvency` | `allowEarlyPropose=true; [AcceptOrCloseBetting -> Propose(0) -> Challenge -> MutualResolve(0) -> ClaimProposerBond -> FakeCoreReopenAfterRefund -> ArbitrateWinner(1) -> ClaimChallengerBond]` | `optStatus=ARBITRATED`, `bondClaimed=6 > bondDeposited=4`, `proposerPaid=2`, `challengerPaid=4` |

### 4.6 Verified Statechart

The diagram below is embedded byte-for-byte from `formal/statechart.mmd` and is verified by `node formal/verify-statechart.mjs --check`.

```mermaid
%% OpenBet v1.2 coupled optimistic escrow + fixed-odds partial-fill Order + 9-byte OBCLOSED tombstone
%% Generated by formal/verify-statechart.mjs; edit the model or template, never this file.
%% OptimisticEscrow bounds: Outcomes={0,1,2}, ExpiryEpoch=2, ChallengeDuration=1, SettlementBuffer=1, ResolveDeadlineEpoch=5, clock=0..6
%% OptimisticEscrow allowEarlyPropose={false,true}; MarketDeposited=10; WinnerCount=2; RoundingDust=1; MaxVaultDust=1
%% OptimisticEscrow reachable states: 78578
%% OptimisticEscrow reachable transitions (including terminal stutter): 186680
%% OptimisticEscrow terminal stutter self-loops: 5192
%% OptimisticEscrow deadlocked states: 0
%% OptimisticEscrow unrecoverable states (AG EF TerminalQuiescent): 0
%% OrderTombstone bounds: TotalMakerStake=4, TotalTakerStake=2, MatchedSlice=2, Outcomes={0,1,2}, MaxVaultDust=1
%% OrderTombstone reachable states: 1486
%% OrderTombstone reachable transitions (including terminal stutter): 4601
%% OrderTombstone terminal stutter self-loops: 24
%% OrderTombstone deadlocked states: 0
%% OrderTombstone unrecoverable states (AG EF AllAccountsReclaimed): 0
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
        OptimisticEscrow verified reachable states: 78578
        Verified reachable transitions (incl. TerminalStutter): 186680
        Invariants: MarketSolvency, BondVaultSolvency, NoPrematureProposal,
        ChallengeWindowIntegrity, UnchallengedProposalResolvability.
        Graph: deadlockedStates=0, unrecoverableStates=0.
    end note
    note right of VAULT_CLOSED
        CloseOptimisticState sweeps all vaultDust before closing; gating on
        vaultDust == 0 without sweeping leaves adversarial dust unrecoverable.
    end note
    note right of ORDER_TOMBSTONED
        OrderTombstone verified reachable states: 1486
        Verified reachable transitions (incl. TerminalStutter): 4601
        Invariants: OrderVaultSolvency, NoDoubleUnmatchedPayout, TombstoneAntiResurrection,
        NoPrematureTombstone, OrderIndependentChildClosure.
        Graph: deadlockedStates=0, unrecoverableStates=0.
        Normal close writes the 9-byte OBCLOSED tombstone; 0-byte EMPTY would allow seed reinit.
    end note
```

### 4.7 One-Command Reproduction

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
node formal/verify-statechart.mjs --check
```

Expected exit code `0`, with both `.tla`/`.cfg` syntax & parity validations, all 10 invariants across both models, `NoDeadlock`, `UniversalFundRecovery`, `UniversalRentRecovery`, all 8 negative mutations (A-H), and the statechart/audit drift checks passing. To regenerate `formal/statechart.mmd` after a model change, run:

```bash
node formal/verify-statechart.mjs --write
```

The script runs in a few seconds with zero npm dependencies. Optional independent TLA+ verification (requires a TLA+ Toolbox/TLC installation, not required by the CI gate):

```bash
tlc -config formal/OptimisticEscrow.cfg formal/OptimisticEscrow.tla
tlc -config formal/OrderTombstone.cfg formal/OrderTombstone.tla
```

### 4.8 v1.2 Formal Specification: `OrderTombstone.tla`

`formal/OrderTombstone.tla` models the `OpenBetOrder` / Solana `OrderAccount` partial-fill lifecycle and the 9-byte `OBCLOSED` tombstone rent-reclamation path. It is parsed, scope-checked, and directly AST-evaluated by `formal/verify-statechart.mjs` on 100% of reachable states and transitions.

**Finite bounds (TLA+ constants and JS constants):**

```
TotalMakerStake        = 4
TotalTakerStake        = 2
MatchedSlice           = 2          (additive maker stake matched per 1-unit filler fill)
Outcomes               = {0, 1, 2}  (0 = VOID, 1 = MAKER_WINS, 2 = TAKERS_WIN)
MaxVaultDust           = 1          (one adversarial 1-unit unsolicited SPL dust transfer)
```

**State variables:** `fillingOpen`, `cancelled`, `f1Filled`, `f2Filled`, `resolved`, `resolvedOutcome`, `optState` (`NONE`, `PROPOSED`, `SETTLED_UNCLAIMED`, `CLOSED`), `unmatchedWithdrawn`, `makerClaimed`, `f1Claimed`, `f2Claimed`, `f1ChildClosed`, `f2ChildClosed`, `tallyClosed`, `marketAccountState` (`LIVE`, `TOMBSTONED`), `vaultOpen`, `vaultDust`, `reinitSucceeded`, `unmatchedPaid`, `makerPaid`, `f1Paid`, `f2Paid`.

**Derived accounting:**

* `filledTakerStake = (f1Filled ? 1 : 0) + (f2Filled ? 1 : 0)`.
* `matchedMakerStake = (f1Filled ? MatchedSlice : 0) + (f2Filled ? MatchedSlice : 0)`.
* `unmatchedMakerStake = TotalMakerStake - matchedMakerStake`.
* `totalWithdrawn = unmatchedPaid + makerPaid + f1Paid + f2Paid`.
* `f1Entitlement` / `f2Entitlement`: `1` for `VOID`, `0` for `MAKER_WINS`, `1 + MatchedSlice = 3` for `TAKERS_WIN` (when filled).
* `makerMatchedEntitlement`: `matchedMakerStake` for `VOID`, `matchedMakerStake + filledTakerStake` for `MAKER_WINS`, `0` for `TAKERS_WIN`.
* `makerRemainingPayout = makerMatchedEntitlement + (unmatchedWithdrawn ? 0 : unmatchedMakerStake)`.
* `allOwedClaimsSettled = (cancelled ∨ (resolved ∧ (makerClaimed ∨ makerRemainingPayout = 0) ∧ (unmatchedWithdrawn ∨ unmatchedMakerStake = 0))) ∧ (f1Filled ⇒ (f1Claimed ∨ (resolved ∧ resolvedOutcome = 1))) ∧ (f2Filled ⇒ (f2Claimed ∨ (resolved ∧ resolvedOutcome = 1)))`.
* `AllAccountsReclaimed`: `TOMBSTONED ∧ ¬vaultOpen ∧ vaultDust = 0 ∧ optState ∈ {NONE,CLOSED} ∧ (¬f1Filled ∨ f1ChildClosed) ∧ (¬f2Filled ∨ f2ChildClosed) ∧ tallyClosed ∧ allOwedClaimsSettled`.

**Transition relation (exact mirror in `verify-statechart.mjs`):**

| Action | Guards | Effects |
| --- | --- | --- |
| `FillF1` / `FillF2` | `fillingOpen ∧ ¬cancelled ∧ ¬resolved ∧ ¬f1Filled` / symmetric | set `f1Filled = TRUE` / `f2Filled = TRUE` |
| `CancelUnfilled` | `¬cancelled ∧ ¬resolved ∧ ¬f1Filled ∧ ¬f2Filled ∧ vaultOpen ∧ LIVE` | `fillingOpen = FALSE`, `cancelled = TRUE`, `makerClaimed = TRUE`, `unmatchedWithdrawn = TRUE`, `unmatchedPaid += TotalMakerStake` |
| `CloseFillingWindow` | `fillingOpen` | `fillingOpen = FALSE` |
| `WithdrawUnmatchedMaker` | `¬cancelled ∧ filledTakerStake > 0 ∧ (¬fillingOpen ∨ (f1Filled ∧ f2Filled)) ∧ unmatchedMakerStake > 0 ∧ ¬unmatchedWithdrawn ∧ vaultOpen ∧ LIVE` | `unmatchedPaid += unmatchedMakerStake`, `unmatchedWithdrawn = TRUE` |
| `OpenOptimisticProposal` | `¬fillingOpen ∧ ¬cancelled ∧ ¬resolved ∧ filledTakerStake > 0 ∧ optState = NONE ∧ LIVE ∧ vaultOpen` | `optState = PROPOSED` |
| `SettleOptimisticBonds` | `optState = PROPOSED ∧ resolved ∧ LIVE ∧ vaultOpen` | `optState = SETTLED_UNCLAIMED` |
| `CloseOptimisticStateAnyCaller` | `optState = SETTLED_UNCLAIMED ∧ LIVE` | `optState = CLOSED` |
| `ResolveOrder(o)` | `o ∈ Outcomes ∧ ¬fillingOpen ∧ ¬cancelled ∧ ¬resolved ∧ filledTakerStake > 0 ∧ LIVE ∧ vaultOpen` | `resolved = TRUE`, `resolvedOutcome = o` |
| `TriggerTimeoutVoid` | `¬fillingOpen ∧ ¬cancelled ∧ ¬resolved ∧ LIVE ∧ vaultOpen` | `resolved = TRUE`, `resolvedOutcome = 0` |
| `ClaimMaker` | `resolved ∧ ¬cancelled ∧ ¬makerClaimed ∧ makerRemainingPayout > 0 ∧ vaultOpen ∧ LIVE` | pays unmatched component if not withdrawn (latching `unmatchedWithdrawn = TRUE`), adds `makerMatchedEntitlement` to `makerPaid`, sets `makerClaimed = TRUE` |
| `ClaimF1` / `ClaimF2` | `resolved ∧ ¬cancelled ∧ f1Filled ∧ ¬f1Claimed ∧ f1Entitlement > 0 ∧ vaultOpen ∧ LIVE` / symmetric | adds entitlement (`1` or `3`) to `f1Paid`/`f2Paid`, sets `f1Claimed`/`f2Claimed = TRUE` |
| `DonateVaultDust` | `vaultOpen ∧ vaultDust < MaxVaultDust` | `vaultDust += 1` |
| `CloseOrderToTombstone` | `LIVE ∧ vaultOpen ∧ (cancelled ∨ resolved) ∧ allOwedClaimsSettled ∧ optState ∈ {NONE, CLOSED}` | `marketAccountState = TOMBSTONED` (9-byte `OBCLOSED`), `vaultOpen = FALSE`, `vaultDust = 0` (atomic dust sweep) |
| `CloseF1Child` / `CloseF2Child` | filled ∧ child open ∧ (`f1Claimed ∨ (resolved ∧ resolvedOutcome = MAKER_WINS)`) / symmetric | `f1ChildClosed = TRUE` / `f2ChildClosed = TRUE`; enabled regardless of parent `marketAccountState` |
| `CloseVoteTally` | `¬tallyClosed ∧ (cancelled ∨ resolved ∨ optState = CLOSED ∨ marketAccountState = TOMBSTONED)` | `tallyClosed = TRUE`; enabled after tombstone |
| `AttemptReinitSameSeed` | `marketAccountState = EMPTY ∧ ¬reinitSucceeded` (normal model never reaches `EMPTY`; only Mutation G) | would set `marketAccountState = LIVE`, `reinitSucceeded = TRUE` |
| `TerminalStutter` | `AllAccountsReclaimed` | state unchanged (self-loop only on valid quiescent states) |

**Safety and liveness properties (proven on every reachable state):**

1. `OrderVaultSolvency`: `totalWithdrawn <= TotalMakerStake + filledTakerStake`, and `¬vaultOpen ⇒ totalWithdrawn = TotalMakerStake + filledTakerStake` (exact zero-dust conservation at terminal vault closure).
2. `NoDoubleUnmatchedPayout`: `unmatchedPaid <= unmatchedMakerStake` and `unmatchedWithdrawn ⇒ unmatchedPaid = unmatchedMakerStake`.
3. `TombstoneAntiResurrection`: `reinitSucceeded = FALSE` in every reachable state, and `marketAccountState = TOMBSTONED ⇒ reinitSucceeded = FALSE`.
4. `NoPrematureTombstone`: `marketAccountState = TOMBSTONED ⇒ (cancelled ∨ resolved) ∧ allOwedClaimsSettled ∧ optState ∈ {NONE, CLOSED} ∧ ¬vaultOpen`.
5. `OrderIndependentChildClosure`: after `TOMBSTONED`, filled child accounts are either closed or closable (`f1ChildClosable`/`f2ChildClosable`) and the vote tally is closed or closable (`tallyClosable`).
6. `UniversalRentRecovery` (`CTL: AG EF AllAccountsReclaimed`): reverse BFS over the complete 1,486-state graph reaches 100% of states from 24 quiescent `AllAccountsReclaimed` states (`deadlockedStates = 0`, `unrecoverableStates = 0`).

**Negative mutation self-tests (F–H), all caught:**

| ID | Injected bug | Caught by | Shortest counterexample trace | Violating state evidence |
| --- | --- | --- | --- | --- |
| F | Omit setting `unmatchedWithdrawn' = TRUE` inside `ClaimMaker` | `NoDoubleUnmatchedPayout` + `OrderVaultSolvency` | `[FillF1 -> CloseFillingWindow -> ResolveOrder(1) -> ClaimMaker -> WithdrawUnmatchedMaker]` | `ClaimMaker(MAKER_WINS)` pays matched `3` + unmatched `2`; `WithdrawUnmatchedMaker` pays unmatched `2` again: `unmatchedPaid=4 > 2`, `totalWithdrawn=7 > 5` |
| G | Close `OrderAccount` to 0-byte `EMPTY` (`system_program`) instead of 9-byte `TOMBSTONED` (`OBCLOSED`) while `VoteTally` remains open | `TombstoneAntiResurrection` | `[CancelUnfilled -> CloseOrderToTombstone -> AttemptReinitSameSeed]` | `marketAccountState=LIVE`, `reinitSucceeded=true`, `vaultOpen=false` |
| H | Allow `CloseOrderToTombstone` while `optState = SETTLED_UNCLAIMED` | `NoPrematureTombstone` + `UniversalRentRecovery` | `[FillF1 -> CloseFillingWindow -> OpenOptimisticProposal -> ResolveOrder(1) -> SettleOptimisticBonds -> ClaimMaker -> CloseOrderToTombstone]` | `marketAccountState=TOMBSTONED`, `optState=SETTLED_UNCLAIMED`, `vaultOpen=false`; optimistic state cannot be closed because parent is no longer `LIVE` |

---

## 5. Cross-Layer Threat Model and Mitigation Matrix

| # | Threat / attack class | Attack scenario | Mitigation (EVM / Solana / off-chain) | Evidence / verification |
| --- | --- | --- | --- | --- |
| 1 | **ERC-20 transfer hooks, fee-on-transfer, rebasing, reentrancy** | Malicious or non-standard token skims value on `transferFrom`, returns fewer tokens, or invokes callbacks during transfer to re-enter claims | `SafeERC20` for all transfers; `_pullExactTokens` measures `balanceBefore`/`balanceAfter` and reverts `UnsupportedTokenTransfer` unless the delta equals `amount`; all state-changing token paths use `nonReentrant`; claims set `claimed[...] = true` before transfer; pull-payment model (`claim`) rather than push payouts on resolve/void | `src/OpenBetCore.sol`, `src/OpenBetPool.sol`, `test/mocks/MockFeeOnTransferERC20.sol`, Foundry unit/fuzz/invariant tests; formal market solvency |
| 2 | **Solana Token-2022 hooks / transfer fees / permanent delegate / pause / confidential transfer** | Malicious mint uses Token-2022 extensions to freeze, confiscate, tax transfers, or re-enter via transfer hooks | Classic SPL Token program ID enforced on every mint, vault, source, and recipient account; `TransferChecked` verifies mint/decimals; exact vault delta `vault_after - vault_before == amount`; vault checks owner == vault-authority PDA, delegate == None, close_authority == None; state updates precede CPI | `solana/programs/openbet-solana/src/token_utils.rs`, `processor.rs`, `tests/core_and_pool.rs`, `tests/replay_and_invariants.rs` |
| 3 | **Cross-contract signature replay** | Witness signatures valid for `OpenBetCore #1` are replayed to `OpenBetPool #1` (or another core) | `WitnessVote(address core,uint256 marketId,uint8 outcome)` includes `ctx.core` supplied by the calling core; EIP-712 domain binds `verifyingContract` and `chainId`; resolver verifies each signer against configured witnesses and duplicate bitmap; `CrossContractReplay.t.sol` asserts both directions revert | `src/resolvers/SocialMultisigResolver.sol`, `test/CrossContractReplay.t.sol` |
| 4 | **Cross-chain / cross-cluster replay** | Signature/transaction from one EVM chain or Solana cluster replayed on another chain/cluster, or across same-address deployments | EVM: EIP-712 `chainId` + `verifyingContract`; frontend/SDK `assertChainId`, domain helpers; Solana: canonical UTF-8 messages bind `program`, market PDA (`bet`/`pool`), `slot` (created_slot), market kind, outcome, deadline; deployment manifests bind genesis hash and cluster; `PlaceBet` CAS guard (`expected_user_total_before`) prevents blockhash-retry double-bet | `web/src/lib/eip712.ts`, `solana/SPEC.md` §3, `solana/programs/openbet-solana/src/ed25519.rs`, `pda.rs`, `web/scripts/sync-solana-deployment.mjs` |
| 5 | **ERC-1271 smart-wallet / ERC-6492 validation and witness DoS** | Forged ERC-1271 return data, duplicate witnesses, staked witness blocking threshold, or misleading signature validation | OpenZeppelin `SignatureChecker.isValidSignatureNow` validates EOA and ERC-1271 wallets; mutual resolve checks both maker and taker signatures; witness list rejects zero/duplicate addresses and validates threshold bounds; `seenMask` bitmap rejects duplicate signers; `forbidStakedWitness` checks only actual signers so a minority staked witness cannot DoS honest threshold; web helper supports ERC-1271/ERC-6492 digest verification | `src/OpenBetCore.sol`, `src/resolvers/SocialMultisigResolver.sol`, `test/SocialMultisigResolver.t.sol`, `test/mocks/MockERC1271Wallet.sol`, `web/src/lib/eip712.ts` |
| 6 | **Solana Ed25519 sysvar offset / instruction confusion attacks** | Crafted `Ed25519SigVerify` instruction with offsets pointing to another instruction, out-of-bounds slices, overlapping signature header, wrong signer, or message prefix/suffix ambiguity | Verify `instructions_sysvar` key and instruction program ID; parse `num_signatures >= 1`, `data[1] == 0`, minimum header length; for every entry assert all three instruction indices are `u16::MAX` (`0xFFFF`) (`signature_instruction_index`, `public_key_instruction_index`, `message_instruction_index`); bounds-check signature/public-key/message ranges; reject signature overlap with header bytes; require exact equality with canonical printable-ASCII UTF-8 message; direct on-chain signer path also supported for Squads/hardware wallets | `solana/programs/openbet-solana/src/ed25519.rs`, `solana/SPEC.md` §3, `web/src/solana/tx.ts`, `tests/ed25519_and_multisig.rs`, `tests/golden_vectors.rs` |
| 7 | **Chainlink cross-phase, successor-round, staleness, and L2 sequencer attacks** | Manipulating resolution at expiry with same-block round ambiguity, phase migration round IDs, stale pre-expiry prints, touch prints before `observationStart`, no-touch front-running, or resolving while L2 sequencer is down/in grace period | L2 sequencer uptime feed checked on every resolution: `answer == 0` and `block.timestamp - startedAt > 3600s` (or feed address zero on non-L2s); `EXPIRY_*`: `block.timestamp >= expiry`, positive answer, `updatedAt <= expiry`, `expiry - updatedAt <= maxStaleness`, successor anchor either `nextRoundId == 0` with `block.timestamp > expiry` and `latestRoundId == roundId`, or `nextRoundId != 0` with `nextUpdatedAt > expiry` and adjacency (`roundId + 1`, or cross-phase `(nextRoundId >> 64) == (roundId >> 64) + 1 && uint64(nextRoundId) == 1` while same-phase `roundId + 1` is missing/reverts or has `updatedAt == 0`); `TOUCH_*`: touch round `updatedAt ∈ [observationStart, expiry]` and condition met; no-touch requires `block.timestamp >= expiry + touchChallengeWindow`; config enforces `expiry + touchChallengeWindow <= resolveDeadline` and `touchChallengeWindow >= 1 hour` for touch modes | `src/resolvers/ChainlinkPriceResolver.sol`, `test/ChainlinkPriceResolver.t.sol`, `test/mocks/MockAggregatorV3.sol`, `test/mocks/MockSequencerUptimeFeed.sol` |
| 8 | **Pyth `PriceUpdateV2` verification-level, feed spoofing, and unique crossing-anchor attacks** | Forged/Partial-verification Pyth account, wrong owner/discriminator/feed/exponent, zero/negative price, excessive confidence, ambiguous expiry print across two updates, timestamp overflow, touch/no-touch front-running | Trusted Pyth Receiver owner check; `PriceUpdateV2` minimum length 133; discriminator `sha256("account:PriceUpdateV2")[..8]`; `data[40] == 1` (`VerificationLevel::Full`) rejects `Partial`; exact `feed_id`, `expected_expo`, `price > 0`, `conf <= max_conf`, `prev_publish_time > 0`; creation preflight against live Full oracle; `Expiry*` requires unique crossing anchor `prev_publish_time < expiry <= publish_time <= expiry + max_staleness`; creation checks `expiry + max_staleness` overflow at creation; `touch_challenge_window` and `max_staleness` converted via checked `i64::try_from`; all timestamp arithmetic uses `checked_add`/`checked_sub`; `Touch*` window `[observation_start, expiry]`; no-touch requires `expiry + touch_challenge_window`; Pool empty-winner auto-downgrades to `VOID` | `solana/programs/openbet-solana/src/pyth.rs`, `processor.rs`, `solana/SPEC.md` §4, `tests/pyth_resolver.rs`, `tests/golden_vectors.rs` |
| 9 | **1-lamport PDA pre-funding DoS / initialization griefing / account tombstone replay** | Attacker pre-funds a deterministic PDA with 1 lamport or 0-byte system-owned data so `create_account` fails, blocking market creation or claims; attacker revives a closed market at the same seed | `create_pda_account_safe` tolerates pre-funded 0-byte system-owned accounts (`lamports > 0 && data_is_empty && owner == system_program::ID`), tops up only `rent_minimum.saturating_sub(current_lamports)`, then `invoke_signed` `allocate` + `assign`; `BetAccount` and `PoolAccount` are never closed (permanent tombstones prevent seed reuse); position close requires resolved + claimed/zero payout; tally close requires resolved/cancelled; witness sets never close once frozen; market creation uses validated PDA bumps/seeds | `solana/programs/openbet-solana/src/pda.rs`, `processor.rs`, `tests/replay_and_invariants.rs`, `tests/core_and_pool.rs` |
| 10 | **Companion / Relay untrusted-server hash and signature attacks** | Malicious or compromised coordinator/companion/relay server returns a tampered EIP-712 digest, forged witness signature, wrong outcome, wrong market/deadline, or altered Solana UTF-8 message for a user to sign or submit | Treat Coordinator/Companion/Relay as untrusted transport: clients rebuild typed data (domain name/version/chainId/verifyingContract, `WitnessVote(core,marketId,outcome)`, `MutualResolve`, `PoolInvite`) or Solana canonical UTF-8 message locally from verified on-chain/market parameters; re-verify every signature and threshold, reject duplicate/invalid signers, check deadline/outcome/market/PDA/slot bindings against on-chain state before signing/submitting; never accept server-computed hashes/proofs without local reconstruction; show full human-readable payload (printable ASCII on Solana) in wallet; server custody/secrets prohibited; relay can censor/delay but cannot forge | `web/src/lib/eip712.ts`, `web/src/solana/tx.ts`, `web/src/solana/codecs.ts`, `web/src/components/*`, `solana/SPEC.md` §3, threat rows 3–6 |
| 11 | **EIP-5792 / wSOL atomic transaction safety** | Wallet batch execution (`wallet_sendCalls`) partially executes or reorders approve/deposit calls; wrapped SOL (`wSOL`) is left in a temporary account, deposited with wrong amount, or submitted through an insecure multi-transaction flow; retry double-bet | Do not assume hidden cross-call atomicity beyond what the wallet/EIP-5792 provider guarantees; each protocol call independently validates state and exact balance delta; use exact allowance approvals (avoid unbounded approvals), simulate/verify every call and receipt, and reconcile all batch call IDs; Solana transactions are atomic per transaction, but multi-transaction flows must use CAS (`expected_user_total_before`) and confirm receipts; for wSOL use the Classic SPL Token native mint (`So111...1112`), wrap via system transfer + `syncNative`, then `TransferChecked` deposit in the same atomic transaction (or verified sequential flow), verify vault delta, explicitly close/unwrap temporary wSOL token accounts (`closeAccount`) to recover SOL/rent, and never trust a Relay/Companion to assert wrap/deposit state; same-chain EVM batch flows must bind chainId/contract and verify final on-chain balances | `web/src/solana/tx.ts`, `web/src/components/solana/*`, `solana/SPEC.md` §1–2, `src/OpenBetCore.sol` / `src/OpenBetPool.sol` exact deltas, CAS guard in `processor.rs` |
| 12 | **Optimistic resolver: premature proposal / settlement-buffer starvation** | Proposer locks an outcome while market is still `OPEN_PARTICIPATION`, or proposes too late so `challengeDeadline == ResolveDeadlineEpoch`, leaving no unchallenged settlement window and bricking resolution | `Propose` requires `LOCKED_ACTIVE`, `(allowEarlyPropose \/ clock >= ExpiryEpoch)`, and `clock + ChallengeDuration + SettlementBuffer <= ResolveDeadlineEpoch`; `observationStart` set only by `AcceptOrCloseBetting`; invariants `NoPrematureProposal` and `UnchallengedProposalResolvability` checked on every state; Mutation A and Mutation B self-tests prove detection | `formal/OptimisticEscrow.tla`, `formal/verify-statechart.mjs`, §4.4–§4.5 |
| 13 | **Optimistic resolver: challenge/arbitration race, resolution without finality, or timeout deadlock** | Challenger submits after deadline; resolver resolves a challenged proposal before arbitration; disputed proposal is neither arbitrated nor voided by `ResolveDeadlineEpoch`; mutual resolution bypass leaves funds locked | `Challenge` only in `PROPOSED` with `clock <= challengeDeadline`; `ArbitrateWinner`/`ArbitrateSplit` only in `CHALLENGED` with `clock <= ResolveDeadlineEpoch`; `ResolveViaOptimistic` requires `(PROPOSED /\ clock > challengeDeadline)` or `ARBITRATED`, and sets `resolvedAt = clock`; `MutualResolve` allowed at any clock while `LOCKED_ACTIVE` and dual-signed; `TriggerTimeoutVoid` allowed for `clock > ResolveDeadlineEpoch`; `ChallengeWindowIntegrity` + `UniversalFundRecovery` proven; Mutation C and timeout deadlock refunds proven | `formal/OptimisticEscrow.tla`, `formal/verify-statechart.mjs`, §4.4–§4.5 |
| 14 | **Optimistic resolver: bond double-claim / non-monotonic `FakeCore` status flip / shared-pool confusion** | Reentrancy, missing claimed flag, or a malicious custom `core` contract flipping `LOCKED -> RESOLVED -> LOCKED` after an early `1x` refund attempts to trigger `challengeOutcome` or `arbitrateDispute` (`2x` winner payout) and drain `1x` from other markets' shared ERC-20 bonds | Explicit `proposerClaimed`/`challengerClaimed` flags, irreversible `refundBothBonds` latch on `CHALLENGED` refund, permanent `MarketAlreadySettled` guard in `challengeOutcome`/`arbitrateDispute` whenever `proposerClaimed || challengerClaimed`, and per-proposal `maxRemaining` conservation guard in `claimBond`; `BondVaultSolvency` proven; Mutations C and E + Foundry unit & invariant tests with `AdversarialFlippableCore` prove detection | `src/resolvers/OptimisticBondResolver.sol`, `test/OptimisticBondResolver.t.sol`, `test/invariants/OptimisticBondInvariant.t.sol`, `formal/OptimisticEscrow.tla`, `formal/verify-statechart.mjs` |
| 15 | **Solana optimistic vault dust / rent-close DoS** | Adversary sends 1 unit of unsolicited SPL token dust to the optimistic vault, making `vaultBalance != 0`; a naive close path gated on zero balance can never close or reclaim rent; owed bonds become inaccessible | `CloseOptimisticState` / `SweepDustAndCloseOptimisticVault` requires terminal market + all bonds settled, then atomically sweeps entire vault token balance to destination and closes the token account, reclaiming rent; dust donation is modelled adversarially and `UniversalFundRecovery` (AG EF TerminalQuiescent) proven; Mutation D self-test proves detection; Solana PDA init handles 1-lamport pre-funding via `create_pda_account_safe` | `formal/OptimisticEscrow.tla`, `formal/verify-statechart.mjs`, §3.4, §4.5, `solana/programs/openbet-solana/src/pda.rs` |
| 16 | **Pull-payment blacklist, double-claim, zero-recipient, reentrancy** | Token blacklists a claimant; reentrancy during claim; double claim; zero recipient burns funds; zero payout claim drains gas or leaves state inconsistent | Pull-payment `claim(marketId, recipient)` allows arbitrary non-zero `recipient` (claimant remains the rightful beneficiary); `claimed` flag set before transfer; `nonReentrant`; `NothingToClaim` and `AlreadyClaimed` checks; `resolve`/`voidUnmatchedPool`/`triggerTimeoutVoid` never push tokens; Solana claims require beneficiary signer and destination != vault | `src/OpenBetCore.sol`, `src/OpenBetPool.sol`, `solana/programs/openbet-solana/src/processor.rs`, `solana/SPEC.md` §1–2, tests |
| 17 | **Admin / upgrade / pause backdoor** | Operator pauses markets, upgrades code to drain funds, adds fee, or rescues user funds | No admin roles, proxy, pause, fee, or emergency withdrawal in EVM contracts; Solana mainnet program must be finalized (`upgrade_authority_address == None`) and sync script refuses upgradeable mainnet receipts; live UI inspects `ProgramData` and flags non-immutable programs; deterministic deploy scripts | `src/`, `solana/`, `DEPLOYMENT.md`, `web/scripts/sync-solana-deployment.mjs`, `web/src/solana/rpc.ts` |
| 18 | **Frontend / RPC / deployment confusion** | Wrong chain/cluster, spoofed deployment manifest, stale Pyth exponent formatting, truncated ProgramData authority, misleading UI state | Chain/cluster-bound RPC and deployment manifests; genesis hash check; confirmed RPC reads; ProgramData immutability inspection; Pyth inspect guard and exponent bounds; UI state reset guards; no secrets in client; receipt-verified deployment sync | `web/src/config/*`, `web/scripts/sync-*.mjs`, `web/src/solana/*`, web Vitest suites |
| 19 | **v1.2 partial-fill order double unmatched payout / zero-dust drift** | Maker calls `ClaimMaker` in `TAKERS_WIN` (or any outcome) and then `WithdrawUnmatchedMaker` (or reverse), receiving `TotalMakerStake - matchedMakerStake` twice; rounding or per-fill payout drift strands dust or over-withdraws | `WithdrawUnmatchedMaker` and `ClaimMaker` share the `unmatchedWithdrawn` latch; `ClaimMaker` sets `unmatchedWithdrawn = TRUE` even when paying the unmatched component; `OrderVaultSolvency` and `NoDoubleUnmatchedPayout` proven across 1,486 states (4,601 transitions); Mutation F caught | `formal/OrderTombstone.tla`, `formal/verify-statechart.mjs` §4.8 |
| 20 | **v1.2 0-byte `EMPTY` OrderAccount reinit / seed resurrection** | Close path zeroes `OrderAccount` and assigns it to `system_program` (`EMPTY`) instead of writing the 9-byte `OBCLOSED` tombstone, allowing a later same-seed create/reinit to resurrect the order | `CloseOrderToTombstone` writes 9-byte `OBCLOSED` tombstone (program-owned); `AttemptReinitSameSeed` is only reachable from mutation-only `EMPTY`; `TombstoneAntiResurrection` proves `reinitSucceeded = FALSE` across all states; Mutation G caught | `formal/OrderTombstone.tla`, `formal/verify-statechart.mjs` §4.8 |
| 21 | **v1.2 premature tombstone / optimistic-state and child rent stranding** | Parent `OrderAccount` is tombstoned while an owed payout or `SETTLED_UNCLAIMED` optimistic state or open vault remains, preventing optimistic-state closure or child `OrderFill`/`VoteTally` rent recovery | `CloseOrderToTombstone` requires resolved + all owed claims settled + `optState ∈ {NONE,CLOSED}` + vault sweep; `NoPrematureTombstone` proven; child closures remain enabled after tombstone (`OrderIndependentChildClosure`); `AG EF AllAccountsReclaimed` proven; Mutation H caught by both invariants | `formal/OrderTombstone.tla`, `formal/verify-statechart.mjs` §4.8 |
| 22 | **v1.2 `OpenBetNativeRouter` spoofing / one-sided binding** | A forged or mismatched router/order pair forwards native value to the wrong order or bypasses order authorization, or a one-sided binding leaves one side mutable | `OpenBetNativeRouter` ↔ `OpenBetOrder` binding is immutable and bidirectional (each side commits the other's address and validates it on every path); zero-address/unbound/mismatched counterparty reverts; router holds no user funds between calls; creator/order address check precedes forwarding | SPEC.md §10, `OpenBetNativeRouter`, `OpenBetOrder` deployment/interface checks |

---

## 6. Formal Verification Coverage Mapping

| Protocol requirement | Formal element | Verification result |
| --- | --- | --- |
| Market escrow solvency including pari-mutuel rounding dust | `MarketSolvency` + `ClaimMarketEscrow` + `RoundingDust` accounting | PASS on 78,578 states |
| Bond vault solvency, non-monotonic `FakeCore` latch, and per-party bounds | `BondVaultSolvency` + `ClaimProposerBond`/`ClaimChallengerBond` + claimed-flag latch | PASS; Mutations C and E caught |
| No optimistic proposal before lock/observation | `NoPrematureProposal` + `AcceptOrCloseBetting` setting `observationStart` | PASS; Mutation A caught |
| Challenge window and resolution path integrity | `ChallengeWindowIntegrity` + `ResolveViaOptimistic` guards | PASS |
| Non-empty settlement window for unchallenged proposals | `UnchallengedProposalResolvability` + `Propose` buffer guard | PASS; Mutation B caught |
| Full fund recovery from every reachable state | Reverse BFS `AG EF TerminalQuiescent` | PASS: `unrecoverableStates = 0` |
| No unexpected deadlocks | Non-stutter progress check + `TerminalStutter` only at `TerminalQuiescent` | PASS: `deadlockedStates = 0` |
| Solana vault dust sweep/close | `DonateUnsolicitedVaultDust` + `SweepDustAndCloseOptimisticVault` | PASS; Mutation D caught |
| Mutual resolve bypass at any clock while locked | `MutualResolve(o)` any clock in `LOCKED_ACTIVE` + dual-signature off-chain binding | Verified in model and EVM/Solana tests |
| Timeout void and bond refunds after deadline | `TriggerTimeoutVoid` (`clock > ResolveDeadlineEpoch`) + bond entitlement refund paths | PASS and exercised by Mutation C trace |
| v1.2 per-fill zero-dust fixed-odds conservation | `OrderVaultSolvency` + `matchedMakerStake = 2F` + exact outcome payout equations | PASS on 1,486 states; exact equality when `vaultOpen = FALSE` |
| v1.2 unmatched maker double-payout prevention | `NoDoubleUnmatchedPayout` + shared `unmatchedWithdrawn` latch | PASS; Mutation F caught with `unmatchedPaid = 4 > 2` |
| v1.2 9-byte `OBCLOSED` anti-resurrection | `TombstoneAntiResurrection` + `CloseOrderToTombstone` writes `TOMBSTONED`, not `EMPTY` | PASS; Mutation G caught by `AttemptReinitSameSeed` |
| v1.2 no premature tombstone / optimistic-state ordering | `NoPrematureTombstone` + `optState ∈ {NONE,CLOSED}` + vault sweep guard | PASS; Mutation H caught by `NoPrematureTombstone` and `UniversalRentRecovery` |
| v1.2 order-independent child/tally rent recovery | `OrderIndependentChildClosure` + post-tombstone `CloseF1Child`/`CloseF2Child`/`CloseVoteTally` | PASS; `AG EF AllAccountsReclaimed`, `unrecoverableStates = 0`, `deadlockedStates = 0` |

---

## 7. Off-Chain Web, Companion / Relay, and Transaction Submission Security

1. **Untrusted Relay model.** Companion/Relay services may propose calldata, gather witness signatures, construct proofs, or sponsor transactions, but must be treated as untrusted infrastructure:
   * Clients recompute EIP-712 typed data and Solana canonical UTF-8 messages from chain/contract parameters and on-chain state before signing.
   * Every returned signature is verified locally against the expected signer set (including ERC-1271/ERC-6492 and Ed25519), and threshold/duplicate/stake rules are rechecked.
   * Proofs are validated against the referenced market (`core`/`pool` address, `marketId`, PDA, `created_slot`, outcome, deadlines) before submission.
   * A malicious relay cannot forge signatures or change outcomes; it can only censor or delay, which is recoverable because all settlement and timeout-void paths are permissionless, stakes and bonds are independently pull-claimable by each beneficiary, and rent accounts are closeable by their original rent payers (`payer` / `proposer`).
2. **EIP-5792 wallet batching.** Wallet batch calls must not be treated as a substitute for protocol atomicity guarantees. Approvals should be exact and bounded; clients should verify all returned call IDs/receipts and the resulting on-chain state; batch ordering must not assume one call's effect before another unless the wallet guarantees atomic execution. EVM contracts independently enforce exact balance deltas, `nonReentrant`, state checks, and deadlines on each call.
3. **Solana wSOL and transaction lifecycle.**
   * wSOL uses the Classic SPL Token native mint (`So11111111111111111111111111111111111111112`); Token-2022 accounts are rejected by the program.
   * Wrap flow: system transfer lamports to the wSOL ATA + `syncNative`, then `TransferChecked` into the market vault; preferably in one atomic Solana transaction, or a confirmed sequential flow with idempotency/CAS checks.
   * Unwrap/close flow: after settlement, `closeAccount` on temporary wSOL accounts to recover SOL and rent; never leave wrapped SOL stranded in ephemeral accounts.
   * Multi-transaction flows must re-read state and use the CAS guard (`expected_user_total_before` / confirmed receipts) to prevent double-bet on blockhash retries.
4. **Frontend safety checks.** Chain/cluster mismatch gates, live `ProgramData` upgrade-authority inspection, deployment receipt/genesis validation, Pyth exponent/timestamp rendering guards, and strict account-owner/PDA validation keep UI actions bound to verified on-chain state.

---

## 8. v1.2 Component Audit: `OpenBetNativeRouter` and `OpenBetOrder`

### 8.1 `OpenBetNativeRouter` immutable bidirectional binding

`OpenBetNativeRouter` is an adminless, non-upgradeable periphery for single-transaction native ETH and EIP-2612 permit entry/exit across `OpenBetCore`, `OpenBetPool`, `OpenBetOrder`, and `OptimisticBondResolver`. Its security boundary is its immutable bidirectional binding:

* **Router → Escrow/Resolver binding:** the router stores `WETH`, `CORE`, `POOL`, `ORDER`, and `OPTIMISTIC_RESOLVER` as immutable deployment values (`WETH()`, `CORE()`, `POOL()`, `ORDER()`, `OPTIMISTIC_RESOLVER()`), and every state-changing route targets those exact addresses without ever accepting caller-supplied approval target contracts.
* **Escrow/Resolver → Router binding:** `OpenBetCore`, `OpenBetPool`, `OpenBetOrder`, and `OptimisticBondResolver` store the bound router address as an immutable value (`TRUSTED_ROUTER()`) and recognize `*FromRouter` calls only when `msg.sender == TRUSTED_ROUTER`; direct unauthorized calls revert `UnauthorizedCaller()`. The two bindings are deployed atomically via deterministic `CREATE` address prediction in `DeployOpenBet.s.sol`, so neither side can be replaced independently and no upgrade/admin path can re-point either side.
* **Exact value forwarding:** the router accepts native ETH only on `*WithEth` deposits or from `WETH` during atomic unwrap claims (`receive()` reverts `DirectEthTransferForbidden()` on unsolicited direct ETH transfers), wraps/unwraps strictly through `WETH`, enforces exact balance deltas (`permit.value == exactStake` with front-run-resilient `try/catch`), and retains zero residual user funds between calls.
* **Replay isolation:** bindings include the deployment's router and escrow addresses (and the wrapped-native token), so a calldata flow for one router/escrow set cannot be replayed against another deployment.

### 8.2 `OpenBetOrder` / Solana `OrderAccount` invariants

* **Escrow isolation:** order vault liabilities are tracked by explicit accounting (`unmatchedPaid + makerPaid + f1Paid + f2Paid`) and never by raw token balance, so unsolicited dust cannot be mistaken for claimable stake. `OrderVaultSolvency` proves total withdrawals never exceed `TotalMakerStake + filledTakerStake` and equal it exactly when the vault closes.
* **Shared unmatched latch:** `WithdrawUnmatchedMaker` and `ClaimMaker` both read and write the single `unmatchedWithdrawn` latch; `CLAIM`-first and `WITHDRAW`-first orderings both conserve funds and can never pay `TotalMakerStake - matchedMakerStake` twice (`NoDoubleUnmatchedPayout`).
* **Per-fill additive accounting:** two independent fillers each add `1` taker unit and `MatchedSlice = 2` maker matched stake; per-fill slices accumulate without rounding or overwrite, and claims are independently pull-based (`ClaimMaker`, `ClaimF1`, `ClaimF2`).
* **Tombstone ordering:** `CloseOrderToTombstone` is gated on terminal market (`cancelled \/ resolved`), all owed claims settled, `optState ∈ {NONE, CLOSED}`, and open-vault sweep; it writes the 9-byte `OBCLOSED` tombstone and sets `vaultOpen = FALSE`, `vaultDust = 0`. `AttemptReinitSameSeed` cannot succeed on a `TOMBSTONED` account.
* **Rent recovery independence:** `CloseF1Child`/`CloseF2Child` and `CloseVoteTally` do not depend on `marketAccountState = LIVE`, so every reachable state converges to `AllAccountsReclaimed` (24 quiescent states; 0 deadlocks; 0 unrecoverable states).

---

## 9. Residual Risks, Limitations, and Out-of-Scope

1. **Finite abstraction bounds.** The OptimisticEscrow model checks `Outcomes = {0,1,2}`, epochs `0..6`, one aggregated market, one optimistic proposal lifecycle, fixed bond/deposit amounts, and `MaxVaultDust = 1`. The OrderTombstone model checks fixed `TotalMakerStake = 4`, `TotalTakerStake = 2`, `MatchedSlice = 2`, two independent 1-unit fillers, outcomes `{0,1,2}`, optional optimistic state, one order vault, two `OrderFill` children, one `VoteTally`, and `MaxVaultDust = 1`. Real deployments may have larger uint256/u64 amounts, up to 32 pool outcomes, many concurrent markets, multiple dust transfers (dust is unbounded in reality, but the monotonic dust argument "sweep entire balance before close" covers any value), and long timestamp horizons. The invariants are parametric/structural, but the state-count proofs are exact only for the documented finite bounds.
2. **Economic security.** Bond sizing, arbitrator incentives, and cost-of-attack are deployment/parameter choices, not formally proven here. Operators must choose `ProposerBond`/`ChallengerBond` and arbitration response times appropriate to the chain and market values.
3. **Oracle and witness trust.** Chainlink/Pyth feed correctness, sequencer uptime feed behavior, and witness/arbitrator threshold honesty are trusted assumptions. Oracle outages are handled by deadlines and `triggerTimeoutVoid` refunds, but prolonged outage cannot be disproven by the protocol.
4. **Token behavior.** EVM exact-deposit checks reject fee-on-transfer/rebasing tokens, and Solana rejects Token-2022. Tokens with external transfer restrictions or blacklists can still prevent a specific user from transferring to a recipient; pull-payment supports arbitrary non-zero recipients to mitigate recipient-side blacklists, but cannot override issuer-level freeze of the user's own accounts.
5. **TLA+ tooling.** `formal/OptimisticEscrow.tla` and `formal/OrderTombstone.tla` (with matching `.cfg` files) are standard TLA+ specifications matching the executable JS models. Because Java/TLC (`tla2tools.jar`) is not preinstalled in the default developer/CI runtime, the CI gate executes `node formal/verify-statechart.mjs --check`, which parses both `.tla`/`.cfg` pairs into full ASTs, checks lexical scope on every operator (including `Spec`), directly evaluates the parsed TLA+ `Init`, `Next`, and `INVARIANT` formulas 1-for-1 across 100% of reachable states (`78,578` states / `186,680` transitions for OptimisticEscrow; `1,486` states / `4,601` transitions for OrderTombstone), and proves `AG EF TerminalQuiescent` and `AG EF AllAccountsReclaimed` via reverse BFS (`8/8` negative mutations caught).
6. **v1.1/v1.2 implementation parity.** The formal models reflect the shipped coupled semantics of `OpenBetCore`/`OpenBetPool`, `OptimisticBondResolver` (EVM), and `openbet-solana` (`Tags 20..=26`) plus v1.2 `OpenBetOrder`/`OrderAccount`, `OpenBetNativeRouter` bidirectional binding, zero-dust per-fill fixed-odds accounting, and 9-byte `OBCLOSED` tombstone rent reclamation. Exact ABI/instruction layouts are documented in `SPEC.md` §10 and deployment verification.
7. **Unmodeled liveness under adversarial scheduling.** The models prove every reachable state has a finite path to `TerminalQuiescent`/`AllAccountsReclaimed` and no deadlocks; they do not prove that an adversary cannot delay termination indefinitely (standard fairness is not assumed). Users can always permissionlessly advance time, resolve/void, pull-claim their own stakes/bonds/fills, and reclaim rent on accounts they funded.
8. **Deployment and operational security.** Contract/program immutability, RPC integrity, key management, and upgrade-authority finalization depend on operational discipline and deployment receipt checks documented in `DEPLOYMENT.md`. Native router binding immutability must be verified from deployment receipts and on-chain `CORE()`/`POOL()`/`ORDER()`/`OPTIMISTIC_RESOLVER()`/`TRUSTED_ROUTER()` reads.

---

## 10. Verification Checklist

- [x] `formal/OptimisticEscrow.tla` models Core/Pool escrow, `OptimisticBondResolver`, Solana vault dust/close, and terminal stutter with bounded constants.
- [x] `formal/OptimisticEscrow.cfg` matches the executable model bounds and lists all safety invariants.
- [x] Forward BFS and direct TLA+ AST evaluation check 5 safety invariants (+ `TypeOK`) on 100% of 78,578 reachable states (186,680 transitions including 5,192 terminal stutter self-loops, 181,488 non-stutter transitions).
- [x] Reverse BFS proves `AG EF TerminalQuiescent` over the complete reachable graph: 5,192 quiescent terminal states, 0 deadlocks, 0 unrecoverable states.
- [x] Five negative mutation self-tests (A premature proposal, B zero settlement buffer, C double-claim on timeout refund, D dust-stranding close, E non-monotonic `FakeCore` reopen after early refund) each fail with a shortest concrete counterexample trace.
- [x] `formal/statechart.mmd` is generated deterministically and matches the embedded Mermaid diagram in this document byte-for-byte.
- [x] `formal/OrderTombstone.tla` models the v1.2 fixed-odds partial-fill `OpenBetOrder` / `OrderAccount` (`TotalMakerStake = 4`, `TotalTakerStake = 2`, `MatchedSlice = 2`, two independent fillers, optional optimistic state, 9-byte `OBCLOSED` tombstone, child/tally recovery).
- [x] `formal/OrderTombstone.cfg` matches the executable v1.2 model bounds and lists `TypeOK` plus all five v1.2 safety invariants.
- [x] Forward BFS and direct TLA+ AST evaluation check 5 v1.2 safety invariants (+ `TypeOK`) on 100% of 1,486 reachable states (4,601 transitions including 24 terminal stutter self-loops, 4,577 non-stutter transitions).
- [x] Reverse BFS proves `AG EF AllAccountsReclaimed` over the complete v1.2 reachable graph: 24 quiescent terminal states, 0 deadlocks, 0 unrecoverable states.
- [x] Three v1.2 negative mutation self-tests (F omitted latch in `ClaimMaker`, G 0-byte `EMPTY` instead of 9-byte `OBCLOSED`, H premature tombstone while `SETTLED_UNCLAIMED`) are caught with shortest concrete counterexample traces; combined A-H mutation detection is 8/8.
- [x] `formal/statechart.mmd` is generated deterministically by `--write` and matches the embedded Mermaid diagram in this document byte-for-byte.
- [x] `SECURITY_AUDIT.md` records the exact verified counts (`states=78578 transitions=186680`, `states=1486 transitions=4601`, `optimistic=5/5 order=3/3 total=8/8`), `verify-statechart.mjs --check` parses and evaluates both `.tla`/`.cfg` AST pairs, and exits `0`.
- [x] Cross-layer threat matrix covers token hooks/fees, cross-contract/cross-cluster replay, ERC-1271/Ed25519 offset attacks, Chainlink cross-phase/sequencer checks, Pyth Full verification/crossing anchor, 1-lamport PDA pre-funding, Companion/Relay untrusted server re-verification, EIP-5792/wSOL atomic safety, optimistic resolver/vault risks, v1.2 order double-payout, 0-byte seed resurrection, premature tombstone/rent stranding, and `OpenBetNativeRouter` binding spoofing.
