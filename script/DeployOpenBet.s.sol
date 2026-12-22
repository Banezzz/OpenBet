// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";

import {OpenBetCore} from "../src/OpenBetCore.sol";
import {OpenBetPool} from "../src/OpenBetPool.sol";
import {SocialMultisigResolver} from "../src/resolvers/SocialMultisigResolver.sol";
import {ChainlinkPriceResolver} from "../src/resolvers/ChainlinkPriceResolver.sol";
import {OptimisticBondResolver} from "../src/resolvers/OptimisticBondResolver.sol";
import {AggregatorV3Interface} from "../src/interfaces/AggregatorV3Interface.sol";

/// @title DeployOpenBet
/// @notice Deploys the five stateless OpenBet contracts and resolves the L2 sequencer uptime feed.
/// @dev Never writes files (no filesystem-write cheatcodes) so simulations and tests cannot mutate
///      committed deployment artifacts. Broadcast output is turned into manifests by
///      `web/scripts/sync-deployment.mjs`.
contract DeployOpenBet is Script {
    struct DeploymentResult {
        uint256 chainId;
        address core;
        address pool;
        address socialMultisigResolver;
        address chainlinkPriceResolver;
        address optimisticBondResolver;
        address sequencerUptimeFeed;
    }

    error UnknownChainRequiresExplicitSequencerConfig(uint256 chainId);
    error InvalidSequencerFeedContract(address feed);
    error SequencerFeedCallFailed(address feed);

    // Official Chainlink L2 Sequencer Uptime Feed addresses.
    address internal constant BASE_MAINNET_SEQUENCER_FEED = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;
    address internal constant ARBITRUM_ONE_SEQUENCER_FEED = 0xFdB631F5EE196F0ed6FAa767959853A9F217697D;
    address internal constant OP_MAINNET_SEQUENCER_FEED = 0x371EAD81c9102C9BF4874A9075FFFf170F2Ee389;

    /// @notice Resolves the sequencer uptime feed for `chainId`.
    /// @dev Precedence: explicit `SEQUENCER_UPTIME_FEED` override (non-empty string),
    ///      `ALLOW_ZERO_SEQUENCER_FEED=true`, official L2 defaults, known networks without a
    ///      sequencer feed, then fail-closed revert for any unknown chain.
    function resolveSequencerFeed(uint256 chainId) public view returns (address) {
        string memory rawOverride = vm.envOr("SEQUENCER_UPTIME_FEED", string(""));
        if (bytes(rawOverride).length > 0) {
            // parseAddress avoids vm.envAddress reverting on an empty .env placeholder.
            return vm.parseAddress(rawOverride);
        }

        if (vm.envOr("ALLOW_ZERO_SEQUENCER_FEED", false)) {
            return address(0);
        }

        if (chainId == 8453) {
            return BASE_MAINNET_SEQUENCER_FEED;
        }
        if (chainId == 42161) {
            return ARBITRUM_ONE_SEQUENCER_FEED;
        }
        if (chainId == 10) {
            return OP_MAINNET_SEQUENCER_FEED;
        }

        // Known networks that do not have a Chainlink L2 Sequencer Uptime Feed.
        if (
            chainId == 1 // Ethereum Mainnet
                || chainId == 11155111 // Ethereum Sepolia
                || chainId == 84532 // Base Sepolia
                || chainId == 421614 // Arbitrum Sepolia
                || chainId == 11155420 // OP Sepolia
                || chainId == 31337 // Local Anvil
        ) {
            return address(0);
        }

        // Unknown chains fail closed so a new L2 cannot silently ship without sequencer grace protection.
        revert UnknownChainRequiresExplicitSequencerConfig(chainId);
    }

    /// @notice Deploys all OpenBet contracts using `sequencerFeed` for `ChainlinkPriceResolver`.
    /// @dev Call inside `vm.startBroadcast()` / `vm.stopBroadcast()` in scripts, or directly in tests.
    function deployWithFeed(address sequencerFeed) public returns (DeploymentResult memory res) {
        _assertSequencerFeedHealthy(sequencerFeed);

        OpenBetCore core = new OpenBetCore();
        OpenBetPool pool = new OpenBetPool();
        SocialMultisigResolver socialMultisigResolver = new SocialMultisigResolver();
        ChainlinkPriceResolver chainlinkPriceResolver = new ChainlinkPriceResolver(sequencerFeed);
        OptimisticBondResolver optimisticBondResolver = new OptimisticBondResolver();

        res = DeploymentResult({
            chainId: block.chainid,
            core: address(core),
            pool: address(pool),
            socialMultisigResolver: address(socialMultisigResolver),
            chainlinkPriceResolver: address(chainlinkPriceResolver),
            optimisticBondResolver: address(optimisticBondResolver),
            sequencerUptimeFeed: sequencerFeed
        });
    }

    function run() external virtual returns (DeploymentResult memory res) {
        address sequencerFeed = resolveSequencerFeed(block.chainid);

        vm.startBroadcast();
        res = deployWithFeed(sequencerFeed);
        vm.stopBroadcast();

        _logDeployment(res);
    }

    /// @dev Fails fast before deploying an immutable ChainlinkPriceResolver that would point at
    ///      an EOA, a feed that reverts / has never started, or a non-sequencer feed (such as a
    ///      price feed whose `answer` is outside the Chainlink sequencer status domain {0, 1}).
    function _assertSequencerFeedHealthy(address feed) internal view {
        if (feed == address(0)) return;
        if (vm.envOr("SKIP_SEQUENCER_PREFLIGHT", false)) return;

        if (feed.code.length == 0) revert InvalidSequencerFeedContract(feed);

        // Solidity does not catch ABI decoding failures inside `try`, so reject malformed or
        // empty return data before calling the typed interface.
        (bool ok, bytes memory returnData) = feed.staticcall(abi.encodeCall(AggregatorV3Interface.latestRoundData, ()));
        if (!ok || returnData.length < 160) revert SequencerFeedCallFailed(feed);

        try AggregatorV3Interface(feed).latestRoundData() returns (
            uint80, int256 answer, uint256 startedAt, uint256, uint80
        ) {
            // L2 sequencer uptime feeds only report 0 (up) or 1 (down). Rejecting other
            // answers prevents accidentally wiring a price feed (e.g. ETH/USD 3000e8) that
            // would permanently revert resolution with SequencerDown().
            if (startedAt == 0 || (answer != 0 && answer != 1)) revert SequencerFeedCallFailed(feed);
        } catch {
            revert SequencerFeedCallFailed(feed);
        }
    }

    function _logDeployment(DeploymentResult memory res) internal pure {
        console2.log("OpenBet deployment complete");
        console2.log("  chainId:", res.chainId);
        console2.log("  OpenBetCore:", res.core);
        console2.log("  OpenBetPool:", res.pool);
        console2.log("  SocialMultisigResolver:", res.socialMultisigResolver);
        console2.log("  ChainlinkPriceResolver:", res.chainlinkPriceResolver);
        console2.log("  OptimisticBondResolver:", res.optimisticBondResolver);
        console2.log("  SequencerUptimeFeed:", res.sequencerUptimeFeed);
    }
}
