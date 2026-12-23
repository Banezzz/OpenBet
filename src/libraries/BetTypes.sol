// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

library BetTypes {
    uint8 internal constant OUTCOME_VOID = 0;
    uint8 internal constant OUTCOME_MAKER_WINS = 1;
    uint8 internal constant OUTCOME_TAKER_WINS = 2;

    uint8 internal constant MAX_POOL_OUTCOMES = 32;
    uint8 internal constant MAX_WITNESSES = 32;
    uint64 internal constant MIN_TOUCH_CHALLENGE_WINDOW = 1 hours;
    uint64 internal constant MIN_MAX_STALENESS = 60;
    uint256 internal constant SEQUENCER_GRACE_PERIOD = 1 hours;

    enum BetStatus {
        NONE,
        OPEN,
        LOCKED,
        CANCELLED,
        RESOLVED
    }

    enum PoolStatus {
        NONE,
        OPEN,
        RESOLVED
    }

    enum PriceMode {
        EXPIRY_GTE,
        EXPIRY_LTE,
        TOUCH_GTE,
        TOUCH_LTE
    }

    enum OrderStatus {
        NONE,
        OPEN,
        CANCELLED,
        RESOLVED
    }

    /// @notice Passed by core contracts to IResolver.verifyResolution
    struct ResolveContext {
        address core;
        uint256 marketId;
        uint8 numOutcomes;
        uint64 observationStart; // OpenBetCore: lockedAt; OpenBetPool: bettingCloseTime
        uint64 expiry;
        uint64 resolveDeadline;
    }

    struct Bet {
        address maker;
        address taker; // address(0) when open to anyone; populated upon acceptBet
        address token;
        address resolver;
        uint256 makerStake;
        uint256 takerStake;
        uint64 acceptDeadline;
        uint64 lockedAt;
        uint64 expiry;
        uint64 resolveDeadline;
        BetStatus status;
        uint8 finalOutcome; // 0 = VOID, 1 = MAKER_WINS, 2 = TAKER_WINS
        bytes32 termsHash;
        bytes resolverData;
    }

    struct Pool {
        address creator;
        address token;
        address resolver;
        address gateSigner; // address(0) = open pool; non-zero = EIP-712 invite required
        uint64 bettingCloseTime;
        uint64 expiry;
        uint64 resolveDeadline;
        uint8 numOutcomes; // 2..MAX_POOL_OUTCOMES
        uint8 activeOutcomesCount;
        uint8 finalOutcome; // 0 = VOID, 1..numOutcomes = winning outcome
        PoolStatus status;
        uint256 maxStakePerUser; // 0 = unlimited
        uint256 totalPool;
        bytes32 termsHash;
        bytes resolverData;
    }

    struct Order {
        address maker;
        address token;
        address resolver;
        address gateSigner; // address(0) = public; non-zero = EIP-712 OrderInvite required
        uint256 totalMakerStake;
        uint256 totalTakerStake;
        uint256 filledTakerStake;
        uint256 matchedMakerStake; // sum of floor(fillAmount * totalMakerStake / totalTakerStake) across all fills
        uint256 minFillAmount; // 0 = any >= 1; tail-clamped to min(minFillAmount, remainingCapacity)
        uint256 maxFillPerUser; // 0 = unlimited
        uint64 fillCloseTime;
        uint64 expiry;
        uint64 resolveDeadline;
        OrderStatus status;
        uint8 finalOutcome; // 0 = VOID, 1 = MAKER_WINS, 2 = TAKERS_WIN
        bool unmatchedWithdrawn;
        uint32 fillerCount;
        bytes32 termsHash;
        bytes resolverData;
    }

    struct MultisigConfig {
        address[] witnesses;
        uint8 threshold;
        bool allowEarlyResolve;
        bool forbidStakedWitness;
    }

    struct MultisigProof {
        uint8 outcome;
        address[] signers;
        bytes[] signatures;
    }

    struct ChainlinkConfig {
        address priceFeed;
        int256 targetPrice;
        PriceMode mode;
        uint64 maxStaleness;
        uint64 touchChallengeWindow; // 0 for EXPIRY_*; >= 1 hours for TOUCH_*
    }

    struct ChainlinkProof {
        bool isTouchClaim; // Ignored for EXPIRY_*; true = touch proof, false = no-touch claim
        uint80 roundId;
        uint80 nextRoundId; // Optional (0 = assert roundId is latestRoundId after expiry)
    }
}
