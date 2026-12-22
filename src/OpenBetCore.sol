// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

import {BetTypes} from "./libraries/BetTypes.sol";
import {IOpenBetCore} from "./interfaces/IOpenBetCore.sol";
import {IResolver} from "./interfaces/IResolver.sol";

/// @title OpenBetCore
/// @notice 1v1 fixed-odds escrow with asymmetric stakes, designated or open-link takers,
///         mutual off-chain signed resolution, timeout void, and pull-payment claims.
contract OpenBetCore is IOpenBetCore, EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant MUTUAL_RESOLVE_TYPEHASH =
        keccak256("MutualResolve(uint256 betId,uint8 outcome,uint256 deadline)");

    address public immutable override TRUSTED_ROUTER;
    address public immutable override WETH;
    address public immutable override USDC;
    address public immutable override USDT;

    mapping(uint256 => BetTypes.Bet) private _bets;
    mapping(uint256 => mapping(address => bool)) public claimed;

    uint256 public override nextBetId = 1;

    constructor(address weth, address usdc, address usdt, address trustedRouter) EIP712("OpenBetCore", "1") {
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

    function hashMutualResolve(uint256 betId, uint8 outcome, uint256 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(MUTUAL_RESOLVE_TYPEHASH, betId, outcome, deadline)));
    }

    // -------------------------------------------------------------------------
    // State-changing functions
    // -------------------------------------------------------------------------

    function createBet(CreateBetParams calldata params) external override nonReentrant returns (uint256 betId) {
        return _createBet(msg.sender, params);
    }

    function createBetFromRouter(address maker, CreateBetParams calldata params)
        external
        override
        nonReentrant
        returns (uint256 betId)
    {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        return _createBet(maker, params);
    }

    function acceptBet(uint256 betId) external override nonReentrant {
        _acceptBet(msg.sender, betId);
    }

    function acceptBetFromRouter(address taker, uint256 betId) external override nonReentrant {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        _acceptBet(taker, betId);
    }

    function _createBet(address maker, CreateBetParams calldata params) private returns (uint256 betId) {
        if (maker == address(0) || params.token == address(0) || params.resolver == address(0)) revert ZeroAddress();
        if (!isSupportedToken(params.token)) revert UnsupportedToken();
        if (params.makerStake == 0 || params.takerStake == 0) revert ZeroAmount();
        if (
            block.timestamp >= params.acceptDeadline || params.acceptDeadline >= params.expiry
                || params.expiry >= params.resolveDeadline
        ) revert InvalidDeadlines();

        IResolver(params.resolver).validateConfig(2, params.expiry, params.resolveDeadline, params.resolverData);

        _pullExactTokens(params.token, msg.sender, params.makerStake);

        betId = nextBetId++;
        BetTypes.Bet storage bet = _bets[betId];
        bet.maker = maker;
        bet.taker = params.taker;
        bet.token = params.token;
        bet.resolver = params.resolver;
        bet.makerStake = params.makerStake;
        bet.takerStake = params.takerStake;
        bet.acceptDeadline = params.acceptDeadline;
        bet.expiry = params.expiry;
        bet.resolveDeadline = params.resolveDeadline;
        bet.status = BetTypes.BetStatus.OPEN;
        bet.termsHash = params.termsHash;
        bet.resolverData = params.resolverData;

        emit BetCreated(
            betId,
            maker,
            params.taker,
            params.token,
            params.makerStake,
            params.takerStake,
            params.resolver,
            params.acceptDeadline,
            params.expiry,
            params.resolveDeadline,
            params.termsHash
        );
    }

    function _acceptBet(address taker, uint256 betId) private {
        if (taker == address(0)) revert ZeroAddress();
        BetTypes.Bet storage bet = _bets[betId];
        if (bet.status != BetTypes.BetStatus.OPEN) revert InvalidStatus(BetTypes.BetStatus.OPEN, bet.status);
        if (taker == bet.maker) revert SelfBetForbidden();
        if (bet.taker != address(0) && taker != bet.taker) revert UnauthorizedCaller();
        if (block.timestamp > bet.acceptDeadline) revert AcceptDeadlinePassed();

        _pullExactTokens(bet.token, msg.sender, bet.takerStake);

        // Casting to uint64 is safe: the timeline requires block.timestamp <= acceptDeadline (uint64).
        uint64 lockedAt = uint64(block.timestamp);
        bet.taker = taker;
        bet.lockedAt = lockedAt;
        bet.status = BetTypes.BetStatus.LOCKED;

        emit BetAccepted(betId, taker, lockedAt);
    }

    function cancelBet(uint256 betId, address recipient) external override nonReentrant {
        _cancelBet(msg.sender, betId, recipient);
    }

    function cancelBetFromRouter(address maker, uint256 betId, address recipient) external override nonReentrant {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        _cancelBet(maker, betId, recipient);
    }

    function _cancelBet(address maker, uint256 betId, address recipient) private {
        if (maker == address(0) || recipient == address(0)) revert ZeroAddress();
        BetTypes.Bet storage bet = _bets[betId];
        if (bet.status != BetTypes.BetStatus.OPEN) revert InvalidStatus(BetTypes.BetStatus.OPEN, bet.status);
        if (maker != bet.maker) revert UnauthorizedCaller();

        bet.status = BetTypes.BetStatus.CANCELLED;
        IERC20(bet.token).safeTransfer(recipient, bet.makerStake);

        emit BetCancelled(betId, bet.maker, recipient, bet.makerStake);
    }

    function resolve(uint256 betId, bytes calldata proof) external override nonReentrant {
        BetTypes.Bet storage bet = _bets[betId];
        if (bet.status != BetTypes.BetStatus.LOCKED) revert InvalidStatus(BetTypes.BetStatus.LOCKED, bet.status);
        if (block.timestamp > bet.resolveDeadline) revert ResolveDeadlinePassed();

        BetTypes.ResolveContext memory ctx = BetTypes.ResolveContext({
            core: address(this),
            marketId: betId,
            numOutcomes: 2,
            observationStart: bet.lockedAt,
            expiry: bet.expiry,
            resolveDeadline: bet.resolveDeadline
        });
        uint8 outcome = IResolver(bet.resolver).verifyResolution(ctx, bet.resolverData, proof);
        if (outcome > BetTypes.OUTCOME_TAKER_WINS) revert InvalidOutcome();

        bet.finalOutcome = outcome;
        bet.status = BetTypes.BetStatus.RESOLVED;

        emit BetResolved(betId, outcome, 1);
    }

    function mutualResolve(
        uint256 betId,
        uint8 outcome,
        uint256 sigDeadline,
        bytes calldata makerSig,
        bytes calldata takerSig
    ) external override nonReentrant {
        BetTypes.Bet storage bet = _bets[betId];
        if (bet.status != BetTypes.BetStatus.LOCKED) revert InvalidStatus(BetTypes.BetStatus.LOCKED, bet.status);
        if (outcome > BetTypes.OUTCOME_TAKER_WINS) revert InvalidOutcome();
        if (block.timestamp > sigDeadline) revert SignatureExpired();

        bytes32 digest = hashMutualResolve(betId, outcome, sigDeadline);
        if (!SignatureChecker.isValidSignatureNow(bet.maker, digest, makerSig)) revert InvalidSignature();
        if (!SignatureChecker.isValidSignatureNow(bet.taker, digest, takerSig)) revert InvalidSignature();

        bet.finalOutcome = outcome;
        bet.status = BetTypes.BetStatus.RESOLVED;

        emit BetResolved(betId, outcome, 2);
    }

    function triggerTimeoutVoid(uint256 betId) external override nonReentrant {
        BetTypes.Bet storage bet = _bets[betId];
        if (bet.status != BetTypes.BetStatus.LOCKED) revert InvalidStatus(BetTypes.BetStatus.LOCKED, bet.status);
        if (block.timestamp <= bet.resolveDeadline) revert ResolveDeadlineNotReached();

        bet.finalOutcome = BetTypes.OUTCOME_VOID;
        bet.status = BetTypes.BetStatus.RESOLVED;

        emit BetResolved(betId, BetTypes.OUTCOME_VOID, 3);
    }

    function claim(uint256 betId, address recipient) external override nonReentrant {
        _claim(msg.sender, betId, recipient);
    }

    function claimFromRouter(address account, uint256 betId, address recipient) external override nonReentrant {
        if (msg.sender != TRUSTED_ROUTER) revert UnauthorizedCaller();
        _claim(account, betId, recipient);
    }

    function _claim(address account, uint256 betId, address recipient) private {
        if (account == address(0) || recipient == address(0)) revert ZeroAddress();
        BetTypes.Bet storage bet = _bets[betId];
        if (bet.status != BetTypes.BetStatus.RESOLVED) {
            revert InvalidStatus(BetTypes.BetStatus.RESOLVED, bet.status);
        }
        if (claimed[betId][account]) revert AlreadyClaimed();

        uint256 payout = _computePayout(bet, account);
        if (payout == 0) revert NothingToClaim();

        claimed[betId][account] = true;
        IERC20(bet.token).safeTransfer(recipient, payout);

        emit BetClaimed(betId, account, recipient, payout);
    }

    // -------------------------------------------------------------------------
    // View functions
    // -------------------------------------------------------------------------

    function getBet(uint256 betId) external view override returns (BetTypes.Bet memory) {
        return _bets[betId];
    }

    function isSupportedToken(address token) public view override returns (bool) {
        return token != address(0) && (token == WETH || token == USDC || token == USDT);
    }

    function hasStake(uint256 marketId, address account) external view override returns (bool) {
        if (account == address(0)) return false;
        BetTypes.Bet storage bet = _bets[marketId];
        if (bet.status == BetTypes.BetStatus.OPEN) return account == bet.maker;
        if (bet.status == BetTypes.BetStatus.LOCKED || bet.status == BetTypes.BetStatus.RESOLVED) {
            return account == bet.maker || account == bet.taker;
        }
        return false;
    }

    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------

    function _computePayout(BetTypes.Bet storage bet, address account) private view returns (uint256) {
        uint8 finalOutcome = bet.finalOutcome;
        if (finalOutcome == BetTypes.OUTCOME_VOID) {
            if (account == bet.maker) return bet.makerStake;
            if (account == bet.taker) return bet.takerStake;
            return 0;
        }
        address winner = finalOutcome == BetTypes.OUTCOME_MAKER_WINS ? bet.maker : bet.taker;
        if (account != winner) return 0;
        return bet.makerStake + bet.takerStake;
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
