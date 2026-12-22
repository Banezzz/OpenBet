# OpenBet v1.1

OpenBet is an adminless, non-upgradeable, zero-external-protocol-dependency prediction and peer-to-peer wagering settlement protocol. It ships as a **Dual-Stack** system with one shared protocol model on two execution environments, backed by an exhaustive TLA+/CTL formal statechart model, an open-source Node 22 SQLite Companion & Keeper stack, and a real-browser Playwright E2E harness:

- **EVM (`src/`, Foundry)**: Solidity contracts with a **dual-core escrow + shared pluggable resolvers** architecture.
  - **`OpenBetCore`**: 1v1 fixed-odds escrow supporting asymmetric stakes, designated-taker or open-link bets, off-chain mutual resolution, timeout void, and pull-payment claims.
  - **`OpenBetPool`**: multi-party pari-mutuel pool supporting 2 to 32 mutually exclusive outcomes, optional per-user stake caps, optional EIP-712 invite-gated entry, single-sided void, automatic empty-winner void downgrade, timeout void, and pull-payment claims.
  - **Shared resolvers (`IResolver`)**: `SocialMultisigResolver` (M-of-N off-chain multisig), `ChainlinkPriceResolver` (European expiry anchoring and American touch claims), and v1.1 **`OptimisticBondResolver`** (bonded optimistic proposals, challenges, M-of-N EIP-712 arbitration with optional `refundBothBonds`, and deadlock-free pull-bond refunds).
