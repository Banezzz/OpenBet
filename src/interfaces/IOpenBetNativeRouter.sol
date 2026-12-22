// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IOpenBetCore} from "./IOpenBetCore.sol";
import {IOpenBetPool} from "./IOpenBetPool.sol";
import {IOpenBetOrder} from "./IOpenBetOrder.sol";

/// @title IOpenBetNativeRouter
/// @notice Permit and native-ETH entry router for the OpenBet contracts. All protocol targets
///         are immutable constructor-bound addresses, never caller-supplied.
interface IOpenBetNativeRouter {
    struct PermitParams {
        uint256 value;
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    // --- Custom Errors ---
    error ZeroAddress();
    error RouterMismatch();
    error InvalidPermitAmount();
    error UnsupportedToken();
    error UnsupportedTokenTransfer();
    error InvalidMsgValue();
    error InvalidMarketKind();
    error DirectEthTransferForbidden();
    error EthTransferFailed();

    // --- Immutable views ---
    function WETH() external view returns (address);
    function CORE() external view returns (address);
    function POOL() external view returns (address);
    function ORDER() external view returns (address);
    function OPTIMISTIC_RESOLVER() external view returns (address);

    // --- Permit-routed ERC-20 entries ---
    function createBetWithPermit(IOpenBetCore.CreateBetParams calldata params, PermitParams calldata permit)
        external
        returns (uint256 betId);
    function acceptBetWithPermit(uint256 betId, PermitParams calldata permit) external;
    function placeBetWithPermit(
        uint256 poolId,
        uint8 outcomeId,
        uint256 amount,
        uint256 gateDeadline,
        bytes calldata gateSig,
        PermitParams calldata permit
    ) external;
    function createOrderWithPermit(IOpenBetOrder.CreateOrderParams calldata params, PermitParams calldata permit)
        external
        returns (uint256 orderId);
    function fillOrderWithPermit(
        uint256 orderId,
        uint256 fillAmount,
        uint256 gateDeadline,
        bytes calldata gateSig,
        PermitParams calldata permit
    ) external;
    function proposeOutcomeWithPermit(
        address core,
        uint8 marketKind,
        uint256 marketId,
        uint8 proposedOutcome,
        PermitParams calldata permit
    ) external;
    function challengeWithPermit(address core, uint256 marketId, PermitParams calldata permit) external;

    // --- Native ETH routed entries (WETH collateral markets only) ---
    function createBetWithEth(IOpenBetCore.CreateBetParams calldata params) external payable returns (uint256 betId);
    function acceptBetWithEth(uint256 betId) external payable;
    function placeBetWithEth(uint256 poolId, uint8 outcomeId, uint256 gateDeadline, bytes calldata gateSig)
        external
        payable;
    function createOrderWithEth(IOpenBetOrder.CreateOrderParams calldata params)
        external
        payable
        returns (uint256 orderId);
    function fillOrderWithEth(uint256 orderId, uint256 gateDeadline, bytes calldata gateSig) external payable;
    function proposeOutcomeWithEth(address core, uint8 marketKind, uint256 marketId, uint8 proposedOutcome)
        external
        payable;
    function challengeWithEth(address core, uint256 marketId) external payable;

    // --- Native ETH unwrap claim & refund entries (WETH collateral markets only) ---
    function cancelBetWithEth(uint256 betId, address payable recipient) external;
    function claimBetWithEth(uint256 betId, address payable recipient) external;
    function claimPoolWithEth(uint256 poolId, address payable recipient) external;
    function cancelOrderWithEth(uint256 orderId, address payable recipient) external;
    function withdrawUnmatchedOrderWithEth(uint256 orderId, address payable recipient) external;
    function claimOrderWithEth(uint256 orderId, address payable recipient) external;
    function claimOptimisticBondWithEth(address core, uint256 marketId, address payable recipient) external;
}
