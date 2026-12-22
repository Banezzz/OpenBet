// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {BetTypes} from "../../src/libraries/BetTypes.sol";
import {IOpenBetCore} from "../../src/interfaces/IOpenBetCore.sol";
import {IOpenBetPool} from "../../src/interfaces/IOpenBetPool.sol";
import {IOptimisticBondResolver} from "../../src/interfaces/IOptimisticBondResolver.sol";
import {OpenBetCore} from "../../src/OpenBetCore.sol";
import {OpenBetPool} from "../../src/OpenBetPool.sol";
import {OptimisticBondResolver} from "../../src/resolvers/OptimisticBondResolver.sol";
import {MockERC20} from "../mocks/MockERC20.sol";

contract AdversarialFlippableCore {
    mapping(uint256 => BetTypes.Bet) internal _bets;
    uint256 public nextId = 1;

    function createFakeBet(BetTypes.Bet memory bet_) external returns (uint256 id) {
        id = nextId++;
        _bets[id] = bet_;
    }

    function setStatus(uint256 id, BetTypes.BetStatus status_) external {
        _bets[id].status = status_;
    }

    function getBet(uint256 id) external view returns (BetTypes.Bet memory) {
        return _bets[id];
    }

    function hasStake(uint256, address) external pure returns (bool) {
        return false;
    }
}

