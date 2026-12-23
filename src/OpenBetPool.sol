// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {BetTypes} from "./libraries/BetTypes.sol";
import {IOpenBetPool} from "./interfaces/IOpenBetPool.sol";
import {IResolver} from "./interfaces/IResolver.sol";

/// @title OpenBetPool
/// @notice Multi-party pari-mutuel pool with 2..32 outcomes, optional per-user stake cap,
///         optional EIP-712 invite gate, single-sided void, and pull-payment claims.
contract OpenBetPool is IOpenBetPool, EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant POOL_INVITE_TYPEHASH =
        keccak256("PoolInvite(uint256 poolId,address bettor,uint256 deadline)");

    address public immutable override TRUSTED_ROUTER;
    address public immutable override WETH;
    address public immutable override USDC;
    address public immutable override USDT;

    mapping(uint256 => BetTypes.Pool) private _pools;
    mapping(uint256 => mapping(uint8 => uint256)) public override outcomePool;
    mapping(uint256 => mapping(uint8 => mapping(address => uint256))) public override userOutcomeStake;
    mapping(uint256 => mapping(address => uint256)) public override userTotalStake;
    mapping(uint256 => mapping(address => bool)) public claimed;

    uint256 public override nextPoolId = 1;

    constructor(address weth, address usdc, address usdt, address trustedRouter) EIP712("OpenBetPool", "1") {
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

    function hashPoolInvite(uint256 poolId, address bettor, uint256 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(POOL_INVITE_TYPEHASH, poolId, bettor, deadline)));
    }

    // -------------------------------------------------------------------------
    // State-changing functions
    // -------------------------------------------------------------------------

    function createPool(CreatePoolParams calldata params) external override nonReentrant returns (uint256 poolId) {
        if (params.token == address(0) || params.resolver == address(0)) revert ZeroAddress();
        if (!isSupportedToken(params.token)) revert UnsupportedToken();
        if (params.numOutcomes < 2 || params.numOutcomes > BetTypes.MAX_POOL_OUTCOMES) revert InvalidNumOutcomes();
        if (
            block.timestamp >= params.bettingCloseTime || params.bettingCloseTime >= params.expiry
                || params.expiry >= params.resolveDeadline
        ) revert InvalidDeadlines();

        IResolver(params.resolver)
            .validateConfig(params.numOutcomes, params.expiry, params.resolveDeadline, params.resolverData);

        poolId = nextPoolId++;
        BetTypes.Pool storage pool = _pools[poolId];
        pool.creator = msg.sender;
        pool.token = params.token;
        pool.resolver = params.resolver;
        pool.gateSigner = params.gateSigner;
        pool.bettingCloseTime = params.bettingCloseTime;
        pool.expiry = params.expiry;
        pool.resolveDeadline = params.resolveDeadline;
        pool.numOutcomes = params.numOutcomes;
        pool.status = BetTypes.PoolStatus.OPEN;
        pool.maxStakePerUser = params.maxStakePerUser;
        pool.termsHash = params.termsHash;
        pool.resolverData = params.resolverData;

        emit PoolCreated(
            poolId,
            msg.sender,
            params.token,
            params.resolver,
            params.gateSigner,
            params.numOutcomes,
            params.maxStakePerUser,
            params.bettingCloseTime,
            params.expiry,
            params.resolveDeadline,
            params.termsHash
        );
    }

    function placeBet(uint256 poolId, uint8 outcomeId, uint256 amount, uint256 gateDeadline, bytes calldata gateSig)
        external
        override
        nonReentrant
    {
        _placeBet(msg.sender, poolId, outcomeId, amount, gateDeadline, gateSig);
    }

    function placeBetFromRouter(
        address bettor,
        uint256 poolId,
        uint8 outcomeId,
        uint256 amount,
        uint256 gateDeadline,
        bytes calldata gateSig
    ) external override nonReentrant {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        _placeBet(bettor, poolId, outcomeId, amount, gateDeadline, gateSig);
    }

    function _placeBet(
        address bettor,
        uint256 poolId,
        uint8 outcomeId,
        uint256 amount,
        uint256 gateDeadline,
        bytes calldata gateSig
    ) private {
        if (bettor == address(0)) revert ZeroAddress();
        BetTypes.Pool storage pool = _pools[poolId];
        if (pool.status != BetTypes.PoolStatus.OPEN) {
            revert InvalidStatus(BetTypes.PoolStatus.OPEN, pool.status);
        }
        if (block.timestamp >= pool.bettingCloseTime) revert BettingClosed();
        if (outcomeId == 0 || outcomeId > pool.numOutcomes) revert InvalidOutcome();
        if (amount == 0) revert ZeroAmount();

        if (pool.gateSigner != address(0)) {
            _verifyInvite(poolId, bettor, pool.gateSigner, gateDeadline, gateSig);
        }

        uint256 maxStake = pool.maxStakePerUser;
        if (maxStake != 0 && (amount > maxStake || userTotalStake[poolId][bettor] > maxStake - amount)) {
            revert MaxStakeExceeded();
        }

        _pullExactTokens(pool.token, msg.sender, amount);

        uint256 previousOutcomeTotal = outcomePool[poolId][outcomeId];
        uint256 newOutcomeTotal = previousOutcomeTotal + amount;
        outcomePool[poolId][outcomeId] = newOutcomeTotal;
        if (previousOutcomeTotal == 0) pool.activeOutcomesCount += 1;

        userOutcomeStake[poolId][outcomeId][bettor] += amount;
        userTotalStake[poolId][bettor] += amount;
        uint256 newPoolTotal = pool.totalPool + amount;
        pool.totalPool = newPoolTotal;

        emit BetPlaced(poolId, bettor, outcomeId, amount, newOutcomeTotal, newPoolTotal);
    }

    function voidUnmatchedPool(uint256 poolId) external override nonReentrant {
        BetTypes.Pool storage pool = _pools[poolId];
        if (pool.status != BetTypes.PoolStatus.OPEN) {
            revert InvalidStatus(BetTypes.PoolStatus.OPEN, pool.status);
        }
        if (block.timestamp < pool.bettingCloseTime) revert BettingNotClosed();
        if (pool.activeOutcomesCount >= 2) revert PoolNotUnmatched();

        pool.finalOutcome = BetTypes.OUTCOME_VOID;
        pool.status = BetTypes.PoolStatus.RESOLVED;

        emit PoolResolved(poolId, BetTypes.OUTCOME_VOID, 0, 2);
    }

    function resolve(uint256 poolId, bytes calldata proof) external override nonReentrant {
        BetTypes.Pool storage pool = _pools[poolId];
        if (pool.status != BetTypes.PoolStatus.OPEN) {
            revert InvalidStatus(BetTypes.PoolStatus.OPEN, pool.status);
        }
        if (block.timestamp < pool.bettingCloseTime) revert BettingNotClosed();
        if (block.timestamp > pool.resolveDeadline) revert ResolveDeadlinePassed();

        BetTypes.ResolveContext memory ctx = BetTypes.ResolveContext({
            core: address(this),
            marketId: poolId,
            numOutcomes: pool.numOutcomes,
            observationStart: pool.bettingCloseTime,
            expiry: pool.expiry,
            resolveDeadline: pool.resolveDeadline
        });
        uint8 rawOutcome = IResolver(pool.resolver).verifyResolution(ctx, pool.resolverData, proof);
        if (rawOutcome > pool.numOutcomes) revert InvalidOutcome();

        uint8 finalOutcome = rawOutcome;
        if (rawOutcome != BetTypes.OUTCOME_VOID && outcomePool[poolId][rawOutcome] == 0) {
            finalOutcome = BetTypes.OUTCOME_VOID;
        }

        pool.finalOutcome = finalOutcome;
        pool.status = BetTypes.PoolStatus.RESOLVED;

        emit PoolResolved(poolId, finalOutcome, rawOutcome, 1);
    }

    function triggerTimeoutVoid(uint256 poolId) external override nonReentrant {
        BetTypes.Pool storage pool = _pools[poolId];
        if (pool.status != BetTypes.PoolStatus.OPEN) {
            revert InvalidStatus(BetTypes.PoolStatus.OPEN, pool.status);
        }
        if (block.timestamp <= pool.resolveDeadline) revert ResolveDeadlineNotReached();

        pool.finalOutcome = BetTypes.OUTCOME_VOID;
        pool.status = BetTypes.PoolStatus.RESOLVED;

        emit PoolResolved(poolId, BetTypes.OUTCOME_VOID, 0, 3);
    }

    function claim(uint256 poolId, address recipient) external override nonReentrant {
        _claim(msg.sender, poolId, recipient);
    }

    function claimFromRouter(address account, uint256 poolId, address recipient) external override nonReentrant {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        _claim(account, poolId, recipient);
    }

    function _claim(address account, uint256 poolId, address recipient) private {
        if (account == address(0) || recipient == address(0)) revert ZeroAddress();
        BetTypes.Pool storage pool = _pools[poolId];
        if (pool.status != BetTypes.PoolStatus.RESOLVED) {
            revert InvalidStatus(BetTypes.PoolStatus.RESOLVED, pool.status);
        }
        if (claimed[poolId][account]) revert AlreadyClaimed();

        uint8 finalOutcome = pool.finalOutcome;
        uint256 payout = 0;
        if (finalOutcome == BetTypes.OUTCOME_VOID) {
            payout = userTotalStake[poolId][account];
        } else {
            uint256 winStake = userOutcomeStake[poolId][finalOutcome][account];
            if (winStake != 0) {
                payout = Math.mulDiv(winStake, pool.totalPool, outcomePool[poolId][finalOutcome]);
            }
        }
        if (payout == 0) revert NothingToClaim();

        claimed[poolId][account] = true;
        IERC20(pool.token).safeTransfer(recipient, payout);

        emit PoolClaimed(poolId, account, recipient, payout);
    }

    // -------------------------------------------------------------------------
    // View functions
    // -------------------------------------------------------------------------

    function getPool(uint256 poolId) external view override returns (BetTypes.Pool memory) {
        return _pools[poolId];
    }

    function isSupportedToken(address token) public view override returns (bool) {
        return token != address(0) && (token == WETH || token == USDC || token == USDT);
    }

    function hasStake(uint256 marketId, address account) external view override returns (bool) {
        return userTotalStake[marketId][account] > 0;
    }

    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------

    function _verifyInvite(
        uint256 poolId,
        address bettor,
        address gateSigner,
        uint256 gateDeadline,
        bytes calldata gateSig
    ) private view {
        if (block.timestamp > gateDeadline) revert InviteExpired();
        bytes32 digest = hashPoolInvite(poolId, bettor, gateDeadline);
        if (!SignatureChecker.isValidSignatureNow(gateSigner, digest, gateSig)) {
            revert InvalidInviteSignature();
        }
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
