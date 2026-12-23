// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";

import {BetTypes} from "../src/libraries/BetTypes.sol";
import {IOpenBetCore} from "../src/interfaces/IOpenBetCore.sol";
import {IResolver} from "../src/interfaces/IResolver.sol";
import {OpenBetCore} from "../src/OpenBetCore.sol";
import {ChainlinkPriceResolver} from "../src/resolvers/ChainlinkPriceResolver.sol";
import {LocalDevWETH9} from "../script/LocalDevMocks.sol";
import {MockAggregatorV3} from "./mocks/MockAggregatorV3.sol";
import {MockERC1271Wallet} from "./mocks/MockERC1271Wallet.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockFeeOnTransferERC20} from "./mocks/MockFeeOnTransferERC20.sol";
import {MockResolver} from "./mocks/MockResolver.sol";

contract OpenBetCoreTest is Test {
    uint256 internal constant MAKER_PK = 0xA11CE;
    uint256 internal constant TAKER_PK = 0xB0B;
    uint256 internal constant INITIAL_BALANCE = 1e27;
    uint256 internal constant MAKER_STAKE = 100e18;
    uint256 internal constant TAKER_STAKE = 250e18;

    bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant MUTUAL_RESOLVE_TYPEHASH =
        keccak256("MutualResolve(uint256 betId,uint8 outcome,uint256 deadline)");

    OpenBetCore internal core;
    LocalDevWETH9 internal wethToken;
    MockERC20 internal token;
    MockERC20 internal usdtToken;
    MockResolver internal resolver;

    address internal maker;
    address internal taker;
    address internal charlie;
    address internal customRecipient;
    address internal otherRecipient;

    uint64 internal acceptDeadline;
    uint64 internal expiry;
    uint64 internal resolveDeadline;

    function setUp() public {
        wethToken = new LocalDevWETH9();
        token = new MockERC20("Mock Token", "MOCK");
        usdtToken = new MockERC20("Mock USDT", "USDT");
        core = new OpenBetCore(address(wethToken), address(token), address(usdtToken), address(0));
        resolver = new MockResolver();

        maker = vm.addr(MAKER_PK);
        taker = vm.addr(TAKER_PK);
        charlie = makeAddr("charlie");
        customRecipient = makeAddr("customRecipient");
        otherRecipient = makeAddr("otherRecipient");

        uint64 nowTs = uint64(block.timestamp);
        acceptDeadline = nowTs + 1 days;
        expiry = nowTs + 2 days;
        resolveDeadline = nowTs + 3 days;

        token.mint(maker, INITIAL_BALANCE);
        token.mint(taker, INITIAL_BALANCE);
        token.mint(charlie, INITIAL_BALANCE);
        _approve(maker);
        _approve(taker);
        _approve(charlie);
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    function _approve(address account) internal {
        vm.prank(account);
        token.approve(address(core), type(uint256).max);
    }

    function _defaultParams() internal view returns (IOpenBetCore.CreateBetParams memory params) {
        params = IOpenBetCore.CreateBetParams({
            taker: address(0),
            token: address(token),
            resolver: address(resolver),
            makerStake: MAKER_STAKE,
            takerStake: TAKER_STAKE,
            acceptDeadline: acceptDeadline,
            expiry: expiry,
            resolveDeadline: resolveDeadline,
            termsHash: keccak256("core-terms"),
            resolverData: hex"deadbeef"
        });
    }

    function _createBet(IOpenBetCore.CreateBetParams memory params) internal returns (uint256 betId) {
        vm.prank(maker);
        betId = core.createBet(params);
    }

    function _createOpenBet() internal returns (uint256 betId) {
        betId = _createBet(_defaultParams());
    }

    function _createLockedBet() internal returns (uint256 betId) {
        betId = _createOpenBet();
        vm.prank(taker);
        core.acceptBet(betId);
    }

    function _sign(uint256 privateKey, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, digest);
        return abi.encodePacked(r, s, v);
    }

    function _invalidStatusData(BetTypes.BetStatus expected, BetTypes.BetStatus actual)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodeWithSelector(IOpenBetCore.InvalidStatus.selector, expected, actual);
    }

    function _expectCreateRevert(IOpenBetCore.CreateBetParams memory params, bytes memory revertData) internal {
        vm.prank(maker);
        vm.expectRevert(revertData);
        core.createBet(params);
    }

    function _acceptAndCheck(uint256 betId) internal {
        uint64 expectedLockedAt = uint64(block.timestamp);
        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetAccepted(betId, taker, expectedLockedAt);
        vm.prank(taker);
        core.acceptBet(betId);

        BetTypes.Bet memory bet = core.getBet(betId);
        assertEq(bet.taker, taker);
        assertEq(bet.lockedAt, expectedLockedAt);
        assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.LOCKED));
    }

    function _resolveAndCheck(uint256 betId, uint8 outcome) internal {
        resolver.setOutcome(outcome);
        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetResolved(betId, outcome, 1);
        core.resolve(betId, hex"01");

        BetTypes.Bet memory bet = core.getBet(betId);
        assertEq(bet.finalOutcome, outcome);
        assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.RESOLVED));
    }

    // -------------------------------------------------------------------------
    // Creation and lifecycle
    // -------------------------------------------------------------------------

    function test_CreateBet_StoresBetAndEmits() public {
        IOpenBetCore.CreateBetParams memory params = _defaultParams();
        params.taker = taker;
        uint256 makerBalanceBefore = token.balanceOf(maker);

        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetCreated(
            1,
            maker,
            taker,
            address(token),
            MAKER_STAKE,
            TAKER_STAKE,
            address(resolver),
            acceptDeadline,
            expiry,
            resolveDeadline,
            params.termsHash
        );

        uint256 betId = _createBet(params);

        assertEq(betId, 1);
        assertEq(core.nextBetId(), 2);
        assertEq(token.balanceOf(maker), makerBalanceBefore - MAKER_STAKE);
        assertEq(token.balanceOf(address(core)), MAKER_STAKE);

        BetTypes.Bet memory bet = core.getBet(betId);
        assertEq(bet.maker, maker);
        assertEq(bet.taker, taker);
        assertEq(bet.token, address(token));
        assertEq(bet.resolver, address(resolver));
        assertEq(bet.makerStake, MAKER_STAKE);
        assertEq(bet.takerStake, TAKER_STAKE);
        assertEq(bet.acceptDeadline, acceptDeadline);
        assertEq(bet.lockedAt, 0);
        assertEq(bet.expiry, expiry);
        assertEq(bet.resolveDeadline, resolveDeadline);
        assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.OPEN));
        assertEq(bet.finalOutcome, 0);
        assertEq(bet.termsHash, params.termsHash);
        assertEq(bet.resolverData, params.resolverData);
    }

    function test_FullLifecycle_MakerWins() public {
        uint256 betId = _createOpenBet();
        assertEq(token.balanceOf(address(core)), MAKER_STAKE);

        _acceptAndCheck(betId);
        assertEq(token.balanceOf(address(core)), MAKER_STAKE + TAKER_STAKE);
        assertEq(token.balanceOf(maker), INITIAL_BALANCE - MAKER_STAKE);
        assertEq(token.balanceOf(taker), INITIAL_BALANCE - TAKER_STAKE);

        _resolveAndCheck(betId, 1);

        uint256 recipientBefore = token.balanceOf(customRecipient);
        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetClaimed(betId, maker, customRecipient, MAKER_STAKE + TAKER_STAKE);
        vm.prank(maker);
        core.claim(betId, customRecipient);

        assertEq(token.balanceOf(customRecipient) - recipientBefore, MAKER_STAKE + TAKER_STAKE);
        assertEq(token.balanceOf(address(core)), 0);
        assertTrue(core.claimed(betId, maker));
        assertTrue(core.hasStake(betId, maker));
        assertTrue(core.hasStake(betId, taker));
        assertFalse(core.hasStake(betId, charlie));

        vm.prank(taker);
        vm.expectRevert(IOpenBetCore.NothingToClaim.selector);
        core.claim(betId, customRecipient);

        vm.prank(charlie);
        vm.expectRevert(IOpenBetCore.NothingToClaim.selector);
        core.claim(betId, customRecipient);
    }

    function test_FullLifecycle_TakerWins() public {
        uint256 betId = _createOpenBet();
        _acceptAndCheck(betId);
        _resolveAndCheck(betId, 2);

        uint256 recipientBefore = token.balanceOf(otherRecipient);
        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetClaimed(betId, taker, otherRecipient, MAKER_STAKE + TAKER_STAKE);
        vm.prank(taker);
        core.claim(betId, otherRecipient);

        assertEq(token.balanceOf(otherRecipient) - recipientBefore, MAKER_STAKE + TAKER_STAKE);
        assertEq(token.balanceOf(address(core)), 0);
        assertTrue(core.claimed(betId, taker));

        vm.prank(maker);
        vm.expectRevert(IOpenBetCore.NothingToClaim.selector);
        core.claim(betId, customRecipient);
    }

    function test_FullLifecycle_Void() public {
        uint256 betId = _createOpenBet();
        _acceptAndCheck(betId);
        _resolveAndCheck(betId, 0);

        uint256 makerRecipientBefore = token.balanceOf(customRecipient);
        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetClaimed(betId, maker, customRecipient, MAKER_STAKE);
        vm.prank(maker);
        core.claim(betId, customRecipient);
        assertEq(token.balanceOf(customRecipient) - makerRecipientBefore, MAKER_STAKE);

        uint256 otherRecipientBefore = token.balanceOf(otherRecipient);
        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetClaimed(betId, taker, otherRecipient, TAKER_STAKE);
        vm.prank(taker);
        core.claim(betId, otherRecipient);
        assertEq(token.balanceOf(otherRecipient) - otherRecipientBefore, TAKER_STAKE);

        assertEq(token.balanceOf(address(core)), 0);
        assertTrue(core.claimed(betId, maker));
        assertTrue(core.claimed(betId, taker));

        vm.prank(charlie);
        vm.expectRevert(IOpenBetCore.NothingToClaim.selector);
        core.claim(betId, customRecipient);
    }

    // -------------------------------------------------------------------------
    // Creation validation
    // -------------------------------------------------------------------------

    function test_CreateBet_RevertsOnZeroAddresses() public {
        IOpenBetCore.CreateBetParams memory params = _defaultParams();
        params.token = address(0);
        _expectCreateRevert(params, abi.encodeWithSelector(IOpenBetCore.ZeroAddress.selector));

        params = _defaultParams();
        params.resolver = address(0);
        _expectCreateRevert(params, abi.encodeWithSelector(IOpenBetCore.ZeroAddress.selector));

        assertEq(core.nextBetId(), 1);
    }

    function test_CreateBet_RevertsOnZeroAmounts() public {
        IOpenBetCore.CreateBetParams memory params = _defaultParams();
        params.makerStake = 0;
        _expectCreateRevert(params, abi.encodeWithSelector(IOpenBetCore.ZeroAmount.selector));

        params = _defaultParams();
        params.takerStake = 0;
        _expectCreateRevert(params, abi.encodeWithSelector(IOpenBetCore.ZeroAmount.selector));

        assertEq(core.nextBetId(), 1);
        assertEq(token.balanceOf(address(core)), 0);
    }

    function test_CreateBet_RevertsOnInvalidDeadlines() public {
        uint64 nowTs = uint64(block.timestamp);
        IOpenBetCore.CreateBetParams memory params;

        params = _defaultParams();
        params.acceptDeadline = nowTs;
        _expectCreateRevert(params, abi.encodeWithSelector(IOpenBetCore.InvalidDeadlines.selector));

        params = _defaultParams();
        params.acceptDeadline = nowTs == 0 ? 0 : nowTs - 1;
        _expectCreateRevert(params, abi.encodeWithSelector(IOpenBetCore.InvalidDeadlines.selector));

        params = _defaultParams();
        params.acceptDeadline = expiry;
        _expectCreateRevert(params, abi.encodeWithSelector(IOpenBetCore.InvalidDeadlines.selector));

        params = _defaultParams();
        params.acceptDeadline = expiry + 1;
        _expectCreateRevert(params, abi.encodeWithSelector(IOpenBetCore.InvalidDeadlines.selector));

        params = _defaultParams();
        params.expiry = resolveDeadline;
        _expectCreateRevert(params, abi.encodeWithSelector(IOpenBetCore.InvalidDeadlines.selector));

        params = _defaultParams();
        params.expiry = resolveDeadline + 1;
        _expectCreateRevert(params, abi.encodeWithSelector(IOpenBetCore.InvalidDeadlines.selector));

        assertEq(core.nextBetId(), 1);
        assertEq(token.balanceOf(address(core)), 0);
    }

    function test_CreateBet_PropagatesResolverValidateConfigRevert() public {
        resolver.setConfigShouldRevert(true);
        IOpenBetCore.CreateBetParams memory params = _defaultParams();
        _expectCreateRevert(params, abi.encodeWithSelector(MockResolver.MockResolverConfigRevert.selector));
        assertEq(core.nextBetId(), 1);
    }

    // -------------------------------------------------------------------------
    // Accept bet permissions and deadline
    // -------------------------------------------------------------------------

    function test_AcceptBet_OpenLinkAllowsAnyNonMaker() public {
        uint256 betId = _createOpenBet();
        assertEq(core.getBet(betId).taker, address(0));

        uint64 expectedLockedAt = uint64(block.timestamp);
        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetAccepted(betId, charlie, expectedLockedAt);
        vm.prank(charlie);
        core.acceptBet(betId);

        BetTypes.Bet memory bet = core.getBet(betId);
        assertEq(bet.taker, charlie);
        assertEq(bet.lockedAt, expectedLockedAt);
        assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.LOCKED));
        assertEq(token.balanceOf(address(core)), MAKER_STAKE + TAKER_STAKE);
        assertEq(token.balanceOf(charlie), INITIAL_BALANCE - TAKER_STAKE);
    }

    function test_AcceptBet_DesignatedTakerOnly() public {
        IOpenBetCore.CreateBetParams memory params = _defaultParams();
        params.taker = taker;
        uint256 betId = _createBet(params);

        assertTrue(core.hasStake(betId, maker));
        assertFalse(core.hasStake(betId, taker));

        vm.prank(charlie);
        vm.expectRevert(IOpenBetCore.UnauthorizedCaller.selector);
        core.acceptBet(betId);
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.OPEN));

        _acceptAndCheck(betId);
        assertEq(core.getBet(betId).taker, taker);
    }

    function test_AcceptBet_MakerSelfAcceptReverts() public {
        uint256 openBetId = _createOpenBet();
        vm.prank(maker);
        vm.expectRevert(IOpenBetCore.SelfBetForbidden.selector);
        core.acceptBet(openBetId);
        assertEq(uint8(core.getBet(openBetId).status), uint8(BetTypes.BetStatus.OPEN));

        // Self-designated maker must hit SelfBetForbidden before UnauthorizedCaller.
        IOpenBetCore.CreateBetParams memory params = _defaultParams();
        params.taker = maker;
        uint256 selfBetId = _createBet(params);
        vm.prank(maker);
        vm.expectRevert(IOpenBetCore.SelfBetForbidden.selector);
        core.acceptBet(selfBetId);

        // Nobody else can accept a bet designated to the maker.
        vm.prank(charlie);
        vm.expectRevert(IOpenBetCore.UnauthorizedCaller.selector);
        core.acceptBet(selfBetId);
    }

    function test_AcceptBet_SucceedsAtExactDeadline() public {
        uint256 betId = _createOpenBet();
        vm.warp(acceptDeadline);

        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetAccepted(betId, taker, acceptDeadline);
        vm.prank(taker);
        core.acceptBet(betId);

        assertEq(core.getBet(betId).lockedAt, acceptDeadline);
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.LOCKED));
    }

    function test_AcceptBet_RevertsAfterDeadline() public {
        uint256 betId = _createOpenBet();
        vm.warp(uint256(acceptDeadline) + 1);

        vm.prank(taker);
        vm.expectRevert(IOpenBetCore.AcceptDeadlinePassed.selector);
        core.acceptBet(betId);

        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.OPEN));
        assertEq(token.balanceOf(address(core)), MAKER_STAKE);
    }

    function test_AcceptBet_RevertsOnInvalidStatus() public {
        uint256 betId = _createLockedBet();
        vm.prank(charlie);
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.OPEN, BetTypes.BetStatus.LOCKED));
        core.acceptBet(betId);

        vm.prank(taker);
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.OPEN, BetTypes.BetStatus.NONE));
        core.acceptBet(999);
    }

    // -------------------------------------------------------------------------
    // Cancel bet
    // -------------------------------------------------------------------------

    function test_CancelBet_BeforeAcceptDeadlineRefundsCustomRecipient() public {
        uint256 betId = _createOpenBet();
        uint256 makerBalanceBefore = token.balanceOf(maker);
        uint256 recipientBefore = token.balanceOf(customRecipient);

        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetCancelled(betId, maker, customRecipient, MAKER_STAKE);
        vm.prank(maker);
        core.cancelBet(betId, customRecipient);

        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.CANCELLED));
        assertEq(token.balanceOf(customRecipient) - recipientBefore, MAKER_STAKE);
        assertEq(token.balanceOf(maker), makerBalanceBefore);
        assertEq(token.balanceOf(address(core)), 0);
        assertFalse(core.hasStake(betId, maker));
        assertFalse(core.hasStake(betId, taker));
    }

    function test_CancelBet_AfterAcceptDeadlineStillRefunds() public {
        uint256 betId = _createOpenBet();
        vm.warp(uint256(acceptDeadline) + 1 hours);

        uint256 recipientBefore = token.balanceOf(otherRecipient);
        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetCancelled(betId, maker, otherRecipient, MAKER_STAKE);
        vm.prank(maker);
        core.cancelBet(betId, otherRecipient);

        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.CANCELLED));
        assertEq(token.balanceOf(otherRecipient) - recipientBefore, MAKER_STAKE);
        assertEq(token.balanceOf(address(core)), 0);
    }

    function test_CancelBet_RevertsForNonMakerAndZeroRecipient() public {
        uint256 betId = _createOpenBet();

        vm.prank(charlie);
        vm.expectRevert(IOpenBetCore.UnauthorizedCaller.selector);
        core.cancelBet(betId, customRecipient);

        vm.prank(maker);
        vm.expectRevert(IOpenBetCore.ZeroAddress.selector);
        core.cancelBet(betId, address(0));

        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.OPEN));
    }

    function test_CancelBet_RevertsOnInvalidStatus() public {
        uint256 lockedBetId = _createLockedBet();
        vm.prank(maker);
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.OPEN, BetTypes.BetStatus.LOCKED));
        core.cancelBet(lockedBetId, customRecipient);

        uint256 openBetId = _createOpenBet();
        vm.prank(maker);
        core.cancelBet(openBetId, customRecipient);
        vm.prank(maker);
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.OPEN, BetTypes.BetStatus.CANCELLED));
        core.cancelBet(openBetId, customRecipient);

        vm.prank(maker);
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.OPEN, BetTypes.BetStatus.NONE));
        core.cancelBet(999, customRecipient);
    }

    // -------------------------------------------------------------------------
    // Mutual resolve
    // -------------------------------------------------------------------------

    function test_MutualResolve_AllOutcomes() public {
        for (uint8 outcome = 0; outcome <= 2; outcome++) {
            uint256 betId = _createLockedBet();
            uint256 sigDeadline = block.timestamp + 1 hours;
            bytes32 digest = core.hashMutualResolve(betId, outcome, sigDeadline);
            bytes memory makerSig = _sign(MAKER_PK, digest);
            bytes memory takerSig = _sign(TAKER_PK, digest);

            vm.expectEmit(true, true, true, true, address(core));
            emit IOpenBetCore.BetResolved(betId, outcome, 2);
            vm.prank(charlie);
            core.mutualResolve(betId, outcome, sigDeadline, makerSig, takerSig);

            BetTypes.Bet memory bet = core.getBet(betId);
            assertEq(bet.finalOutcome, outcome);
            assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.RESOLVED));
        }
    }

    function test_MutualResolve_WorksAfterResolveDeadlineWhileLocked() public {
        uint256 betId = _createLockedBet();
        vm.warp(uint256(resolveDeadline) + 1 days);

        uint256 sigDeadline = block.timestamp + 1 hours;
        bytes32 digest = core.hashMutualResolve(betId, 2, sigDeadline);

        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetResolved(betId, 2, 2);
        core.mutualResolve(betId, 2, sigDeadline, _sign(MAKER_PK, digest), _sign(TAKER_PK, digest));

        BetTypes.Bet memory bet = core.getBet(betId);
        assertEq(bet.finalOutcome, 2);
        assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.RESOLVED));
    }

    function test_MutualResolve_WithERC1271Wallets() public {
        MockERC1271Wallet makerWallet = new MockERC1271Wallet(maker);
        MockERC1271Wallet takerWallet = new MockERC1271Wallet(taker);

        token.mint(address(makerWallet), 1_000e18);
        token.mint(address(takerWallet), 1_000e18);
        vm.prank(address(makerWallet));
        token.approve(address(core), type(uint256).max);
        vm.prank(address(takerWallet));
        token.approve(address(core), type(uint256).max);

        // Case 1: ERC-1271 maker + EOA taker.
        IOpenBetCore.CreateBetParams memory params = _defaultParams();
        params.taker = taker;
        vm.prank(address(makerWallet));
        uint256 betId1 = core.createBet(params);
        vm.prank(taker);
        core.acceptBet(betId1);
        {
            uint256 sigDeadline = block.timestamp + 1 hours;
            bytes32 digest = core.hashMutualResolve(betId1, 1, sigDeadline);
            vm.expectEmit(true, true, true, true, address(core));
            emit IOpenBetCore.BetResolved(betId1, 1, 2);
            core.mutualResolve(betId1, 1, sigDeadline, _sign(MAKER_PK, digest), _sign(TAKER_PK, digest));
            assertEq(core.getBet(betId1).finalOutcome, 1);
        }

        // Case 2: ERC-1271 maker + ERC-1271 taker.
        params.taker = address(takerWallet);
        vm.prank(address(makerWallet));
        uint256 betId2 = core.createBet(params);
        vm.prank(address(takerWallet));
        core.acceptBet(betId2);
        {
            uint256 sigDeadline = block.timestamp + 1 hours;
            bytes32 digest = core.hashMutualResolve(betId2, 2, sigDeadline);
            core.mutualResolve(betId2, 2, sigDeadline, _sign(MAKER_PK, digest), _sign(TAKER_PK, digest));
            assertEq(core.getBet(betId2).finalOutcome, 2);
            assertEq(uint8(core.getBet(betId2).status), uint8(BetTypes.BetStatus.RESOLVED));
        }

        // Case 3: EOA maker + ERC-1271 taker.
        params.taker = address(takerWallet);
        uint256 betId3 = _createBet(params);
        vm.prank(address(takerWallet));
        core.acceptBet(betId3);
        uint256 sigDeadline3 = block.timestamp + 1 hours;
        bytes32 digest3 = core.hashMutualResolve(betId3, 0, sigDeadline3);
        core.mutualResolve(betId3, 0, sigDeadline3, _sign(MAKER_PK, digest3), _sign(TAKER_PK, digest3));
        assertEq(core.getBet(betId3).finalOutcome, 0);
    }

    function test_HashMutualResolveAndDomainSeparatorMatchManualEIP712() public {
        bytes32 expectedDomainSeparator = keccak256(
            abi.encode(EIP712_DOMAIN_TYPEHASH, keccak256("OpenBetCore"), keccak256("1"), block.chainid, address(core))
        );
        assertEq(core.DOMAIN_SEPARATOR(), expectedDomainSeparator);
        assertEq(core.MUTUAL_RESOLVE_TYPEHASH(), MUTUAL_RESOLVE_TYPEHASH);

        uint256 betId = _createLockedBet();
        uint8 outcome = 1;
        uint256 deadline = block.timestamp + 2 hours;
        bytes32 structHash = keccak256(abi.encode(MUTUAL_RESOLVE_TYPEHASH, betId, outcome, deadline));
        bytes32 manualDigest = keccak256(abi.encodePacked("\x19\x01", expectedDomainSeparator, structHash));
        assertEq(core.hashMutualResolve(betId, outcome, deadline), manualDigest);

        // A signature over the manually computed digest must be accepted by the contract.
        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetResolved(betId, outcome, 2);
        core.mutualResolve(betId, outcome, deadline, _sign(MAKER_PK, manualDigest), _sign(TAKER_PK, manualDigest));
        assertEq(core.getBet(betId).finalOutcome, outcome);
    }

    function test_MutualResolve_RevertsOnExpiredSignature() public {
        uint256 betId = _createLockedBet();
        uint256 sigDeadline = block.timestamp + 1 hours;
        bytes32 digest = core.hashMutualResolve(betId, 1, sigDeadline);
        vm.warp(sigDeadline + 1);

        vm.expectRevert(IOpenBetCore.SignatureExpired.selector);
        core.mutualResolve(betId, 1, sigDeadline, _sign(MAKER_PK, digest), _sign(TAKER_PK, digest));
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.LOCKED));
    }

    function test_MutualResolve_SucceedsAtExactSignatureDeadline() public {
        uint256 betId = _createLockedBet();
        uint256 sigDeadline = block.timestamp + 1 hours;
        bytes32 digest = core.hashMutualResolve(betId, 1, sigDeadline);
        vm.warp(sigDeadline);

        core.mutualResolve(betId, 1, sigDeadline, _sign(MAKER_PK, digest), _sign(TAKER_PK, digest));
        assertEq(core.getBet(betId).finalOutcome, 1);
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.RESOLVED));
    }

    function test_MutualResolve_RevertsOnInvalidOutcome() public {
        uint256 betId = _createLockedBet();
        uint256 sigDeadline = block.timestamp + 1 hours;

        vm.expectRevert(IOpenBetCore.InvalidOutcome.selector);
        core.mutualResolve(betId, 3, sigDeadline, "", "");
        vm.expectRevert(IOpenBetCore.InvalidOutcome.selector);
        core.mutualResolve(betId, 255, sigDeadline, "", "");
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.LOCKED));
    }

    function test_MutualResolve_RevertsOnForgedSwappedAndMismatchedSignatures() public {
        uint256 betId = _createLockedBet();
        uint256 otherBetId = _createLockedBet();
        uint256 sigDeadline = block.timestamp + 1 hours;
        bytes32 digest = core.hashMutualResolve(betId, 1, sigDeadline);
        bytes memory makerSig = _sign(MAKER_PK, digest);
        bytes memory takerSig = _sign(TAKER_PK, digest);

        // Forged maker signature.
        vm.expectRevert(IOpenBetCore.InvalidSignature.selector);
        core.mutualResolve(betId, 1, sigDeadline, _sign(0xDEAD, digest), takerSig);

        // Forged taker signature.
        vm.expectRevert(IOpenBetCore.InvalidSignature.selector);
        core.mutualResolve(betId, 1, sigDeadline, makerSig, _sign(0xDEAD, digest));

        // Swapped signatures.
        vm.expectRevert(IOpenBetCore.InvalidSignature.selector);
        core.mutualResolve(betId, 1, sigDeadline, takerSig, makerSig);

        // Signatures bound to another betId.
        bytes32 otherIdDigest = core.hashMutualResolve(otherBetId, 1, sigDeadline);
        vm.expectRevert(IOpenBetCore.InvalidSignature.selector);
        core.mutualResolve(betId, 1, sigDeadline, _sign(MAKER_PK, otherIdDigest), _sign(TAKER_PK, otherIdDigest));

        // Signatures bound to another outcome.
        bytes32 wrongOutcomeDigest = core.hashMutualResolve(betId, 2, sigDeadline);
        vm.expectRevert(IOpenBetCore.InvalidSignature.selector);
        core.mutualResolve(
            betId, 1, sigDeadline, _sign(MAKER_PK, wrongOutcomeDigest), _sign(TAKER_PK, wrongOutcomeDigest)
        );

        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.LOCKED));

        // The valid signatures still succeed afterwards.
        core.mutualResolve(betId, 1, sigDeadline, makerSig, takerSig);
        assertEq(core.getBet(betId).finalOutcome, 1);
    }

    function test_MutualResolve_RevertsOnInvalidStatus() public {
        uint256 openBetId = _createOpenBet();
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.LOCKED, BetTypes.BetStatus.OPEN));
        core.mutualResolve(openBetId, 0, block.timestamp + 1, "", "");

        uint256 lockedBetId = _createLockedBet();
        uint256 sigDeadline = block.timestamp + 1 hours;
        bytes32 digest = core.hashMutualResolve(lockedBetId, 0, sigDeadline);
        core.mutualResolve(lockedBetId, 0, sigDeadline, _sign(MAKER_PK, digest), _sign(TAKER_PK, digest));

        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.LOCKED, BetTypes.BetStatus.RESOLVED));
        core.mutualResolve(lockedBetId, 0, sigDeadline, _sign(MAKER_PK, digest), _sign(TAKER_PK, digest));
    }

    // -------------------------------------------------------------------------
    // Timeout void
    // -------------------------------------------------------------------------

    function test_TriggerTimeoutVoid_RevertsAtResolveDeadline() public {
        uint256 betId = _createLockedBet();
        vm.warp(resolveDeadline);

        vm.expectRevert(IOpenBetCore.ResolveDeadlineNotReached.selector);
        core.triggerTimeoutVoid(betId);
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.LOCKED));
    }

    function test_TriggerTimeoutVoid_SucceedsAfterDeadlineAndRefundsBoth() public {
        uint256 betId = _createLockedBet();
        vm.warp(uint256(resolveDeadline) + 1);

        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetResolved(betId, 0, 3);
        vm.prank(charlie);
        core.triggerTimeoutVoid(betId);

        BetTypes.Bet memory bet = core.getBet(betId);
        assertEq(bet.finalOutcome, 0);
        assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.RESOLVED));

        uint256 makerRecipientBefore = token.balanceOf(customRecipient);
        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetClaimed(betId, maker, customRecipient, MAKER_STAKE);
        vm.prank(maker);
        core.claim(betId, customRecipient);
        assertEq(token.balanceOf(customRecipient) - makerRecipientBefore, MAKER_STAKE);

        uint256 otherRecipientBefore = token.balanceOf(otherRecipient);
        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetClaimed(betId, taker, otherRecipient, TAKER_STAKE);
        vm.prank(taker);
        core.claim(betId, otherRecipient);
        assertEq(token.balanceOf(otherRecipient) - otherRecipientBefore, TAKER_STAKE);

        assertEq(token.balanceOf(address(core)), 0);
        assertTrue(core.claimed(betId, maker));
        assertTrue(core.claimed(betId, taker));
        assertTrue(core.hasStake(betId, maker));
        assertTrue(core.hasStake(betId, taker));
        assertFalse(core.hasStake(betId, charlie));
    }

    function test_TriggerTimeoutVoid_RevertsOnInvalidStatus() public {
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.LOCKED, BetTypes.BetStatus.NONE));
        core.triggerTimeoutVoid(999);

        uint256 openBetId = _createOpenBet();
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.LOCKED, BetTypes.BetStatus.OPEN));
        core.triggerTimeoutVoid(openBetId);

        uint256 betId = _createLockedBet();
        vm.warp(uint256(resolveDeadline) + 1);
        core.triggerTimeoutVoid(betId);
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.LOCKED, BetTypes.BetStatus.RESOLVED));
        core.triggerTimeoutVoid(betId);
    }

    // -------------------------------------------------------------------------
    // Resolver resolution bounds and deadline
    // -------------------------------------------------------------------------

    function test_Resolve_RevertsAfterResolveDeadline() public {
        uint256 betId = _createLockedBet();
        resolver.setOutcome(1);
        vm.warp(uint256(resolveDeadline) + 1);

        vm.expectRevert(IOpenBetCore.ResolveDeadlinePassed.selector);
        core.resolve(betId, hex"01");
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.LOCKED));
    }

    function test_Resolve_SucceedsAtExactResolveDeadline() public {
        uint256 betId = _createLockedBet();
        resolver.setOutcome(2);
        vm.warp(resolveDeadline);

        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetResolved(betId, 2, 1);
        core.resolve(betId, hex"01");
        assertEq(core.getBet(betId).finalOutcome, 2);
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.RESOLVED));
    }

    function test_Resolve_RevertsOnOutOfRangeOutcomeAndStaysLocked() public {
        uint256 betId = _createLockedBet();

        resolver.setOutcome(3);
        vm.expectRevert(IOpenBetCore.InvalidOutcome.selector);
        core.resolve(betId, hex"01");
        BetTypes.Bet memory bet = core.getBet(betId);
        assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.LOCKED));
        assertEq(bet.finalOutcome, 0);

        resolver.setOutcome(255);
        vm.expectRevert(IOpenBetCore.InvalidOutcome.selector);
        core.resolve(betId, hex"01");
        bet = core.getBet(betId);
        assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.LOCKED));

        // Once the resolver returns a valid outcome the same locked bet can resolve.
        resolver.setOutcome(1);
        core.resolve(betId, hex"01");
        assertEq(core.getBet(betId).finalOutcome, 1);
    }

    function test_Resolve_RevertsOnInvalidStatus() public {
        resolver.setOutcome(1);
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.LOCKED, BetTypes.BetStatus.NONE));
        core.resolve(999, hex"01");

        uint256 betId = _createOpenBet();
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.LOCKED, BetTypes.BetStatus.OPEN));
        core.resolve(betId, hex"01");
    }

    // -------------------------------------------------------------------------
    // Token compatibility, claim edge cases, and hasStake
    // -------------------------------------------------------------------------

    function test_CreateBet_RejectsFeeOnTransferToken() public {
        MockFeeOnTransferERC20 feeToken = new MockFeeOnTransferERC20("Fee Token", "FEE", 100);
        OpenBetCore feeCore = new OpenBetCore(address(wethToken), address(token), address(feeToken), address(0));
        feeToken.mint(maker, MAKER_STAKE);
        vm.prank(maker);
        feeToken.approve(address(feeCore), type(uint256).max);

        IOpenBetCore.CreateBetParams memory params = _defaultParams();
        params.token = address(feeToken);

        vm.prank(maker);
        vm.expectRevert(IOpenBetCore.UnsupportedTokenTransfer.selector);
        feeCore.createBet(params);

        assertEq(feeCore.nextBetId(), 1);
        assertEq(feeToken.balanceOf(maker), MAKER_STAKE);
        assertEq(feeToken.balanceOf(address(feeCore)), 0);
    }

    function test_AcceptBet_RejectsFeeOnTransferToken() public {
        MockFeeOnTransferERC20 feeToken = new MockFeeOnTransferERC20("Fee Token", "FEE", 0);
        OpenBetCore feeCore = new OpenBetCore(address(wethToken), address(token), address(feeToken), address(0));
        feeToken.mint(maker, MAKER_STAKE);
        feeToken.mint(taker, TAKER_STAKE);
        vm.prank(maker);
        feeToken.approve(address(feeCore), type(uint256).max);
        vm.prank(taker);
        feeToken.approve(address(feeCore), type(uint256).max);

        IOpenBetCore.CreateBetParams memory params = _defaultParams();
        params.token = address(feeToken);
        vm.prank(maker);
        uint256 betId = feeCore.createBet(params);

        feeToken.setFeeBps(100);
        vm.prank(taker);
        vm.expectRevert(IOpenBetCore.UnsupportedTokenTransfer.selector);
        feeCore.acceptBet(betId);

        assertEq(uint8(feeCore.getBet(betId).status), uint8(BetTypes.BetStatus.OPEN));
        assertEq(feeToken.balanceOf(address(feeCore)), MAKER_STAKE);
        assertEq(feeToken.balanceOf(taker), TAKER_STAKE);
    }

    function test_Claim_RevertsOnAlreadyClaimed() public {
        uint256 betId = _createLockedBet();
        _resolveAndCheck(betId, 1);

        vm.prank(maker);
        core.claim(betId, customRecipient);
        uint256 recipientBalanceAfter = token.balanceOf(customRecipient);

        vm.prank(maker);
        vm.expectRevert(IOpenBetCore.AlreadyClaimed.selector);
        core.claim(betId, otherRecipient);

        assertEq(token.balanceOf(customRecipient), recipientBalanceAfter);
        assertEq(token.balanceOf(otherRecipient), 0);
    }

    function test_Claim_RevertsForLoserThirdPartyAndZeroRecipient() public {
        uint256 betId = _createLockedBet();
        _resolveAndCheck(betId, 1);

        vm.prank(maker);
        vm.expectRevert(IOpenBetCore.ZeroAddress.selector);
        core.claim(betId, address(0));

        vm.prank(taker);
        vm.expectRevert(IOpenBetCore.NothingToClaim.selector);
        core.claim(betId, otherRecipient);

        vm.prank(charlie);
        vm.expectRevert(IOpenBetCore.NothingToClaim.selector);
        core.claim(betId, otherRecipient);

        uint256 voidBetId = _createLockedBet();
        _resolveAndCheck(voidBetId, 0);
        vm.prank(charlie);
        vm.expectRevert(IOpenBetCore.NothingToClaim.selector);
        core.claim(voidBetId, otherRecipient);
    }

    function test_Claim_RevertsBeforeResolved() public {
        uint256 openBetId = _createOpenBet();
        vm.prank(maker);
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.RESOLVED, BetTypes.BetStatus.OPEN));
        core.claim(openBetId, customRecipient);

        uint256 lockedBetId = _createLockedBet();
        vm.prank(maker);
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.RESOLVED, BetTypes.BetStatus.LOCKED));
        core.claim(lockedBetId, customRecipient);

        uint256 cancelledBetId = _createOpenBet();
        vm.prank(maker);
        core.cancelBet(cancelledBetId, customRecipient);
        vm.prank(maker);
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.RESOLVED, BetTypes.BetStatus.CANCELLED));
        core.claim(cancelledBetId, customRecipient);

        vm.prank(maker);
        vm.expectRevert(_invalidStatusData(BetTypes.BetStatus.RESOLVED, BetTypes.BetStatus.NONE));
        core.claim(999, customRecipient);
    }

    function test_HasStake_AcrossAllStates() public {
        // NONE.
        assertFalse(core.hasStake(999, maker));
        assertFalse(core.hasStake(999, address(0)));

        // OPEN with a designated taker: only the maker has exposure.
        IOpenBetCore.CreateBetParams memory params = _defaultParams();
        params.taker = taker;
        uint256 betId = _createBet(params);
        assertTrue(core.hasStake(betId, maker));
        assertFalse(core.hasStake(betId, taker));
        assertFalse(core.hasStake(betId, charlie));
        assertFalse(core.hasStake(betId, address(0)));

        // Open link before acceptance: only the maker has exposure.
        uint256 openLinkBetId = _createOpenBet();
        assertTrue(core.hasStake(openLinkBetId, maker));
        assertFalse(core.hasStake(openLinkBetId, charlie));

        // LOCKED.
        vm.prank(taker);
        core.acceptBet(betId);
        assertTrue(core.hasStake(betId, maker));
        assertTrue(core.hasStake(betId, taker));
        assertFalse(core.hasStake(betId, charlie));

        vm.prank(taker);
        core.acceptBet(openLinkBetId);
        assertTrue(core.hasStake(openLinkBetId, maker));
        assertTrue(core.hasStake(openLinkBetId, taker));
        assertFalse(core.hasStake(openLinkBetId, charlie));

        // RESOLVED.
        _resolveAndCheck(betId, 1);
        assertTrue(core.hasStake(betId, maker));
        assertTrue(core.hasStake(betId, taker));
        assertFalse(core.hasStake(betId, charlie));
        assertFalse(core.hasStake(betId, address(0)));

        // CANCELLED.
        uint256 cancelledBetId = _createOpenBet();
        vm.prank(maker);
        core.cancelBet(cancelledBetId, customRecipient);
        assertFalse(core.hasStake(cancelledBetId, maker));
        assertFalse(core.hasStake(cancelledBetId, taker));
        assertFalse(core.hasStake(cancelledBetId, address(0)));
    }

    // -------------------------------------------------------------------------
    // Resolver context forwarding
    // -------------------------------------------------------------------------

    function test_ResolverContextAndConfigAreForwardedExactly() public {
        StrictCoreResolver strict = new StrictCoreResolver(
            address(core),
            1,
            2,
            uint64(block.timestamp),
            expiry,
            resolveDeadline,
            keccak256(hex"deadbeef"),
            keccak256(hex"01"),
            2
        );

        IOpenBetCore.CreateBetParams memory params = _defaultParams();
        params.resolver = address(strict);
        params.resolverData = hex"deadbcf0";
        _expectCreateRevert(params, abi.encodeWithSelector(StrictCoreResolver.ConfigMismatch.selector));

        params.resolverData = hex"deadbeef";
        uint256 betId = _createBet(params);
        assertEq(betId, 1);

        vm.prank(taker);
        core.acceptBet(betId);

        vm.expectRevert(StrictCoreResolver.ContextMismatch.selector);
        core.resolve(betId, hex"02");

        vm.expectEmit(true, true, true, true, address(core));
        emit IOpenBetCore.BetResolved(betId, 2, 1);
        core.resolve(betId, hex"01");
        assertEq(core.getBet(betId).finalOutcome, 2);
    }

    // -------------------------------------------------------------------------
    // Stateless fuzz
    // -------------------------------------------------------------------------

    function testFuzz_AsymmetricStakes_ConservationOfFunds(
        uint256 makerStakeRaw,
        uint256 takerStakeRaw,
        uint8 outcomeRaw
    ) public {
        uint256 makerStake = bound(makerStakeRaw, 1, 1e24);
        uint256 takerStake = bound(takerStakeRaw, 1, 1e24);
        uint8 outcome = uint8(outcomeRaw % 3);

        IOpenBetCore.CreateBetParams memory params = _defaultParams();
        params.makerStake = makerStake;
        params.takerStake = takerStake;
        uint256 betId = _createBet(params);

        vm.prank(taker);
        core.acceptBet(betId);

        resolver.setOutcome(outcome);
        core.resolve(betId, hex"01");

        _checkFuzzClaims(betId, outcome, makerStake, takerStake);
    }

    function _checkFuzzClaims(uint256 betId, uint8 outcome, uint256 makerStake, uint256 takerStake) internal {
        address payMaker = address(0xF00D01);
        address payTaker = address(0xF00D02);
        uint256 total = makerStake + takerStake;

        if (outcome == 0) {
            vm.prank(maker);
            core.claim(betId, payMaker);
            vm.prank(taker);
            core.claim(betId, payTaker);
            assertEq(token.balanceOf(payMaker), makerStake);
            assertEq(token.balanceOf(payTaker), takerStake);
        } else if (outcome == 1) {
            vm.prank(maker);
            core.claim(betId, payMaker);
            assertEq(token.balanceOf(payMaker), total);
            vm.prank(taker);
            vm.expectRevert(IOpenBetCore.NothingToClaim.selector);
            core.claim(betId, payTaker);
            assertEq(token.balanceOf(payTaker), 0);
        } else {
            vm.prank(taker);
            core.claim(betId, payTaker);
            assertEq(token.balanceOf(payTaker), total);
            vm.prank(maker);
            vm.expectRevert(IOpenBetCore.NothingToClaim.selector);
            core.claim(betId, payMaker);
            assertEq(token.balanceOf(payMaker), 0);
        }

        assertEq(token.balanceOf(payMaker) + token.balanceOf(payTaker), total);
        assertEq(token.balanceOf(address(core)), 0);
    }

    // -------------------------------------------------------------------------
    // Collateral allowlist ({ETH/WETH9, USDC, USDT}) & coin-margined accounting
    // -------------------------------------------------------------------------

    function test_CollateralAllowlist_EnforcesEthUsdcUsdtAndRejectsUnlistedTokens() public {
        vm.expectRevert(IOpenBetCore.ZeroAddress.selector);
        new OpenBetCore(address(0), address(0), address(0), address(0));

        assertEq(core.WETH(), address(wethToken));
        assertEq(core.USDC(), address(token));
        assertEq(core.USDT(), address(usdtToken));
        assertTrue(core.isSupportedToken(address(wethToken)));
        assertTrue(core.isSupportedToken(address(token)));
        assertTrue(core.isSupportedToken(address(usdtToken)));
        assertFalse(core.isSupportedToken(address(0)));

        // Even when a testnet omits USDT (address(0)), address(0) is never considered supported.
        OpenBetCore partialCore = new OpenBetCore(address(wethToken), address(token), address(0), address(0));
        assertFalse(partialCore.isSupportedToken(address(0)));

        // Unlisted ERC-20 token is rejected at creation time with UnsupportedToken().
        MockERC20 unlisted = new MockERC20("Random Meme", "MEME");
        unlisted.mint(maker, MAKER_STAKE);
        vm.prank(maker);
        unlisted.approve(address(core), type(uint256).max);

        IOpenBetCore.CreateBetParams memory unlistedParams = _defaultParams();
        unlistedParams.token = address(unlisted);
        vm.prank(maker);
        vm.expectRevert(IOpenBetCore.UnsupportedToken.selector);
        core.createBet(unlistedParams);

        // USDT slot is accepted.
        usdtToken.mint(maker, 500e6);
        vm.prank(maker);
        usdtToken.approve(address(core), type(uint256).max);
        IOpenBetCore.CreateBetParams memory usdtParams = _defaultParams();
        usdtParams.token = address(usdtToken);
        usdtParams.makerStake = 500e6;
        usdtParams.takerStake = 500e6;
        uint256 usdtBetId = _createBet(usdtParams);
        assertEq(core.getBet(usdtBetId).token, address(usdtToken));
    }

    function test_CoinMarginedEthBet_PayoutQuantityUnchangedWhenEthDrops2000To1000() public {
        // Maker and Taker each lock 1 ETH (wrapped 1:1 into WETH9) when ETH/USD is $2,000.
        // ETH/USD drops to $1,000 at expiry; payout remains strictly 2 ETH in coin-margined units.
        MockAggregatorV3 ethUsdFeed = new MockAggregatorV3();
        ChainlinkPriceResolver priceResolver = new ChainlinkPriceResolver(address(0));

        uint64 nowTs = uint64(block.timestamp);
        uint80 round0 = (uint80(1) << 64) | 1;
        ethUsdFeed.setRoundData(round0, 2000e8, nowTs, nowTs, round0);
        ethUsdFeed.setLatestRoundId(round0);

        vm.deal(maker, 1 ether);
        vm.deal(taker, 1 ether);
        vm.startPrank(maker);
        wethToken.deposit{value: 1 ether}();
        wethToken.approve(address(core), 1 ether);
        vm.stopPrank();
        vm.startPrank(taker);
        wethToken.deposit{value: 1 ether}();
        wethToken.approve(address(core), 1 ether);
        vm.stopPrank();

        BetTypes.ChainlinkConfig memory cfg = BetTypes.ChainlinkConfig({
            priceFeed: address(ethUsdFeed),
            targetPrice: 1500e8,
            mode: BetTypes.PriceMode.EXPIRY_LTE,
            maxStaleness: 3600,
            touchChallengeWindow: 0
        });
        IOpenBetCore.CreateBetParams memory params = IOpenBetCore.CreateBetParams({
            taker: taker,
            token: address(wethToken),
            resolver: address(priceResolver),
            makerStake: 1 ether,
            takerStake: 1 ether,
            acceptDeadline: acceptDeadline,
            expiry: expiry,
            resolveDeadline: resolveDeadline,
            termsHash: keccak256("eth-coin-margined"),
            resolverData: abi.encode(cfg)
        });
        uint256 betId = _createBet(params);
        vm.prank(taker);
        core.acceptBet(betId);

        // ETH price drops from $2,000 to $1,000 right at expiry.
        uint80 expiryRound = (uint80(1) << 64) | 2;
        ethUsdFeed.setRoundData(expiryRound, 1000e8, expiry, expiry, expiryRound);
        ethUsdFeed.setLatestRoundId(expiryRound);
        vm.warp(uint256(expiry) + 1);

        bytes memory proof =
            abi.encode(BetTypes.ChainlinkProof({isTouchClaim: false, roundId: expiryRound, nextRoundId: 0}));
        core.resolve(betId, proof);

        // Maker wins (EXPIRY_LTE 1500 satisfied at $1,000) and unwraps exact 2 ETH (unchanged quantity).
        assertEq(maker.balance, 0);
        vm.startPrank(maker);
        core.claim(betId, maker);
        assertEq(wethToken.balanceOf(maker), 2 ether);
        wethToken.withdraw(2 ether);
        vm.stopPrank();
        assertEq(maker.balance, 2 ether);
    }
}

// -----------------------------------------------------------------------------
// Strict resolver used to assert exact config/context forwarding
// -----------------------------------------------------------------------------

contract StrictCoreResolver is IResolver {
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