/// @notice Stateful handler driving OptimisticBondResolver across multiple shared-token Core and Pool markets.
contract OptimisticBondHandler is Test {
    uint256 public constant ACTOR_COUNT = 6;
    uint256 public constant ARBITER_COUNT = 3;
    uint256 public constant BOND_AMOUNT = 5 ether;
    uint64 public constant CHALLENGE_WINDOW = 1 hours;
    uint64 public constant SETTLEMENT_BUFFER = 1 hours;
    uint8 public constant ARBITER_THRESHOLD = 2;

    struct MarketRecord {
        uint8 marketKind;
        address core;
        uint256 marketId;
        uint8 numOutcomes;
        uint64 observationStart;
        uint64 expiry;
        uint64 resolveDeadline;
        uint256 bondAmount;
        bool allowEarlyPropose;
        bool forbidStakedArbiter;
    }

    OpenBetCore public immutable core;
    OpenBetPool public immutable pool;
    AdversarialFlippableCore public immutable fakeCore;
    OptimisticBondResolver public immutable resolver;
    MockERC20 public immutable token;

    address[] public actors;
    mapping(address => uint256) public actorKeys;
    address[] public arbiters;
    uint256[] internal _arbiterKeys;

    MarketRecord[] internal _markets;
    mapping(bytes32 => uint256) public bondDeposited;
    mapping(bytes32 => uint256) public bondClaimed;
    uint256 public totalCalls;

    constructor(OpenBetCore core_, OpenBetPool pool_, OptimisticBondResolver resolver_, MockERC20 token_) {
        core = core_;
        pool = pool_;
        fakeCore = new AdversarialFlippableCore();
        resolver = resolver_;
        token = token_;

        for (uint256 i = 0; i < ACTOR_COUNT; ++i) {
            uint256 pk = 0x100000 + i;
            address actor = vm.addr(pk);
            actors.push(actor);
            actorKeys[actor] = pk;
            token.mint(actor, 1e36);
            vm.startPrank(actor);
            token.approve(address(core), type(uint256).max);
            token.approve(address(pool), type(uint256).max);
            token.approve(address(resolver), type(uint256).max);
            vm.stopPrank();
        }

        for (uint256 i = 0; i < ARBITER_COUNT; ++i) {
            uint256 pk = 0x900000 + i;
            arbiters.push(vm.addr(pk));
            _arbiterKeys.push(pk);
        }
    }

    function marketCount() external view returns (uint256) {
        return _markets.length;
    }

    function getMarket(uint256 index) external view returns (MarketRecord memory) {
        return _markets[index];
    }

    // -------------------------------------------------------------------------
    // Market creation
    // -------------------------------------------------------------------------

    function createCoreMarket(uint256 paramSeed, uint256 stakeSeed, bool allowEarly, bool forbidStaked) external {
        uint256 h = uint256(keccak256(abi.encode(paramSeed)));
        uint256 makerIdx = h % ACTOR_COUNT;
        uint256 takerIdx = (h >> 32) % ACTOR_COUNT;
        if (takerIdx == makerIdx) takerIdx = (takerIdx + 1) % ACTOR_COUNT;
        address maker_ = actors[makerIdx];
        address taker_ = actors[takerIdx];

        uint64 localAcceptDeadline;
        uint64 localExpiry;
        uint64 localResolveDeadline;
        {
            uint64 nowTs = uint64(block.timestamp);
            localAcceptDeadline = nowTs + uint64(bound(h >> 64, 1, 6 hours));
            localExpiry = localAcceptDeadline + uint64(bound(h >> 128, 1, 12 hours));
            localResolveDeadline =
                localExpiry + CHALLENGE_WINDOW + SETTLEMENT_BUFFER + uint64(bound(h >> 192, 1, 12 hours));
        }

        uint256 betId;
        {
            uint256 sh = uint256(keccak256(abi.encode(stakeSeed, paramSeed)));
            IOpenBetCore.CreateBetParams memory params = IOpenBetCore.CreateBetParams({
                taker: taker_,
                token: address(token),
                resolver: address(resolver),
                makerStake: bound(sh, 1, 1e21),
                takerStake: bound(sh >> 128, 1, 1e21),
                acceptDeadline: localAcceptDeadline,
                expiry: localExpiry,
                resolveDeadline: localResolveDeadline,
                termsHash: bytes32(0),
                resolverData: abi.encode(_configFor(allowEarly, forbidStaked))
            });
            vm.prank(maker_);
            betId = core.createBet(params);
            vm.prank(taker_);
            core.acceptBet(betId);
        }

        _markets.push(
            MarketRecord({
                marketKind: 1,
                core: address(core),
                marketId: betId,
                numOutcomes: 2,
                observationStart: core.getBet(betId).lockedAt,
                expiry: localExpiry,
                resolveDeadline: localResolveDeadline,
                bondAmount: BOND_AMOUNT,
                allowEarlyPropose: allowEarly,
                forbidStakedArbiter: forbidStaked
            })
        );
        totalCalls++;
    }

    function createPoolMarket(uint256 paramSeed, uint256 stakeSeed, bool allowEarly, bool forbidStaked) external {
        uint256 h = uint256(keccak256(abi.encode(paramSeed)));
        uint8 numOutcomes = uint8(bound(h, 2, 4));
        address creator = actors[(h >> 64) % ACTOR_COUNT];

        uint64 localClose;
        uint64 localExpiry;
        uint64 localResolveDeadline;
        {
            uint64 nowTs = uint64(block.timestamp);
            localClose = nowTs + uint64(bound(h >> 96, 1, 6 hours));
            localExpiry = localClose + uint64(bound(h >> 160, 1, 12 hours));
            localResolveDeadline =
                localExpiry + CHALLENGE_WINDOW + SETTLEMENT_BUFFER + uint64(bound(h >> 192, 1, 12 hours));
        }

        uint256 poolId;
        {
            vm.prank(creator);
            poolId = pool.createPool(
                IOpenBetPool.CreatePoolParams({
                    token: address(token),
                    resolver: address(resolver),
                    gateSigner: address(0),
                    bettingCloseTime: localClose,
                    expiry: localExpiry,
                    resolveDeadline: localResolveDeadline,
                    numOutcomes: numOutcomes,
                    maxStakePerUser: 0,
                    termsHash: bytes32(0),
                    resolverData: abi.encode(_configFor(allowEarly, forbidStaked))
                })
            );
            uint256 startActor = stakeSeed % ACTOR_COUNT;
            for (uint8 o = 1; o <= 2; ++o) {
                address bettor = actors[(startActor + uint256(o) - 1) % ACTOR_COUNT];
                uint256 amount = bound(uint256(keccak256(abi.encode(stakeSeed, o))), 1, 1e21);
                vm.prank(bettor);
                pool.placeBet(poolId, o, amount, 0, "");
            }
        }

        _markets.push(
            MarketRecord({
                marketKind: 2,
                core: address(pool),
                marketId: poolId,
                numOutcomes: numOutcomes,
                observationStart: localClose,
                expiry: localExpiry,
                resolveDeadline: localResolveDeadline,
                bondAmount: BOND_AMOUNT,
                allowEarlyPropose: allowEarly,
                forbidStakedArbiter: forbidStaked
            })
        );
        totalCalls++;
    }

    // -------------------------------------------------------------------------
    // Resolver lifecycle actions
    // -------------------------------------------------------------------------

    function proposeOutcome(uint256 marketSeed, uint256 actorSeed, uint8 outcomeSeed) external {
        uint256 len = _markets.length;
        if (len == 0) return;
        uint256 start = marketSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            MarketRecord storage m = _markets[(start + i) % len];
            if (m.core != address(core) && m.core != address(pool) && m.core != address(fakeCore)) continue;
            IOptimisticBondResolver.Proposal memory p = resolver.getProposal(m.core, m.marketId);
            if (p.status != IOptimisticBondResolver.ProposalStatus.NONE) continue;
            if (!_marketProposable(m)) continue;

            uint8 outcome = uint8(uint256(outcomeSeed) % (uint256(m.numOutcomes) + 1));
            address proposer = actors[uint256(actorSeed) % ACTOR_COUNT];
            bytes32 key = keccak256(abi.encode(m.core, m.marketId));

            uint256 balanceBefore = token.balanceOf(address(resolver));
            vm.prank(proposer);
            resolver.proposeOutcome(m.core, m.marketKind, m.marketId, outcome);
            bondDeposited[key] += token.balanceOf(address(resolver)) - balanceBefore;
            totalCalls++;
            return;
        }
    }

    function challengeOutcome(uint256 marketSeed, uint256 challengerSeed) external {
        uint256 len = _markets.length;
        if (len == 0) return;
        uint256 start = marketSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            MarketRecord storage m = _markets[(start + i) % len];
            if (m.core != address(core) && m.core != address(pool) && m.core != address(fakeCore)) continue;
            IOptimisticBondResolver.Proposal memory p = resolver.getProposal(m.core, m.marketId);
            if (p.status != IOptimisticBondResolver.ProposalStatus.PROPOSED) continue;
            if (p.proposerClaimed || p.challengerClaimed) continue;
            if (block.timestamp > uint256(p.challengeDeadline)) continue;
            if (!_marketUnresolved(m)) continue;

            uint256 challengerIdx = uint256(challengerSeed) % ACTOR_COUNT;
            address challenger = actors[challengerIdx];
            if (challenger == p.proposer) {
                challenger = actors[(challengerIdx + 1) % ACTOR_COUNT];
            }
            bytes32 key = keccak256(abi.encode(m.core, m.marketId));

            uint256 balanceBefore = token.balanceOf(address(resolver));
            vm.prank(challenger);
            resolver.challengeOutcome(m.core, m.marketId);
            bondDeposited[key] += token.balanceOf(address(resolver)) - balanceBefore;
            totalCalls++;
            return;
        }
    }

    function arbitrateDispute(uint256 marketSeed, uint8 rulingSeed, bool refundBothBonds, uint256 signerSeed) external {
        uint256 len = _markets.length;
        if (len == 0) return;
        uint256 start = marketSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            MarketRecord storage m = _markets[(start + i) % len];
            if (m.core != address(core) && m.core != address(pool) && m.core != address(fakeCore)) continue;
            IOptimisticBondResolver.Proposal memory p = resolver.getProposal(m.core, m.marketId);
            if (p.status != IOptimisticBondResolver.ProposalStatus.CHALLENGED) continue;
            if (p.proposerClaimed || p.challengerClaimed || p.refundBothBonds) continue;
            if (block.timestamp > uint256(p.resolveDeadline)) continue;
            if (!_marketUnresolved(m)) continue;

            uint8 ruling = uint8(uint256(rulingSeed) % (uint256(m.numOutcomes) + 1));
            (address[] memory signers, bytes[] memory signatures) =
                _buildArbitrationProof(m.core, m.marketId, ruling, refundBothBonds, signerSeed);
            resolver.arbitrateDispute(m.core, m.marketId, ruling, refundBothBonds, signers, signatures);
            totalCalls++;
            return;
        }
    }

    function resolveMarket(uint256 marketSeed) external {
        uint256 len = _markets.length;
        if (len == 0) return;
        uint256 start = marketSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            MarketRecord storage m = _markets[(start + i) % len];
            if (m.core != address(core) && m.core != address(pool)) continue;
            IOptimisticBondResolver.Proposal memory p = resolver.getProposal(m.core, m.marketId);
            if (p.status == IOptimisticBondResolver.ProposalStatus.NONE) continue;
            if (p.status == IOptimisticBondResolver.ProposalStatus.CHALLENGED) continue;
            if (
                p.status == IOptimisticBondResolver.ProposalStatus.PROPOSED
                    && block.timestamp <= uint256(p.challengeDeadline)
            ) continue;
            if (block.timestamp > uint256(m.resolveDeadline)) continue;

            if (m.marketKind == 1) {
                BetTypes.Bet memory bet = core.getBet(m.marketId);
                if (bet.status != BetTypes.BetStatus.LOCKED) continue;
                if (block.timestamp > uint256(bet.resolveDeadline)) continue;
                core.resolve(m.marketId, "");
            } else {
                BetTypes.Pool memory poolState = pool.getPool(m.marketId);
                if (poolState.status != BetTypes.PoolStatus.OPEN) continue;
                if (block.timestamp < uint256(poolState.bettingCloseTime)) continue;
                if (block.timestamp > uint256(poolState.resolveDeadline)) continue;
                pool.resolve(m.marketId, "");
            }
            totalCalls++;
            return;
        }
    }

    function mutualResolveCore(uint256 marketSeed, uint8 outcomeSeed, uint64 sigDeadlineDelay) external {
        uint256 len = _markets.length;
        if (len == 0) return;
        uint256 start = marketSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            MarketRecord storage m = _markets[(start + i) % len];
            if (m.marketKind != 1 || m.core != address(core)) continue;
            BetTypes.Bet memory bet = core.getBet(m.marketId);
            if (bet.status != BetTypes.BetStatus.LOCKED) continue;

            uint256 makerPk = actorKeys[bet.maker];
            uint256 takerPk = actorKeys[bet.taker];
            if (makerPk == 0 || takerPk == 0) continue;

            uint8 outcome = uint8(uint256(outcomeSeed) % 3);
            uint256 sigDeadline = block.timestamp + bound(uint256(sigDeadlineDelay), 1, 2 days);
            bytes32 digest = core.hashMutualResolve(m.marketId, outcome, sigDeadline);
            (uint8 mv, bytes32 mr, bytes32 ms) = vm.sign(makerPk, digest);
            (uint8 tv, bytes32 tr, bytes32 ts) = vm.sign(takerPk, digest);

            core.mutualResolve(
                m.marketId, outcome, sigDeadline, abi.encodePacked(mr, ms, mv), abi.encodePacked(tr, ts, tv)
            );
            totalCalls++;
            return;
        }
    }

    function triggerTimeoutVoid(uint256 marketSeed) external {
        uint256 len = _markets.length;
        if (len == 0) return;
        uint256 start = marketSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            MarketRecord storage m = _markets[(start + i) % len];
            if (m.core != address(core) && m.core != address(pool)) continue;
            if (m.marketKind == 1) {
                BetTypes.Bet memory bet = core.getBet(m.marketId);
                if (bet.status != BetTypes.BetStatus.LOCKED) continue;
                if (block.timestamp <= uint256(bet.resolveDeadline)) continue;
                core.triggerTimeoutVoid(m.marketId);
            } else {
                BetTypes.Pool memory poolState = pool.getPool(m.marketId);
                if (poolState.status != BetTypes.PoolStatus.OPEN) continue;
                if (block.timestamp <= uint256(poolState.resolveDeadline)) continue;
                pool.triggerTimeoutVoid(m.marketId);
            }
            totalCalls++;
            return;
        }
    }

    function claimCore(uint256 betSeed, uint256 accountSeed, address recipientSeed) external {
        uint256 nextBet = core.nextBetId();
        if (nextBet <= 1) return;
        uint256 count = nextBet - 1;
        uint256 start = betSeed % count;
        address recipient = _sanitizeRecipient(recipientSeed);
        uint256 startAccount = accountSeed % 2;

        for (uint256 i = 0; i < count; ++i) {
            uint256 betId = 1 + ((start + i) % count);
            BetTypes.Bet memory bet = core.getBet(betId);
            if (bet.status != BetTypes.BetStatus.RESOLVED) continue;

            for (uint256 j = 0; j < 2; ++j) {
                address account = ((startAccount + j) % 2 == 0) ? bet.maker : bet.taker;
                if (account == address(0) || core.claimed(betId, account)) continue;
                uint256 payout = _corePayout(bet, account);
                if (payout == 0) continue;

                vm.prank(account);
                core.claim(betId, recipient);
                totalCalls++;
                return;
            }
        }
    }

    function claimPool(uint256 poolSeed, uint256 actorSeed, address recipientSeed) external {
        uint256 nextPool = pool.nextPoolId();
        if (nextPool <= 1) return;
        uint256 count = nextPool - 1;
        uint256 start = poolSeed % count;
        address recipient = _sanitizeRecipient(recipientSeed);
        uint256 startActor = actorSeed % ACTOR_COUNT;

        for (uint256 i = 0; i < count; ++i) {
            uint256 poolId = 1 + ((start + i) % count);
            BetTypes.Pool memory p = pool.getPool(poolId);
            if (p.status != BetTypes.PoolStatus.RESOLVED) continue;

            uint256 winPool = p.finalOutcome == BetTypes.OUTCOME_VOID ? 0 : pool.outcomePool(poolId, p.finalOutcome);
            for (uint256 j = 0; j < ACTOR_COUNT; ++j) {
                address actor = actors[(startActor + j) % ACTOR_COUNT];
                if (pool.claimed(poolId, actor)) continue;

                uint256 payout;
                if (p.finalOutcome == BetTypes.OUTCOME_VOID) {
                    payout = pool.userTotalStake(poolId, actor);
                } else {
                    uint256 winStake = pool.userOutcomeStake(poolId, p.finalOutcome, actor);
                    if (winStake != 0) payout = Math.mulDiv(winStake, p.totalPool, winPool);
                }
                if (payout == 0) continue;

                vm.prank(actor);
                pool.claim(poolId, recipient);
                totalCalls++;
                return;
            }
        }
    }

    function claimBond(uint256 marketSeed, uint256 actorSeed, address recipientSeed) external {
        uint256 len = _markets.length;
        if (len == 0) return;
        uint256 start = marketSeed % len;
        uint256 startActor = actorSeed % ACTOR_COUNT;
        address recipient = _sanitizeRecipient(recipientSeed);

        for (uint256 i = 0; i < len; ++i) {
            MarketRecord storage m = _markets[(start + i) % len];
            bytes32 key = keccak256(abi.encode(m.core, m.marketId));

            for (uint256 j = 0; j < ACTOR_COUNT; ++j) {
                address actor = actors[(startActor + j) % ACTOR_COUNT];
                uint256 claimable = resolver.previewClaimableBond(m.core, m.marketId, actor);
                if (claimable == 0) continue;

                uint256 balanceBefore = token.balanceOf(recipient);
                vm.prank(actor);
                uint256 payout = resolver.claimBond(m.core, m.marketId, recipient);
                uint256 delta = token.balanceOf(recipient) - balanceBefore;
                assertEq(delta, payout, "claimBond balance delta mismatch");
                assertEq(delta, claimable, "claimBond preview mismatch");
                bondClaimed[key] += delta;
                totalCalls++;
                return;
            }
        }
    }

    function createAdversarialFakeCoreMarket(uint256 paramSeed, bool allowEarly, bool forbidStaked) external {
        uint256 h = uint256(keccak256(abi.encode(paramSeed)));
        uint64 nowTs = uint64(block.timestamp);
        uint64 localAcceptDeadline = nowTs + uint64(bound(h >> 64, 1, 6 hours));
        uint64 localExpiry = localAcceptDeadline + uint64(bound(h >> 128, 1, 12 hours));
        uint64 localResolveDeadline =
            localExpiry + CHALLENGE_WINDOW + SETTLEMENT_BUFFER + uint64(bound(h >> 192, 1, 12 hours));

        uint256 fakeBetId = fakeCore.createFakeBet(
            BetTypes.Bet({
                maker: actors[h % ACTOR_COUNT],
                taker: actors[(h + 1) % ACTOR_COUNT],
                token: address(token),
                resolver: address(resolver),
                makerStake: 1 ether,
                takerStake: 1 ether,
                acceptDeadline: localAcceptDeadline,
                lockedAt: nowTs,
                expiry: localExpiry,
                resolveDeadline: localResolveDeadline,
                status: BetTypes.BetStatus.LOCKED,
                finalOutcome: 0,
                termsHash: bytes32(0),
                resolverData: abi.encode(_configFor(allowEarly, forbidStaked))
            })
        );

        _markets.push(
            MarketRecord({
                marketKind: 1,
                core: address(fakeCore),
                marketId: fakeBetId,
                numOutcomes: 2,
                observationStart: nowTs,
                expiry: localExpiry,
                resolveDeadline: localResolveDeadline,
                bondAmount: BOND_AMOUNT,
                allowEarlyPropose: allowEarly,
                forbidStakedArbiter: forbidStaked
            })
        );
        totalCalls++;
    }

    function flipAdversarialFakeCoreStatus(uint256 marketSeed, uint8 statusSeed) external {
        uint256 len = _markets.length;
        if (len == 0) return;
        uint256 start = marketSeed % len;
        for (uint256 i = 0; i < len; ++i) {
            MarketRecord storage m = _markets[(start + i) % len];
            if (m.core != address(fakeCore)) continue;
            BetTypes.BetStatus nextStatus =
                (statusSeed % 2 == 0) ? BetTypes.BetStatus.LOCKED : BetTypes.BetStatus.RESOLVED;
            fakeCore.setStatus(m.marketId, nextStatus);
            totalCalls++;
            return;
        }
    }

    function warpTime(uint256 deltaSeed) external {
        vm.warp(block.timestamp + bound(uint256(deltaSeed), 1, 12 hours));
        totalCalls++;
    }

    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------

    function _configFor(bool allowEarly, bool forbidStaked)
        internal
        view
        returns (IOptimisticBondResolver.OptimisticConfig memory cfg)
    {
        address[] memory arbiterList = new address[](ARBITER_COUNT);
        for (uint256 i = 0; i < ARBITER_COUNT; ++i) {
            arbiterList[i] = arbiters[i];
        }
        cfg = IOptimisticBondResolver.OptimisticConfig({
            bondAmount: BOND_AMOUNT,
            challengeWindow: CHALLENGE_WINDOW,
            settlementBuffer: SETTLEMENT_BUFFER,
            arbiters: arbiterList,
            arbiterThreshold: ARBITER_THRESHOLD,
            allowEarlyPropose: allowEarly,
            forbidStakedArbiter: forbidStaked
        });
    }

    function _buildArbitrationProof(
        address coreAddr,
        uint256 marketId,
        uint8 ruling,
        bool refundBothBonds,
        uint256 signerSeed
    ) internal view returns (address[] memory signers, bytes[] memory signatures) {
        uint256 count = uint256(ARBITER_THRESHOLD)
            + (uint256(signerSeed) % (ARBITER_COUNT - uint256(ARBITER_THRESHOLD) + 1));
        signers = new address[](count);
        signatures = new bytes[](count);
        bytes32 digest = resolver.hashArbitrateDispute(coreAddr, marketId, ruling, refundBothBonds);
        uint256 startArbiter = uint256(signerSeed) % ARBITER_COUNT;
        for (uint256 j = 0; j < count; ++j) {
            uint256 arbiterIndex = (startArbiter + j) % ARBITER_COUNT;
            signers[j] = arbiters[arbiterIndex];
            signatures[j] = _sign(_arbiterKeys[arbiterIndex], digest);
        }
    }

    function _marketProposable(MarketRecord storage m) internal view returns (bool) {
        if (block.timestamp < uint256(m.observationStart)) return false;
        if (!m.allowEarlyPropose && block.timestamp < uint256(m.expiry)) return false;
        if (block.timestamp + uint256(CHALLENGE_WINDOW) + uint256(SETTLEMENT_BUFFER) > uint256(m.resolveDeadline)) {
            return false;
        }

        if (m.marketKind == 1) {
            return IOpenBetCore(m.core).getBet(m.marketId).status == BetTypes.BetStatus.LOCKED;
        }
        BetTypes.Pool memory poolState = pool.getPool(m.marketId);
        return poolState.status == BetTypes.PoolStatus.OPEN && poolState.activeOutcomesCount >= 2;
    }

    function _marketUnresolved(MarketRecord storage m) internal view returns (bool) {
        if (m.marketKind == 1) return IOpenBetCore(m.core).getBet(m.marketId).status == BetTypes.BetStatus.LOCKED;
        return pool.getPool(m.marketId).status == BetTypes.PoolStatus.OPEN;
    }

    function _corePayout(BetTypes.Bet memory bet, address account) internal pure returns (uint256) {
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

    function _sanitizeRecipient(address candidate) internal view returns (address) {
        return actors[uint256(uint160(candidate)) % ACTOR_COUNT];
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }
}

