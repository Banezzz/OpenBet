// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {BetTypes} from "../src/libraries/BetTypes.sol";
import {IOpenBetOrder} from "../src/interfaces/IOpenBetOrder.sol";
import {IResolver} from "../src/interfaces/IResolver.sol";
import {OpenBetOrder} from "../src/OpenBetOrder.sol";
import {LocalDevWETH9} from "../script/LocalDevMocks.sol";
import {MockERC1271Wallet} from "./mocks/MockERC1271Wallet.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockFeeOnTransferERC20} from "./mocks/MockFeeOnTransferERC20.sol";
import {MockResolver} from "./mocks/MockResolver.sol";

contract OpenBetOrderTest is Test {
    uint256 internal constant MAKER_PK = 0xA11CE;
    uint256 internal constant GATE_PK = 0x6A7E;
    uint256 internal constant OWNER_PK = 0x0A11;
    uint256 internal constant INITIAL_BALANCE = 1e27;

    bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant ORDER_INVITE_TYPEHASH =
        keccak256("OrderInvite(uint256 orderId,address filler,uint256 deadline)");

    OpenBetOrder internal orderContract;
    LocalDevWETH9 internal wethToken;
    MockERC20 internal token;
    MockERC20 internal usdtToken;
    MockResolver internal resolver;

    address internal maker;
    address internal alice;
    address internal bob;
    address internal charlie;
    address internal dave;
    address internal gateSigner;
    address internal recipient;

    uint64 internal fillCloseTime;
    uint64 internal expiry;
    uint64 internal resolveDeadline;

    struct OrderFuzzInput {
        uint256 totalMakerStake;
        uint256 totalTakerStake;
        uint256[4] fillAmounts;
        uint8[4] fillers;
        uint8 outcome;
    }

    function setUp() public {
        wethToken = new LocalDevWETH9();
        token = new MockERC20("Mock Token", "MOCK");
        usdtToken = new MockERC20("Mock USDT", "USDT");
        orderContract = new OpenBetOrder(address(wethToken), address(token), address(usdtToken), address(0));
        resolver = new MockResolver();

        maker = vm.addr(MAKER_PK);
        alice = makeAddr("alice");
        bob = makeAddr("bob");
        charlie = makeAddr("charlie");
        dave = makeAddr("dave");
        gateSigner = vm.addr(GATE_PK);
        recipient = makeAddr("recipient");

        uint64 nowTs = uint64(block.timestamp);
        fillCloseTime = nowTs + 1 days;
        expiry = nowTs + 2 days;
        resolveDeadline = nowTs + 3 days;

        address[5] memory actors = [maker, alice, bob, charlie, dave];
        for (uint256 i = 0; i < actors.length; ++i) {
            token.mint(actors[i], INITIAL_BALANCE);
            vm.prank(actors[i]);
            token.approve(address(orderContract), type(uint256).max);
        }
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    function _defaultParams() internal view returns (IOpenBetOrder.CreateOrderParams memory params) {
        params = IOpenBetOrder.CreateOrderParams({
            token: address(token),
            resolver: address(resolver),
            gateSigner: address(0),
            totalMakerStake: 100e18,
            totalTakerStake: 40e18,
            minFillAmount: 0,
            maxFillPerUser: 0,
            fillCloseTime: fillCloseTime,
            expiry: expiry,
            resolveDeadline: resolveDeadline,
            termsHash: keccak256("order-terms"),
            resolverData: hex"deadbeef"
        });
    }

    function _createOrder(IOpenBetOrder.CreateOrderParams memory params) internal returns (uint256 orderId) {
        vm.prank(maker);
        orderId = orderContract.createOrder(params);
    }

    function _createDefaultOrder() internal returns (uint256 orderId) {
        orderId = _createOrder(_defaultParams());
    }

    function _fill(uint256 orderId, address filler, uint256 fillAmount) internal {
        vm.prank(filler);
        orderContract.fillOrder(orderId, fillAmount, 0, "");
    }

    function _sign(uint256 privateKey, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, digest);
        return abi.encodePacked(r, s, v);
    }

    function _invalidStatusData(BetTypes.OrderStatus expected, BetTypes.OrderStatus actual)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodeWithSelector(IOpenBetOrder.InvalidStatus.selector, expected, actual);
    }

    // -------------------------------------------------------------------------
    // EIP-712 and constructor
    // -------------------------------------------------------------------------

    function test_DomainSeparatorAndHashOrderInviteMatchManualEip712() public view {
        assertEq(orderContract.ORDER_INVITE_TYPEHASH(), ORDER_INVITE_TYPEHASH);
        bytes32 expectedDomain = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256(bytes("OpenBetOrder")),
                keccak256(bytes("1")),
                block.chainid,
                address(orderContract)
            )
        );
        assertEq(orderContract.DOMAIN_SEPARATOR(), expectedDomain);

        bytes32 structHash = keccak256(abi.encode(ORDER_INVITE_TYPEHASH, uint256(7), alice, uint256(12345)));
        bytes32 expectedDigest = keccak256(abi.encodePacked("\x19\x01", expectedDomain, structHash));
        assertEq(orderContract.hashOrderInvite(7, alice, 12345), expectedDigest);
    }

    function test_ConstructorAndAllowlist() public {
        vm.expectRevert(IOpenBetOrder.ZeroAddress.selector);
        new OpenBetOrder(address(0), address(0), address(0), address(0));

        assertEq(orderContract.WETH(), address(wethToken));
        assertEq(orderContract.USDC(), address(token));
        assertEq(orderContract.USDT(), address(usdtToken));
        assertEq(orderContract.TRUSTED_ROUTER(), address(0));
        assertEq(orderContract.nextOrderId(), 1);
        assertTrue(orderContract.isSupportedToken(address(wethToken)));
        assertTrue(orderContract.isSupportedToken(address(token)));
        assertTrue(orderContract.isSupportedToken(address(usdtToken)));
        assertFalse(orderContract.isSupportedToken(address(0)));
        assertFalse(orderContract.isSupportedToken(makeAddr("unlisted")));

        OpenBetOrder partialContract = new OpenBetOrder(address(wethToken), address(token), address(0), address(0));
        assertTrue(partialContract.isSupportedToken(address(wethToken)));
        assertTrue(partialContract.isSupportedToken(address(token)));
        assertFalse(partialContract.isSupportedToken(address(0)));
    }

    // -------------------------------------------------------------------------
    // Creation
    // -------------------------------------------------------------------------

    function test_CreateOrder_StoresOrderAndEmits() public {
        IOpenBetOrder.CreateOrderParams memory params = _defaultParams();
        params.gateSigner = gateSigner;
        uint256 makerBalanceBefore = token.balanceOf(maker);

        vm.expectEmit(true, true, true, true, address(orderContract));
        emit IOpenBetOrder.OrderCreated(
            1,
            maker,
            address(token),
            address(resolver),
            gateSigner,
            params.totalMakerStake,
            params.totalTakerStake,
            params.minFillAmount,
            params.maxFillPerUser,
            fillCloseTime,
            expiry,
            resolveDeadline,
            params.termsHash
        );

        uint256 orderId = _createOrder(params);

        assertEq(orderId, 1);
        assertEq(orderContract.nextOrderId(), 2);
        assertEq(token.balanceOf(maker), makerBalanceBefore - params.totalMakerStake);
        assertEq(token.balanceOf(address(orderContract)), params.totalMakerStake);

        BetTypes.Order memory order = orderContract.getOrder(orderId);
        assertEq(order.maker, maker);
        assertEq(order.token, address(token));
        assertEq(order.resolver, address(resolver));
        assertEq(order.gateSigner, gateSigner);
        assertEq(order.totalMakerStake, params.totalMakerStake);
        assertEq(order.totalTakerStake, params.totalTakerStake);
        assertEq(order.filledTakerStake, 0);
        assertEq(order.matchedMakerStake, 0);
        assertEq(order.minFillAmount, params.minFillAmount);
        assertEq(order.maxFillPerUser, params.maxFillPerUser);
        assertEq(order.fillCloseTime, fillCloseTime);
        assertEq(order.expiry, expiry);
        assertEq(order.resolveDeadline, resolveDeadline);
        assertEq(uint8(order.status), uint8(BetTypes.OrderStatus.OPEN));
        assertEq(order.finalOutcome, 0);
        assertFalse(order.unmatchedWithdrawn);
        assertEq(order.fillerCount, 0);
        assertEq(order.termsHash, params.termsHash);
        assertEq(order.resolverData, params.resolverData);
        assertTrue(orderContract.hasStake(orderId, maker));
        assertFalse(orderContract.hasStake(orderId, alice));
    }

    function test_CreateOrder_Validations() public {
        IOpenBetOrder.CreateOrderParams memory params = _defaultParams();

        params.token = address(0);
        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.ZeroAddress.selector);
        orderContract.createOrder(params);

        params = _defaultParams();
        params.resolver = address(0);
        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.ZeroAddress.selector);
        orderContract.createOrder(params);

        params = _defaultParams();
        params.token = makeAddr("unlisted");
        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.UnsupportedToken.selector);
        orderContract.createOrder(params);

        params = _defaultParams();
        params.totalMakerStake = 0;
        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.ZeroAmount.selector);
        orderContract.createOrder(params);

        params = _defaultParams();
        params.totalTakerStake = 0;
        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.ZeroAmount.selector);
        orderContract.createOrder(params);

        params = _defaultParams();
        params.minFillAmount = params.totalTakerStake + 1;
        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.InvalidFillLimits.selector);
        orderContract.createOrder(params);

        params = _defaultParams();
        params.minFillAmount = 10;
        params.maxFillPerUser = 9;
        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.InvalidFillLimits.selector);
        orderContract.createOrder(params);

        uint64 nowTs = uint64(block.timestamp);
        params = _defaultParams();
        params.fillCloseTime = nowTs;
        params.expiry = nowTs + 10;
        params.resolveDeadline = nowTs + 20;
        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.InvalidDeadlines.selector);
        orderContract.createOrder(params);

        params = _defaultParams();
        params.fillCloseTime = nowTs + 10;
        params.expiry = nowTs + 10;
        params.resolveDeadline = nowTs + 20;
        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.InvalidDeadlines.selector);
        orderContract.createOrder(params);

        params = _defaultParams();
        params.fillCloseTime = nowTs + 10;
        params.expiry = nowTs + 20;
        params.resolveDeadline = nowTs + 20;
        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.InvalidDeadlines.selector);
        orderContract.createOrder(params);

        // Resolver config validation failure bubbles up and leaves state untouched.
        params = _defaultParams();
        resolver.setConfigShouldRevert(true);
        vm.prank(maker);
        vm.expectRevert(MockResolver.MockResolverConfigRevert.selector);
        orderContract.createOrder(params);
        resolver.setConfigShouldRevert(false);
        assertEq(orderContract.nextOrderId(), 1);
    }

    function test_CreateOrder_RejectsFeeOnTransferToken() public {
        MockFeeOnTransferERC20 feeToken = new MockFeeOnTransferERC20("Fee Token", "FEE", 100);
        OpenBetOrder feeOrder = new OpenBetOrder(address(wethToken), address(token), address(feeToken), address(0));
        feeToken.mint(maker, 100e18);
        vm.prank(maker);
        feeToken.approve(address(feeOrder), type(uint256).max);

        IOpenBetOrder.CreateOrderParams memory params = _defaultParams();
        params.token = address(feeToken);

        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.UnsupportedTokenTransfer.selector);
        feeOrder.createOrder(params);
        assertEq(feeOrder.nextOrderId(), 1);
        assertEq(feeToken.balanceOf(maker), 100e18);
    }

    // -------------------------------------------------------------------------
    // Filling and limits
    // -------------------------------------------------------------------------

    function test_FillOrder_UpdatesStateAndEmits() public {
        uint256 orderId = _createDefaultOrder();

        vm.expectEmit(true, true, true, true, address(orderContract));
        emit IOpenBetOrder.OrderFilled(orderId, alice, 10e18, 25e18, 10e18, 25e18);
        _fill(orderId, alice, 10e18);

        BetTypes.Order memory order = orderContract.getOrder(orderId);
        assertEq(order.filledTakerStake, 10e18);
        assertEq(order.matchedMakerStake, 25e18);
        assertEq(order.fillerCount, 1);
        assertEq(orderContract.userFill(orderId, alice), 10e18);
        assertEq(orderContract.userMatchedMaker(orderId, alice), 25e18);
        assertEq(token.balanceOf(alice), INITIAL_BALANCE - 10e18);
        assertEq(token.balanceOf(address(orderContract)), 110e18);
        assertTrue(orderContract.hasStake(orderId, alice));

        // Same filler keeps fillerCount constant.
        _fill(orderId, alice, 10e18);
        order = orderContract.getOrder(orderId);
        assertEq(order.fillerCount, 1);
        assertEq(order.filledTakerStake, 20e18);
        assertEq(order.matchedMakerStake, 50e18);
        assertEq(orderContract.userFill(orderId, alice), 20e18);
        assertEq(orderContract.userMatchedMaker(orderId, alice), 50e18);

        // Second filler increments fillerCount.
        _fill(orderId, bob, 20e18);
        order = orderContract.getOrder(orderId);
        assertEq(order.fillerCount, 2);
        assertEq(order.filledTakerStake, 40e18);
        assertEq(order.matchedMakerStake, 100e18);
        assertEq(orderContract.userFill(orderId, bob), 20e18);
        assertEq(orderContract.userMatchedMaker(orderId, bob), 50e18);
    }

    function test_FillOrder_Validations() public {
        uint256 orderId = _createDefaultOrder();

        vm.prank(alice);
        vm.expectRevert(_invalidStatusData(BetTypes.OrderStatus.OPEN, BetTypes.OrderStatus.NONE));
        orderContract.fillOrder(999, 1e18, 0, "");

        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.SelfBetForbidden.selector);
        orderContract.fillOrder(orderId, 1e18, 0, "");

        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.ZeroAmount.selector);
        orderContract.fillOrder(orderId, 0, 0, "");

        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.OrderCapacityExceeded.selector);
        orderContract.fillOrder(orderId, 40e18 + 1, 0, "");

        vm.warp(fillCloseTime);
        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.FillingClosed.selector);
        orderContract.fillOrder(orderId, 1e18, 0, "");
    }

    function test_FillOrder_MinFillTailClamped() public {
        IOpenBetOrder.CreateOrderParams memory params = _defaultParams();
        params.totalTakerStake = 100;
        params.minFillAmount = 30;
        uint256 orderId = _createOrder(params);

        // First fill leaves a remainder below minFill, so the tail is clamped to the remainder.
        vm.prank(alice);
        orderContract.fillOrder(orderId, 75, 0, "");

        vm.prank(bob);
        vm.expectRevert(IOpenBetOrder.BelowMinFill.selector);
        orderContract.fillOrder(orderId, 10, 0, "");

        vm.prank(bob);
        orderContract.fillOrder(orderId, 25, 0, "");

        BetTypes.Order memory order = orderContract.getOrder(orderId);
        assertEq(order.filledTakerStake, 100);
        assertEq(order.fillerCount, 2);

        vm.prank(charlie);
        vm.expectRevert(IOpenBetOrder.OrderCapacityExceeded.selector);
        orderContract.fillOrder(orderId, 1, 0, "");
    }

    function test_FillOrder_MaxFillPerUser() public {
        IOpenBetOrder.CreateOrderParams memory params = _defaultParams();
        params.totalTakerStake = 100e18;
        params.maxFillPerUser = 30e18;
        uint256 orderId = _createOrder(params);

        _fill(orderId, alice, 20e18);

        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.MaxStakeExceeded.selector);
        orderContract.fillOrder(orderId, 11e18, 0, "");

        _fill(orderId, alice, 10e18);
        assertEq(orderContract.userFill(orderId, alice), 30e18);

        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.MaxStakeExceeded.selector);
        orderContract.fillOrder(orderId, 1, 0, "");

        // Another filler still has their own quota.
        _fill(orderId, bob, 30e18);
        assertEq(orderContract.userFill(orderId, bob), 30e18);
    }

    function test_FillOrder_FillTooSmallWhenMatchedSliceRoundsToZero() public {
        IOpenBetOrder.CreateOrderParams memory params = _defaultParams();
        params.totalMakerStake = 1;
        params.totalTakerStake = 1000;
        uint256 orderId = _createOrder(params);

        uint256 aliceBefore = token.balanceOf(alice);
        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.FillTooSmall.selector);
        orderContract.fillOrder(orderId, 1, 0, "");

        assertEq(token.balanceOf(alice), aliceBefore);
        BetTypes.Order memory order = orderContract.getOrder(orderId);
        assertEq(order.filledTakerStake, 0);
        assertEq(order.matchedMakerStake, 0);
        assertEq(order.fillerCount, 0);
    }

    function test_FillOrder_GateInviteEOAAndERC1271() public {
        IOpenBetOrder.CreateOrderParams memory params = _defaultParams();
        params.gateSigner = gateSigner;
        uint256 orderId = _createOrder(params);

        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = orderContract.hashOrderInvite(orderId, alice, deadline);

        // Signature from a non-gate signer is rejected.
        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.InvalidInviteSignature.selector);
        orderContract.fillOrder(orderId, 10e18, deadline, _sign(MAKER_PK, digest));

        // Expired invite is rejected.
        bytes memory validSig = _sign(GATE_PK, digest);
        vm.warp(deadline + 1);
        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.InviteExpired.selector);
        orderContract.fillOrder(orderId, 10e18, deadline, validSig);

        // Valid EOA invite succeeds.
        uint256 deadline2 = block.timestamp + 1 hours;
        bytes32 digest2 = orderContract.hashOrderInvite(orderId, alice, deadline2);
        vm.prank(alice);
        orderContract.fillOrder(orderId, 10e18, deadline2, _sign(GATE_PK, digest2));
        assertEq(orderContract.userFill(orderId, alice), 10e18);

        // ERC-1271 gate signer works with the same invite flow.
        MockERC1271Wallet wallet = new MockERC1271Wallet(vm.addr(OWNER_PK));
        IOpenBetOrder.CreateOrderParams memory walletParams = _defaultParams();
        walletParams.gateSigner = address(wallet);
        uint256 walletOrderId = _createOrder(walletParams);

        uint256 deadline3 = block.timestamp + 1 hours;
        bytes memory walletSig = _sign(OWNER_PK, orderContract.hashOrderInvite(walletOrderId, bob, deadline3));
        vm.prank(bob);
        orderContract.fillOrder(walletOrderId, 5e18, deadline3, walletSig);
        assertEq(orderContract.userFill(walletOrderId, bob), 5e18);
    }

    function test_FillOrder_RejectsFeeOnTransferToken() public {
        MockFeeOnTransferERC20 feeToken = new MockFeeOnTransferERC20("Fee Token", "FEE", 0);
        OpenBetOrder feeOrder = new OpenBetOrder(address(wethToken), address(token), address(feeToken), address(0));
        feeToken.mint(maker, 100e18);
        feeToken.mint(alice, 100e18);
        vm.prank(maker);
        feeToken.approve(address(feeOrder), type(uint256).max);
        vm.prank(alice);
        feeToken.approve(address(feeOrder), type(uint256).max);

        IOpenBetOrder.CreateOrderParams memory params = _defaultParams();
        params.token = address(feeToken);
        vm.prank(maker);
        uint256 orderId = feeOrder.createOrder(params);

        feeToken.setFeeBps(100);
        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.UnsupportedTokenTransfer.selector);
        feeOrder.fillOrder(orderId, 10e18, 0, "");

        BetTypes.Order memory order = feeOrder.getOrder(orderId);
        assertEq(order.filledTakerStake, 0);
        assertEq(order.matchedMakerStake, 0);
    }

    // -------------------------------------------------------------------------
    // Zero-dust additive math and conservation
    // -------------------------------------------------------------------------

    function test_AdditiveMatchedMakerSlicesAndConservationAllOutcomes() public {
        // totalMaker=10, totalTaker=3 => each fill of 1 matches floor(1*10/3)=3, total matched=9.
        for (uint8 outcome = 0; outcome <= 2; ++outcome) {
            fillCloseTime = uint64(block.timestamp) + 1 days;
            expiry = fillCloseTime + 1 days;
            resolveDeadline = expiry + 1 days;
            uint256 orderId = _createTinyOrder(outcome);
            assertEq(orderContract.userFill(orderId, alice), 1);
            assertEq(orderContract.userMatchedMaker(orderId, alice), 3);
            assertEq(orderContract.userFill(orderId, bob), 1);
            assertEq(orderContract.userMatchedMaker(orderId, bob), 3);
            assertEq(orderContract.userFill(orderId, charlie), 1);
            assertEq(orderContract.userMatchedMaker(orderId, charlie), 3);

            BetTypes.Order memory order = orderContract.getOrder(orderId);
            assertEq(order.filledTakerStake, 3);
            assertEq(order.matchedMakerStake, 9);

            vm.warp(fillCloseTime);
            resolver.setOutcome(outcome);
            orderContract.resolve(orderId, "");

            uint256 aliceBefore = token.balanceOf(alice);
            uint256 bobBefore = token.balanceOf(bob);
            uint256 charlieBefore = token.balanceOf(charlie);
            uint256 makerBefore = token.balanceOf(maker);

            if (outcome == 0) {
                vm.prank(alice);
                orderContract.claim(orderId, alice);
                vm.prank(bob);
                orderContract.claim(orderId, bob);
                vm.prank(charlie);
                orderContract.claim(orderId, charlie);
                vm.prank(maker);
                orderContract.claim(orderId, maker);

                assertEq(token.balanceOf(alice) - aliceBefore, 1);
                assertEq(token.balanceOf(bob) - bobBefore, 1);
                assertEq(token.balanceOf(charlie) - charlieBefore, 1);
                assertEq(token.balanceOf(maker) - makerBefore, 10);
            } else if (outcome == 1) {
                vm.prank(maker);
                orderContract.claim(orderId, maker);
                assertEq(token.balanceOf(maker) - makerBefore, 13);

                vm.prank(alice);
                vm.expectRevert(IOpenBetOrder.NothingToClaim.selector);
                orderContract.claim(orderId, alice);
            } else {
                vm.prank(alice);
                orderContract.claim(orderId, alice);
                vm.prank(bob);
                orderContract.claim(orderId, bob);
                vm.prank(charlie);
                orderContract.claim(orderId, charlie);
                vm.prank(maker);
                orderContract.claim(orderId, maker);

                // Takers win: each filler receives 1 + 3 = 4, maker receives the 1 unmatched unit.
                assertEq(token.balanceOf(alice) - aliceBefore, 4);
                assertEq(token.balanceOf(bob) - bobBefore, 4);
                assertEq(token.balanceOf(charlie) - charlieBefore, 4);
                assertEq(token.balanceOf(maker) - makerBefore, 1);
            }

            assertEq(token.balanceOf(address(orderContract)), 0);
        }
    }

    function _createTinyOrder(uint8 outcome) internal returns (uint256 orderId) {
        // Reset balances between loop iterations by minting exact deposits for the next tiny order.
        IOpenBetOrder.CreateOrderParams memory params = _defaultParams();
        params.totalMakerStake = 10;
        params.totalTakerStake = 3;
        params.termsHash = keccak256(abi.encode("tiny", outcome));
        orderId = _createOrder(params);
        _fill(orderId, alice, 1);
        _fill(orderId, bob, 1);
        _fill(orderId, charlie, 1);
    }

    // -------------------------------------------------------------------------
    // Cancel, void unmatched, withdraw unmatched
    // -------------------------------------------------------------------------

    function test_CancelOrder() public {
        uint256 orderId = _createDefaultOrder();

        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.UnauthorizedCaller.selector);
        orderContract.cancelOrder(orderId, recipient);

        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.ZeroAddress.selector);
        orderContract.cancelOrder(orderId, address(0));

        uint256 makerBefore = token.balanceOf(maker);
        vm.prank(maker);
        orderContract.cancelOrder(orderId, recipient);
        assertEq(token.balanceOf(recipient), 100e18);
        assertEq(uint8(orderContract.getOrder(orderId).status), uint8(BetTypes.OrderStatus.CANCELLED));
        assertEq(token.balanceOf(address(orderContract)), 0);
        assertFalse(orderContract.hasStake(orderId, maker));
        assertEq(token.balanceOf(maker), makerBefore);

        vm.prank(maker);
        vm.expectRevert(_invalidStatusData(BetTypes.OrderStatus.OPEN, BetTypes.OrderStatus.CANCELLED));
        orderContract.cancelOrder(orderId, recipient);

        vm.prank(alice);
        vm.expectRevert(_invalidStatusData(BetTypes.OrderStatus.OPEN, BetTypes.OrderStatus.CANCELLED));
        orderContract.fillOrder(orderId, 1e18, 0, "");
    }

    function test_CancelOrder_RejectsFilledOrder() public {
        uint256 orderId = _createDefaultOrder();
        _fill(orderId, alice, 10e18);

        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.OrderAlreadyFilled.selector);
        orderContract.cancelOrder(orderId, recipient);
    }

    function test_VoidUnmatchedOrder() public {
        uint256 orderId = _createDefaultOrder();

        vm.expectRevert(IOpenBetOrder.FillingNotClosed.selector);
        orderContract.voidUnmatchedOrder(orderId);

        vm.warp(fillCloseTime);
        orderContract.voidUnmatchedOrder(orderId);

        BetTypes.Order memory order = orderContract.getOrder(orderId);
        assertEq(uint8(order.status), uint8(BetTypes.OrderStatus.RESOLVED));
        assertEq(order.finalOutcome, BetTypes.OUTCOME_VOID);

        uint256 makerBefore = token.balanceOf(maker);
        vm.prank(maker);
        orderContract.claim(orderId, maker);
        assertEq(token.balanceOf(maker) - makerBefore, 100e18);
        assertEq(token.balanceOf(address(orderContract)), 0);

        vm.expectRevert(_invalidStatusData(BetTypes.OrderStatus.OPEN, BetTypes.OrderStatus.RESOLVED));
        orderContract.voidUnmatchedOrder(orderId);
    }

    function test_VoidUnmatchedOrder_RejectsFilledOrder() public {
        uint256 orderId = _createDefaultOrder();
        _fill(orderId, alice, 10e18);
        vm.warp(fillCloseTime);

        vm.expectRevert(IOpenBetOrder.OrderNotUnmatched.selector);
        orderContract.voidUnmatchedOrder(orderId);
    }

    function test_WithdrawUnmatched_BeforeCloseOnlyWhenFullyFilled() public {
        uint256 partialOrder = _createDefaultOrder();
        _fill(partialOrder, alice, 10e18);

        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.FillingNotClosed.selector);
        orderContract.withdrawUnmatched(partialOrder, recipient);

        // Fully filled before close with rounding dust: totalMaker=10, totalTaker=3, three 1-unit fills
        // produce matchedMakerStake=9, leaving 1 unit of unmatched maker stake withdrawable early.
        IOpenBetOrder.CreateOrderParams memory dustParams = _defaultParams();
        dustParams.totalMakerStake = 10;
        dustParams.totalTakerStake = 3;
        uint256 fullOrder = _createOrder(dustParams);
        _fill(fullOrder, alice, 1);
        _fill(fullOrder, bob, 1);
        _fill(fullOrder, charlie, 1);

        vm.prank(maker);
        orderContract.withdrawUnmatched(fullOrder, recipient);
        assertEq(token.balanceOf(recipient), 1);
        assertTrue(orderContract.getOrder(fullOrder).unmatchedWithdrawn);
    }

    function test_WithdrawUnmatched_ValidationsAndClaimsAfterWithdrawal() public {
        uint256 orderId = _createDefaultOrder();

        vm.warp(fillCloseTime);
        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.OrderNotPartiallyFilled.selector);
        orderContract.withdrawUnmatched(orderId, recipient);

        vm.warp(uint64(block.timestamp) - 1);
        _fill(orderId, alice, 10e18);
        vm.warp(fillCloseTime);

        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.UnauthorizedCaller.selector);
        orderContract.withdrawUnmatched(orderId, recipient);

        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.ZeroAddress.selector);
        orderContract.withdrawUnmatched(orderId, address(0));

        // matchedMakerStake = 25e18, unmatched = 75e18.
        vm.prank(maker);
        orderContract.withdrawUnmatched(orderId, recipient);
        assertEq(token.balanceOf(recipient), 75e18);
        assertTrue(orderContract.getOrder(orderId).unmatchedWithdrawn);

        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.AlreadyClaimed.selector);
        orderContract.withdrawUnmatched(orderId, recipient);

        // TAKERS_WIN: maker already withdrew the unmatched remainder, so nothing remains for maker.
        resolver.setOutcome(BetTypes.OUTCOME_TAKER_WINS);
        orderContract.resolve(orderId, "");
        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.NothingToClaim.selector);
        orderContract.claim(orderId, maker);

        vm.prank(alice);
        orderContract.claim(orderId, alice);
        assertEq(token.balanceOf(alice), INITIAL_BALANCE - 10e18 + 35e18);
        assertEq(token.balanceOf(address(orderContract)), 0);
    }

    function test_WithdrawUnmatched_ThenVoidAndMakerWinsClaims() public {
        // VOID after unmatched withdrawal returns only the matched maker share.
        uint256 voidOrder = _createDefaultOrder();
        _fill(voidOrder, alice, 10e18);
        vm.warp(fillCloseTime);
        vm.prank(maker);
        orderContract.withdrawUnmatched(voidOrder, recipient);

        resolver.setOutcome(BetTypes.OUTCOME_VOID);
        orderContract.resolve(voidOrder, "");
        uint256 makerBefore = token.balanceOf(maker);
        vm.prank(maker);
        orderContract.claim(voidOrder, maker);
        assertEq(token.balanceOf(maker) - makerBefore, 25e18);
        vm.prank(alice);
        orderContract.claim(voidOrder, alice);
        assertEq(token.balanceOf(address(orderContract)), 0);

        // MAKER_WINS after unmatched withdrawal returns matched share plus the filled taker stake.
        fillCloseTime = uint64(block.timestamp) + 1 days;
        expiry = fillCloseTime + 1 days;
        resolveDeadline = expiry + 1 days;
        uint256 winOrder = _createDefaultOrder();
        _fill(winOrder, bob, 20e18);
        vm.warp(fillCloseTime);
        vm.prank(maker);
        orderContract.withdrawUnmatched(winOrder, recipient);

        resolver.setOutcome(BetTypes.OUTCOME_MAKER_WINS);
        orderContract.resolve(winOrder, "");
        makerBefore = token.balanceOf(maker);
        vm.prank(maker);
        orderContract.claim(winOrder, maker);
        assertEq(token.balanceOf(maker) - makerBefore, 50e18 + 20e18);
        assertEq(token.balanceOf(address(orderContract)), 0);
    }

    // -------------------------------------------------------------------------
    // Resolution and timeout void
    // -------------------------------------------------------------------------

    function test_Resolve_ValidationsAndContextForwarding() public {
        IOpenBetOrder.CreateOrderParams memory params = _defaultParams();
        params.resolverData = hex"112233";
        uint256 orderId = _createOrder(params);

        uint256 filledOrder = _createDefaultOrder();
        _fill(filledOrder, alice, 10e18);

        // Strict resolver asserts exact config and ResolveContext forwarding.
        bytes32 dataHash = keccak256(hex"445566");
        StrictOrderResolver strict = new StrictOrderResolver(
            address(orderContract),
            orderContract.nextOrderId(),
            2,
            fillCloseTime,
            expiry,
            resolveDeadline,
            dataHash,
            keccak256(hex"aabbcc"),
            BetTypes.OUTCOME_TAKER_WINS
        );
        IOpenBetOrder.CreateOrderParams memory strictParams = _defaultParams();
        strictParams.resolver = address(strict);
        strictParams.resolverData = hex"445566";
        uint256 strictOrderId = _createOrder(strictParams);
        _fill(strictOrderId, bob, 10e18);

        vm.expectRevert(IOpenBetOrder.FillingNotClosed.selector);
        orderContract.resolve(filledOrder, "");

        vm.warp(fillCloseTime);
        vm.expectRevert(IOpenBetOrder.OrderUnmatched.selector);
        orderContract.resolve(orderId, "");

        vm.expectEmit(true, true, true, true, address(orderContract));
        emit IOpenBetOrder.OrderResolved(strictOrderId, BetTypes.OUTCOME_TAKER_WINS, 1);
        orderContract.resolve(strictOrderId, hex"aabbcc");
        assertEq(orderContract.getOrder(strictOrderId).finalOutcome, BetTypes.OUTCOME_TAKER_WINS);
        assertEq(uint8(orderContract.getOrder(strictOrderId).status), uint8(BetTypes.OrderStatus.RESOLVED));

        vm.expectRevert(_invalidStatusData(BetTypes.OrderStatus.OPEN, BetTypes.OrderStatus.RESOLVED));
        orderContract.resolve(strictOrderId, hex"aabbcc");

        vm.warp(resolveDeadline + 1);
        vm.expectRevert(IOpenBetOrder.ResolveDeadlinePassed.selector);
        orderContract.resolve(filledOrder, "");
    }

    function test_Resolve_RejectsOutOfRangeOutcome() public {
        uint256 orderId = _createDefaultOrder();
        _fill(orderId, alice, 10e18);
        vm.warp(fillCloseTime);
        resolver.setOutcome(3);

        vm.expectRevert(IOpenBetOrder.InvalidOutcome.selector);
        orderContract.resolve(orderId, "");
    }

    function test_TriggerTimeoutVoid() public {
        uint256 orderId = _createDefaultOrder();
        _fill(orderId, alice, 10e18);

        vm.expectRevert(IOpenBetOrder.ResolveDeadlineNotReached.selector);
        orderContract.triggerTimeoutVoid(orderId);

        vm.warp(resolveDeadline);
        vm.expectRevert(IOpenBetOrder.ResolveDeadlineNotReached.selector);
        orderContract.triggerTimeoutVoid(orderId);

        vm.warp(resolveDeadline + 1);
        orderContract.triggerTimeoutVoid(orderId);
        assertEq(orderContract.getOrder(orderId).finalOutcome, BetTypes.OUTCOME_VOID);
        assertEq(uint8(orderContract.getOrder(orderId).status), uint8(BetTypes.OrderStatus.RESOLVED));

        uint256 makerBefore = token.balanceOf(maker);
        vm.prank(maker);
        orderContract.claim(orderId, maker);
        assertEq(token.balanceOf(maker) - makerBefore, 100e18);
        vm.prank(alice);
        orderContract.claim(orderId, alice);
        assertEq(token.balanceOf(alice), INITIAL_BALANCE);
        assertEq(token.balanceOf(address(orderContract)), 0);
    }

    // -------------------------------------------------------------------------
    // Claims and views
    // -------------------------------------------------------------------------

    function test_Claim_ValidationsAndCustomRecipient() public {
        uint256 orderId = _createDefaultOrder();
        _fill(orderId, alice, 10e18);

        vm.prank(maker);
        vm.expectRevert(_invalidStatusData(BetTypes.OrderStatus.RESOLVED, BetTypes.OrderStatus.OPEN));
        orderContract.claim(orderId, recipient);

        vm.warp(fillCloseTime);
        resolver.setOutcome(BetTypes.OUTCOME_MAKER_WINS);
        orderContract.resolve(orderId, "");

        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.ZeroAddress.selector);
        orderContract.claim(orderId, address(0));

        vm.expectEmit(true, true, true, true, address(orderContract));
        emit IOpenBetOrder.OrderClaimed(orderId, maker, recipient, 110e18);
        vm.prank(maker);
        orderContract.claim(orderId, recipient);
        assertEq(token.balanceOf(recipient), 110e18);
        assertTrue(orderContract.claimed(orderId, maker));

        vm.prank(maker);
        vm.expectRevert(IOpenBetOrder.AlreadyClaimed.selector);
        orderContract.claim(orderId, recipient);

        vm.prank(makeAddr("stranger"));
        vm.expectRevert(IOpenBetOrder.NothingToClaim.selector);
        orderContract.claim(orderId, recipient);
    }

    function test_HasStakeLifecycle() public {
        assertFalse(orderContract.hasStake(1, address(0)));
        assertFalse(orderContract.hasStake(1, maker));

        uint256 orderId = _createDefaultOrder();
        assertTrue(orderContract.hasStake(orderId, maker));
        assertFalse(orderContract.hasStake(orderId, alice));

        _fill(orderId, alice, 10e18);
        assertTrue(orderContract.hasStake(orderId, alice));
        assertFalse(orderContract.hasStake(orderId, bob));

        vm.warp(fillCloseTime);
        resolver.setOutcome(BetTypes.OUTCOME_VOID);
        orderContract.resolve(orderId, "");
        assertTrue(orderContract.hasStake(orderId, maker));
        assertTrue(orderContract.hasStake(orderId, alice));

        fillCloseTime = uint64(block.timestamp) + 1 days;
        expiry = fillCloseTime + 1 days;
        resolveDeadline = expiry + 1 days;
        uint256 cancelledOrder = _createDefaultOrder();
        vm.prank(maker);
        orderContract.cancelOrder(cancelledOrder, recipient);
        assertFalse(orderContract.hasStake(cancelledOrder, maker));
    }

    // -------------------------------------------------------------------------
    // Router-gated entrypoints
    // -------------------------------------------------------------------------

    function test_FromRouterGatingAndAttribution() public {
        // TRUSTED_ROUTER == address(0) disables every *FromRouter entrypoint.
        IOpenBetOrder.CreateOrderParams memory params = _defaultParams();
        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.UnauthorizedCaller.selector);
        orderContract.createOrderFromRouter(maker, params);

        // Order with the test contract as trusted router.
        OpenBetOrder routed = new OpenBetOrder(address(wethToken), address(token), address(usdtToken), address(this));
        token.mint(address(this), INITIAL_BALANCE);
        token.approve(address(routed), type(uint256).max);

        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.UnauthorizedCaller.selector);
        routed.createOrderFromRouter(maker, params);

        uint256 orderId = routed.createOrderFromRouter(maker, params);
        assertEq(routed.getOrder(orderId).maker, maker);
        assertEq(token.balanceOf(address(routed)), 100e18);

        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.UnauthorizedCaller.selector);
        routed.fillOrderFromRouter(alice, orderId, 10e18, 0, "");

        routed.fillOrderFromRouter(alice, orderId, 10e18, 0, "");
        assertEq(routed.userFill(orderId, alice), 10e18);
        assertEq(routed.userMatchedMaker(orderId, alice), 25e18);
        assertEq(token.balanceOf(address(this)), INITIAL_BALANCE - 110e18);

        // cancelOrderFromRouter on an unfilled order.
        uint256 cancelId = routed.createOrderFromRouter(maker, params);
        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.UnauthorizedCaller.selector);
        routed.cancelOrderFromRouter(maker, cancelId, recipient);
        routed.cancelOrderFromRouter(maker, cancelId, recipient);
        assertEq(token.balanceOf(recipient), 100e18);

        // withdrawUnmatchedFromRouter on the partially filled order.
        vm.warp(fillCloseTime);
        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.UnauthorizedCaller.selector);
        routed.withdrawUnmatchedFromRouter(maker, orderId, recipient);
        routed.withdrawUnmatchedFromRouter(maker, orderId, recipient);
        assertEq(token.balanceOf(recipient), 175e18);

        // claimFromRouter resolves attribution to the maker.
        resolver.setOutcome(BetTypes.OUTCOME_MAKER_WINS);
        routed.resolve(orderId, "");
        vm.prank(alice);
        vm.expectRevert(IOpenBetOrder.UnauthorizedCaller.selector);
        routed.claimFromRouter(maker, orderId, recipient);
        routed.claimFromRouter(maker, orderId, recipient);
        assertEq(token.balanceOf(recipient), 175e18 + 25e18 + 10e18);
        assertTrue(routed.claimed(orderId, maker));
        assertEq(token.balanceOf(address(routed)), 0);

        // claimFromRouter can also settle a filler account.
        fillCloseTime = uint64(block.timestamp) + 1 days;
        expiry = fillCloseTime + 1 days;
        resolveDeadline = expiry + 1 days;
        params.fillCloseTime = fillCloseTime;
        params.expiry = expiry;
        params.resolveDeadline = resolveDeadline;
        uint256 fillerOrder = routed.createOrderFromRouter(maker, params);
        routed.fillOrderFromRouter(alice, fillerOrder, 40e18, 0, "");
        vm.warp(fillCloseTime);
        resolver.setOutcome(BetTypes.OUTCOME_TAKER_WINS);
        routed.resolve(fillerOrder, "");
        uint256 recipientBefore = token.balanceOf(recipient);
        routed.claimFromRouter(alice, fillerOrder, recipient);
        assertEq(token.balanceOf(recipient) - recipientBefore, 40e18 + 100e18);
    }

    // -------------------------------------------------------------------------
    // Fuzz: additive per-fill matching and zero-dust conservation
    // -------------------------------------------------------------------------

    function testFuzz_AdditiveMatchedMakerAndZeroDustConservation(OrderFuzzInput memory input) public {
        uint256 totalMaker = bound(input.totalMakerStake, 1, 1e24);
        uint256 totalTaker = bound(input.totalTakerStake, 1, 1e24);

        IOpenBetOrder.CreateOrderParams memory params = _defaultParams();
        params.totalMakerStake = totalMaker;
        params.totalTakerStake = totalTaker;
        params.fillCloseTime = uint64(block.timestamp) + 1 hours;
        params.expiry = params.fillCloseTime + 1 hours;
        params.resolveDeadline = params.expiry + 2 hours;
        uint256 orderId = _createOrder(params);

        _fuzzFillLoop(orderId, totalMaker, totalTaker, input);
        _assertFuzzSettlement(orderId, totalMaker, input.outcome);
    }

    function _fuzzFillLoop(uint256 orderId, uint256 totalMaker, uint256 totalTaker, OrderFuzzInput memory input)
        internal
    {
        address[4] memory fillers = [alice, bob, charlie, dave];
        uint256 minAmountForSlice = (totalTaker + totalMaker - 1) / totalMaker;

        for (uint256 i = 0; i < 4; ++i) {
            BetTypes.Order memory current = orderContract.getOrder(orderId);
            uint256 remaining = current.totalTakerStake - current.filledTakerStake;
            if (remaining == 0 || minAmountForSlice > remaining) continue;

            uint256 amount = bound(input.fillAmounts[i], minAmountForSlice, remaining);
            address filler = fillers[uint256(input.fillers[i]) % 4];

            uint256 expectedSlice = Math.mulDiv(amount, totalMaker, totalTaker);
            token.mint(filler, amount);
            vm.prank(filler);
            orderContract.fillOrder(orderId, amount, 0, "");

            BetTypes.Order memory updated = orderContract.getOrder(orderId);
            assertEq(updated.filledTakerStake, current.filledTakerStake + amount);
            assertEq(updated.matchedMakerStake, current.matchedMakerStake + expectedSlice);
            assertLe(updated.filledTakerStake, totalTaker);
            assertLe(updated.matchedMakerStake, totalMaker);
        }

        BetTypes.Order memory filled = orderContract.getOrder(orderId);
        uint256 sumFills;
        uint256 sumMatches;
        for (uint256 i = 0; i < 4; ++i) {
            sumFills += orderContract.userFill(orderId, fillers[i]);
            sumMatches += orderContract.userMatchedMaker(orderId, fillers[i]);
        }
        assertEq(sumFills, filled.filledTakerStake);
        assertEq(sumMatches, filled.matchedMakerStake);
    }

    function _assertFuzzSettlement(uint256 orderId, uint256 totalMaker, uint8 outcomeSeed) internal {
        address[4] memory fillers = [alice, bob, charlie, dave];
        BetTypes.Order memory filled = orderContract.getOrder(orderId);

        vm.warp(filled.fillCloseTime);
        uint8 outcome = uint8(outcomeSeed % 3);
        resolver.setOutcome(outcome);
        orderContract.resolve(orderId, "");

        uint256 deposited = totalMaker + filled.filledTakerStake;
        assertEq(token.balanceOf(address(orderContract)), deposited);

        uint256 expectedMakerPayout;
        if (outcome == 0) {
            expectedMakerPayout = totalMaker;
        } else if (outcome == 1) {
            expectedMakerPayout = totalMaker + filled.filledTakerStake;
        } else {
            expectedMakerPayout = totalMaker - filled.matchedMakerStake;
        }

        uint256 totalExpectedPayout = expectedMakerPayout;
        if (expectedMakerPayout > 0) {
            uint256 beforeBal = token.balanceOf(recipient);
            vm.prank(maker);
            orderContract.claim(orderId, recipient);
            assertEq(token.balanceOf(recipient) - beforeBal, expectedMakerPayout);
        } else {
            vm.prank(maker);
            vm.expectRevert(IOpenBetOrder.NothingToClaim.selector);
            orderContract.claim(orderId, recipient);
        }

        for (uint256 i = 0; i < 4; ++i) {
            address filler = fillers[i];
            uint256 u = orderContract.userFill(orderId, filler);
            if (u == 0) continue;

            uint256 expectedFiller;
            if (outcome == 0) {
                expectedFiller = u;
            } else if (outcome == 2) {
                expectedFiller = u + orderContract.userMatchedMaker(orderId, filler);
            }
            totalExpectedPayout += expectedFiller;

            if (expectedFiller > 0) {
                uint256 beforeBal = token.balanceOf(recipient);
                vm.prank(filler);
                orderContract.claim(orderId, recipient);
                assertEq(token.balanceOf(recipient) - beforeBal, expectedFiller);
            } else {
                vm.prank(filler);
                vm.expectRevert(IOpenBetOrder.NothingToClaim.selector);
                orderContract.claim(orderId, recipient);
            }
        }

        assertEq(totalExpectedPayout, deposited);
        assertEq(token.balanceOf(address(orderContract)), 0);
    }
}

