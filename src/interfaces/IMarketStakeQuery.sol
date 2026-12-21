// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IMarketStakeQuery {
    /// @notice Returns true if `account` has financial exposure in `marketId`
    function hasStake(uint256 marketId, address account) external view returns (bool);
}
