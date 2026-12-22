// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";

import {BetTypes} from "../src/libraries/BetTypes.sol";
import {IOpenBetPool} from "../src/interfaces/IOpenBetPool.sol";
import {IResolver} from "../src/interfaces/IResolver.sol";
import {OpenBetPool} from "../src/OpenBetPool.sol";
import {MockERC1271Wallet} from "./mocks/MockERC1271Wallet.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockFeeOnTransferERC20} from "./mocks/MockFeeOnTransferERC20.sol";
import {MockResolver} from "./mocks/MockResolver.sol";

contract OpenBetPoolTest is Test {
    uint256 internal constant GATE_SIGNER_PK = 0x6A7E;
    uint256 internal constant INITIAL_BALANCE = 1e27;

    bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant POOL_INVITE_TYPEHASH =
        keccak256("PoolInvite(uint256 poolId,address bettor,uint256 deadline)");

    OpenBetPool internal pool;
    MockERC20 internal wethToken;
    MockERC20 internal token;
    MockERC20 internal usdtToken;
    MockResolver internal resolver;

    address internal creator;
    address internal alice;
    address internal bob;
    address internal charlie;
    address internal dave;
    address internal eve;
    address[4] internal users;

    uint64 internal bettingCloseTime;
    uint64 internal expiry;
    uint64 internal resolveDeadline;

    struct FuzzPoolInput {
        uint8 numOutcomes;
        uint8 winningOutcome;
        uint256[3] stakes;
        uint8[3] outcomes;
    }

    function setUp() public {
        wethToken = new MockERC20("Mock WETH", "WETH");
        token = new MockERC20("Mock Token", "MOCK");
        usdtToken = new MockERC20("Mock USDT", "USDT");
        pool = new OpenBetPool(address(wethToken), address(token), address(usdtToken), address(0));
        resolver = new MockResolver();

        creator = makeAddr("creator");
        alice = makeAddr("alice");
        bob = makeAddr("bob");
        charlie = makeAddr("charlie");
        dave = makeAddr("dave");
        eve = makeAddr("eve");
        users[0] = alice;
        users[1] = bob;
        users[2] = charlie;
        users[3] = dave;

        uint64 nowTs = uint64(block.timestamp);
        bettingCloseTime = nowTs + 1 days;
        expiry = nowTs + 2 days;
        resolveDeadline = nowTs + 3 days;

        for (uint256 i = 0; i < users.length; ++i) {
            token.mint(users[i], INITIAL_BALANCE);
            vm.prank(users[i]);
            token.approve(address(pool), type(uint256).max);
        }
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    function _defaultParams() internal view returns (IOpenBetPool.CreatePoolParams memory params) {
        params = IOpenBetPool.CreatePoolParams({
            token: address(token),
            resolver: address(resolver),
            gateSigner: address(0),
            bettingCloseTime: bettingCloseTime,
            expiry: expiry,
            resolveDeadline: resolveDeadline,
            numOutcomes: 3,
            maxStakePerUser: 0,
            termsHash: keccak256("pool-terms"),
            resolverData: hex"cafebabe"
        });
    }

    function _createPool(IOpenBetPool.CreatePoolParams memory params) internal returns (uint256 poolId) {
        vm.prank(creator);
        poolId = pool.createPool(params);
    }

    function _createDefaultPool() internal returns (uint256 poolId) {
        poolId = _createPool(_defaultParams());
    }

    function _placeBet(uint256 poolId, address bettor, uint8 outcomeId, uint256 amount) internal {
        vm.prank(bettor);
        pool.placeBet(poolId, outcomeId, amount, 0, "");
    }

    function _placeBetWithInvite(
        uint256 poolId,
        address bettor,
        uint8 outcomeId,
        uint256 amount,
        uint256 deadline,
        bytes memory sig
    ) internal {
        vm.prank(bettor);
        pool.placeBet(poolId, outcomeId, amount, deadline, sig);
    }

    function _sign(uint256 privateKey, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, digest);
        return abi.encodePacked(r, s, v);
    }

    function _invalidStatusData(BetTypes.PoolStatus expected, BetTypes.PoolStatus actual)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodeWithSelector(IOpenBetPool.InvalidStatus.selector, expected, actual);
    }

    function _expectCreatePoolRevert(IOpenBetPool.CreatePoolParams memory params, bytes memory revertData) internal {
        vm.prank(creator);
        vm.expectRevert(revertData);
        pool.createPool(params);
    }

    function _claimAndCheck(uint256 poolId, address account, address recipient, uint256 expectedAmount) internal {
        uint256 recipientBefore = token.balanceOf(recipient);
        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.PoolClaimed(poolId, account, recipient, expectedAmount);
        vm.prank(account);
        pool.claim(poolId, recipient);
        assertEq(token.balanceOf(recipient) - recipientBefore, expectedAmount);
        assertTrue(pool.claimed(poolId, account));
    }

    function _claimAndMeasure(uint256 poolId, address account, address recipient) internal returns (uint256 paid) {
        uint256 recipientBefore = token.balanceOf(recipient);
        vm.prank(account);
        pool.claim(poolId, recipient);
        paid = token.balanceOf(recipient) - recipientBefore;
        assertTrue(pool.claimed(poolId, account));
    }

    // -------------------------------------------------------------------------
    // Pool creation and multi-outcome betting
    // -------------------------------------------------------------------------

    function test_CreatePool_StoresPoolAndEmits() public {
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.gateSigner = makeAddr("gateSigner");
        params.numOutcomes = 3;
        params.maxStakePerUser = 500e18;

        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.PoolCreated(
            1,
            creator,
            address(token),
            address(resolver),
            params.gateSigner,
            3,
            500e18,
            bettingCloseTime,
            expiry,
            resolveDeadline,
            params.termsHash
        );

        uint256 poolId = _createPool(params);

        assertEq(poolId, 1);
        assertEq(pool.nextPoolId(), 2);

        BetTypes.Pool memory stored = pool.getPool(poolId);
        assertEq(stored.creator, creator);
        assertEq(stored.token, address(token));
        assertEq(stored.resolver, address(resolver));
        assertEq(stored.gateSigner, params.gateSigner);
        assertEq(stored.bettingCloseTime, bettingCloseTime);
        assertEq(stored.expiry, expiry);
        assertEq(stored.resolveDeadline, resolveDeadline);
        assertEq(stored.numOutcomes, 3);
        assertEq(stored.activeOutcomesCount, 0);
        assertEq(stored.finalOutcome, 0);
        assertEq(uint8(stored.status), uint8(BetTypes.PoolStatus.OPEN));
        assertEq(stored.maxStakePerUser, 500e18);
        assertEq(stored.totalPool, 0);
        assertEq(stored.termsHash, params.termsHash);
        assertEq(stored.resolverData, params.resolverData);

        assertEq(pool.outcomePool(poolId, 1), 0);
        assertEq(pool.userOutcomeStake(poolId, 1, alice), 0);
        assertEq(pool.userTotalStake(poolId, alice), 0);
        assertFalse(pool.hasStake(poolId, alice));
        assertFalse(pool.hasStake(poolId, address(0)));
        assertEq(token.balanceOf(address(pool)), 0);
    }

    function test_PlaceBet_MultipleUsersTopUpsAndSplitStakes() public {
        uint256 poolId = _createDefaultPool();

        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.BetPlaced(poolId, alice, 1, 100e18, 100e18, 100e18);
        _placeBet(poolId, alice, 1, 100e18);

        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.BetPlaced(poolId, bob, 1, 50e18, 150e18, 150e18);
        _placeBet(poolId, bob, 1, 50e18);

        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.BetPlaced(poolId, alice, 1, 25e18, 175e18, 175e18);
        _placeBet(poolId, alice, 1, 25e18);

        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.BetPlaced(poolId, charlie, 2, 80e18, 80e18, 255e18);
        _placeBet(poolId, charlie, 2, 80e18);

        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.BetPlaced(poolId, alice, 3, 30e18, 30e18, 285e18);
        _placeBet(poolId, alice, 3, 30e18);

        _placeBet(poolId, dave, 2, 20e18);

        assertEq(pool.outcomePool(poolId, 1), 175e18);
        assertEq(pool.outcomePool(poolId, 2), 100e18);
        assertEq(pool.outcomePool(poolId, 3), 30e18);

        assertEq(pool.userOutcomeStake(poolId, 1, alice), 125e18);
        assertEq(pool.userOutcomeStake(poolId, 3, alice), 30e18);
        assertEq(pool.userOutcomeStake(poolId, 1, bob), 50e18);
        assertEq(pool.userOutcomeStake(poolId, 2, charlie), 80e18);
        assertEq(pool.userOutcomeStake(poolId, 2, dave), 20e18);

        assertEq(pool.userTotalStake(poolId, alice), 155e18);
        assertEq(pool.userTotalStake(poolId, bob), 50e18);
        assertEq(pool.userTotalStake(poolId, charlie), 80e18);
        assertEq(pool.userTotalStake(poolId, dave), 20e18);

        BetTypes.Pool memory stored = pool.getPool(poolId);
        assertEq(stored.totalPool, 305e18);
        assertEq(stored.activeOutcomesCount, 3);

        assertEq(token.balanceOf(address(pool)), 305e18);
        assertTrue(pool.hasStake(poolId, alice));
        assertTrue(pool.hasStake(poolId, bob));
        assertTrue(pool.hasStake(poolId, charlie));
        assertTrue(pool.hasStake(poolId, dave));
        assertFalse(pool.hasStake(poolId, eve));
        assertFalse(pool.hasStake(poolId, address(0)));
    }

    function test_CreatePool_BoundaryNumOutcomes() public {
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.numOutcomes = 2;
        uint256 poolId2 = _createPool(params);
        assertEq(pool.getPool(poolId2).numOutcomes, 2);

        params.numOutcomes = 32;
        uint256 poolId32 = _createPool(params);
        assertEq(pool.getPool(poolId32).numOutcomes, 32);

        _placeBet(poolId32, alice, 1, 10e18);
        _placeBet(poolId32, bob, 32, 20e18);
        assertEq(pool.outcomePool(poolId32, 1), 10e18);
        assertEq(pool.outcomePool(poolId32, 32), 20e18);
        assertEq(pool.userOutcomeStake(poolId32, 32, bob), 20e18);
        assertEq(pool.userTotalStake(poolId32, bob), 20e18);
        assertEq(pool.getPool(poolId32).totalPool, 30e18);
        assertEq(pool.getPool(poolId32).activeOutcomesCount, 2);
        assertEq(token.balanceOf(address(pool)), 30e18);

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.InvalidOutcome.selector);
        pool.placeBet(poolId32, 33, 1e18, 0, "");
    }

    // -------------------------------------------------------------------------
    // Pool creation validation
    // -------------------------------------------------------------------------

    function test_CreatePool_RevertsOnZeroAddresses() public {
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.token = address(0);
        _expectCreatePoolRevert(params, abi.encodeWithSelector(IOpenBetPool.ZeroAddress.selector));

        params = _defaultParams();
        params.resolver = address(0);
        _expectCreatePoolRevert(params, abi.encodeWithSelector(IOpenBetPool.ZeroAddress.selector));

        assertEq(pool.nextPoolId(), 1);
    }

    function test_CreatePool_RevertsOnInvalidNumOutcomes() public {
        uint8[3] memory invalidCounts = [uint8(0), uint8(1), uint8(33)];
        for (uint256 i = 0; i < invalidCounts.length; ++i) {
            IOpenBetPool.CreatePoolParams memory params = _defaultParams();
            params.numOutcomes = invalidCounts[i];
            _expectCreatePoolRevert(params, abi.encodeWithSelector(IOpenBetPool.InvalidNumOutcomes.selector));
        }
        assertEq(pool.nextPoolId(), 1);
    }

    function test_CreatePool_RevertsOnInvalidDeadlines() public {
        uint64 nowTs = uint64(block.timestamp);
        IOpenBetPool.CreatePoolParams memory params;

        params = _defaultParams();
        params.bettingCloseTime = nowTs;
        _expectCreatePoolRevert(params, abi.encodeWithSelector(IOpenBetPool.InvalidDeadlines.selector));

        params = _defaultParams();
        params.bettingCloseTime = nowTs == 0 ? 0 : nowTs - 1;
        _expectCreatePoolRevert(params, abi.encodeWithSelector(IOpenBetPool.InvalidDeadlines.selector));

        params = _defaultParams();
        params.bettingCloseTime = expiry;
        _expectCreatePoolRevert(params, abi.encodeWithSelector(IOpenBetPool.InvalidDeadlines.selector));

        params = _defaultParams();
        params.bettingCloseTime = expiry + 1;
        _expectCreatePoolRevert(params, abi.encodeWithSelector(IOpenBetPool.InvalidDeadlines.selector));

        params = _defaultParams();
        params.expiry = resolveDeadline;
        _expectCreatePoolRevert(params, abi.encodeWithSelector(IOpenBetPool.InvalidDeadlines.selector));

        params = _defaultParams();
        params.expiry = resolveDeadline + 1;
        _expectCreatePoolRevert(params, abi.encodeWithSelector(IOpenBetPool.InvalidDeadlines.selector));

        assertEq(pool.nextPoolId(), 1);
    }

    function test_CreatePool_PropagatesResolverValidateConfigRevert() public {
        resolver.setConfigShouldRevert(true);
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        _expectCreatePoolRevert(params, abi.encodeWithSelector(MockResolver.MockResolverConfigRevert.selector));
        assertEq(pool.nextPoolId(), 1);
    }

    // -------------------------------------------------------------------------
    // Betting close time and placeBet validation
    // -------------------------------------------------------------------------

    function test_PlaceBet_AllowedOneSecondBeforeCloseTime() public {
        uint256 poolId = _createDefaultPool();
        vm.warp(uint256(bettingCloseTime) - 1);

        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.BetPlaced(poolId, alice, 1, 10e18, 10e18, 10e18);
        _placeBet(poolId, alice, 1, 10e18);

        assertEq(pool.userTotalStake(poolId, alice), 10e18);
        assertEq(pool.getPool(poolId).totalPool, 10e18);
        assertEq(token.balanceOf(address(pool)), 10e18);
    }

    function test_PlaceBet_RevertsAtExactCloseTime() public {
        uint256 poolId = _createDefaultPool();
        vm.warp(bettingCloseTime);

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.BettingClosed.selector);
        pool.placeBet(poolId, 1, 10e18, 0, "");

        vm.warp(uint256(bettingCloseTime) + 1);
        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.BettingClosed.selector);
        pool.placeBet(poolId, 1, 10e18, 0, "");

        assertEq(pool.getPool(poolId).totalPool, 0);
        assertEq(pool.getPool(poolId).activeOutcomesCount, 0);
    }

    function test_PlaceBet_RevertsOnZeroAmountAndInvalidOutcome() public {
        uint256 poolId = _createDefaultPool();

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.ZeroAmount.selector);
        pool.placeBet(poolId, 1, 0, 0, "");

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.InvalidOutcome.selector);
        pool.placeBet(poolId, 0, 10e18, 0, "");

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.InvalidOutcome.selector);
        pool.placeBet(poolId, 4, 10e18, 0, "");

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.InvalidOutcome.selector);
        pool.placeBet(poolId, 255, 10e18, 0, "");

        assertEq(pool.getPool(poolId).totalPool, 0);
        assertEq(pool.getPool(poolId).activeOutcomesCount, 0);
        assertEq(pool.userTotalStake(poolId, alice), 0);
        assertEq(token.balanceOf(address(pool)), 0);
    }

    function test_PlaceBet_RevertsOnInvalidStatus() public {
        vm.prank(alice);
        vm.expectRevert(_invalidStatusData(BetTypes.PoolStatus.OPEN, BetTypes.PoolStatus.NONE));
        pool.placeBet(999, 1, 10e18, 0, "");

        uint256 poolId = _createDefaultPool();
        vm.warp(bettingCloseTime);
        resolver.setOutcome(1);
        pool.resolve(poolId, hex"01");

        vm.prank(alice);
        vm.expectRevert(_invalidStatusData(BetTypes.PoolStatus.OPEN, BetTypes.PoolStatus.RESOLVED));
        pool.placeBet(poolId, 1, 10e18, 0, "");
    }

    // -------------------------------------------------------------------------
    // maxStakePerUser
    // -------------------------------------------------------------------------

    function test_MaxStakePerUser_EnforcedCumulativelyAcrossOutcomes() public {
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.maxStakePerUser = 100e18;
        uint256 poolId = _createPool(params);

        _placeBet(poolId, alice, 1, 60e18);
        _placeBet(poolId, bob, 2, 100e18);
        _placeBet(poolId, alice, 2, 40e18);

        assertEq(pool.userTotalStake(poolId, alice), 100e18);
        assertEq(pool.userOutcomeStake(poolId, 1, alice), 60e18);
        assertEq(pool.userOutcomeStake(poolId, 2, alice), 40e18);
        assertEq(pool.userTotalStake(poolId, bob), 100e18);
        assertEq(pool.getPool(poolId).totalPool, 200e18);
        assertEq(pool.getPool(poolId).activeOutcomesCount, 2);

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.MaxStakeExceeded.selector);
        pool.placeBet(poolId, 3, 1, 0, "");

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.MaxStakeExceeded.selector);
        pool.placeBet(poolId, 1, 1, 0, "");

        vm.prank(charlie);
        vm.expectRevert(IOpenBetPool.MaxStakeExceeded.selector);
        pool.placeBet(poolId, 1, 100e18 + 1, 0, "");

        assertEq(pool.userTotalStake(poolId, alice), 100e18);
        assertEq(pool.userTotalStake(poolId, charlie), 0);
        assertEq(pool.getPool(poolId).totalPool, 200e18);
        assertEq(pool.getPool(poolId).activeOutcomesCount, 2);
        assertEq(token.balanceOf(address(pool)), 200e18);
    }

    function test_MaxStakePerUser_OverflowBoundaryRevertsMaxStakeExceeded() public {
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.maxStakePerUser = 100e18;
        uint256 poolId = _createPool(params);

        _placeBet(poolId, alice, 1, 1);

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.MaxStakeExceeded.selector);
        pool.placeBet(poolId, 1, type(uint256).max, 0, "");

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.MaxStakeExceeded.selector);
        pool.placeBet(poolId, 2, 100e18, 0, "");

        assertEq(pool.userTotalStake(poolId, alice), 1);
        assertEq(pool.getPool(poolId).totalPool, 1);
        assertEq(pool.getPool(poolId).activeOutcomesCount, 1);
    }

    function test_MaxStakePerUser_ZeroAllowsUnlimitedStakes() public {
        uint256 largeStake = 1_000_000e18;
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.maxStakePerUser = 0;
        uint256 poolId = _createPool(params);

        _placeBet(poolId, alice, 1, largeStake);
        _placeBet(poolId, alice, 2, largeStake);
        _placeBet(poolId, alice, 3, largeStake);

        assertEq(pool.userTotalStake(poolId, alice), 3 * largeStake);
        assertEq(pool.getPool(poolId).totalPool, 3 * largeStake);
        assertEq(pool.getPool(poolId).activeOutcomesCount, 3);
        assertEq(token.balanceOf(address(pool)), 3 * largeStake);
    }

    // -------------------------------------------------------------------------
    // gateSigner invite verification
    // -------------------------------------------------------------------------

    function test_HashPoolInviteAndDomainSeparatorMatchManualEIP712() public view {
        bytes32 expectedDomainSeparator = keccak256(
            abi.encode(EIP712_DOMAIN_TYPEHASH, keccak256("OpenBetPool"), keccak256("1"), block.chainid, address(pool))
        );
        assertEq(pool.DOMAIN_SEPARATOR(), expectedDomainSeparator);
        assertEq(pool.POOL_INVITE_TYPEHASH(), POOL_INVITE_TYPEHASH);

        uint256 poolId = 7;
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(abi.encode(POOL_INVITE_TYPEHASH, poolId, alice, deadline));
        bytes32 manualDigest = keccak256(abi.encodePacked("\x19\x01", expectedDomainSeparator, structHash));
        assertEq(pool.hashPoolInvite(poolId, alice, deadline), manualDigest);
    }

    function test_GateSigner_ValidEOAInviteAllowsMultipleBetsUpToCap() public {
        address gateSigner = vm.addr(GATE_SIGNER_PK);
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.gateSigner = gateSigner;
        params.maxStakePerUser = 100e18;
        uint256 poolId = _createPool(params);

        uint256 deadline = block.timestamp + 1 days;
        bytes memory sig = _sign(GATE_SIGNER_PK, pool.hashPoolInvite(poolId, alice, deadline));

        _placeBetWithInvite(poolId, alice, 1, 60e18, deadline, sig);
        _placeBetWithInvite(poolId, alice, 2, 40e18, deadline, sig);

        assertEq(pool.userTotalStake(poolId, alice), 100e18);
        assertEq(pool.outcomePool(poolId, 1), 60e18);
        assertEq(pool.outcomePool(poolId, 2), 40e18);
        assertEq(pool.getPool(poolId).totalPool, 100e18);
        assertEq(pool.getPool(poolId).activeOutcomesCount, 2);

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.MaxStakeExceeded.selector);
        pool.placeBet(poolId, 3, 1, deadline, sig);

        assertEq(pool.userTotalStake(poolId, alice), 100e18);
    }

    function test_GateSigner_ERC1271InviteAllowsBet() public {
        address gateOwner = vm.addr(GATE_SIGNER_PK);
        MockERC1271Wallet wallet = new MockERC1271Wallet(gateOwner);
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.gateSigner = address(wallet);
        uint256 poolId = _createPool(params);

        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _sign(GATE_SIGNER_PK, pool.hashPoolInvite(poolId, alice, deadline));

        _placeBetWithInvite(poolId, alice, 1, 50e18, deadline, sig);

        assertEq(pool.userTotalStake(poolId, alice), 50e18);
        assertEq(pool.outcomePool(poolId, 1), 50e18);
        assertEq(pool.getPool(poolId).totalPool, 50e18);
        assertEq(token.balanceOf(address(pool)), 50e18);
    }

    function test_GateSigner_ExpiredInviteReverts() public {
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.gateSigner = vm.addr(GATE_SIGNER_PK);
        uint256 poolId = _createPool(params);

        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _sign(GATE_SIGNER_PK, pool.hashPoolInvite(poolId, alice, deadline));

        // Exact deadline is still valid.
        vm.warp(deadline);
        _placeBetWithInvite(poolId, alice, 1, 10e18, deadline, sig);

        // One second later the invite is expired.
        vm.warp(deadline + 1);
        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.InviteExpired.selector);
        pool.placeBet(poolId, 2, 10e18, deadline, sig);

        assertEq(pool.userTotalStake(poolId, alice), 10e18);
        assertEq(pool.getPool(poolId).totalPool, 10e18);
    }

    function test_GateSigner_WrongBettorOrPoolReverts() public {
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.gateSigner = vm.addr(GATE_SIGNER_PK);
        uint256 poolId = _createPool(params);
        uint256 otherPoolId = _createPool(params);

        uint256 deadline = block.timestamp + 1 hours;
        bytes memory aliceSig = _sign(GATE_SIGNER_PK, pool.hashPoolInvite(poolId, alice, deadline));

        // Signature issued to alice cannot be used by bob.
        vm.prank(bob);
        vm.expectRevert(IOpenBetPool.InvalidInviteSignature.selector);
        pool.placeBet(poolId, 1, 10e18, deadline, aliceSig);

        // Signature bound to poolId cannot be replayed on another pool.
        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.InvalidInviteSignature.selector);
        pool.placeBet(otherPoolId, 1, 10e18, deadline, aliceSig);

        assertEq(pool.userTotalStake(poolId, bob), 0);
        assertEq(pool.userTotalStake(otherPoolId, alice), 0);

        // Control: alice can use her signature on the intended pool.
        _placeBetWithInvite(poolId, alice, 1, 10e18, deadline, aliceSig);
        assertEq(pool.userTotalStake(poolId, alice), 10e18);
    }

    function test_GateSigner_WrongSignerReverts() public {
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.gateSigner = vm.addr(GATE_SIGNER_PK);
        uint256 poolId = _createPool(params);

        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = pool.hashPoolInvite(poolId, alice, deadline);

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.InvalidInviteSignature.selector);
        pool.placeBet(poolId, 1, 10e18, deadline, _sign(0xBAD, digest));

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.InvalidInviteSignature.selector);
        pool.placeBet(poolId, 1, 10e18, deadline, "");

        assertEq(pool.userTotalStake(poolId, alice), 0);
        assertEq(pool.getPool(poolId).totalPool, 0);
    }

    // -------------------------------------------------------------------------
    // voidUnmatchedPool
    // -------------------------------------------------------------------------

    function test_VoidUnmatchedPool_RevertsBeforeBettingCloseTime() public {
        uint256 poolId = _createDefaultPool();
        _placeBet(poolId, alice, 1, 50e18);
        vm.warp(uint256(bettingCloseTime) - 1);

        vm.prank(bob);
        vm.expectRevert(IOpenBetPool.BettingNotClosed.selector);
        pool.voidUnmatchedPool(poolId);

        assertEq(uint8(pool.getPool(poolId).status), uint8(BetTypes.PoolStatus.OPEN));
    }

    function test_VoidUnmatchedPool_RevertsWhenTwoActiveOutcomes() public {
        uint256 poolId = _createDefaultPool();
        _placeBet(poolId, alice, 1, 50e18);
        _placeBet(poolId, bob, 2, 50e18);
        vm.warp(bettingCloseTime);

        vm.prank(charlie);
        vm.expectRevert(IOpenBetPool.PoolNotUnmatched.selector);
        pool.voidUnmatchedPool(poolId);

        assertEq(uint8(pool.getPool(poolId).status), uint8(BetTypes.PoolStatus.OPEN));
    }

    function test_VoidUnmatchedPool_ZeroActiveOutcomes() public {
        uint256 poolId = _createDefaultPool();
        vm.warp(bettingCloseTime);

        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.PoolResolved(poolId, 0, 0, 2);
        vm.prank(charlie);
        pool.voidUnmatchedPool(poolId);

        BetTypes.Pool memory stored = pool.getPool(poolId);
        assertEq(uint8(stored.status), uint8(BetTypes.PoolStatus.RESOLVED));
        assertEq(stored.finalOutcome, 0);

        vm.prank(charlie);
        vm.expectRevert(IOpenBetPool.NothingToClaim.selector);
        pool.claim(poolId, address(0xBEEF));

        vm.prank(charlie);
        vm.expectRevert(_invalidStatusData(BetTypes.PoolStatus.OPEN, BetTypes.PoolStatus.RESOLVED));
        pool.voidUnmatchedPool(poolId);
    }

    function test_VoidUnmatchedPool_OneActiveOutcomeRefundsFullStakes() public {
        uint256 poolId = _createDefaultPool();
        _placeBet(poolId, alice, 2, 70e18);
        _placeBet(poolId, alice, 2, 30e18);
        _placeBet(poolId, bob, 2, 50e18);
        assertEq(pool.getPool(poolId).activeOutcomesCount, 1);
        assertEq(pool.getPool(poolId).totalPool, 150e18);

        vm.warp(uint256(bettingCloseTime) + 1);
        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.PoolResolved(poolId, 0, 0, 2);
        vm.prank(charlie);
        pool.voidUnmatchedPool(poolId);

        BetTypes.Pool memory stored = pool.getPool(poolId);
        assertEq(uint8(stored.status), uint8(BetTypes.PoolStatus.RESOLVED));
        assertEq(stored.finalOutcome, 0);

        address aliceRecipient = makeAddr("voidAlice");
        address bobRecipient = makeAddr("voidBob");
        _claimAndCheck(poolId, alice, aliceRecipient, 100e18);
        _claimAndCheck(poolId, bob, bobRecipient, 50e18);

        assertEq(token.balanceOf(aliceRecipient), 100e18);
        assertEq(token.balanceOf(bobRecipient), 50e18);
        assertEq(token.balanceOf(address(pool)), 0);
        assertEq(pool.getPool(poolId).totalPool, 150e18);
        assertTrue(pool.hasStake(poolId, alice));
        assertTrue(pool.hasStake(poolId, bob));

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.AlreadyClaimed.selector);
        pool.claim(poolId, makeAddr("voidAliceAgain"));
    }

    // -------------------------------------------------------------------------
    // Empty-winner downgrade and out-of-range outcomes
    // -------------------------------------------------------------------------

    function test_Resolve_EmptyWinnerAutoDowngradesToVoid() public {
        uint256 poolId = _createDefaultPool();
        _placeBet(poolId, alice, 1, 100e18);
        _placeBet(poolId, bob, 2, 300e18);
        _placeBet(poolId, bob, 1, 50e18);
        assertEq(pool.getPool(poolId).totalPool, 450e18);
        assertEq(pool.getPool(poolId).activeOutcomesCount, 2);
        assertEq(pool.outcomePool(poolId, 3), 0);

        resolver.setOutcome(3);
        vm.warp(bettingCloseTime);

        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.PoolResolved(poolId, 0, 3, 1);
        vm.prank(charlie);
        pool.resolve(poolId, hex"01");

        BetTypes.Pool memory stored = pool.getPool(poolId);
        assertEq(stored.finalOutcome, 0);
        assertEq(uint8(stored.status), uint8(BetTypes.PoolStatus.RESOLVED));

        address aliceRecipient = makeAddr("downgradeAlice");
        address bobRecipient = makeAddr("downgradeBob");
        _claimAndCheck(poolId, alice, aliceRecipient, 100e18);
        _claimAndCheck(poolId, bob, bobRecipient, 350e18);

        assertEq(token.balanceOf(aliceRecipient), 100e18);
        assertEq(token.balanceOf(bobRecipient), 350e18);
        assertEq(token.balanceOf(address(pool)), 0);
    }

    function test_Resolve_OutOfRangeOutcomeReverts() public {
        uint256 poolId = _createDefaultPool();
        _placeBet(poolId, alice, 1, 100e18);
        _placeBet(poolId, bob, 2, 100e18);
        vm.warp(bettingCloseTime);

        resolver.setOutcome(4);
        vm.prank(charlie);
        vm.expectRevert(IOpenBetPool.InvalidOutcome.selector);
        pool.resolve(poolId, hex"01");
        assertEq(uint8(pool.getPool(poolId).status), uint8(BetTypes.PoolStatus.OPEN));
        assertEq(pool.getPool(poolId).finalOutcome, 0);

        resolver.setOutcome(255);
        vm.prank(charlie);
        vm.expectRevert(IOpenBetPool.InvalidOutcome.selector);
        pool.resolve(poolId, hex"01");
        assertEq(uint8(pool.getPool(poolId).status), uint8(BetTypes.PoolStatus.OPEN));

        // A valid in-range outcome still resolves the same open pool.
        resolver.setOutcome(2);
        pool.resolve(poolId, hex"01");
        assertEq(pool.getPool(poolId).finalOutcome, 2);
    }

    // -------------------------------------------------------------------------
    // Resolve and timeout void timing
    // -------------------------------------------------------------------------

    function test_Resolve_RevertsBeforeBettingCloseTimeAndAfterResolveDeadline() public {
        uint256 poolId = _createDefaultPool();
        _placeBet(poolId, alice, 1, 100e18);
        _placeBet(poolId, bob, 2, 100e18);
        resolver.setOutcome(1);

        vm.warp(uint256(bettingCloseTime) - 1);
        vm.expectRevert(IOpenBetPool.BettingNotClosed.selector);
        pool.resolve(poolId, hex"01");

        vm.warp(uint256(resolveDeadline) + 1);
        vm.expectRevert(IOpenBetPool.ResolveDeadlinePassed.selector);
        pool.resolve(poolId, hex"01");

        assertEq(uint8(pool.getPool(poolId).status), uint8(BetTypes.PoolStatus.OPEN));
    }

    function test_Resolve_SucceedsAtExactBettingCloseTime() public {
        uint256 poolId = _createDefaultPool();
        _placeBet(poolId, alice, 1, 100e18);
        _placeBet(poolId, bob, 2, 100e18);
        resolver.setOutcome(2);
        vm.warp(bettingCloseTime);

        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.PoolResolved(poolId, 2, 2, 1);
        pool.resolve(poolId, hex"01");
        assertEq(pool.getPool(poolId).finalOutcome, 2);
    }

    function test_Resolve_SucceedsAtExactResolveDeadline() public {
        uint256 poolId = _createDefaultPool();
        _placeBet(poolId, alice, 1, 100e18);
        _placeBet(poolId, bob, 2, 100e18);
        resolver.setOutcome(1);
        vm.warp(resolveDeadline);

        pool.resolve(poolId, hex"01");
        assertEq(pool.getPool(poolId).finalOutcome, 1);
        assertEq(uint8(pool.getPool(poolId).status), uint8(BetTypes.PoolStatus.RESOLVED));
    }

    function test_Resolve_RevertsOnInvalidStatus() public {
        vm.expectRevert(_invalidStatusData(BetTypes.PoolStatus.OPEN, BetTypes.PoolStatus.NONE));
        pool.resolve(999, hex"01");

        uint256 poolId = _createDefaultPool();
        vm.warp(bettingCloseTime);
        resolver.setOutcome(0);
        pool.resolve(poolId, hex"01");

        vm.expectRevert(_invalidStatusData(BetTypes.PoolStatus.OPEN, BetTypes.PoolStatus.RESOLVED));
        pool.resolve(poolId, hex"01");
    }

    function test_TriggerTimeoutVoid_RevertsAtResolveDeadline() public {
        uint256 poolId = _createDefaultPool();
        _placeBet(poolId, alice, 1, 100e18);
        vm.warp(resolveDeadline);

        vm.prank(charlie);
        vm.expectRevert(IOpenBetPool.ResolveDeadlineNotReached.selector);
        pool.triggerTimeoutVoid(poolId);

        assertEq(uint8(pool.getPool(poolId).status), uint8(BetTypes.PoolStatus.OPEN));
    }

    function test_TriggerTimeoutVoid_SucceedsAfterDeadlineAndRefunds() public {
        uint256 poolId = _createDefaultPool();
        _placeBet(poolId, alice, 1, 70e18);
        _placeBet(poolId, alice, 3, 50e18);
        _placeBet(poolId, bob, 2, 80e18);
        assertEq(pool.userTotalStake(poolId, alice), 120e18);
        assertEq(pool.getPool(poolId).totalPool, 200e18);

        vm.warp(uint256(resolveDeadline) + 1);
        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.PoolResolved(poolId, 0, 0, 3);
        vm.prank(charlie);
        pool.triggerTimeoutVoid(poolId);

        BetTypes.Pool memory stored = pool.getPool(poolId);
        assertEq(uint8(stored.status), uint8(BetTypes.PoolStatus.RESOLVED));
        assertEq(stored.finalOutcome, 0);

        address aliceRecipient = makeAddr("timeoutAlice");
        address bobRecipient = makeAddr("timeoutBob");
        _claimAndCheck(poolId, alice, aliceRecipient, 120e18);
        _claimAndCheck(poolId, bob, bobRecipient, 80e18);

        assertEq(token.balanceOf(aliceRecipient), 120e18);
        assertEq(token.balanceOf(bobRecipient), 80e18);
        assertEq(token.balanceOf(address(pool)), 0);

        vm.prank(charlie);
        vm.expectRevert(_invalidStatusData(BetTypes.PoolStatus.OPEN, BetTypes.PoolStatus.RESOLVED));
        pool.triggerTimeoutVoid(poolId);

        vm.expectRevert(_invalidStatusData(BetTypes.PoolStatus.OPEN, BetTypes.PoolStatus.RESOLVED));
        pool.resolve(poolId, hex"01");
    }

    function test_TriggerTimeoutVoid_RevertsOnInvalidStatus() public {
        vm.expectRevert(_invalidStatusData(BetTypes.PoolStatus.OPEN, BetTypes.PoolStatus.NONE));
        pool.triggerTimeoutVoid(999);

        uint256 poolId = _createDefaultPool();
        vm.warp(bettingCloseTime);
        resolver.setOutcome(0);
        pool.resolve(poolId, hex"01");

        vm.expectRevert(_invalidStatusData(BetTypes.PoolStatus.OPEN, BetTypes.PoolStatus.RESOLVED));
        pool.triggerTimeoutVoid(poolId);
    }

    // -------------------------------------------------------------------------
    // Token compatibility, payout precision, and claim edge cases
    // -------------------------------------------------------------------------

    function test_PlaceBet_RejectsFeeOnTransferToken() public {
        MockFeeOnTransferERC20 feeToken = new MockFeeOnTransferERC20("Fee Token", "FEE", 100);
        OpenBetPool feePool = new OpenBetPool(address(wethToken), address(token), address(feeToken), address(0));
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.token = address(feeToken);
        vm.prank(creator);
        uint256 poolId = feePool.createPool(params);

        feeToken.mint(alice, 100e18);
        vm.prank(alice);
        feeToken.approve(address(feePool), type(uint256).max);

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.UnsupportedTokenTransfer.selector);
        feePool.placeBet(poolId, 1, 100e18, 0, "");

        assertEq(feePool.getPool(poolId).totalPool, 0);
        assertEq(feePool.getPool(poolId).activeOutcomesCount, 0);
        assertEq(feePool.userTotalStake(poolId, alice), 0);
        assertEq(feeToken.balanceOf(alice), 100e18);
        assertEq(feeToken.balanceOf(address(feePool)), 0);
    }

    function test_Claim_RoundingDustLeavesLastWinnerSolvent() public {
        uint256 poolId = _createDefaultPool();
        _placeBet(poolId, dave, 1, 100e18);
        _placeBet(poolId, alice, 2, 100e18);
        _placeBet(poolId, bob, 2, 100e18);
        _placeBet(poolId, charlie, 2, 100e18);
        assertEq(pool.getPool(poolId).totalPool, 400e18);
        assertEq(pool.outcomePool(poolId, 2), 300e18);

        resolver.setOutcome(2);
        vm.warp(bettingCloseTime);
        pool.resolve(poolId, hex"01");

        uint256 expectedPayout = 133333333333333333333;
        address aliceRecipient = makeAddr("roundingAlice");
        address bobRecipient = makeAddr("roundingBob");
        address charlieRecipient = makeAddr("roundingCharlie");
        _claimAndCheck(poolId, alice, aliceRecipient, expectedPayout);
        _claimAndCheck(poolId, bob, bobRecipient, expectedPayout);
        _claimAndCheck(poolId, charlie, charlieRecipient, expectedPayout);

        uint256 sumClaimed = expectedPayout * 3;
        uint256 dust = 400e18 - sumClaimed;
        assertEq(dust, 1);
        assertLt(dust, 3);
        assertEq(token.balanceOf(aliceRecipient), expectedPayout);
        assertEq(token.balanceOf(bobRecipient), expectedPayout);
        assertEq(token.balanceOf(charlieRecipient), expectedPayout);
        assertEq(token.balanceOf(address(pool)), dust);

        vm.prank(dave);
        vm.expectRevert(IOpenBetPool.NothingToClaim.selector);
        pool.claim(poolId, makeAddr("loserRecipient"));

        vm.prank(eve);
        vm.expectRevert(IOpenBetPool.NothingToClaim.selector);
        pool.claim(poolId, eve);

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.AlreadyClaimed.selector);
        pool.claim(poolId, makeAddr("roundingAliceAgain"));
    }

    function test_Claim_WinnerPayoutUsesOnlyWinningOutcomeStake() public {
        uint256 poolId = _createDefaultPool();
        _placeBet(poolId, alice, 1, 100e18);
        _placeBet(poolId, alice, 2, 50e18);
        _placeBet(poolId, bob, 1, 100e18);
        _placeBet(poolId, charlie, 2, 150e18);
        assertEq(pool.userTotalStake(poolId, alice), 150e18);
        assertEq(pool.outcomePool(poolId, 1), 200e18);
        assertEq(pool.getPool(poolId).totalPool, 400e18);

        resolver.setOutcome(1);
        vm.warp(bettingCloseTime);
        pool.resolve(poolId, hex"01");

        // Alice's 50e18 on outcome 2 must not increase her winning payout.
        _claimAndCheck(poolId, alice, makeAddr("splitAlice"), 200e18);
        _claimAndCheck(poolId, bob, makeAddr("splitBob"), 200e18);
        assertEq(token.balanceOf(address(pool)), 0);

        vm.prank(charlie);
        vm.expectRevert(IOpenBetPool.NothingToClaim.selector);
        pool.claim(poolId, makeAddr("splitCharlie"));
    }

    function test_Claim_RevertsOnInvalidStatusZeroRecipientAndAlreadyClaimed() public {
        uint256 poolId = _createDefaultPool();
        _placeBet(poolId, alice, 1, 100e18);
        _placeBet(poolId, bob, 2, 100e18);

        vm.prank(alice);
        vm.expectRevert(_invalidStatusData(BetTypes.PoolStatus.RESOLVED, BetTypes.PoolStatus.OPEN));
        pool.claim(poolId, alice);

        vm.prank(alice);
        vm.expectRevert(_invalidStatusData(BetTypes.PoolStatus.RESOLVED, BetTypes.PoolStatus.NONE));
        pool.claim(999, alice);

        resolver.setOutcome(1);
        vm.warp(bettingCloseTime);
        pool.resolve(poolId, hex"01");

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.ZeroAddress.selector);
        pool.claim(poolId, address(0));

        _claimAndCheck(poolId, alice, makeAddr("claimAlice"), 200e18);

        vm.prank(alice);
        vm.expectRevert(IOpenBetPool.AlreadyClaimed.selector);
        pool.claim(poolId, makeAddr("claimAliceAgain"));

        vm.prank(bob);
        vm.expectRevert(IOpenBetPool.NothingToClaim.selector);
        pool.claim(poolId, makeAddr("claimBob"));
    }

    // -------------------------------------------------------------------------
    // Resolver context forwarding
    // -------------------------------------------------------------------------

    function test_ResolverContextAndConfigAreForwardedExactly() public {
        StrictPoolResolver strict = new StrictPoolResolver(
            address(pool),
            1,
            2,
            bettingCloseTime,
            expiry,
            resolveDeadline,
            keccak256(hex"cafebabe"),
            keccak256(hex"01"),
            1
        );

        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.numOutcomes = 2;
        params.resolver = address(strict);
        params.resolverData = hex"cafebabf";
        _expectCreatePoolRevert(params, abi.encodeWithSelector(StrictPoolResolver.ConfigMismatch.selector));

        params.resolverData = hex"cafebabe";
        uint256 poolId = _createPool(params);
        assertEq(poolId, 1);

        _placeBet(poolId, alice, 1, 100e18);
        _placeBet(poolId, bob, 2, 100e18);
        vm.warp(bettingCloseTime);

        vm.expectRevert(StrictPoolResolver.ContextMismatch.selector);
        pool.resolve(poolId, hex"02");

        vm.expectEmit(true, true, true, true, address(pool));
        emit IOpenBetPool.PoolResolved(poolId, 1, 1, 1);
        pool.resolve(poolId, hex"01");
        assertEq(pool.getPool(poolId).finalOutcome, 1);
    }

    // -------------------------------------------------------------------------
    // Stateless fuzz
    // -------------------------------------------------------------------------

    function testFuzz_WinningOutcomePayoutConservation(
        uint256 stake0Raw,
        uint256 stake1Raw,
        uint256 stake2Raw,
        uint8 outcome1Raw,
        uint8 outcome2Raw,
        uint8 winningOutcomeRaw,
        uint8 numOutcomesRaw
    ) public {
        FuzzPoolInput memory input;
        input.numOutcomes = uint8(bound(numOutcomesRaw, 2, 32));
        input.winningOutcome = uint8(bound(winningOutcomeRaw, 1, input.numOutcomes));
        input.stakes[0] = bound(stake0Raw, 1, 1e24);
        input.stakes[1] = bound(stake1Raw, 1, 1e24);
        input.stakes[2] = bound(stake2Raw, 1, 1e24);
        input.outcomes[0] = input.winningOutcome;
        input.outcomes[1] = uint8(bound(outcome1Raw, 1, input.numOutcomes));
        input.outcomes[2] = uint8(bound(outcome2Raw, 1, input.numOutcomes));
        _runWinningFuzz(input);
    }

    function _runWinningFuzz(FuzzPoolInput memory input) internal {
        (uint256 poolId, uint256 totalPool) = _createAndFundFuzzPool(input);

        resolver.setOutcome(input.winningOutcome);
        vm.warp(bettingCloseTime);
        pool.resolve(poolId, hex"01");

        assertEq(pool.getPool(poolId).finalOutcome, input.winningOutcome);
        assertEq(pool.getPool(poolId).totalPool, totalPool);
        uint256 winPool = pool.outcomePool(poolId, input.winningOutcome);
        assertGt(winPool, 0);

        uint256 sumClaimed;
        uint256 winnerCount;
        for (uint256 i = 0; i < 3; ++i) {
            address recipient = address(uint160(0x10000 + i));
            if (input.outcomes[i] == input.winningOutcome) {
                uint256 paid = _claimAndMeasure(poolId, users[i], recipient);
                assertEq(paid, (input.stakes[i] * totalPool) / winPool);
                sumClaimed += paid;
                ++winnerCount;
            } else {
                vm.prank(users[i]);
                vm.expectRevert(IOpenBetPool.NothingToClaim.selector);
                pool.claim(poolId, recipient);
            }
        }

        assertLe(sumClaimed, totalPool);
        uint256 dust = totalPool - sumClaimed;
        assertLt(dust, winnerCount);
        assertEq(token.balanceOf(address(pool)), dust);
    }

    function testFuzz_VoidPayoutDustZero(
        uint256 stake0Raw,
        uint256 stake1Raw,
        uint256 stake2Raw,
        uint8 outcome0Raw,
        uint8 outcome1Raw,
        uint8 outcome2Raw,
        uint8 numOutcomesRaw
    ) public {
        FuzzPoolInput memory input;
        input.numOutcomes = uint8(bound(numOutcomesRaw, 2, 32));
        input.winningOutcome = 0;
        input.stakes[0] = bound(stake0Raw, 1, 1e24);
        input.stakes[1] = bound(stake1Raw, 1, 1e24);
        input.stakes[2] = bound(stake2Raw, 1, 1e24);
        input.outcomes[0] = uint8(bound(outcome0Raw, 1, input.numOutcomes));
        input.outcomes[1] = uint8(bound(outcome1Raw, 1, input.numOutcomes));
        input.outcomes[2] = uint8(bound(outcome2Raw, 1, input.numOutcomes));
        _runVoidFuzz(input);
    }

    function _runVoidFuzz(FuzzPoolInput memory input) internal {
        (uint256 poolId, uint256 totalPool) = _createAndFundFuzzPool(input);

        resolver.setOutcome(0);
        vm.warp(bettingCloseTime);
        pool.resolve(poolId, hex"01");
        assertEq(pool.getPool(poolId).finalOutcome, 0);

        uint256 sumClaimed;
        for (uint256 i = 0; i < 3; ++i) {
            uint256 paid = _claimAndMeasure(poolId, users[i], address(uint160(0x20000 + i)));
            assertEq(paid, input.stakes[i]);
            sumClaimed += paid;
        }

        assertEq(sumClaimed, totalPool);
        assertEq(token.balanceOf(address(pool)), 0);
    }

    function _createAndFundFuzzPool(FuzzPoolInput memory input) internal returns (uint256 poolId, uint256 totalPool) {
        IOpenBetPool.CreatePoolParams memory params = _defaultParams();
        params.numOutcomes = input.numOutcomes;
        poolId = _createPool(params);

        for (uint256 i = 0; i < 3; ++i) {
            uint256 stake = input.stakes[i];
            _placeBet(poolId, users[i], input.outcomes[i], stake);
            totalPool += stake;
        }

        assertEq(pool.getPool(poolId).totalPool, totalPool);
    }

    function test_CollateralAllowlist_EnforcesEthUsdcUsdtAndRejectsUnlistedTokens() public {
        vm.expectRevert(IOpenBetPool.ZeroAddress.selector);
        new OpenBetPool(address(0), address(0), address(0), address(0));

        assertEq(pool.WETH(), address(wethToken));
        assertEq(pool.USDC(), address(token));
        assertEq(pool.USDT(), address(usdtToken));
        assertTrue(pool.isSupportedToken(address(wethToken)));
        assertTrue(pool.isSupportedToken(address(token)));
        assertTrue(pool.isSupportedToken(address(usdtToken)));
        assertFalse(pool.isSupportedToken(address(0)));

        OpenBetPool partialPool = new OpenBetPool(address(wethToken), address(token), address(0), address(0));
        assertFalse(partialPool.isSupportedToken(address(0)));

        MockERC20 unlisted = new MockERC20("Unlisted", "UNL");
        IOpenBetPool.CreatePoolParams memory unlistedParams = _defaultParams();
        unlistedParams.token = address(unlisted);
        vm.prank(creator);
        vm.expectRevert(IOpenBetPool.UnsupportedToken.selector);
        pool.createPool(unlistedParams);

        IOpenBetPool.CreatePoolParams memory wethParams = _defaultParams();
        wethParams.token = address(wethToken);
        uint256 wethPoolId = _createPool(wethParams);
        assertEq(pool.getPool(wethPoolId).token, address(wethToken));

        IOpenBetPool.CreatePoolParams memory usdtParams = _defaultParams();
        usdtParams.token = address(usdtToken);
        uint256 usdtPoolId = _createPool(usdtParams);
        assertEq(pool.getPool(usdtPoolId).token, address(usdtToken));
    }
}

// -----------------------------------------------------------------------------
// Strict resolver used to assert exact config/context forwarding
// -----------------------------------------------------------------------------

contract StrictPoolResolver is IResolver {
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
