# OpenBet Deployment & Integration Guide

This guide covers the full deployment handoff for OpenBet v1/v1.1/v1.2: deploying the immutable contracts with Foundry, syncing confirmed on-chain addresses into `deployments/<chainId>.json` and the frontend registry, running a local Anvil playground, running the dual-stack companion server and keeper, and hosting the static-export frontend.

## 1. Architecture & Contract-to-Frontend Handoff

OpenBet has no admin, no proxy, and no privileged deployment script writes. All deploy scripts are deterministic broadcast scripts:

- `script/DeployOpenBet.s.sol` resolves the chain's L2 sequencer uptime feed and canonical `{ WETH9, USDC, USDT }` collateral addresses (overridable via `OPENBET_WETH_TOKEN`, `OPENBET_USDC_TOKEN`, `OPENBET_USDT_TOKEN`) and deploys:
  - `OpenBetCore(weth, usdc, usdt, router)`
  - `OpenBetPool(weth, usdc, usdt, router)`
  - `OpenBetOrder(weth, usdc, usdt, router)` (v1.2 partial-fill fixed-odds order recorded as `contracts.order`)
  - `SocialMultisigResolver`
  - `ChainlinkPriceResolver` (constructed with the resolved sequencer uptime feed)
  - `OptimisticBondResolver` (optional v1.1 contract recorded as `contracts.optimisticBondResolver`; legacy v1.0 broadcasts without it remain valid)
  - `OpenBetNativeRouter(weth, core, pool, order, optimisticBondResolver)` (v1.2 immutable bidirectional router recorded as `contracts.nativeRouter`; its address is predicted at nonce `[+6]` so every target commits to it in its constructor with zero admin setter)
- `script/LocalDevMocks.sol` contains `LocalDevERC20`, `LocalDevWETH9`, and `LocalDevAggregatorV3`.
- `script/DeployLocalDev.s.sol` deploys `LocalDevWETH9` (`samples.weth9`), `mUSDC` (`samples.usdc`), `mUSDT` (`samples.usdt`), an unlisted `mWETH` sample (`samples.weth`), a local `ETH / USD` price feed, and the OpenBet contracts wired to `{ WETH9, mUSDC, mUSDT }` for one-command Anvil testing.
- The Solidity scripts **never** call `vm.writeFile` or `vm.writeJson`. Foundry has no `fs_permissions`; simulations and tests cannot mutate committed manifests.

Address handoff flow:

```text
forge script --broadcast
  │
  ├─ writes broadcast/DeployOpenBet.s.sol/<chainId>/run-latest.json
  │        (or broadcast/DeployLocalDev.s.sol/<chainId>/run-latest.json)
  │
  ▼
npm --prefix web run sync-deployment -- --chain <chainId> [--script DeployLocalDev.s.sol]
  │
  ├─ verifies receipts exist, CREATE/CREATE2 receipts are status "0x1",
  │  contract addresses are 20-byte non-zero EIP-55 checksummed addresses
  ├─ rejects symlinked inputs/outputs and simulated/unconfirmed runs
  │
  ├─ writes deployments/<chainId>.json            (canonical per-chain manifest)
  └─ merges web/src/config/deployments.json       (multi-chain registry, other chains preserved)
  │
  ▼
web/ (Next.js static export reads committed registry + optional env/localStorage overrides)
  │
  └─ npm --prefix web run dev | build
```

Never copy addresses by hand from console logs. The sync script is the only supported writer for `deployments/<chainId>.json` and `web/src/config/deployments.json`, and it refuses to publish a chain unless the confirmed Foundry receipts are present.

## 2. Quickstart: Local Anvil Full-Stack Runbook

### Prerequisites

- Foundry (`forge`, `cast`, `anvil`)
- Node 22 LTS for the web app:
  ```bash
  export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
  node --version # v22.x
  ```
- Install web dependencies once:
  ```bash
  npm --prefix web install
  ```

### Step 1 — Start Anvil (Terminal 1)

```bash
anvil --host 127.0.0.1 --port 8545
```

Anvil defaults to chain id `31337` and a fixed set of test accounts. The quickstart uses Anvil account #0:

```text
address:     0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
private key: 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
```

Use this key only against local Anvil. Never use it on a public network.

### Step 2 — Deploy All Local Contracts (Terminal 2)

```bash
forge script script/DeployLocalDev.s.sol \
  --rpc-url http://127.0.0.1:8545 \
  --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 \
  --broadcast
```

For an offline toolchain, keep build artifacts outside the repository:

```bash
forge script script/DeployLocalDev.s.sol \
  --rpc-url http://127.0.0.1:8545 \
  --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 \
  --broadcast --offline \
  --out "$TMPDIR/ob-out" --cache-path "$TMPDIR/ob-cache"
```

What `DeployLocalDev` deploys:

| Contract | Details |
| --- | --- |
| `OpenBetCore` | 1v1 escrow, `nextBetId() == 1` |
| `OpenBetPool` | Multi-party pari-mutuel pool, `nextPoolId() == 1` |
| `OpenBetOrder` | Partial-fill fixed-odds order, `nextOrderId() == 1`, zero-dust additive `floor(fillAmount * totalMakerStake / totalTakerStake)` matching |
| `SocialMultisigResolver` | Stateless M-of-N EIP-712 witness resolver |
| `ChainlinkPriceResolver` | Stateless price resolver with `SEQUENCER_UPTIME_FEED == address(0)` on local Anvil |
| `OptimisticBondResolver` | Bonded optimistic proposal/challenge/arbitration resolver (`contracts.optimisticBondResolver`) |
| `OpenBetNativeRouter` | Immutable bidirectional 1-tx native ETH wrap/unwrap + EIP-2612 permit router (`contracts.nativeRouter`) |
| `LocalDevERC20("Mock USD Coin", "mUSDC", 6)` | `100,000 mUSDC` minted to `msg.sender` (the broadcasting account); open `mint(address,uint256)` |
| `LocalDevERC20("Mock Wrapped Ether", "mWETH", 18)` | `100 mWETH` minted to `msg.sender`; open `mint(address,uint256)` |
| `LocalDevWETH9()` | Local wrapped-ether sample recorded as `samples.weth9` |
| `LocalDevAggregatorV3("ETH / USD", 8, 3000e8)` | 8 decimals, initial round `(1 << 64) | 1`, answer `3000e8`, `updatedAt = block.timestamp` |

When deploying with the Anvil account #0 private key above, `mUSDC` and `mWETH` are minted to `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`. Any Anvil account can mint more locally through `cast send`:

```bash
cast send <mUSDC> "mint(address,uint256)" <recipient> 1000000000 \
  --rpc-url http://127.0.0.1:8545 \
  --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
```

Note `1000000000` base units at 6 decimals is `1,000 mUSDC`. For local `ChainlinkPriceResolver` testing, push or set rounds on the deployed feed:

```bash
# Appends next sequential round with updatedAt = block.timestamp
cast send <ethUsdFeed> "pushRound(int256)" 310000000000 \
  --rpc-url http://127.0.0.1:8545 \
  --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80

# Writes an explicit phase/round id, answer, and updatedAt
cast send <ethUsdFeed> "setRound(uint80,int256,uint256)" 18446744073709551618 290000000000 1800000000 \
  --rpc-url http://127.0.0.1:8545 \
  --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
```

### Step 3 — Sync Deployment Manifests

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
npm --prefix web run sync-deployment -- --chain 31337 --script DeployLocalDev.s.sol
```

This validates `broadcast/DeployLocalDev.s.sol/31337/run-latest.json`, then writes:

- `deployments/31337.json` — canonical per-chain manifest including `contracts` (`core`, `pool`, `order`, `nativeRouter`, `socialMultisigResolver`, `chainlinkPriceResolver`, and optional `optimisticBondResolver`) and local `samples` (`usdc`, `weth`, `weth9`, `ethUsdFeed`).
- `web/src/config/deployments.json` — multi-chain registry keyed by chain id, preserving entries for other chains.

The local Anvil `31337` entry is disposable. Re-running `DeployLocalDev` produces new addresses, so re-run the sync command after each fresh deployment. Do not commit throwaway local addresses unless you intentionally need a shared fixture.

### Step 4 — Run the Frontend

```bash
npm --prefix web run dev
```

To point the app at the local RPC explicitly, create `web/.env.local` from `web/.env.example` or export variables before starting:

```bash
NEXT_PUBLIC_RPC_URL_31337=http://127.0.0.1:8545 npm --prefix web run dev
```

`npm --prefix web run dev` runs Next.js from `web/`, so `web/.env.local` is loaded automatically. Import the Anvil account #0 private key into your browser wallet, add the local `31337` network with RPC `http://127.0.0.1:8545`, and the deployed `mUSDC` / `mWETH` addresses are read from the generated `31337` entry.

## 3. Production & Testnet L2 Deployment

### Supported networks and sequencer feeds

`DeployOpenBet.resolveSequencerFeed(chainId)` resolves the feed in this exact order:

1. Non-empty `SEQUENCER_UPTIME_FEED` environment variable: parsed with `vm.parseAddress` and returned. An empty string (`SEQUENCER_UPTIME_FEED=`) is treated as "no override" and does not revert.
2. `ALLOW_ZERO_SEQUENCER_FEED=true`: returns `address(0)` (explicit opt-out, including on known L2s).
3. Official Chainlink L2 Sequencer Uptime Feed defaults below.
4. Known networks with no sequencer feed: returns `address(0)`.
5. Anything else: reverts with `UnknownChainRequiresExplicitSequencerConfig(chainId)` (fail-closed).

