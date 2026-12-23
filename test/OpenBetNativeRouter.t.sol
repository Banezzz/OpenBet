// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";

import {BetTypes} from "../src/libraries/BetTypes.sol";
import {IOpenBetCore} from "../src/interfaces/IOpenBetCore.sol";
import {IOpenBetPool} from "../src/interfaces/IOpenBetPool.sol";
import {IOpenBetOrder} from "../src/interfaces/IOpenBetOrder.sol";
import {IOptimisticBondResolver} from "../src/interfaces/IOptimisticBondResolver.sol";
import {IOpenBetNativeRouter} from "../src/interfaces/IOpenBetNativeRouter.sol";
import {OpenBetCore} from "../src/OpenBetCore.sol";
import {OpenBetPool} from "../src/OpenBetPool.sol";
import {OpenBetOrder} from "../src/OpenBetOrder.sol";
import {OpenBetNativeRouter} from "../src/OpenBetNativeRouter.sol";
import {OptimisticBondResolver} from "../src/resolvers/OptimisticBondResolver.sol";
import {LocalDevERC20, LocalDevWETH9} from "../script/LocalDevMocks.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockFeeOnTransferERC20} from "./mocks/MockFeeOnTransferERC20.sol";
import {MockResolver} from "./mocks/MockResolver.sol";

