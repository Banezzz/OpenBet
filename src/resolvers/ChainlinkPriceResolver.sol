// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AggregatorV3Interface} from "../interfaces/AggregatorV3Interface.sol";
import {IResolver} from "../interfaces/IResolver.sol";
import {BetTypes} from "../libraries/BetTypes.sol";

/// @title ChainlinkPriceResolver
/// @notice Stateless Chainlink price resolver supporting European expiry anchoring
///         and American touch claims, with successor-round anchoring, cross-phase
///         migration handling, and L2 sequencer uptime checks.
contract ChainlinkPriceResolver is IResolver {
    AggregatorV3Interface public immutable SEQUENCER_UPTIME_FEED;

    error UnsupportedOutcomeCount();
    error InvalidPriceFeed();
    error InvalidTargetPrice();
    error InvalidMaxStaleness();
    error InvalidTouchChallengeWindow();
    error SequencerDown();
    error SequencerGracePeriodNotOver();
    error ExpiryNotReached();
    error TouchChallengeWindowActive();
    error InvalidRoundData();
    error StalePrice();
    error RoundOutsideWindow();
    error InvalidNextRound();
    error TouchConditionNotMet();

    constructor(address sequencerUptimeFeed_) {
        SEQUENCER_UPTIME_FEED = AggregatorV3Interface(sequencerUptimeFeed_);
    }

    // -------------------------------------------------------------------------
    // IResolver
    // -------------------------------------------------------------------------

    function validateConfig(uint8 numOutcomes, uint64 expiry, uint64 resolveDeadline, bytes calldata resolverData)
        external
        pure
        override
    {
        BetTypes.ChainlinkConfig memory cfg = abi.decode(resolverData, (BetTypes.ChainlinkConfig));
        _validateConfig(numOutcomes, expiry, resolveDeadline, cfg);
    }

    function verifyResolution(BetTypes.ResolveContext calldata ctx, bytes calldata resolverData, bytes calldata proof)
        external
        view
        override
        returns (uint8)
    {
        _checkSequencerUptime();

        BetTypes.ChainlinkConfig memory cfg = abi.decode(resolverData, (BetTypes.ChainlinkConfig));
        _validateConfig(ctx.numOutcomes, ctx.expiry, ctx.resolveDeadline, cfg);

        BetTypes.ChainlinkProof memory p = abi.decode(proof, (BetTypes.ChainlinkProof));

        if (cfg.mode == BetTypes.PriceMode.EXPIRY_GTE || cfg.mode == BetTypes.PriceMode.EXPIRY_LTE) {
            return _verifyExpiry(ctx, cfg, p);
        }
        return _verifyTouch(ctx, cfg, p);
    }

    // -------------------------------------------------------------------------
    // Internal validation
    // -------------------------------------------------------------------------

    function _validateConfig(
        uint8 numOutcomes,
        uint64 expiry,
        uint64 resolveDeadline,
        BetTypes.ChainlinkConfig memory cfg
    ) private pure {
        if (numOutcomes != 2) revert UnsupportedOutcomeCount();
        if (cfg.priceFeed == address(0)) revert InvalidPriceFeed();
        if (cfg.targetPrice <= 0) revert InvalidTargetPrice();
        if (cfg.maxStaleness < BetTypes.MIN_MAX_STALENESS) revert InvalidMaxStaleness();

        if (cfg.mode == BetTypes.PriceMode.EXPIRY_GTE || cfg.mode == BetTypes.PriceMode.EXPIRY_LTE) {
            if (cfg.touchChallengeWindow != 0) revert InvalidTouchChallengeWindow();
        } else {
            if (
                cfg.touchChallengeWindow < BetTypes.MIN_TOUCH_CHALLENGE_WINDOW
                    || uint256(expiry) + uint256(cfg.touchChallengeWindow) > uint256(resolveDeadline)
            ) revert InvalidTouchChallengeWindow();
        }
    }

    function _checkSequencerUptime() private view {
        AggregatorV3Interface feed = SEQUENCER_UPTIME_FEED;
        if (address(feed) == address(0)) return;

        (, int256 sequencerAnswer, uint256 startedAt,,) = feed.latestRoundData();
        if (sequencerAnswer != 0) revert SequencerDown();
        if (
            startedAt == 0 || block.timestamp <= startedAt
                || block.timestamp - startedAt <= BetTypes.SEQUENCER_GRACE_PERIOD
        ) revert SequencerGracePeriodNotOver();
    }

    // -------------------------------------------------------------------------
    // EXPIRY_GTE / EXPIRY_LTE
    // -------------------------------------------------------------------------

    function _verifyExpiry(
        BetTypes.ResolveContext calldata ctx,
        BetTypes.ChainlinkConfig memory cfg,
        BetTypes.ChainlinkProof memory p
    ) private view returns (uint8) {
        if (block.timestamp < ctx.expiry) revert ExpiryNotReached();

        AggregatorV3Interface feed = AggregatorV3Interface(cfg.priceFeed);
        (int256 answer, uint256 updatedAt) = _getValidRound(feed, p.roundId);

        if (updatedAt > ctx.expiry) revert RoundOutsideWindow();
        if (ctx.expiry - updatedAt > cfg.maxStaleness) revert StalePrice();

        _validateExpiryAnchor(feed, ctx, p);

        if (cfg.mode == BetTypes.PriceMode.EXPIRY_GTE) {
            return answer >= cfg.targetPrice ? BetTypes.OUTCOME_MAKER_WINS : BetTypes.OUTCOME_TAKER_WINS;
        }
        return answer <= cfg.targetPrice ? BetTypes.OUTCOME_MAKER_WINS : BetTypes.OUTCOME_TAKER_WINS;
    }

    function _validateExpiryAnchor(
        AggregatorV3Interface feed,
        BetTypes.ResolveContext calldata ctx,
        BetTypes.ChainlinkProof memory p
    ) private view {
        if (p.nextRoundId == 0) {
            if (block.timestamp <= ctx.expiry) revert InvalidNextRound();
            try feed.latestRoundData() returns (uint80 latestRoundId, int256, uint256, uint256, uint80) {
                if (latestRoundId != p.roundId) revert InvalidNextRound();
            } catch {
                revert InvalidNextRound();
            }
            return;
        }

        uint80 nextRoundId = p.nextRoundId;
        try feed.getRoundData(nextRoundId) returns (
            uint80 returnedRoundId, int256, uint256, uint256 nextUpdatedAt, uint80
        ) {
            if (returnedRoundId != nextRoundId || nextUpdatedAt <= ctx.expiry) revert InvalidNextRound();
        } catch {
            revert InvalidNextRound();
        }

        if (!_isAdjacentNextRound(feed, p.roundId, nextRoundId)) revert InvalidNextRound();
    }

    function _isAdjacentNextRound(AggregatorV3Interface feed, uint80 roundId, uint80 nextRoundId)
        private
        view
        returns (bool)
    {
        if (roundId < type(uint80).max && nextRoundId == roundId + 1) return true;

        if (
            uint256(nextRoundId >> 64) == uint256(roundId >> 64) + 1 && uint64(nextRoundId) == 1
                && _isNextSamePhaseRoundMissing(feed, roundId)
        ) {
            return true;
        }
        return false;
    }

    function _isNextSamePhaseRoundMissing(AggregatorV3Interface feed, uint80 roundId) private view returns (bool) {
        if (roundId == type(uint80).max) return true;
        try feed.getRoundData(roundId + 1) returns (uint80, int256, uint256, uint256 updatedAt, uint80) {
            return updatedAt == 0;
        } catch {
            return true;
        }
    }

    // -------------------------------------------------------------------------
    // TOUCH_GTE / TOUCH_LTE
    // -------------------------------------------------------------------------

    function _verifyTouch(
        BetTypes.ResolveContext calldata ctx,
        BetTypes.ChainlinkConfig memory cfg,
        BetTypes.ChainlinkProof memory p
    ) private view returns (uint8) {
        if (!p.isTouchClaim) {
            if (block.timestamp < ctx.expiry) revert ExpiryNotReached();
            if (block.timestamp < uint256(ctx.expiry) + uint256(cfg.touchChallengeWindow)) {
                revert TouchChallengeWindowActive();
            }
            return BetTypes.OUTCOME_TAKER_WINS;
        }

        AggregatorV3Interface feed = AggregatorV3Interface(cfg.priceFeed);
        (int256 answer, uint256 updatedAt) = _getValidRound(feed, p.roundId);
        if (updatedAt < ctx.observationStart || updatedAt > ctx.expiry) revert RoundOutsideWindow();

        if (cfg.mode == BetTypes.PriceMode.TOUCH_GTE) {
            if (answer < cfg.targetPrice) revert TouchConditionNotMet();
        } else {
            if (answer > cfg.targetPrice) revert TouchConditionNotMet();
        }
        return BetTypes.OUTCOME_MAKER_WINS;
    }

    // -------------------------------------------------------------------------
    // Shared round validation
    // -------------------------------------------------------------------------

    function _getValidRound(AggregatorV3Interface feed, uint80 expectedRoundId)
        internal
        view
        returns (int256 answer, uint256 updatedAt)
    {
        uint80 returnedRoundId = 0;
        try feed.getRoundData(expectedRoundId) returns (
            uint80 roundId_, int256 answer_, uint256, uint256 updatedAt_, uint80
        ) {
            returnedRoundId = roundId_;
            answer = answer_;
            updatedAt = updatedAt_;
        } catch {
            revert InvalidRoundData();
        }
        if (returnedRoundId != expectedRoundId || updatedAt == 0 || answer <= 0) revert InvalidRoundData();
    }
}