contract OptimisticBondInvariantTest is StdInvariant, Test {
    uint256 internal constant ACTOR_COUNT = 6;

    OptimisticBondResolver internal resolver;
    OpenBetCore internal core;
    OpenBetPool internal pool;
    MockERC20 internal token;
    OptimisticBondHandler internal handler;

    function setUp() public {
        vm.warp(1_700_000_000);
        resolver = new OptimisticBondResolver(address(0));
        token = new MockERC20("Mock", "MOCK");
        core = new OpenBetCore(address(0), address(token), address(0), address(0));
        pool = new OpenBetPool(address(0), address(token), address(0), address(0));
        handler = new OptimisticBondHandler(core, pool, resolver, token);
        targetContract(address(handler));
    }

    /// @notice The resolver's ERC-20 balance covers every unclaimed bond liability across all markets.
    function invariant_optimisticBondSolvency() public view {
        uint256 len = handler.marketCount();
        uint256 totalOutstanding;

        for (uint256 i = 0; i < len; ++i) {
            OptimisticBondHandler.MarketRecord memory m = handler.getMarket(i);
            bytes32 key = keccak256(abi.encode(m.core, m.marketId));
            uint256 deposited = handler.bondDeposited(key);
            uint256 claimed = handler.bondClaimed(key);
            assertGe(deposited, claimed, "market claimed exceeds deposited");
            totalOutstanding += deposited - claimed;
        }

        uint256 resolverBalance = token.balanceOf(address(resolver));
        assertGe(resolverBalance, totalOutstanding, "resolver balance below outstanding bond liabilities");
        assertEq(resolverBalance, totalOutstanding, "resolver balance != outstanding bond liabilities");
    }

    /// @notice Per-market bonds are conserved: never over-claimed, and fully claimable once terminal.
    function invariant_perMarketBondConservation() public view {
        uint256 len = handler.marketCount();

        for (uint256 i = 0; i < len; ++i) {
            OptimisticBondHandler.MarketRecord memory m = handler.getMarket(i);
            bytes32 key = keccak256(abi.encode(m.core, m.marketId));
            uint256 deposited = handler.bondDeposited(key);
            uint256 claimed = handler.bondClaimed(key);
            assertLe(claimed, deposited, "claimed > deposited");

            IOptimisticBondResolver.Proposal memory p = resolver.getProposal(m.core, m.marketId);
            if (p.status == IOptimisticBondResolver.ProposalStatus.NONE) {
                assertEq(deposited, 0, "deposited without proposal");
                continue;
            }

            uint256 expectedDeposited = p.bondAmount * (p.challenger == address(0) ? 1 : 2);
            assertEq(deposited, expectedDeposited, "deposited != bond liabilities");

            uint256 previewProposer = resolver.previewClaimableBond(m.core, m.marketId, p.proposer);
            uint256 previewChallenger =
                p.challenger == address(0) ? 0 : resolver.previewClaimableBond(m.core, m.marketId, p.challenger);

            bool terminal;
            if (p.status == IOptimisticBondResolver.ProposalStatus.ARBITRATED) {
                terminal = true;
            } else if (p.status == IOptimisticBondResolver.ProposalStatus.PROPOSED) {
                terminal =
                    p.proposerClaimed || block.timestamp > uint256(p.challengeDeadline) || !_isMarketStillUnresolved(m);
            } else {
                terminal = p.refundBothBonds || p.proposerClaimed || p.challengerClaimed
                    || block.timestamp > uint256(p.resolveDeadline) || !_isMarketStillUnresolved(m);
            }

            if (terminal) {
                assertEq(
                    claimed + previewProposer + previewChallenger,
                    deposited,
                    "terminal market bonds not fully claimable"
                );
                if (previewProposer == 0 && previewChallenger == 0) {
                    assertEq(claimed, deposited, "claimed != deposited after all claims");
                }
            } else {
                assertEq(claimed, 0, "claimed before terminal");
                assertEq(previewProposer, 0, "proposer claimable before terminal");
                assertEq(previewChallenger, 0, "challenger claimable before terminal");
            }
        }
    }

    /// @notice Coupled Core/Pool solvency holds and proposals always respect observationStart ordering.
    function invariant_coreAndPoolSolvencyWithOptimistic() public view {
        uint256 coreObligations;
        uint256 nextBet = core.nextBetId();
        for (uint256 betId = 1; betId < nextBet; ++betId) {
            BetTypes.Bet memory bet = core.getBet(betId);
            if (bet.status == BetTypes.BetStatus.OPEN) {
                coreObligations += bet.makerStake;
            } else if (bet.status == BetTypes.BetStatus.LOCKED) {
                coreObligations += bet.makerStake + bet.takerStake;
            } else if (bet.status == BetTypes.BetStatus.RESOLVED) {
                if (bet.finalOutcome == BetTypes.OUTCOME_VOID) {
                    if (!core.claimed(betId, bet.maker)) coreObligations += bet.makerStake;
                    if (bet.taker != address(0) && !core.claimed(betId, bet.taker)) {
                        coreObligations += bet.takerStake;
                    }
                } else if (bet.finalOutcome == BetTypes.OUTCOME_MAKER_WINS) {
                    if (!core.claimed(betId, bet.maker)) coreObligations += bet.makerStake + bet.takerStake;
                } else if (bet.finalOutcome == BetTypes.OUTCOME_TAKER_WINS) {
                    if (bet.taker != address(0) && !core.claimed(betId, bet.taker)) {
                        coreObligations += bet.makerStake + bet.takerStake;
                    }
                }
            }
        }
        assertEq(token.balanceOf(address(core)), coreObligations, "core balance != outstanding obligations");

        uint256 poolObligations;
        uint256 nextPool = pool.nextPoolId();
        for (uint256 poolId = 1; poolId < nextPool; ++poolId) {
            BetTypes.Pool memory p = pool.getPool(poolId);
            if (p.status == BetTypes.PoolStatus.OPEN) {
                poolObligations += p.totalPool;
            } else if (p.status == BetTypes.PoolStatus.RESOLVED) {
                uint8 finalOutcome = p.finalOutcome;
                uint256 winPool = finalOutcome == BetTypes.OUTCOME_VOID ? 0 : pool.outcomePool(poolId, finalOutcome);
                for (uint256 a = 0; a < ACTOR_COUNT; ++a) {
                    address actor = handler.actors(a);
                    if (pool.claimed(poolId, actor)) continue;
                    if (finalOutcome == BetTypes.OUTCOME_VOID) {
                        poolObligations += pool.userTotalStake(poolId, actor);
                    } else {
                        uint256 winStake = pool.userOutcomeStake(poolId, finalOutcome, actor);
                        if (winStake != 0) {
                            poolObligations += Math.mulDiv(winStake, p.totalPool, winPool);
                        }
                    }
                }
            }
        }
        assertGe(token.balanceOf(address(pool)), poolObligations, "pool balance below outstanding obligations");

        uint256 len = handler.marketCount();
        for (uint256 i = 0; i < len; ++i) {
            OptimisticBondHandler.MarketRecord memory m = handler.getMarket(i);
            IOptimisticBondResolver.Proposal memory p = resolver.getProposal(m.core, m.marketId);
            if (p.status == IOptimisticBondResolver.ProposalStatus.NONE) continue;

            assertGe(uint256(p.proposedAt), uint256(p.observationStart), "proposedAt < observationStart");
            assertEq(uint256(p.observationStart), uint256(m.observationStart), "observationStart mismatch");
            assertEq(uint256(p.resolveDeadline), uint256(m.resolveDeadline), "resolveDeadline mismatch");
            assertEq(p.token, address(token), "bond token mismatch");
            assertEq(p.bondAmount, m.bondAmount, "bondAmount mismatch");
            if (m.marketKind == 1) {
                assertEq(
                    uint256(p.observationStart),
                    uint256(IOpenBetCore(m.core).getBet(m.marketId).lockedAt),
                    "core observationStart mismatch"
                );
            } else {
                assertEq(
                    uint256(p.observationStart),
                    uint256(pool.getPool(m.marketId).bettingCloseTime),
                    "pool observationStart mismatch"
                );
            }
        }
    }

    function _isMarketStillUnresolved(OptimisticBondHandler.MarketRecord memory m) internal view returns (bool) {
        if (m.marketKind == 1) return IOpenBetCore(m.core).getBet(m.marketId).status == BetTypes.BetStatus.LOCKED;
        return pool.getPool(m.marketId).status == BetTypes.PoolStatus.OPEN;
    }
}
