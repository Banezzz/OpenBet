// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {OpenBetPool} from "../../src/OpenBetPool.sol";
import {IOpenBetPool} from "../../src/interfaces/IOpenBetPool.sol";
import {BetTypes} from "../../src/libraries/BetTypes.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockResolver} from "../mocks/MockResolver.sol";

/// @notice Stateful handler driving every OpenBetPool transition without ever reverting on fuzzed input.
contract OpenBetPoolHandler is Test {
    uint256 public constant ACTOR_COUNT = 15;

    OpenBetPool public immutable pool;
    MockResolver public immutable resolver;
    MockERC20 public immutable token;

    address[] public actors;
    mapping(address => uint256) internal actorKeys;
    address public gateSigner;
    uint256 internal gateSignerKey;

    uint256[] public poolIds;
    mapping(uint256 => uint256) public poolSumClaimed;
    uint256 public totalCalls;

    constructor(OpenBetPool pool_, MockResolver resolver_, MockERC20 token_) {
        pool = pool_;
        resolver = resolver_;
        token = token_;

        for (uint256 i = 0; i < ACTOR_COUNT; ++i) {
            uint256 pk = 0x200000 + i;
            address actor = vm.addr(pk);
            actors.push(actor);
            actorKeys[actor] = pk;
            vm.prank(actor);
            token.approve(address(pool), type(uint256).max);
        }

        gateSignerKey = 0x300000;
        gateSigner = vm.addr(gateSignerKey);
    }

    function poolCount() external view returns (uint256) {
        return poolIds.length;
    }

    function createPool(uint8 numOutcomesSeed, bool gated, uint256 maxStakeSeed, uint64 d1, uint64 d2, uint64 d3)
        external
    {
        _createPoolInternal(uint256(numOutcomesSeed), gated, maxStakeSeed, uint256(d1), uint256(d2), uint256(d3));
    }

    /// @notice Creates a pool and immediately seeds it with bets from 1..15 distinct users.
    function seedMultiUserPool(
        uint8 numOutcomesSeed,
        bool gated,
        uint256 maxStakeSeed,
        uint64 d1,
        uint64 d2,
        uint64 d3,
        uint256 userCountSeed,
        uint256 betSeed
    ) external {
        uint256 poolId = _createPoolInternal(
            uint256(numOutcomesSeed), gated, maxStakeSeed, uint256(d1), uint256(d2), uint256(d3)
        );
        BetTypes.Pool memory p = pool.getPool(poolId);
        uint256 userCount = bound(userCountSeed, 1, ACTOR_COUNT);
        uint256 startActor = betSeed % ACTOR_COUNT;

        for (uint256 i = 0; i < userCount; ++i) {
            address actor = actors[(startActor + i) % ACTOR_COUNT];
            uint256 h = uint256(keccak256(abi.encode(betSeed, i)));
            uint8 outcomeId = uint8(1 + (h % uint256(p.numOutcomes)));
            uint256 amount = (h % 4 == 0) ? bound(h, 1, 1000) : bound(h, 1, 1e22);
            amount = _capToRemaining(poolId, p.maxStakePerUser, actor, amount);
            if (amount == 0) continue;
            _placeBetInternal(poolId, actor, outcomeId, amount);
        }
    }

    function placeBet(uint256 poolSeed, uint256 actorSeed, uint8 outcomeSeed, uint256 amountSeed) external {
        uint256 len = poolIds.length;
        if (len == 0) return;
        uint256 start = poolSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 poolId = poolIds[(start + i) % len];
            BetTypes.Pool memory p = pool.getPool(poolId);
            if (p.status != BetTypes.PoolStatus.OPEN) continue;
            if (block.timestamp >= uint256(p.bettingCloseTime)) continue;

            address actor = actors[actorSeed % ACTOR_COUNT];
            uint8 outcomeId = uint8(bound(uint256(outcomeSeed), 1, uint256(p.numOutcomes)));
            uint256 amount = (amountSeed % 4 == 0) ? bound(amountSeed, 1, 1000) : bound(amountSeed, 1, 1e22);
            amount = _capToRemaining(poolId, p.maxStakePerUser, actor, amount);
            if (amount == 0) return;
            _placeBetInternal(poolId, actor, outcomeId, amount);
            return;
        }
    }

    function voidUnmatchedPool(uint256 poolSeed) external {
        uint256 len = poolIds.length;
        if (len == 0) return;
        uint256 start = poolSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 poolId = poolIds[(start + i) % len];
            BetTypes.Pool memory p = pool.getPool(poolId);
            if (p.status != BetTypes.PoolStatus.OPEN) continue;
            if (block.timestamp < uint256(p.bettingCloseTime)) continue;
            if (p.activeOutcomesCount >= 2) continue;

            pool.voidUnmatchedPool(poolId);
            totalCalls++;
            return;
        }
    }

    function resolvePool(uint256 poolSeed, uint8 rawOutcomeSeed) external {
        uint256 len = poolIds.length;
        if (len == 0) return;
        uint256 start = poolSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 poolId = poolIds[(start + i) % len];
            BetTypes.Pool memory p = pool.getPool(poolId);
            if (p.status != BetTypes.PoolStatus.OPEN) continue;
            if (block.timestamp < uint256(p.bettingCloseTime)) continue;
            if (block.timestamp > uint256(p.resolveDeadline)) continue;

            uint8 rawOutcome = uint8(uint256(rawOutcomeSeed) % (uint256(p.numOutcomes) + 1));
            resolver.setOutcome(rawOutcome);
            pool.resolve(poolId, "");
            totalCalls++;
            return;
        }
    }

    function triggerTimeoutVoid(uint256 poolSeed) external {
        uint256 len = poolIds.length;
        if (len == 0) return;
        uint256 start = poolSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 poolId = poolIds[(start + i) % len];
            BetTypes.Pool memory p = pool.getPool(poolId);
            if (p.status != BetTypes.PoolStatus.OPEN) continue;
            if (block.timestamp <= uint256(p.resolveDeadline)) continue;

            pool.triggerTimeoutVoid(poolId);
            totalCalls++;
            return;
        }
    }

    function claimPool(uint256 poolSeed, uint256 actorSeed, address recipientSeed) external {
        uint256 len = poolIds.length;
        if (len == 0) return;
        address recipient = _sanitizeRecipient(recipientSeed);
        uint256 startPool = poolSeed % len;
        uint256 startActor = actorSeed % ACTOR_COUNT;

        for (uint256 i = 0; i < len; ++i) {
            uint256 poolId = poolIds[(startPool + i) % len];
            BetTypes.Pool memory p = pool.getPool(poolId);
            if (p.status != BetTypes.PoolStatus.RESOLVED) continue;

            for (uint256 j = 0; j < ACTOR_COUNT; ++j) {
                address actor = actors[(startActor + j) % ACTOR_COUNT];
                if (pool.claimed(poolId, actor)) continue;
                bool eligible = p.finalOutcome == BetTypes.OUTCOME_VOID
                    ? pool.userTotalStake(poolId, actor) > 0
                    : pool.userOutcomeStake(poolId, p.finalOutcome, actor) > 0;
                if (!eligible) continue;

                uint256 balanceBefore = token.balanceOf(recipient);
                vm.prank(actor);
                pool.claim(poolId, recipient);
                uint256 delta = token.balanceOf(recipient) - balanceBefore;
                poolSumClaimed[poolId] += delta;
                totalCalls++;
                return;
            }
        }
    }

    function warpTime(uint256 deltaSeed) external {
        vm.warp(block.timestamp + bound(deltaSeed, 1, 2 days));
        totalCalls++;
    }

    function _createPoolInternal(
        uint256 numOutcomesSeed,
        bool gated,
        uint256 maxStakeSeed,
        uint256 d1,
        uint256 d2,
        uint256 d3
    ) internal returns (uint256 poolId) {
        uint8 numOutcomes = uint8(bound(numOutcomesSeed, 2, 8));
        uint256 maxStake = (maxStakeSeed % 2 == 0) ? 0 : bound(maxStakeSeed, 1e6, 1e24);

        uint64 nowTs = uint64(block.timestamp);
        uint64 bettingCloseTime = nowTs + uint64(bound(d1, 1, 2 days));
        uint64 expiry = bettingCloseTime + uint64(bound(d2, 1, 2 days));
        uint64 resolveDeadline = expiry + uint64(bound(d3, 1, 2 days));

        IOpenBetPool.CreatePoolParams memory params = IOpenBetPool.CreatePoolParams({
            token: address(token),
            resolver: address(resolver),
            gateSigner: gated ? gateSigner : address(0),
            bettingCloseTime: bettingCloseTime,
            expiry: expiry,
            resolveDeadline: resolveDeadline,
            numOutcomes: numOutcomes,
            maxStakePerUser: maxStake,
            termsHash: bytes32(0),
            resolverData: ""
        });
        poolId = pool.createPool(params);
        poolIds.push(poolId);
        totalCalls++;
    }

    function _capToRemaining(uint256 poolId, uint256 maxStake, address actor, uint256 amount)
        internal
        view
        returns (uint256)
    {
        if (maxStake == 0) return amount;
        uint256 already = pool.userTotalStake(poolId, actor);
        if (already >= maxStake) return 0;
        uint256 remaining = maxStake - already;
        return amount > remaining ? remaining : amount;
    }

    function _placeBetInternal(uint256 poolId, address actor, uint8 outcomeId, uint256 amount) internal {
        if (amount == 0) return;
        BetTypes.Pool memory p = pool.getPool(poolId);
        if (p.status != BetTypes.PoolStatus.OPEN || block.timestamp >= uint256(p.bettingCloseTime)) return;
        if (outcomeId == 0 || outcomeId > p.numOutcomes) return;

        if (p.maxStakePerUser != 0) {
            uint256 already = pool.userTotalStake(poolId, actor);
            if (already >= p.maxStakePerUser) return;
            uint256 remaining = p.maxStakePerUser - already;
            if (amount > remaining) amount = remaining;
        }
        if (amount == 0) return;

        uint256 gateDeadline = 0;
        bytes memory gateSig = "";
        if (p.gateSigner != address(0)) {
            gateDeadline = block.timestamp + 1 days;
            bytes32 digest = pool.hashPoolInvite(poolId, actor, gateDeadline);
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(gateSignerKey, digest);
            gateSig = abi.encodePacked(r, s, v);
        }

        token.mint(actor, amount);
        vm.prank(actor);
        pool.placeBet(poolId, outcomeId, amount, gateDeadline, gateSig);
        totalCalls++;
    }

    function _sanitizeRecipient(address candidate) internal view returns (address) {
        if (candidate == address(0) || candidate == address(pool)) return actors[0];
        return candidate;
    }
}

