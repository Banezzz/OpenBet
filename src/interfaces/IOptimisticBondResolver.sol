// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IResolver} from "./IResolver.sol";

/// @title IOptimisticBondResolver
/// @notice Interface and data types for the optimistic bonded resolution mechanism.
interface IOptimisticBondResolver is IResolver {
    enum ProposalStatus {
        NONE,
        PROPOSED,
        CHALLENGED,
        ARBITRATED
    }

    struct OptimisticConfig {
        uint256 bondAmount; // 0 < bondAmount <= type(uint128).max
        uint64 challengeWindow; // >= 1 hours
        uint64 settlementBuffer; // >= 1 hours
        address[] arbiters; // 1..=32 unique non-zero addresses
        uint8 arbiterThreshold; // 1..=arbiters.length
        bool allowEarlyPropose;
        bool forbidStakedArbiter;
    }

    struct Proposal {
        uint8 marketKind; // 1 = CORE, 2 = POOL, 3 = ORDER
        ProposalStatus status;
        uint8 proposedOutcome;
        uint8 finalOutcome;
        bool refundBothBonds;
        bool proposerClaimed;
        bool challengerClaimed;
        address token;
        address proposer;
        address challenger;
        uint256 bondAmount;
        uint64 observationStart;
        uint64 proposedAt;
        uint64 challengeDeadline;
        uint64 resolveDeadline;
    }

    // --- Custom Errors ---
    error InvalidCoreContract();
    error InvalidMarketKind();
    error InvalidBondAmount();
    error InvalidChallengeWindow();
    error InvalidSettlementBuffer();
    error InvalidArbiterList();
    error InvalidArbiterThreshold();
    error MarketResolverMismatch();
    error MarketNotOpenForProposal();
    error BettingNotClosed();
    error PoolUnmatched();
    error ObservationNotStarted();
    error EarlyProposeNotAllowed();
    error ProposalWindowClosed();
    error ProposalAlreadyExists();
    error NoExistingProposal();
    error ProposalNotProposed();
    error ProposalNotChallenged();
    error InvalidOutcome();
    error SelfChallengeForbidden();
    error ChallengeWindowClosed();
    error ChallengeWindowActive();
    error ResolveDeadlinePassed();
    error MarketAlreadySettled();
    error ProposalNotFinalized();
    error ProposalChallengedNotArbitrated();
    error InsufficientSignatures();
    error NotAnArbiter(address signer);
    error DuplicateArbiter(address signer);
    error StakedArbiterForbidden(address signer);
    error InvalidArbiterSignature(address signer);
    error ZeroAddress();
    error AlreadyClaimed();
    error NothingToClaim();
    error UnsupportedTokenTransfer();
    error UnauthorizedCaller();
    error OrderUnmatched();
    error InvalidMarketStatus();

    // --- Events ---
    event OutcomeProposed(
        address indexed core,
        uint256 indexed marketId,
        address indexed proposer,
        uint8 marketKind,
        uint8 proposedOutcome,
        uint256 bondAmount,
        uint64 challengeDeadline
    );
    event OutcomeChallenged(
        address indexed core, uint256 indexed marketId, address indexed challenger, uint256 bondAmount
    );
    event DisputeArbitrated(
        address indexed core,
        uint256 indexed marketId,
        uint8 rulingOutcome,
        bool refundBothBonds,
        uint64 resolveDeadline
    );
    event OptimisticBondClaimed(
        address indexed core, uint256 indexed marketId, address indexed account, address recipient, uint256 amount
    );

    // --- Constants & Helpers ---
    function MIN_CHALLENGE_WINDOW() external view returns (uint64);
    function MIN_SETTLEMENT_BUFFER() external view returns (uint64);
    function MARKET_KIND_CORE() external view returns (uint8);
    function MARKET_KIND_POOL() external view returns (uint8);
    function MARKET_KIND_ORDER() external view returns (uint8);
    function ARBITRATE_DISPUTE_TYPEHASH() external view returns (bytes32);

    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function hashArbitrateDispute(address core, uint256 marketId, uint8 rulingOutcome, bool refundBothBonds)
        external
        view
        returns (bytes32);
    function computeProposalKey(address core, uint256 marketId) external pure returns (bytes32);
    function TRUSTED_ROUTER() external view returns (address);

    // --- State-changing functions ---
    function proposeOutcome(address core, uint8 marketKind, uint256 marketId, uint8 proposedOutcome) external;
    function proposeOutcomeFromRouter(
        address proposer,
        address core,
        uint256 marketId,
        uint8 marketKind,
        uint8 proposedOutcome
    ) external;
    function challengeOutcome(address core, uint256 marketId) external;
    function challengeFromRouter(address challenger, address core, uint256 marketId) external;
    function arbitrateDispute(
        address core,
        uint256 marketId,
        uint8 rulingOutcome,
        bool refundBothBonds,
        address[] calldata signers,
        bytes[] calldata signatures
    ) external;
    function claimBond(address core, uint256 marketId, address recipient) external returns (uint256 payout);
    function claimBondFromRouter(address claimant, address core, uint256 marketId, address recipient)
        external
        returns (uint256 payout);

    // --- View functions ---
    function previewClaimableBond(address core, uint256 marketId, address account) external view returns (uint256);
    function getProposal(address core, uint256 marketId) external view returns (Proposal memory);
}
