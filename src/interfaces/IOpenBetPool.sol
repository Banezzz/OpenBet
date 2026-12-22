// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BetTypes} from "../libraries/BetTypes.sol";
import {IMarketStakeQuery} from "./IMarketStakeQuery.sol";

interface IOpenBetPool is IMarketStakeQuery {
    struct CreatePoolParams {
        address token;
        address resolver;
        address gateSigner; // address(0) for public pool
        uint64 bettingCloseTime;
        uint64 expiry;
        uint64 resolveDeadline;
        uint8 numOutcomes;
        uint256 maxStakePerUser; // 0 for unlimited
        bytes32 termsHash;
        bytes resolverData;
    }

    // --- Custom Errors ---
    error ZeroAddress();
    error ZeroAmount();
    error InvalidNumOutcomes();
    error InvalidDeadlines();
    error InvalidOutcome();
    error InvalidStatus(BetTypes.PoolStatus expected, BetTypes.PoolStatus actual);
    error BettingClosed();
    error BettingNotClosed();
    error PoolNotUnmatched();
    error MaxStakeExceeded();
    error InviteExpired();
    error InvalidInviteSignature();
    error ResolveDeadlinePassed();
    error ResolveDeadlineNotReached();
    error UnsupportedToken();
    error UnsupportedTokenTransfer();
    error AlreadyClaimed();
    error NothingToClaim();
    error UnauthorizedCaller();

    // --- Events ---
    event PoolCreated(
        uint256 indexed poolId,
        address indexed creator,
        address token,
        address resolver,
        address gateSigner,
        uint8 numOutcomes,
        uint256 maxStakePerUser,
        uint64 bettingCloseTime,
        uint64 expiry,
        uint64 resolveDeadline,
        bytes32 termsHash
    );
    event BetPlaced(
        uint256 indexed poolId,
        address indexed bettor,
        uint8 indexed outcomeId,
        uint256 amount,
        uint256 newOutcomeTotal,
        uint256 newPoolTotal
    );
    event PoolResolved(
        uint256 indexed poolId,
        uint8 finalOutcome,
        uint8 rawOutcome,
        uint8 resolutionPath // 1=Resolver, 2=UnmatchedVoid, 3=TimeoutVoid
    );
    event PoolClaimed(uint256 indexed poolId, address indexed account, address indexed recipient, uint256 amount);

    // --- Functions ---
    function createPool(CreatePoolParams calldata params) external returns (uint256 poolId);
    function placeBet(uint256 poolId, uint8 outcomeId, uint256 amount, uint256 gateDeadline, bytes calldata gateSig)
        external;
    function placeBetFromRouter(
        address bettor,
        uint256 poolId,
        uint8 outcomeId,
        uint256 amount,
        uint256 gateDeadline,
        bytes calldata gateSig
    ) external;
    function voidUnmatchedPool(uint256 poolId) external;
    function resolve(uint256 poolId, bytes calldata proof) external;
    function triggerTimeoutVoid(uint256 poolId) external;
    function claim(uint256 poolId, address recipient) external;
    function claimFromRouter(address account, uint256 poolId, address recipient) external;

    function getPool(uint256 poolId) external view returns (BetTypes.Pool memory);
    function outcomePool(uint256 poolId, uint8 outcomeId) external view returns (uint256);
    function userOutcomeStake(uint256 poolId, uint8 outcomeId, address user) external view returns (uint256);
    function userTotalStake(uint256 poolId, address user) external view returns (uint256);
    function nextPoolId() external view returns (uint256);
    function TRUSTED_ROUTER() external view returns (address);
    function WETH() external view returns (address);
    function USDC() external view returns (address);
    function USDT() external view returns (address);
    function isSupportedToken(address token) external view returns (bool);
}
