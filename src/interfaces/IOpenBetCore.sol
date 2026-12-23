// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BetTypes} from "../libraries/BetTypes.sol";
import {IMarketStakeQuery} from "./IMarketStakeQuery.sol";

interface IOpenBetCore is IMarketStakeQuery {
    struct CreateBetParams {
        address taker; // address(0) for open link
        address token;
        address resolver;
        uint256 makerStake;
        uint256 takerStake;
        uint64 acceptDeadline;
        uint64 expiry;
        uint64 resolveDeadline;
        bytes32 termsHash;
        bytes resolverData;
    }

    // --- Custom Errors ---
    error ZeroAddress();
    error ZeroAmount();
    error InvalidDeadlines();
    error InvalidOutcome();
    error InvalidStatus(BetTypes.BetStatus expected, BetTypes.BetStatus actual);
    error UnauthorizedCaller();
    error SelfBetForbidden();
    error AcceptDeadlinePassed();
    error ResolveDeadlinePassed();
    error ResolveDeadlineNotReached();
    error SignatureExpired();
    error InvalidSignature();
    error UnsupportedToken();
    error UnsupportedTokenTransfer();
    error AlreadyClaimed();
    error NothingToClaim();

    // --- Events ---
    event BetCreated(
        uint256 indexed betId,
        address indexed maker,
        address indexed designatedTaker,
        address token,
        uint256 makerStake,
        uint256 takerStake,
        address resolver,
        uint64 acceptDeadline,
        uint64 expiry,
        uint64 resolveDeadline,
        bytes32 termsHash
    );
    event BetAccepted(uint256 indexed betId, address indexed taker, uint64 lockedAt);
    event BetCancelled(uint256 indexed betId, address indexed maker, address recipient, uint256 refundAmount);
    event BetResolved(uint256 indexed betId, uint8 outcome, uint8 resolutionPath); // 1=Resolver, 2=Mutual, 3=TimeoutVoid
    event BetClaimed(uint256 indexed betId, address indexed account, address indexed recipient, uint256 amount);

    // --- Functions ---
    function createBet(CreateBetParams calldata params) external returns (uint256 betId);
    function createBetFromRouter(address maker, CreateBetParams calldata params) external returns (uint256 betId);
    function acceptBet(uint256 betId) external;
    function acceptBetFromRouter(address taker, uint256 betId) external;
    function cancelBet(uint256 betId, address recipient) external;
    function cancelBetFromRouter(address maker, uint256 betId, address recipient) external;
    function resolve(uint256 betId, bytes calldata proof) external;
    function mutualResolve(
        uint256 betId,
        uint8 outcome,
        uint256 sigDeadline,
        bytes calldata makerSig,
        bytes calldata takerSig
    ) external;
    function triggerTimeoutVoid(uint256 betId) external;
    function claim(uint256 betId, address recipient) external;
    function claimFromRouter(address account, uint256 betId, address recipient) external;

    function getBet(uint256 betId) external view returns (BetTypes.Bet memory);
    function nextBetId() external view returns (uint256);
    function TRUSTED_ROUTER() external view returns (address);
    function WETH() external view returns (address);
    function USDC() external view returns (address);
    function USDT() external view returns (address);
    function isSupportedToken(address token) external view returns (bool);
}
