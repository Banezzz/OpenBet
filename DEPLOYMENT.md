# OpenBet Deployment & Integration Guide

This guide covers the full deployment handoff for OpenBet v1: deploying the four immutable contracts with Foundry, syncing confirmed on-chain addresses into `deployments/<chainId>.json` and the frontend registry, running a local Anvil playground, and hosting the static-export frontend.

## 1. Architecture & Contract-to-Frontend Handoff

OpenBet has no admin, no proxy, and no privileged deployment script writes. All deploy scripts are deterministic broadcast scripts:

- `script/DeployOpenBet.s.sol` resolves the chain's L2 sequencer uptime feed and deploys:
  - `OpenBetCore`
  - `OpenBetPool`
  - `SocialMultisigResolver`
  - `ChainlinkPriceResolver` (constructed with the resolved sequencer uptime feed)
- `script/LocalDevMocks.sol` contains `LocalDevERC20` and `LocalDevAggregatorV3`.
- `script/DeployLocalDev.s.sol` deploys the four OpenBet contracts (with `sequencerFeed = address(0)`) plus `mUSDC`, `mWETH`, and a local `ETH / USD` price feed for one-command Anvil testing.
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
| `SocialMultisigResolver` | Stateless M-of-N EIP-712 witness resolver |
| `ChainlinkPriceResolver` | Stateless price resolver with `SEQUENCER_UPTIME_FEED == address(0)` on local Anvil |
| `LocalDevERC20("Mock USD Coin", "mUSDC", 6)` | `100,000 mUSDC` minted to `msg.sender` (the broadcasting account); open `mint(address,uint256)` |
| `LocalDevERC20("Mock Wrapped Ether", "mWETH", 18)` | `100 mWETH` minted to `msg.sender`; open `mint(address,uint256)` |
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

- `deployments/31337.json` — canonical per-chain manifest including `contracts` and local `samples` (`usdc`, `weth`, `ethUsdFeed`).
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
