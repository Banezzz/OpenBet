// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";

import {OpenBetOrder} from "../../src/OpenBetOrder.sol";
import {IOpenBetOrder} from "../../src/interfaces/IOpenBetOrder.sol";
import {BetTypes} from "../../src/libraries/BetTypes.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockResolver} from "../mocks/MockResolver.sol";

/// @notice Stateful handler driving every OpenBetOrder transition without reverting on fuzzed input.
contract OpenBetOrderHandler is Test {
    uint256 public constant ACTOR_COUNT = 5;

    OpenBetOrder public immutable orderContract;
    MockResolver public immutable resolver;
    MockERC20 public immutable token;

    address[] public actors;

    uint256[] public orderIds;
    mapping(uint256 => uint256) public orderDeposited;
    mapping(uint256 => uint256) public orderPaidOut;
    uint256 public totalCalls;

    constructor(OpenBetOrder orderContract_, MockResolver resolver_, MockERC20 token_) {
        orderContract = orderContract_;
        resolver = resolver_;
        token = token_;

        for (uint256 i = 0; i < ACTOR_COUNT; ++i) {
            address actor = vm.addr(0x500000 + i);
            actors.push(actor);
            vm.prank(actor);
            token.approve(address(orderContract), type(uint256).max);
        }
    }

    function createOrder(
        uint256 makerSeed,
        uint256 totalMakerSeed,
        uint256 totalTakerSeed,
        uint256 minFillSeed,
        uint256 maxFillSeed,
        uint64 d1,
        uint64 d2,
        uint64 d3
    ) external {
        address maker = actors[makerSeed % ACTOR_COUNT];
        uint256 totalMaker = bound(totalMakerSeed, 1, 1e22);
        uint256 totalTaker = bound(totalTakerSeed, 1, 1e22);
        uint256 minFill = (minFillSeed % 3 == 0) ? 0 : bound(minFillSeed, 0, totalTaker);
        uint256 maxPerUser;
        if (maxFillSeed % 2 != 0) {
            maxPerUser = bound(maxFillSeed, minFill == 0 ? 1 : minFill, totalTaker);
        }

        uint64 nowTs = uint64(block.timestamp);
        uint64 fillCloseTime = nowTs + uint64(bound(uint256(d1), 1, 2 days));
        uint64 expiry = fillCloseTime + uint64(bound(uint256(d2), 1, 2 days));
        uint64 resolveDeadline = expiry + uint64(bound(uint256(d3), 1, 2 days));

        IOpenBetOrder.CreateOrderParams memory params = IOpenBetOrder.CreateOrderParams({
            token: address(token),
            resolver: address(resolver),
            gateSigner: address(0),
            totalMakerStake: totalMaker,
            totalTakerStake: totalTaker,
            minFillAmount: minFill,
            maxFillPerUser: maxPerUser,
            fillCloseTime: fillCloseTime,
            expiry: expiry,
            resolveDeadline: resolveDeadline,
            termsHash: bytes32(0),
            resolverData: ""
        });

        token.mint(maker, totalMaker);
        vm.prank(maker);
        uint256 orderId = orderContract.createOrder(params);
        orderIds.push(orderId);
        orderDeposited[orderId] += totalMaker;
        totalCalls++;
    }

    function fillOrder(uint256 orderSeed, uint256 actorSeed, uint256 amountSeed) external {
        uint256 len = orderIds.length;
        if (len == 0) return;
        uint256 start = orderSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 orderId = orderIds[(start + i) % len];
            BetTypes.Order memory order = orderContract.getOrder(orderId);
            if (order.status != BetTypes.OrderStatus.OPEN) continue;
            if (block.timestamp >= uint256(order.fillCloseTime)) continue;

            uint256 remaining = order.totalTakerStake - order.filledTakerStake;
            if (remaining == 0) continue;

            uint256 actorIdx = actorSeed % ACTOR_COUNT;
            address filler = actors[actorIdx];
            if (filler == order.maker) {
                filler = actors[(actorIdx + 1) % ACTOR_COUNT];
            }

            uint256 lower =
                order.minFillAmount == 0 ? 1 : (order.minFillAmount < remaining ? order.minFillAmount : remaining);
            uint256 minForSlice = (order.totalTakerStake + order.totalMakerStake - 1) / order.totalMakerStake;
            if (minForSlice > lower) lower = minForSlice;

            uint256 upper = remaining;
            if (order.maxFillPerUser != 0) {
                uint256 used = orderContract.userFill(orderId, filler);
                if (used >= order.maxFillPerUser) continue;
                uint256 quota = order.maxFillPerUser - used;
                if (quota < upper) upper = quota;
            }
            if (lower > upper) continue;

            uint256 fillAmount = bound(amountSeed, lower, upper);
            token.mint(filler, fillAmount);
            vm.prank(filler);
            orderContract.fillOrder(orderId, fillAmount, 0, "");
            orderDeposited[orderId] += fillAmount;
            totalCalls++;
            return;
        }
    }

    function cancelOrder(uint256 orderSeed, address recipientSeed) external {
        uint256 len = orderIds.length;
        if (len == 0) return;
        address recipient = _sanitizeRecipient(recipientSeed);
        uint256 start = orderSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 orderId = orderIds[(start + i) % len];
            BetTypes.Order memory order = orderContract.getOrder(orderId);
            if (order.status != BetTypes.OrderStatus.OPEN) continue;
            if (order.filledTakerStake != 0) continue;

            vm.prank(order.maker);
            orderContract.cancelOrder(orderId, recipient);
            orderPaidOut[orderId] += order.totalMakerStake;
            totalCalls++;
            return;
        }
    }

    function voidUnmatchedOrder(uint256 orderSeed) external {
        uint256 len = orderIds.length;
        if (len == 0) return;
        uint256 start = orderSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 orderId = orderIds[(start + i) % len];
            BetTypes.Order memory order = orderContract.getOrder(orderId);
            if (order.status != BetTypes.OrderStatus.OPEN) continue;
            if (order.filledTakerStake != 0) continue;
            if (block.timestamp < uint256(order.fillCloseTime)) continue;

            orderContract.voidUnmatchedOrder(orderId);
            totalCalls++;
            return;
        }
    }

    function withdrawUnmatched(uint256 orderSeed, address recipientSeed) external {
        uint256 len = orderIds.length;
        if (len == 0) return;
        address recipient = _sanitizeRecipient(recipientSeed);
        uint256 start = orderSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 orderId = orderIds[(start + i) % len];
            BetTypes.Order memory order = orderContract.getOrder(orderId);
            if (order.status != BetTypes.OrderStatus.OPEN && order.status != BetTypes.OrderStatus.RESOLVED) continue;
            if (order.unmatchedWithdrawn) continue;
            if (order.filledTakerStake == 0) continue;
            if (block.timestamp < uint256(order.fillCloseTime) && order.filledTakerStake != order.totalTakerStake) {
                continue;
            }

            uint256 unmatched = order.totalMakerStake - order.matchedMakerStake;
            if (unmatched == 0) continue;

            vm.prank(order.maker);
            orderContract.withdrawUnmatched(orderId, recipient);
            orderPaidOut[orderId] += unmatched;
            totalCalls++;
            return;
        }
    }

    function resolveOrder(uint256 orderSeed, uint8 outcomeSeed) external {
        uint256 len = orderIds.length;
        if (len == 0) return;
        uint256 start = orderSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 orderId = orderIds[(start + i) % len];
            BetTypes.Order memory order = orderContract.getOrder(orderId);
            if (order.status != BetTypes.OrderStatus.OPEN) continue;
            if (block.timestamp < uint256(order.fillCloseTime)) continue;
            if (block.timestamp > uint256(order.resolveDeadline)) continue;
            if (order.filledTakerStake == 0) continue;

            resolver.setOutcome(uint8(uint256(outcomeSeed) % 3));
            orderContract.resolve(orderId, "");
            totalCalls++;
            return;
        }
    }

    function triggerTimeoutVoid(uint256 orderSeed) external {
        uint256 len = orderIds.length;
        if (len == 0) return;
        uint256 start = orderSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 orderId = orderIds[(start + i) % len];
            BetTypes.Order memory order = orderContract.getOrder(orderId);
            if (order.status != BetTypes.OrderStatus.OPEN) continue;

            if (block.timestamp <= uint256(order.resolveDeadline)) {
                vm.warp(uint256(order.resolveDeadline) + 1);
            }
            orderContract.triggerTimeoutVoid(orderId);
            totalCalls++;
            return;
        }
    }

    function claimOrder(uint256 orderSeed, uint256 actorSeed, address recipientSeed) external {
        uint256 len = orderIds.length;
        if (len == 0) return;
        address recipient = _sanitizeRecipient(recipientSeed);
        uint256 startOrder = orderSeed % len;
        uint256 startActor = actorSeed % ACTOR_COUNT;

        for (uint256 i = 0; i < len; ++i) {
            uint256 orderId = orderIds[(startOrder + i) % len];
            BetTypes.Order memory order = orderContract.getOrder(orderId);
            if (order.status != BetTypes.OrderStatus.RESOLVED) continue;

            for (uint256 j = 0; j < ACTOR_COUNT; ++j) {
                address actor = actors[(startActor + j) % ACTOR_COUNT];
                if (orderContract.claimed(orderId, actor)) continue;
                uint256 payout = _expectedPayout(orderId, order, actor);
                if (payout == 0) continue;

                uint256 balanceBefore = token.balanceOf(recipient);
                vm.prank(actor);
                orderContract.claim(orderId, recipient);
                uint256 delta = token.balanceOf(recipient) - balanceBefore;
                orderPaidOut[orderId] += delta;
                totalCalls++;
                return;
            }
        }
    }

    function warpTime(uint256 deltaSeed) external {
        vm.warp(block.timestamp + bound(deltaSeed, 1, 2 days));
        totalCalls++;
    }

    function _expectedPayout(uint256 orderId, BetTypes.Order memory order, address account)
        internal
        view
        returns (uint256)
    {
        if (account == order.maker) {
            uint256 unmatchedRem = order.unmatchedWithdrawn ? 0 : (order.totalMakerStake - order.matchedMakerStake);
            if (order.finalOutcome == BetTypes.OUTCOME_VOID) {
                return unmatchedRem + order.matchedMakerStake;
            }
            if (order.finalOutcome == BetTypes.OUTCOME_MAKER_WINS) {
                return unmatchedRem + order.matchedMakerStake + order.filledTakerStake;
            }
            return unmatchedRem;
        }
        uint256 u = orderContract.userFill(orderId, account);
        if (order.finalOutcome == BetTypes.OUTCOME_VOID) return u;
        if (order.finalOutcome == BetTypes.OUTCOME_TAKER_WINS) {
            return u + orderContract.userMatchedMaker(orderId, account);
        }
        return 0;
    }

    function _sanitizeRecipient(address candidate) internal view returns (address) {
        if (candidate == address(0) || candidate == address(orderContract)) return actors[0];
        return candidate;
    }
}

