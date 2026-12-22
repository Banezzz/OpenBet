// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";

import {BetTypes} from "../src/libraries/BetTypes.sol";
import {IOpenBetCore} from "../src/interfaces/IOpenBetCore.sol";
import {IOpenBetPool} from "../src/interfaces/IOpenBetPool.sol";
import {OpenBetCore} from "../src/OpenBetCore.sol";
import {OpenBetPool} from "../src/OpenBetPool.sol";
import {OpenBetOrder} from "../src/OpenBetOrder.sol";
import {OpenBetNativeRouter} from "../src/OpenBetNativeRouter.sol";
import {IOpenBetOrder} from "../src/interfaces/IOpenBetOrder.sol";
import {SocialMultisigResolver} from "../src/resolvers/SocialMultisigResolver.sol";
import {ChainlinkPriceResolver} from "../src/resolvers/ChainlinkPriceResolver.sol";
import {OptimisticBondResolver} from "../src/resolvers/OptimisticBondResolver.sol";
import {DeployOpenBet} from "../script/DeployOpenBet.s.sol";
import {DeployLocalDev} from "../script/DeployLocalDev.s.sol";
import {LocalDevAggregatorV3, LocalDevERC20, LocalDevWETH9} from "../script/LocalDevMocks.sol";
import {MockSequencerUptimeFeed} from "./mocks/MockSequencerUptimeFeed.sol";

/// @notice Sequencer feed whose `latestRoundData()` always reverts.
contract RevertingSequencerUptimeFeed {
    function latestRoundData() external pure returns (uint80, int256, uint256, uint256, uint80) {
        revert("sequencer feed unavailable");
    }
}

/// @notice Contract with bytecode that returns empty data for `latestRoundData()`.
contract MalformedSequencerUptimeFeed {
    fallback() external {}
}

