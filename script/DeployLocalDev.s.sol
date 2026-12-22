// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {console2} from "forge-std/console2.sol";

import {DeployOpenBet} from "./DeployOpenBet.s.sol";
import {LocalDevAggregatorV3, LocalDevERC20, LocalDevWETH9} from "./LocalDevMocks.sol";

/// @title DeployLocalDev
/// @notice One-command local Anvil deployment: OpenBet contracts without a sequencer feed,
///         mintable mock tokens (6-decimal mUSDC / 18-decimal mWETH), and a local ETH/USD feed.
contract DeployLocalDev is DeployOpenBet {
    uint256 internal constant MOCK_USDC_SUPPLY = 100_000e6;
    uint256 internal constant MOCK_WETH_SUPPLY = 100e18;
    int256 internal constant INITIAL_ETH_USD_ANSWER = 3000e8;

    address public mockUsdc;
    address public mockWeth;
    address public ethUsdFeed;
    address public mockWeth9;

    function run() external override returns (DeploymentResult memory res) {
        address recipient = msg.sender;

        vm.startBroadcast();
        res = deployWithFeed(address(0));

        LocalDevERC20 usdc = new LocalDevERC20("Mock USD Coin", "mUSDC", 6);
        usdc.mint(recipient, MOCK_USDC_SUPPLY);

        LocalDevERC20 weth = new LocalDevERC20("Mock Wrapped Ether", "mWETH", 18);
        weth.mint(recipient, MOCK_WETH_SUPPLY);

        LocalDevAggregatorV3 feed = new LocalDevAggregatorV3("ETH / USD", 8, INITIAL_ETH_USD_ANSWER);
        LocalDevWETH9 weth9 = new LocalDevWETH9();
        vm.stopBroadcast();

        mockUsdc = address(usdc);
        mockWeth = address(weth);
        ethUsdFeed = address(feed);
        mockWeth9 = address(weth9);

        _logDeployment(res);
        console2.log("Local dev mocks complete");
        console2.log("  mUSDC:", mockUsdc);
        console2.log("  mWETH:", mockWeth);
        console2.log("  ETH/USD feed:", ethUsdFeed);
        console2.log("  WETH9:", mockWeth9);
    }
}