contract OpenBetOrderInvariantTest is StdInvariant, Test {
    OpenBetOrder internal orderContract;
    MockResolver internal resolver;
    MockERC20 internal token;
    OpenBetOrderHandler internal handler;

    function setUp() public {
        vm.warp(1_700_000_000);
        resolver = new MockResolver();
        token = new MockERC20("Mock", "MOCK");
        orderContract = new OpenBetOrder(address(0), address(token), address(0), address(0));
        handler = new OpenBetOrderHandler(orderContract, resolver, token);
        targetContract(address(handler));
    }

    /// @notice Order balance equals unpaid entitlements and every order conserves deposits exactly.
    function invariant_solvencyAndExactZeroDustConservation() public view {
        uint256 nextOrder = orderContract.nextOrderId();
        uint256 actorCount = handler.ACTOR_COUNT();
        uint256 expectedBalance;

        for (uint256 orderId = 1; orderId < nextOrder; ++orderId) {
            BetTypes.Order memory order = orderContract.getOrder(orderId);
            uint256 deposited = handler.orderDeposited(orderId);
            uint256 paidOut = handler.orderPaidOut(orderId);

            assertGe(deposited, paidOut, "paidOut exceeds deposited");
            assertLe(order.filledTakerStake, order.totalTakerStake, "filledTakerStake exceeds total");
            assertLe(order.matchedMakerStake, order.totalMakerStake, "matchedMakerStake exceeds total");

            uint256 sumFills;
            uint256 sumMatches;
            for (uint256 i = 0; i < actorCount; ++i) {
                address actor = handler.actors(i);
                sumFills += orderContract.userFill(orderId, actor);
                sumMatches += orderContract.userMatchedMaker(orderId, actor);
            }
            assertEq(sumFills, order.filledTakerStake, "userFill sum mismatch");
            assertEq(sumMatches, order.matchedMakerStake, "userMatchedMaker sum mismatch");

            uint256 entitlement = _entitlement(orderId, order, actorCount);
            assertEq(paidOut + entitlement, deposited, "per-order conservation mismatch");

            if (order.status == BetTypes.OrderStatus.CANCELLED) {
                assertEq(order.filledTakerStake, 0, "cancelled order has fills");
                assertEq(paidOut, order.totalMakerStake, "cancel refund mismatch");
            }
            if (order.status == BetTypes.OrderStatus.NONE) {
                assertEq(deposited, 0, "none order has deposits");
            }

            uint256 prevPaid = paidOut;
            uint256 outstanding = deposited - prevPaid;
            expectedBalance += outstanding;
        }

        assertEq(token.balanceOf(address(orderContract)), expectedBalance, "order solvency mismatch");
    }

    /// @notice No order can pay out more than deposited and open/cancelled states match ghost accounting.
    function invariant_perOrderPayoutsNeverExceedDeposited() public view {
        uint256 nextOrder = orderContract.nextOrderId();
        for (uint256 orderId = 1; orderId < nextOrder; ++orderId) {
            BetTypes.Order memory order = orderContract.getOrder(orderId);
            uint256 deposited = handler.orderDeposited(orderId);
            uint256 paidOut = handler.orderPaidOut(orderId);
            assertLe(paidOut, deposited, "payout > deposit");

            if (order.status == BetTypes.OrderStatus.OPEN) {
                uint256 expectedPaid = order.unmatchedWithdrawn ? order.totalMakerStake - order.matchedMakerStake : 0;
                assertEq(paidOut, expectedPaid, "open order paidOut mismatch");
            } else if (order.status == BetTypes.OrderStatus.CANCELLED) {
                assertEq(order.filledTakerStake, 0, "cancelled order has fills");
                assertEq(paidOut, order.totalMakerStake, "cancelled order refund mismatch");
            }
        }
    }

    function _entitlement(uint256 orderId, BetTypes.Order memory order, uint256 actorCount)
        internal
        view
        returns (uint256 entitlement)
    {
        if (order.status == BetTypes.OrderStatus.NONE || order.status == BetTypes.OrderStatus.CANCELLED) {
            return 0;
        }

        if (order.status == BetTypes.OrderStatus.OPEN) {
            uint256 openUnmatched = order.totalMakerStake - order.matchedMakerStake;
            uint256 withdrawn = order.unmatchedWithdrawn ? openUnmatched : 0;
            return order.totalMakerStake + order.filledTakerStake - withdrawn;
        }

        // RESOLVED
        uint256 unmatched = order.totalMakerStake - order.matchedMakerStake;
        if (!order.unmatchedWithdrawn) entitlement += unmatched;

        if (!orderContract.claimed(orderId, order.maker)) {
            if (order.finalOutcome == BetTypes.OUTCOME_VOID) {
                entitlement += order.matchedMakerStake;
            } else if (order.finalOutcome == BetTypes.OUTCOME_MAKER_WINS) {
                entitlement += order.matchedMakerStake + order.filledTakerStake;
            }
        }

        for (uint256 i = 0; i < actorCount; ++i) {
            address actor = handler.actors(i);
            if (actor == order.maker) continue;
            if (orderContract.claimed(orderId, actor)) continue;
            uint256 u = orderContract.userFill(orderId, actor);
            if (order.finalOutcome == BetTypes.OUTCOME_VOID) {
                entitlement += u;
            } else if (order.finalOutcome == BetTypes.OUTCOME_TAKER_WINS) {
                entitlement += u + orderContract.userMatchedMaker(orderId, actor);
            }
        }
    }
}
