// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BetTypes} from "../libraries/BetTypes.sol";

interface IResolver {
    /// @notice Called during market creation to fail fast on invalid resolver parameters
    function validateConfig(uint8 numOutcomes, uint64 expiry, uint64 resolveDeadline, bytes calldata resolverData)
        external
        view;

    /// @notice Stateless verification returning 0 (VOID) or 1..ctx.numOutcomes
    function verifyResolution(BetTypes.ResolveContext calldata ctx, bytes calldata resolverData, bytes calldata proof)
        external
        view
        returns (uint8 outcome);
}