contract OpenBetPoolInvariantTest is StdInvariant, Test {
    OpenBetPool internal pool;
    MockResolver internal resolver;
    MockERC20 internal token;
    OpenBetPoolHandler internal handler;

    function setUp() public {
        vm.warp(1_700_000_000);
        resolver = new MockResolver();
        token = new MockERC20("Mock", "MOCK");
        pool = new OpenBetPool(address(0), address(token), address(0), address(0));
        handler = new OpenBetPoolHandler(pool, resolver, token);
        targetContract(address(handler));
    }

    /// @notice Pool stake accounting is consistent across outcomes, users, and token balance.
    function invariant_poolAccountingIdentity() public view {
        uint256 nextPool = pool.nextPoolId();
        uint256 actorCount = handler.ACTOR_COUNT();
        uint256 expectedPoolBalance;

        for (uint256 poolId = 1; poolId < nextPool; ++poolId) {
            BetTypes.Pool memory p = pool.getPool(poolId);
            uint256 outcomeSum;
            uint256 activeCount;

            for (uint256 o = 1; o <= p.numOutcomes; ++o) {
                uint256 outcomeStake = pool.outcomePool(poolId, uint8(o));
                outcomeSum += outcomeStake;
                if (outcomeStake > 0) activeCount++;
            }
            assertEq(p.totalPool, outcomeSum, "totalPool != sum outcomePool");
            assertEq(uint256(p.activeOutcomesCount), activeCount, "activeOutcomesCount mismatch");

            uint256 userTotalSum;
            for (uint256 i = 0; i < actorCount; ++i) {
                address actor = handler.actors(i);
                uint256 userTotal = pool.userTotalStake(poolId, actor);
                userTotalSum += userTotal;

                uint256 userOutcomeSum;
                for (uint256 o = 1; o <= p.numOutcomes; ++o) {
                    userOutcomeSum += pool.userOutcomeStake(poolId, uint8(o), actor);
                }
                assertEq(userTotal, userOutcomeSum, "userTotalStake != sum userOutcomeStake");
            }
            assertEq(p.totalPool, userTotalSum, "totalPool != sum userTotalStake");

            uint256 claimedSum = handler.poolSumClaimed(poolId);
            assertLe(claimedSum, p.totalPool, "claimed exceeds totalPool");
            expectedPoolBalance += p.totalPool - claimedSum;
        }

        assertEq(token.balanceOf(address(pool)), expectedPoolBalance, "pool balance accounting mismatch");
    }

    /// @notice Every eligible claim succeeds and residual dust respects the exact bound.
    function invariant_allEligibleClaimsSucceedAndDustBounded() public {
        uint256 nextPool = pool.nextPoolId();
        uint256 actorCount = handler.ACTOR_COUNT();

        for (uint256 poolId = 1; poolId < nextPool; ++poolId) {
            BetTypes.Pool memory livePool = pool.getPool(poolId);
            assertLe(handler.poolSumClaimed(poolId), livePool.totalPool, "live claimed exceeds totalPool");
        }

        uint256 snap = vm.snapshotState();

        for (uint256 poolId = 1; poolId < nextPool; ++poolId) {
            BetTypes.Pool memory p = pool.getPool(poolId);
            if (p.status == BetTypes.PoolStatus.OPEN) {
                if (vm.getBlockTimestamp() < uint256(p.bettingCloseTime)) {
                    vm.warp(uint256(p.bettingCloseTime));
                }
                if (vm.getBlockTimestamp() <= uint256(p.resolveDeadline)) {
                    uint8 rawOutcome = uint8(poolId % (uint256(p.numOutcomes) + 1));
                    resolver.setOutcome(rawOutcome);
                    pool.resolve(poolId, "");
                } else {
                    pool.triggerTimeoutVoid(poolId);
                }
                p = pool.getPool(poolId);
            }

            assertEq(uint256(p.status), uint256(BetTypes.PoolStatus.RESOLVED), "pool not resolved");
            uint8 finalOutcome = p.finalOutcome;
            uint256 totalClaimedAfterSweep = handler.poolSumClaimed(poolId);
            uint256 winnerCount;

            if (finalOutcome == BetTypes.OUTCOME_VOID) {
                for (uint256 i = 0; i < actorCount; ++i) {
                    address actor = handler.actors(i);
                    uint256 userTotal = pool.userTotalStake(poolId, actor);
                    if (userTotal == 0) continue;
                    if (pool.claimed(poolId, actor)) continue;

                    uint256 balanceBefore = token.balanceOf(actor);
                    vm.prank(actor);
                    pool.claim(poolId, actor);
                    uint256 delta = token.balanceOf(actor) - balanceBefore;
                    assertEq(delta, userTotal, "VOID refund mismatch");
                    totalClaimedAfterSweep += delta;
                    assertTrue(pool.claimed(poolId, actor), "claim not marked");
                }
            } else {
                uint256 winPool = pool.outcomePool(poolId, finalOutcome);
                for (uint256 i = 0; i < actorCount; ++i) {
                    address actor = handler.actors(i);
                    uint256 winStake = pool.userOutcomeStake(poolId, finalOutcome, actor);
                    if (winStake == 0) continue;
                    winnerCount++;
                    if (pool.claimed(poolId, actor)) continue;

                    uint256 balanceBefore = token.balanceOf(actor);
                    vm.prank(actor);
                    pool.claim(poolId, actor);
                    uint256 delta = token.balanceOf(actor) - balanceBefore;
                    assertEq(delta, Math.mulDiv(winStake, p.totalPool, winPool), "win payout mismatch");
                    totalClaimedAfterSweep += delta;
                    assertTrue(pool.claimed(poolId, actor), "claim not marked");
                }
            }

            assertLe(totalClaimedAfterSweep, p.totalPool, "claimed exceeds totalPool after sweep");
            if (finalOutcome == BetTypes.OUTCOME_VOID) {
                assertEq(p.totalPool - totalClaimedAfterSweep, 0, "VOID residual dust != 0");
            } else {
                assertGt(winnerCount, 0, "non-void outcome without winners");
                assertLt(p.totalPool - totalClaimedAfterSweep, winnerCount, "residual dust >= winnerCount");
            }
        }

        vm.revertToState(snap);
    }
}
