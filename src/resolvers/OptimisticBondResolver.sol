// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

import {BetTypes} from "../libraries/BetTypes.sol";
import {IMarketStakeQuery} from "../interfaces/IMarketStakeQuery.sol";
import {IOpenBetCore} from "../interfaces/IOpenBetCore.sol";
import {IOpenBetPool} from "../interfaces/IOpenBetPool.sol";
import {IOpenBetOrder} from "../interfaces/IOpenBetOrder.sol";
import {IOptimisticBondResolver} from "../interfaces/IOptimisticBondResolver.sol";

/// @title OptimisticBondResolver
/// @notice Optimistic bonded resolution mechanism for OpenBetCore and OpenBetPool.
///         A proposer posts a bond denominated in the market's own ERC-20 token and proposes
///         an outcome with a mandatory challenge window and settlement buffer. If unchallenged,
///         the proposal resolves the market; if challenged, an M-of-N arbiter multisig
///         (EOA or ERC-1271) rules via EIP-712 signed ruling. Bonds are conserved and claimable
///         through pull payments even when markets settle early via mutualResolve or time out.
contract OptimisticBondResolver is IOptimisticBondResolver, EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint64 public constant override MIN_CHALLENGE_WINDOW = 1 hours;
    uint64 public constant override MIN_SETTLEMENT_BUFFER = 1 hours;
    uint8 public constant override MARKET_KIND_CORE = 1;
    uint8 public constant override MARKET_KIND_POOL = 2;
    uint8 public constant override MARKET_KIND_ORDER = 3;

    bytes32 public constant override ARBITRATE_DISPUTE_TYPEHASH =
        keccak256("ArbitrateDispute(address core,uint256 marketId,uint8 rulingOutcome,bool refundBothBonds)");

    struct MarketSnapshot {
        address token;
        uint8 numOutcomes;
        uint64 observationStart;
        uint64 expiry;
        uint64 resolveDeadline;
        bytes resolverData;
    }

    address public immutable override TRUSTED_ROUTER;

    mapping(bytes32 => Proposal) private _proposals;

    constructor(address trustedRouter) EIP712("OpenBetOptimisticBondResolver", "1") {
        TRUSTED_ROUTER = trustedRouter;
    }

    // -------------------------------------------------------------------------
    // EIP-712 helpers
    // -------------------------------------------------------------------------

    function DOMAIN_SEPARATOR() external view override returns (bytes32) {
        return _domainSeparatorV4();
    }

    function hashArbitrateDispute(address core, uint256 marketId, uint8 rulingOutcome, bool refundBothBonds)
        public
        view
        override
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(abi.encode(ARBITRATE_DISPUTE_TYPEHASH, core, marketId, rulingOutcome, refundBothBonds))
        );
    }

    function computeProposalKey(address core, uint256 marketId) public pure override returns (bytes32) {
        return keccak256(abi.encode(core, marketId));
    }

    // -------------------------------------------------------------------------
    // IResolver
    // -------------------------------------------------------------------------

    function validateConfig(uint8, uint64 expiry, uint64 resolveDeadline, bytes calldata resolverData)
        external
        pure
        override
    {
        OptimisticConfig memory cfg = abi.decode(resolverData, (OptimisticConfig));
        _validateConfig(cfg, expiry, resolveDeadline);
    }

    function verifyResolution(BetTypes.ResolveContext calldata ctx, bytes calldata resolverData, bytes calldata)
        external
        view
        override
        returns (uint8)
    {
        OptimisticConfig memory cfg = abi.decode(resolverData, (OptimisticConfig));
        _validateConfig(cfg, ctx.expiry, ctx.resolveDeadline);

        Proposal storage p = _proposals[computeProposalKey(ctx.core, ctx.marketId)];
        if (p.status == ProposalStatus.NONE || p.proposedAt < ctx.observationStart) {
            revert ProposalNotFinalized();
        }

        if (p.status == ProposalStatus.PROPOSED) {
            if (block.timestamp <= uint256(p.challengeDeadline)) revert ChallengeWindowActive();
            return p.proposedOutcome;
        }
        if (p.status == ProposalStatus.ARBITRATED) {
            return p.finalOutcome;
        }
        revert ProposalChallengedNotArbitrated();
    }

    // -------------------------------------------------------------------------
    // State-changing functions
    // -------------------------------------------------------------------------

    function proposeOutcome(address core, uint8 marketKind, uint256 marketId, uint8 proposedOutcome)
        external
        override
        nonReentrant
    {
        _proposeOutcome(msg.sender, core, marketKind, marketId, proposedOutcome);
    }

    function proposeOutcomeFromRouter(
        address proposer,
        address core,
        uint256 marketId,
        uint8 marketKind,
        uint8 proposedOutcome
    ) external override nonReentrant {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        _proposeOutcome(proposer, core, marketKind, marketId, proposedOutcome);
    }

    function _proposeOutcome(address proposer, address core, uint8 marketKind, uint256 marketId, uint8 proposedOutcome)
        private
    {
        if (proposer == address(0)) revert ZeroAddress();
        if (core == address(0) || core.code.length == 0) revert InvalidCoreContract();
        if (marketKind != MARKET_KIND_CORE && marketKind != MARKET_KIND_POOL && marketKind != MARKET_KIND_ORDER) {
            revert InvalidMarketKind();
        }

        bytes32 key = computeProposalKey(core, marketId);
        if (_proposals[key].status != ProposalStatus.NONE) revert ProposalAlreadyExists();

        MarketSnapshot memory market = _readProposableMarket(core, marketKind, marketId);
        OptimisticConfig memory cfg = abi.decode(market.resolverData, (OptimisticConfig));
        _validateConfig(cfg, market.expiry, market.resolveDeadline);

        if (proposedOutcome > market.numOutcomes) revert InvalidOutcome();
        if (!cfg.allowEarlyPropose && block.timestamp < uint256(market.expiry)) revert EarlyProposeNotAllowed();

        uint256 proposedAtU256 = block.timestamp;
        uint256 challengeDeadlineU256 = proposedAtU256 + uint256(cfg.challengeWindow);
        if (challengeDeadlineU256 + uint256(cfg.settlementBuffer) > uint256(market.resolveDeadline)) {
            revert ProposalWindowClosed();
        }

        Proposal storage p = _proposals[key];
        p.marketKind = marketKind;
        p.status = ProposalStatus.PROPOSED;
        p.proposedOutcome = proposedOutcome;
        p.finalOutcome = 0;
        p.refundBothBonds = false;
        p.proposerClaimed = false;
        p.challengerClaimed = false;
        p.token = market.token;
        p.proposer = proposer;
        p.challenger = address(0);
        p.bondAmount = cfg.bondAmount;
        p.observationStart = market.observationStart;
        p.proposedAt = uint64(proposedAtU256);
        p.challengeDeadline = uint64(challengeDeadlineU256);
        p.resolveDeadline = market.resolveDeadline;

        _pullExactTokens(market.token, msg.sender, cfg.bondAmount);

        emit OutcomeProposed(
            core, marketId, proposer, marketKind, proposedOutcome, cfg.bondAmount, uint64(challengeDeadlineU256)
        );
    }

    function challengeOutcome(address core, uint256 marketId) external override nonReentrant {
        _challengeOutcome(msg.sender, core, marketId);
    }

    function challengeFromRouter(address challenger, address core, uint256 marketId) external override nonReentrant {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        _challengeOutcome(challenger, core, marketId);
    }

    function _challengeOutcome(address challenger, address core, uint256 marketId) private {
        if (challenger == address(0)) revert ZeroAddress();
        if (core == address(0) || core.code.length == 0) revert InvalidCoreContract();

        Proposal storage p = _proposals[computeProposalKey(core, marketId)];
        if (p.status == ProposalStatus.NONE) revert NoExistingProposal();
        if (p.status != ProposalStatus.PROPOSED) revert ProposalNotProposed();
        if (p.proposerClaimed || p.challengerClaimed) revert MarketAlreadySettled();
        if (block.timestamp > uint256(p.challengeDeadline)) revert ChallengeWindowClosed();
        if (challenger == p.proposer) revert SelfChallengeForbidden();
        if (!_isMarketStillUnresolved(p.marketKind, core, marketId)) revert MarketAlreadySettled();

        uint256 bondAmount = p.bondAmount;
        address token = p.token;

        p.status = ProposalStatus.CHALLENGED;
        p.challenger = challenger;

        _pullExactTokens(token, msg.sender, bondAmount);

        emit OutcomeChallenged(core, marketId, challenger, bondAmount);
    }

    function arbitrateDispute(
        address core,
        uint256 marketId,
        uint8 rulingOutcome,
        bool refundBothBonds,
        address[] calldata signers,
        bytes[] calldata signatures
    ) external override nonReentrant {
        if (core == address(0) || core.code.length == 0) revert InvalidCoreContract();

        Proposal storage p = _proposals[computeProposalKey(core, marketId)];
        if (p.status == ProposalStatus.NONE) revert NoExistingProposal();
        if (p.status != ProposalStatus.CHALLENGED) revert ProposalNotChallenged();
        if (p.proposerClaimed || p.challengerClaimed || p.refundBothBonds) revert MarketAlreadySettled();
        if (block.timestamp > uint256(p.resolveDeadline)) revert ResolveDeadlinePassed();
        if (!_isMarketStillUnresolved(p.marketKind, core, marketId)) revert MarketAlreadySettled();

        (uint8 numOutcomes, uint64 expiry, bytes memory resolverData) = _readMarketData(p.marketKind, core, marketId);
        OptimisticConfig memory cfg = abi.decode(resolverData, (OptimisticConfig));
        _validateConfig(cfg, expiry, p.resolveDeadline);

        if (rulingOutcome > numOutcomes) revert InvalidOutcome();

        uint256 signerCount = signers.length;
        if (signerCount != signatures.length || signerCount < uint256(cfg.arbiterThreshold)) {
            revert InsufficientSignatures();
        }

        bytes32 digest = hashArbitrateDispute(core, marketId, rulingOutcome, refundBothBonds);
        _verifyArbiterSignatures(core, marketId, cfg, signers, signatures, digest);

        p.status = ProposalStatus.ARBITRATED;
        p.finalOutcome = rulingOutcome;
        p.refundBothBonds = refundBothBonds;

        emit DisputeArbitrated(core, marketId, rulingOutcome, refundBothBonds, p.resolveDeadline);
    }

    function claimBond(address core, uint256 marketId, address recipient)
        external
        override
        nonReentrant
        returns (uint256 payout)
    {
        return _claimBond(msg.sender, core, marketId, recipient);
    }

    function claimBondFromRouter(address claimant, address core, uint256 marketId, address recipient)
        external
        override
        nonReentrant
        returns (uint256 payout)
    {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        return _claimBond(claimant, core, marketId, recipient);
    }

    function _claimBond(address account, address core, uint256 marketId, address recipient)
        private
        returns (uint256 payout)
    {
        if (account == address(0) || recipient == address(0)) revert ZeroAddress();
        if (core == address(0) || core.code.length == 0) revert InvalidCoreContract();

        Proposal storage p = _proposals[computeProposalKey(core, marketId)];
        if (p.status == ProposalStatus.NONE) revert NothingToClaim();

        bool isProposer = account == p.proposer;
        bool isChallenger = p.challenger != address(0) && account == p.challenger;
        if (isProposer && p.proposerClaimed) revert AlreadyClaimed();
        if (isChallenger && p.challengerClaimed) revert AlreadyClaimed();

        payout = _claimableBond(p, core, marketId, account);
        if (payout == 0) revert NothingToClaim();

        uint256 maxRemaining = p.challenger == address(0)
            ? (p.proposerClaimed ? 0 : p.bondAmount)
            : (uint256(p.proposerClaimed ? 0 : 1) + uint256(p.challengerClaimed ? 0 : 1)) * p.bondAmount;
        if (payout > maxRemaining) revert MarketAlreadySettled();

        if (p.status == ProposalStatus.CHALLENGED) {
            p.refundBothBonds = true;
        }
        if (isProposer) {
            p.proposerClaimed = true;
        } else if (isChallenger) {
            p.challengerClaimed = true;
        } else {
            revert NothingToClaim();
        }

        IERC20(p.token).safeTransfer(recipient, payout);

        emit OptimisticBondClaimed(core, marketId, account, recipient, payout);
    }

    // -------------------------------------------------------------------------
    // View functions
    // -------------------------------------------------------------------------

    function previewClaimableBond(address core, uint256 marketId, address account)
        public
        view
        override
        returns (uint256)
    {
        return _claimableBond(_proposals[computeProposalKey(core, marketId)], core, marketId, account);
    }

    function getProposal(address core, uint256 marketId) external view override returns (Proposal memory) {
        return _proposals[computeProposalKey(core, marketId)];
    }

    // -------------------------------------------------------------------------
    // Internal validation helpers
    // -------------------------------------------------------------------------

    function _validateConfig(OptimisticConfig memory cfg, uint64 expiry, uint64 resolveDeadline) private pure {
        if (cfg.bondAmount == 0 || cfg.bondAmount > type(uint128).max) revert InvalidBondAmount();
        if (cfg.challengeWindow < MIN_CHALLENGE_WINDOW) revert InvalidChallengeWindow();
        if (cfg.settlementBuffer < MIN_SETTLEMENT_BUFFER) revert InvalidSettlementBuffer();
        if (uint256(expiry) + uint256(cfg.challengeWindow) + uint256(cfg.settlementBuffer) > uint256(resolveDeadline)) {
            revert InvalidSettlementBuffer();
        }

        uint256 arbiterCount = cfg.arbiters.length;
        if (arbiterCount == 0 || arbiterCount > BetTypes.MAX_WITNESSES) revert InvalidArbiterList();

        for (uint256 i = 0; i < arbiterCount; ++i) {
            address arbiter = cfg.arbiters[i];
            if (arbiter == address(0)) revert InvalidArbiterList();
            for (uint256 j = 0; j < i; ++j) {
                if (cfg.arbiters[j] == arbiter) revert InvalidArbiterList();
            }
        }

        if (cfg.arbiterThreshold == 0 || uint256(cfg.arbiterThreshold) > arbiterCount) {
            revert InvalidArbiterThreshold();
        }
    }

    // -------------------------------------------------------------------------
    // Internal market read helpers
    // -------------------------------------------------------------------------

    function _readProposableMarket(address core, uint8 marketKind, uint256 marketId)
        private
        view
        returns (MarketSnapshot memory market)
    {
        if (marketKind == MARKET_KIND_CORE) {
            BetTypes.Bet memory bet = IOpenBetCore(core).getBet(marketId);
            if (bet.resolver != address(this)) revert MarketResolverMismatch();
            if (bet.status != BetTypes.BetStatus.LOCKED) revert MarketNotOpenForProposal();
            if (block.timestamp < uint256(bet.lockedAt)) revert ObservationNotStarted();

            market = MarketSnapshot({
                token: bet.token,
                numOutcomes: 2,
                observationStart: bet.lockedAt,
                expiry: bet.expiry,
                resolveDeadline: bet.resolveDeadline,
                resolverData: bet.resolverData
            });
        } else if (marketKind == MARKET_KIND_POOL) {
            BetTypes.Pool memory pool = IOpenBetPool(core).getPool(marketId);
            if (pool.resolver != address(this)) revert MarketResolverMismatch();
            if (pool.status != BetTypes.PoolStatus.OPEN) revert MarketNotOpenForProposal();
            if (block.timestamp < uint256(pool.bettingCloseTime)) revert BettingNotClosed();
            if (pool.activeOutcomesCount < 2) revert PoolUnmatched();

            market = MarketSnapshot({
                token: pool.token,
                numOutcomes: pool.numOutcomes,
                observationStart: pool.bettingCloseTime,
                expiry: pool.expiry,
                resolveDeadline: pool.resolveDeadline,
                resolverData: pool.resolverData
            });
        } else if (marketKind == MARKET_KIND_ORDER) {
            BetTypes.Order memory order = IOpenBetOrder(core).getOrder(marketId);
            if (order.resolver != address(this)) revert MarketResolverMismatch();
            if (order.status != BetTypes.OrderStatus.OPEN) revert InvalidMarketStatus();
            if (block.timestamp < uint256(order.fillCloseTime)) revert BettingNotClosed();
            if (order.filledTakerStake == 0) revert OrderUnmatched();

            market = MarketSnapshot({
                token: order.token,
                numOutcomes: 2,
                observationStart: order.fillCloseTime,
                expiry: order.expiry,
                resolveDeadline: order.resolveDeadline,
                resolverData: order.resolverData
            });
        } else {
            revert InvalidMarketKind();
        }
    }

    function _readMarketData(uint8 marketKind, address core, uint256 marketId)
        private
        view
        returns (uint8 numOutcomes, uint64 expiry, bytes memory resolverData)
    {
        if (marketKind == MARKET_KIND_CORE) {
            BetTypes.Bet memory bet = IOpenBetCore(core).getBet(marketId);
            return (2, bet.expiry, bet.resolverData);
        }
        if (marketKind == MARKET_KIND_POOL) {
            BetTypes.Pool memory pool = IOpenBetPool(core).getPool(marketId);
            return (pool.numOutcomes, pool.expiry, pool.resolverData);
        }
        if (marketKind == MARKET_KIND_ORDER) {
            BetTypes.Order memory order = IOpenBetOrder(core).getOrder(marketId);
            return (2, order.expiry, order.resolverData);
        }
        revert InvalidMarketKind();
    }

    function _isMarketStillUnresolved(uint8 marketKind, address core, uint256 marketId) private view returns (bool) {
        if (marketKind == MARKET_KIND_CORE) {
            return IOpenBetCore(core).getBet(marketId).status == BetTypes.BetStatus.LOCKED;
        }
        if (marketKind == MARKET_KIND_POOL) {
            return IOpenBetPool(core).getPool(marketId).status == BetTypes.PoolStatus.OPEN;
        }
        if (marketKind == MARKET_KIND_ORDER) {
            return IOpenBetOrder(core).getOrder(marketId).status == BetTypes.OrderStatus.OPEN;
        }
        return false;
    }

    // -------------------------------------------------------------------------
    // Internal signature & payout helpers
    // -------------------------------------------------------------------------

    function _verifyArbiterSignatures(
        address core,
        uint256 marketId,
        OptimisticConfig memory cfg,
        address[] calldata signers,
        bytes[] calldata signatures,
        bytes32 digest
    ) private view {
        uint256 seenMask = 0;
        address[] memory arbiters = cfg.arbiters;

        for (uint256 i = 0; i < signers.length; ++i) {
            address signer = signers[i];
            uint256 arbiterIndex = _findArbiter(arbiters, signer);
            if (arbiterIndex == type(uint256).max) revert NotAnArbiter(signer);

            uint256 bit = uint256(1) << arbiterIndex;
            if ((seenMask & bit) != 0) revert DuplicateArbiter(signer);
            seenMask |= bit;

            if (cfg.forbidStakedArbiter && IMarketStakeQuery(core).hasStake(marketId, signer)) {
                revert StakedArbiterForbidden(signer);
            }

            if (!SignatureChecker.isValidSignatureNow(signer, digest, signatures[i])) {
                revert InvalidArbiterSignature(signer);
            }
        }
    }

    function _findArbiter(address[] memory arbiters, address signer) private pure returns (uint256) {
        uint256 len = arbiters.length;
        for (uint256 j = 0; j < len; ++j) {
            if (arbiters[j] == signer) return j;
        }
        return type(uint256).max;
    }

    function _claimableBond(Proposal storage p, address core, uint256 marketId, address account)
        private
        view
        returns (uint256)
    {
        if (account == address(0)) return 0;

        ProposalStatus status = p.status;
        if (status == ProposalStatus.NONE) return 0;

        if (status == ProposalStatus.PROPOSED) {
            if (account != p.proposer || p.proposerClaimed) return 0;
            bool finalizable = block.timestamp > uint256(p.challengeDeadline)
                || !_isMarketStillUnresolved(p.marketKind, core, marketId);
            return finalizable ? p.bondAmount : 0;
        }

        if (status == ProposalStatus.CHALLENGED) {
            bool refundable = p.refundBothBonds || p.proposerClaimed || p.challengerClaimed
                || block.timestamp > uint256(p.resolveDeadline)
                || !_isMarketStillUnresolved(p.marketKind, core, marketId);
            if (!refundable) return 0;
            if (account == p.proposer) {
                return p.proposerClaimed ? 0 : p.bondAmount;
            }
            if (account == p.challenger) {
                return p.challengerClaimed ? 0 : p.bondAmount;
            }
            return 0;
        }

        // ProposalStatus.ARBITRATED
        uint256 propShare;
        uint256 chalShare;
        if (p.refundBothBonds) {
            propShare = p.bondAmount;
            chalShare = p.bondAmount;
        } else if (p.finalOutcome == p.proposedOutcome) {
            propShare = p.bondAmount * 2;
        } else {
            chalShare = p.bondAmount * 2;
        }

        if (account == p.proposer) {
            return p.proposerClaimed ? 0 : propShare;
        }
        if (account == p.challenger) {
            return p.challengerClaimed ? 0 : chalShare;
        }
        return 0;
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
