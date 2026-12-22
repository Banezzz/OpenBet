# OpenBet v1.1 Security Specification & Formal Verification Report

**Repository:** `OpenBet` (Dual-Stack EVM + Solana)
**Baseline commit:** `ba53ae213c113ad2f9c15f6ee7b05498b58c711f`
**Document status:** Engineering audit specification and exhaustive formal verification report for Wave 1C (coupled Core/Pool escrow, `OptimisticBondResolver`, and Solana optimistic-vault dust/close semantics).
**Verification gate:** `node formal/verify-statechart.mjs --check` (zero npm dependencies, Node.js 22+).

<!-- formal-verify-counts: states=78578 transitions=186680 -->

---

## 1. Executive Summary

OpenBet is an adminless, non-upgradeable, zero-external-protocol-dependency prediction and peer-to-peer wagering protocol. It ships two execution stacks sharing one protocol model:

* **EVM (`src/`)**: `OpenBetCore` (1v1 fixed-odds escrow), `OpenBetPool` (2..32-outcome pari-mutuel pool), `SocialMultisigResolver` (M-of-N off-chain witnesses), `ChainlinkPriceResolver` (European expiry anchoring and American touch mode), and the v1.1 `OptimisticBondResolver` (bonded optimistic proposal, challenge, arbitration, unchallenged finality, and deadlock timeout).
* **Solana (`solana/programs/openbet-solana`)**: native Rust program mirroring the 1v1 Core and multi-outcome Pool on Classic SPL Token accounts, with Ed25519/M-of-N witnesses, Pyth `PriceUpdateV2` resolution, and v1.1 optimistic-vault dust sweep and close semantics.

There are no owner roles, no upgrade proxies, no pause switches, no protocol fees, no emergency withdrawal functions, and no privileged deployment scripts. All payouts are pull-based, and every deposit enforces exact token-account balance deltas.

### 1.1 Exhaustive Formal Verification Result

The coupled protocol lifecycle is specified in `formal/OptimisticEscrow.tla` (+ `formal/OptimisticEscrow.cfg`) and exhaustively checked by the zero-dependency executable model checker `formal/verify-statechart.mjs`. The checker parses `OptimisticEscrow.tla` and `OptimisticEscrow.cfg` into a full AST, validates lexical scope across all operators (including `Spec`), directly evaluates the parsed TLA+ `Init`/`Next`/invariant AST 1-for-1 against 100% of reachable states and transitions, runs five intentional negative bug mutations, and proves `AG EF TerminalQuiescent` by reverse reachability:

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

Machine-readable count marker (verified by `--check` against the generated model):

`states=78578 transitions=186680`

### 1.2 Key Conclusions

1. **Premature optimistic proposals are impossible.** A proposal cannot be created while the market is in `OPEN_PARTICIPATION`; `Propose` requires `LOCKED_ACTIVE` and `proposedAt >= observationStart` holds on every reachable state. Mutation A (allowing `Propose` in `OPEN_PARTICIPATION`) is caught immediately by `NoPrematureProposal` with trace `[Propose(0)]`.
2. **Every unchallenged proposal has a non-empty settlement window.** `Propose` requires `clock + ChallengeDuration + SettlementBuffer <= ResolveDeadlineEpoch`, so every reachable `PROPOSED` state in `LOCKED_ACTIVE` satisfies `challengeDeadline < ResolveDeadlineEpoch` and `ResolveDeadlineEpoch - challengeDeadline >= SettlementBuffer`. Mutation B (`SettlementBuffer = 0`) is caught by `UnchallengedProposalResolvability` at `clock = 4`, `challengeDeadline = ResolveDeadlineEpoch = 5`.
3. **Bond and market-locked funds are conserved and cannot be double-claimed.** `bondClaimed <= bondDeposited` and per-party payouts never exceed deposited bonds. Mutation C (omitting `proposerClaimed = true` on a `TIMEOUT_VOID` refund) is caught by `BondVaultSolvency` after a second `ClaimProposerBond` (`bondClaimed = 4 > bondDeposited = 2`).
4. **Adversarial Solana vault dust cannot strand funds or brick account closure.** `CloseOptimisticState` / `SweepDustAndCloseOptimisticVault` atomically sweeps all unsolicited SPL token dust and closes the vault after owed bonds are settled, rather than requiring the token balance to already be zero. Mutation D (gating close on `vaultDust == 0` without sweeping) is caught by `UniversalFundRecovery` (`AG EF TerminalQuiescent`) with shortest trace `[DonateUnsolicitedVaultDust]`.
5. **Every reachable state can eventually reach a fully settled quiescent state.** Reverse BFS over the complete 78,578-state graph reaches 100% of states from the 5,192 quiescent terminal states (`unrecoverableStates = 0`), and no state is deadlocked (`deadlockedStates = 0`).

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
6. **Finite formal model abstraction.** The TLA+ model and JS checker verify a complete abstract coupled state machine over discrete epochs `0..6`, outcomes `{0,1,2}`, one aggregated market escrow, one optimistic proposal lifecycle, and bounded unsolicited vault dust. See §8 for scope limits.

