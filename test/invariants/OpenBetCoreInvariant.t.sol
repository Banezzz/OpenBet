// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";

import {OpenBetCore} from "../../src/OpenBetCore.sol";
import {IOpenBetCore} from "../../src/interfaces/IOpenBetCore.sol";
import {BetTypes} from "../../src/libraries/BetTypes.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockResolver} from "../mocks/MockResolver.sol";

/// @notice Stateful handler driving every OpenBetCore transition without ever reverting on fuzzed input.
contract OpenBetCoreHandler is Test {
    uint256 public constant ACTOR_COUNT = 5;

    OpenBetCore public immutable core;
    MockResolver public immutable resolver;
    MockERC20 public immutable token;

    address[] public actors;
    mapping(address => uint256) internal privateKeys;

    uint256[] public betIds;
    mapping(uint256 => uint256) public betDeposited;
    mapping(uint256 => uint256) public betPaidOut;
    uint256 public totalCalls;

    constructor(OpenBetCore core_, MockResolver resolver_, MockERC20 token_) {
        core = core_;
        resolver = resolver_;
        token = token_;

        for (uint256 i = 0; i < ACTOR_COUNT; ++i) {
            uint256 pk = 0x100000 + i;
            address actor = vm.addr(pk);
            actors.push(actor);
            privateKeys[actor] = pk;
            vm.prank(actor);
            token.approve(address(core), type(uint256).max);
        }
    }

    function betCount() external view returns (uint256) {
        return betIds.length;
    }

    function createBet(
        uint256 makerIdx,
        uint256 takerIdx,
        bool openLink,
        uint256 makerStakeSeed,
        uint256 takerStakeSeed,
        uint64 d1,
        uint64 d2,
        uint64 d3
    ) external {
        uint256 makerI = bound(makerIdx, 0, ACTOR_COUNT - 1);
        address maker = actors[makerI];

        address designatedTaker = address(0);
        if (!openLink) {
            uint256 takerI = bound(uint256(takerIdx), 0, ACTOR_COUNT - 1);
            if (takerI == makerI) takerI = (takerI + 1) % ACTOR_COUNT;
            designatedTaker = actors[takerI];
        }

        uint256 makerStake = bound(makerStakeSeed, 1, 1e24);
        uint256 takerStake = bound(takerStakeSeed, 1, 1e24);

        uint64 nowTs = uint64(block.timestamp);
        uint64 acceptDeadline = nowTs + uint64(bound(uint256(d1), 1, 2 days));
        uint64 expiry = acceptDeadline + uint64(bound(uint256(d2), 1, 2 days));
        uint64 resolveDeadline = expiry + uint64(bound(uint256(d3), 1, 2 days));

        IOpenBetCore.CreateBetParams memory params = IOpenBetCore.CreateBetParams({
            taker: designatedTaker,
            token: address(token),
            resolver: address(resolver),
            makerStake: makerStake,
            takerStake: takerStake,
            acceptDeadline: acceptDeadline,
            expiry: expiry,
            resolveDeadline: resolveDeadline,
            termsHash: bytes32(0),
            resolverData: ""
        });

        token.mint(maker, makerStake);
        vm.prank(maker);
        uint256 betId = core.createBet(params);
        betIds.push(betId);
        betDeposited[betId] += makerStake;
        totalCalls++;
    }

    function acceptBet(uint256 betSeed, uint256 takerIdx) external {
        uint256 len = betIds.length;
        if (len == 0) return;
        uint256 start = betSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 betId = betIds[(start + i) % len];
            BetTypes.Bet memory bet = core.getBet(betId);
            if (bet.status != BetTypes.BetStatus.OPEN) continue;
            if (block.timestamp > uint256(bet.acceptDeadline)) continue;

            address taker;
            if (bet.taker != address(0) && bet.taker != bet.maker) {
                taker = bet.taker;
            } else {
                uint256 tIndex = takerIdx % ACTOR_COUNT;
                taker = actors[tIndex];
                if (taker == bet.maker) {
                    taker = actors[(tIndex + 1) % ACTOR_COUNT];
                }
            }

            token.mint(taker, bet.takerStake);
            vm.prank(taker);
            core.acceptBet(betId);
            betDeposited[betId] += bet.takerStake;
            totalCalls++;
            return;
        }
    }

    function cancelBet(uint256 betSeed, address recipientSeed) external {
        uint256 len = betIds.length;
        if (len == 0) return;
        address recipient = _sanitizeRecipient(recipientSeed);
        uint256 start = betSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 betId = betIds[(start + i) % len];
            BetTypes.Bet memory bet = core.getBet(betId);
            if (bet.status != BetTypes.BetStatus.OPEN) continue;

            vm.prank(bet.maker);
            core.cancelBet(betId, recipient);
            betPaidOut[betId] += bet.makerStake;
            totalCalls++;
            return;
        }
    }

    function resolveBet(uint256 betSeed, uint8 outcomeSeed) external {
        uint256 len = betIds.length;
        if (len == 0) return;
        uint256 start = betSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 betId = betIds[(start + i) % len];
            BetTypes.Bet memory bet = core.getBet(betId);
            if (bet.status != BetTypes.BetStatus.LOCKED) continue;
            if (block.timestamp > uint256(bet.resolveDeadline)) continue;

            resolver.setOutcome(uint8(uint256(outcomeSeed) % 3));
            core.resolve(betId, "");
            totalCalls++;
            return;
        }
    }

    function mutualResolveBet(uint256 betSeed, uint8 outcomeSeed) external {
        uint256 len = betIds.length;
        if (len == 0) return;
        uint256 start = betSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 betId = betIds[(start + i) % len];
            BetTypes.Bet memory bet = core.getBet(betId);
            if (bet.status != BetTypes.BetStatus.LOCKED) continue;

            uint256 makerPk = privateKeys[bet.maker];
            uint256 takerPk = privateKeys[bet.taker];
            if (makerPk == 0 || takerPk == 0) continue;

            uint8 outcome = uint8(uint256(outcomeSeed) % 3);
            uint256 sigDeadline = block.timestamp + 1 days;
            bytes32 digest = core.hashMutualResolve(betId, outcome, sigDeadline);
            (uint8 makerV, bytes32 makerR, bytes32 makerS) = vm.sign(makerPk, digest);
            (uint8 takerV, bytes32 takerR, bytes32 takerS) = vm.sign(takerPk, digest);

            core.mutualResolve(
                betId,
                outcome,
                sigDeadline,
                abi.encodePacked(makerR, makerS, makerV),
                abi.encodePacked(takerR, takerS, takerV)
            );
            totalCalls++;
            return;
        }
    }

    function triggerTimeoutVoid(uint256 betSeed) external {
        uint256 len = betIds.length;
        if (len == 0) return;
        uint256 start = betSeed % len;

        for (uint256 i = 0; i < len; ++i) {
            uint256 betId = betIds[(start + i) % len];
            BetTypes.Bet memory bet = core.getBet(betId);
            if (bet.status != BetTypes.BetStatus.LOCKED) continue;

            if (block.timestamp <= uint256(bet.resolveDeadline)) {
                vm.warp(uint256(bet.resolveDeadline) + 1);
            }
            core.triggerTimeoutVoid(betId);
            totalCalls++;
            return;
        }
    }

    function claimBet(uint256 betSeed, bool asMaker, address recipientSeed) external {
        uint256 len = betIds.length;
        if (len == 0) return;
        uint256 start = betSeed % len;
        address recipient = _sanitizeRecipient(recipientSeed);

        for (uint256 i = 0; i < len; ++i) {
            uint256 betId = betIds[(start + i) % len];
            BetTypes.Bet memory bet = core.getBet(betId);
            if (bet.status != BetTypes.BetStatus.RESOLVED) continue;

            address caller = asMaker ? bet.maker : bet.taker;
            if (caller == address(0)) continue;
            if (core.claimed(betId, caller)) continue;

            uint256 payout = _expectedPayout(bet, caller);
            if (payout == 0) continue;

            uint256 balanceBefore = token.balanceOf(recipient);
            vm.prank(caller);
            core.claim(betId, recipient);
            uint256 delta = token.balanceOf(recipient) - balanceBefore;
            betPaidOut[betId] += delta;
            totalCalls++;
            return;
        }
    }

    function warpTime(uint256 deltaSeed) external {
        vm.warp(block.timestamp + bound(deltaSeed, 1, 2 days));
        totalCalls++;
    }

    function _expectedPayout(BetTypes.Bet memory bet, address account) internal pure returns (uint256) {
        if (bet.finalOutcome == BetTypes.OUTCOME_VOID) {
            if (account == bet.maker) return bet.makerStake;
            if (account == bet.taker) return bet.takerStake;
            return 0;
        }
        address winner = bet.finalOutcome == BetTypes.OUTCOME_MAKER_WINS ? bet.maker : bet.taker;
        if (account != winner) return 0;
        return bet.makerStake + bet.takerStake;
    }

    function _sanitizeRecipient(address candidate) internal view returns (address) {
        if (candidate == address(0) || candidate == address(core)) return actors[0];
        return candidate;
    }
}

