// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AggregatorV3Interface} from "../../src/interfaces/AggregatorV3Interface.sol";

/// @notice Programmable Chainlink AggregatorV3 mock with full uint80 phase/round control.
contract MockAggregatorV3 is AggregatorV3Interface {
    struct RoundData {
        int256 answer;
        uint256 startedAt;
        uint256 updatedAt;
        uint80 answeredInRound;
    }

    uint8 private _decimals = 8;
    uint80 private _latestRoundId;

    mapping(uint80 => RoundData) private _rounds;
    mapping(uint80 => bool) private _roundExists;
    mapping(uint80 => bool) private _roundReverts;
    mapping(uint80 => bool) private _hasRawRoundIdOverride;
    mapping(uint80 => uint80) private _rawRoundIdOverride;

    function setDecimals(uint8 newDecimals) external {
        _decimals = newDecimals;
    }

    function setRoundData(uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
        external
    {
        _rounds[roundId] =
            RoundData({answer: answer, startedAt: startedAt, updatedAt: updatedAt, answeredInRound: answeredInRound});
        _roundExists[roundId] = true;
    }

    function setLatestRoundId(uint80 roundId) external {
        _latestRoundId = roundId;
    }

    function setRoundRevert(uint80 roundId, bool shouldRevert) external {
        _roundReverts[roundId] = shouldRevert;
    }

    function setRawRoundIdOverride(uint80 queryId, uint80 returnedId) external {
        _hasRawRoundIdOverride[queryId] = true;
        _rawRoundIdOverride[queryId] = returnedId;
    }

    function clearRawRoundIdOverride(uint80 queryId) external {
        _hasRawRoundIdOverride[queryId] = false;
        _rawRoundIdOverride[queryId] = 0;
    }

    function decimals() external view override returns (uint8) {
        return _decimals;
    }

    function description() external pure override returns (string memory) {
        return "MockAggregatorV3";
    }

    function version() external pure override returns (uint256) {
        return 4;
    }

    function getRoundData(uint80 roundId) public view override returns (uint80, int256, uint256, uint256, uint80) {
        if (_roundReverts[roundId]) revert("MockAggregatorV3: round reverted");
        if (!_roundExists[roundId]) revert("MockAggregatorV3: no data present");

        RoundData storage round = _rounds[roundId];
        uint80 returnedRoundId = _hasRawRoundIdOverride[roundId] ? _rawRoundIdOverride[roundId] : roundId;
        return (returnedRoundId, round.answer, round.startedAt, round.updatedAt, round.answeredInRound);
    }

    function latestRoundData() external view override returns (uint80, int256, uint256, uint256, uint80) {
        return getRoundData(_latestRoundId);
    }
}
