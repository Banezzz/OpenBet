// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BetTypes} from "../libraries/BetTypes.sol";
import {IMarketStakeQuery} from "./IMarketStakeQuery.sol";

/// @title IOpenBetOrder
/// @notice Interface for multi-fill fixed-odds orders with additive per-fill maker matching and zero dust.
interface IOpenBetOrder is IMarketStakeQuery {
    struct CreateOrderParams {
        address token;
        address resolver;
        address gateSigner; // address(0) = public order; non-zero = EIP-712 OrderInvite required
        uint256 totalMakerStake;
        uint256 totalTakerStake;
        uint256 minFillAmount; // 0 = any >= 1; tail-clamped to min(minFillAmount, remainingCapacity)
        uint256 maxFillPerUser; // 0 = unlimited
        uint64 fillCloseTime;
        uint64 expiry;
        uint64 resolveDeadline;
        bytes32 termsHash;
        bytes resolverData;
    }

    // --- Custom Errors ---
    error ZeroAddress();
    error ZeroAmount();
    error UnsupportedToken();
    error UnsupportedTokenTransfer();
    error InvalidFillLimits();
    error InvalidDeadlines();
    error InvalidOutcome();
    error InvalidStatus(BetTypes.OrderStatus expected, BetTypes.OrderStatus actual);
    error UnauthorizedCaller();
    error SelfBetForbidden();
    error FillingClosed();
    error FillingNotClosed();
    error OrderCapacityExceeded();
    error BelowMinFill();
    error MaxStakeExceeded();
    error InviteExpired();
    error InvalidInviteSignature();
    error FillTooSmall();
    error OrderAlreadyFilled();
    error OrderNotUnmatched();
    error OrderNotPartiallyFilled();
    error AlreadyClaimed();
    error NothingToClaim();
    error ResolveDeadlinePassed();
    error ResolveDeadlineNotReached();
    error OrderUnmatched();

    // --- Events ---
    event OrderCreated(
        uint256 indexed orderId,
        address indexed maker,
        address token,
        address resolver,
        address gateSigner,
        uint256 totalMakerStake,
        uint256 totalTakerStake,
        uint256 minFillAmount,
        uint256 maxFillPerUser,
        uint64 fillCloseTime,
        uint64 expiry,
        uint64 resolveDeadline,
        bytes32 termsHash
    );
    event OrderFilled(
        uint256 indexed orderId,
        address indexed filler,
        uint256 fillAmount,
        uint256 matchedMakerSlice,
        uint256 filledTakerStake,
        uint256 matchedMakerStake
    );
    event OrderCancelled(uint256 indexed orderId, address indexed maker, address recipient, uint256 refundAmount);
    event OrderResolved(uint256 indexed orderId, uint8 outcome, uint8 resolutionPath); // 1=Resolver, 2=UnmatchedVoid, 3=TimeoutVoid
    event OrderUnmatchedWithdrawn(uint256 indexed orderId, address indexed maker, address recipient, uint256 amount);
    event OrderClaimed(uint256 indexed orderId, address indexed account, address indexed recipient, uint256 amount);

    // --- Functions ---
    function createOrder(CreateOrderParams calldata params) external returns (uint256 orderId);
    function createOrderFromRouter(address maker, CreateOrderParams calldata params) external returns (uint256 orderId);
    function fillOrder(uint256 orderId, uint256 fillAmount, uint256 gateDeadline, bytes calldata gateSig) external;
    function fillOrderFromRouter(
        address filler,
        uint256 orderId,
        uint256 fillAmount,
        uint256 gateDeadline,
        bytes calldata gateSig
    ) external;
    function cancelOrder(uint256 orderId, address recipient) external;
    function cancelOrderFromRouter(address maker, uint256 orderId, address recipient) external;
    function voidUnmatchedOrder(uint256 orderId) external;
    function withdrawUnmatched(uint256 orderId, address recipient) external;
    function withdrawUnmatchedFromRouter(address maker, uint256 orderId, address recipient) external;
    function resolve(uint256 orderId, bytes calldata proof) external;
    function triggerTimeoutVoid(uint256 orderId) external;
    function claim(uint256 orderId, address recipient) external;
    function claimFromRouter(address account, uint256 orderId, address recipient) external;

    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function hashOrderInvite(uint256 orderId, address filler, uint256 deadline) external view returns (bytes32);
    function getOrder(uint256 orderId) external view returns (BetTypes.Order memory);
    function userFill(uint256 orderId, address user) external view returns (uint256);
    function userMatchedMaker(uint256 orderId, address user) external view returns (uint256);
    function claimed(uint256 orderId, address account) external view returns (bool);
    function nextOrderId() external view returns (uint256);
    function TRUSTED_ROUTER() external view returns (address);
    function WETH() external view returns (address);
    function USDC() external view returns (address);
    function USDT() external view returns (address);
    function isSupportedToken(address token) external view returns (bool);
}