- **Native Solana (`solana/`, `openbet-solana`)**: a Rust program preserving the same adminless 1v1 Core and multi-outcome Pool state machines on Solana. Enforces a **Classic SPL** Token boundary (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`), supports **Ed25519 M-of-N** resolution, resolves price markets against Pyth `PriceUpdateV2` accounts, and adds v1.1 **`ResolverSpec::OptimisticBond`** (`Tags 20..=26`, ruling-and-refund-bound `OptimisticTallyAccount`, and dust-sweeping PDA rent closure). Full specification: [`solana/SPEC.md`](./solana/SPEC.md).
- **Formal Verification & Audit (`formal/`, `SECURITY_AUDIT.md`)**: TLA+ specification (`formal/OptimisticEscrow.tla`) and zero-dependency TLA+ AST evaluator + exhaustive BFS + CTL model checker (`formal/verify-statechart.mjs`) proving `78,578` reachable states and `186,680` transitions deadlock-free (`AG EF TerminalQuiescent`).
- **Minimalist Monochrome Web App, Companion & Keeper (`web/`)**: a 5-language static-export Next.js application with `[ EVM | SOLANA ]` switching, content-addressed IPFS CIDv1 + Companion terms persistence, an 8-kind cryptographically verified off-chain ticket relay, `WETH9` / `EIP-5792` / `EIP-7677` & native `wSOL` auto-wrapping, Pyth Hermes v2 feed discovery, Pari-Mutuel slippage simulation, a hybrid Companion SQLite / Direct-RPC Portfolio dashboard, and a permissionless Dual-Stack Keeper (`web/scripts/keeper.mjs`).

Both EVM cores can share the same resolver instances; every resolver is stateless and all resolution parameters are supplied per market via `resolverData` and per claim via `proof`.

- **Collateral Allowlist & Coin-Margined Denomination**:
  - **EVM**: `OpenBetCore` and `OpenBetPool` enforce an immutable `{ WETH, USDC, USDT }` collateral allowlist (`UnsupportedToken()` on any unlisted ERC-20), supporting **ETH** (via 1:1 `WETH9` auto-wrap/unwrap), **USDC**, and **USDT**.
  - **Solana**: `openbet-solana` enforces an immutable Classic SPL `{ wSOL, USDC, USDT }` mint allowlist (`UnsupportedMint = 46` on any unlisted SPL mint), supporting **SOL** (via 1:1 `wSOL` auto-wrap/unwrap), **USDC**, and **USDT**.
  - **Coin-Margined (`币本位`) Accounting**: Every market locks and settles strictly in native token quantities (`wei` / `lamports` / raw token units) with zero USD revaluation at expiry — e.g. a `1 ETH` vs `1 ETH` (or `1 SOL` vs `1 SOL`) wager always pays `2 ETH` (`2 SOL`) regardless of ETH/USD or SOL/USD price changes.

## Repository Layout

```text
src/
├── libraries/BetTypes.sol
├── interfaces/
│   ├── AggregatorV3Interface.sol
│   ├── IMarketStakeQuery.sol
│   ├── IOpenBetCore.sol
│   ├── IOpenBetPool.sol
│   └── IResolver.sol
├── OpenBetCore.sol
├── OpenBetPool.sol
└── resolvers/
    ├── ChainlinkPriceResolver.sol
    ├── OptimisticBondResolver.sol
    └── SocialMultisigResolver.sol
formal/
├── OptimisticEscrow.tla
├── OptimisticEscrow.cfg
├── statechart.mmd
└── verify-statechart.mjs
SECURITY_AUDIT.md
test/mocks/
├── MockAggregatorV3.sol
├── MockERC1271Wallet.sol
├── MockERC20.sol
├── MockFeeOnTransferERC20.sol
├── MockResolver.sol
└── MockSequencerUptimeFeed.sol
solana/
├── Cargo.toml
├── Cargo.lock
├── SPEC.md
├── golden-vectors.json
├── programs/openbet-solana/
│   ├── Cargo.toml
│   └── src/
│       ├── ed25519.rs
│       ├── error.rs
│       ├── instruction.rs
│       ├── lib.rs
│       ├── pda.rs
│       ├── processor.rs
│       ├── pyth.rs
│       ├── state.rs
│       └── token_utils.rs
└── scripts/deploy-solana.sh
web/
├── src/components/          # Header, Providers, MarketExplorer, solana/SolanaProvider, solana/SolanaMarketExplorer
├── src/solana/              # Pure-TypeScript Base58, PDA, Borsh, Ed25519, JSON-RPC, injected wallets
├── src/config/solana.ts     # Cluster-aware Solana deployment resolution
├── src/config/solana-deployments.json
└── scripts/sync-solana-deployment.mjs
```

## Contracts

### `OpenBetCore`

1v1 escrow with a strict timeline enforced at creation: `block.timestamp < acceptDeadline < expiry < resolveDeadline`.

- `createBet`: validates addresses, non-zero stakes, timeline, and `resolver.validateConfig(2, expiry, resolveDeadline, resolverData)`; pulls `makerStake` with an exact balance-delta check; stores the bet as `OPEN`; ids start at `1` (`0` is the invalid sentinel).
- `acceptBet`: open to the designated `taker` or anyone when `taker == address(0)`; rejects the maker (`SelfBetForbidden`), late acceptance, and unauthorized callers; pulls `takerStake` with an exact balance-delta check; records `lockedAt` and moves to `LOCKED`.
- `cancelBet`: maker-only while `OPEN` at any time; refunds `makerStake` immediately to an arbitrary non-zero `recipient` and moves to `CANCELLED`.
- `resolve`: callable while `LOCKED` up to and including `resolveDeadline`; calls `IResolver.verifyResolution` with `observationStart = lockedAt`; rejects any outcome greater than `2` (`TAKER_WINS`) before mutating state; moves to `RESOLVED`.
- `mutualResolve`: callable while `LOCKED` even past `resolveDeadline`; validates `outcome` in `0..2`, `block.timestamp <= sigDeadline`, and EIP-712 signatures from both maker and taker (EOA or ERC-1271); moves to `RESOLVED`.
- `triggerTimeoutVoid`: callable strictly after `resolveDeadline` while `LOCKED`; force-sets `finalOutcome = 0` (`VOID`); moves to `RESOLVED`.
- `claim`: pull payment for maker or taker once `RESOLVED`; checks status, non-zero recipient, not already claimed, and positive payout; marks claimed before transferring; supports an arbitrary non-zero `recipient`.
- `hasStake`: returns `false` for `address(0)`; `OPEN` exposes the maker, while `LOCKED`/`RESOLVED` expose both maker and taker.

### `OpenBetPool`

Multi-party pari-mutuel pool with a strict timeline enforced at creation: `block.timestamp < bettingCloseTime < expiry < resolveDeadline`.

- `createPool`: validates `numOutcomes` in `2..32`, timeline, and `resolver.validateConfig`; stores the pool as `OPEN` with id starting at `1`.
- `placeBet`: while `OPEN` and strictly before `bettingCloseTime`; validates outcome in `1..numOutcomes`, non-zero amount, optional EIP-712 `PoolInvite` gate when `gateSigner != address(0)`, and overflow-safe `maxStakePerUser` cap; pulls tokens with an exact balance-delta check; accumulates `outcomePool`, `userOutcomeStake`, `userTotalStake`, and `totalPool`; increments `activeOutcomesCount` on the first stake of an outcome. Withdrawals are intentionally impossible before resolution to prevent odds spoofing.
- `voidUnmatchedPool`: at or after `bettingCloseTime`, any caller may resolve a pool with fewer than 2 active outcomes as `VOID` (resolution path `2`).
- `resolve`: from `bettingCloseTime` through `resolveDeadline`; calls `IResolver.verifyResolution` with `observationStart = bettingCloseTime`; rejects any raw outcome greater than `numOutcomes` (`InvalidOutcome`) **before** checking `outcomePool`, so an out-of-range value can never be misread as an empty pool and silently downgraded; if the returned non-zero outcome has zero stake it downgrades to `VOID`; otherwise locks in the outcome (resolution path `1`).
- `triggerTimeoutVoid`: strictly after `resolveDeadline`; force-sets `finalOutcome = 0` (resolution path `3`).
- `claim`: checks status, non-zero recipient, not already claimed, and positive payout; `VOID` refunds `userTotalStake`; a winning outcome pays `Math.mulDiv(winningStake, totalPool, outcomePool[finalOutcome])` rounded down, guaranteeing total claims never exceed `totalPool` and leaving dust strictly below the number of winners (in wei).
- `hasStake`: returns `userTotalStake[marketId][account] > 0`.

### `SocialMultisigResolver`

EIP-712 M-of-N off-chain multisig resolver.

- `validateConfig`: requires 1 to 32 witnesses, `threshold` in `1..witnesses.length`, no zero-address witnesses, and no duplicate witnesses.
- `verifyResolution`: re-validates config, then checks:
  1. `!allowEarlyResolve && block.timestamp < ctx.expiry` reverts `EarlyResolveNotAllowed`.
  2. `proof.outcome > ctx.numOutcomes` reverts `InvalidOutcome`.
  3. `signers.length != signatures.length || signers.length < threshold` reverts `InsufficientSignatures`.
  4. Every submitted signer is walked (never stopping early at threshold): each must be a configured witness (`NotAWitness`), unique via a `uint256` bitmap (`DuplicateSigner`), pass the optional staked-witness check (`StakedWitnessForbidden`) **only for the actual signers** to avoid a 1-wei griefing DoS by non-signing witnesses, and produce a valid ECDSA or ERC-1271 signature over the core-bound EIP-712 digest (`InvalidWitnessSignature`).
- When `forbidStakedWitness` is enabled, only `IMarketStakeQuery(ctx.core).hasStake(ctx.marketId, signer)` is queried, and only for signers actually present in the proof.
- The `WitnessVote` digest includes `ctx.core` (the calling core contract address), so a vote for `OpenBetCore #1` cannot be replayed against `OpenBetPool #1` or any other core instance.

### `ChainlinkPriceResolver`

Stateless Chainlink resolver with a minimal local `AggregatorV3Interface`. The constructor takes the L2 sequencer uptime feed `address` (pass `address(0)` on networks without a feed) and stores it in `AggregatorV3Interface public immutable SEQUENCER_UPTIME_FEED`.

- `validateConfig`:
  - `numOutcomes` must equal `2` (`UnsupportedOutcomeCount`).
  - `priceFeed != address(0)` (`InvalidPriceFeed`), `targetPrice > 0` (`InvalidTargetPrice`), `maxStaleness >= 60` (`InvalidMaxStaleness`).
  - `EXPIRY_GTE`/`EXPIRY_LTE`: `touchChallengeWindow` must be `0`.
  - `TOUCH_GTE`/`TOUCH_LTE`: `touchChallengeWindow >= 1 hours` and `uint256(expiry) + uint256(touchChallengeWindow) <= uint256(resolveDeadline)` (cast to `uint256` before addition to prevent `uint64` overflow panics).
- L2 sequencer check at the start of every `verifyResolution`: when the uptime feed is non-zero, `answer` must be `0` (`SequencerDown`) and `startedAt > 0`, `block.timestamp > startedAt`, and `block.timestamp - startedAt > 1 hours` (`SequencerGracePeriodNotOver`).
- Shared round validation `_getValidRound`: `feed.getRoundData(expectedRoundId)` is wrapped in `try/catch` (`InvalidRoundData` on revert); requires `returnedRoundId == expectedRoundId`, `updatedAt != 0`, and `answer > 0`. It is used by both expiry and touch claims so a broken/zero-answer round can never satisfy a `TOUCH_LTE` comparison.
- **Expiry mode (`EXPIRY_GTE` / `EXPIRY_LTE`)**:
  - Requires `block.timestamp >= ctx.expiry` (`ExpiryNotReached`).
  - Proof round must satisfy `updatedAt <= ctx.expiry` (`RoundOutsideWindow`) and `ctx.expiry - updatedAt <= maxStaleness` (`StalePrice`).
  - **Successor round anchoring**:
    - Case `nextRoundId == 0`: requires `block.timestamp > ctx.expiry` (strictly, avoiding same-block `transmit` races) and `feed.latestRoundData()` must return `roundId == proof.roundId` (reverts `InvalidNextRound` on mismatch or call failure).
    - Case `nextRoundId != 0`: reads `nextRoundId` via `getRoundData`, requires `returnedId == nextRoundId` and `nextUpdatedAt > ctx.expiry`; the next round's price is intentionally **not** checked for positivity since it is only a temporal adjacency cursor. Adjacency is either consecutive `nextRoundId == roundId + 1` (overflow-guarded against `type(uint80).max`) or a cross-phase upgrade where `uint256(nextRoundId >> 64) == uint256(roundId >> 64) + 1`, `uint64(nextRoundId) == 1`, and the same-phase next round `roundId + 1` is missing (reverts or returns `updatedAt == 0`). The phase arithmetic uses `uint256` to avoid `uint16`/`uint80` overflow panics.
  - Outcome: `EXPIRY_GTE` returns `1` when `answer >= targetPrice` else `2`; `EXPIRY_LTE` returns `1` when `answer <= targetPrice` else `2`.
- **Touch mode (`TOUCH_GTE` / `TOUCH_LTE`)**:
  - `isTouchClaim == true`: may be submitted after `observationStart` (early settlement allowed); round must be valid and `updatedAt` in `[ctx.observationStart, ctx.expiry]` (`RoundOutsideWindow`); if the touch condition is met returns `1`, else `TouchConditionNotMet`. `TOUCH_GTE` touches when `answer >= targetPrice`; `TOUCH_LTE` touches when `answer <= targetPrice`.
  - `isTouchClaim == false` (no-touch claim): requires `block.timestamp >= ctx.expiry` (`ExpiryNotReached`) and `block.timestamp >= uint256(ctx.expiry) + uint256(touchChallengeWindow)` (`TouchChallengeWindowActive`), then returns `2`. The challenge window prevents a "no" side from front-running a real touch proof at expiry.

### `OptimisticBondResolver` (v1.1)

Bonded optimistic outcome proposal, challenge, and M-of-N EIP-712 arbitration resolver sharing the market's own ERC-20 stake token (`bondToken == market.token`) with exact balance-delta deposit checks and strict pull-only bond withdrawals:

- `validateConfig`: enforces `bondAmount` in `1..type(uint128).max`, `challengeWindow >= 1 hours`, `settlementBuffer >= 1 hours`, `expiry + challengeWindow + settlementBuffer <= resolveDeadline`, 1 to 32 unique non-zero arbiters, and `arbiterThreshold` in `1..arbiters.length`.
- `proposeOutcome(core, marketKind, marketId, outcome)`: verifies live core/pool status (`LOCKED` on Core; `OPEN`, post-`bettingCloseTime`, and `activeOutcomesCount >= 2` on Pool), observation/early-proposal gates, and `block.timestamp + challengeWindow + settlementBuffer <= resolveDeadline`; pulls `bondAmount` and sets `challengeDeadline = block.timestamp + challengeWindow`.
- `challengeOutcome(core, marketId)`: non-proposer posts matching `bondAmount` at or before `challengeDeadline`, moving the proposal to `CHALLENGED`.
- `arbitrateDispute(core, marketId, rulingOutcome, refundBothBonds, signers, signatures)`: verifies M-of-N EIP-712 `ArbitrateDispute(address core,uint256 marketId,uint8 rulingOutcome,bool refundBothBonds)` signatures (EOA or ERC-1271) with bitmap deduplication and signer-only staked-arbiter checks when `forbidStakedArbiter` is enabled.
- `verifyResolution`: returns `proposedOutcome` once `PROPOSED` passes `challengeDeadline`, returns `finalOutcome` when `ARBITRATED`, and reverts while unproposed or `CHALLENGED`.
- `claimBond(core, marketId, recipient)`: pull-only bond distribution supporting arbitrary non-zero `recipient` — unchallenged proposer claims `1x` bond; arbitrated winner claims `2x` bond (or `1x` each when `refundBothBonds == true`); if the core market resolves externally (`mutualResolve`, `triggerTimeoutVoid`, or `voidUnmatchedPool`) or passes `resolveDeadline` while `CHALLENGED`, both bonds unlock `1x` each with zero stranding.

## Native Solana Program (`solana/`)

`solana/programs/openbet-solana` (`openbet-solana`) is a native Rust program that mirrors the EVM protocol invariants without admin keys, pause switches, protocol fees, or emergency withdrawals. See [`solana/SPEC.md`](./solana/SPEC.md) for PDA seeds, Borsh account layouts, instruction tags, and error codes.

- **Adminless & immutable**: mainnet deployments must be finalized (`ProgramData.upgrade_authority_address == None`). The web app inspects the live `BPFLoaderUpgradeable` `ProgramData` account and flags any active upgrade authority.
- **Classic SPL Token boundary**: all mints, source accounts, PDA vaults, and claim recipients must be owned by the **Classic SPL** Token Program (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`); Token-2022 accounts are rejected. Every deposit uses `TransferChecked` with an exact vault balance-delta check, and every payout is pull-based (`CancelBet`, `ClaimBet`, `ClaimPool`) to any initialized Classic SPL token account of the market mint.
- **1v1 Core + Pool PDAs**: `BetAccount` (`OBBET1v1`), `PoolAccount` (`OBPOOLv1`), `PoolPositionAccount` (`OBPOS1v1`), and per-market vaults are derived deterministically from seeds; fixed-width headers allow efficient `getProgramAccounts` explorer slices.
- **Ed25519 M-of-N resolution**: inline witness lists (1 to 16) and reusable frozen `WitnessSet` accounts (1 to 32) fit within Solana's `1232`-byte packet limit. Multi-transaction and smart-wallet voting uses `VoteTally` accounts with `seen_mask` deduplication, combining direct transaction signers with `Ed25519SigVerify` precompile proofs. Off-chain `MutualResolve`, `PoolInvite`, and `WitnessVote` messages are canonical printable UTF-8 envelopes bound to the program id, market PDA, and creation slot.
- **Pyth `PriceUpdateV2` resolution**: `PythPriceResolver` validates the trusted Pyth receiver program, the `PriceUpdateV2` discriminator, feed id, expected exponent, confidence, staleness, and `publish_time` for `ExpiryGte`, `ExpiryLte`, `TouchGte`, and `TouchLte` modes.
- **Rust ↔ TypeScript parity**: `solana/golden-vectors.json` pins discriminators, PDAs, account encodings, and canonical messages for the pure-TypeScript SDK in `web/src/solana/` (no `@solana/web3.js` dependency).

## EIP-712 Typed Data Schemas

All signing contracts inherit OpenZeppelin `EIP712`, binding `chainId` and `verifyingContract` (the contract's own address). Each exposes `DOMAIN_SEPARATOR()`, the `*_TYPEHASH` constant, and a `hash...(...)` helper returning the ready-to-sign EIP-712 digest.

| Contract | Domain Name | Version | Type String | Hash Helper |
| --- | --- | --- | --- | --- |
| `OpenBetCore` | `"OpenBetCore"` | `"1"` | `MutualResolve(uint256 betId,uint8 outcome,uint256 deadline)` | `hashMutualResolve(betId, outcome, deadline)` |
| `OpenBetPool` | `"OpenBetPool"` | `"1"` | `PoolInvite(uint256 poolId,address bettor,uint256 deadline)` | `hashPoolInvite(poolId, bettor, deadline)` |
| `SocialMultisigResolver` | `"OpenBetSocialMultisigResolver"` | `"1"` | `WitnessVote(address core,uint256 marketId,uint8 outcome)` | `hashWitnessVote(core, marketId, outcome)` |
| `OptimisticBondResolver` | `"OpenBetOptimisticBondResolver"` | `"1"` | `ArbitrateDispute(address core,uint256 marketId,uint8 rulingOutcome,bool refundBothBonds)` | `hashArbitrateDispute(core, marketId, rulingOutcome, refundBothBonds)` |

Replay protection fields:

- `MutualResolve`: `betId`, `outcome`, `deadline`, contract address, `chainId`.
- `PoolInvite`: `poolId`, `bettor`, `deadline`, contract address, `chainId`.
- `WitnessVote`: `core` (prevents cross-core replay between `OpenBetCore` and `OpenBetPool`), `marketId`, `outcome`, resolver address, `chainId`.

All signature verification uses OpenZeppelin `SignatureChecker.isValidSignatureNow`, supporting EOAs, Safes, and ERC-1271 smart wallets.

## Security Model

- **No admin, no upgradeability, no pause, no fees, no emergency withdrawal**: deploy scripts have no privileged roles; funds can only leave through `cancelBet`, `claim`, or resolver-gated settlement paths defined by the state machines.
- **Pull payments only**: `resolve`, `triggerTimeoutVoid`, and `voidUnmatchedPool` never push tokens to users. Every beneficiary calls `claim(marketId, recipient)` and may specify any non-zero recipient, mitigating stablecoin blacklists or compromised wallets.
- **Reentrancy protection and checks-effects-interactions**: all state-changing external functions on both cores are `nonReentrant`; status/claimed flags are updated before token transfers.
- **Untrusted resolver output bounds**: `OpenBetCore.resolve` reverts `InvalidOutcome` for any outcome `> 2`; `OpenBetPool.resolve` reverts `InvalidOutcome` for any raw outcome `> numOutcomes` **before** consulting `outcomePool[poolId][rawOutcome]`, preventing out-of-range outcomes from being misread as zero stake and silently downgraded to `VOID`.
- **Exact deposit balance-delta enforcement**: every deposit (`createBet`, `acceptBet`, `placeBet`) measures `balanceOf(address(this))` before and after `safeTransferFrom` and requires `balanceAfter >= balanceBefore && balanceAfter - balanceBefore == amount`, otherwise reverting `UnsupportedTokenTransfer`. Fee-on-transfer / deflationary tokens are therefore explicitly rejected.
- **Token compatibility boundary**: standard, non-rebasing ERC-20 tokens are supported. **Post-deposit rebasing tokens are explicitly not supported**: the balance-delta check only runs at deposit time, so a positive or negative rebase after deposit can cause accounting insolvency, failed claims, or stranded funds. Tokens with transfer hooks that alter the core's pre-existing balance during `transferFrom` are also rejected by the delta check.
- **Resolver-specific defenses**:
  - `SocialMultisigResolver` enforces witness-list hygiene, bitmap duplicate detection, full-signature-set verification, core-bound EIP-712 digests, and staked-witness checks restricted to actual signers to prevent griefing DoS by non-signing witnesses.
  - `ChainlinkPriceResolver` enforces positive answers for all proof rounds, strict successor-round anchoring (including cross-phase migration), touch observation windows, no-touch challenge windows, and L2 sequencer uptime + 1-hour grace period checks. Because a no-touch claim is only valid at or after `expiry + touchChallengeWindow` while `resolve` is only valid up to `resolveDeadline`, `validateConfig` enforces the minimum bound `resolveDeadline >= expiry + touchChallengeWindow`. Note that equality (`resolveDeadline == expiry + touchChallengeWindow`) provides **zero submission buffer** (leaving only that exact timestamp before `triggerTimeoutVoid` becomes callable); market creators and counterparties should configure `resolveDeadline` **strictly greater** than `expiry + touchChallengeWindow` with an operational margin (e.g., several hours) large enough to submit the no-touch transaction and absorb potential L2 sequencer downtime plus the 1-hour grace period. On L2s using Chainlink phase migrations, pass `nextRoundId` or rely on the cross-phase adjacency check when the next same-phase round is missing.

## Build & Test

Foundry is configured via `foundry.toml` (Solidity `0.8.24`, `evm_version = "cancun"`, optimizer enabled with 200 runs, `via_ir = false`) with vendored OpenZeppelin Contracts v5.1.0 and forge-std v1.9.4.

```bash
# Format check
forge fmt --check

# Compile and verify contract sizes (must stay below the 24 KB EIP-170 limit)
forge build --sizes

# Run unit, fuzz (runs = 1000), and invariant (runs = 256, depth = 64) test suites
forge test -vvv
```

The Solana program uses Rust `stable` with `rustfmt` and `clippy`, plus the Agave v2.1.14 SBF toolchain:

```bash
cd solana

# Format check
cargo fmt --all -- --check

# Lint both default and test-oracle feature sets
cargo clippy --locked --all-targets -- -D warnings
cargo clippy --locked --all-targets --features test-oracle -- -D warnings

# Build the deployable SBF artifact (test-oracle MUST stay disabled)
cargo build-sbf --manifest-path programs/openbet-solana/Cargo.toml --no-default-features
test -s target/deploy/openbet_solana.so

# Run host tests under both feature sets
cargo test --locked --all-targets --features test-oracle
cargo test --locked --all-targets
```

When working in an offline environment, pass `--offline` to Foundry commands and optionally redirect build artifacts outside the repository:

```bash
forge build --offline --sizes --out "$TMPDIR/ob-out" --cache-path "$TMPDIR/ob-cache"
forge test --offline -vvv --out "$TMPDIR/ob-out" --cache-path "$TMPDIR/ob-cache"
```

## Deployment & Web Frontend (`web/`)

See [DEPLOYMENT.md](./DEPLOYMENT.md) for the complete end-to-end deployment and frontend integration runbook covering **both stacks**: the EVM Foundry deployment flow (Local Anvil full-stack setup, L2 mainnet/testnet deployment with official Chainlink Sequencer Uptime Feeds, receipt-verified manifest sync, and static export hosting) and the Solana deployment flow (local `solana-test-validator`, cluster-isolated deploy keys, finalized mainnet programs, receipt-verified manifest sync, and the dual-stack frontend configuration hierarchy).

- **Foundry Deployment Scripts (EVM)**:
  - `script/DeployOpenBet.s.sol`: Deploys `OpenBetCore`, `OpenBetPool`, `SocialMultisigResolver`, and `ChainlinkPriceResolver` with chain-aware L2 Sequencer Uptime Feed resolution and live preflight checks.
  - `script/DeployLocalDev.s.sol`: One-command local Anvil playground deploying the 4 OpenBet contracts plus mintable 6-decimal `mUSDC`, 18-decimal `mWETH`, and a programmable `ETH / USD` `AggregatorV3Interface` price feed.
  - `web/scripts/sync-deployment.mjs`: Extracts confirmed (`status == 0x1`) contract addresses from Foundry `broadcast/` receipts into `deployments/<chainId>.json` and merges them non-destructively into `web/src/config/deployments.json`.
- **Solana Deployment Scripts (Native Solana)**:
  - `solana/scripts/deploy-solana.sh`: Builds with `cargo build-sbf --manifest-path solana/programs/openbet-solana/Cargo.toml --no-default-features`, deploys with cluster-isolated keypairs, verifies the on-chain program account, and writes a confirmed receipt.
  - `web/scripts/sync-solana-deployment.mjs`: Validates receipts, refuses unfinalized `mainnet-beta` programs, writes `deployments/solana-<cluster>.json`, and merges the cluster entry into `web/src/config/solana-deployments.json`.
- **Minimalist Monochrome 5-Language `[ EVM | SOLANA ]` Web Application (`web/`)**:
  - Built with Next.js (`output: "export"` static SPA), TypeScript, `wagmi` / `viem`, and Tailwind CSS, with a dependency-free pure-TypeScript Solana SDK in `web/src/solana/`.
  - Supports **Light / Dark / System** monochrome themes and instant **5-language switching** (`简体中文`, `繁體中文`, `English`, `日本語`, `한국어`).
  - Header features an `[ EVM | SOLANA ]` chain-family switcher with family-preserving navigation, EVM chain/timestamp/wallet controls, Solana cluster selector, Solana Clock badge, injected Solana wallet menu (Phantom, Solflare, Backpack, generic), and live program override/missing/upgradeable banners.
  - Settings modal keeps EVM contract overrides and `LocalDevERC20` / `LocalDevAggregatorV3` faucets alongside validated Base58 Solana program overrides and live `programImmutability` inspection.
  - `web/src/components/solana/SolanaMarketExplorer.tsx` lists recent Core and Pool markets by `getProgramAccounts` header slice (sorted by slot/creation time), opens markets by Base58 PDA, and surfaces RPC failures with an explicit retry state.
  - EVM flows cover 1v1 `OpenBetCore` and multi-outcome `OpenBetPool` creation, EIP-712 off-chain studios (`MutualResolve`, `PoolInvite`, core-agnostic `WitnessVote` with ERC-6492 unwrapping and anti-DoS staked-witness filtering), `uint80` `bigint` Chainlink round search, non-spoofable Chainlink outcome labels, and pull-payment `claim`.

```bash
cd web
npm ci
npm run typecheck
npm test
npm run build

# Verify TLA+ formal statechart & CTL liveness/conservation properties
node ../formal/verify-statechart.mjs --check

# Run dual-stack real-browser Playwright E2E (spawns local Anvil, solana-test-validator, and SQLite Companion)
npm run test:e2e

# Run the dual-stack SQLite Companion indexer + terms store + verified ticket relay
npm run companion -- --port 8787 --db ./companion.sqlite

# Run the permissionless dual-stack settlement Keeper (dry-run or live execution)
npm run keeper -- --dry-run
```
