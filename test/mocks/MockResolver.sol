// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BetTypes} from "../../src/libraries/BetTypes.sol";
import {IResolver} from "../../src/interfaces/IResolver.sol";

/// @notice Programmable resolver mock returning arbitrary outcomes (including out-of-range values)
///         and optionally reverting on config validation or resolution.
contract MockResolver is IResolver {
    error MockResolverConfigRevert();
    error MockResolverVerifyRevert();

    uint8 public outcomeToReturn;
    bool public configShouldRevert;
    bool public verifyShouldRevert;

    function setOutcome(uint8 newOutcome) external {
        outcomeToReturn = newOutcome;
    }

    function setConfigShouldRevert(bool shouldRevert) external {
        configShouldRevert = shouldRevert;
    }

    function setValidateRevert(bool shouldRevert) external {
        configShouldRevert = shouldRevert;
    }

    function setShouldRevert(bool shouldRevert) external {
        verifyShouldRevert = shouldRevert;
    }

    function setVerifyRevert(bool shouldRevert) external {
        verifyShouldRevert = shouldRevert;
    }

    function validateConfig(uint8, uint64, uint64, bytes calldata) external view override {
        if (configShouldRevert) revert MockResolverConfigRevert();
    }

    function verifyResolution(BetTypes.ResolveContext calldata, bytes calldata, bytes calldata)
        external
        view
        override
        returns (uint8)
    {
        if (verifyShouldRevert) revert MockResolverVerifyRevert();
        return outcomeToReturn;
    }
}