// -----------------------------------------------------------------------------
// Strict resolver used to assert exact config/context forwarding
// -----------------------------------------------------------------------------

contract StrictOrderResolver is IResolver {
    error ConfigMismatch();
    error ContextMismatch();

    bytes32 private immutable _expectedConfigHash;
    bytes32 private immutable _expectedDataHash;
    bytes32 private immutable _expectedCtxHash;
    bytes32 private immutable _expectedProofHash;
    uint8 private immutable _outcome;

    constructor(
        address expectedCore,
        uint256 expectedMarketId,
        uint8 expectedNumOutcomes,
        uint64 expectedObservationStart,
        uint64 expectedExpiry,
        uint64 expectedResolveDeadline,
        bytes32 expectedDataHash,
        bytes32 expectedProofHash,
        uint8 outcome_
    ) {
        _expectedConfigHash = keccak256(abi.encode(expectedNumOutcomes, expectedExpiry, expectedResolveDeadline));
        _expectedDataHash = expectedDataHash;
        _expectedCtxHash = keccak256(
            abi.encode(
                expectedCore,
                expectedMarketId,
                expectedNumOutcomes,
                expectedObservationStart,
                expectedExpiry,
                expectedResolveDeadline
            )
        );
        _expectedProofHash = expectedProofHash;
        _outcome = outcome_;
    }

    function validateConfig(uint8 numOutcomes, uint64 expiry, uint64 resolveDeadline, bytes calldata resolverData)
        external
        view
        override
    {
        if (
            keccak256(abi.encode(numOutcomes, expiry, resolveDeadline)) != _expectedConfigHash
                || keccak256(resolverData) != _expectedDataHash
        ) revert ConfigMismatch();
    }

    function verifyResolution(BetTypes.ResolveContext calldata ctx, bytes calldata resolverData, bytes calldata proof)
        external
        view
        override
        returns (uint8)
    {
        bytes32 ctxHash = keccak256(
            abi.encode(ctx.core, ctx.marketId, ctx.numOutcomes, ctx.observationStart, ctx.expiry, ctx.resolveDeadline)
        );
        if (
            ctxHash != _expectedCtxHash || keccak256(resolverData) != _expectedDataHash
                || keccak256(proof) != _expectedProofHash
        ) revert ContextMismatch();
        return _outcome;
    }
}