### 2.3 Adminless and Immutability Guarantees

#### EVM

* No `Ownable`, `AccessControl`, `Pausable`, upgradeability proxy, delegatecall surface, protocol fee, or emergency withdrawal path exists in `OpenBetCore`, `OpenBetPool`, `SocialMultisigResolver`, `ChainlinkPriceResolver`, or the v1.1 `OptimisticBondResolver`.
* Resolver parameters are committed per market at creation (`validateConfig` fails fast at creation; resolver contracts are stateless and immutable once deployed).
* The only state-changing entry points are user-driven market lifecycle actions (`create*`, `accept*`/`placeBet`, `cancel*`, `voidUnmatchedPool`, optimistic `Propose`/`Challenge`/`Arbitrate*`/`ResolveViaOptimistic`/`MutualResolve`/`TriggerTimeoutVoid`, and pull claims). Funds can leave only through explicitly authorized refund/claim paths.
* EIP-712 domains bind `chainId` and `verifyingContract`; resolver vote domains additionally bind the calling core contract (`ctx.core`) and `marketId`/outcome.
* Deployment scripts are deterministic broadcast scripts with no privileged writes; `DEPLOYMENT.md` and receipt verification tools bind addresses and code to the expected deployment.

#### Solana

* No admin, pause, fee, or emergency instruction exists in the `OpenBetInstruction` enum (tags `0..26`).
* Mainnet immutability is enforced operationally and programmatically: `solana program deploy --final` / `set-upgrade-authority --final` clears `ProgramData.upgrade_authority_address`; `web/scripts/sync-solana-deployment.mjs` refuses to publish a mainnet receipt with a non-null upgrade authority; the web app inspects live `BPFLoaderUpgradeable` `ProgramData` and flags any active upgrade authority.
* Deterministic PDA seeds, 8-byte ASCII account discriminators, permanent tombstones for `BetAccount`/`PoolAccount`, and frozen `WitnessSetAccount` prevent account substitution or seed replay.
* v1.1 optimistic bond recovery and vault closure have zero admin keys: `ClaimOptimisticBond` (`Tag 24`) is independently pull-claimable by proposer and challenger as soon as their entitlement becomes finalizable, and `CloseOptimisticState` (`Tag 25`) is signed by `state.proposer` (who originally funded the `OptimisticStateAccount` and `OptimisticVault` rent at proposal time) once the market is terminal and all owed bonds are settled, atomically sweeping any unsolicited SPL token dust and reclaiming the state and vault rent lamports.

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

---

## 4. Formal Specification: `OptimisticEscrow.tla` and `verify-statechart.mjs`

### 4.1 Artifacts and Executable Mirror

