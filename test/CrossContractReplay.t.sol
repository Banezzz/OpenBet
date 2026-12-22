// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";

import {BetTypes} from "../src/libraries/BetTypes.sol";
import {IOpenBetCore} from "../src/interfaces/IOpenBetCore.sol";
import {IOpenBetPool} from "../src/interfaces/IOpenBetPool.sol";
import {OpenBetCore} from "../src/OpenBetCore.sol";
import {OpenBetPool} from "../src/OpenBetPool.sol";
import {SocialMultisigResolver} from "../src/resolvers/SocialMultisigResolver.sol";
import {MockERC20} from "./mocks/MockERC20.sol";

contract CrossContractReplayTest is Test {
    uint256 internal constant PK1 = 0x2001;
    uint256 internal constant PK2 = 0x2002;
    uint256 internal constant PK3 = 0x2003;

    address internal w1;
    address internal w2;
    address internal w3;

    address internal maker = address(0x8001);
    address internal taker = address(0x8002);
    address internal bettor1 = address(0x8003);
    address internal bettor2 = address(0x8004);

    MockERC20 internal token;
    SocialMultisigResolver internal resolver;
    OpenBetCore internal core;
    OpenBetPool internal pool;

    bytes internal resolverData;
    uint64 internal acceptDeadline;
    uint64 internal bettingCloseTime;
    uint64 internal expiry;
    uint64 internal resolveDeadline;

    function setUp() public {
        vm.warp(1_000_000);

        resolver = new SocialMultisigResolver();
        token = new MockERC20("Test Token", "TST");
        core = new OpenBetCore(address(0), address(token), address(0), address(0));
        pool = new OpenBetPool(address(0), address(token), address(0), address(0));

        w1 = vm.addr(PK1);
        w2 = vm.addr(PK2);
        w3 = vm.addr(PK3);

        _fund(maker);
        _fund(taker);
        _fund(bettor1);
        _fund(bettor2);

        address[] memory witnesses = new address[](3);
        witnesses[0] = w1;
        witnesses[1] = w2;
        witnesses[2] = w3;
        resolverData = abi.encode(
            BetTypes.MultisigConfig({
                witnesses: witnesses, threshold: 2, allowEarlyResolve: true, forbidStakedWitness: false
            })
        );

        uint64 nowTs = uint64(block.timestamp);
        acceptDeadline = nowTs + 100;
        bettingCloseTime = nowTs + 100;
        expiry = nowTs + 1000;
        resolveDeadline = nowTs + 2000;
    }

    function test_CrossContractReplay_CoreToPoolAndPoolToCore() public {
        // Both markets share the exact same resolver address and resolverData.
        uint256 betId1 = _createCoreBet();
        assertEq(betId1, 1);
        uint256 poolId1 = _createPoolWithBets();
        assertEq(poolId1, 1);
        uint256 betId2 = _createCoreBet();
        assertEq(betId2, 2);
        uint256 poolId2 = _createPoolWithBets();
        assertEq(poolId2, 2);

        vm.warp(bettingCloseTime + 1);

        assertTrue(resolver.hashWitnessVote(address(core), 1, 1) != resolver.hashWitnessVote(address(pool), 1, 1));

        // A valid core vote must not resolve pool #1 with the same marketId.
        bytes memory coreProof = _proof(address(core), 1, 1);
        vm.expectRevert(abi.encodeWithSelector(SocialMultisigResolver.InvalidWitnessSignature.selector, w1));
        pool.resolve(poolId1, coreProof);
        assertEq(uint8(pool.getPool(poolId1).status), uint8(BetTypes.PoolStatus.OPEN));

        core.resolve(betId1, coreProof);
        BetTypes.Bet memory bet1 = core.getBet(betId1);
        assertEq(uint8(bet1.status), uint8(BetTypes.BetStatus.RESOLVED));
        assertEq(uint256(bet1.finalOutcome), 1);

        // A valid pool vote must not resolve core bet #2 with the same marketId.
        bytes memory poolProof = _proof(address(pool), 2, 2);
        vm.expectRevert(abi.encodeWithSelector(SocialMultisigResolver.InvalidWitnessSignature.selector, w1));
        core.resolve(betId2, poolProof);
        assertEq(uint8(core.getBet(betId2).status), uint8(BetTypes.BetStatus.LOCKED));

        pool.resolve(poolId2, poolProof);
        BetTypes.Pool memory resolvedPool2 = pool.getPool(poolId2);
        assertEq(uint8(resolvedPool2.status), uint8(BetTypes.PoolStatus.RESOLVED));
        assertEq(uint256(resolvedPool2.finalOutcome), 2);
    }

    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------

    function _fund(address account) internal {
        token.mint(account, 1_000_000 ether);
        vm.startPrank(account);
        token.approve(address(core), type(uint256).max);
        token.approve(address(pool), type(uint256).max);
        vm.stopPrank();
    }

    function _createCoreBet() internal returns (uint256 betId) {
        vm.prank(maker);
        betId = core.createBet(
            IOpenBetCore.CreateBetParams({
                taker: taker,
                token: address(token),
                resolver: address(resolver),
                makerStake: 1 ether,
                takerStake: 2 ether,
                acceptDeadline: acceptDeadline,
                expiry: expiry,
                resolveDeadline: resolveDeadline,
                termsHash: keccak256("core-terms"),
                resolverData: resolverData
            })
        );
        vm.prank(taker);
        core.acceptBet(betId);
    }

    function _createPoolWithBets() internal returns (uint256 poolId) {
        vm.prank(maker);
        poolId = pool.createPool(
            IOpenBetPool.CreatePoolParams({
                token: address(token),
                resolver: address(resolver),
                gateSigner: address(0),
                bettingCloseTime: bettingCloseTime,
                expiry: expiry,
                resolveDeadline: resolveDeadline,
                numOutcomes: 2,
                maxStakePerUser: 0,
                termsHash: keccak256("pool-terms"),
                resolverData: resolverData
            })
        );
        vm.prank(bettor1);
        pool.placeBet(poolId, 1, 5 ether, 0, "");
        vm.prank(bettor2);
        pool.placeBet(poolId, 2, 7 ether, 0, "");
    }

    function _proof(address coreAddr, uint256 marketId, uint8 outcome) internal view returns (bytes memory) {
        bytes32 digest = resolver.hashWitnessVote(coreAddr, marketId, outcome);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(PK1, digest);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(PK2, digest);

        address[] memory signers = new address[](2);
        signers[0] = w1;
        signers[1] = w2;
        bytes[] memory signatures = new bytes[](2);
        signatures[0] = abi.encodePacked(r1, s1, v1);
        signatures[1] = abi.encodePacked(r2, s2, v2);

        return abi.encode(BetTypes.MultisigProof({outcome: outcome, signers: signers, signatures: signatures}));
    }
}
