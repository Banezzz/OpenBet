// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";

import {BetTypes} from "../src/libraries/BetTypes.sol";
import {IOpenBetOrder} from "../src/interfaces/IOpenBetOrder.sol";
import {IOptimisticBondResolver} from "../src/interfaces/IOptimisticBondResolver.sol";
import {OpenBetOrder} from "../src/OpenBetOrder.sol";
import {OptimisticBondResolver} from "../src/resolvers/OptimisticBondResolver.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockFeeOnTransferERC20} from "./mocks/MockFeeOnTransferERC20.sol";
import {MockResolver} from "./mocks/MockResolver.sol";

contract OptimisticBondResolverOrderTest is Test {
    uint256 internal constant PK_MAKER = 0x5001;
    uint256 internal constant PK_FILLER = 0x5002;
    uint256 internal constant PK_PROPOSER = 0x5010;
    uint256 internal constant PK_CHALLENGER = 0x5011;
    uint256 internal constant PK_W1 = 0x5101;
    uint256 internal constant PK_W2 = 0x5102;
    uint256 internal constant PK_ATTACKER = 0x6001;

    uint256 internal constant BOND_AMOUNT = 10 ether;
    uint64 internal constant CHALLENGE_WINDOW = 1 hours;
    uint64 internal constant SETTLEMENT_BUFFER = 1 hours;

    address internal maker;
    address internal filler;
    address internal proposer;
    address internal challenger;
    address internal w1;
    address internal w2;
    address internal attacker;
    address internal recipient;

    uint64 internal fillCloseTime;
    uint64 internal expiry;
    uint64 internal resolveDeadline;

    MockERC20 internal token;
    OptimisticBondResolver internal resolver;
    OpenBetOrder internal orderContract;
    MockResolver internal otherResolver;

    function setUp() public {
        vm.warp(1_000_000);

        token = new MockERC20("Test Token", "TST");
        resolver = new OptimisticBondResolver(address(0));
        orderContract = new OpenBetOrder(address(0), address(token), address(0), address(0));
        otherResolver = new MockResolver();

        maker = vm.addr(PK_MAKER);
        filler = vm.addr(PK_FILLER);
        proposer = vm.addr(PK_PROPOSER);
        challenger = vm.addr(PK_CHALLENGER);
        w1 = vm.addr(PK_W1);
        w2 = vm.addr(PK_W2);
        attacker = vm.addr(PK_ATTACKER);
        recipient = makeAddr("recipient");

        address[7] memory actors = [maker, filler, proposer, challenger, w1, w2, attacker];
        for (uint256 i = 0; i < actors.length; ++i) {
            token.mint(actors[i], 1_000_000 ether);
            vm.prank(actors[i]);
            token.approve(address(resolver), type(uint256).max);
            vm.prank(actors[i]);
            token.approve(address(orderContract), type(uint256).max);
        }

        uint64 nowTs = uint64(block.timestamp);
        fillCloseTime = nowTs + 100;
        expiry = fillCloseTime + 900;
        resolveDeadline = expiry + CHALLENGE_WINDOW + SETTLEMENT_BUFFER + 100;
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    function _defaultConfig() internal view returns (IOptimisticBondResolver.OptimisticConfig memory cfg) {
        address[] memory arbiters = new address[](2);
        arbiters[0] = w1;
        arbiters[1] = w2;
        cfg = IOptimisticBondResolver.OptimisticConfig({
            bondAmount: BOND_AMOUNT,
            challengeWindow: CHALLENGE_WINDOW,
            settlementBuffer: SETTLEMENT_BUFFER,
            arbiters: arbiters,
            arbiterThreshold: 2,
            allowEarlyPropose: true,
            forbidStakedArbiter: false
        });
    }

    function _orderParams(address resolverAddress, bytes memory resolverData, address tokenAddress)
        internal
        view
        returns (IOpenBetOrder.CreateOrderParams memory params)
    {
        params = IOpenBetOrder.CreateOrderParams({
            token: tokenAddress,
            resolver: resolverAddress,
            gateSigner: address(0),
            totalMakerStake: 100 ether,
            totalTakerStake: 40 ether,
            minFillAmount: 0,
            maxFillPerUser: 0,
            fillCloseTime: fillCloseTime,
            expiry: expiry,
            resolveDeadline: resolveDeadline,
            termsHash: keccak256("optimistic-order-terms"),
            resolverData: resolverData
        });
    }

    function _createOrder(address resolverAddress, bytes memory resolverData) internal returns (uint256 orderId) {
        vm.prank(maker);
        orderId = orderContract.createOrder(_orderParams(resolverAddress, resolverData, address(token)));
    }

    function _createFilledOrder(address resolverAddress, bytes memory resolverData) internal returns (uint256 orderId) {
        orderId = _createOrder(resolverAddress, resolverData);
        vm.prank(filler);
        orderContract.fillOrder(orderId, 10 ether, 0, "");
    }

    function _sign(uint256 privateKey, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, digest);
        return abi.encodePacked(r, s, v);
    }

    // -------------------------------------------------------------------------
    // MARKET_KIND_ORDER constant and proposal rejections
    // -------------------------------------------------------------------------

    function test_MarketKindOrderConstant() public view {
        assertEq(resolver.MARKET_KIND_CORE(), 1);
        assertEq(resolver.MARKET_KIND_POOL(), 2);
        assertEq(resolver.MARKET_KIND_ORDER(), 3);
        assertEq(resolver.TRUSTED_ROUTER(), address(0));
    }

    function test_ProposeOutcome_OrderMarket_Rejections() public {
        bytes memory data = abi.encode(_defaultConfig());

        // Unfilled order after fillCloseTime -> OrderUnmatched.
        uint256 unfilledId = _createOrder(address(resolver), data);
        vm.warp(fillCloseTime);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.OrderUnmatched.selector);
        resolver.proposeOutcome(address(orderContract), 3, unfilledId, 1);

        // Before order fillCloseTime -> BettingNotClosed.
        uint64 base = uint64(block.timestamp);
        fillCloseTime = base + 1000;
        expiry = fillCloseTime + 900;
        resolveDeadline = expiry + CHALLENGE_WINDOW + SETTLEMENT_BUFFER + 100;
        uint256 earlyId = _createFilledOrder(address(resolver), data);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.BettingNotClosed.selector);
        resolver.proposeOutcome(address(orderContract), 3, earlyId, 1);

        // Cancelled order -> InvalidMarketStatus.
        uint256 cancelledId = _createOrder(address(resolver), data);
        vm.prank(maker);
        orderContract.cancelOrder(cancelledId, maker);
        vm.warp(fillCloseTime);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.InvalidMarketStatus.selector);
        resolver.proposeOutcome(address(orderContract), 3, cancelledId, 1);

        // Wrong resolver -> MarketResolverMismatch.
        uint64 nextBase = uint64(block.timestamp);
        fillCloseTime = nextBase + 100;
        expiry = fillCloseTime + 900;
        resolveDeadline = expiry + CHALLENGE_WINDOW + SETTLEMENT_BUFFER + 100;
        uint256 mismatchedId = _createFilledOrder(address(otherResolver), data);
        vm.warp(fillCloseTime);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.MarketResolverMismatch.selector);
        resolver.proposeOutcome(address(orderContract), 3, mismatchedId, 1);

        // Unsupported market kind is still rejected.
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.InvalidMarketKind.selector);
        resolver.proposeOutcome(address(orderContract), 4, mismatchedId, 1);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.InvalidMarketKind.selector);
        resolver.proposeOutcome(address(orderContract), 0, mismatchedId, 1);
    }

    function test_ProposeOutcome_OrderMarket_EarlyProposeAndOutcomeBounds() public {
        IOptimisticBondResolver.OptimisticConfig memory cfg = _defaultConfig();
        cfg.allowEarlyPropose = false;
        bytes memory data = abi.encode(cfg);

        uint256 orderId = _createFilledOrder(address(resolver), data);

        vm.warp(fillCloseTime);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.EarlyProposeNotAllowed.selector);
        resolver.proposeOutcome(address(orderContract), 3, orderId, 1);

        vm.warp(expiry);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.InvalidOutcome.selector);
        resolver.proposeOutcome(address(orderContract), 3, orderId, 3);

        vm.prank(proposer);
        resolver.proposeOutcome(address(orderContract), 3, orderId, 1);
        IOptimisticBondResolver.Proposal memory proposal = resolver.getProposal(address(orderContract), orderId);
        assertEq(uint8(proposal.status), uint8(IOptimisticBondResolver.ProposalStatus.PROPOSED));
        assertEq(proposal.marketKind, 3);
        assertEq(proposal.observationStart, fillCloseTime);
        assertEq(proposal.proposedAt, expiry);
        assertEq(proposal.resolveDeadline, resolveDeadline);
    }

    function test_ProposeOutcome_OrderMarket_FeeOnTransferRejected() public {
        MockFeeOnTransferERC20 feeToken = new MockFeeOnTransferERC20("Fee Token", "FEE", 0);
        OpenBetOrder feeOrder = new OpenBetOrder(address(0), address(feeToken), address(0), address(0));
        feeToken.mint(maker, 100 ether);
        feeToken.mint(filler, 100 ether);
        feeToken.mint(proposer, 100 ether);
        vm.prank(maker);
        feeToken.approve(address(feeOrder), type(uint256).max);
        vm.prank(filler);
        feeToken.approve(address(feeOrder), type(uint256).max);
        vm.prank(proposer);
        feeToken.approve(address(resolver), type(uint256).max);

        bytes memory data = abi.encode(_defaultConfig());
        vm.prank(maker);
        uint256 orderId = feeOrder.createOrder(_orderParams(address(resolver), data, address(feeToken)));
        vm.prank(filler);
        feeOrder.fillOrder(orderId, 10 ether, 0, "");

        vm.warp(fillCloseTime);
        feeToken.setFeeBps(100);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.UnsupportedTokenTransfer.selector);
        resolver.proposeOutcome(address(feeOrder), 3, orderId, 1);
        assertEq(
            uint8(resolver.getProposal(address(feeOrder), orderId).status),
            uint8(IOptimisticBondResolver.ProposalStatus.NONE)
        );
    }

    // -------------------------------------------------------------------------
    // Resolution flows through OpenBetOrder
    // -------------------------------------------------------------------------

    function test_UnchallengedProposalResolvesOrder() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 orderId = _createFilledOrder(address(resolver), data);

        vm.warp(fillCloseTime);
        vm.prank(proposer);
        resolver.proposeOutcome(address(orderContract), 3, orderId, 2);

        IOptimisticBondResolver.Proposal memory proposal = resolver.getProposal(address(orderContract), orderId);
        assertEq(uint64(proposal.challengeDeadline), fillCloseTime + CHALLENGE_WINDOW);
        assertEq(proposal.token, address(token));
        assertEq(proposal.proposer, proposer);
        assertEq(proposal.bondAmount, BOND_AMOUNT);

        // Challenge window still active -> resolver rejects resolution.
        vm.expectRevert(IOptimisticBondResolver.ChallengeWindowActive.selector);
        orderContract.resolve(orderId, "");

        vm.warp(proposal.challengeDeadline + 1);
        orderContract.resolve(orderId, "");

        BetTypes.Order memory order = orderContract.getOrder(orderId);
        assertEq(uint8(order.status), uint8(BetTypes.OrderStatus.RESOLVED));
        assertEq(order.finalOutcome, BetTypes.OUTCOME_TAKER_WINS);

        // Outcome 2 (takers win): filler gets fill + matched maker slice, maker gets unmatched remainder.
        uint256 expectedFiller = 10 ether + 25 ether;
        uint256 fillerBefore = token.balanceOf(filler);
        vm.prank(filler);
        orderContract.claim(orderId, filler);
        assertEq(token.balanceOf(filler) - fillerBefore, expectedFiller);

        uint256 makerBefore = token.balanceOf(maker);
        vm.prank(maker);
        orderContract.claim(orderId, maker);
        assertEq(token.balanceOf(maker) - makerBefore, 75 ether);

        assertEq(token.balanceOf(address(orderContract)), 0);
    }

    function test_ChallengedProposalArbitratesAndResolvesOrder() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 orderId = _createFilledOrder(address(resolver), data);

        vm.warp(fillCloseTime);
        vm.prank(proposer);
        resolver.proposeOutcome(address(orderContract), 3, orderId, 2);
        vm.prank(challenger);
        resolver.challengeOutcome(address(orderContract), orderId);

        vm.expectRevert(IOptimisticBondResolver.ProposalChallengedNotArbitrated.selector);
        orderContract.resolve(orderId, "");

        IOptimisticBondResolver.Proposal memory proposal = resolver.getProposal(address(orderContract), orderId);
        assertEq(uint8(proposal.status), uint8(IOptimisticBondResolver.ProposalStatus.CHALLENGED));
        assertEq(proposal.challenger, challenger);

        vm.warp(proposal.challengeDeadline + 1);

        address[] memory signers = new address[](2);
        signers[0] = w1;
        signers[1] = w2;
        bytes32 digest = resolver.hashArbitrateDispute(address(orderContract), orderId, 1, false);
        bytes[] memory signatures = new bytes[](2);
        signatures[0] = _sign(PK_W1, digest);
        signatures[1] = _sign(PK_W2, digest);
        resolver.arbitrateDispute(address(orderContract), orderId, 1, false, signers, signatures);

        assertEq(
            uint8(resolver.getProposal(address(orderContract), orderId).status),
            uint8(IOptimisticBondResolver.ProposalStatus.ARBITRATED)
        );

        orderContract.resolve(orderId, "");
        BetTypes.Order memory order = orderContract.getOrder(orderId);
        assertEq(order.finalOutcome, BetTypes.OUTCOME_MAKER_WINS);
        assertEq(uint8(order.status), uint8(BetTypes.OrderStatus.RESOLVED));

        uint256 makerBefore = token.balanceOf(maker);
        vm.prank(maker);
        orderContract.claim(orderId, maker);
        assertEq(token.balanceOf(maker) - makerBefore, 110 ether);
        assertEq(token.balanceOf(address(orderContract)), 0);

        // Challenger wins the dispute: claims 2x bond, proposer gets nothing.
        assertEq(resolver.previewClaimableBond(address(orderContract), orderId, proposer), 0);
        assertEq(resolver.previewClaimableBond(address(orderContract), orderId, challenger), 2 * BOND_AMOUNT);
    }

    function test_ForbidStakedArbiterUsesOrderHasStake() public {
        IOptimisticBondResolver.OptimisticConfig memory cfg = _defaultConfig();
        cfg.forbidStakedArbiter = true;
        bytes memory data = abi.encode(cfg);
        uint256 orderId = _createOrder(address(resolver), data);

        // Arbiter w1 is a filler with financial exposure in the order.
        vm.prank(w1);
        orderContract.fillOrder(orderId, 10 ether, 0, "");

        vm.warp(fillCloseTime);
        vm.prank(proposer);
        resolver.proposeOutcome(address(orderContract), 3, orderId, 2);
        vm.prank(challenger);
        resolver.challengeOutcome(address(orderContract), orderId);

        address[] memory signers = new address[](2);
        signers[0] = w1;
        signers[1] = w2;
        bytes32 digest = resolver.hashArbitrateDispute(address(orderContract), orderId, 1, false);
        bytes[] memory signatures = new bytes[](2);
        signatures[0] = _sign(PK_W1, digest);
        signatures[1] = _sign(PK_W2, digest);

        vm.expectRevert(abi.encodeWithSelector(IOptimisticBondResolver.StakedArbiterForbidden.selector, w1));
        resolver.arbitrateDispute(address(orderContract), orderId, 1, false, signers, signatures);
    }

    function test_ClaimBondAfterOrderTimeoutVoid() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 orderId = _createFilledOrder(address(resolver), data);

        vm.warp(fillCloseTime);
        vm.prank(proposer);
        resolver.proposeOutcome(address(orderContract), 3, orderId, 1);

        vm.warp(resolveDeadline + 1);
        orderContract.triggerTimeoutVoid(orderId);
        assertEq(orderContract.getOrder(orderId).finalOutcome, BetTypes.OUTCOME_VOID);

        assertEq(resolver.previewClaimableBond(address(orderContract), orderId, proposer), BOND_AMOUNT);
        uint256 proposerBefore = token.balanceOf(proposer);
        vm.prank(proposer);
        uint256 payout = resolver.claimBond(address(orderContract), orderId, recipient);
        assertEq(payout, BOND_AMOUNT);
        assertEq(token.balanceOf(recipient), BOND_AMOUNT);
        assertEq(token.balanceOf(proposer), proposerBefore);
    }

    // -------------------------------------------------------------------------
    // Router-gated resolver entrypoints
    // -------------------------------------------------------------------------

    function test_RouterGatedFunctions_UnauthorizedWhenDisabled() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 orderId = _createFilledOrder(address(resolver), data);

        vm.prank(attacker);
        vm.expectRevert(IOptimisticBondResolver.UnauthorizedCaller.selector);
        resolver.proposeOutcomeFromRouter(proposer, address(orderContract), orderId, 3, 2);

        vm.prank(attacker);
        vm.expectRevert(IOptimisticBondResolver.UnauthorizedCaller.selector);
        resolver.challengeFromRouter(challenger, address(orderContract), orderId);

        vm.prank(attacker);
        vm.expectRevert(IOptimisticBondResolver.UnauthorizedCaller.selector);
        resolver.claimBondFromRouter(proposer, address(orderContract), orderId, recipient);
    }

    function test_RouterGatedFunctions_HappyPathAndAttribution() public {
        OptimisticBondResolver routedResolver = new OptimisticBondResolver(address(this));
        token.mint(address(this), 1_000 ether);
        token.approve(address(routedResolver), type(uint256).max);

        bytes memory data = abi.encode(_defaultConfig());

        // Order A: propose and claim unchallenged bond through the trusted router.
        vm.prank(maker);
        uint256 orderA = orderContract.createOrder(_orderParams(address(routedResolver), data, address(token)));
        vm.prank(filler);
        orderContract.fillOrder(orderA, 10 ether, 0, "");
        vm.warp(fillCloseTime);

        vm.prank(attacker);
        vm.expectRevert(IOptimisticBondResolver.UnauthorizedCaller.selector);
        routedResolver.proposeOutcomeFromRouter(proposer, address(orderContract), orderA, 3, 2);

        routedResolver.proposeOutcomeFromRouter(proposer, address(orderContract), orderA, 3, 2);
        IOptimisticBondResolver.Proposal memory proposal = routedResolver.getProposal(address(orderContract), orderA);
        assertEq(proposal.proposer, proposer);
        assertEq(proposal.marketKind, 3);
        assertEq(proposal.token, address(token));
        assertEq(proposal.bondAmount, BOND_AMOUNT);
        assertEq(token.balanceOf(address(routedResolver)), BOND_AMOUNT);

        vm.warp(proposal.challengeDeadline + 1);
        vm.prank(attacker);
        vm.expectRevert(IOptimisticBondResolver.UnauthorizedCaller.selector);
        routedResolver.claimBondFromRouter(proposer, address(orderContract), orderA, recipient);

        uint256 recipientBefore = token.balanceOf(recipient);
        uint256 payout = routedResolver.claimBondFromRouter(proposer, address(orderContract), orderA, recipient);
        assertEq(payout, BOND_AMOUNT);
        assertEq(token.balanceOf(recipient) - recipientBefore, BOND_AMOUNT);
        assertEq(routedResolver.previewClaimableBond(address(orderContract), orderA, proposer), 0);

        // Order B: propose, challenge, arbitrate, and claim 2x bond through the trusted router.
        uint64 base = uint64(block.timestamp);
        fillCloseTime = base + 100;
        expiry = fillCloseTime + 900;
        resolveDeadline = expiry + CHALLENGE_WINDOW + SETTLEMENT_BUFFER + 100;

        vm.prank(maker);
        uint256 orderB = orderContract.createOrder(_orderParams(address(routedResolver), data, address(token)));
        vm.prank(filler);
        orderContract.fillOrder(orderB, 10 ether, 0, "");
        vm.warp(fillCloseTime);

        routedResolver.proposeOutcomeFromRouter(proposer, address(orderContract), orderB, 3, 2);

        vm.prank(attacker);
        vm.expectRevert(IOptimisticBondResolver.UnauthorizedCaller.selector);
        routedResolver.challengeFromRouter(challenger, address(orderContract), orderB);

        routedResolver.challengeFromRouter(challenger, address(orderContract), orderB);
        proposal = routedResolver.getProposal(address(orderContract), orderB);
        assertEq(proposal.challenger, challenger);
        assertEq(uint8(proposal.status), uint8(IOptimisticBondResolver.ProposalStatus.CHALLENGED));
        assertEq(token.balanceOf(address(routedResolver)), 2 * BOND_AMOUNT);

        address[] memory signers = new address[](2);
        signers[0] = w1;
        signers[1] = w2;
        bytes32 digest = routedResolver.hashArbitrateDispute(address(orderContract), orderB, 2, false);
        bytes[] memory signatures = new bytes[](2);
        signatures[0] = _sign(PK_W1, digest);
        signatures[1] = _sign(PK_W2, digest);
        routedResolver.arbitrateDispute(address(orderContract), orderB, 2, false, signers, signatures);

        uint256 payoutB = routedResolver.claimBondFromRouter(proposer, address(orderContract), orderB, recipient);
        assertEq(payoutB, 2 * BOND_AMOUNT);
        assertEq(token.balanceOf(address(routedResolver)), 0);
    }
}