| File | Purpose |
| --- | --- |
| `formal/OptimisticEscrow.tla` | Standard TLA+ coupled state machine (`EXTENDS Naturals, FiniteSets`): market phases, optimistic resolver lifecycle, pull claims, bond entitlements, unsolicited vault dust donation, sweep-and-close, and terminal stutter |
| `formal/OptimisticEscrow.cfg` | TLC configuration matching all JS model bounds and safety invariants |
| `formal/verify-statechart.mjs` | Zero-dependency Node.js 22 ES module implementing full `.tla`/`.cfg` AST parsing, scope checking, direct 1-for-1 TLA+ transition & invariant evaluation against the JS transition relation, exhaustive forward BFS, all five safety invariants, five negative mutation self-tests, reverse BFS for `AG EF TerminalQuiescent`, and deterministic `formal/statechart.mmd` generation/checking |
| `formal/statechart.mmd` | Generated business-readable grouped Mermaid `stateDiagram-v2` with verified counts |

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
%% OpenBet v1.1 coupled optimistic escrow + optimistic bond resolver + Solana vault dust/close
%% Generated by formal/verify-statechart.mjs; edit the model or template, never this file.
%% Bounds: Outcomes={0,1,2}, ExpiryEpoch=2, ChallengeDuration=1, SettlementBuffer=1, ResolveDeadlineEpoch=5, clock=0..6
%% allowEarlyPropose={false,true}; MarketDeposited=10; WinnerCount=2; RoundingDust=1; MaxVaultDust=1
%% Reachable states: 78578
%% Reachable transitions (including terminal stutter): 186680
%% Terminal stutter self-loops: 5192
%% Deadlocked states: 0
%% Unrecoverable states (AG EF TerminalQuiescent): 0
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
        Verified reachable states: 78578
        Verified reachable transitions (incl. TerminalStutter): 186680
        Invariants: MarketSolvency, BondVaultSolvency, NoPrematureProposal,
        ChallengeWindowIntegrity, UnchallengedProposalResolvability.
        Graph: deadlockedStates=0, unrecoverableStates=0.
    end note
    note right of VAULT_CLOSED
        CloseOptimisticState sweeps all vaultDust before closing; gating on
        vaultDust == 0 without sweeping leaves adversarial dust unrecoverable.
    end note
```

### 4.7 One-Command Reproduction

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
node formal/verify-statechart.mjs --check
```

Expected exit code `0`, with `.tla`/`.cfg` syntax & parity validation, all 5 invariants, `NoDeadlock`, `UniversalFundRecovery`, all 5 negative mutations, and the statechart/audit drift checks passing. To regenerate `formal/statechart.mmd` after a model change, run:

```bash
node formal/verify-statechart.mjs
```

The script runs in well under 200 ms with zero npm dependencies. Optional independent TLA+ verification (requires a TLA+ Toolbox/TLC installation, not required by the CI gate):

```bash
tlc -config formal/OptimisticEscrow.cfg formal/OptimisticEscrow.tla
```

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

## 8. Residual Risks, Limitations, and Out-of-Scope