contract DeployOpenBetTest is Test {
    uint256 internal constant BASE_MAINNET_CHAIN_ID = 8453;
    uint256 internal constant ARBITRUM_ONE_CHAIN_ID = 42_161;
    uint256 internal constant OP_MAINNET_CHAIN_ID = 10;
    uint256 internal constant ETHEREUM_MAINNET_CHAIN_ID = 1;
    uint256 internal constant ETHEREUM_SEPOLIA_CHAIN_ID = 11_155_111;
    uint256 internal constant BASE_SEPOLIA_CHAIN_ID = 84_532;
    uint256 internal constant ARBITRUM_SEPOLIA_CHAIN_ID = 421_614;
    uint256 internal constant OP_SEPOLIA_CHAIN_ID = 11_155_420;
    uint256 internal constant LOCAL_ANVIL_CHAIN_ID = 31_337;
    uint256 internal constant UNKNOWN_SCROLL_CHAIN_ID = 534_352;

    bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    address internal constant BASE_MAINNET_FEED = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;
    address internal constant ARBITRUM_ONE_FEED = 0xFdB631F5EE196F0ed6FAa767959853A9F217697D;
    address internal constant OP_MAINNET_FEED = 0x371EAD81c9102C9BF4874A9075FFFf170F2Ee389;

    DeployOpenBet internal deployer;

    function setUp() public {
        deployer = new DeployOpenBet();
    }

    function _resetEnv() internal {
        vm.setEnv("SEQUENCER_UPTIME_FEED", "");
        vm.setEnv("ALLOW_ZERO_SEQUENCER_FEED", "false");
        vm.setEnv("SKIP_SEQUENCER_PREFLIGHT", "false");
        vm.setEnv("OPENBET_WETH_TOKEN", "");
        vm.setEnv("OPENBET_USDC_TOKEN", "");
        vm.setEnv("OPENBET_USDT_TOKEN", "");
    }

    // -------------------------------------------------------------------------
    // Sequencer feed resolution, preflight, and broadcast scripts
    // -------------------------------------------------------------------------

    /// @dev `vm.setEnv` mutates process-global state while Forge runs test functions concurrently,
    ///      so every env-dependent case runs sequentially inside this single test.
    function test_SequencerFeedResolutionPreflightAndScriptRuns() public {
        _checkDefaultFeedResolution();
        _checkUnknownChainReverts();
        _checkAllowZeroOverride();
        _checkEmptyStringOverrideSafety();
        _checkExplicitOverrideAndHealthyPreflight();
        _checkPreflightRejectionsAndSkip();
        _checkSupportedTokenResolution();
        _checkDeployOpenBetRuns();
    }

    function _checkDefaultFeedResolution() internal {
        _resetEnv();

        // Known L2 mainnets use official Chainlink L2 Sequencer Uptime Feeds.
        assertEq(deployer.resolveSequencerFeed(BASE_MAINNET_CHAIN_ID), BASE_MAINNET_FEED);
        assertEq(deployer.resolveSequencerFeed(ARBITRUM_ONE_CHAIN_ID), ARBITRUM_ONE_FEED);
        assertEq(deployer.resolveSequencerFeed(OP_MAINNET_CHAIN_ID), OP_MAINNET_FEED);

        // Known networks without a feed resolve to address(0).
        assertEq(deployer.resolveSequencerFeed(ETHEREUM_MAINNET_CHAIN_ID), address(0));
        assertEq(deployer.resolveSequencerFeed(ETHEREUM_SEPOLIA_CHAIN_ID), address(0));
        assertEq(deployer.resolveSequencerFeed(BASE_SEPOLIA_CHAIN_ID), address(0));
        assertEq(deployer.resolveSequencerFeed(ARBITRUM_SEPOLIA_CHAIN_ID), address(0));
        assertEq(deployer.resolveSequencerFeed(OP_SEPOLIA_CHAIN_ID), address(0));
        assertEq(deployer.resolveSequencerFeed(LOCAL_ANVIL_CHAIN_ID), address(0));
    }

    function _checkUnknownChainReverts() internal {
        _resetEnv();
        vm.expectRevert(
            abi.encodeWithSelector(
                DeployOpenBet.UnknownChainRequiresExplicitSequencerConfig.selector, UNKNOWN_SCROLL_CHAIN_ID
            )
        );
        deployer.resolveSequencerFeed(UNKNOWN_SCROLL_CHAIN_ID);
    }

    function _checkAllowZeroOverride() internal {
        _resetEnv();
        vm.setEnv("ALLOW_ZERO_SEQUENCER_FEED", "true");

        // Unknown chains can explicitly opt out of sequencer grace protection.
        assertEq(deployer.resolveSequencerFeed(UNKNOWN_SCROLL_CHAIN_ID), address(0));

        // The opt-out has precedence over official L2 defaults per the documented resolution order.
        assertEq(deployer.resolveSequencerFeed(BASE_MAINNET_CHAIN_ID), address(0));
        assertEq(deployer.resolveSequencerFeed(ETHEREUM_MAINNET_CHAIN_ID), address(0));
    }

    function _checkEmptyStringOverrideSafety() internal {
        _resetEnv();
        vm.setEnv("SEQUENCER_UPTIME_FEED", "");

        // Empty .env placeholders behave like no override instead of reverting in vm.parseAddress.
        assertEq(deployer.resolveSequencerFeed(BASE_MAINNET_CHAIN_ID), BASE_MAINNET_FEED);
        assertEq(deployer.resolveSequencerFeed(ETHEREUM_MAINNET_CHAIN_ID), address(0));
        assertEq(deployer.resolveSequencerFeed(LOCAL_ANVIL_CHAIN_ID), address(0));

        vm.expectRevert(
            abi.encodeWithSelector(
                DeployOpenBet.UnknownChainRequiresExplicitSequencerConfig.selector, UNKNOWN_SCROLL_CHAIN_ID
            )
        );
        deployer.resolveSequencerFeed(UNKNOWN_SCROLL_CHAIN_ID);
    }

    function _checkExplicitOverrideAndHealthyPreflight() internal {
        _resetEnv();
        MockSequencerUptimeFeed mock = new MockSequencerUptimeFeed();
        vm.setEnv("SEQUENCER_UPTIME_FEED", vm.toString(address(mock)));

        assertEq(deployer.resolveSequencerFeed(BASE_MAINNET_CHAIN_ID), address(mock));
        assertEq(deployer.resolveSequencerFeed(UNKNOWN_SCROLL_CHAIN_ID), address(mock));

        // Explicit feed override takes precedence over ALLOW_ZERO_SEQUENCER_FEED.
        vm.setEnv("ALLOW_ZERO_SEQUENCER_FEED", "true");
        assertEq(deployer.resolveSequencerFeed(BASE_MAINNET_CHAIN_ID), address(mock));

        DeployOpenBet.DeploymentResult memory res = deployer.deployWithFeed(address(mock));
        assertEq(res.sequencerUptimeFeed, address(mock));
        assertEq(address(ChainlinkPriceResolver(res.chainlinkPriceResolver).SEQUENCER_UPTIME_FEED()), address(mock));
    }

    function _checkPreflightRejectionsAndSkip() internal {
        _resetEnv();

        // EOA feed: no deployed bytecode.
        address eoa = address(0xBEEF);
        vm.expectRevert(abi.encodeWithSelector(DeployOpenBet.InvalidSequencerFeedContract.selector, eoa));
        deployer.deployWithFeed(eoa);

        // Feed contract whose latestRoundData() reverts.
        RevertingSequencerUptimeFeed broken = new RevertingSequencerUptimeFeed();
        vm.expectRevert(abi.encodeWithSelector(DeployOpenBet.SequencerFeedCallFailed.selector, address(broken)));
        deployer.deployWithFeed(address(broken));

        // Contract with bytecode whose latestRoundData() returns malformed/empty data.
        MalformedSequencerUptimeFeed malformed = new MalformedSequencerUptimeFeed();
        vm.expectRevert(abi.encodeWithSelector(DeployOpenBet.SequencerFeedCallFailed.selector, address(malformed)));
        deployer.deployWithFeed(address(malformed));

        // Feed contract that has never started (startedAt == 0).
        MockSequencerUptimeFeed uninitialized = new MockSequencerUptimeFeed();
        uninitialized.setStatus(0, 0);
        vm.expectRevert(abi.encodeWithSelector(DeployOpenBet.SequencerFeedCallFailed.selector, address(uninitialized)));
        deployer.deployWithFeed(address(uninitialized));

        // Valid sequencer statuses: 0 = up, 1 = down, both with startedAt > 0.
        MockSequencerUptimeFeed sequencerUp = new MockSequencerUptimeFeed();
        sequencerUp.setStatus(0, block.timestamp);
        DeployOpenBet.DeploymentResult memory upRes = deployer.deployWithFeed(address(sequencerUp));
        assertEq(upRes.sequencerUptimeFeed, address(sequencerUp));
        assertEq(
            address(ChainlinkPriceResolver(upRes.chainlinkPriceResolver).SEQUENCER_UPTIME_FEED()), address(sequencerUp)
        );

        MockSequencerUptimeFeed sequencerDown = new MockSequencerUptimeFeed();
        sequencerDown.setStatus(1, block.timestamp);
        DeployOpenBet.DeploymentResult memory downRes = deployer.deployWithFeed(address(sequencerDown));
        assertEq(downRes.sequencerUptimeFeed, address(sequencerDown));

        // Accidentally passing a price feed (e.g. ETH/USD answer = 3000e8) must be rejected.
        MockSequencerUptimeFeed priceFeedAsSequencer = new MockSequencerUptimeFeed();
        priceFeedAsSequencer.setStatus(int256(3000e8), block.timestamp);
        vm.expectRevert(
            abi.encodeWithSelector(DeployOpenBet.SequencerFeedCallFailed.selector, address(priceFeedAsSequencer))
        );
        deployer.deployWithFeed(address(priceFeedAsSequencer));

        // Negative answers are also outside the sequencer status domain.
        MockSequencerUptimeFeed negativeAnswer = new MockSequencerUptimeFeed();
        negativeAnswer.setStatus(-1, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(DeployOpenBet.SequencerFeedCallFailed.selector, address(negativeAnswer)));
        deployer.deployWithFeed(address(negativeAnswer));

        // Explicit skip bypasses the preflight only (still useful for dry runs / test fixtures).
        vm.setEnv("SKIP_SEQUENCER_PREFLIGHT", "true");
        DeployOpenBet.DeploymentResult memory res = deployer.deployWithFeed(eoa);
        assertEq(res.sequencerUptimeFeed, eoa);
        assertEq(address(ChainlinkPriceResolver(res.chainlinkPriceResolver).SEQUENCER_UPTIME_FEED()), eoa);
    }

    function _checkSupportedTokenResolution() internal {
        _resetEnv();

        DeployOpenBet.SupportedTokens memory baseTokens = deployer.resolveSupportedTokens(BASE_MAINNET_CHAIN_ID);
        assertEq(baseTokens.weth, 0x4200000000000000000000000000000000000006);
        assertEq(baseTokens.usdc, 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913);
        assertEq(baseTokens.usdt, 0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2);

        DeployOpenBet.SupportedTokens memory ethTokens = deployer.resolveSupportedTokens(ETHEREUM_MAINNET_CHAIN_ID);
        assertEq(ethTokens.weth, 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2);
        assertEq(ethTokens.usdc, 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
        assertEq(ethTokens.usdt, 0xdAC17F958D2ee523a2206206994597C13D831ec7);

        DeployOpenBet.SupportedTokens memory arbTokens = deployer.resolveSupportedTokens(ARBITRUM_ONE_CHAIN_ID);
        assertEq(arbTokens.weth, 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1);
        assertEq(arbTokens.usdc, 0xaf88d065e77c8cC2239327C5EDb3A432268e5831);
        assertEq(arbTokens.usdt, 0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9);

        DeployOpenBet.SupportedTokens memory opTokens = deployer.resolveSupportedTokens(OP_MAINNET_CHAIN_ID);
        assertEq(opTokens.weth, 0x4200000000000000000000000000000000000006);
        assertEq(opTokens.usdc, 0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85);
        assertEq(opTokens.usdt, 0x94b008aA00579c1307B0EF2c499aD98a8ce58e58);

        vm.expectRevert(
            abi.encodeWithSelector(
                DeployOpenBet.UnknownChainRequiresExplicitTokenConfig.selector, UNKNOWN_SCROLL_CHAIN_ID
            )
        );
        deployer.resolveSupportedTokens(UNKNOWN_SCROLL_CHAIN_ID);

        address customUsdc = address(0x123456);
        vm.setEnv("OPENBET_USDC_TOKEN", vm.toString(customUsdc));
        DeployOpenBet.SupportedTokens memory scrollTokens = deployer.resolveSupportedTokens(UNKNOWN_SCROLL_CHAIN_ID);
        assertEq(scrollTokens.weth, address(0));
        assertEq(scrollTokens.usdc, customUsdc);
        assertEq(scrollTokens.usdt, address(0));
    }

    function _checkDeployOpenBetRuns() internal {
        _resetEnv();
        DeployOpenBet defaultDeployer = new DeployOpenBet();
        DeployOpenBet.DeploymentResult memory defaultRes = defaultDeployer.run();
        _assertDeployed(defaultRes, address(0));

        _resetEnv();
        MockSequencerUptimeFeed mock = new MockSequencerUptimeFeed();
        vm.setEnv("SEQUENCER_UPTIME_FEED", vm.toString(address(mock)));
        DeployOpenBet overrideDeployer = new DeployOpenBet();
        DeployOpenBet.DeploymentResult memory overrideRes = overrideDeployer.run();
        _assertDeployed(overrideRes, address(mock));
    }

    // -------------------------------------------------------------------------
    // Scripts
    // -------------------------------------------------------------------------

    function test_DeployLocalDevRunAndEndToEndFlow() public {
        DeployLocalDev localDev = new DeployLocalDev();
        DeployOpenBet.DeploymentResult memory res = localDev.run();

        _assertDeployed(res, address(0));

        LocalDevERC20 usdc = _assertLocalDevMocks(localDev);
        assertEq(OpenBetCore(res.core).WETH(), localDev.mockWeth9());
        assertEq(OpenBetCore(res.core).USDC(), localDev.mockUsdc());
        assertEq(OpenBetCore(res.core).USDT(), localDev.mockUsdt());
        assertEq(OpenBetPool(res.pool).WETH(), localDev.mockWeth9());
        assertEq(OpenBetPool(res.pool).USDC(), localDev.mockUsdc());
        assertEq(OpenBetPool(res.pool).USDT(), localDev.mockUsdt());
        assertFalse(OpenBetCore(res.core).isSupportedToken(localDev.mockWeth()));
        assertFalse(OpenBetPool(res.pool).isSupportedToken(localDev.mockWeth()));
        _exerciseDeployedMarkets(res, usdc, LocalDevAggregatorV3(localDev.ethUsdFeed()));
    }

    function _assertLocalDevMocks(DeployLocalDev localDev) internal returns (LocalDevERC20 usdc) {
        usdc = LocalDevERC20(localDev.mockUsdc());
        LocalDevERC20 weth = LocalDevERC20(localDev.mockWeth());
        LocalDevERC20 usdt = LocalDevERC20(localDev.mockUsdt());
        LocalDevAggregatorV3 feed = LocalDevAggregatorV3(localDev.ethUsdFeed());

        assertEq(usdc.name(), "Mock USD Coin");
        assertEq(usdc.symbol(), "mUSDC");
        assertEq(usdc.decimals(), 6);
        assertEq(usdc.balanceOf(address(this)), 100_000e6);

        assertEq(usdt.name(), "Mock Tether USD");
        assertEq(usdt.symbol(), "mUSDT");
        assertEq(usdt.decimals(), 6);
        assertEq(usdt.balanceOf(address(this)), 100_000e6);

        assertEq(weth.name(), "Mock Wrapped Ether");
        assertEq(weth.symbol(), "mWETH");
        assertEq(weth.decimals(), 18);
        assertEq(weth.balanceOf(address(this)), 100e18);

        _assertLocalDevWeth9(localDev.mockWeth9());

        assertEq(feed.decimals(), 8);
        assertEq(feed.description(), "ETH / USD");

        (uint80 initialRoundId, int256 initialAnswer, uint256 initialStartedAt, uint256 initialUpdatedAt,) =
            feed.latestRoundData();
        assertEq(initialRoundId, (uint80(1) << 64) | 1);
        assertEq(initialAnswer, 3000e8);
        assertEq(initialStartedAt, block.timestamp);
        assertEq(initialUpdatedAt, block.timestamp);

        vm.warp(block.timestamp + 60);
        uint80 pushedRoundId = feed.pushRound(3100e8);
        assertEq(pushedRoundId, initialRoundId + 1);
        (uint80 latestRoundId, int256 latestAnswer,, uint256 latestUpdatedAt,) = feed.latestRoundData();
        assertEq(latestRoundId, pushedRoundId);
        assertEq(latestAnswer, 3100e8);
        assertEq(latestUpdatedAt, block.timestamp);

        uint80 explicitRoundId = (uint80(2) << 64) | 1;
        feed.setRound(explicitRoundId, 2900e8, block.timestamp + 30);
        (uint80 explicitLatestId, int256 explicitAnswer,, uint256 explicitUpdatedAt,) = feed.latestRoundData();
        assertEq(explicitLatestId, explicitRoundId);
        assertEq(explicitAnswer, 2900e8);
        assertEq(explicitUpdatedAt, block.timestamp + 30);
    }

    // -------------------------------------------------------------------------
    // Shared deployment assertions & end-to-end market flow
    // -------------------------------------------------------------------------

    function _assertDeployed(DeployOpenBet.DeploymentResult memory res, address expectedSequencerFeed) internal view {
        assertEq(res.chainId, block.chainid);
        assertEq(res.sequencerUptimeFeed, expectedSequencerFeed);

        assertTrue(res.core != address(0));
        assertTrue(res.pool != address(0));
        assertTrue(res.order != address(0));
        assertTrue(res.nativeRouter != address(0));
        assertTrue(res.socialMultisigResolver != address(0));
        assertTrue(res.chainlinkPriceResolver != address(0));
        assertTrue(res.optimisticBondResolver != address(0));

        assertGt(res.core.code.length, 0);
        assertGt(res.pool.code.length, 0);
        assertGt(res.order.code.length, 0);
        assertGt(res.nativeRouter.code.length, 0);
        assertGt(res.socialMultisigResolver.code.length, 0);
        assertGt(res.chainlinkPriceResolver.code.length, 0);
        assertGt(res.optimisticBondResolver.code.length, 0);

        assertEq(OpenBetCore(res.core).nextBetId(), 1);
        assertEq(OpenBetPool(res.pool).nextPoolId(), 1);
        assertEq(OpenBetOrder(res.order).nextOrderId(), 1);
        assertTrue(SocialMultisigResolver(res.socialMultisigResolver).DOMAIN_SEPARATOR() != bytes32(0));

        // Bidirectional immutable router bindings.
        OpenBetNativeRouter nativeRouter = OpenBetNativeRouter(payable(res.nativeRouter));
        assertEq(nativeRouter.WETH(), res.weth);
        assertEq(nativeRouter.CORE(), res.core);
        assertEq(nativeRouter.POOL(), res.pool);
        assertEq(nativeRouter.ORDER(), res.order);
        assertEq(nativeRouter.OPTIMISTIC_RESOLVER(), res.optimisticBondResolver);
        assertEq(OpenBetCore(res.core).TRUSTED_ROUTER(), res.nativeRouter);
        assertEq(OpenBetPool(res.pool).TRUSTED_ROUTER(), res.nativeRouter);
        assertEq(OpenBetOrder(res.order).TRUSTED_ROUTER(), res.nativeRouter);
        assertEq(OptimisticBondResolver(res.optimisticBondResolver).TRUSTED_ROUTER(), res.nativeRouter);
        assertEq(OptimisticBondResolver(res.optimisticBondResolver).MARKET_KIND_ORDER(), 3);

        OptimisticBondResolver optimisticResolver = OptimisticBondResolver(res.optimisticBondResolver);
        bytes32 expectedOptimisticDomain = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256(bytes("OpenBetOptimisticBondResolver")),
                keccak256(bytes("1")),
                block.chainid,
                res.optimisticBondResolver
            )
        );
        assertEq(optimisticResolver.DOMAIN_SEPARATOR(), expectedOptimisticDomain);
        assertEq(optimisticResolver.MIN_CHALLENGE_WINDOW(), 1 hours);
        assertEq(optimisticResolver.MIN_SETTLEMENT_BUFFER(), 1 hours);

        assertEq(
            address(ChainlinkPriceResolver(res.chainlinkPriceResolver).SEQUENCER_UPTIME_FEED()), expectedSequencerFeed
        );
    }

    function _assertLocalDevWeth9(address weth9Addr) internal {
        assertTrue(weth9Addr != address(0));
        assertGt(weth9Addr.code.length, 0);

        LocalDevWETH9 weth9 = LocalDevWETH9(payable(weth9Addr));
        assertEq(weth9.name(), "Wrapped Ether");
        assertEq(weth9.symbol(), "WETH");
        assertEq(weth9.decimals(), 18);

        address wethUser = makeAddr("wethUser");
        vm.deal(wethUser, 10 ether);

        vm.prank(wethUser);
        weth9.deposit{value: 1 ether}();
        assertEq(weth9.balanceOf(wethUser), 1 ether);
        assertEq(address(weth9).balance, 1 ether);

        vm.prank(wethUser);
        weth9.withdraw(0.4 ether);
        assertEq(weth9.balanceOf(wethUser), 0.6 ether);
        assertEq(address(weth9).balance, 0.6 ether);
        assertEq(wethUser.balance, 9.4 ether);

        vm.prank(wethUser);
        (bool ok,) = address(weth9).call{value: 0.1 ether}("");
        assertTrue(ok);
        assertEq(weth9.balanceOf(wethUser), 0.7 ether);
        assertEq(address(weth9).balance, 0.7 ether);
    }

    function _exerciseDeployedMarkets(
        DeployOpenBet.DeploymentResult memory res,
        LocalDevERC20 usdc,
        LocalDevAggregatorV3 feed
    ) internal {
        uint64 nowTs = uint64(block.timestamp);

        _fundAndApproveLocalDevActors(usdc, res.core, res.pool);
        bytes memory resolverData = _defaultMultisigResolverData();

        // The local ETH/USD feed is compatible with the deployed ChainlinkPriceResolver.
        _assertChainlinkConfigCompatible(res.chainlinkPriceResolver, address(feed), nowTs);

        _exerciseBetFlow(res, usdc, resolverData, nowTs);
        _exercisePoolFlow(res, usdc, resolverData, nowTs);
        _exerciseOrderFlow(res, usdc, resolverData, nowTs);
    }

    function _exerciseOrderFlow(
        DeployOpenBet.DeploymentResult memory res,
        LocalDevERC20 usdc,
        bytes memory resolverData,
        uint64 nowTs
    ) internal {
        address filler = makeAddr("orderFiller");
        usdc.mint(filler, 1_000_000e6);
        usdc.approve(res.order, type(uint256).max);

        IOpenBetOrder orderContract = IOpenBetOrder(res.order);
        uint256 orderId = orderContract.createOrder(
            IOpenBetOrder.CreateOrderParams({
                token: address(usdc),
                resolver: res.socialMultisigResolver,
                gateSigner: address(0),
                totalMakerStake: 100e6,
                totalTakerStake: 40e6,
                minFillAmount: 0,
                maxFillPerUser: 0,
                fillCloseTime: nowTs + 1 hours,
                expiry: nowTs + 2 hours,
                resolveDeadline: nowTs + 3 hours,
                termsHash: keccak256("local-dev-order"),
                resolverData: resolverData
            })
        );
        assertEq(orderId, 1);
        assertEq(orderContract.getOrder(orderId).maker, address(this));
        assertEq(usdc.balanceOf(res.order), 100e6);

        vm.prank(filler);
        usdc.approve(res.order, type(uint256).max);
        vm.prank(filler);
        orderContract.fillOrder(orderId, 20e6, 0, "");

        BetTypes.Order memory order = orderContract.getOrder(orderId);
        assertEq(order.filledTakerStake, 20e6);
        assertEq(order.matchedMakerStake, 50e6);
        assertEq(usdc.balanceOf(res.order), 120e6);
    }

    function _fundAndApproveLocalDevActors(LocalDevERC20 usdc, address core, address pool) internal {
        address taker = makeAddr("taker");
        address bettor1 = makeAddr("bettor1");
        address bettor2 = makeAddr("bettor2");

        usdc.mint(taker, 1_000_000e6);
        usdc.mint(bettor1, 1_000_000e6);
        usdc.mint(bettor2, 1_000_000e6);

        usdc.approve(core, type(uint256).max);
        usdc.approve(pool, type(uint256).max);
        vm.prank(taker);
        usdc.approve(core, type(uint256).max);
        vm.prank(bettor1);
        usdc.approve(pool, type(uint256).max);
        vm.prank(bettor2);
        usdc.approve(pool, type(uint256).max);
    }

    function _defaultMultisigResolverData() internal returns (bytes memory) {
        address[] memory witnesses = new address[](1);
        witnesses[0] = makeAddr("witness");
        BetTypes.MultisigConfig memory multisigConfig = BetTypes.MultisigConfig({
            witnesses: witnesses, threshold: 1, allowEarlyResolve: true, forbidStakedWitness: false
        });
        return abi.encode(multisigConfig);
    }

    function _assertChainlinkConfigCompatible(address resolver, address feed, uint64 nowTs) internal pure {
        BetTypes.ChainlinkConfig memory chainlinkConfig = BetTypes.ChainlinkConfig({
            priceFeed: feed,
            targetPrice: 3000e8,
            mode: BetTypes.PriceMode.EXPIRY_GTE,
            maxStaleness: 300,
            touchChallengeWindow: 0
        });
        ChainlinkPriceResolver(resolver)
            .validateConfig(2, nowTs + 2 hours, nowTs + 3 hours, abi.encode(chainlinkConfig));
    }

    function _exerciseBetFlow(
        DeployOpenBet.DeploymentResult memory res,
        LocalDevERC20 usdc,
        bytes memory resolverData,
        uint64 nowTs
    ) internal {
        address taker = makeAddr("taker");
        uint64 acceptDeadline = nowTs + 1 hours;
        uint64 expiry = nowTs + 2 hours;
        uint64 resolveDeadline = nowTs + 3 hours;

        // 1v1 bet creation + acceptance with the 6-decimal mUSDC mock.
        IOpenBetCore core = IOpenBetCore(res.core);
        uint256 betId = core.createBet(
            IOpenBetCore.CreateBetParams({
                taker: address(0),
                token: address(usdc),
                resolver: res.socialMultisigResolver,
                makerStake: 10e6,
                takerStake: 25e6,
                acceptDeadline: acceptDeadline,
                expiry: expiry,
                resolveDeadline: resolveDeadline,
                termsHash: keccak256("local-dev-bet"),
                resolverData: resolverData
            })
        );
        assertEq(betId, 1);
        assertEq(core.nextBetId(), 2);
        assertEq(usdc.balanceOf(res.core), 10e6);

        vm.prank(taker);
        core.acceptBet(betId);
        BetTypes.Bet memory bet = core.getBet(betId);
        assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.LOCKED));
        assertEq(bet.taker, taker);
        assertEq(usdc.balanceOf(res.core), 35e6);
    }

    function _exercisePoolFlow(
        DeployOpenBet.DeploymentResult memory res,
        LocalDevERC20 usdc,
        bytes memory resolverData,
        uint64 nowTs
    ) internal {
        address bettor1 = makeAddr("bettor1");
        address bettor2 = makeAddr("bettor2");
        IOpenBetPool pool = IOpenBetPool(res.pool);

        // Multi-party pool creation + stakes with the same mUSDC mock.
        uint256 poolId = pool.createPool(
            IOpenBetPool.CreatePoolParams({
                token: address(usdc),
                resolver: res.socialMultisigResolver,
                gateSigner: address(0),
                bettingCloseTime: nowTs + 1 hours,
                expiry: nowTs + 2 hours,
                resolveDeadline: nowTs + 3 hours,
                numOutcomes: 2,
                maxStakePerUser: 0,
                termsHash: keccak256("local-dev-pool"),
                resolverData: resolverData
            })
        );
        assertEq(poolId, 1);
        assertEq(pool.nextPoolId(), 2);

        vm.prank(bettor1);
        pool.placeBet(poolId, 1, 7e6, 0, "");
        vm.prank(bettor2);
        pool.placeBet(poolId, 2, 11e6, 0, "");

        assertEq(pool.outcomePool(poolId, 1), 7e6);
        assertEq(pool.outcomePool(poolId, 2), 11e6);
        assertEq(pool.userTotalStake(poolId, bettor1), 7e6);
        assertEq(pool.userTotalStake(poolId, bettor2), 11e6);
        assertEq(pool.getPool(poolId).totalPool, 18e6);
        assertEq(usdc.balanceOf(res.pool), 18e6);
    }

    // -------------------------------------------------------------------------
    // Cross-language golden vectors for frontend ABI codecs
    // -------------------------------------------------------------------------

    /// @notice Anchors viem `encodeAbiParameters` tuple codecs to real Solidity `abi.encode` output.
    /// @dev Tuple type strings:
    ///      MultisigConfig  -> (address[],uint8,bool,bool)
    ///      MultisigProof   -> (uint8,address[],bytes[])
    ///      ChainlinkConfig -> (address,int256,uint8,uint64,uint64)
    ///      ChainlinkProof  -> (bool,uint80,uint80)
    function test_GoldenVectorsForFrontendCodecs() public pure {
        // MultisigConfig: witnesses=[0x1111..,0x2222..], threshold=2, allowEarlyResolve=true, forbidStakedWitness=true
        address[] memory witnesses = new address[](2);
        witnesses[0] = address(0x1111111111111111111111111111111111111111);
        witnesses[1] = address(0x2222222222222222222222222222222222222222);
        BetTypes.MultisigConfig memory multisigConfig = BetTypes.MultisigConfig({
            witnesses: witnesses, threshold: 2, allowEarlyResolve: true, forbidStakedWitness: true
        });
        bytes memory multisigConfigEncoded = abi.encode(multisigConfig);
        assertEq(
            multisigConfigEncoded,
            hex"0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000"
            hex"0000000000000080000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000"
            hex"0000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000010000000000000000"
            hex"0000000000000000000000000000000000000000000000020000000000000000000000001111111111111111111111111111111111111111"
            hex"0000000000000000000000002222222222222222222222222222222222222222"
        );
        assertEq(
            keccak256(multisigConfigEncoded), hex"3d1538083e90dcc97ff9df230f69f965efac05f9652295f910b9e5db440b7cf7"
        );

        // MultisigProof: outcome=1, signers=[0x1111..], signatures=[0x1234]
        address[] memory signers = new address[](1);
        signers[0] = address(0x1111111111111111111111111111111111111111);
        bytes[] memory signatures = new bytes[](1);
        signatures[0] = hex"1234";
        BetTypes.MultisigProof memory multisigProof =
            BetTypes.MultisigProof({outcome: 1, signers: signers, signatures: signatures});
        bytes memory multisigProofEncoded = abi.encode(multisigProof);
        assertEq(
            multisigProofEncoded,
            hex"0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000"
            hex"0000000000000001000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000"
            hex"000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000000010000000000000000"
            hex"0000000011111111111111111111111111111111111111110000000000000000000000000000000000000000000000000000000000000001"
            hex"0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000"
            hex"00000000000000021234000000000000000000000000000000000000000000000000000000000000"
        );
        assertEq(keccak256(multisigProofEncoded), hex"22039fdcd3d5a70c179f6f8555341446465133e0d199122db18145975d7ba210");

        // ChainlinkConfig: priceFeed=0x3333.., targetPrice=3000e8, mode=TOUCH_GTE(2), maxStaleness=300, touchChallengeWindow=3600
        BetTypes.ChainlinkConfig memory chainlinkConfig = BetTypes.ChainlinkConfig({
            priceFeed: address(0x3333333333333333333333333333333333333333),
            targetPrice: 3000e8,
            mode: BetTypes.PriceMode.TOUCH_GTE,
            maxStaleness: 300,
            touchChallengeWindow: 3600
        });
        bytes memory chainlinkConfigEncoded = abi.encode(chainlinkConfig);
        assertEq(
            chainlinkConfigEncoded,
            hex"0000000000000000000000003333333333333333333333333333333333333333000000000000000000000000000000000000000000000000"
            hex"00000045d964b800000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000"
            hex"0000000000000000000000000000012c0000000000000000000000000000000000000000000000000000000000000e10"
        );
        assertEq(
            keccak256(chainlinkConfigEncoded), hex"872d68476a4b996b080b5b3a699e4b0f4aead1bc6a7f3933896169a07ba5eed1"
        );

        // ChainlinkProof: isTouchClaim=true, roundId=(1<<64)|42, nextRoundId=(2<<64)|1
        BetTypes.ChainlinkProof memory chainlinkProof = BetTypes.ChainlinkProof({
            isTouchClaim: true, roundId: (uint80(1) << 64) | 42, nextRoundId: (uint80(2) << 64) | 1
        });
        bytes memory chainlinkProofEncoded = abi.encode(chainlinkProof);
        assertEq(
            chainlinkProofEncoded,
            hex"0000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000001"
            hex"000000000000002a0000000000000000000000000000000000000000000000020000000000000001"
        );
        assertEq(
            keccak256(chainlinkProofEncoded), hex"45d8144beca2798620868e8377da25a521f8aac86633fcf4a554cb90e2eb274b"
        );
    }
}
