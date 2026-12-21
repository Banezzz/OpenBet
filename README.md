# OpenBet v1

OpenBet v1 is an adminless, non-upgradeable, zero-external-protocol-dependency prediction and peer-to-peer wagering settlement protocol. It uses a **dual-core escrow + shared pluggable resolvers** architecture:

- **`OpenBetCore`**: 1v1 fixed-odds escrow supporting asymmetric stakes, designated-taker or open-link bets, off-chain mutual resolution, timeout void, and pull-payment claims.
- **`OpenBetPool`**: multi-party pari-mutuel pool supporting 2 to 32 mutually exclusive outcomes, optional per-user stake caps, optional EIP-712 invite-gated entry, single-sided void, automatic empty-winner void downgrade, timeout void, and pull-payment claims.
- **Shared resolvers (`IResolver`)**: stateless verification contracts. v1 ships `SocialMultisigResolver` (M-of-N off-chain multisig) and `ChainlinkPriceResolver` (European expiry anchoring and American touch claims).

Both cores can share the same resolver instances; every resolver is stateless and all resolution parameters are supplied per market via `resolverData` and per claim via `proof`.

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
    └── SocialMultisigResolver.sol
test/mocks/
├── MockAggregatorV3.sol
├── MockERC1271Wallet.sol
├── MockERC20.sol
├── MockFeeOnTransferERC20.sol
├── MockResolver.sol
└── MockSequencerUptimeFeed.sol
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

## EIP-712 Typed Data Schemas

All signing contracts inherit OpenZeppelin `EIP712`, binding `chainId` and `verifyingContract` (the contract's own address). Each exposes `DOMAIN_SEPARATOR()`, the `*_TYPEHASH` constant, and a `hash...(...)` helper returning the ready-to-sign EIP-712 digest.

| Contract | Domain Name | Version | Type String | Hash Helper |
| --- | --- | --- | --- | --- |
| `OpenBetCore` | `"OpenBetCore"` | `"1"` | `MutualResolve(uint256 betId,uint8 outcome,uint256 deadline)` | `hashMutualResolve(betId, outcome, deadline)` |
| `OpenBetPool` | `"OpenBetPool"` | `"1"` | `PoolInvite(uint256 poolId,address bettor,uint256 deadline)` | `hashPoolInvite(poolId, bettor, deadline)` |
| `SocialMultisigResolver` | `"OpenBetSocialMultisigResolver"` | `"1"` | `WitnessVote(address core,uint256 marketId,uint8 outcome)` | `hashWitnessVote(core, marketId, outcome)` |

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

When working in an offline environment, pass `--offline` to Foundry commands and optionally redirect build artifacts outside the repository:

```bash
forge build --offline --sizes --out "$TMPDIR/ob-out" --cache-path "$TMPDIR/ob-cache"
forge test --offline -vvv --out "$TMPDIR/ob-out" --cache-path "$TMPDIR/ob-cache"
```

## Deployment & Web Frontend (`web/`)

See [DEPLOYMENT.md](./DEPLOYMENT.md) for the complete end-to-end contract deployment and frontend integration runbook (Local Anvil full-stack setup, L2 mainnet/testnet deployment with official Chainlink Sequencer Uptime Feeds, receipt-verified manifest sync, and static export hosting).

- **Foundry Deployment Scripts**:
  - `script/DeployOpenBet.s.sol`: Deploys `OpenBetCore`, `OpenBetPool`, `SocialMultisigResolver`, and `ChainlinkPriceResolver` with chain-aware L2 Sequencer Uptime Feed resolution and live preflight checks.
  - `script/DeployLocalDev.s.sol`: One-command local Anvil playground deploying the 4 OpenBet contracts plus mintable 6-decimal `mUSDC`, 18-decimal `mWETH`, and a programmable `ETH / USD` `AggregatorV3Interface` price feed.
  - `web/scripts/sync-deployment.mjs`: Extracts confirmed (`status == 0x1`) contract addresses from Foundry `broadcast/` receipts into `deployments/<chainId>.json` and merges them non-destructively into `web/src/config/deployments.json`.
- **Minimalist Monochrome Web Application (`web/`)**:
  - Built with Next.js (`output: "export"` static SPA), TypeScript, `wagmi` / `viem`, and Tailwind CSS.
  - Supports **Light / Dark / System** monochrome themes and instant **5-language switching** (`简体中文`, `繁體中文`, `English`, `日本語`, `한국어`).
  - Covers 1v1 `OpenBetCore` and multi-outcome `OpenBetPool` creation, EIP-712 off-chain studios (`MutualResolve`, `PoolInvite`, core-agnostic `WitnessVote` with ERC-6492 unwrapping and anti-DoS staked-witness filtering), `uint80` `bigint` Chainlink round search, non-spoofable Chainlink outcome labels, and pull-payment `claim`.

```bash
cd web
npm ci
npm run typecheck
npm test
npm run build
```
