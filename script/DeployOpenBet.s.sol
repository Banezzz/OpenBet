// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {VmSafe} from "forge-std/Vm.sol";

import {OpenBetCore} from "../src/OpenBetCore.sol";
import {OpenBetPool} from "../src/OpenBetPool.sol";
import {OpenBetOrder} from "../src/OpenBetOrder.sol";
import {OpenBetNativeRouter} from "../src/OpenBetNativeRouter.sol";
import {SocialMultisigResolver} from "../src/resolvers/SocialMultisigResolver.sol";
import {ChainlinkPriceResolver} from "../src/resolvers/ChainlinkPriceResolver.sol";
import {OptimisticBondResolver} from "../src/resolvers/OptimisticBondResolver.sol";
import {AggregatorV3Interface} from "../src/interfaces/AggregatorV3Interface.sol";

/// @title DeployOpenBet
/// @notice Deploys the five stateless OpenBet contracts, wires the immutable {WETH, USDC, USDT}
///         collateral allowlist, and resolves the L2 sequencer uptime feed.
/// @dev Never writes files (no filesystem-write cheatcodes) so simulations and tests cannot mutate
///      committed deployment artifacts. Broadcast output is turned into manifests by
///      `web/scripts/sync-deployment.mjs`.
contract DeployOpenBet is Script {
    struct SupportedTokens {
        address weth;
        address usdc;
        address usdt;
    }

    struct DeploymentResult {
        uint256 chainId;
        address core;
        address pool;
        address order;
        address nativeRouter;
        address socialMultisigResolver;
        address chainlinkPriceResolver;
        address optimisticBondResolver;
        address sequencerUptimeFeed;
        address weth;
        address usdc;
        address usdt;
    }

    error UnknownChainRequiresExplicitSequencerConfig(uint256 chainId);
    error UnknownChainRequiresExplicitTokenConfig(uint256 chainId);
    error InvalidSequencerFeedContract(address feed);
    error SequencerFeedCallFailed(address feed);

    // Official Chainlink L2 Sequencer Uptime Feed addresses.
    address internal constant BASE_MAINNET_SEQUENCER_FEED = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;
    address internal constant ARBITRUM_ONE_SEQUENCER_FEED = 0xFdB631F5EE196F0ed6FAa767959853A9F217697D;
    address internal constant OP_MAINNET_SEQUENCER_FEED = 0x371EAD81c9102C9BF4874A9075FFFf170F2Ee389;

    // Canonical WETH9 / USDC / USDT addresses per supported EVM chain.
    address internal constant ETH_MAINNET_WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant ETH_MAINNET_USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address internal constant ETH_MAINNET_USDT = 0xdAC17F958D2ee523a2206206994597C13D831ec7;

    address internal constant BASE_MAINNET_WETH = 0x4200000000000000000000000000000000000006;
    address internal constant BASE_MAINNET_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant BASE_MAINNET_USDT = 0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2;

    address internal constant ARBITRUM_ONE_WETH = 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;
    address internal constant ARBITRUM_ONE_USDC = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;
    address internal constant ARBITRUM_ONE_USDT = 0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9;

    address internal constant OP_MAINNET_WETH = 0x4200000000000000000000000000000000000006;
    address internal constant OP_MAINNET_USDC = 0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85;
    address internal constant OP_MAINNET_USDT = 0x94b008aA00579c1307B0EF2c499aD98a8ce58e58;

    address internal constant SEPOLIA_WETH = 0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14;
    address internal constant SEPOLIA_USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;
    address internal constant SEPOLIA_USDT = 0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0;

    address internal constant BASE_SEPOLIA_WETH = 0x4200000000000000000000000000000000000006;
    address internal constant BASE_SEPOLIA_USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;

    address internal constant ARBITRUM_SEPOLIA_WETH = 0x980B62Da83eFf3D4576C647993b0c1D7faf17c73;
    address internal constant ARBITRUM_SEPOLIA_USDC = 0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d;

    address internal constant OP_SEPOLIA_WETH = 0x4200000000000000000000000000000000000006;
    address internal constant OP_SEPOLIA_USDC = 0x5fd84259d66Cd46123540766Be93DFE6D43130D7;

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

    /// @notice Resolves the canonical `{WETH, USDC, USDT}` collateral addresses for `chainId`.
    /// @dev Any slot may be overridden via `OPENBET_WETH_TOKEN`, `OPENBET_USDC_TOKEN`, or
    ///      `OPENBET_USDT_TOKEN`. Unknown chains must provide at least one explicit token override.
    function resolveSupportedTokens(uint256 chainId) public view returns (SupportedTokens memory tokens) {
        (bool known, SupportedTokens memory defaults) = _defaultSupportedTokens(chainId);

        (bool hasWethOverride, address wethOverride) = _readOptionalAddressEnv("OPENBET_WETH_TOKEN");
        (bool hasUsdcOverride, address usdcOverride) = _readOptionalAddressEnv("OPENBET_USDC_TOKEN");
        (bool hasUsdtOverride, address usdtOverride) = _readOptionalAddressEnv("OPENBET_USDT_TOKEN");

        if (!known && !hasWethOverride && !hasUsdcOverride && !hasUsdtOverride) {
            revert UnknownChainRequiresExplicitTokenConfig(chainId);
        }

        tokens = SupportedTokens({
            weth: hasWethOverride ? wethOverride : defaults.weth,
            usdc: hasUsdcOverride ? usdcOverride : defaults.usdc,
            usdt: hasUsdtOverride ? usdtOverride : defaults.usdt
        });
    }

    /// @notice Deploys all OpenBet contracts using `sequencerFeed` and `tokens`.
    /// @dev Call inside `vm.startBroadcast()` / `vm.stopBroadcast()` in scripts, or directly in tests.
    function deployWithFeedAndTokens(address sequencerFeed, SupportedTokens memory tokens)
        public
        returns (DeploymentResult memory res)
    {
        return deployWithFeedTokensAndDeployer(sequencerFeed, tokens, _activeCreateDeployer());
    }

    /// @notice Deploys all OpenBet contracts using an explicit CREATE deployer for deterministic
    ///         bidirectional immutable router wiring.
    function deployWithFeedTokensAndDeployer(address sequencerFeed, SupportedTokens memory tokens, address deployer)
        public
        returns (DeploymentResult memory res)
    {
        _assertSequencerFeedHealthy(sequencerFeed);

        // Deployment order: Core[+0], Pool[+1], Order[+2], Social[+3], Chainlink[+4],
        // Optimistic[+5], NativeRouter[+6]. The router address is predicted so every target
        // can commit to the exact router address in its constructor with zero admin setter.
        uint64 startNonce = vm.getNonce(deployer);
        address predictedRouter = vm.computeCreateAddress(deployer, uint256(startNonce) + 6);

        OpenBetCore core = new OpenBetCore(tokens.weth, tokens.usdc, tokens.usdt, predictedRouter);
        OpenBetPool pool = new OpenBetPool(tokens.weth, tokens.usdc, tokens.usdt, predictedRouter);
        OpenBetOrder order = new OpenBetOrder(tokens.weth, tokens.usdc, tokens.usdt, predictedRouter);
        SocialMultisigResolver socialMultisigResolver = new SocialMultisigResolver();
        ChainlinkPriceResolver chainlinkPriceResolver = new ChainlinkPriceResolver(sequencerFeed);
        OptimisticBondResolver optimisticBondResolver = new OptimisticBondResolver(predictedRouter);
        OpenBetNativeRouter nativeRouter = new OpenBetNativeRouter(
            tokens.weth, address(core), address(pool), address(order), address(optimisticBondResolver)
        );
        require(address(nativeRouter) == predictedRouter, "router address mismatch");

        res = DeploymentResult({
            chainId: block.chainid,
            core: address(core),
            pool: address(pool),
            order: address(order),
            nativeRouter: address(nativeRouter),
            socialMultisigResolver: address(socialMultisigResolver),
            chainlinkPriceResolver: address(chainlinkPriceResolver),
            optimisticBondResolver: address(optimisticBondResolver),
            sequencerUptimeFeed: sequencerFeed,
            weth: tokens.weth,
            usdc: tokens.usdc,
            usdt: tokens.usdt
        });
    }

    /// @notice Deploys all OpenBet contracts using `sequencerFeed` and chain-default collateral tokens.
    function deployWithFeed(address sequencerFeed) public returns (DeploymentResult memory res) {
        SupportedTokens memory tokens = resolveSupportedTokens(block.chainid);
        return deployWithFeedAndTokens(sequencerFeed, tokens);
    }

    function run() external virtual returns (DeploymentResult memory res) {
        address sequencerFeed = resolveSequencerFeed(block.chainid);
        SupportedTokens memory tokens = resolveSupportedTokens(block.chainid);

        vm.startBroadcast();
        res = deployWithFeedAndTokens(sequencerFeed, tokens);
        vm.stopBroadcast();

        _logDeployment(res);
    }

    function _defaultSupportedTokens(uint256 chainId)
        internal
        pure
        returns (bool known, SupportedTokens memory tokens)
    {
        if (chainId == 1 || chainId == 31337) {
            return (true, SupportedTokens(ETH_MAINNET_WETH, ETH_MAINNET_USDC, ETH_MAINNET_USDT));
        }
        if (chainId == 8453) {
            return (true, SupportedTokens(BASE_MAINNET_WETH, BASE_MAINNET_USDC, BASE_MAINNET_USDT));
        }
        if (chainId == 42161) {
            return (true, SupportedTokens(ARBITRUM_ONE_WETH, ARBITRUM_ONE_USDC, ARBITRUM_ONE_USDT));
        }
        if (chainId == 10) {
            return (true, SupportedTokens(OP_MAINNET_WETH, OP_MAINNET_USDC, OP_MAINNET_USDT));
        }
        if (chainId == 11155111) {
            return (true, SupportedTokens(SEPOLIA_WETH, SEPOLIA_USDC, SEPOLIA_USDT));
        }
        if (chainId == 84532) {
            return (true, SupportedTokens(BASE_SEPOLIA_WETH, BASE_SEPOLIA_USDC, address(0)));
        }
        if (chainId == 421614) {
            return (true, SupportedTokens(ARBITRUM_SEPOLIA_WETH, ARBITRUM_SEPOLIA_USDC, address(0)));
        }
        if (chainId == 11155420) {
            return (true, SupportedTokens(OP_SEPOLIA_WETH, OP_SEPOLIA_USDC, address(0)));
        }
        return (false, SupportedTokens(address(0), address(0), address(0)));
    }

    function _readOptionalAddressEnv(string memory key) internal view returns (bool present, address addr) {
        string memory raw = vm.envOr(key, string(""));
        if (bytes(raw).length == 0) {
            return (false, address(0));
        }
        return (true, vm.parseAddress(raw));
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

    function _activeCreateDeployer() internal returns (address) {
        (VmSafe.CallerMode callerMode, address msgSender,) = vm.readCallers();
        if (callerMode == VmSafe.CallerMode.Broadcast || callerMode == VmSafe.CallerMode.RecurrentBroadcast) {
            return msgSender;
        }
        return address(this);
    }

    function _logDeployment(DeploymentResult memory res) internal pure {
        console2.log("OpenBet deployment complete");
        console2.log("  chainId:", res.chainId);
        console2.log("  OpenBetCore:", res.core);
        console2.log("  OpenBetPool:", res.pool);
        console2.log("  OpenBetOrder:", res.order);
        console2.log("  OpenBetNativeRouter:", res.nativeRouter);
        console2.log("  SocialMultisigResolver:", res.socialMultisigResolver);
        console2.log("  ChainlinkPriceResolver:", res.chainlinkPriceResolver);
        console2.log("  OptimisticBondResolver:", res.optimisticBondResolver);
        console2.log("  SequencerUptimeFeed:", res.sequencerUptimeFeed);
        console2.log("  WETH:", res.weth);
        console2.log("  USDC:", res.usdc);
        console2.log("  USDT:", res.usdt);
    }
}