| Network | Chain ID | Default sequencer uptime feed | Explorer |
| --- | --- | --- | --- |
| Base Mainnet | `8453` | `0xBCF85224fc0756B9Fa45aA7892530B47e10b6433` | Basescan |
| Arbitrum One | `42161` | `0xFdB631F5EE196F0ed6FAa767959853A9F217697D` | Arbiscan |
| OP Mainnet | `10` | `0x371EAD81c9102C9BF4874A9075FFFf170F2Ee389` | OP Etherscan |
| Ethereum Mainnet | `1` | `address(0)` (no L2 feed) | Etherscan |
| Ethereum Sepolia | `11155111` | `address(0)` (no L2 feed) | Sepolia Etherscan |
| Base Sepolia | `84532` | `address(0)` (no feed) | Basescan Sepolia |
| Arbitrum Sepolia | `421614` | `address(0)` (no feed) | Arbiscan Sepolia |
| OP Sepolia | `11155420` | `address(0)` (no feed) | OP Sepolia Etherscan |
| Local Anvil | `31337` | `address(0)` (no feed) | — |

Unknown chains (for example Scroll `534352` or Linea `59144`) must provide an explicit choice before deployment:

```bash
# Preferred: explicit official feed address for the chain
SEQUENCER_UPTIME_FEED="0x<official-sequencer-feed-address>" forge script script/DeployOpenBet.s.sol ...

# Only when the chain truly has no sequencer uptime feed:
ALLOW_ZERO_SEQUENCER_FEED=true forge script script/DeployOpenBet.s.sol ...
```

The explicit `SEQUENCER_UPTIME_FEED` override always wins over `ALLOW_ZERO_SEQUENCER_FEED`.

### Sequencer feed preflight

When `sequencerFeed != address(0)` and `SKIP_SEQUENCER_PREFLIGHT` is not `true`, `deployWithFeed` performs a live sanity check before deploying:

- The feed address must contain bytecode, otherwise revert `InvalidSequencerFeedContract(feed)`.
- `AggregatorV3Interface(feed).latestRoundData()` is called with `try/catch`; it must not revert and must return `startedAt > 0` and `answer` in `{0, 1}` (`0` = sequencer up, `1` = sequencer down), otherwise revert `SequencerFeedCallFailed(feed)`. Price feeds (for example an ETH/USD feed whose `answer` is `3000e8`) and negative answers are rejected.

This prevents permanently deploying a `ChainlinkPriceResolver` whose immutable sequencer feed points at an EOA, dead contract, or a price feed that would brick resolution with `SequencerDown()`. `SKIP_SEQUENCER_PREFLIGHT=true` exists for dry runs and fixture tests; do not use it in production.

At resolution time `ChainlinkPriceResolver` independently enforces the feed state: `answer == 0` (sequencer up) and `block.timestamp - startedAt > 1 hours` (the sequencer grace period), otherwise resolution reverts with `SequencerDown` or `SequencerGracePeriodNotOver`.

### Example: deploy to Base Mainnet

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"

export RPC_URL_8453="https://mainnet.base.org"
export BASESCAN_API_KEY="<your-basescan-api-key>"
export DEPLOYER_PK="0x<deployer-private-key>"

forge script script/DeployOpenBet.s.sol \
  --rpc-url "$RPC_URL_8453" \
  --private-key "$DEPLOYER_PK" \
  --broadcast \
  --verify \
  --etherscan-api-key "$BASESCAN_API_KEY" \
  --slow
```

Use `--slow` in production: it sends transactions one at a time and waits for each confirmation so `run-latest.json` contains complete receipts. The sync script refuses to publish addresses if required receipts are missing, failed, or unconfirmed. Prefer Foundry keystores / hardware wallets (`--account <name>`) over exporting raw private keys when available.

Then sync the confirmed deployment into the repository:

```bash
npm --prefix web run sync-deployment -- --chain 8453
```

The default script for `--chain` is `DeployOpenBet.s.sol`. The command updates:

- `deployments/8453.json`
- `web/src/config/deployments.json` (inserting/replacing only the `8453` entry)

Review and commit both files in the deployment PR. For other networks, replace `8453` with `84532`, `42161`, `421614`, `10`, `11155420`, `1`, or `11155111`, and use the matching RPC/explorer API key. Examples:

```bash
# Base Sepolia
forge script script/DeployOpenBet.s.sol \
  --rpc-url "$RPC_URL_84532" \
  --private-key "$DEPLOYER_PK" \
  --broadcast --verify --etherscan-api-key "$BASESCAN_API_KEY" --slow
npm --prefix web run sync-deployment -- --chain 84532

# Arbitrum One
forge script script/DeployOpenBet.s.sol \
  --rpc-url "$RPC_URL_42161" \
  --private-key "$DEPLOYER_PK" \
  --broadcast --verify --etherscan-api-key "$ARBISCAN_API_KEY" --slow
npm --prefix web run sync-deployment -- --chain 42161

# OP Mainnet
forge script script/DeployOpenBet.s.sol \
  --rpc-url "$RPC_URL_10" \
  --private-key "$DEPLOYER_PK" \
  --broadcast --verify --etherscan-api-key "$OP_ETHERSCAN_API_KEY" --slow
npm --prefix web run sync-deployment -- --chain 10
```

If you also need to sync from a non-default broadcast path:

```bash
npm --prefix web run sync-deployment -- \
  --broadcast broadcast/DeployOpenBet.s.sol/8453/run-latest.json
