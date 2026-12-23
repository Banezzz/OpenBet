// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";

import {BetTypes} from "../src/libraries/BetTypes.sol";
import {IOpenBetCore} from "../src/interfaces/IOpenBetCore.sol";
import {IOpenBetPool} from "../src/interfaces/IOpenBetPool.sol";
import {OpenBetCore} from "../src/OpenBetCore.sol";
import {OpenBetPool} from "../src/OpenBetPool.sol";
import {ChainlinkPriceResolver} from "../src/resolvers/ChainlinkPriceResolver.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockAggregatorV3} from "./mocks/MockAggregatorV3.sol";
import {MockSequencerUptimeFeed} from "./mocks/MockSequencerUptimeFeed.sol";

contract ChainlinkPriceResolverTest is Test {
    int256 internal constant TARGET_PRICE = 100e8;
    uint64 internal constant MAX_STALENESS = 300;
    uint64 internal constant TOUCH_WINDOW = 1 hours;

    address internal maker = address(0x9001);
    address internal taker = address(0x9002);
    address internal bettor1 = address(0x9003);
    address internal bettor2 = address(0x9004);

    MockERC20 internal token;
    MockAggregatorV3 internal feed;
    MockSequencerUptimeFeed internal sequencer;
    ChainlinkPriceResolver internal resolver;
    ChainlinkPriceResolver internal resolverNoSequencer;
    OpenBetCore internal core;
    OpenBetPool internal pool;

    function setUp() public {
        // Sequencer feed defaults to answer == 0 and startedAt == 1, so warp well past the 1 hour grace period.
        vm.warp(100_000);

        sequencer = new MockSequencerUptimeFeed();
        resolver = new ChainlinkPriceResolver(address(sequencer));
        resolverNoSequencer = new ChainlinkPriceResolver(address(0));
        feed = new MockAggregatorV3();
        token = new MockERC20("Test Token", "TST");
        core = new OpenBetCore(address(0), address(token), address(0), address(0));
        pool = new OpenBetPool(address(0), address(token), address(0), address(0));

        _fund(maker);
        _fund(taker);
        _fund(bettor1);
        _fund(bettor2);
    }

    // -------------------------------------------------------------------------
    // validateConfig rejections
    // -------------------------------------------------------------------------

    function test_ValidateConfigRejections() public {
        uint64 nowTs = uint64(block.timestamp);
        uint64 expiry = nowTs + 1000;
        uint64 resolveDeadline = expiry + 7200;
        bytes memory defaultData = _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, 0);

        // numOutcomes != 2, exercised through OpenBetPool with 3 outcomes.
        vm.expectRevert(ChainlinkPriceResolver.UnsupportedOutcomeCount.selector);
        pool.createPool(
            IOpenBetPool.CreatePoolParams({
                token: address(token),
                resolver: address(resolver),
                gateSigner: address(0),
                bettingCloseTime: nowTs + 100,
                expiry: expiry,
                resolveDeadline: resolveDeadline,
                numOutcomes: 3,
                maxStakePerUser: 0,
                termsHash: bytes32(0),
                resolverData: defaultData
            })
        );

        vm.expectRevert(ChainlinkPriceResolver.UnsupportedOutcomeCount.selector);
        resolver.validateConfig(3, expiry, resolveDeadline, defaultData);

        vm.expectRevert(ChainlinkPriceResolver.InvalidPriceFeed.selector);
        resolver.validateConfig(
            2,
            expiry,
            resolveDeadline,
            _config(address(0), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, 0)
        );

        vm.expectRevert(ChainlinkPriceResolver.InvalidTargetPrice.selector);
        resolver.validateConfig(
            2, expiry, resolveDeadline, _config(address(feed), 0, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, 0)
        );

        vm.expectRevert(ChainlinkPriceResolver.InvalidTargetPrice.selector);
        resolver.validateConfig(
            2, expiry, resolveDeadline, _config(address(feed), -100, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, 0)
        );

        vm.expectRevert(ChainlinkPriceResolver.InvalidMaxStaleness.selector);
        resolver.validateConfig(
            2, expiry, resolveDeadline, _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, 59, 0)
        );

        // EXPIRY_* modes must have a zero touch challenge window.
        vm.expectRevert(ChainlinkPriceResolver.InvalidTouchChallengeWindow.selector);
        resolver.validateConfig(
            2,
            expiry,
            resolveDeadline,
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, TOUCH_WINDOW)
        );
        vm.expectRevert(ChainlinkPriceResolver.InvalidTouchChallengeWindow.selector);
        resolver.validateConfig(
            2,
            expiry,
            resolveDeadline,
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_LTE, MAX_STALENESS, 1)
        );

        // TOUCH_* modes require at least 1 hour.
        vm.expectRevert(ChainlinkPriceResolver.InvalidTouchChallengeWindow.selector);
        resolver.validateConfig(
            2,
            expiry,
            resolveDeadline,
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.TOUCH_GTE, MAX_STALENESS, TOUCH_WINDOW - 1)
        );
        vm.expectRevert(ChainlinkPriceResolver.InvalidTouchChallengeWindow.selector);
        resolver.validateConfig(
            2,
            expiry,
            resolveDeadline,
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.TOUCH_LTE, MAX_STALENESS, TOUCH_WINDOW - 1)
        );

        // expiry + touchChallengeWindow must not exceed resolveDeadline.
        vm.expectRevert(ChainlinkPriceResolver.InvalidTouchChallengeWindow.selector);
        resolver.validateConfig(
            2,
            expiry,
            expiry + TOUCH_WINDOW - 1,
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.TOUCH_GTE, MAX_STALENESS, TOUCH_WINDOW)
        );

        // uint64 overflow safety when touchChallengeWindow is huge.
        vm.expectRevert(ChainlinkPriceResolver.InvalidTouchChallengeWindow.selector);
        resolver.validateConfig(
            2,
            expiry,
            resolveDeadline,
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.TOUCH_GTE, MAX_STALENESS, type(uint64).max)
        );

        // Boundary values that must pass.
        resolver.validateConfig(
            2,
            expiry,
            resolveDeadline,
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.TOUCH_LTE, MAX_STALENESS, TOUCH_WINDOW)
        );
        resolver.validateConfig(
            2,
            expiry,
            expiry + TOUCH_WINDOW,
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.TOUCH_GTE, MAX_STALENESS, TOUCH_WINDOW)
        );
        resolver.validateConfig(
            2, expiry, resolveDeadline, _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, 60, 0)
        );
    }

    // -------------------------------------------------------------------------
    // EXPIRY_GTE / EXPIRY_LTE anchoring
    // -------------------------------------------------------------------------

    function test_ExpiryMode_RoundAnchoringAndComparisons() public {
        uint64 expiry = uint64(block.timestamp) + 1000;
        uint64 resolveDeadline = expiry + 2000;
        bytes memory gte = _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, 0);
        bytes memory lte = _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_LTE, MAX_STALENESS, 0);
        BetTypes.ResolveContext memory ctx = _ctx(expiry - 500, expiry, resolveDeadline, 2);
        bytes memory proof = _proof(false, 1, 2);

        feed.setRoundData(1, 110e8, expiry - 10, expiry - 10, 1);
        feed.setRoundData(2, 120e8, expiry + 5, expiry + 5, 2);
        feed.setLatestRoundId(1);
        vm.warp(expiry + 1);

        assertEq(uint256(resolver.verifyResolution(ctx, gte, proof)), 1);
        assertEq(uint256(resolver.verifyResolution(ctx, lte, proof)), 2);

        feed.setRoundData(1, 90e8, expiry - 10, expiry - 10, 1);
        assertEq(uint256(resolver.verifyResolution(ctx, gte, proof)), 2);
        assertEq(uint256(resolver.verifyResolution(ctx, lte, proof)), 1);

        // Equality triggers both GTE and LTE.
        feed.setRoundData(1, TARGET_PRICE, expiry - 10, expiry - 10, 1);
        assertEq(uint256(resolver.verifyResolution(ctx, gte, proof)), 1);
        assertEq(uint256(resolver.verifyResolution(ctx, lte, proof)), 1);

        // isTouchClaim is ignored in EXPIRY modes.
        assertEq(uint256(resolver.verifyResolution(ctx, gte, _proof(true, 1, 2))), 1);

        // Boundary staleness exactly maxStaleness is accepted.
        feed.setRoundData(1, 110e8, expiry - MAX_STALENESS, expiry - MAX_STALENESS, 1);
        assertEq(uint256(resolver.verifyResolution(ctx, gte, proof)), 1);
    }

    function test_ExpiryMode_RevertsOnTimingStalenessAndInvalidRound() public {
        uint64 expiry = uint64(block.timestamp) + 1000;
        uint64 resolveDeadline = expiry + 2000;
        bytes memory data = _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, 0);
        BetTypes.ResolveContext memory ctx = _ctx(expiry - 500, expiry, resolveDeadline, 2);
        bytes memory proof = _proof(false, 1, 2);

        feed.setRoundData(1, 110e8, expiry - 10, expiry - 10, 1);
        feed.setRoundData(2, 120e8, expiry + 5, expiry + 5, 2);
        feed.setLatestRoundId(1);

        vm.warp(expiry - 1);
        vm.expectRevert(ChainlinkPriceResolver.ExpiryNotReached.selector);
        resolver.verifyResolution(ctx, data, proof);

        vm.warp(expiry + 1);
        assertEq(uint256(resolver.verifyResolution(ctx, data, proof)), 1);

        // updatedAt > expiry is outside the European expiry window.
        feed.setRoundData(1, 110e8, expiry + 1, expiry + 1, 1);
        vm.expectRevert(ChainlinkPriceResolver.RoundOutsideWindow.selector);
        resolver.verifyResolution(ctx, data, proof);

        // expiry - updatedAt > maxStaleness.
        uint64 staleUpdatedAt = expiry - MAX_STALENESS - 1;
        feed.setRoundData(1, 110e8, staleUpdatedAt, staleUpdatedAt, 1);
        vm.expectRevert(ChainlinkPriceResolver.StalePrice.selector);
        resolver.verifyResolution(ctx, data, proof);

        // Broken round data: non-positive answer.
        feed.setRoundData(1, 0, expiry - 10, expiry - 10, 1);
        vm.expectRevert(ChainlinkPriceResolver.InvalidRoundData.selector);
        resolver.verifyResolution(ctx, data, proof);

        feed.setRoundData(1, -1, expiry - 10, expiry - 10, 1);
        vm.expectRevert(ChainlinkPriceResolver.InvalidRoundData.selector);
        resolver.verifyResolution(ctx, data, proof);

        // Broken round data: updatedAt == 0.
        feed.setRoundData(1, 110e8, expiry - 10, 0, 1);
        vm.expectRevert(ChainlinkPriceResolver.InvalidRoundData.selector);
        resolver.verifyResolution(ctx, data, proof);

        // Reverting round data.
        feed.setRoundData(1, 110e8, expiry - 10, expiry - 10, 1);
        feed.setRoundRevert(1, true);
        vm.expectRevert(ChainlinkPriceResolver.InvalidRoundData.selector);
        resolver.verifyResolution(ctx, data, proof);
        feed.setRoundRevert(1, false);

        // Mismatched returned roundId.
        feed.setRawRoundIdOverride(1, 99);
        vm.expectRevert(ChainlinkPriceResolver.InvalidRoundData.selector);
        resolver.verifyResolution(ctx, data, proof);
        feed.clearRawRoundIdOverride(1);
    }

    function test_ExpiryMode_AcceptsNonPositiveNextRoundAnswer() public {
        uint64 expiry = uint64(block.timestamp) + 1000;
        uint64 resolveDeadline = expiry + 2000;
        bytes memory data = _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, 0);
        BetTypes.ResolveContext memory ctx = _ctx(expiry - 500, expiry, resolveDeadline, 2);
        bytes memory proof = _proof(false, 1, 2);

        feed.setRoundData(1, 110e8, expiry - 10, expiry - 10, 1);
        feed.setLatestRoundId(1);
        vm.warp(expiry);

        // nextRoundId is only a temporal adjacency cursor; its answer is irrelevant.
        feed.setRoundData(2, 0, expiry + 1, expiry + 1, 2);
        assertEq(uint256(resolver.verifyResolution(ctx, data, proof)), 1);

        feed.setRoundData(2, -5, expiry + 1, expiry + 1, 2);
        assertEq(uint256(resolver.verifyResolution(ctx, data, proof)), 1);
    }

    function test_ExpiryMode_RejectsNonAdjacentAndNonFutureNextRound() public {
        uint64 expiry = uint64(block.timestamp) + 1000;
        uint64 resolveDeadline = expiry + 2000;
        bytes memory data = _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, 0);
        BetTypes.ResolveContext memory ctx = _ctx(expiry - 500, expiry, resolveDeadline, 2);

        feed.setRoundData(1, 110e8, expiry - 10, expiry - 10, 1);
        feed.setLatestRoundId(1);
        vm.warp(expiry + 1);

        // r1 + 2 is valid data but non-adjacent.
        feed.setRoundData(3, 120e8, expiry + 5, expiry + 5, 3);
        vm.expectRevert(ChainlinkPriceResolver.InvalidNextRound.selector);
        resolver.verifyResolution(ctx, data, _proof(false, 1, 3));

        // nextUpdatedAt == expiry is not strictly after expiry.
        feed.setRoundData(2, 120e8, expiry, expiry, 2);
        vm.expectRevert(ChainlinkPriceResolver.InvalidNextRound.selector);
        resolver.verifyResolution(ctx, data, _proof(false, 1, 2));

        // nextUpdatedAt < expiry.
        feed.setRoundData(2, 120e8, expiry - 1, expiry - 1, 2);
        vm.expectRevert(ChainlinkPriceResolver.InvalidNextRound.selector);
        resolver.verifyResolution(ctx, data, _proof(false, 1, 2));

        // Returned roundId mismatch on the next round.
        feed.setRoundData(2, 120e8, expiry + 5, expiry + 5, 2);
        feed.setRawRoundIdOverride(2, 99);
        vm.expectRevert(ChainlinkPriceResolver.InvalidNextRound.selector);
        resolver.verifyResolution(ctx, data, _proof(false, 1, 2));
        feed.clearRawRoundIdOverride(2);

        // Reverting next round lookup.
        feed.setRoundRevert(2, true);
        vm.expectRevert(ChainlinkPriceResolver.InvalidNextRound.selector);
        resolver.verifyResolution(ctx, data, _proof(false, 1, 2));
        feed.setRoundRevert(2, false);

        // Sanity: adjacent round strictly after expiry is accepted.
        assertEq(uint256(resolver.verifyResolution(ctx, data, _proof(false, 1, 2))), 1);
    }

    function test_ExpiryGte_EndToEnd_CoreAndPool() public {
        uint64 nowTs = uint64(block.timestamp);
        uint64 expiry = nowTs + 1000;
        uint64 resolveDeadline = expiry + 2000;
        uint64 closeTime = nowTs + 100;
        bytes memory data = _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, 0);

        uint256 coreUp = _createLockedCoreBet(data, expiry, resolveDeadline);
        uint256 coreDown = _createLockedCoreBet(data, expiry, resolveDeadline);
        uint256 poolUp = _createPoolWithStakes(data, closeTime, expiry, resolveDeadline);
        uint256 poolDown = _createPoolWithStakes(data, closeTime, expiry, resolveDeadline);

        feed.setRoundData(1, 110e8, expiry - 10, expiry - 10, 1);
        feed.setRoundData(2, 120e8, expiry + 5, expiry + 5, 2);
        feed.setLatestRoundId(1);
        vm.warp(expiry + 1);

        bytes memory proof = _proof(false, 1, 2);
        core.resolve(coreUp, proof);
        assertEq(uint256(core.getBet(coreUp).finalOutcome), 1);
        pool.resolve(poolUp, proof);
        assertEq(uint256(pool.getPool(poolUp).finalOutcome), 1);

        feed.setRoundData(1, 90e8, expiry - 10, expiry - 10, 1);
        core.resolve(coreDown, proof);
        assertEq(uint256(core.getBet(coreDown).finalOutcome), 2);
        pool.resolve(poolDown, proof);
        assertEq(uint256(pool.getPool(poolDown).finalOutcome), 2);
    }

    function test_ExpiryLte_EndToEnd_CoreAndPool() public {
        uint64 nowTs = uint64(block.timestamp);
        uint64 expiry = nowTs + 1000;
        uint64 resolveDeadline = expiry + 2000;
        uint64 closeTime = nowTs + 100;
        bytes memory data = _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_LTE, MAX_STALENESS, 0);

        uint256 coreUp = _createLockedCoreBet(data, expiry, resolveDeadline);
        uint256 coreDown = _createLockedCoreBet(data, expiry, resolveDeadline);
        uint256 poolUp = _createPoolWithStakes(data, closeTime, expiry, resolveDeadline);
        uint256 poolDown = _createPoolWithStakes(data, closeTime, expiry, resolveDeadline);

        feed.setRoundData(1, 90e8, expiry - 10, expiry - 10, 1);
        feed.setRoundData(2, 120e8, expiry + 5, expiry + 5, 2);
        feed.setLatestRoundId(1);
        vm.warp(expiry + 1);

        bytes memory proof = _proof(false, 1, 2);
        core.resolve(coreUp, proof);
        assertEq(uint256(core.getBet(coreUp).finalOutcome), 1);
        pool.resolve(poolUp, proof);
        assertEq(uint256(pool.getPool(poolUp).finalOutcome), 1);

        feed.setRoundData(1, 110e8, expiry - 10, expiry - 10, 1);
        core.resolve(coreDown, proof);
        assertEq(uint256(core.getBet(coreDown).finalOutcome), 2);
        pool.resolve(poolDown, proof);
        assertEq(uint256(pool.getPool(poolDown).finalOutcome), 2);
    }

    // -------------------------------------------------------------------------
    // Cross-phase rollover anchoring
    // -------------------------------------------------------------------------

    function test_CrossPhaseRolloverAnchoring() public {
        uint64 expiry = uint64(block.timestamp) + 1000;
        uint64 resolveDeadline = expiry + 2000;
        bytes memory data = _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, 0);
        BetTypes.ResolveContext memory ctx = _ctx(expiry - 500, expiry, resolveDeadline, 2);
        vm.warp(expiry + 1);

        uint80 roundId = (uint80(1) << 64) | 500;
        uint80 nextRoundId = (uint80(2) << 64) | 1;
        uint80 missingSamePhase = (uint80(1) << 64) | 501;
        feed.setRoundData(roundId, 110e8, expiry - 10, expiry - 10, roundId);
        feed.setRoundData(nextRoundId, 120e8, expiry + 5, expiry + 5, nextRoundId);

        // Missing last same-phase round (getRoundData reverts) is accepted.
        assertEq(uint256(resolver.verifyResolution(ctx, data, _proof(false, roundId, nextRoundId))), 1);

        // Existing last same-phase round with updatedAt == 0 is also accepted.
        feed.setRoundData(missingSamePhase, 1, 0, 0, missingSamePhase);
        assertEq(uint256(resolver.verifyResolution(ctx, data, _proof(false, roundId, nextRoundId))), 1);

        // Existing last same-phase round with updatedAt > 0 blocks phase rollover.
        feed.setRoundData(missingSamePhase, 1, expiry + 1, expiry + 1, missingSamePhase);
        vm.expectRevert(ChainlinkPriceResolver.InvalidNextRound.selector);
        resolver.verifyResolution(ctx, data, _proof(false, roundId, nextRoundId));

        // Reset missingSamePhase back to updatedAt == 0 so subsequent assertions strictly test phase/round adjacency.
        feed.setRoundData(missingSamePhase, 1, 0, 0, missingSamePhase);
        assertEq(uint256(resolver.verifyResolution(ctx, data, _proof(false, roundId, nextRoundId))), 1);

        // Wrong round number inside the next phase.
        uint80 nextSamePhaseSecond = (uint80(2) << 64) | 2;
        feed.setRoundData(nextSamePhaseSecond, 120e8, expiry + 5, expiry + 5, nextSamePhaseSecond);
        vm.expectRevert(ChainlinkPriceResolver.InvalidNextRound.selector);
        resolver.verifyResolution(ctx, data, _proof(false, roundId, nextSamePhaseSecond));

        // Skipping a phase is rejected.
        uint80 nextPhaseThree = (uint80(3) << 64) | 1;
        feed.setRoundData(nextPhaseThree, 120e8, expiry + 5, expiry + 5, nextPhaseThree);
        vm.expectRevert(ChainlinkPriceResolver.InvalidNextRound.selector);
        resolver.verifyResolution(ctx, data, _proof(false, roundId, nextPhaseThree));
    }

    function test_PhaseMaxBoundaryDoesNotUnderflowOnNonMatchingNextRound() public {
        uint64 expiry = uint64(block.timestamp) + 1000;
        uint64 resolveDeadline = expiry + 2000;
        bytes memory data = _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, 0);
        BetTypes.ResolveContext memory ctx = _ctx(expiry - 500, expiry, resolveDeadline, 2);
        vm.warp(expiry + 1);

        uint80 roundId = (uint80(type(uint16).max) << 64) | 1;
        feed.setRoundData(roundId, 110e8, expiry - 10, expiry - 10, roundId);
        feed.setLatestRoundId(roundId);

        // Same phase but not roundId + 1 must revert cleanly, not panic on uint16 overflow.
        uint80 samePhaseWrong = (uint80(type(uint16).max) << 64) | 3;
        feed.setRoundData(samePhaseWrong, 120e8, expiry + 5, expiry + 5, samePhaseWrong);
        vm.expectRevert(ChainlinkPriceResolver.InvalidNextRound.selector);
        resolver.verifyResolution(ctx, data, _proof(false, roundId, samePhaseWrong));

        // Low phase after the max phase must also revert cleanly.
        uint80 lowPhase = (uint80(1) << 64) | 1;
        feed.setRoundData(lowPhase, 120e8, expiry + 5, expiry + 5, lowPhase);
        vm.expectRevert(ChainlinkPriceResolver.InvalidNextRound.selector);
        resolver.verifyResolution(ctx, data, _proof(false, roundId, lowPhase));

        // Sanity: adjacent same-phase round is still accepted.
        uint80 adjacent = roundId + 1;
        feed.setRoundData(adjacent, 120e8, expiry + 5, expiry + 5, adjacent);
        assertEq(uint256(resolver.verifyResolution(ctx, data, _proof(false, roundId, adjacent))), 1);
    }

    // -------------------------------------------------------------------------
    // nextRoundId == 0 latest round anchoring
    // -------------------------------------------------------------------------

    function test_NextRoundIdZero_LatestRoundAnchoring() public {
        uint64 expiry = uint64(block.timestamp) + 1000;
        uint64 resolveDeadline = expiry + 2000;
        bytes memory data = _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, 0);
        BetTypes.ResolveContext memory ctx = _ctx(expiry - 500, expiry, resolveDeadline, 2);
        bytes memory proof = _proof(false, 1, 0);

        feed.setRoundData(1, 110e8, expiry - 10, expiry - 10, 1);
        feed.setRoundData(2, 120e8, expiry + 10, expiry + 10, 2);
        feed.setLatestRoundId(1);

        // Same-block as expiry is rejected.
        vm.warp(expiry);
        vm.expectRevert(ChainlinkPriceResolver.InvalidNextRound.selector);
        resolver.verifyResolution(ctx, data, proof);

        // expiry + 1 with latestRoundId == roundId succeeds.
        vm.warp(expiry + 1);
        assertEq(uint256(resolver.verifyResolution(ctx, data, proof)), 1);

        // expiry + 1 but feed already moved on to the next round.
        feed.setLatestRoundId(2);
        vm.expectRevert(ChainlinkPriceResolver.InvalidNextRound.selector);
        resolver.verifyResolution(ctx, data, proof);
    }

    // -------------------------------------------------------------------------
    // TOUCH_GTE / TOUCH_LTE observation and challenge window
    // -------------------------------------------------------------------------

    function test_TouchGte_EarlyClaimAndExactBoundaries() public {
        uint64 expiry = uint64(block.timestamp) + 1000;
        uint64 observationStart = expiry - 500;
        uint64 resolveDeadline = expiry + 7200;
        bytes memory data =
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.TOUCH_GTE, MAX_STALENESS, TOUCH_WINDOW);
        BetTypes.ResolveContext memory ctx = _ctx(observationStart, expiry, resolveDeadline, 2);
        bytes memory proof = _proof(true, 1, 0);

        // Exact observationStart boundary, submitted before expiry.
        feed.setRoundData(1, 105e8, observationStart, observationStart, 1);
        vm.warp(observationStart);
        assertLt(block.timestamp, expiry);
        assertEq(uint256(resolver.verifyResolution(ctx, data, proof)), 1);

        // Exact expiry boundary.
        feed.setRoundData(1, 105e8, expiry, expiry, 1);
        vm.warp(expiry);
        assertEq(uint256(resolver.verifyResolution(ctx, data, proof)), 1);

        // Touch equality and an early timestamp before expiry.
        feed.setRoundData(1, TARGET_PRICE, observationStart + 10, observationStart + 10, 1);
        vm.warp(observationStart + 20);
        assertLt(block.timestamp, expiry);
        assertEq(uint256(resolver.verifyResolution(ctx, data, proof)), 1);
    }

    function test_TouchClaim_EndToEndEarlyResolution_CoreAndPool() public {
        uint64 nowTs = uint64(block.timestamp);
        uint64 expiry = nowTs + 1000;
        uint64 resolveDeadline = expiry + 7200;
        bytes memory data =
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.TOUCH_GTE, MAX_STALENESS, TOUCH_WINDOW);

        vm.prank(maker);
        uint256 betId = core.createBet(
            IOpenBetCore.CreateBetParams({
                taker: taker,
                token: address(token),
                resolver: address(resolver),
                makerStake: 1 ether,
                takerStake: 2 ether,
                acceptDeadline: nowTs + 100,
                expiry: expiry,
                resolveDeadline: resolveDeadline,
                termsHash: keccak256("core-terms"),
                resolverData: data
            })
        );
        vm.warp(nowTs + 50);
        vm.prank(taker);
        core.acceptBet(betId);
        uint64 lockedAt = uint64(block.timestamp);

        feed.setRoundData(1, 110e8, lockedAt, lockedAt, 1);
        vm.warp(lockedAt + 10);
        assertLt(block.timestamp, expiry);
        core.resolve(betId, _proof(true, 1, 0));
        assertEq(uint256(core.getBet(betId).finalOutcome), 1);

        uint64 closeTime = uint64(block.timestamp) + 100;
        uint256 poolId = _createPoolWithStakes(data, closeTime, expiry, resolveDeadline);
        vm.warp(closeTime);
        assertLt(block.timestamp, expiry);
        feed.setRoundData(2, 110e8, closeTime, closeTime, 2);
        pool.resolve(poolId, _proof(true, 2, 0));
        assertEq(uint256(pool.getPool(poolId).finalOutcome), 1);
    }

    function test_TouchMode_RejectsSpikesNonTriggeringAndInvalidRounds() public {
        uint64 expiry = uint64(block.timestamp) + 1000;
        uint64 observationStart = expiry - 500;
        uint64 resolveDeadline = expiry + 7200;
        bytes memory gte =
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.TOUCH_GTE, MAX_STALENESS, TOUCH_WINDOW);
        bytes memory lte =
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.TOUCH_LTE, MAX_STALENESS, TOUCH_WINDOW);
        BetTypes.ResolveContext memory ctx = _ctx(observationStart, expiry, resolveDeadline, 2);
        bytes memory proof = _proof(true, 1, 0);

        vm.warp(observationStart + 10);

        // Pre-observation spike.
        feed.setRoundData(1, 110e8, observationStart - 1, observationStart - 1, 1);
        vm.expectRevert(ChainlinkPriceResolver.RoundOutsideWindow.selector);
        resolver.verifyResolution(ctx, gte, proof);

        // Non-triggering prices.
        feed.setRoundData(1, 99e8, observationStart, observationStart, 1);
        vm.expectRevert(ChainlinkPriceResolver.TouchConditionNotMet.selector);
        resolver.verifyResolution(ctx, gte, proof);

        feed.setRoundData(1, 101e8, observationStart, observationStart, 1);
        vm.expectRevert(ChainlinkPriceResolver.TouchConditionNotMet.selector);
        resolver.verifyResolution(ctx, lte, proof);

        // TOUCH_LTE triggering at equality and below.
        feed.setRoundData(1, TARGET_PRICE, observationStart, observationStart, 1);
        assertEq(uint256(resolver.verifyResolution(ctx, lte, proof)), 1);

        feed.setRoundData(1, TARGET_PRICE - 1, observationStart, observationStart, 1);
        assertEq(uint256(resolver.verifyResolution(ctx, lte, proof)), 1);

        // Broken rounds must not falsely satisfy TOUCH_LTE (0 <= targetPrice).
        feed.setRoundData(1, 0, observationStart, observationStart, 1);
        vm.expectRevert(ChainlinkPriceResolver.InvalidRoundData.selector);
        resolver.verifyResolution(ctx, lte, proof);

        feed.setRoundData(1, -5, observationStart, observationStart, 1);
        vm.expectRevert(ChainlinkPriceResolver.InvalidRoundData.selector);
        resolver.verifyResolution(ctx, lte, proof);

        feed.setRoundData(1, 110e8, 0, 0, 1);
        vm.expectRevert(ChainlinkPriceResolver.InvalidRoundData.selector);
        resolver.verifyResolution(ctx, gte, proof);

        // Post-expiry spike.
        vm.warp(expiry + 1);
        feed.setRoundData(1, 110e8, expiry + 1, expiry + 1, 1);
        vm.expectRevert(ChainlinkPriceResolver.RoundOutsideWindow.selector);
        resolver.verifyResolution(ctx, gte, proof);
    }

    function test_TouchMode_RejectsPreObservationSpike_EndToEndCoreAndPool() public {
        uint64 nowTs = uint64(block.timestamp);
        uint64 expiry = nowTs + 1000;
        uint64 resolveDeadline = expiry + 7200;
        bytes memory data =
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.TOUCH_GTE, MAX_STALENESS, TOUCH_WINDOW);

        vm.prank(maker);
        uint256 betId = core.createBet(
            IOpenBetCore.CreateBetParams({
                taker: taker,
                token: address(token),
                resolver: address(resolver),
                makerStake: 1 ether,
                takerStake: 2 ether,
                acceptDeadline: nowTs + 100,
                expiry: expiry,
                resolveDeadline: resolveDeadline,
                termsHash: keccak256("core-terms"),
                resolverData: data
            })
        );
        vm.warp(nowTs + 50);
        vm.prank(taker);
        core.acceptBet(betId);

        // Spike between bet creation and acceptBet (before lockedAt observation start).
        feed.setRoundData(1, 110e8, nowTs + 25, nowTs + 25, 1);
        vm.expectRevert(ChainlinkPriceResolver.RoundOutsideWindow.selector);
        core.resolve(betId, _proof(true, 1, 0));

        uint64 closeTime = nowTs + 200;
        uint256 poolId = _createPoolWithStakes(data, closeTime, expiry, resolveDeadline);
        // Spike before bettingCloseTime (observation start for the pool).
        feed.setRoundData(2, 110e8, closeTime - 1, closeTime - 1, 2);
        vm.warp(closeTime);
        vm.expectRevert(ChainlinkPriceResolver.RoundOutsideWindow.selector);
        pool.resolve(poolId, _proof(true, 2, 0));
    }

    function test_TouchMode_NoTouchClaimChallengeWindow() public {
        uint64 expiry = uint64(block.timestamp) + 1000;
        uint64 observationStart = expiry - 500;
        uint64 resolveDeadline = expiry + 7200;
        bytes memory gte =
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.TOUCH_GTE, MAX_STALENESS, TOUCH_WINDOW);
        bytes memory lte =
            _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.TOUCH_LTE, MAX_STALENESS, TOUCH_WINDOW);
        BetTypes.ResolveContext memory ctx = _ctx(observationStart, expiry, resolveDeadline, 2);
        bytes memory noTouchProof = _proof(false, 0, 0);

        vm.warp(expiry - 1);
        vm.expectRevert(ChainlinkPriceResolver.ExpiryNotReached.selector);
        resolver.verifyResolution(ctx, gte, noTouchProof);
        vm.expectRevert(ChainlinkPriceResolver.ExpiryNotReached.selector);
        resolver.verifyResolution(ctx, lte, noTouchProof);

        vm.warp(expiry);
        vm.expectRevert(ChainlinkPriceResolver.TouchChallengeWindowActive.selector);
        resolver.verifyResolution(ctx, gte, noTouchProof);
        vm.expectRevert(ChainlinkPriceResolver.TouchChallengeWindowActive.selector);
        resolver.verifyResolution(ctx, lte, noTouchProof);

        vm.warp(uint256(expiry) + uint256(TOUCH_WINDOW) - 1);
        vm.expectRevert(ChainlinkPriceResolver.TouchChallengeWindowActive.selector);
        resolver.verifyResolution(ctx, gte, noTouchProof);
        vm.expectRevert(ChainlinkPriceResolver.TouchChallengeWindowActive.selector);
        resolver.verifyResolution(ctx, lte, noTouchProof);

        vm.warp(uint256(expiry) + uint256(TOUCH_WINDOW));
        assertEq(uint256(resolver.verifyResolution(ctx, gte, noTouchProof)), 2);
        assertEq(uint256(resolver.verifyResolution(ctx, lte, noTouchProof)), 2);
    }

    // -------------------------------------------------------------------------
    // L2 sequencer uptime feed
    // -------------------------------------------------------------------------

    function test_SequencerDownReverts() public {
        uint64 expiry = uint64(block.timestamp) + 1000;
        uint64 resolveDeadline = expiry + 2000;
        (bytes memory data, bytes memory proof) = _validExpirySetup(expiry);
        BetTypes.ResolveContext memory ctx = _ctx(expiry - 500, expiry, resolveDeadline, 2);
        vm.warp(expiry + 10);

        sequencer.setStatus(1, 1);
        vm.expectRevert(ChainlinkPriceResolver.SequencerDown.selector);
        resolver.verifyResolution(ctx, data, proof);
    }

    function test_SequencerGracePeriodChecks() public {
        uint64 expiry = uint64(block.timestamp) + 1000;
        uint64 resolveDeadline = expiry + 2000;
        (bytes memory data, bytes memory proof) = _validExpirySetup(expiry);
        BetTypes.ResolveContext memory ctx = _ctx(expiry - 500, expiry, resolveDeadline, 2);
        vm.warp(expiry + 10);
        uint256 nowTs = block.timestamp;

        // Exactly at the grace period boundary (3600) reverts.
        sequencer.setStatus(0, nowTs - 3600);
        vm.expectRevert(ChainlinkPriceResolver.SequencerGracePeriodNotOver.selector);
        resolver.verifyResolution(ctx, data, proof);

        // Less than 3600 reverts.
        sequencer.setStatus(0, nowTs - 1200);
        vm.expectRevert(ChainlinkPriceResolver.SequencerGracePeriodNotOver.selector);
        resolver.verifyResolution(ctx, data, proof);

        // startedAt == 0 reverts.
        sequencer.setStatus(0, 0);
        vm.expectRevert(ChainlinkPriceResolver.SequencerGracePeriodNotOver.selector);
        resolver.verifyResolution(ctx, data, proof);

        // startedAt > block.timestamp reverts.
        sequencer.setStatus(0, nowTs + 100);
        vm.expectRevert(ChainlinkPriceResolver.SequencerGracePeriodNotOver.selector);
        resolver.verifyResolution(ctx, data, proof);

        // startedAt == block.timestamp reverts.
        sequencer.setStatus(0, nowTs);
        vm.expectRevert(ChainlinkPriceResolver.SequencerGracePeriodNotOver.selector);
        resolver.verifyResolution(ctx, data, proof);

        // 3601 seconds after start succeeds.
        sequencer.setStatus(0, nowTs - 3601);
        assertEq(uint256(resolver.verifyResolution(ctx, data, proof)), 1);
    }

    function test_SequencerCheckSkippedWhenFeedIsZeroAddress() public {
        uint64 expiry = uint64(block.timestamp) + 1000;
        uint64 resolveDeadline = expiry + 2000;
        (bytes memory data, bytes memory proof) = _validExpirySetup(expiry);
        BetTypes.ResolveContext memory ctx = _ctx(expiry - 500, expiry, resolveDeadline, 2);
        vm.warp(expiry + 10);

        sequencer.setStatus(1, 1);
        vm.expectRevert(ChainlinkPriceResolver.SequencerDown.selector);
        resolver.verifyResolution(ctx, data, proof);

        assertEq(uint256(resolverNoSequencer.verifyResolution(ctx, data, proof)), 1);
    }

    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------

    function _fund(address account) internal {
        token.mint(account, 1_000_000 ether);
        vm.startPrank(account);
        token.approve(address(core), type(uint256).max);
        token.approve(address(pool), type(uint256).max);
        vm.stopPrank();
    }

    function _config(
        address priceFeed,
        int256 targetPrice,
        BetTypes.PriceMode mode,
        uint64 maxStaleness,
        uint64 touchChallengeWindow
    ) internal pure returns (bytes memory) {
        return abi.encode(
            BetTypes.ChainlinkConfig({
                priceFeed: priceFeed,
                targetPrice: targetPrice,
                mode: mode,
                maxStaleness: maxStaleness,
                touchChallengeWindow: touchChallengeWindow
            })
        );
    }

    function _proof(bool isTouchClaim, uint80 roundId, uint80 nextRoundId) internal pure returns (bytes memory) {
        return
            abi.encode(
                BetTypes.ChainlinkProof({isTouchClaim: isTouchClaim, roundId: roundId, nextRoundId: nextRoundId})
            );
    }

    function _ctx(uint64 observationStart, uint64 expiry, uint64 resolveDeadline, uint8 numOutcomes)
        internal
        view
        returns (BetTypes.ResolveContext memory)
    {
        return BetTypes.ResolveContext({
            core: address(core),
            marketId: 1,
            numOutcomes: numOutcomes,
            observationStart: observationStart,
            expiry: expiry,
            resolveDeadline: resolveDeadline
        });
    }

    function _validExpirySetup(uint64 expiry) internal returns (bytes memory data, bytes memory proof) {
        data = _config(address(feed), TARGET_PRICE, BetTypes.PriceMode.EXPIRY_GTE, MAX_STALENESS, 0);
        feed.setRoundData(1, 110e8, expiry - 10, expiry - 10, 1);
        feed.setRoundData(2, 120e8, expiry + 5, expiry + 5, 2);
        feed.setLatestRoundId(1);
        proof = _proof(false, 1, 2);
    }

    function _createLockedCoreBet(bytes memory resolverData, uint64 expiry, uint64 resolveDeadline)
        internal
        returns (uint256 betId)
    {
        uint64 nowTs = uint64(block.timestamp);
        vm.prank(maker);
        betId = core.createBet(
            IOpenBetCore.CreateBetParams({
                taker: taker,
                token: address(token),
                resolver: address(resolver),
                makerStake: 1 ether,
                takerStake: 2 ether,
                acceptDeadline: nowTs + 50,
                expiry: expiry,
                resolveDeadline: resolveDeadline,
                termsHash: keccak256("core-terms"),
                resolverData: resolverData
            })
        );
        vm.prank(taker);
        core.acceptBet(betId);
    }

    function _createPoolWithStakes(
        bytes memory resolverData,
        uint64 bettingCloseTime,
        uint64 expiry,
        uint64 resolveDeadline
    ) internal returns (uint256 poolId) {
        vm.prank(maker);
        poolId = pool.createPool(
            IOpenBetPool.CreatePoolParams({
                token: address(token),
                resolver: address(resolver),
                gateSigner: address(0),
                bettingCloseTime: bettingCloseTime,
                expiry: expiry,
                resolveDeadline: resolveDeadline,
                numOutcomes: 2,
                maxStakePerUser: 0,
                termsHash: keccak256("pool-terms"),
                resolverData: resolverData
            })
        );
        vm.prank(bettor1);
        pool.placeBet(poolId, 1, 10 ether, 0, "");
        vm.prank(bettor2);
        pool.placeBet(poolId, 2, 10 ether, 0, "");
    }
}
