// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {BetTypes} from "./libraries/BetTypes.sol";
import {IOpenBetOrder} from "./interfaces/IOpenBetOrder.sol";
import {IResolver} from "./interfaces/IResolver.sol";

/// @title OpenBetOrder
/// @notice Multi-fill fixed-odds order escrow with additive per-fill maker matching and zero dust.
contract OpenBetOrder is IOpenBetOrder, EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant ORDER_INVITE_TYPEHASH =
        keccak256("OrderInvite(uint256 orderId,address filler,uint256 deadline)");

    address public immutable override TRUSTED_ROUTER;
    address public immutable override WETH;
    address public immutable override USDC;
    address public immutable override USDT;

    mapping(uint256 => BetTypes.Order) private _orders;
    mapping(uint256 => mapping(address => uint256)) public override userFill;
    mapping(uint256 => mapping(address => uint256)) public override userMatchedMaker;
    mapping(uint256 => mapping(address => bool)) public override claimed;

    uint256 public override nextOrderId = 1;

    constructor(address weth, address usdc, address usdt, address trustedRouter) EIP712("OpenBetOrder", "1") {
        if (weth == address(0) && usdc == address(0) && usdt == address(0)) revert ZeroAddress();
        TRUSTED_ROUTER = trustedRouter;
        WETH = weth;
        USDC = usdc;
        USDT = usdt;
    }

    // -------------------------------------------------------------------------
    // EIP-712 helpers
    // -------------------------------------------------------------------------

    function DOMAIN_SEPARATOR() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function hashOrderInvite(uint256 orderId, address filler, uint256 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(ORDER_INVITE_TYPEHASH, orderId, filler, deadline)));
    }

    // -------------------------------------------------------------------------
    // State-changing functions
    // -------------------------------------------------------------------------

    function createOrder(CreateOrderParams calldata params) external override nonReentrant returns (uint256 orderId) {
        return _createOrder(msg.sender, params);
    }

    function createOrderFromRouter(address maker, CreateOrderParams calldata params)
        external
        override
        nonReentrant
        returns (uint256 orderId)
    {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        return _createOrder(maker, params);
    }

    function fillOrder(uint256 orderId, uint256 fillAmount, uint256 gateDeadline, bytes calldata gateSig)
        external
        override
        nonReentrant
    {
        _fillOrder(msg.sender, orderId, fillAmount, gateDeadline, gateSig);
    }

    function fillOrderFromRouter(
        address filler,
        uint256 orderId,
        uint256 fillAmount,
        uint256 gateDeadline,
        bytes calldata gateSig
    ) external override nonReentrant {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        _fillOrder(filler, orderId, fillAmount, gateDeadline, gateSig);
    }

    function cancelOrder(uint256 orderId, address recipient) external override nonReentrant {
        _cancelOrder(msg.sender, orderId, recipient);
    }

    function cancelOrderFromRouter(address maker, uint256 orderId, address recipient) external override nonReentrant {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        _cancelOrder(maker, orderId, recipient);
    }

    function voidUnmatchedOrder(uint256 orderId) external override nonReentrant {
        BetTypes.Order storage order = _orders[orderId];
        if (order.status != BetTypes.OrderStatus.OPEN) {
            revert InvalidStatus(BetTypes.OrderStatus.OPEN, order.status);
        }
        if (block.timestamp < uint256(order.fillCloseTime)) revert FillingNotClosed();
        if (order.filledTakerStake != 0) revert OrderNotUnmatched();

        order.finalOutcome = BetTypes.OUTCOME_VOID;
        order.status = BetTypes.OrderStatus.RESOLVED;

        emit OrderResolved(orderId, BetTypes.OUTCOME_VOID, 2);
    }

    function withdrawUnmatched(uint256 orderId, address recipient) external override nonReentrant {
        _withdrawUnmatched(msg.sender, orderId, recipient);
    }

    function withdrawUnmatchedFromRouter(address maker, uint256 orderId, address recipient)
        external
        override
        nonReentrant
    {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        _withdrawUnmatched(maker, orderId, recipient);
    }

    function resolve(uint256 orderId, bytes calldata proof) external override nonReentrant {
        BetTypes.Order storage order = _orders[orderId];
        if (order.status != BetTypes.OrderStatus.OPEN) {
            revert InvalidStatus(BetTypes.OrderStatus.OPEN, order.status);
        }
        if (block.timestamp < uint256(order.fillCloseTime)) revert FillingNotClosed();
        if (block.timestamp > uint256(order.resolveDeadline)) revert ResolveDeadlinePassed();
        if (order.filledTakerStake == 0) revert OrderUnmatched();

        BetTypes.ResolveContext memory ctx = BetTypes.ResolveContext({
            core: address(this),
            marketId: orderId,
            numOutcomes: 2,
            observationStart: order.fillCloseTime,
            expiry: order.expiry,
            resolveDeadline: order.resolveDeadline
        });
        uint8 outcome = IResolver(order.resolver).verifyResolution(ctx, order.resolverData, proof);
        if (outcome > BetTypes.OUTCOME_TAKER_WINS) revert InvalidOutcome();

        order.finalOutcome = outcome;
        order.status = BetTypes.OrderStatus.RESOLVED;

        emit OrderResolved(orderId, outcome, 1);
    }

    function triggerTimeoutVoid(uint256 orderId) external override nonReentrant {
        BetTypes.Order storage order = _orders[orderId];
        if (order.status != BetTypes.OrderStatus.OPEN) {
            revert InvalidStatus(BetTypes.OrderStatus.OPEN, order.status);
        }
        if (block.timestamp <= uint256(order.resolveDeadline)) revert ResolveDeadlineNotReached();

        order.finalOutcome = BetTypes.OUTCOME_VOID;
        order.status = BetTypes.OrderStatus.RESOLVED;

        emit OrderResolved(orderId, BetTypes.OUTCOME_VOID, 3);
    }

    function claim(uint256 orderId, address recipient) external override nonReentrant {
        _claim(msg.sender, orderId, recipient);
    }

    function claimFromRouter(address account, uint256 orderId, address recipient) external override nonReentrant {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        _claim(account, orderId, recipient);
    }

    // -------------------------------------------------------------------------
    // View functions
    // -------------------------------------------------------------------------

    function getOrder(uint256 orderId) external view override returns (BetTypes.Order memory) {
        return _orders[orderId];
    }

    function isSupportedToken(address token) public view override returns (bool) {
        return token != address(0) && (token == WETH || token == USDC || token == USDT);
    }

    function hasStake(uint256 marketId, address account) external view override returns (bool) {
        if (account == address(0)) return false;
        BetTypes.Order storage order = _orders[marketId];
        if (order.status == BetTypes.OrderStatus.NONE || order.status == BetTypes.OrderStatus.CANCELLED) {
            return false;
        }
        return account == order.maker || userFill[marketId][account] > 0;
    }

    // -------------------------------------------------------------------------
    // Internal state transitions
    // -------------------------------------------------------------------------

    function _createOrder(address maker, CreateOrderParams calldata params) private returns (uint256 orderId) {
        if (maker == address(0) || params.token == address(0) || params.resolver == address(0)) {
            revert ZeroAddress();
        }
        if (!isSupportedToken(params.token)) revert UnsupportedToken();
        if (params.totalMakerStake == 0 || params.totalTakerStake == 0) revert ZeroAmount();
        if (params.minFillAmount > params.totalTakerStake) revert InvalidFillLimits();
        if (params.maxFillPerUser != 0 && params.minFillAmount > params.maxFillPerUser) revert InvalidFillLimits();
        if (
            block.timestamp >= params.fillCloseTime || params.fillCloseTime >= params.expiry
                || params.expiry >= params.resolveDeadline
        ) revert InvalidDeadlines();

        IResolver(params.resolver).validateConfig(2, params.expiry, params.resolveDeadline, params.resolverData);

        _pullExactTokens(params.token, msg.sender, params.totalMakerStake);

        orderId = nextOrderId++;
        BetTypes.Order storage order = _orders[orderId];
        order.maker = maker;
        order.token = params.token;
        order.resolver = params.resolver;
        order.gateSigner = params.gateSigner;
        order.totalMakerStake = params.totalMakerStake;
        order.totalTakerStake = params.totalTakerStake;
        order.minFillAmount = params.minFillAmount;
        order.maxFillPerUser = params.maxFillPerUser;
        order.fillCloseTime = params.fillCloseTime;
        order.expiry = params.expiry;
        order.resolveDeadline = params.resolveDeadline;
        order.status = BetTypes.OrderStatus.OPEN;
        order.termsHash = params.termsHash;
        order.resolverData = params.resolverData;

        emit OrderCreated(
            orderId,
            maker,
            params.token,
            params.resolver,
            params.gateSigner,
            params.totalMakerStake,
            params.totalTakerStake,
            params.minFillAmount,
            params.maxFillPerUser,
            params.fillCloseTime,
            params.expiry,
            params.resolveDeadline,
            params.termsHash
        );
    }

    function _fillOrder(
        address filler,
        uint256 orderId,
        uint256 fillAmount,
        uint256 gateDeadline,
        bytes calldata gateSig
    ) private {
        if (filler == address(0)) revert ZeroAddress();
        BetTypes.Order storage order = _orders[orderId];
        if (order.status != BetTypes.OrderStatus.OPEN) {
            revert InvalidStatus(BetTypes.OrderStatus.OPEN, order.status);
        }
        if (block.timestamp >= uint256(order.fillCloseTime)) revert FillingClosed();
        if (filler == order.maker) revert SelfBetForbidden();
        if (fillAmount == 0) revert ZeroAmount();

        uint256 remaining = order.totalTakerStake - order.filledTakerStake;
        if (fillAmount > remaining) revert OrderCapacityExceeded();

        if (order.minFillAmount != 0) {
            uint256 effectiveMin = order.minFillAmount < remaining ? order.minFillAmount : remaining;
            if (fillAmount < effectiveMin) revert BelowMinFill();
        }

        uint256 maxPerUser = order.maxFillPerUser;
        if (maxPerUser != 0 && (fillAmount > maxPerUser || userFill[orderId][filler] > maxPerUser - fillAmount)) {
            revert MaxStakeExceeded();
        }

        if (order.gateSigner != address(0)) {
            if (block.timestamp > gateDeadline) revert InviteExpired();
            if (!SignatureChecker.isValidSignatureNow(
                    order.gateSigner, hashOrderInvite(orderId, filler, gateDeadline), gateSig
                )) revert InvalidInviteSignature();
        }

        uint256 matchedSlice = Math.mulDiv(fillAmount, order.totalMakerStake, order.totalTakerStake);
        if (matchedSlice == 0) revert FillTooSmall();

        _pullExactTokens(order.token, msg.sender, fillAmount);

        if (userFill[orderId][filler] == 0) order.fillerCount += 1;
        userFill[orderId][filler] += fillAmount;
        userMatchedMaker[orderId][filler] += matchedSlice;
        order.filledTakerStake += fillAmount;
        order.matchedMakerStake += matchedSlice;

        emit OrderFilled(orderId, filler, fillAmount, matchedSlice, order.filledTakerStake, order.matchedMakerStake);
    }

    function _cancelOrder(address caller, uint256 orderId, address recipient) private {
        BetTypes.Order storage order = _orders[orderId];
        if (order.status != BetTypes.OrderStatus.OPEN) {
            revert InvalidStatus(BetTypes.OrderStatus.OPEN, order.status);
        }
        if (caller != order.maker) revert UnauthorizedCaller();
        if (order.filledTakerStake != 0) revert OrderAlreadyFilled();
        if (recipient == address(0)) revert ZeroAddress();

        order.status = BetTypes.OrderStatus.CANCELLED;
        IERC20(order.token).safeTransfer(recipient, order.totalMakerStake);

        emit OrderCancelled(orderId, order.maker, recipient, order.totalMakerStake);
    }

    function _withdrawUnmatched(address caller, uint256 orderId, address recipient) private {
        BetTypes.Order storage order = _orders[orderId];
        if (order.status != BetTypes.OrderStatus.OPEN && order.status != BetTypes.OrderStatus.RESOLVED) {
            revert InvalidStatus(BetTypes.OrderStatus.OPEN, order.status);
        }
        if (caller != order.maker) revert UnauthorizedCaller();
        if (recipient == address(0)) revert ZeroAddress();
        if (block.timestamp < uint256(order.fillCloseTime) && order.filledTakerStake != order.totalTakerStake) {
            revert FillingNotClosed();
        }
        if (order.filledTakerStake == 0) revert OrderNotPartiallyFilled();
        if (order.unmatchedWithdrawn) revert AlreadyClaimed();

        uint256 unmatched = order.totalMakerStake - order.matchedMakerStake;
        if (unmatched == 0) revert NothingToClaim();

        order.unmatchedWithdrawn = true;
        IERC20(order.token).safeTransfer(recipient, unmatched);

        emit OrderUnmatchedWithdrawn(orderId, order.maker, recipient, unmatched);
    }

    function _claim(address account, uint256 orderId, address recipient) private {
        BetTypes.Order storage order = _orders[orderId];
        if (order.status != BetTypes.OrderStatus.RESOLVED) {
            revert InvalidStatus(BetTypes.OrderStatus.RESOLVED, order.status);
        }
        if (account == address(0) || recipient == address(0)) revert ZeroAddress();
        if (claimed[orderId][account]) revert AlreadyClaimed();

        uint256 payout;
        if (account == order.maker) {
            uint256 unmatchedRem = order.unmatchedWithdrawn ? 0 : (order.totalMakerStake - order.matchedMakerStake);
            uint8 finalOutcome = order.finalOutcome;
            if (finalOutcome == BetTypes.OUTCOME_VOID) {
                payout = unmatchedRem + order.matchedMakerStake;
            } else if (finalOutcome == BetTypes.OUTCOME_MAKER_WINS) {
                payout = unmatchedRem + order.matchedMakerStake + order.filledTakerStake;
            } else {
                payout = unmatchedRem;
            }
            if (payout == 0) revert NothingToClaim();

            claimed[orderId][account] = true;
            if (unmatchedRem > 0) order.unmatchedWithdrawn = true;
        } else {
            uint256 u = userFill[orderId][account];
            uint8 finalOutcome = order.finalOutcome;
            if (finalOutcome == BetTypes.OUTCOME_VOID) {
                payout = u;
            } else if (finalOutcome == BetTypes.OUTCOME_TAKER_WINS) {
                payout = u + userMatchedMaker[orderId][account];
            }
            if (payout == 0) revert NothingToClaim();

            claimed[orderId][account] = true;
        }

        IERC20(order.token).safeTransfer(recipient, payout);

        emit OrderClaimed(orderId, account, recipient, payout);
    }

    function _pullExactTokens(address token, address from, uint256 amount) private {
        IERC20 erc20 = IERC20(token);
        uint256 balanceBefore = erc20.balanceOf(address(this));
        erc20.safeTransferFrom(from, address(this), amount);
        uint256 balanceAfter = erc20.balanceOf(address(this));
        if (balanceAfter < balanceBefore || balanceAfter - balanceBefore != amount) {
            revert UnsupportedTokenTransfer();
        }
    }
}