```

### Operational `resolveDeadline` buffer guidance

Market creators must choose timeline parameters that satisfy the contract invariants:

- `block.timestamp < acceptDeadline < expiry < resolveDeadline` for `OpenBetCore` bets.
- `block.timestamp < bettingCloseTime < expiry < resolveDeadline` for `OpenBetPool` pools.

`resolveDeadline` is not just "expiry plus one block". Budget for real resolution latency:

- **Chainlink `EXPIRY_GTE` / `EXPIRY_LTE`**: resolution requires a post-expiry anchoring condition: either an explicit successor round (`nextRoundId`) with `updatedAt > expiry`, or `nextRoundId == 0` where the referenced round must be the latest round and `block.timestamp > expiry`. Pick `resolveDeadline` after the feed's expected next publication plus confirmation/relayer time. Configure `maxStaleness` to cover the feed heartbeat (minimum allowed is `60` seconds).
- **Chainlink `TOUCH_GTE` / `TOUCH_LTE`**: `validateConfig` requires `touchChallengeWindow >= 1 hours` and `resolveDeadline >= expiry + touchChallengeWindow`. Equality leaves **zero submission buffer**: a no-touch claim is only valid at or after `expiry + touchChallengeWindow`, while `resolve` is only callable through `resolveDeadline`. If the only valid timestamp is missed, anyone can `triggerTimeoutVoid` and force a `VOID`. Set `resolveDeadline` strictly greater than `expiry + touchChallengeWindow` by an operational margin.
- **Sequencer downtime**: resolution reverts during an outage and for 1 hour after the sequencer restarts (`SEQUENCER_GRACE_PERIOD = 1 hours`). `resolveDeadline` should include at least the 1-hour sequencer grace period plus block-confirmation/submission margin so a transient L2 outage does not force a timeout void.
- For `OpenBetCore` locked bets, both parties can still `mutualResolve` after `resolveDeadline` while the bet is `LOCKED`. For `OpenBetPool`, there is no mutual fallback: after `resolveDeadline` anyone can `triggerTimeoutVoid`, so the pool resolution window must be sized conservatively.

### Dry runs, simulations, and safety checks

- Running `forge script script/DeployOpenBet.s.sol --rpc-url ...` **without** `--broadcast` simulates and writes a broadcast JSON with empty `receipts`. `sync-deployment` rejects it; simulations cannot pollute `deployments/*.json`.
- The sync script rejects:
  - missing/empty `receipts`,
  - any required `CREATE` / `CREATE2` transaction whose matching receipt has `status !== "0x1"` (or numeric `1`),
  - missing or malformed required contract transactions, including `CREATE`/`CREATE2` transactions that provide neither a transaction hash nor `contractAddress` (receipts are never matched by array position),
  - malformed, zero, or transaction/receipt-mismatched addresses,
  - symlinked broadcast input files, output directories, or output manifest files, including any symlinked ancestor directory inside the repository root.
- All addresses written to manifests are normalized to EIP-55 checksum form via `viem`'s `getAddress`.

## 4. Frontend Configuration Hierarchy

The web app resolves chain-specific contract addresses with the following precedence (highest first):

1. **`localStorage` runtime override drawer** — per-browser overrides entered in the app's Override drawer. Use this for local testing, staged contract swaps, or incident hotfixes without rebuilding. It applies only in the current browser profile and takes effect immediately. Clear overrides after use so stale addresses do not mask the committed deployment.
2. **Chain-scoped `NEXT_PUBLIC_OPENBET_*` environment variables** — build-time/start-time overrides applied **only when the connected chain matches `NEXT_PUBLIC_OPENBET_CHAIN_ID`**:
   ```dotenv
   NEXT_PUBLIC_OPENBET_CHAIN_ID=8453
   NEXT_PUBLIC_OPENBET_CORE_ADDRESS=0x...
   NEXT_PUBLIC_OPENBET_POOL_ADDRESS=0x...
   NEXT_PUBLIC_OPENBET_MULTISIG_RESOLVER_ADDRESS=0x...
   NEXT_PUBLIC_OPENBET_CHAINLINK_RESOLVER_ADDRESS=0x...
   NEXT_PUBLIC_OPENBET_OPTIMISTIC_RESOLVER_ADDRESS=0x...
   NEXT_PUBLIC_OPENBET_ORDER_ADDRESS=0x...
   NEXT_PUBLIC_OPENBET_NATIVE_ROUTER_ADDRESS=0x...
   ```
   If the wallet is connected to a different chain, these variables are ignored and the committed registry entry for the connected chain is used. Because `NEXT_PUBLIC_*` values are inlined into the static build, restart the dev server or rebuild after changing them.
3. **Committed multi-chain registry `web/src/config/deployments.json`** — generated by `npm --prefix web run sync-deployment`; contains one entry per chain id with `contracts` and optional local `samples`. This is the shared source of truth for all deployments.
4. No matching chain entry and no override: the UI cannot transact; deploy and sync the chain or provide a runtime override.

Reference variable list (see `web/.env.example`):

| Variable | Purpose |
| --- | --- |
| `NEXT_PUBLIC_BASE_PATH` | Optional subpath for GitHub Pages hosting (e.g. `/OpenBet`) |
| `NEXT_PUBLIC_OPENBET_CHAIN_ID` | Chain ID that the single-chain address overrides apply to |
| `NEXT_PUBLIC_OPENBET_CORE_ADDRESS` | Overrides `contracts.core` when on `NEXT_PUBLIC_OPENBET_CHAIN_ID` |
| `NEXT_PUBLIC_OPENBET_POOL_ADDRESS` | Overrides `contracts.pool` when on `NEXT_PUBLIC_OPENBET_CHAIN_ID` |
| `NEXT_PUBLIC_OPENBET_MULTISIG_RESOLVER_ADDRESS` | Overrides `contracts.socialMultisigResolver` |
| `NEXT_PUBLIC_OPENBET_CHAINLINK_RESOLVER_ADDRESS` | Overrides `contracts.chainlinkPriceResolver` |
| `NEXT_PUBLIC_OPENBET_OPTIMISTIC_RESOLVER_ADDRESS` | Overrides `contracts.optimisticBondResolver` |
| `NEXT_PUBLIC_OPENBET_ORDER_ADDRESS` | Overrides `contracts.order` (`OpenBetOrder`) |
| `NEXT_PUBLIC_OPENBET_NATIVE_ROUTER_ADDRESS` | Overrides `contracts.nativeRouter` (`OpenBetNativeRouter`) |
| `NEXT_PUBLIC_RPC_URL_1` | Custom RPC endpoint for Ethereum Mainnet |
| `NEXT_PUBLIC_RPC_URL_8453` | Custom RPC endpoint for Base Mainnet |
| `NEXT_PUBLIC_RPC_URL_42161` | Custom RPC endpoint for Arbitrum One |
| `NEXT_PUBLIC_RPC_URL_10` | Custom RPC endpoint for OP Mainnet |
| `NEXT_PUBLIC_RPC_URL_84532` | Custom RPC endpoint for Base Sepolia |
| `NEXT_PUBLIC_RPC_URL_421614` | Custom RPC endpoint for Arbitrum Sepolia |
| `NEXT_PUBLIC_RPC_URL_11155420` | Custom RPC endpoint for OP Sepolia |
| `NEXT_PUBLIC_RPC_URL_11155111` | Custom RPC endpoint for Ethereum Sepolia |
| `NEXT_PUBLIC_RPC_URL_31337` | Custom RPC endpoint for local Anvil (defaults to `http://127.0.0.1:8545` in `.env.example`) |

Custom RPC variables are chain-keyed (`NEXT_PUBLIC_RPC_URL_<CHAIN_ID>`) and override the default transport for that chain without affecting contract address resolution.

Solana has an equivalent cluster-scoped hierarchy (`NEXT_PUBLIC_OPENBET_SOLANA_CLUSTER`, `NEXT_PUBLIC_OPENBET_SOLANA_PROGRAM_ID`, `NEXT_PUBLIC_SOLANA_RPC_URL_*`) backed by the `web/src/config/solana-deployments.json` registry; see [Section 6.6](#66-solana-frontend-configuration-hierarchy-next_public_openbet_solana_).

Address overrides should be valid 20-byte non-zero EIP-55 checksummed addresses. `localStorage` overrides are convenient during development but are not shared across users; production deployments must be synced into `web/src/config/deployments.json` and committed.

## 5. Static Export Hosting

`web/next.config.mjs` uses `output: "export"`, `trailingSlash: true`, and `images.unoptimized: true`. The production build is a pure static bundle in `web/out/`:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
npm --prefix web run typecheck
npm --prefix web run build
# Static output directory: web/out/
```

Any `NEXT_PUBLIC_*` environment variable (including `NEXT_PUBLIC_BASE_PATH` and optional overrides) is baked in at build time; rebuild after changing it.

### Vercel

- Import the repository and set the project root directory to `web`.
- Framework preset: Next.js (static export is detected from `output: "export"`).
- Build command: `npm run build`; output directory: `out`.
- Add any required `NEXT_PUBLIC_*` variables in Project Settings, then redeploy.

### Cloudflare Pages

- Connect the repository.
- Root directory: `web`; build command: `npm run build`; build output directory: `out`.
- Set `NEXT_PUBLIC_*` variables in the Pages project settings when needed.

### GitHub Pages

- Build with the repository subpath:
  ```bash
  NEXT_PUBLIC_BASE_PATH=/OpenBet npm --prefix web run build
  ```
- Publish the contents of `web/out/` to the `gh-pages` branch (or use an upload-pages-artifact workflow). The app will be served at `https://<user>.github.io/OpenBet/`.
- `web/public/.nojekyll` is already included and is copied into `web/out/.nojekyll`. Keep it: GitHub Pages otherwise ignores files/folders starting with `_`, breaking `_next/` assets.
- `NEXT_PUBLIC_BASE_PATH` sets both Next.js `basePath` and `assetPrefix`, so do not add a leading path rewrite elsewhere.

Because the export is fully static, there are no server-side API routes or runtime environment variables. Deployments, addresses, and RPC overrides must be resolved in the browser from the committed registry, build-time `NEXT_PUBLIC_*` values, or the runtime `localStorage` override drawer.

---

## 6. Solana Deployment & Dual-Stack Frontend Integration

OpenBet Solana v1 (`solana/programs/openbet-solana`) is a native, adminless, immutable Solana program that brings the same zero-fee `1v1 Core` and pari-mutuel `Pool` protocol to Solana. This section is the deployment and integration runbook; the full on-chain specification (PDA seeds, Borsh layouts, error codes, Pyth rules) lives in [`solana/SPEC.md`](solana/SPEC.md).

### 6.1 Architecture & invariants

- **Adminless & immutable**: no admin key, no pause switch, no protocol fee, no emergency withdrawal. A mainnet program MUST be finalized (`ProgramData.upgrade_authority_address == None`). Both `web/scripts/sync-solana-deployment.mjs` (hard-enforced for `mainnet-beta`) and the web app (live `BPFLoaderUpgradeable` `ProgramData` inspection) flag any non-null upgrade authority.
- **Classic SPL Token safety boundary**: every mint, source token account, PDA vault, and claim recipient must be owned by the Classic SPL Token Program (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`). Token-2022 accounts are rejected, structurally eliminating `TransferFee`, `PermanentDelegate`, `TransferHook` reentrancy, `Pausable`, `DefaultAccountState::Frozen`, and `ConfidentialTransfer`. Deposits use `TransferChecked` plus an exact vault balance delta assertion; payouts are pull-based (Checks-Effects-Interactions) and may route to any initialized Classic SPL token account of the market mint other than the vault itself.
- **SBF 4096-byte stack safety & pre-funded PDA DoS immunity**: large accounts are heap-boxed (`Box<T>`), and PDA initialization tops up only `rent_minimum.saturating_sub(current_lamports)`, so a 1-lamport pre-funding grief cannot brick any market, position, tally, or witness-set account.
- **Full `1..=32` M-of-N multisig inside `1232`-byte packets**: inline witness lists (`1..=16`) and reusable frozen `WitnessSetAccount`s (`1..=32`, built via `InitWitnessSet` + `AppendWitnesses` + `FreezeWitnessSet`) both fit the Solana packet limit. Smart-wallet / Squads / hardware-wallet flows are supported through sequential on-chain consent (`ApproveMutualResolveBet`) and multi-transaction witness voting (`VoteTallyAccount` + `RecordWitnessVotes`).
- **Pure-TypeScript zero-CVE SDK**: the frontend consumes the program through `web/src/solana/` (Base58, PDA derivation, compact-u16 legacy transactions, `Ed25519SigVerify` encoding, Borsh codecs, JSON-RPC, injected wallets). It has **no** `@solana/web3.js` dependency, avoiding `bigint-buffer` (`CVE-2025-3194`); `web/package.json` gains no new packages (`@noble/curves/ed25519` and `@noble/hashes/sha2` are already installed).

### 6.2 Prerequisites

- Agave CLI (`solana`, `solana-keygen`, `cargo build-sbf`) with the SBF toolchain installed.
- Node 22 LTS for the web app and the receipt sync:
  ```bash
  export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
  node --version # v22.x
  ```
- Optionally `npm --prefix web install` once, so `web/scripts/sync-solana-deployment.mjs` can resolve its shared JSON serializer dependency.

`solana/scripts/deploy-solana.sh` builds with `cargo build-sbf --manifest-path solana/programs/openbet-solana/Cargo.toml --no-default-features`. The `--no-default-features` flag is mandatory: it excludes the `test-oracle` feature (deterministic test `PythTest111...` oracle owner), which must never be enabled in a deployable artifact.

### 6.3 Local `solana-test-validator` playground

```bash
# Terminal 1 — disposable local validator
solana-test-validator --reset --rpc-port 8899

# Terminal 2 — build, deploy, verify, receipt, and sync in one step
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
solana config set --url http://127.0.0.1:8899
solana airdrop 100
solana/scripts/deploy-solana.sh --cluster localnet
```

What happens on `localnet`:

1. `cargo build-sbf ... --no-default-features` produces `solana/target/deploy/openbet_solana.so`.
2. If `solana/deploy-keys/openbet-localnet-keypair.json` does not exist, a disposable keypair is generated there. The shared default `solana/target/deploy/openbet_solana-keypair.json` is tolerated on `localnet` only.
3. `solana program deploy --output json` deploys the program (upgradeable by default; `--final` is optional on localnet).
4. JSON-RPC `getGenesisHash` (cryptographically checked against the official cluster genesis hash), `getAccountInfo` for the program account (`executable === true`) and its `ProgramData` account (authoritative `slot`, `upgradeAuthority`, `dataLen`), plus `solana program show <PROGRAM_ID> --output json` (Agave `lastDeploySlot` / `authority` / `dataLen` fallback) verify the deployment.
5. The SHA-256 of the deployed `.so` is computed and the confirmed receipt is written to `solana/target/deploy/receipt-localnet.json`.
6. `node web/scripts/sync-solana-deployment.mjs --receipt solana/target/deploy/receipt-localnet.json` validates the receipt and writes `deployments/solana-localnet.json` plus the `localnet` entry in `web/src/config/solana-deployments.json`.

Then run the frontend against localnet:

```bash
NEXT_PUBLIC_OPENBET_SOLANA_CLUSTER=localnet \
NEXT_PUBLIC_SOLANA_RPC_URL_LOCALNET=http://127.0.0.1:8899 \
npm --prefix web run dev
```

`localnet` manifests are disposable. `solana-test-validator --reset` wipes the chain, so re-run `deploy-solana.sh --cluster localnet` after every reset; do not commit localnet manifests unless you intentionally need a shared fixture.

Useful environment switches for local iteration: `SKIP_BUILD=true` (reuse an existing `.so`), `SKIP_SYNC=true` (write the receipt only), `RECEIPT_PATH=<path>` (override the receipt location), and `SOLANA_BIN` / `KEYGEN_BIN` / `CARGO_BIN` / `NODE_BIN` (alternate tool binaries).

### 6.4 Devnet and immutable `mainnet-beta` deployment

Create a **distinct cluster-specific keypair** for each cluster. `deploy-solana.sh` refuses the shared `solana/target/deploy/openbet_solana-keypair.json` (and anything else inside `solana/target/deploy/`) on `devnet` and `mainnet-beta`, so a `programId` can never be reused across clusters. Keep deploy keys out of the repository; prefer hardware wallets / offline custody for `mainnet-beta` (`solana-keygen new --no-bip39-passphrase -o solana/deploy-keys/openbet-mainnet-beta-keypair.json`).

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"

# --- Devnet ---
solana airdrop 5 --url https://api.devnet.solana.com
solana/scripts/deploy-solana.sh \
  --cluster devnet \
  --rpc-url https://api.devnet.solana.com

# --- Mainnet-beta: --final is mandatory ---
solana/scripts/deploy-solana.sh \
  --cluster mainnet-beta \
  --rpc-url https://<your-mainnet-rpc> \
  --final
```

`--final` passes `--final` to `solana program deploy`, which clears `ProgramData.upgrade_authority_address`. If a program was deployed without `--final` (only possible on `mainnet-beta` by explicitly setting `ALLOW_UPGRADEABLE_NON_MAINNET=true`, or on devnet/localnet), finalize it in place, refresh the local receipt from live on-chain state, and re-sync:

```bash
solana program set-upgrade-authority <PROGRAM_ID> --final --url <RPC_URL>
./solana/scripts/deploy-solana.sh --cluster mainnet-beta --refresh-receipt --rpc-url "$RPC_URL"
```

`--refresh-receipt` does not require `--program-keypair`, `cargo build-sbf`, or `solana program deploy`. It preserves `programId`, `deploymentSignature`, `binarySha256`, and `deployedAt` from the existing `RECEIPT_PATH` (optionally refreshing `binarySha256` from `--so`), queries `getGenesisHash` and `getAccountInfo` for the program and `ProgramData` accounts (using `solana program show` when the CLI is present, but not requiring it when the `ProgramData` RPC read succeeds), atomically rewrites the receipt with the fresh on-chain `slot`, `dataLen`, and `upgradeAuthority` (`null` once finalized), and invokes `sync-solana-deployment.mjs`. Re-running `node web/scripts/sync-solana-deployment.mjs --receipt ...` alone would fail because the local receipt file still holds the stale non-null `upgradeAuthority`.

`sync-solana-deployment.mjs` **refuses** to publish a `mainnet-beta` receipt whose `upgradeAuthority` is non-null (`Refusing to publish an upgradeable mainnet-beta program`). The deploy script writes the receipt and then invokes the sync; when the sync rejects an unfinalized mainnet program the script exits non-zero and prints the `set-upgrade-authority ... --final` + `./solana/scripts/deploy-solana.sh --cluster mainnet-beta --refresh-receipt --rpc-url "$RPC_URL"` remediation commands. `ALLOW_UPGRADEABLE_NON_MAINNET=true` never bypasses the sync invariant — it only lets the deployment transaction complete so the operator can finalize it afterwards.

Both `deploy-solana.sh` (immediately after `getGenesisHash`) and `sync-solana-deployment.mjs` (`parseSolanaDeploymentReceipt`) enforce cryptographic cluster genesis binding:

- `mainnet-beta` requires `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`.
- `devnet` requires `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`.
- `localnet` rejects either public cluster genesis hash so a mainnet/devnet RPC can never be mislabeled as `localnet`.

Review and commit both files produced by a successful sync:

- `deployments/solana-<cluster>.json` — canonical per-cluster manifest.
- `web/src/config/solana-deployments.json` — multi-cluster registry keyed by `localnet` | `devnet` | `mainnet-beta` (other clusters preserved).

#### Receipt → manifest handoff

```text
cargo build-sbf --no-default-features
  │
  ▼
solana program deploy --output json [--final]
  │
  ├─ JSON-RPC getGenesisHash (official cluster genesis binding)
  ├─ JSON-RPC getAccountInfo (Program + ProgramData: executable, slot, dataLen, upgradeAuthority)
  ├─ solana program show <PROGRAM_ID> --output json (Agave lastDeploySlot fallback)
  ├─ SHA-256 of solana/target/deploy/openbet_solana.so
  │
  ▼
solana/target/deploy/receipt-<cluster>.json
  { cluster, programId, deploymentSignature, slot, executable: true,
    dataLen, upgradeAuthority, genesisHash, binarySha256, deployedAt }
  │  (after finalizing: deploy-solana.sh --cluster mainnet-beta --refresh-receipt --rpc-url "$RPC_URL")
  ▼
node web/scripts/sync-solana-deployment.mjs --receipt <receipt>
  │
  ├─ validates the receipt (confirmed only; genesis bound to cluster; mainnet-beta must be immutable)
  ├─ rejects cross-cluster programId reuse
  ├─ rejects symlinked receipts/outputs/ancestors
  ├─ atomic lock (.sync-solana-deployment.lock) + dual temp-file commit + rollback
  │
  ├─ writes deployments/solana-<cluster>.json
  └─ merges web/src/config/solana-deployments.json
```

Never copy a `programId` from console logs: the receipt + sync path is the only supported writer for the Solana manifests.

### 6.5 Pyth `PriceUpdateV2` resolution semantics

Pyth markets resolve against the trusted receiver program `PYTH_SOLANA_RECEIVER_PROGRAM_ID = rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` (`solana/SPEC.md` §4). Under `cargo build-sbf --no-default-features` the deterministic test oracle owner is not compiled in.

- **Exact binary validation**: the oracle account owner must be the Pyth receiver, the account must be at least `133` bytes, the Anchor discriminator must equal `sha256("account:PriceUpdateV2")[..8]`, and **`data[40]` must equal `1` (`VerificationLevel::Full`)**. `0` (`Partial`) is rejected immediately — never resolve against a partially verified update.
- **Creation preflight**: `CreateBet` / `CreatePool` require a live `Full` `PriceUpdateV2` matching `feed_id` and `expected_expo`, with `price > 0`, `conf <= max_conf`, and `publish_time >= clock - max_staleness`. Honeypot markets with an impossible `expected_expo`, `max_conf = 0`, or a dead feed id fail at creation.
- **`ExpiryGte` / `ExpiryLte` unique crossing anchor**: resolution requires `prev_publish_time < expiry && expiry <= publish_time && publish_time <= expiry + max_staleness`. A single feed update can therefore anchor exactly one expiry; the outcome is `ExpiryGte ? (price >= target ? 1 : 2) : (price <= target ? 1 : 2)`.
- **`TouchGte` / `TouchLte`**: a touch claim requires `observation_start <= publish_time <= expiry` (`observation_start` is `locked_at` for Core and `betting_close_time` for Pool) and the touch condition (`price >= target` for `TouchGte`, `price <= target` for `TouchLte`). A no-touch claim is only valid at `clock >= expiry + touch_challenge_window`; `touch_challenge_window` must be at least 1 hour and `resolve_deadline >= expiry + touch_challenge_window` (size the resolve deadline with real submission margin — equality leaves zero buffer and a missed window forces a `VOID`).

The SDK mirrors these rules client-side so the UI can preflight markets and label feeds before asking for a signature:

- `decodePriceUpdateV2(data)` — decodes a `133`-byte `Full` update and throws on `Partial` / malformed data.
- `isValidExpiryCrossingAnchor({ prevPublishTime, publishTime, expiry, maxStaleness })`, `resolveExpiryOutcome(...)`, `isTouchConditionMet(...)`.
- `classifyPythFeed(feedIdHex)` — returns `{ verified, pair }` against the curated official universal feed ids:
  - `ETH / USD` — `0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace`
  - `BTC / USD` — `0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43`
  - `SOL / USD` — `0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d`
  Any other 32-byte feed id is valid on-chain but classified `{ verified: false, pair: null }`, so the UI can warn before a user commits funds to an uncurated feed.

Operator guidance for `resolveDeadline`: for `Expiry*` markets, cover at least one expected feed publication interval plus confirmation margin; for `Touch*` markets, always set `resolveDeadline` strictly greater than `expiry + touchChallengeWindow` by an operational margin.

### 6.6 Solana frontend configuration hierarchy (`NEXT_PUBLIC_OPENBET_SOLANA_*`)

The Solana program id is resolved per cluster with the exact same 4-tier precedence as the EVM contracts (highest first):

1. **`localStorage` runtime override drawer** — per-browser override (`programId`, optional `upgradeAuthority`) for local testing, staged program swaps, or incident hotfixes without rebuilding. Overrides are flagged as custom overrides (`source: "runtime-override"`, `isCustomOverride: true`).
2. **Cluster-scoped `NEXT_PUBLIC_OPENBET_SOLANA_*` environment variables** — applied **only when `NEXT_PUBLIC_OPENBET_SOLANA_CLUSTER` matches the active cluster**, so one build cannot leak a program id into another cluster:
   ```dotenv
   NEXT_PUBLIC_OPENBET_SOLANA_CLUSTER=devnet
   NEXT_PUBLIC_OPENBET_SOLANA_PROGRAM_ID=DT2fY4s3YqLpck2HsRCPkgirdB43xqmSyKEQo7EYjNDy
   ```
3. **Committed registry `web/src/config/solana-deployments.json`** — generated by `node web/scripts/sync-solana-deployment.mjs`; one entry per cluster with `programId`, `upgradeAuthority`, `dataLen`, `binarySha256`, `genesisHash`, and timestamps. This is the shared source of truth.
4. **Unconfigured** — no program id for the cluster: the UI cannot transact against Solana until the cluster is deployed and synced (or a runtime override is entered).

Reference variables (also in `web/.env.example`):

| Variable | Purpose |
| --- | --- |
| `NEXT_PUBLIC_OPENBET_SOLANA_CLUSTER` | Cluster that `NEXT_PUBLIC_OPENBET_SOLANA_PROGRAM_ID` applies to (`mainnet-beta`, `devnet`, or `localnet`) |
| `NEXT_PUBLIC_OPENBET_SOLANA_PROGRAM_ID` | Overrides the resolved program id when `NEXT_PUBLIC_OPENBET_SOLANA_CLUSTER` matches |
| `NEXT_PUBLIC_SOLANA_RPC_URL_MAINNET_BETA` | Custom RPC endpoint for `mainnet-beta` (defaults to `https://api.mainnet-beta.solana.com`) |
| `NEXT_PUBLIC_SOLANA_RPC_URL_DEVNET` | Custom RPC endpoint for `devnet` (defaults to `https://api.devnet.solana.com`) |
| `NEXT_PUBLIC_SOLANA_RPC_URL_LOCALNET` | Custom RPC endpoint for `localnet` (defaults to `http://127.0.0.1:8899`, preset in `.env.example`) |

Because `NEXT_PUBLIC_*` values are inlined into the static build, restart `npm --prefix web run dev` or rebuild after changing them. `getSolanaRpcUrl(cluster, env)` reads `NEXT_PUBLIC_SOLANA_RPC_URL_*` and falls back to the cluster default; RPC variables never influence program-id resolution.

Security gates applied before a Solana transaction is built:

- **Gate 1 — program id verification**: `verifySolanaProgram(cluster, programId, resolvedDeployment)` performs a case-sensitive Base58 comparison against the resolved program id and returns `"canonical"` (registry or cluster-matched env), `"custom-override"` (runtime override), or `"unverified-program"` (a URL-supplied `?program=<FakeDrainer>`, a wrong cluster, or a malformed key). Unverified programs must never be offered for signing.
- **Gate 2 — Pyth feed classification**: `classifyPythFeed(feedIdHex)` marks curated official feeds as verified and surfaces everything else as unverified.
- **Live immutability check**: `SolanaRpcClient.inspectProgramImmutability(programId)` reads the program account and, for `BPFLoaderUpgradeable` programs, the `ProgramData` account to report `{ exists, executable, programDataAddress, upgradeAuthority, isImmutable }`. A non-null `upgradeAuthority` on `mainnet-beta` is surfaced prominently in the UI even if a hand-edited manifest claims immutability.

### 6.7 Off-chain signatures, witness batching & transaction safety

- **Canonical printable UTF-8 envelopes** (`solana/SPEC.md` §3): `MutualResolve`, `PoolInvite`, and `WitnessVote` messages are formatted by `formatSolanaMutualResolveMessage`, `formatSolanaPoolInviteMessage`, and `formatSolanaWitnessVoteMessage` (no `\x00`, no trailing newline, `program`, `market`/`bet`/`pool`, and `slot` all bound). JSON tickets (`SolanaMutualSignatureTicket`, `SolanaPoolInviteTicket`, `SolanaWitnessVoteTicket`) are parsed strictly and verified with `verifySolanaOffchainSignature` (Ed25519 over the exact UTF-8 bytes; signatures accepted as 64-byte hex or Base58).
- **Self-contained `Ed25519SigVerify` batches**: `buildEd25519VerifyInstruction` writes every instruction index as `0xFFFF` and appends the shared message bytes once at the end of the instruction data, so witnesses sign identical bytes and offsets cannot be redirected into another instruction. `MAX_WITNESSES_PER_BATCH_TX = 4` and `chunkWitnessVotes` group votes into `<= 1232`-byte batches; `compileLegacyTransactionMessage` enforces the packet limit and throws `SolanaPacketTooLargeError` before anything is signed.
- **`PlaceBet` CAS idempotency & blockhash expiry**: `PlaceBet` carries `expected_user_total_before: Option<u64>`, compared on-chain against `PoolPositionAccount.total_stake`. `SolanaRpcClient.sendAndConfirmWithBlockhashExpiry` polls `getSignatureStatuses` and `getBlockHeight` until the transaction confirms or `lastValidBlockHeight` passes, and on expiry throws `SolanaBlockhashExpiredError` **without re-signing**. Callers must re-read `PoolPositionAccount.total_stake` (e.g. `client.getPoolPositionTotalStake(...)`) and rebuild `expected_user_total_before` before retrying, otherwise a stake that landed before the expiry could be counted twice.
- **Injected + Wallet Standard v1.0 support**: `web/src/solana/wallet.ts` detects `window.phantom.solana`, `window.solflare`, `window.backpack.solana`, and generic `window.solana`, plus genuine Wallet Standard v1.0 registrations (`wallet-standard:register-wallet`, `wallet-standard:app-ready`, and `navigator.wallets`). `SolanaProvider` subscribes reactively via `subscribeSolanaWallets`, and `Header` renders Wallet Standard badges alongside Phantom/Solflare mobile deep links. EVM uses wagmi EIP-6963 discovery (`multiInjectedProviderDiscovery: true`) with the injected fallback plus MetaMask/Coinbase/Rainbow mobile deep links.

### 6.8 Troubleshooting

| Symptom | Cause / remediation |
| --- | --- |
| `refusing to deploy to devnet with the shared default program keypair` | Pass `--program-keypair` pointing at a cluster-specific keypair (`solana/deploy-keys/openbet-<cluster>-keypair.json`), never `solana/target/deploy/openbet_solana-keypair.json`. |
| `--final is mandatory on mainnet-beta` | Re-run with `--final`. Only staged rollouts should set `ALLOW_UPGRADEABLE_NON_MAINNET=true`, and the receipt still cannot be synced until the program is finalized. |
| `Refusing to publish an upgradeable mainnet-beta program` | Run `solana program set-upgrade-authority <PROGRAM_ID> --final --url <RPC_URL>`, then `./solana/scripts/deploy-solana.sh --cluster mainnet-beta --refresh-receipt --rpc-url "$RPC_URL"` to rewrite the local receipt from live on-chain `ProgramData` (`upgradeAuthority: null`) and re-sync. Re-running `sync-solana-deployment.mjs --receipt` alone fails while the local receipt still holds the old non-null authority. |
| `mainnet-beta receipt genesisHash must equal 5eyk...` / `devnet receipt genesisHash must equal EtWTR...` / `localnet ... public cluster genesis hash` | `getGenesisHash` does not match the selected `--cluster`, or a public RPC is being used with `--cluster localnet`. Verify `--cluster` and `--rpc-url`; receipts are cryptographically bound to the official cluster genesis hash. |
| `Cross-cluster programId reuse forbidden` | A `programId` is already registered under another cluster. Generate a fresh cluster-specific keypair and deploy again. |
| `Script too large` / `SolanaPacketTooLargeError` | The transaction exceeds `1232` bytes. Reduce witness votes per batch (`MAX_WITNESSES_PER_BATCH_TX = 4`, `chunkWitnessVotes`), split consensus into multiple `RecordWitnessVotes` transactions, or free `PoolPositionAccount` / `VoteTallyAccount` rent with `CloseClaimedPosition` / `CloseVoteTally`. |
| `PriceUpdateV2 verification level is Partial` | The oracle account was not fully verified. Submit a fresh Pyth `PriceUpdateV2` with verification level `Full` (`data[40] == 1`). |
| `Blockhash expired before confirmation` | Do not blindly re-sign `PlaceBet`. Re-read `PoolPositionAccount.total_stake` with `getPoolPositionTotalStake`, rebuild `expected_user_total_before`, and re-submit. |

---

## 7. v1.1 OptimisticBondResolver, Companion Server & Permissionless Keeper

OpenBet v1.1 keeps the adminless, immutable v1 contracts and adds the optional
`OptimisticBondResolver` plus two Node 22 operational services that run
directly from `web/scripts/` (no TypeScript bundler required):

- `web/scripts/sync-deployment.mjs` — backward-compatible manifest sync that
  optionally records `contracts.optimisticBondResolver` and `samples.weth9`.
- `web/scripts/companion-server.mjs` — SQLite indexer, canonical terms store,
  and fully verified ticket relay.
- `web/scripts/keeper.mjs` — permissionless dual-stack settlement and timeout
  keeper.
- `web/scripts/lib/` — pure-ESM shared helpers (`cid.mjs`, `solana-wire.mjs`,
  `evm-abis.mjs`, `evm-resolvers.mjs`, `chainlink.mjs`, `rpc.mjs`).

Both services require Node 22 LTS with the built-in `node:sqlite` module
(`export PATH="/opt/homebrew/opt/node@22/bin:$PATH"`). Native scripts never
import TypeScript files from `web/src/`.

### 7.1 OptimisticBondResolver & manifest v1.1 fields

`OptimisticBondResolver` (`src/resolvers/OptimisticBondResolver.sol`) lets
anyone propose an outcome by posting an ERC-20 bond, opens a mandatory
challenge window, and escalates challenged proposals to an M-of-N arbiter
multisig (EOA or ERC-1271). EIP-712 typed data is bound to:

- domain `name: "OpenBetOptimisticBondResolver"`, `version: "1"`, `chainId`,
  `verifyingContract: <OptimisticBondResolver>`;
- primary type
  `ArbitrateDispute(address core,uint256 marketId,uint8 rulingOutcome,bool refundBothBonds)`.

`sync-deployment.mjs` remains compatible with v1.0 broadcasts. The four base
contracts (`OpenBetCore`, `OpenBetPool`, `SocialMultisigResolver`,
`ChainlinkPriceResolver`) are still required; when a confirmed
`CREATE`/`CREATE2` transaction for `OptimisticBondResolver` exists it is
validated with the same receipt/status/EIP-55 checks and written as
`contracts.optimisticBondResolver` in both `deployments/<chainId>.json` and
`web/src/config/deployments.json` (and preserved during registry
reconciliation). Local dev runs may also include `LocalDevWETH9`, recorded as
`samples.weth9`; malformed, zero, mismatched, or unconfirmed optional receipts
are rejected without writing manifests.

### 7.2 Companion server (`web/scripts/companion-server.mjs`)

Start a local companion bound to loopback by default:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
node web/scripts/companion-server.mjs \
  --host 127.0.0.1 \
  --port 8787 \
  --db ./companion.sqlite \
  --evm-rpc 8453=https://mainnet.base.org \
  --evm-deployment web/src/config/deployments.json \
  --solana-rpc mainnet-beta=https://api.mainnet-beta.solana.com \
  --solana-program mainnet-beta=<PROGRAM_ID> \
  --poll-ms 15000
```

Programmatic embedding (used by tests and the web E2E harness):

```js
const companion = createCompanionServer({
  port: 0,
  host: "127.0.0.1",
  dbPath: ":memory:",
  evmRpc: { 8453: "https://mainnet.base.org" },
  evmDeployment: { 8453: { contracts: { core, pool, optimisticBondResolver } } },
  solanaRpc: { "mainnet-beta": "https://api.mainnet-beta.solana.com" },
  solanaProgram: { "mainnet-beta": programId },
  pollMs: 0,
});
const port = await companion.start();
// companion.getPort(), companion.syncEvmOnce(chainId), companion.syncSolanaOnce(cluster, programId)
await companion.stop();
```

#### Security and reliability invariants

- **Loopback default**: binds `127.0.0.1` unless `--host` explicitly overrides.
- **SQLite durability**: opens `node:sqlite` `DatabaseSync` with
  `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 5000`, and
  `PRAGMA foreign_keys = ON`.
- **Credential redaction**: `GET /v1/health` and logs redact URL userinfo,
  query values, and token-like path segments via `redactRpcUrl`.
- **Write rate limiting & CORS**: per-IP token bucket (default 60 writes/min,
  configurable) returns `429`; `OPTIONS` preflight and CORS headers are
  returned for all API routes.
- **Hard body caps**: `PUT /v1/terms/:termsHash` streams at most `32,768` bytes
  (`413` above); `POST /v1/tickets` caps at `16,384` bytes (`413` above).
- **Never insert unverified tickets**: signature and membership checks run
  before the SQLite insert, so a bogus ERC-1271/Ed25519 ticket cannot squat a
  deduplication slot.

#### Endpoints

| Method & path | Behavior |
| --- | --- |
| `GET /v1/health` | Liveness, configured chain/cluster summaries, and redacted RPC URLs. |
| `PUT /v1/terms/:termsHash` | Accepts raw canonical JSON bytes or `{ "payload": "<base64url>" }`; sanitizes `TermsEnvelopeV1` (`v`, `title`, optional `description`, optional `outcomes[]`), re-serializes canonical JSON, verifies `keccak256(canonicalBytes).toLowerCase() === termsHash`, computes deterministic IPFS CIDv1 (`raw` + `sha2-256`, `bafkrei...`), stores the unpadded base64url payload/CID/raw JSON, returns `200 { ok: true, termsHash, payload, cidV1 }`. Mismatch/malformed input returns `400`. |
| `GET /v1/terms/:termsHash` | Returns `200 { ok: true, termsHash, payload, cidV1 }` or `404 { ok: false, error: "not_found" }`. |
| `POST /v1/tickets` | Verifies and stores any of the 8 ticket kinds below; returns `200 { ok: true, updated, replaced, ticket }`. Invalid/unverifiable tickets return `400`, unauthorized signers `403`, stale deadlines `409`, per-market overflow or rate limiting `429`. |
| `GET /v1/tickets` | Lists stored tickets (filters: `marketKey`, `ticketKind`, `signer`). |
| `GET /v1/markets` | Returns `{ ok, family, account, activePositions, pendingActions, claimablePayouts, reclaimableRent, markets }`. |
| `GET /v1/portfolio` | Returns `{ ok, family, account, activePositions, pendingActions, claimablePayouts, reclaimableRent }`. |

Supported ticket kinds:

- EVM: `evm-mutual-resolve`, `evm-pool-invite`, `evm-witness-vote`,
  `evm-optimistic-arbitrate`.
- Solana: `solana-mutual-resolve`, `solana-pool-invite`,
  `solana-witness-vote`, `solana-optimistic-arbitrate`.

Verification rules:

- **Case preservation**: EVM `0x...` addresses are validated and stored in
  canonical lowercase; Solana Base58 public keys are validated as exact 32-byte
  Base58 and never lowercased.
- **EVM**: recomputes the exact EIP-712 digest (`OpenBetCore`
  `MutualResolve`, `OpenBetPool` `PoolInvite`,
  `OpenBetSocialMultisigResolver` `WitnessVote`,
  `OpenBetOptimisticBondResolver` `ArbitrateDispute` including
  `refundBothBonds`). EOAs must produce a low-`s` 65-byte signature matching
  OpenZeppelin `ECDSA`; otherwise the signer must have bytecode and an
  `eth_call` to `IERC1271.isValidSignature(digest, sig)` must return exactly the
  32-byte raw magic value `0x1626ba7e` padded with 28 zero bytes (requires a
  configured EVM RPC).
- **Solana**: reconstructs the canonical printable UTF-8 message
  (`MutualResolve`, `PoolInvite`, `WitnessVote`, or the 7-line
  `OpenBetSolanaArbitrateVote v1`) and verifies Ed25519 over the exact bytes.
  `deadline`-bearing tickets reject expired deadlines against the wall clock.
- **Membership**: when a market is indexed or RPC is configured, signer
  membership is enforced (`maker`/`taker` for mutual resolution, `gateSigner`
  for pool invites, configured witnesses for witness votes, configured arbiters
  for optimistic arbitration) with `403 unauthorized_signer`.
- **Deduplication & renewal**: rows are unique on
  `(market_key, ticket_kind, signer_canonical, intent_key)` where `intent_key`
  is `${outcome ?? ""}:${refundBothBonds === undefined ? "" : refundBothBonds ? "1" : "0"}:${bettorCanonical ?? ""}`.
  A conflicting ticket replaces the stored one only when its deadline is `>=`
  the stored deadline (newer renewals replace; older tickets return `409
  stale_ticket`). Each `marketKey` is capped at 128 stored tickets; an existing
  signer/intent slot can still be renewed at the cap, while a new slot returns
  `429 market_ticket_cap_reached`.

#### Indexer semantics

- `syncEvmOnce(chainId)` reads live `nextBetId()`/`nextPoolId()`, replaces the
  chain snapshot atomically (pruning rows at or above the live next id after
  reorgs), reads authoritative `getBet`/`getPool`/`claimed`/
  `OptimisticBondResolver.getProposal` state and `BetPlaced` bettor addresses
  with `userTotalStake`/`userOutcomeStake`, and always overwrites position
  totals rather than accumulating event deltas (idempotent across repeated
  lookbacks).
- `syncSolanaOnce(cluster, programId)` fetches program accounts, decodes
  `BetAccount`, `PoolAccount`, `PoolPositionAccount`, `WitnessSetAccount`,
  `VoteTallyAccount`, `OptimisticStateAccount`, and `OptimisticTallyAccount`,
  and commits the full cluster/program snapshot in a single
  `BEGIN IMMEDIATE ... COMMIT` transaction. Rows missing from a successful full
  snapshot (closed positions, tallies, optimistic state/tally accounts) are
  deleted immediately so they disappear from `reclaimableRent`; a failed RPC
  scan aborts without deleting existing rows.
- `pendingActions` for both families includes markets whose
  `OptimisticBond`/`OptimisticBondResolver` proposal is either
  `(PROPOSED && now > challengeDeadline)` or `ARBITRATED` while the core/pool
  market is unresolved.

### 7.3 Permissionless keeper (`web/scripts/keeper.mjs`)

Run one simulated cycle (no key required; `--dry-run` guarantees no broadcast):

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
node web/scripts/keeper.mjs --once --dry-run \
  --lock-file "$TMPDIR/openbet-keeper.lock" \
  --evm-rpc 8453=https://mainnet.base.org \
  --evm-deployment web/src/config/deployments.json \
  --solana-rpc mainnet-beta=https://api.mainnet-beta.solana.com \
  --solana-program mainnet-beta=<PROGRAM_ID>
```

Loop mode for a cron/systemd worker:

```bash
node web/scripts/keeper.mjs --loop --interval-ms 15000 \
  --lock-file /var/run/openbet-keeper.lock ...
```

Programmatic entry point: `await runKeeperCycle(config)` where `config` accepts
`dryRun`, `lockFile`, `nowSec`/`now`, `maxRoundScan`, `evm`/`solana` chain
clusters (or `evmRpc`/`evmDeployment`/`solanaRpc`/`solanaProgram` maps),
`privateKey`/`solanaSecretKey`, and `fetchImpl`. `dryRun` is forced when no
private key is configured. Every decision has a deterministic `status` of
`ready`, `touch_scan_truncated`, `rpc_error`, or `not_ready`.

Keeper invariants:

- **Single-instance lockfile**: an atomic PID + token lock (default in the OS
  temporary directory; override with `--lock-file`) prevents overlapping runs
  from colliding on nonces. Release is token/inode compare-and-delete so a
  successor lock is never removed.
- **EVM simulation**: every ready action is simulated with `eth_call` before
  any broadcast; reverts return `not_ready` (`simulation_reverted`) and
  transport failures return `rpc_error`.
- **EVM actions**:
  - `OpenBetCore`: `triggerTimeoutVoid` when `LOCKED && now > resolveDeadline`;
    `resolve` for `ChainlinkPriceResolver` and `OptimisticBondResolver` while
    `now <= resolveDeadline`.
  - `OpenBetPool`: `voidUnmatchedPool` when `OPEN && now >= bettingCloseTime &&
    activeOutcomesCount < 2`; `triggerTimeoutVoid` when `OPEN && now >
    resolveDeadline`; `resolve` for Chainlink and optimistic proposals.
  - Optimistic settlement runs for both unchallenged `PROPOSED` proposals past
    `challengeDeadline` and `ARBITRATED` proposals (passing the resolved
    outcome).
  - Chainlink `EXPIRY_*` finds the unique crossing anchor and adjacent
    successor round (including cross-phase `(phase+1, 1)` successors).
    Chainlink `TOUCH_*` settles an immediate touch proof when a round in
    `[observationStart, expiry]` meets the condition; a `no-touch` proof is
    emitted **only** after a complete round scan from latest back past
    `observationStart` proves no touch. Truncated scans
    (`touch_scan_truncated`) and RPC errors (`rpc_error`) never broadcast
    `no-touch`.
- **Solana actions**:
  - `VoidUnmatchedPool`, `TriggerTimeoutVoidBet`, `TriggerTimeoutVoidPool`.
  - `OptimisticBond`: settles `ResolveBet`/`ResolvePool` with
    `outcome_or_flag` equal to `proposed_outcome` (past
    `challenge_deadline`) or `final_outcome` (`Arbitrated`).
  - `PythPrice`: discovers matching `Full` `PriceUpdateV2` accounts
    (discriminator + `data[40] == 1` + feed id/expo/conf bounds). Expiry modes
    submit the unique crossing anchor; touch modes submit an immediate touch
    proof (`outcome_or_flag = 1`), and for `Touch*` no-touch after
    `expiry + touch_challenge_window` submit `outcome_or_flag = 0` only when
    explicit historical coverage over `[observation_start, expiry]` confirms
    not-found (incomplete coverage returns `touch_scan_truncated`; failed scans
    return `rpc_error`). When no on-chain expiry anchor matches and Hermes is
    configured, the keeper reports `hermes_update_available_needs_post` so an
    operator/relayer can post the fresh update.
  - Keeper instructions are compiled as legacy Solana packets
    (`<= 1232` bytes) and sent through standard JSON-RPC when a fee-payer key is
    configured.

### 7.4 Environment variables

Operator scripts accept CLI flags with environment fallbacks; secrets should
never be committed to `deployments/*.json` or `web/src/config/*.json`.

| Variable | Used by | Purpose |
| --- | --- | --- |
| `OPENBET_COMPANION_PORT` | `companion-server.mjs` | Default listen port (CLI default `8787`; programmatic factory defaults to port `0`). |
| `OPENBET_COMPANION_HOST` | `companion-server.mjs` | Default bind host (default `127.0.0.1`). |
| `OPENBET_COMPANION_DB` | `companion-server.mjs` | Default SQLite path (default `:memory:`). |
| `OPENBET_COMPANION_POLL_MS` | `companion-server.mjs` | Default indexer poll interval in ms (default `15000`, `0` disables). |
| `OPENBET_COMPANION_WRITE_RATE_LIMIT` | `companion-server.mjs` | Per-IP write budget per minute (default `60`). |
| `OPENBET_COMPANION_MAX_TICKETS_PER_MARKET` | `companion-server.mjs` | Per-market stored ticket cap (default `128`). |
| `OPENBET_VAPID_PUBLIC_KEY` | `companion-server.mjs` | Optional VAPID P-256 public key (base64url); enables Web Push together with private key and subject (see Section 9.2). |
| `OPENBET_VAPID_PRIVATE_KEY` | `companion-server.mjs` | Optional VAPID P-256 private key (base64url, keep secret). |
| `OPENBET_VAPID_SUBJECT` | `companion-server.mjs` | `mailto:` or `https:` contact URI presented in VAPID headers. |
| `OPENBET_WEB_URL` | `companion-server.mjs` | Public frontend base URL (including `NEXT_PUBLIC_BASE_PATH`) used to build push notification links. |
| `KEEPER_DRY_RUN` | `keeper.mjs` | Set `true`/`1` to force simulation-only cycles. |
| `KEEPER_INTERVAL_MS` | `keeper.mjs` | Default `--loop` interval in ms (default `15000`). |
| `KEEPER_LOCK_FILE` | `keeper.mjs` | Default single-instance lockfile path. |
| `KEEPER_PRIVATE_KEY` | `keeper.mjs` | EVM fee-payer/broadcast key (omit to remain dry-run). |
| `KEEPER_SOLANA_SECRET_KEY` | `keeper.mjs` | Solana fee-payer key (32-byte seed or 64-byte keypair; omit to remain dry-run). |
| `PYTH_HERMES_URL` | `keeper.mjs` | Optional Pyth Hermes v2 base URL used to report `hermes_update_available_needs_post` when no on-chain `PriceUpdateV2` matches. |
| `NEXT_PUBLIC_*` | web frontend only | Build-time frontend configuration (see Sections 4 and 6.6); companion/keeper read RPC/deployment config from CLI flags, config files, or programmatic options instead. |

---

## 8. v1.2 Architecture Upgrades

OpenBet v1.2 keeps the adminless, immutable v1/v1.1 contracts and adds the following dual-stack capabilities:

### 8.1 EVM `OpenBetOrder` and `OpenBetNativeRouter`

- **`OpenBetOrder`** (`contracts.order`): partially fillable fixed-odds escrow. Multiple independent fillers add `OrderFill` positions; each fill matches `floor(fillAmount * totalMakerStake / totalTakerStake)` of maker stake additively, so there is zero rounding dust and no division at claim time. Supports optional EIP-712 `OrderInvite` gates, `withdrawUnmatched`, `cancelOrder`, permissionless `voidUnmatchedOrder` after `fillCloseTime`, `triggerTimeoutVoid`, resolver-gated `resolve`, and pull-payment `claim` for the maker and each filler. Manifest field: `contracts.order`; env override: `NEXT_PUBLIC_OPENBET_ORDER_ADDRESS`.
- **`OpenBetNativeRouter`** (`contracts.nativeRouter`): deployed at the predicted nonce `[+6]` address and committed in every target constructor (no admin setter). It offers single-transaction native ETH deposits (`createBetWithEth`, `acceptBetWithEth`, `placeBetWithEth`, `createOrderWithEth`, `fillOrderWithEth`, `proposeOutcomeWithEth`) that wrap `msg.value` into `WETH9` and forward the exact stake, dynamic EIP-2612 permit deposits (`*WithPermit`) that validate `permit.value == exactStake` without arbitrary approval targets, and single-transaction native ETH unwrap claims/refunds. Direct ETH transfers to the router revert unless sent by `WETH9`. Manifest field: `contracts.nativeRouter`; env override: `NEXT_PUBLIC_OPENBET_NATIVE_ROUTER_ADDRESS`.
- The web Settings modal exposes `order` and `nativeRouter` in the runtime override drawer and bytecode status rows alongside the existing contracts.

### 8.2 Solana partial-fill Orders and 9-byte `OBCLOSED` tombstones

- **`OrderAccount` / `OrderFillAccount` (`Tags 29..=38`)**: mirrors the EVM fixed-odds partial-fill model with per-order vaults, additive per-fill matching, `OrderInvite` gates, unmatched withdrawal, cancel/void/timeout paths, maker/filler claims, and witness/optimistic resolution for `market_kind = 3` (`"order"`). See `solana/SPEC.md` §1.7 and instruction tags 29..=38.
- **Anti-resurrection 9-byte `OBCLOSED` tombstone rent reclamation (`Tags 25, 27, 28, 37, 38`)**: once a Core/Pool/Order market is terminal and fully settled (all payouts claimed, unmatched withdrawn, optimistic state closed with bonds settled), `CloseBet` (Tag 27), `ClosePool` (Tag 28), or `CloseOrder` (Tag 37) sweeps residual vault dust, closes the SPL vault, and shrinks the main market PDA to a permanent 9-byte program-owned tombstone (`*b"OBCLOSED"` + kind byte `1/2/3`), refunding excess lamports. The non-empty program-owned PDA permanently blocks re-initialization. Unclosed child accounts (`CloseClaimedPosition` Tag 18, `CloseVoteTally` Tag 19, `CloseOptimisticTally` Tag 26, `CloseOrderFill` Tag 38) remain closable in any order and the detail UI renders a tombstoned view with child rent-reclaim actions.

### 8.3 Companion multi-RPC failover, reorg rollback, Solana WS indexer, SSE, and OG PNG

- **Multi-RPC failover**: `web/scripts/companion/rpc-pool.mjs` pools multiple endpoints per chain/cluster with automatic failover, endpoint cooldowns, and per-pool health counters exposed via `/v1/health` (`rpcHealth`). Configure with `--evm-rpc` / fallback flags or `--solana-rpc` / `--solana-ws-url`.
- **Block-pinned EVM indexer + reorg rollback**: `web/scripts/companion/evm-indexer.mjs` records block hashes, detects reorgs against the stored cursor, walks back to a common ancestor, and rolls back indexed rows before re-indexing, covering `OpenBetCore`, `OpenBetPool`, and `OpenBetOrder`.
- **Solana hybrid indexer**: `web/scripts/companion/solana-indexer.mjs` performs a cold-start `getProgramAccounts` snapshot and maintains incremental account updates via Solana WebSocket subscriptions when `--solana-ws-url` (or `SOLANA_WS_URL_*`) is configured.
- **`/v1/events` SSE**: `web/scripts/companion/sse-hub.mjs` serves `GET /v1/events` with `text/event-stream`, emits `event: connected` immediately plus live `terms.published`, `market.updated`, `proposal.updated`, and `ticket.published` events with market/terms/cluster filters and heartbeat comments.
- **`/v1/og.png` raster social cards**: `GET /v1/og.png?...` (and `GET /v1/og.svg`) renders a 1200x630 social preview card server-side with rate limiting, invite-secret stripping, XSS-safe text/value escaping, and `nosniff` headers. `ShareLinkCard` in the web UI links the sanitized companion preview URL.

### 8.4 Keeper gas ceilings, Solana `ComputeBudget`, and observability

- **EVM EIP-1559 fee control**: every broadcast computes `maxPriorityFeePerGas` (base fee/gas-price floor, urgent multiplier) and `maxFeePerGas` and enforces a configurable gas ceiling; transactions above the ceiling are skipped (`gas_ceiling_exceeded`) instead of broadcast.
- **Solana `ComputeBudget` priority fees**: keeper transaction assembly optionally prepends `SetComputeUnitLimit` and `SetComputeUnitPrice` instructions with configurable default/min/max micro-lamports per compute unit.
- **`/health` and `/metrics`**: launching the keeper with `--metrics-port` exposes a loopback HTTP server with JSON `/health` and Prometheus-format `/metrics` (RPC failovers, cycles, broadcasts, errors).

### 8.5 Web pre-hydration family init, code splitting, and wallet discovery

- **Pre-hydration family init**: `web/src/app/layout.tsx` runs a synchronous inline `<head>` script that derives the initial chain family from URL deep-link parameters + `localStorage["openbet.family.v1"]` and sets `document.documentElement.dataset.openbetFamily` before first paint. `SolanaProvider` keeps its initial `useState("evm")` deterministic for React 19 hydration safety, then syncs persisted/URL family on mount and updates the dataset attribute whenever `chainFamily` changes.
- **`next/dynamic` view splitting**: `MarketRouter` lazy-loads all 16 EVM/Solana view components (including `OrderDesk`/`OrderDetail` and `SolanaOrderDesk`/`SolanaOrderDetail`) with a monochrome loading Card, and `Header` lazy-loads `ContractSettingsModal` only when opened.
- **Wallet discovery & deep links**: wagmi enables `multiInjectedProviderDiscovery: true` for EIP-6963 multi-injected wallets while retaining the `injected({ shimDisconnect: true })` fallback; the Solana provider subscribes to Wallet Standard v1.0 registrations. The Header wallet menus list all discovered connectors/wallets with Wallet Standard badges and surface validated mobile deep-link launchers (MetaMask, Coinbase Wallet, Rainbow, Phantom, Solflare) when no extension is detected or on mobile.

### 8.6 Formal verification: `OrderTombstone.tla`

`formal/OrderTombstone.tla` + `formal/OrderTombstone.cfg` model the v1.2 fixed-odds partial-fill Order lifecycle (`OpenBetOrder` / Solana `OrderAccount`) with two independent fillers, additive matched slices, optimistic proposal states, and the 9-byte `OBCLOSED` tombstone / SPL vault closure. `formal/verify-statechart.mjs` exhaustively enumerates the coupled `OptimisticEscrow` + `OrderTombstone` state spaces, checks safety invariants, runs negative mutation self-tests (F, G, H), and verifies universal rent recovery (`AG EF AllAccountsReclaimed`) and absence of deadlocks:

```bash
node formal/verify-statechart.mjs --check
```

---

## 9. Installable PWA & Optional Web Push Notifications

The static frontend ships as an installable Progressive Web App (PWA) with an offline app shell and optional per-market Web Push notifications dispatched by the Companion server. Both features are additive and preserve the static, adminless deployment model.

### 9.1 Progressive Web App (PWA) hosting & caching

`npm --prefix web run build` runs `next build && node scripts/build-sw.mjs`, writing `web/out/sw.js` alongside the relative `web/out/manifest.webmanifest` and icon set (`web/out/icons/`).

- **HTTPS requirement**: Browsers only register service workers and offer PWA installation in a secure context (`https://`, or `http://localhost` / `http://127.0.0.1` for local testing). Plain HTTP deployments continue to work as a normal web app without service worker caching or push notifications. Local dev servers (`npm --prefix web run dev`) never register the service worker so HMR stays cache-free.
- **Subpath deployments (`NEXT_PUBLIC_BASE_PATH`)**: Both `manifest.webmanifest` (`id`, `start_url`, `scope`, icons, and shortcuts) and `sw.js` resolve every asset against the manifest URL / `self.registration.scope`. Rebuilding with `NEXT_PUBLIC_BASE_PATH=/OpenBet npm --prefix web run build` scopes the worker to `/OpenBet/` and rewrites HTML `<link>` tags automatically without extra server rewrites.
- **Caching & update behaviour**:
  - **Precache**: `index.html`, `404.html`, `manifest.webmanifest`, icons, and all `_next/static/**` files (excluding `.map` and `.LICENSE.txt`) are precached under a deterministic content-hashed cache name (`openbet-precache-<version>`). Old `openbet-*` caches are purged on `activate`.
  - **Navigations**: network-first, falling back to the cached shell (`index.html`, ignoring the query string) when offline so bookmarked or deep-linked market views still load the shell.
  - **Immutable assets**: `_next/static/*` is served cache-first; shell assets use network-with-cache-fallback.
  - **Strict bypass**: all non-`GET` requests, cross-origin requests (EVM/Solana RPCs, Companion API, block explorers, wallets), and out-of-scope same-origin paths bypass the service worker completely and are never cached.
  - **User-controlled updates**: a new service worker waits until the user confirms the in-app update banner, which posts `{ type: "SKIP_WAITING" }` and reloads cleanly—never interrupting an in-progress wallet signature or form.
- **Verifying installability**:
  1. Build and serve `web/out/` over HTTPS (or `http://127.0.0.1`).
  2. Open Chrome/Edge DevTools → **Application → Manifest** and confirm `manifest.webmanifest` loads with `display: standalone`, valid `192x192`, `512x512`, and `maskable` icons, and no installability warnings.
  3. Under **Application → Service Workers**, confirm `sw.js` is activated and controlling the scope (`/` or `<NEXT_PUBLIC_BASE_PATH>/`), then toggle **Offline** and reload to verify the offline banner and cached shell.
  4. Automated verification: run `npx --prefix web playwright test e2e/pwa.spec.ts`.

### 9.2 Optional Companion Web Push (VAPID)

Market detail views (EVM and Solana Core, Pool, and Order) include a **Notify me** toggle (`NotifyBell`) that subscribes the browser to Companion lifecycle notifications (accepted, filled, pool activity, expiry reached, resolve deadline within one hour, resolved, voided, cancelled).

Web Push is **disabled by default** (`GET /v1/push/config` returns `{ "enabled": false, "publicKey": null }`, and subscribe/unsubscribe return `503`) until all three VAPID variables are configured.

#### Generate VAPID keys

```bash
npx --prefix web web-push generate-vapid-keys
```

Store the generated private key as a server secret—never commit it to Git or expose it in `NEXT_PUBLIC_*` variables.

#### Companion environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `OPENBET_VAPID_PUBLIC_KEY` | Yes (to enable) | Base64url uncompressed P-256 public key served by `GET /v1/push/config`. |
| `OPENBET_VAPID_PRIVATE_KEY` | Yes (to enable) | Base64url 32-byte P-256 private key used by the Companion to sign VAPID JWTs. |
| `OPENBET_VAPID_SUBJECT` | Yes (to enable) | `mailto:` or `https:` contact URI identifying the Companion operator to push services. |
| `OPENBET_WEB_URL` | Recommended | Public frontend URL including any `NEXT_PUBLIC_BASE_PATH` (e.g. `https://openbet.example` or `https://<user>.github.io/OpenBet`), used to build deep links opened when a user taps a notification. |

Example launch:

```bash
export OPENBET_VAPID_PUBLIC_KEY="<public-key>"
export OPENBET_VAPID_PRIVATE_KEY="<private-key>"
export OPENBET_VAPID_SUBJECT="mailto:ops@example.com"
export OPENBET_WEB_URL="https://openbet.example"

node web/scripts/companion-server.mjs \
  --host 127.0.0.1 \
  --port 8787 \
  --db ./companion.sqlite \
  --evm-rpc 8453=https://mainnet.base.org \
  --evm-deployment web/src/config/deployments.json
```

#### Privacy, security, and platform notes

- **Minimal stored metadata**: The Companion SQLite tables (`push_subscriptions`, `push_watches`, `push_deliveries`) store only the browser push endpoint, its `p256dh`/`auth` encryption keys, the user's UI locale, and the watched market references. No wallet addresses, balances, signatures, or identities are required or stored.
- **SSRF & scope guards**: `POST /v1/push/subscribe` accepts only `https://` endpoints on standard browser push service hosts (`fcm.googleapis.com`, `*.push.services.mozilla.com`, `*.push.apple.com`, `*.notify.windows.com`) with no userinfo or non-443 ports, and `sw.js` rejects any out-of-scope or cross-origin notification click URL.
- **iOS / iPadOS 16.4+ requirement**: Apple restricts Web Push to Home Screen web apps. On iPhone and iPad, users must first install OpenBet via Safari's **Share → Add to Home Screen** flow and open the installed app before turning on notifications; the UI surfaces this guidance automatically when opened in a regular Safari tab.
