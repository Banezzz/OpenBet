// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {BetTypes} from "./libraries/BetTypes.sol";
import {IERC20PermitMinimal} from "./interfaces/IERC20PermitMinimal.sol";
import {IWETH9} from "./interfaces/IWETH9.sol";
import {IOpenBetCore} from "./interfaces/IOpenBetCore.sol";
import {IOpenBetPool} from "./interfaces/IOpenBetPool.sol";
import {IOpenBetOrder} from "./interfaces/IOpenBetOrder.sol";
import {IOptimisticBondResolver} from "./interfaces/IOptimisticBondResolver.sol";
import {IOpenBetNativeRouter} from "./interfaces/IOpenBetNativeRouter.sol";

/// @title OpenBetNativeRouter
/// @notice Routes EIP-2612 permit ERC-20 deposits and native ETH (auto-wrapped into WETH9)
///         into immutable OpenBet protocol targets. No caller-supplied approval target is ever
///         accepted, and every routed call must leave zero residual balance on the router.
contract OpenBetNativeRouter is IOpenBetNativeRouter, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint8 private constant MARKET_KIND_CORE = 1;
    uint8 private constant MARKET_KIND_POOL = 2;
    uint8 private constant MARKET_KIND_ORDER = 3;

    address public immutable override WETH;
    address public immutable override CORE;
    address public immutable override POOL;
    address public immutable override ORDER;
    address public immutable override OPTIMISTIC_RESOLVER;

    constructor(address weth, address core, address pool, address order, address optimisticResolver) {
        if (weth == address(0)) revert ZeroAddress();
        WETH = weth;
        CORE = core;
        POOL = pool;
        ORDER = order;
        OPTIMISTIC_RESOLVER = optimisticResolver;

        if (core != address(0)) _verifyBinding(core, weth, true);
        if (pool != address(0)) _verifyBinding(pool, weth, true);
        if (order != address(0)) _verifyBinding(order, weth, true);
        if (optimisticResolver != address(0)) _verifyBinding(optimisticResolver, weth, false);
    }

    receive() external payable {
        if (msg.sender != WETH) revert DirectEthTransferForbidden();
    }

    // -------------------------------------------------------------------------
    // Permit-routed ERC-20 entries
    // -------------------------------------------------------------------------

    function createBetWithPermit(IOpenBetCore.CreateBetParams calldata params, PermitParams calldata permit)
        external
        override
        nonReentrant
        returns (uint256 betId)
    {
        if (CORE == address(0)) revert ZeroAddress();
        if (!IOpenBetCore(CORE).isSupportedToken(params.token)) revert UnsupportedToken();

        uint256 routerBalanceBefore = _preparePermit(params.token, CORE, params.makerStake, permit);
        betId = IOpenBetCore(CORE).createBetFromRouter(msg.sender, params);
        _finish(params.token, CORE, routerBalanceBefore);
    }

    function acceptBetWithPermit(uint256 betId, PermitParams calldata permit) external override nonReentrant {
        if (CORE == address(0)) revert ZeroAddress();
        BetTypes.Bet memory bet = IOpenBetCore(CORE).getBet(betId);
        if (!IOpenBetCore(CORE).isSupportedToken(bet.token)) revert UnsupportedToken();

        uint256 routerBalanceBefore = _preparePermit(bet.token, CORE, bet.takerStake, permit);
        IOpenBetCore(CORE).acceptBetFromRouter(msg.sender, betId);
        _finish(bet.token, CORE, routerBalanceBefore);
    }

    function placeBetWithPermit(
        uint256 poolId,
        uint8 outcomeId,
        uint256 amount,
        uint256 gateDeadline,
        bytes calldata gateSig,
        PermitParams calldata permit
    ) external override nonReentrant {
        if (POOL == address(0)) revert ZeroAddress();
        BetTypes.Pool memory poolData = IOpenBetPool(POOL).getPool(poolId);
        if (!IOpenBetPool(POOL).isSupportedToken(poolData.token)) revert UnsupportedToken();

        uint256 routerBalanceBefore = _preparePermit(poolData.token, POOL, amount, permit);
        IOpenBetPool(POOL).placeBetFromRouter(msg.sender, poolId, outcomeId, amount, gateDeadline, gateSig);
        _finish(poolData.token, POOL, routerBalanceBefore);
    }

    function createOrderWithPermit(IOpenBetOrder.CreateOrderParams calldata params, PermitParams calldata permit)
        external
        override
        nonReentrant
        returns (uint256 orderId)
    {
        if (ORDER == address(0)) revert ZeroAddress();
        if (!IOpenBetOrder(ORDER).isSupportedToken(params.token)) revert UnsupportedToken();

        uint256 routerBalanceBefore = _preparePermit(params.token, ORDER, params.totalMakerStake, permit);
        orderId = IOpenBetOrder(ORDER).createOrderFromRouter(msg.sender, params);
        _finish(params.token, ORDER, routerBalanceBefore);
    }

    function fillOrderWithPermit(
        uint256 orderId,
        uint256 fillAmount,
        uint256 gateDeadline,
        bytes calldata gateSig,
        PermitParams calldata permit
    ) external override nonReentrant {
        if (ORDER == address(0)) revert ZeroAddress();
        BetTypes.Order memory order = IOpenBetOrder(ORDER).getOrder(orderId);
        if (!IOpenBetOrder(ORDER).isSupportedToken(order.token)) revert UnsupportedToken();

        uint256 routerBalanceBefore = _preparePermit(order.token, ORDER, fillAmount, permit);
        IOpenBetOrder(ORDER).fillOrderFromRouter(msg.sender, orderId, fillAmount, gateDeadline, gateSig);
        _finish(order.token, ORDER, routerBalanceBefore);
    }

    function proposeOutcomeWithPermit(
        address core,
        uint8 marketKind,
        uint256 marketId,
        uint8 proposedOutcome,
        PermitParams calldata permit
    ) external override nonReentrant {
        if (OPTIMISTIC_RESOLVER == address(0)) revert ZeroAddress();
        (address token, bytes memory resolverData) = _readMarketForKind(core, marketKind, marketId);
        IOptimisticBondResolver.OptimisticConfig memory cfg =
            abi.decode(resolverData, (IOptimisticBondResolver.OptimisticConfig));

        uint256 routerBalanceBefore = _preparePermit(token, OPTIMISTIC_RESOLVER, cfg.bondAmount, permit);
        IOptimisticBondResolver(OPTIMISTIC_RESOLVER)
            .proposeOutcomeFromRouter(msg.sender, core, marketId, marketKind, proposedOutcome);
        _finish(token, OPTIMISTIC_RESOLVER, routerBalanceBefore);
    }

    function challengeWithPermit(address core, uint256 marketId, PermitParams calldata permit)
        external
        override
        nonReentrant
    {
        if (OPTIMISTIC_RESOLVER == address(0)) revert ZeroAddress();
        uint8 marketKind = _marketKindForCore(core);
        IOptimisticBondResolver.Proposal memory p =
            IOptimisticBondResolver(OPTIMISTIC_RESOLVER).getProposal(core, marketId);
        if (p.status != IOptimisticBondResolver.ProposalStatus.PROPOSED || p.token == address(0)) {
            // Delegate so the resolver surfaces its canonical state error.
            IOptimisticBondResolver(OPTIMISTIC_RESOLVER).challengeFromRouter(msg.sender, core, marketId);
            return;
        }
        if (!_isSupportedForKind(marketKind, p.token)) revert UnsupportedToken();

        uint256 routerBalanceBefore = _preparePermit(p.token, OPTIMISTIC_RESOLVER, p.bondAmount, permit);
        IOptimisticBondResolver(OPTIMISTIC_RESOLVER).challengeFromRouter(msg.sender, core, marketId);
        _finish(p.token, OPTIMISTIC_RESOLVER, routerBalanceBefore);
    }

    // -------------------------------------------------------------------------
    // Native ETH routed entries (WETH collateral markets only)
    // -------------------------------------------------------------------------

    function createBetWithEth(IOpenBetCore.CreateBetParams calldata params)
        external
        payable
        override
        nonReentrant
        returns (uint256 betId)
    {
        if (CORE == address(0)) revert ZeroAddress();
        if (!IOpenBetCore(CORE).isSupportedToken(params.token)) revert UnsupportedToken();

        uint256 routerBalanceBefore = _prepareEth(params.token, CORE, params.makerStake);
        betId = IOpenBetCore(CORE).createBetFromRouter(msg.sender, params);
        _finish(params.token, CORE, routerBalanceBefore);
    }

    function acceptBetWithEth(uint256 betId) external payable override nonReentrant {
        if (CORE == address(0)) revert ZeroAddress();
        BetTypes.Bet memory bet = IOpenBetCore(CORE).getBet(betId);
        if (!IOpenBetCore(CORE).isSupportedToken(bet.token)) revert UnsupportedToken();

        uint256 routerBalanceBefore = _prepareEth(bet.token, CORE, bet.takerStake);
        IOpenBetCore(CORE).acceptBetFromRouter(msg.sender, betId);
        _finish(bet.token, CORE, routerBalanceBefore);
    }

    function placeBetWithEth(uint256 poolId, uint8 outcomeId, uint256 gateDeadline, bytes calldata gateSig)
        external
        payable
        override
        nonReentrant
    {
        if (POOL == address(0)) revert ZeroAddress();
        BetTypes.Pool memory poolData = IOpenBetPool(POOL).getPool(poolId);
        if (!IOpenBetPool(POOL).isSupportedToken(poolData.token)) revert UnsupportedToken();

        uint256 amount = msg.value;
        uint256 routerBalanceBefore = _prepareEth(poolData.token, POOL, amount);
        IOpenBetPool(POOL).placeBetFromRouter(msg.sender, poolId, outcomeId, amount, gateDeadline, gateSig);
        _finish(poolData.token, POOL, routerBalanceBefore);
    }

    function createOrderWithEth(IOpenBetOrder.CreateOrderParams calldata params)
        external
        payable
        override
        nonReentrant
        returns (uint256 orderId)
    {
        if (ORDER == address(0)) revert ZeroAddress();
        if (!IOpenBetOrder(ORDER).isSupportedToken(params.token)) revert UnsupportedToken();

        uint256 routerBalanceBefore = _prepareEth(params.token, ORDER, params.totalMakerStake);
        orderId = IOpenBetOrder(ORDER).createOrderFromRouter(msg.sender, params);
        _finish(params.token, ORDER, routerBalanceBefore);
    }

    function fillOrderWithEth(uint256 orderId, uint256 gateDeadline, bytes calldata gateSig)
        external
        payable
        override
        nonReentrant
    {
        if (ORDER == address(0)) revert ZeroAddress();
        BetTypes.Order memory order = IOpenBetOrder(ORDER).getOrder(orderId);
        if (!IOpenBetOrder(ORDER).isSupportedToken(order.token)) revert UnsupportedToken();

        uint256 fillAmount = msg.value;
        uint256 routerBalanceBefore = _prepareEth(order.token, ORDER, fillAmount);
        IOpenBetOrder(ORDER).fillOrderFromRouter(msg.sender, orderId, fillAmount, gateDeadline, gateSig);
        _finish(order.token, ORDER, routerBalanceBefore);
    }

    function proposeOutcomeWithEth(address core, uint8 marketKind, uint256 marketId, uint8 proposedOutcome)
        external
        payable
        override
        nonReentrant
    {
        if (OPTIMISTIC_RESOLVER == address(0)) revert ZeroAddress();
        (address token, bytes memory resolverData) = _readMarketForKind(core, marketKind, marketId);
        IOptimisticBondResolver.OptimisticConfig memory cfg =
            abi.decode(resolverData, (IOptimisticBondResolver.OptimisticConfig));

        uint256 routerBalanceBefore = _prepareEth(token, OPTIMISTIC_RESOLVER, cfg.bondAmount);
        IOptimisticBondResolver(OPTIMISTIC_RESOLVER)
            .proposeOutcomeFromRouter(msg.sender, core, marketId, marketKind, proposedOutcome);
        _finish(token, OPTIMISTIC_RESOLVER, routerBalanceBefore);
    }

    function challengeWithEth(address core, uint256 marketId) external payable override nonReentrant {
        if (OPTIMISTIC_RESOLVER == address(0)) revert ZeroAddress();
        uint8 marketKind = _marketKindForCore(core);
        IOptimisticBondResolver.Proposal memory p =
            IOptimisticBondResolver(OPTIMISTIC_RESOLVER).getProposal(core, marketId);
        if (p.status != IOptimisticBondResolver.ProposalStatus.PROPOSED || p.token == address(0)) {
            IOptimisticBondResolver(OPTIMISTIC_RESOLVER).challengeFromRouter(msg.sender, core, marketId);
            return;
        }
        if (!_isSupportedForKind(marketKind, p.token)) revert UnsupportedToken();

        uint256 routerBalanceBefore = _prepareEth(p.token, OPTIMISTIC_RESOLVER, p.bondAmount);
        IOptimisticBondResolver(OPTIMISTIC_RESOLVER).challengeFromRouter(msg.sender, core, marketId);
        _finish(p.token, OPTIMISTIC_RESOLVER, routerBalanceBefore);
    }

    // -------------------------------------------------------------------------
    // Native ETH unwrap claim & refund entries (WETH collateral markets only)
    // -------------------------------------------------------------------------

    function cancelBetWithEth(uint256 betId, address payable recipient) external override nonReentrant {
        if (CORE == address(0) || recipient == address(0)) revert ZeroAddress();
        BetTypes.Bet memory bet = IOpenBetCore(CORE).getBet(betId);
        if (bet.token != WETH) revert UnsupportedToken();

        uint256 wethBefore = IERC20(WETH).balanceOf(address(this));
        IOpenBetCore(CORE).cancelBetFromRouter(msg.sender, betId, address(this));
        _unwrapAndForwardEth(wethBefore, recipient);
    }

    function claimBetWithEth(uint256 betId, address payable recipient) external override nonReentrant {
        if (CORE == address(0) || recipient == address(0)) revert ZeroAddress();
        BetTypes.Bet memory bet = IOpenBetCore(CORE).getBet(betId);
        if (bet.token != WETH) revert UnsupportedToken();

        uint256 wethBefore = IERC20(WETH).balanceOf(address(this));
        IOpenBetCore(CORE).claimFromRouter(msg.sender, betId, address(this));
        _unwrapAndForwardEth(wethBefore, recipient);
    }

    function claimPoolWithEth(uint256 poolId, address payable recipient) external override nonReentrant {
        if (POOL == address(0) || recipient == address(0)) revert ZeroAddress();
        BetTypes.Pool memory poolData = IOpenBetPool(POOL).getPool(poolId);
        if (poolData.token != WETH) revert UnsupportedToken();

        uint256 wethBefore = IERC20(WETH).balanceOf(address(this));
        IOpenBetPool(POOL).claimFromRouter(msg.sender, poolId, address(this));
        _unwrapAndForwardEth(wethBefore, recipient);
    }

    function cancelOrderWithEth(uint256 orderId, address payable recipient) external override nonReentrant {
        if (ORDER == address(0) || recipient == address(0)) revert ZeroAddress();
        BetTypes.Order memory order = IOpenBetOrder(ORDER).getOrder(orderId);
        if (order.token != WETH) revert UnsupportedToken();

        uint256 wethBefore = IERC20(WETH).balanceOf(address(this));
        IOpenBetOrder(ORDER).cancelOrderFromRouter(msg.sender, orderId, address(this));
        _unwrapAndForwardEth(wethBefore, recipient);
    }

    function withdrawUnmatchedOrderWithEth(uint256 orderId, address payable recipient) external override nonReentrant {
        if (ORDER == address(0) || recipient == address(0)) revert ZeroAddress();
        BetTypes.Order memory order = IOpenBetOrder(ORDER).getOrder(orderId);
        if (order.token != WETH) revert UnsupportedToken();

        uint256 wethBefore = IERC20(WETH).balanceOf(address(this));
        IOpenBetOrder(ORDER).withdrawUnmatchedFromRouter(msg.sender, orderId, address(this));
        _unwrapAndForwardEth(wethBefore, recipient);
    }

    function claimOrderWithEth(uint256 orderId, address payable recipient) external override nonReentrant {
        if (ORDER == address(0) || recipient == address(0)) revert ZeroAddress();
        BetTypes.Order memory order = IOpenBetOrder(ORDER).getOrder(orderId);
        if (order.token != WETH) revert UnsupportedToken();

        uint256 wethBefore = IERC20(WETH).balanceOf(address(this));
        IOpenBetOrder(ORDER).claimFromRouter(msg.sender, orderId, address(this));
        _unwrapAndForwardEth(wethBefore, recipient);
    }

    function claimOptimisticBondWithEth(address core, uint256 marketId, address payable recipient)
        external
        override
        nonReentrant
    {
        if (OPTIMISTIC_RESOLVER == address(0) || recipient == address(0)) revert ZeroAddress();
        _marketKindForCore(core);
        IOptimisticBondResolver.Proposal memory p =
            IOptimisticBondResolver(OPTIMISTIC_RESOLVER).getProposal(core, marketId);
        if (p.token != address(0) && p.token != WETH) revert UnsupportedToken();

        uint256 wethBefore = IERC20(WETH).balanceOf(address(this));
        IOptimisticBondResolver(OPTIMISTIC_RESOLVER).claimBondFromRouter(msg.sender, core, marketId, address(this));
        _unwrapAndForwardEth(wethBefore, recipient);
    }

    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------

    function _preparePermit(address token, address target, uint256 exactStake, PermitParams calldata permit)
        private
        returns (uint256 routerBalanceBefore)
    {
        if (permit.value != exactStake) revert InvalidPermitAmount();
        IERC20 erc20 = IERC20(token);
        routerBalanceBefore = erc20.balanceOf(address(this));

        try IERC20PermitMinimal(token)
            .permit(msg.sender, address(this), exactStake, permit.deadline, permit.v, permit.r, permit.s) {}
            catch {}

        _pullExact(erc20, msg.sender, exactStake);
        erc20.forceApprove(target, exactStake);
    }

    function _prepareEth(address token, address target, uint256 exactStake)
        private
        returns (uint256 routerBalanceBefore)
    {
        if (token != WETH) revert UnsupportedToken();
        if (msg.value != exactStake) revert InvalidMsgValue();

        IERC20 weth = IERC20(WETH);
        routerBalanceBefore = weth.balanceOf(address(this));
        IWETH9(WETH).deposit{value: exactStake}();
        uint256 balanceAfter = weth.balanceOf(address(this));
        if (balanceAfter < routerBalanceBefore || balanceAfter - routerBalanceBefore != exactStake) {
            revert UnsupportedTokenTransfer();
        }
        weth.forceApprove(target, exactStake);
    }

    function _finish(address token, address target, uint256 routerBalanceBefore) private {
        IERC20 erc20 = IERC20(token);
        if (erc20.allowance(address(this), target) != 0) erc20.forceApprove(target, 0);
        if (erc20.balanceOf(address(this)) != routerBalanceBefore) revert UnsupportedTokenTransfer();
    }

    function _unwrapAndForwardEth(uint256 wethBefore, address payable recipient) private {
        if (recipient == address(0)) revert ZeroAddress();
        if (recipient == WETH || recipient == address(this)) revert UnsupportedTokenTransfer();

        IERC20 weth = IERC20(WETH);
        uint256 wethAfter = weth.balanceOf(address(this));
        if (wethAfter <= wethBefore) revert UnsupportedTokenTransfer();
        uint256 payout = wethAfter - wethBefore;

        uint256 ethBefore = address(this).balance;
        IWETH9(WETH).withdraw(payout);
        if (weth.balanceOf(address(this)) != wethBefore || address(this).balance < ethBefore + payout) {
            revert UnsupportedTokenTransfer();
        }

        (bool ok,) = recipient.call{value: payout}("");
        if (!ok) revert EthTransferFailed();
        if (address(this).balance != ethBefore || weth.balanceOf(address(this)) != wethBefore) {
            revert UnsupportedTokenTransfer();
        }
    }

    function _pullExact(IERC20 erc20, address from, uint256 amount) private {
        uint256 balanceBefore = erc20.balanceOf(address(this));
        erc20.safeTransferFrom(from, address(this), amount);
        uint256 balanceAfter = erc20.balanceOf(address(this));
        if (balanceAfter < balanceBefore || balanceAfter - balanceBefore != amount) {
            revert UnsupportedTokenTransfer();
        }
    }

    function _readMarketForKind(address core, uint8 marketKind, uint256 marketId)
        private
        view
        returns (address token, bytes memory resolverData)
    {
        if (marketKind == MARKET_KIND_CORE) {
            if (CORE == address(0) || core != CORE) revert InvalidMarketKind();
            BetTypes.Bet memory bet = IOpenBetCore(CORE).getBet(marketId);
            if (!IOpenBetCore(CORE).isSupportedToken(bet.token)) revert UnsupportedToken();
            return (bet.token, bet.resolverData);
        }
        if (marketKind == MARKET_KIND_POOL) {
            if (POOL == address(0) || core != POOL) revert InvalidMarketKind();
            BetTypes.Pool memory poolData = IOpenBetPool(POOL).getPool(marketId);
            if (!IOpenBetPool(POOL).isSupportedToken(poolData.token)) revert UnsupportedToken();
            return (poolData.token, poolData.resolverData);
        }
        if (marketKind == MARKET_KIND_ORDER) {
            if (ORDER == address(0) || core != ORDER) revert InvalidMarketKind();
            BetTypes.Order memory order = IOpenBetOrder(ORDER).getOrder(marketId);
            if (!IOpenBetOrder(ORDER).isSupportedToken(order.token)) revert UnsupportedToken();
            return (order.token, order.resolverData);
        }
        revert InvalidMarketKind();
    }

    function _marketKindForCore(address core) private view returns (uint8) {
        if (CORE != address(0) && core == CORE) return MARKET_KIND_CORE;
        if (POOL != address(0) && core == POOL) return MARKET_KIND_POOL;
        if (ORDER != address(0) && core == ORDER) return MARKET_KIND_ORDER;
        revert InvalidMarketKind();
    }

    function _isSupportedForKind(uint8 marketKind, address token) private view returns (bool) {
        if (marketKind == MARKET_KIND_CORE) return IOpenBetCore(CORE).isSupportedToken(token);
        if (marketKind == MARKET_KIND_POOL) return IOpenBetPool(POOL).isSupportedToken(token);
        if (marketKind == MARKET_KIND_ORDER) return IOpenBetOrder(ORDER).isSupportedToken(token);
        return false;
    }

    function _verifyBinding(address target, address weth, bool verifyWeth) private view {
        (bool ok, bytes memory data) = target.staticcall(abi.encodeCall(IOpenBetCore.TRUSTED_ROUTER, ()));
        if (!ok || data.length != 32 || abi.decode(data, (address)) != address(this)) revert RouterMismatch();
        if (verifyWeth) {
            (bool okWeth, bytes memory wethData) = target.staticcall(abi.encodeCall(IOpenBetCore.WETH, ()));
            if (!okWeth || wethData.length != 32 || abi.decode(wethData, (address)) != weth) {
                revert RouterMismatch();
            }
        }
    }
}
