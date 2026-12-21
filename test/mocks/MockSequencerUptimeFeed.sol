// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AggregatorV3Interface} from "../../src/interfaces/AggregatorV3Interface.sol";

/// @notice Programmable L2 sequencer uptime feed mock.
/// @dev Defaults to sequencer up (`answer = 0`) with `startedAt = 1`, `updatedAt = 1`, `roundId = 1`.
contract MockSequencerUptimeFeed is AggregatorV3Interface {
    uint80 private constant ROUND_ID = 1;

    int256 private _answer = 0;
    uint256 private _startedAt = 1;
    uint256 private _updatedAt = 1;

    function setStatus(int256 answer, uint256 startedAt) external {
        _answer = answer;
        _startedAt = startedAt;
    }

    function decimals() external pure override returns (uint8) {
        return 0;
    }

    function description() external pure override returns (string memory) {
        return "MockSequencerUptimeFeed";
    }

    function version() external pure override returns (uint256) {
        return 1;
    }

    function getRoundData(uint80) external view override returns (uint80, int256, uint256, uint256, uint80) {
        return (ROUND_ID, _answer, _startedAt, _updatedAt, ROUND_ID);
    }

    function latestRoundData() external view override returns (uint80, int256, uint256, uint256, uint80) {
        return (ROUND_ID, _answer, _startedAt, _updatedAt, ROUND_ID);
    }
}