1. **Finite abstraction bounds.** The exhaustive model checks `Outcomes = {0,1,2}`, epochs `0..6`, one aggregated market, one optimistic proposal lifecycle, fixed bond/deposit amounts, and `MaxVaultDust = 1`. Real deployments may have larger uint256/u64 amounts, up to 32 pool outcomes, many concurrent markets, multiple dust transfers (dust is unbounded in reality, but the monotonic dust argument "sweep entire balance before close" covers any value), and long timestamp horizons. The invariants are parametric/structural, but the state-count proof is exact only for the documented finite bounds.
2. **Economic security.** Bond sizing, arbitrator incentives, and cost-of-attack are deployment/parameter choices, not formally proven here. Operators must choose `ProposerBond`/`ChallengerBond` and arbitration response times appropriate to the chain and market values.
3. **Oracle and witness trust.** Chainlink/Pyth feed correctness, sequencer uptime feed behavior, and witness/arbitrator threshold honesty are trusted assumptions. Oracle outages are handled by deadlines and `triggerTimeoutVoid` refunds, but prolonged outage cannot be disproven by the protocol.
4. **Token behavior.** EVM exact-deposit checks reject fee-on-transfer/rebasing tokens, and Solana rejects Token-2022. Tokens with external transfer restrictions or blacklists can still prevent a specific user from transferring to a recipient; pull-payment supports arbitrary non-zero recipients to mitigate recipient-side blacklists, but cannot override issuer-level freeze of the user's own accounts.
5. **TLA+ tooling.** `formal/OptimisticEscrow.tla` and `.cfg` are provided as a standard TLA+ specification matching the executable JS model. Because Java/TLC (`tla2tools.jar`) is not preinstalled in the default developer/CI runtime, the CI gate executes `node formal/verify-statechart.mjs --check`, which parses `formal/OptimisticEscrow.tla` and `formal/OptimisticEscrow.cfg` into a full AST, checks lexical scope on every operator (including `Spec`), directly evaluates the parsed TLA+ `Init`, `Next`, and `INVARIANT` formulas 1-for-1 across 100% of reachable states against the executable state space (`78,578` states, `186,680` transitions, `5/5` negative mutations caught), and proves `AG EF TerminalQuiescent` via reverse BFS. Reviewers with Java 11+ and `tla2tools.jar` can also run `tlc2.TLC` directly on `formal/OptimisticEscrow.tla`.
6. **v1.1 implementation parity.** The formal model reflects the shipped coupled semantics of `OpenBetCore`/`OpenBetPool`, `OptimisticBondResolver` (EVM), and `openbet-solana` (`Tags 20..=26`), including immediate post-window bond claims before market resolution, path-independent `ARBITRATED` bond distribution across `RESOLVER`/`MUTUAL`/`TIMEOUT_VOID`, and proposer-signed `CloseOptimisticState` dust sweep + rent recovery.
7. **Unmodeled liveness under adversarial scheduling.** The model proves every reachable state has a finite path to `TerminalQuiescent` and no deadlocks; it does not prove that an adversary cannot delay termination indefinitely (standard fairness is not assumed). Users can always permissionlessly advance time, resolve/void, pull-claim their own stakes and bonds, and reclaim rent on accounts they funded.
8. **Deployment and operational security.** Contract/program immutability, RPC integrity, key management, and upgrade-authority finalization depend on operational discipline and deployment receipt checks documented in `DEPLOYMENT.md`.

---

## 9. Verification Checklist

- [x] `formal/OptimisticEscrow.tla` models Core/Pool escrow, `OptimisticBondResolver`, Solana vault dust/close, and terminal stutter with bounded constants.
- [x] `formal/OptimisticEscrow.cfg` matches the executable model bounds and lists all safety invariants.
- [x] Forward BFS and direct TLA+ AST evaluation check 5 safety invariants (+ `TypeOK`) on 100% of 78,578 reachable states (186,680 transitions including 5,192 terminal stutter self-loops, 181,488 non-stutter transitions).
- [x] Reverse BFS proves `AG EF TerminalQuiescent` over the complete reachable graph: 5,192 quiescent terminal states, 0 deadlocks, 0 unrecoverable states.
- [x] Five negative mutation self-tests (A premature proposal, B zero settlement buffer, C double-claim on timeout refund, D dust-stranding close, E non-monotonic `FakeCore` reopen after early refund) each fail with a shortest concrete counterexample trace.
- [x] `formal/statechart.mmd` is generated deterministically and matches the embedded Mermaid diagram in this document byte-for-byte.
- [x] `SECURITY_AUDIT.md` records the exact verified counts (`states=78578 transitions=186680`), `verify-statechart.mjs --check` parses and evaluates `.tla`/`.cfg` AST parity, and `node formal/verify-statechart.mjs --check` exits `0`.
- [x] Cross-layer threat matrix covers token hooks/fees, cross-contract/cross-cluster replay, ERC-1271/Ed25519 offset attacks, Chainlink cross-phase/sequencer checks, Pyth Full verification/crossing anchor, 1-lamport PDA pre-funding, Companion/Relay untrusted server re-verification, EIP-5792/wSOL atomic safety, and optimistic resolver/vault risks.