contract OpenBetCoreInvariantTest is StdInvariant, Test {
    OpenBetCore internal core;
    MockResolver internal resolver;
    MockERC20 internal token;
    OpenBetCoreHandler internal handler;

    function setUp() public {
        vm.warp(1_700_000_000);
        resolver = new MockResolver();
        token = new MockERC20("Mock", "MOCK");
        core = new OpenBetCore(address(0), address(token), address(0), address(0));
        handler = new OpenBetCoreHandler(core, resolver, token);
        targetContract(address(handler));
    }

    /// @notice Core ERC-20 balance always covers every unpaid obligation across all bets.
    function invariant_solvencyAndNetLockedBalance() public view {
        uint256 nextBet = core.nextBetId();
        uint256 obligations;
        uint256 ghostOutstanding;

        for (uint256 betId = 1; betId < nextBet; ++betId) {
            BetTypes.Bet memory bet = core.getBet(betId);
            if (bet.status == BetTypes.BetStatus.OPEN) {
                obligations += bet.makerStake;
            } else if (bet.status == BetTypes.BetStatus.LOCKED) {
                obligations += bet.makerStake + bet.takerStake;
            } else if (bet.status == BetTypes.BetStatus.RESOLVED) {
                if (bet.finalOutcome == BetTypes.OUTCOME_VOID) {
                    if (!core.claimed(betId, bet.maker)) obligations += bet.makerStake;
                    if (bet.taker != address(0) && !core.claimed(betId, bet.taker)) obligations += bet.takerStake;
                } else if (bet.finalOutcome == BetTypes.OUTCOME_MAKER_WINS) {
                    if (!core.claimed(betId, bet.maker)) obligations += bet.makerStake + bet.takerStake;
                } else if (bet.finalOutcome == BetTypes.OUTCOME_TAKER_WINS) {
                    if (bet.taker != address(0) && !core.claimed(betId, bet.taker)) {
                        obligations += bet.makerStake + bet.takerStake;
                    }
                }
            }

            uint256 deposited = handler.betDeposited(betId);
            uint256 paidOut = handler.betPaidOut(betId);
            assertGe(deposited, paidOut, "ghost paidOut exceeds deposited");
            ghostOutstanding += deposited - paidOut;
        }

        uint256 balance = token.balanceOf(address(core));
        assertGe(balance, obligations, "core balance below obligations");
        assertEq(balance, obligations, "core balance != unpaid obligations");
        assertEq(ghostOutstanding, obligations, "ghost outstanding != obligations");
    }

    /// @notice A bet can never pay out more than was actually deposited into it.
    function invariant_perBetPayoutNeverExceedsDeposited() public view {
        uint256 nextBet = core.nextBetId();
        for (uint256 betId = 1; betId < nextBet; ++betId) {
            uint256 deposited = handler.betDeposited(betId);
            uint256 paidOut = handler.betPaidOut(betId);
            assertLe(paidOut, deposited, "bet paidOut > deposited");

            BetTypes.Bet memory bet = core.getBet(betId);
            if (bet.status == BetTypes.BetStatus.OPEN || bet.status == BetTypes.BetStatus.LOCKED) {
                assertEq(paidOut, 0, "paidOut nonzero before resolution/cancel");
            } else if (bet.status == BetTypes.BetStatus.CANCELLED) {
                assertEq(paidOut, bet.makerStake, "cancel paidOut mismatch");
            } else if (bet.status == BetTypes.BetStatus.RESOLVED) {
                uint256 expectedPaidOut;
                if (bet.finalOutcome == BetTypes.OUTCOME_VOID) {
                    if (core.claimed(betId, bet.maker)) expectedPaidOut += bet.makerStake;
                    if (bet.taker != address(0) && core.claimed(betId, bet.taker)) expectedPaidOut += bet.takerStake;
                } else if (bet.finalOutcome == BetTypes.OUTCOME_MAKER_WINS) {
                    if (core.claimed(betId, bet.maker)) expectedPaidOut += bet.makerStake + bet.takerStake;
                } else if (bet.finalOutcome == BetTypes.OUTCOME_TAKER_WINS) {
                    if (bet.taker != address(0) && core.claimed(betId, bet.taker)) {
                        expectedPaidOut += bet.makerStake + bet.takerStake;
                    }
                }
                assertEq(paidOut, expectedPaidOut, "resolved paidOut mismatch");
            }
        }
    }

    /// @notice Every LOCKED bet can always be timeout-voided and both sides refunded 100%.
    function invariant_timeoutVoidNeverRevertsAndRefunds100Percent() public {
        uint256 snap = vm.snapshotState();
        uint256 nextBet = core.nextBetId();

        for (uint256 betId = 1; betId < nextBet; ++betId) {
            BetTypes.Bet memory bet = core.getBet(betId);
            if (bet.status != BetTypes.BetStatus.LOCKED) continue;
            assertTrue(bet.taker != address(0), "locked bet has no taker");

            uint256 innerSnap = vm.snapshotState();
            if (vm.getBlockTimestamp() <= uint256(bet.resolveDeadline)) {
                vm.warp(uint256(bet.resolveDeadline) + 1);
            }

            core.triggerTimeoutVoid(betId);
            BetTypes.Bet memory voided = core.getBet(betId);
            assertEq(uint256(voided.status), uint256(BetTypes.BetStatus.RESOLVED), "timeout did not resolve");
            assertEq(uint256(voided.finalOutcome), uint256(BetTypes.OUTCOME_VOID), "timeout not VOID");

            uint256 makerBefore = token.balanceOf(bet.maker);
            vm.prank(bet.maker);
            core.claim(betId, bet.maker);
            assertEq(token.balanceOf(bet.maker) - makerBefore, bet.makerStake, "maker refund != makerStake");

            uint256 takerBefore = token.balanceOf(bet.taker);
            vm.prank(bet.taker);
            core.claim(betId, bet.taker);
            assertEq(token.balanceOf(bet.taker) - takerBefore, bet.takerStake, "taker refund != takerStake");

            vm.revertToState(innerSnap);
        }

        vm.revertToState(snap);
    }
}