contract OpenBetNativeRouterTest is Test {
    uint256 internal constant MAKER_PK = 0x1111;
    uint256 internal constant TAKER_PK = 0x2222;
    uint256 internal constant FILLER_PK = 0x3333;
    uint256 internal constant PROPOSER_PK = 0x4444;
    uint256 internal constant CHALLENGER_PK = 0x5555;
    uint256 internal constant ARBITER_PK = 0x6666;

    bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    LocalDevWETH9 internal weth;
    LocalDevERC20 internal usdc;
    LocalDevERC20 internal usdt;
    OpenBetCore internal core;
    OpenBetPool internal pool;
    OpenBetOrder internal orderContract;
    OptimisticBondResolver internal optimisticResolver;
    OpenBetNativeRouter internal router;
    MockResolver internal mockResolver;

    address internal maker;
    address internal taker;
    address internal filler;
    address internal proposer;
    address internal challenger;
    address internal arbiter;
    address internal recipient;

    function setUp() public {
        vm.warp(1_000_000);

        weth = new LocalDevWETH9();
        usdc = new LocalDevERC20("Mock USD Coin", "mUSDC", 6);
        usdt = new LocalDevERC20("Mock Tether USD", "mUSDT", 6);
        mockResolver = new MockResolver();

        (core, pool, orderContract, optimisticResolver, router) =
            _deployWired(address(weth), address(usdc), address(usdt));

        maker = vm.addr(MAKER_PK);
        taker = vm.addr(TAKER_PK);
        filler = vm.addr(FILLER_PK);
        proposer = vm.addr(PROPOSER_PK);
        challenger = vm.addr(CHALLENGER_PK);
        arbiter = vm.addr(ARBITER_PK);
        recipient = makeAddr("recipient");

        // Pre-seed router token dust to prove every routed call preserves pre-existing dust.
        usdc.mint(address(router), 7);
        usdt.mint(address(router), 9);
        vm.deal(address(this), 1 ether);
        weth.deposit{value: 0.25 ether}();
        weth.transfer(address(router), 0.25 ether);

        address[6] memory actors = [maker, taker, filler, proposer, challenger, arbiter];
        for (uint256 i = 0; i < actors.length; ++i) {
            usdc.mint(actors[i], 1_000_000e6);
            usdt.mint(actors[i], 1_000_000e6);
            vm.prank(actors[i]);
            usdc.approve(address(core), type(uint256).max);
            vm.prank(actors[i]);
            usdc.approve(address(pool), type(uint256).max);
            vm.prank(actors[i]);
            usdc.approve(address(orderContract), type(uint256).max);
        }

        vm.deal(maker, 100 ether);
        vm.deal(taker, 100 ether);
        vm.deal(filler, 100 ether);
        vm.deal(proposer, 100 ether);
        vm.deal(challenger, 100 ether);
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    function _deployWired(address wethToken, address usdcToken, address usdtToken)
        internal
        returns (
            OpenBetCore deployedCore,
            OpenBetPool deployedPool,
            OpenBetOrder deployedOrder,
            OptimisticBondResolver deployedOptimistic,
            OpenBetNativeRouter deployedRouter
        )
    {
        uint64 startNonce = vm.getNonce(address(this));
        address predictedRouter = vm.computeCreateAddress(address(this), uint256(startNonce) + 4);
        deployedCore = new OpenBetCore(wethToken, usdcToken, usdtToken, predictedRouter);
        deployedPool = new OpenBetPool(wethToken, usdcToken, usdtToken, predictedRouter);
        deployedOrder = new OpenBetOrder(wethToken, usdcToken, usdtToken, predictedRouter);
        deployedOptimistic = new OptimisticBondResolver(predictedRouter);
        deployedRouter = new OpenBetNativeRouter(
            wethToken, address(deployedCore), address(deployedPool), address(deployedOrder), address(deployedOptimistic)
        );
        require(address(deployedRouter) == predictedRouter, "router prediction mismatch");
    }

    function _permitParams(LocalDevERC20 tok, uint256 ownerPk, uint256 value, uint256 deadline)
        internal
        view
        returns (IOpenBetNativeRouter.PermitParams memory permit)
    {
        address owner = vm.addr(ownerPk);
        uint256 nonce = tok.nonces(owner);
        bytes32 structHash = keccak256(abi.encode(PERMIT_TYPEHASH, owner, address(router), value, nonce, deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", tok.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerPk, digest);
        permit = IOpenBetNativeRouter.PermitParams({value: value, deadline: deadline, v: v, r: r, s: s});
    }

    function _dummyPermit(uint256 value, uint256 deadline)
        internal
        pure
        returns (IOpenBetNativeRouter.PermitParams memory)
    {
        return IOpenBetNativeRouter.PermitParams({value: value, deadline: deadline, v: 0, r: bytes32(0), s: bytes32(0)});
    }

    function _betParams() internal view returns (IOpenBetCore.CreateBetParams memory params) {
        uint64 nowTs = uint64(block.timestamp);
        params = IOpenBetCore.CreateBetParams({
            taker: address(0),
            token: address(usdc),
            resolver: address(mockResolver),
            makerStake: 10e6,
            takerStake: 25e6,
            acceptDeadline: nowTs + 1 hours,
            expiry: nowTs + 2 hours,
            resolveDeadline: nowTs + 3 hours,
            termsHash: keccak256("router-bet"),
            resolverData: ""
        });
    }

    function _orderParams() internal view returns (IOpenBetOrder.CreateOrderParams memory params) {
        uint64 nowTs = uint64(block.timestamp);
        params = IOpenBetOrder.CreateOrderParams({
            token: address(usdc),
            resolver: address(mockResolver),
            gateSigner: address(0),
            totalMakerStake: 100e6,
            totalTakerStake: 40e6,
            minFillAmount: 0,
            maxFillPerUser: 0,
            fillCloseTime: nowTs + 1 hours,
            expiry: nowTs + 2 hours,
            resolveDeadline: nowTs + 3 hours,
            termsHash: keccak256("router-order"),
            resolverData: ""
        });
    }

    function _optimisticConfig() internal view returns (IOptimisticBondResolver.OptimisticConfig memory cfg) {
        address[] memory arbiters = new address[](1);
        arbiters[0] = arbiter;
        cfg = IOptimisticBondResolver.OptimisticConfig({
            bondAmount: 10e6,
            challengeWindow: 1 hours,
            settlementBuffer: 1 hours,
            arbiters: arbiters,
            arbiterThreshold: 1,
            allowEarlyPropose: true,
            forbidStakedArbiter: false
        });
    }

    function _optimisticOrderParams(bytes memory resolverData, uint64 closeOffset)
        internal
        view
        returns (IOpenBetOrder.CreateOrderParams memory params)
    {
        uint64 nowTs = uint64(block.timestamp);
        uint64 fillClose = nowTs + closeOffset;
        uint64 exp = fillClose + 1000;
        uint64 resolve = exp + 2 hours + 100;
        params = IOpenBetOrder.CreateOrderParams({
            token: address(usdc),
            resolver: address(optimisticResolver),
            gateSigner: address(0),
            totalMakerStake: 100e6,
            totalTakerStake: 40e6,
            minFillAmount: 0,
            maxFillPerUser: 0,
            fillCloseTime: fillClose,
            expiry: exp,
            resolveDeadline: resolve,
            termsHash: keccak256("optimistic-order"),
            resolverData: resolverData
        });
    }

    function _assertRouterClean(uint256 expectedUsdcDust, uint256 expectedUsdtDust, uint256 expectedWethDust)
        internal
        view
    {
        assertEq(usdc.balanceOf(address(router)), expectedUsdcDust);
        assertEq(usdt.balanceOf(address(router)), expectedUsdtDust);
        assertEq(weth.balanceOf(address(router)), expectedWethDust);
        assertEq(address(router).balance, 0);
    }

    // -------------------------------------------------------------------------
    // Constructor wiring and metadata
    // -------------------------------------------------------------------------

    function test_PermitMetadataOnLocalDevERC20() public view {
        assertEq(usdc.name(), "Mock USD Coin");
        assertEq(usdc.symbol(), "mUSDC");
        assertEq(usdc.decimals(), 6);
        assertEq(usdc.version(), "2");
        assertEq(usdc.nonces(maker), 0);

        bytes32 expectedDomain = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256(bytes("Mock USD Coin")),
                keccak256(bytes("2")),
                block.chainid,
                address(usdc)
            )
        );
        assertEq(usdc.DOMAIN_SEPARATOR(), expectedDomain);
    }

    function test_ConstructorBindingsAndMismatches() public {
        // Zero WETH is rejected.
        vm.expectRevert(IOpenBetNativeRouter.ZeroAddress.selector);
        new OpenBetNativeRouter(address(0), address(0), address(0), address(0), address(0));

        // Valid bindings and immutables.
        assertEq(router.WETH(), address(weth));
        assertEq(router.CORE(), address(core));
        assertEq(router.POOL(), address(pool));
        assertEq(router.ORDER(), address(orderContract));
        assertEq(router.OPTIMISTIC_RESOLVER(), address(optimisticResolver));
        assertEq(core.TRUSTED_ROUTER(), address(router));
        assertEq(pool.TRUSTED_ROUTER(), address(router));
        assertEq(orderContract.TRUSTED_ROUTER(), address(router));
        assertEq(optimisticResolver.TRUSTED_ROUTER(), address(router));

        // Wrong trusted router for each target type.
        OpenBetCore badCore = new OpenBetCore(address(weth), address(usdc), address(usdt), address(0xdead));
        vm.expectRevert(IOpenBetNativeRouter.RouterMismatch.selector);
        new OpenBetNativeRouter(address(weth), address(badCore), address(0), address(0), address(0));

        OpenBetPool badPool = new OpenBetPool(address(weth), address(usdc), address(usdt), address(0xdead));
        vm.expectRevert(IOpenBetNativeRouter.RouterMismatch.selector);
        new OpenBetNativeRouter(address(weth), address(0), address(badPool), address(0), address(0));

        OpenBetOrder badOrder = new OpenBetOrder(address(weth), address(usdc), address(usdt), address(0xdead));
        vm.expectRevert(IOpenBetNativeRouter.RouterMismatch.selector);
        new OpenBetNativeRouter(address(weth), address(0), address(0), address(badOrder), address(0));

        OptimisticBondResolver badResolver = new OptimisticBondResolver(address(0xdead));
        vm.expectRevert(IOpenBetNativeRouter.RouterMismatch.selector);
        new OpenBetNativeRouter(address(weth), address(0), address(0), address(0), address(badResolver));

        // EOA targets fail closed with RouterMismatch.
        vm.expectRevert(IOpenBetNativeRouter.RouterMismatch.selector);
        new OpenBetNativeRouter(address(weth), makeAddr("eoaTarget"), address(0), address(0), address(0));

        // WETH mismatch on core: target trusts the predicted router but allows another WETH.
        uint64 nonce = vm.getNonce(address(this));
        address predicted = vm.computeCreateAddress(address(this), uint256(nonce) + 1);
        OpenBetCore wrongWethCore = new OpenBetCore(address(usdt), address(usdc), address(usdt), predicted);
        vm.expectRevert(IOpenBetNativeRouter.RouterMismatch.selector);
        new OpenBetNativeRouter(address(weth), address(wrongWethCore), address(0), address(0), address(0));

        // Zero targets are valid and disable the corresponding entrypoints cleanly.
        OpenBetNativeRouter bare =
            new OpenBetNativeRouter(address(weth), address(0), address(0), address(0), address(0));
        assertEq(bare.WETH(), address(weth));

        IOpenBetNativeRouter.PermitParams memory dummy = _dummyPermit(1, block.timestamp + 1 hours);
        vm.expectRevert(IOpenBetNativeRouter.ZeroAddress.selector);
        bare.createBetWithPermit(_betParams(), dummy);
        vm.expectRevert(IOpenBetNativeRouter.ZeroAddress.selector);
        bare.acceptBetWithPermit(1, dummy);
        vm.expectRevert(IOpenBetNativeRouter.ZeroAddress.selector);
        bare.placeBetWithPermit(1, 1, 1, 0, "", dummy);
        vm.expectRevert(IOpenBetNativeRouter.ZeroAddress.selector);
        bare.createOrderWithPermit(_orderParams(), dummy);
        vm.expectRevert(IOpenBetNativeRouter.ZeroAddress.selector);
        bare.fillOrderWithPermit(1, 1, 0, "", dummy);
        vm.expectRevert(IOpenBetNativeRouter.ZeroAddress.selector);
        bare.proposeOutcomeWithPermit(address(core), 1, 1, 1, dummy);
        vm.expectRevert(IOpenBetNativeRouter.ZeroAddress.selector);
        bare.challengeWithPermit(address(core), 1, dummy);
    }

    function test_BytecodeUnderEip170() public view {
        assertLt(address(router).code.length, 24_576);
        assertLt(address(orderContract).code.length, 24_576);
        assertLt(address(optimisticResolver).code.length, 24_576);
    }

    function test_CorePoolRouterEntrypointsRejectUnauthorizedCallers() public {
        IOpenBetCore.CreateBetParams memory betParams = _betParams();
        vm.expectRevert(IOpenBetCore.UnauthorizedCaller.selector);
        core.createBetFromRouter(maker, betParams);
        vm.expectRevert(IOpenBetCore.UnauthorizedCaller.selector);
        core.acceptBetFromRouter(taker, 1);
        vm.expectRevert(IOpenBetPool.UnauthorizedCaller.selector);
        pool.placeBetFromRouter(maker, 1, 1, 10, 0, "");
        vm.expectRevert(IOpenBetOrder.UnauthorizedCaller.selector);
        orderContract.createOrderFromRouter(maker, _orderParams());
    }

    function test_LocalDevERC20Permit_DirectFlowAndEdgeCases() public {
        uint256 value = 100e6;
        {
            uint256 deadline = block.timestamp + 1 hours;
            bytes32 structHash =
                keccak256(abi.encode(PERMIT_TYPEHASH, maker, address(router), value, usdc.nonces(maker), deadline));
            bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash));
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(MAKER_PK, digest);

            // Wrong signer fails.
            vm.expectRevert(bytes("INVALID_SIGNER"));
            usdc.permit(taker, address(router), value, deadline, v, r, s);

            usdc.permit(maker, address(router), value, deadline, v, r, s);
            assertEq(usdc.allowance(maker, address(router)), value);
            assertEq(usdc.nonces(maker), 1);

            // Replayed nonce fails.
            vm.expectRevert();
            usdc.permit(maker, address(router), value, deadline, v, r, s);
        }
        {
            // Expired deadline fails.
            uint256 expiredDeadline = block.timestamp - 1;
            bytes32 expiredStructHash = keccak256(
                abi.encode(PERMIT_TYPEHASH, maker, address(router), value, usdc.nonces(maker), expiredDeadline)
            );
            bytes32 expiredDigest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), expiredStructHash));
            (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(MAKER_PK, expiredDigest);
            vm.expectRevert(bytes("PERMIT_DEADLINE_EXPIRED"));
            usdc.permit(maker, address(router), value, expiredDeadline, v2, r2, s2);
        }
    }

    // -------------------------------------------------------------------------
    // createBetWithPermit
    // -------------------------------------------------------------------------

    function test_CreateBetWithPermit_SuccessAndZeroResidual() public {
        IOpenBetCore.CreateBetParams memory params = _betParams();
        IOpenBetNativeRouter.PermitParams memory permit =
            _permitParams(usdc, MAKER_PK, params.makerStake, block.timestamp + 1 hours);

        uint256 makerBefore = usdc.balanceOf(maker);
        vm.prank(maker);
        uint256 betId = router.createBetWithPermit(params, permit);

        assertEq(betId, 1);
        BetTypes.Bet memory bet = core.getBet(betId);
        assertEq(bet.maker, maker);
        assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.OPEN));
        assertEq(usdc.balanceOf(maker), makerBefore - params.makerStake);
        assertEq(usdc.balanceOf(address(core)), params.makerStake);
        assertEq(usdc.allowance(maker, address(router)), 0);
        assertEq(usdc.allowance(address(router), address(core)), 0);
        assertEq(usdc.nonces(maker), 1);
        _assertRouterClean(7, 9, 0.25 ether);
    }

    function test_CreateBetWithPermit_FrontRunPermitStillSucceeds() public {
        IOpenBetCore.CreateBetParams memory params = _betParams();
        uint256 deadline = block.timestamp + 1 hours;
        IOpenBetNativeRouter.PermitParams memory permit = _permitParams(usdc, MAKER_PK, params.makerStake, deadline);

        // An attacker front-runs the exact permit in the mempool, consuming the nonce and setting
        // the exact allowance. The router's try/catch permit must not DoS the user transaction.
        usdc.permit(maker, address(router), params.makerStake, deadline, permit.v, permit.r, permit.s);
        assertEq(usdc.nonces(maker), 1);
        assertEq(usdc.allowance(maker, address(router)), params.makerStake);

        vm.prank(maker);
        uint256 betId = router.createBetWithPermit(params, permit);
        assertEq(betId, 1);
        assertEq(core.getBet(betId).maker, maker);
        assertEq(usdc.allowance(maker, address(router)), 0);
        assertEq(usdc.allowance(address(router), address(core)), 0);
        _assertRouterClean(7, 9, 0.25 ether);
    }

    function test_CreateBetWithPermit_InvalidPermitAmountAndUnsupportedToken() public {
        IOpenBetCore.CreateBetParams memory params = _betParams();
        IOpenBetNativeRouter.PermitParams memory badPermit =
            _permitParams(usdc, MAKER_PK, params.makerStake - 1, block.timestamp + 1 hours);

        vm.prank(maker);
        vm.expectRevert(IOpenBetNativeRouter.InvalidPermitAmount.selector);
        router.createBetWithPermit(params, badPermit);

        params.token = makeAddr("unlisted");
        vm.prank(maker);
        vm.expectRevert(IOpenBetNativeRouter.UnsupportedToken.selector);
        router.createBetWithPermit(params, _dummyPermit(params.makerStake, block.timestamp + 1 hours));
    }

    function test_CreateBetWithPermit_RejectsFeeOnTransferToken() public {
        MockFeeOnTransferERC20 feeToken = new MockFeeOnTransferERC20("Fee Token", "FEE", 100);
        (OpenBetCore feeCore,,, OpenBetNativeRouter feeRouter) =
            _deployWiredWithRouter(address(weth), address(feeToken), address(usdt));
        feeToken.mint(maker, 100e6);
        vm.prank(maker);
        feeToken.approve(address(feeRouter), type(uint256).max);

        IOpenBetCore.CreateBetParams memory params = _betParams();
        params.token = address(feeToken);
        params.makerStake = 10e6;
        IOpenBetNativeRouter.PermitParams memory dummy = _dummyPermit(10e6, block.timestamp + 1 hours);

        uint256 makerBefore = feeToken.balanceOf(maker);
        vm.prank(maker);
        vm.expectRevert(IOpenBetNativeRouter.UnsupportedTokenTransfer.selector);
        feeRouter.createBetWithPermit(params, dummy);

        assertEq(feeCore.nextBetId(), 1);
        assertEq(feeToken.balanceOf(maker), makerBefore);
        assertEq(feeToken.balanceOf(address(feeRouter)), 0);
        assertEq(feeToken.balanceOf(address(feeCore)), 0);
    }

    /// @dev Helper deploying a full wired system and returning its router and core.
    function _deployWiredWithRouter(address wethToken, address usdcToken, address usdtToken)
        internal
        returns (
            OpenBetCore deployedCore,
            OpenBetPool deployedPool,
            OpenBetOrder deployedOrder,
            OpenBetNativeRouter deployedRouter
        )
    {
        (deployedCore, deployedPool, deployedOrder,, deployedRouter) = _deployWired(wethToken, usdcToken, usdtToken);
    }

    // -------------------------------------------------------------------------
    // acceptBetWithPermit / placeBetWithPermit
    // -------------------------------------------------------------------------

    function test_AcceptBetWithPermit() public {
        IOpenBetCore.CreateBetParams memory betParams = _betParams();
        IOpenBetNativeRouter.PermitParams memory makerPermit =
            _permitParams(usdc, MAKER_PK, betParams.makerStake, block.timestamp + 1 hours);
        vm.prank(maker);
        uint256 betId = router.createBetWithPermit(betParams, makerPermit);

        uint256 takerBefore = usdc.balanceOf(taker);
        IOpenBetNativeRouter.PermitParams memory takerPermit =
            _permitParams(usdc, TAKER_PK, betParams.takerStake, block.timestamp + 1 hours);
        vm.prank(taker);
        router.acceptBetWithPermit(betId, takerPermit);

        BetTypes.Bet memory bet = core.getBet(betId);
        assertEq(bet.taker, taker);
        assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.LOCKED));
        assertEq(usdc.balanceOf(taker), takerBefore - betParams.takerStake);
        assertEq(usdc.balanceOf(address(core)), betParams.makerStake + betParams.takerStake);
        assertEq(usdc.allowance(taker, address(router)), 0);
        assertEq(usdc.allowance(address(router), address(core)), 0);
        _assertRouterClean(7, 9, 0.25 ether);

        // Exact stake is defined by the stored bet, never a caller parameter.
        IOpenBetNativeRouter.PermitParams memory wrongPermit =
            _permitParams(usdc, TAKER_PK, betParams.takerStake + 1, block.timestamp + 1 hours);
        vm.prank(taker);
        vm.expectRevert(IOpenBetNativeRouter.InvalidPermitAmount.selector);
        router.acceptBetWithPermit(betId, wrongPermit);

        vm.prank(taker);
        vm.expectRevert(IOpenBetNativeRouter.UnsupportedToken.selector);
        router.acceptBetWithPermit(999, _dummyPermit(1, block.timestamp + 1 hours));
    }

    function test_PlaceBetWithPermit() public {
        uint64 nowTs = uint64(block.timestamp);
        uint256 poolId = pool.createPool(
            IOpenBetPool.CreatePoolParams({
                token: address(usdc),
                resolver: address(mockResolver),
                gateSigner: address(0),
                bettingCloseTime: nowTs + 1 hours,
                expiry: nowTs + 2 hours,
                resolveDeadline: nowTs + 3 hours,
                numOutcomes: 2,
                maxStakePerUser: 0,
                termsHash: keccak256("router-pool"),
                resolverData: ""
            })
        );

        uint256 amount = 15e6;
        IOpenBetNativeRouter.PermitParams memory permit =
            _permitParams(usdc, MAKER_PK, amount, block.timestamp + 1 hours);
        vm.prank(maker);
        router.placeBetWithPermit(poolId, 1, amount, 0, "", permit);

        assertEq(pool.outcomePool(poolId, 1), amount);
        assertEq(pool.userTotalStake(poolId, maker), amount);
        assertEq(usdc.balanceOf(address(pool)), amount);
        assertEq(usdc.allowance(maker, address(router)), 0);
        assertEq(usdc.allowance(address(router), address(pool)), 0);
        _assertRouterClean(7, 9, 0.25 ether);

        IOpenBetNativeRouter.PermitParams memory badPermit =
            _permitParams(usdc, MAKER_PK, amount + 1, block.timestamp + 1 hours);
        vm.prank(maker);
        vm.expectRevert(IOpenBetNativeRouter.InvalidPermitAmount.selector);
        router.placeBetWithPermit(poolId, 2, amount, 0, "", badPermit);
    }

    // -------------------------------------------------------------------------
    // createOrderWithPermit / fillOrderWithPermit
    // -------------------------------------------------------------------------

    function test_CreateAndFillOrderWithPermit() public {
        IOpenBetOrder.CreateOrderParams memory params = _orderParams();
        IOpenBetNativeRouter.PermitParams memory makerPermit =
            _permitParams(usdc, MAKER_PK, params.totalMakerStake, block.timestamp + 1 hours);
        vm.prank(maker);
        uint256 orderId = router.createOrderWithPermit(params, makerPermit);

        BetTypes.Order memory order = orderContract.getOrder(orderId);
        assertEq(order.maker, maker);
        assertEq(uint8(order.status), uint8(BetTypes.OrderStatus.OPEN));
        assertEq(usdc.balanceOf(address(orderContract)), params.totalMakerStake);
        assertEq(usdc.allowance(maker, address(router)), 0);
        assertEq(usdc.allowance(address(router), address(orderContract)), 0);
        _assertRouterClean(7, 9, 0.25 ether);

        uint256 fillAmount = 20e6;
        IOpenBetNativeRouter.PermitParams memory fillerPermit =
            _permitParams(usdc, FILLER_PK, fillAmount, block.timestamp + 1 hours);
        vm.prank(filler);
        router.fillOrderWithPermit(orderId, fillAmount, 0, "", fillerPermit);

        order = orderContract.getOrder(orderId);
        assertEq(order.filledTakerStake, fillAmount);
        assertEq(order.matchedMakerStake, 50e6);
        assertEq(orderContract.userFill(orderId, filler), fillAmount);
        assertEq(usdc.allowance(filler, address(router)), 0);
        assertEq(usdc.allowance(address(router), address(orderContract)), 0);
        _assertRouterClean(7, 9, 0.25 ether);

        IOpenBetNativeRouter.PermitParams memory badPermit =
            _permitParams(usdc, FILLER_PK, fillAmount - 1, block.timestamp + 1 hours);
        vm.prank(filler);
        vm.expectRevert(IOpenBetNativeRouter.InvalidPermitAmount.selector);
        router.fillOrderWithPermit(orderId, fillAmount, 0, "", badPermit);
    }

    // -------------------------------------------------------------------------
    // proposeOutcomeWithPermit / challengeWithPermit
    // -------------------------------------------------------------------------

    function test_ProposeAndChallengeWithPermit_OrderMarket() public {
        IOptimisticBondResolver.OptimisticConfig memory cfg = _optimisticConfig();
        bytes memory resolverData = abi.encode(cfg);
        IOpenBetOrder.CreateOrderParams memory params = _optimisticOrderParams(resolverData, 100);
        vm.prank(maker);
        uint256 orderId = orderContract.createOrder(params);
        vm.prank(filler);
        orderContract.fillOrder(orderId, 20e6, 0, "");

        vm.warp(params.fillCloseTime);

        uint256 proposerBefore = usdc.balanceOf(proposer);
        IOpenBetNativeRouter.PermitParams memory proposePermit =
            _permitParams(usdc, PROPOSER_PK, cfg.bondAmount, block.timestamp + 1 hours);
        vm.prank(proposer);
        router.proposeOutcomeWithPermit(address(orderContract), 3, orderId, 2, proposePermit);

        IOptimisticBondResolver.Proposal memory proposal =
            optimisticResolver.getProposal(address(orderContract), orderId);
        assertEq(uint8(proposal.status), uint8(IOptimisticBondResolver.ProposalStatus.PROPOSED));
        assertEq(proposal.marketKind, 3);
        assertEq(proposal.proposer, proposer);
        assertEq(proposal.token, address(usdc));
        assertEq(proposal.bondAmount, cfg.bondAmount);
        assertEq(proposal.observationStart, params.fillCloseTime);
        assertEq(usdc.balanceOf(proposer), proposerBefore - cfg.bondAmount);
        assertEq(usdc.allowance(proposer, address(router)), 0);
        assertEq(usdc.allowance(address(router), address(optimisticResolver)), 0);
        _assertRouterClean(7, 9, 0.25 ether);

        // Wrong core/marketKind and fake target contract are rejected (no caller-supplied target).
        vm.prank(proposer);
        vm.expectRevert(IOpenBetNativeRouter.InvalidMarketKind.selector);
        router.proposeOutcomeWithPermit(address(core), 3, orderId, 2, _dummyPermit(cfg.bondAmount, block.timestamp + 1));
        vm.prank(proposer);
        vm.expectRevert(IOpenBetNativeRouter.InvalidMarketKind.selector);
        router.proposeOutcomeWithPermit(
            address(0xdead), 1, orderId, 2, _dummyPermit(cfg.bondAmount, block.timestamp + 1)
        );
        vm.prank(proposer);
        vm.expectRevert(IOpenBetNativeRouter.InvalidMarketKind.selector);
        router.proposeOutcomeWithPermit(
            address(orderContract), 9, orderId, 2, _dummyPermit(cfg.bondAmount, block.timestamp + 1)
        );

        // Challenge binds to the proposal's recorded bond amount.
        IOpenBetNativeRouter.PermitParams memory badPermit =
            _permitParams(usdc, CHALLENGER_PK, cfg.bondAmount + 1, block.timestamp + 1 hours);
        vm.prank(challenger);
        vm.expectRevert(IOpenBetNativeRouter.InvalidPermitAmount.selector);
        router.challengeWithPermit(address(orderContract), orderId, badPermit);

        IOpenBetNativeRouter.PermitParams memory challengePermit =
            _permitParams(usdc, CHALLENGER_PK, cfg.bondAmount, block.timestamp + 1 hours);
        vm.prank(challenger);
        router.challengeWithPermit(address(orderContract), orderId, challengePermit);

        proposal = optimisticResolver.getProposal(address(orderContract), orderId);
        assertEq(uint8(proposal.status), uint8(IOptimisticBondResolver.ProposalStatus.CHALLENGED));
        assertEq(proposal.challenger, challenger);
        assertEq(usdc.allowance(challenger, address(router)), 0);
        assertEq(usdc.allowance(address(router), address(optimisticResolver)), 0);
        _assertRouterClean(7, 9, 0.25 ether);

        // Nonexistent proposal bubbles the resolver's canonical error.
        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.NoExistingProposal.selector);
        router.challengeWithPermit(address(orderContract), 999, _dummyPermit(cfg.bondAmount, block.timestamp + 1));
    }

    function test_ProposeWithPermit_CoreMarket() public {
        IOptimisticBondResolver.OptimisticConfig memory cfg = _optimisticConfig();
        bytes memory resolverData = abi.encode(cfg);
        uint64 nowTs = uint64(block.timestamp);

        vm.prank(maker);
        uint256 betId = core.createBet(
            IOpenBetCore.CreateBetParams({
                taker: taker,
                token: address(usdc),
                resolver: address(optimisticResolver),
                makerStake: 10e6,
                takerStake: 20e6,
                acceptDeadline: nowTs + 100,
                expiry: nowTs + 1000,
                resolveDeadline: nowTs + 1000 + 2 hours + 100,
                termsHash: keccak256("optimistic-core"),
                resolverData: resolverData
            })
        );
        vm.prank(taker);
        core.acceptBet(betId);

        IOpenBetNativeRouter.PermitParams memory proposePermit =
            _permitParams(usdc, PROPOSER_PK, cfg.bondAmount, block.timestamp + 1 hours);
        vm.prank(proposer);
        router.proposeOutcomeWithPermit(address(core), 1, betId, 1, proposePermit);
        IOptimisticBondResolver.Proposal memory proposal = optimisticResolver.getProposal(address(core), betId);
        assertEq(proposal.marketKind, 1);
        assertEq(proposal.proposer, proposer);
        assertEq(proposal.observationStart, core.getBet(betId).lockedAt);

        // Proposer cannot self-challenge through the router; the whole call reverts.
        IOpenBetNativeRouter.PermitParams memory selfPermit =
            _permitParams(usdc, PROPOSER_PK, cfg.bondAmount, block.timestamp + 1 hours);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.SelfChallengeForbidden.selector);
        router.challengeWithPermit(address(core), betId, selfPermit);

        IOpenBetNativeRouter.PermitParams memory challengePermit =
            _permitParams(usdc, CHALLENGER_PK, cfg.bondAmount, block.timestamp + 1 hours);
        vm.prank(challenger);
        router.challengeWithPermit(address(core), betId, challengePermit);
        assertEq(
            uint8(optimisticResolver.getProposal(address(core), betId).status),
            uint8(IOptimisticBondResolver.ProposalStatus.CHALLENGED)
        );
        _assertRouterClean(7, 9, 0.25 ether);
    }

    function test_ProposeWithPermit_PoolMarket() public {
        IOptimisticBondResolver.OptimisticConfig memory cfg = _optimisticConfig();
        bytes memory resolverData = abi.encode(cfg);
        uint64 bettingClose = uint64(block.timestamp) + 100;

        uint256 poolId = pool.createPool(
            IOpenBetPool.CreatePoolParams({
                token: address(usdc),
                resolver: address(optimisticResolver),
                gateSigner: address(0),
                bettingCloseTime: bettingClose,
                expiry: bettingClose + 1000,
                resolveDeadline: bettingClose + 1000 + 2 hours + 100,
                numOutcomes: 2,
                maxStakePerUser: 0,
                termsHash: keccak256("optimistic-pool"),
                resolverData: resolverData
            })
        );
        vm.prank(maker);
        pool.placeBet(poolId, 1, 10e6, 0, "");
        vm.prank(taker);
        pool.placeBet(poolId, 2, 10e6, 0, "");
        vm.warp(bettingClose);

        IOpenBetNativeRouter.PermitParams memory proposePermit =
            _permitParams(usdc, PROPOSER_PK, cfg.bondAmount, block.timestamp + 1 hours);
        vm.prank(proposer);
        router.proposeOutcomeWithPermit(address(pool), 2, poolId, 2, proposePermit);
        IOptimisticBondResolver.Proposal memory proposal = optimisticResolver.getProposal(address(pool), poolId);
        assertEq(proposal.marketKind, 2);
        assertEq(proposal.proposer, proposer);
        assertEq(proposal.observationStart, bettingClose);

        IOpenBetNativeRouter.PermitParams memory challengePermit =
            _permitParams(usdc, CHALLENGER_PK, cfg.bondAmount, block.timestamp + 1 hours);
        vm.prank(challenger);
        router.challengeWithPermit(address(pool), poolId, challengePermit);
        assertEq(
            uint8(optimisticResolver.getProposal(address(pool), poolId).status),
            uint8(IOptimisticBondResolver.ProposalStatus.CHALLENGED)
        );
        _assertRouterClean(7, 9, 0.25 ether);
    }

    // -------------------------------------------------------------------------
    // Native ETH wrappers
    // -------------------------------------------------------------------------

    function test_ETH_WrappersAndDustPreservation() public {
        // --- Core createBetWithEth / acceptBetWithEth ---
        uint64 nowTs = uint64(block.timestamp);
        IOpenBetCore.CreateBetParams memory betParams = IOpenBetCore.CreateBetParams({
            taker: address(0),
            token: address(weth),
            resolver: address(mockResolver),
            makerStake: 1 ether,
            takerStake: 2 ether,
            acceptDeadline: nowTs + 1 hours,
            expiry: nowTs + 2 hours,
            resolveDeadline: nowTs + 3 hours,
            termsHash: keccak256("eth-bet"),
            resolverData: ""
        });

        uint256 makerEthBefore = maker.balance;
        vm.prank(maker);
        uint256 betId = router.createBetWithEth{value: 1 ether}(betParams);
        assertEq(maker.balance, makerEthBefore - 1 ether);
        assertEq(weth.balanceOf(address(core)), 1 ether);
        assertEq(core.getBet(betId).maker, maker);
        _assertRouterClean(7, 9, 0.25 ether);

        vm.prank(maker);
        vm.expectRevert(IOpenBetNativeRouter.InvalidMsgValue.selector);
        router.createBetWithEth{value: 0.9 ether}(betParams);

        betParams.token = address(usdc);
        vm.prank(maker);
        vm.expectRevert(IOpenBetNativeRouter.UnsupportedToken.selector);
        router.createBetWithEth{value: 1 ether}(betParams);

        uint256 takerEthBefore = taker.balance;
        vm.prank(taker);
        router.acceptBetWithEth{value: 2 ether}(betId);
        assertEq(taker.balance, takerEthBefore - 2 ether);
        assertEq(weth.balanceOf(address(core)), 3 ether);
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.LOCKED));

        vm.prank(taker);
        vm.expectRevert(IOpenBetNativeRouter.InvalidMsgValue.selector);
        router.acceptBetWithEth{value: 1 ether}(betId);

        // --- Pool placeBetWithEth ---
        uint256 poolId = pool.createPool(
            IOpenBetPool.CreatePoolParams({
                token: address(weth),
                resolver: address(mockResolver),
                gateSigner: address(0),
                bettingCloseTime: nowTs + 1 hours,
                expiry: nowTs + 2 hours,
                resolveDeadline: nowTs + 3 hours,
                numOutcomes: 2,
                maxStakePerUser: 0,
                termsHash: keccak256("eth-pool"),
                resolverData: ""
            })
        );
        vm.prank(maker);
        router.placeBetWithEth{value: 3 ether}(poolId, 1, 0, "");
        assertEq(pool.outcomePool(poolId, 1), 3 ether);
        assertEq(weth.balanceOf(address(pool)), 3 ether);
        // For pool/order ETH entries, msg.value itself is the stake amount.
        vm.prank(maker);
        router.placeBetWithEth{value: 2 ether}(poolId, 2, 0, "");
        assertEq(pool.outcomePool(poolId, 2), 2 ether);
        assertEq(weth.balanceOf(address(pool)), 5 ether);

        // --- Order createOrderWithEth / fillOrderWithEth ---
        IOpenBetOrder.CreateOrderParams memory orderParams = IOpenBetOrder.CreateOrderParams({
            token: address(weth),
            resolver: address(mockResolver),
            gateSigner: address(0),
            totalMakerStake: 10 ether,
            totalTakerStake: 40 ether,
            minFillAmount: 0,
            maxFillPerUser: 0,
            fillCloseTime: nowTs + 1 hours,
            expiry: nowTs + 2 hours,
            resolveDeadline: nowTs + 3 hours,
            termsHash: keccak256("eth-order"),
            resolverData: ""
        });
        vm.prank(maker);
        uint256 orderId = router.createOrderWithEth{value: 10 ether}(orderParams);
        assertEq(weth.balanceOf(address(orderContract)), 10 ether);

        vm.prank(filler);
        router.fillOrderWithEth{value: 4 ether}(orderId, 0, "");
        BetTypes.Order memory order = orderContract.getOrder(orderId);
        assertEq(order.filledTakerStake, 4 ether);
        assertEq(order.matchedMakerStake, 1 ether);
        assertEq(weth.balanceOf(address(orderContract)), 14 ether);

        // msg.value is the fill amount for fillOrderWithEth.
        vm.prank(filler);
        router.fillOrderWithEth{value: 6 ether}(orderId, 0, "");
        order = orderContract.getOrder(orderId);
        assertEq(order.filledTakerStake, 10 ether);
        assertEq(order.matchedMakerStake, 2.5 ether);
        assertEq(weth.balanceOf(address(orderContract)), 20 ether);

        // --- Optimistic proposeOutcomeWithEth / challengeWithEth ---
        IOptimisticBondResolver.OptimisticConfig memory cfg = _optimisticConfig();
        cfg.bondAmount = 10 ether;
        uint64 closeTime = uint64(block.timestamp) + 100;
        uint64 expiry = closeTime + 1000;
        uint64 resolveDeadline = expiry + 2 hours + 100;
        vm.prank(maker);
        uint256 optimisticOrderId = router.createOrderWithEth{value: 10 ether}(
            IOpenBetOrder.CreateOrderParams({
                token: address(weth),
                resolver: address(optimisticResolver),
                gateSigner: address(0),
                totalMakerStake: 10 ether,
                totalTakerStake: 40 ether,
                minFillAmount: 0,
                maxFillPerUser: 0,
                fillCloseTime: closeTime,
                expiry: expiry,
                resolveDeadline: resolveDeadline,
                termsHash: keccak256("eth-optimistic-order"),
                resolverData: abi.encode(cfg)
            })
        );
        // Fill the optimistic order directly with WETH so only the resolver bond flows through the router.
        vm.prank(filler);
        weth.deposit{value: 10 ether}();
        vm.prank(filler);
        weth.approve(address(orderContract), type(uint256).max);
        vm.prank(filler);
        orderContract.fillOrder(optimisticOrderId, 10 ether, 0, "");

        vm.warp(closeTime);
        vm.prank(proposer);
        router.proposeOutcomeWithEth{value: 10 ether}(address(orderContract), 3, optimisticOrderId, 2);
        assertEq(
            uint8(optimisticResolver.getProposal(address(orderContract), optimisticOrderId).status),
            uint8(IOptimisticBondResolver.ProposalStatus.PROPOSED)
        );

        vm.prank(proposer);
        vm.expectRevert(IOpenBetNativeRouter.InvalidMsgValue.selector);
        router.proposeOutcomeWithEth{value: 9 ether}(address(orderContract), 3, optimisticOrderId, 2);

        vm.prank(challenger);
        vm.expectRevert(IOpenBetNativeRouter.InvalidMsgValue.selector);
        router.challengeWithEth{value: 9 ether}(address(orderContract), optimisticOrderId);

        vm.prank(challenger);
        router.challengeWithEth{value: 10 ether}(address(orderContract), optimisticOrderId);
        assertEq(
            uint8(optimisticResolver.getProposal(address(orderContract), optimisticOrderId).status),
            uint8(IOptimisticBondResolver.ProposalStatus.CHALLENGED)
        );

        _assertRouterClean(7, 9, 0.25 ether);
    }

    function test_NativeEthUnwrapClaimsAndCancels_AllSevenPathsAndRevertRecovery() public {
        // Direct native ETH transfers outside WETH.withdraw must revert.
        vm.deal(maker, 100 ether);
        vm.prank(maker);
        (bool directOk,) = address(router).call{value: 1 ether}("");
        assertFalse(directOk);

        uint64 nowTs = uint64(block.timestamp);

        // 1. cancelBetWithEth
        IOpenBetCore.CreateBetParams memory betParams = _betParams();
        betParams.token = address(weth);
        betParams.makerStake = 1.5 ether;
        betParams.takerStake = 1.5 ether;
        vm.prank(maker);
        uint256 cancelBetId = router.createBetWithEth{value: 1.5 ether}(betParams);

        RevertingEthRecipient brokenRecipient = new RevertingEthRecipient();
        vm.prank(maker);
        vm.expectRevert(IOpenBetNativeRouter.EthTransferFailed.selector);
        router.cancelBetWithEth(cancelBetId, payable(address(brokenRecipient)));
        assertEq(uint8(core.getBet(cancelBetId).status), uint8(BetTypes.BetStatus.OPEN));

        address payable altRecipient = payable(makeAddr("altEthRecipient"));
        vm.prank(maker);
        router.cancelBetWithEth(cancelBetId, altRecipient);
        assertEq(altRecipient.balance, 1.5 ether);

        // 2. claimBetWithEth
        vm.prank(maker);
        uint256 winBetId = router.createBetWithEth{value: 1.5 ether}(betParams);
        vm.prank(taker);
        router.acceptBetWithEth{value: 1.5 ether}(winBetId);
        mockResolver.setOutcome(1);
        core.resolve(winBetId, "");

        vm.prank(maker);
        vm.expectRevert(IOpenBetNativeRouter.EthTransferFailed.selector);
        router.claimBetWithEth(winBetId, payable(address(brokenRecipient)));
        assertFalse(core.claimed(winBetId, maker));

        vm.prank(maker);
        router.claimBetWithEth(winBetId, altRecipient);
        assertEq(altRecipient.balance, 4.5 ether);

        // 3. claimPoolWithEth
        uint256 poolId = pool.createPool(
            IOpenBetPool.CreatePoolParams({
                token: address(weth),
                resolver: address(mockResolver),
                gateSigner: address(0),
                bettingCloseTime: nowTs + 1 hours,
                expiry: nowTs + 2 hours,
                resolveDeadline: nowTs + 3 hours,
                numOutcomes: 2,
                maxStakePerUser: 0,
                termsHash: keccak256("unwrap-pool"),
                resolverData: ""
            })
        );
        vm.prank(maker);
        router.placeBetWithEth{value: 2 ether}(poolId, 1, 0, "");
        vm.prank(taker);
        router.placeBetWithEth{value: 1 ether}(poolId, 2, 0, "");
        vm.warp(nowTs + 1 hours);
        mockResolver.setOutcome(1);
        pool.resolve(poolId, "");
        vm.prank(maker);
        router.claimPoolWithEth(poolId, altRecipient);
        assertEq(altRecipient.balance, 7.5 ether);

        // 4. cancelOrderWithEth
        uint64 nowTs2 = uint64(block.timestamp);
        IOpenBetOrder.CreateOrderParams memory orderParams = IOpenBetOrder.CreateOrderParams({
            token: address(weth),
            resolver: address(mockResolver),
            gateSigner: address(0),
            totalMakerStake: 4 ether,
            totalTakerStake: 2 ether,
            minFillAmount: 0,
            maxFillPerUser: 0,
            fillCloseTime: nowTs2 + 1 hours,
            expiry: nowTs2 + 2 hours,
            resolveDeadline: nowTs2 + 5 hours,
            termsHash: keccak256("unwrap-order"),
            resolverData: ""
        });
        vm.prank(maker);
        uint256 cancelOrderId = router.createOrderWithEth{value: 4 ether}(orderParams);
        vm.prank(maker);
        router.cancelOrderWithEth(cancelOrderId, altRecipient);
        assertEq(altRecipient.balance, 11.5 ether);

        // 5 & 6 & 7. withdrawUnmatchedOrderWithEth, claimOrderWithEth, and claimOptimisticBondWithEth
        IOptimisticBondResolver.OptimisticConfig memory optCfg = _optimisticConfig();
        optCfg.bondAmount = 0.5 ether;
        orderParams.resolver = address(optimisticResolver);
        orderParams.resolverData = abi.encode(optCfg);
        vm.prank(maker);
        uint256 liveOrderId = router.createOrderWithEth{value: 4 ether}(orderParams);
        vm.prank(filler);
        router.fillOrderWithEth{value: 1 ether}(liveOrderId, 0, ""); // matches 2 ether maker stake; 2 ether unmatched

        vm.warp(nowTs2 + 1 hours);
        vm.prank(maker);
        router.withdrawUnmatchedOrderWithEth(liveOrderId, altRecipient);
        assertEq(altRecipient.balance, 13.5 ether);

        vm.warp(nowTs2 + 2 hours);
        vm.prank(proposer);
        router.proposeOutcomeWithEth{value: 0.5 ether}(address(orderContract), 3, liveOrderId, 2);
        vm.warp(nowTs2 + 2 hours + optCfg.challengeWindow + 1);
        orderContract.resolve(liveOrderId, "");

        address payable fillerRecipient = payable(makeAddr("fillerEthRecipient"));
        vm.prank(filler);
        router.claimOrderWithEth(liveOrderId, fillerRecipient);
        assertEq(fillerRecipient.balance, 3 ether); // 1 ether fill + 2 ether matched maker

        address payable proposerRecipient = payable(makeAddr("proposerEthRecipient"));
        vm.prank(proposer);
        router.claimOptimisticBondWithEth(address(orderContract), liveOrderId, proposerRecipient);
        assertEq(proposerRecipient.balance, 0.5 ether);

        _assertRouterClean(7, 9, 0.25 ether);
    }

    function test_NativeEthUnwrapRejectsSelfRewrapRecipientsWithoutConsumingClaim() public {
        IOpenBetCore.CreateBetParams memory betParams = _betParams();
        betParams.token = address(weth);
        betParams.makerStake = 1.5 ether;
        betParams.takerStake = 1.5 ether;
        vm.prank(maker);
        uint256 betId = router.createBetWithEth{value: 1.5 ether}(betParams);
        vm.prank(taker);
        router.acceptBetWithEth{value: 1.5 ether}(betId);
        mockResolver.setOutcome(1);
        core.resolve(betId, "");

        // WETH and router recipients would trap the payout as WETH inside the adminless router.
        vm.prank(maker);
        vm.expectRevert(IOpenBetNativeRouter.UnsupportedTokenTransfer.selector);
        router.claimBetWithEth(betId, payable(address(weth)));
        assertFalse(core.claimed(betId, maker));

        vm.prank(maker);
        vm.expectRevert(IOpenBetNativeRouter.UnsupportedTokenTransfer.selector);
        router.claimBetWithEth(betId, payable(address(router)));
        assertFalse(core.claimed(betId, maker));

        vm.prank(maker);
        vm.expectRevert(IOpenBetNativeRouter.ZeroAddress.selector);
        router.claimBetWithEth(betId, payable(address(0)));
        assertFalse(core.claimed(betId, maker));

        // A recipient whose receive() re-wraps ETH and sends WETH back to the router is also rejected.
        RewrapToRouterRecipient rewrapRecipient = new RewrapToRouterRecipient(weth, address(router));
        vm.prank(maker);
        vm.expectRevert(IOpenBetNativeRouter.UnsupportedTokenTransfer.selector);
        router.claimBetWithEth(betId, payable(address(rewrapRecipient)));
        assertFalse(core.claimed(betId, maker));

        // The original claim remains valid and transfers the exact payout as native ETH.
        uint256 makerBalanceBefore = maker.balance;
        vm.prank(maker);
        router.claimBetWithEth(betId, payable(maker));
        assertTrue(core.claimed(betId, maker));
        assertEq(maker.balance, makerBalanceBefore + 3 ether);
        _assertRouterClean(7, 9, 0.25 ether);
    }
}

contract RewrapToRouterRecipient {
    LocalDevWETH9 internal immutable weth;
    address internal immutable router;

    constructor(LocalDevWETH9 weth_, address router_) {
        weth = weth_;
        router = router_;
    }

    receive() external payable {
        weth.deposit{value: msg.value}();
        weth.transfer(router, msg.value);
    }
}

contract RevertingEthRecipient {
    receive() external payable {
        revert("NO_ETH");
    }
}
