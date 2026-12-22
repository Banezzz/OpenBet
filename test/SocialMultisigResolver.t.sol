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
import {MockERC1271Wallet} from "./mocks/MockERC1271Wallet.sol";

contract SocialMultisigResolverTest is Test {
    bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant WITNESS_VOTE_TYPEHASH =
        keccak256("WitnessVote(address core,uint256 marketId,uint8 outcome)");

    uint256 internal constant PK1 = 0x1001;
    uint256 internal constant PK2 = 0x1002;
    uint256 internal constant PK3 = 0x1003;
    uint256 internal constant PK4 = 0x1004;
    uint256 internal constant PK5 = 0x1005;
    uint256 internal constant PK_ATTACKER = 0x6001;

    address internal w1;
    address internal w2;
    address internal w3;
    address internal w4;
    address internal w5;
    address internal attacker;

    address internal maker = address(0x5001);
    address internal taker = address(0x5002);
    address internal bettor1 = address(0x5003);
    address internal bettor2 = address(0x5004);

    MockERC20 internal token;
    SocialMultisigResolver internal resolver;
    OpenBetCore internal core;
    OpenBetPool internal pool;

    function setUp() public {
        vm.warp(1_000_000);

        resolver = new SocialMultisigResolver();
        token = new MockERC20("Test Token", "TST");
        core = new OpenBetCore(address(0), address(token), address(0), address(0));
        pool = new OpenBetPool(address(0), address(token), address(0), address(0));

        w1 = vm.addr(PK1);
        w2 = vm.addr(PK2);
        w3 = vm.addr(PK3);
        w4 = vm.addr(PK4);
        w5 = vm.addr(PK5);
        attacker = vm.addr(PK_ATTACKER);

        _fund(w1);
        _fund(w2);
        _fund(w3);
        _fund(w4);
        _fund(w5);
        _fund(maker);
        _fund(taker);
        _fund(bettor1);
        _fund(bettor2);
    }

    // -------------------------------------------------------------------------
    // EIP-712 helpers
    // -------------------------------------------------------------------------

    function test_DomainSeparatorAndHashWitnessVoteMatchManualEip712() public view {
        bytes32 expectedDomain = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256(bytes("OpenBetSocialMultisigResolver")),
                keccak256(bytes("1")),
                block.chainid,
                address(resolver)
            )
        );
        assertEq(resolver.DOMAIN_SEPARATOR(), expectedDomain);
        assertEq(resolver.WITNESS_VOTE_TYPEHASH(), WITNESS_VOTE_TYPEHASH);

        bytes32 structHash = keccak256(abi.encode(WITNESS_VOTE_TYPEHASH, address(core), uint256(7), uint8(2)));
        bytes32 expectedDigest = keccak256(abi.encodePacked("\x19\x01", expectedDomain, structHash));
        assertEq(resolver.hashWitnessVote(address(core), 7, 2), expectedDigest);

        bytes32 poolStructHash = keccak256(abi.encode(WITNESS_VOTE_TYPEHASH, address(pool), uint256(9), uint8(1)));
        bytes32 poolDigest = keccak256(abi.encodePacked("\x19\x01", expectedDomain, poolStructHash));
        assertEq(resolver.hashWitnessVote(address(pool), 9, 1), poolDigest);
    }

    // -------------------------------------------------------------------------
    // Normal and VOID resolution: 2-of-3 and 3-of-5
    // -------------------------------------------------------------------------

    function test_CoreResolve_2of3_AllOutcomes() public {
        bytes memory data = _config(_witnesses2of3(), 2, false, false);
        for (uint8 expected = 0; expected <= 2; ++expected) {
            uint64 nowTs = uint64(block.timestamp);
            uint256 betId = _createLockedCoreBet(data, maker, taker, nowTs + 100, nowTs + 1000, nowTs + 2000);
            vm.warp(nowTs + 1000);

            bytes memory proof = _proof2of3(address(core), betId, expected);
            core.resolve(betId, proof);

            BetTypes.Bet memory bet = core.getBet(betId);
            assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.RESOLVED));
            assertEq(uint256(bet.finalOutcome), expected);
        }
    }

    function test_CoreResolve_3of5_AllOutcomes() public {
        bytes memory data = _config(_witnesses3of5(), 3, false, false);
        for (uint8 expected = 0; expected <= 2; ++expected) {
            uint64 nowTs = uint64(block.timestamp);
            uint256 betId = _createLockedCoreBet(data, maker, taker, nowTs + 100, nowTs + 1000, nowTs + 2000);
            vm.warp(nowTs + 1000);

            bytes memory proof = _proof3of5(address(core), betId, expected);
            core.resolve(betId, proof);

            BetTypes.Bet memory bet = core.getBet(betId);
            assertEq(uint8(bet.status), uint8(BetTypes.BetStatus.RESOLVED));
            assertEq(uint256(bet.finalOutcome), expected);
        }
    }

    function test_PoolResolve_2of3_AllOutcomes() public {
        bytes memory data = _config(_witnesses2of3(), 2, false, false);
        uint8 numOutcomes = 3;
        for (uint8 expected = 0; expected <= numOutcomes; ++expected) {
            uint64 nowTs = uint64(block.timestamp);
            uint256 poolId = _createPoolWithStakes(data, numOutcomes, nowTs + 100, nowTs + 1000, nowTs + 2000);
            vm.warp(nowTs + 1000);

            bytes memory proof = _proof2of3(address(pool), poolId, expected);
            pool.resolve(poolId, proof);

            BetTypes.Pool memory resolved = pool.getPool(poolId);
            assertEq(uint8(resolved.status), uint8(BetTypes.PoolStatus.RESOLVED));
            assertEq(uint256(resolved.finalOutcome), expected);
        }
    }

    function test_PoolResolve_3of5_AllOutcomes() public {
        bytes memory data = _config(_witnesses3of5(), 3, false, false);
        uint8 numOutcomes = 3;
        for (uint8 expected = 0; expected <= numOutcomes; ++expected) {
            uint64 nowTs = uint64(block.timestamp);
            uint256 poolId = _createPoolWithStakes(data, numOutcomes, nowTs + 100, nowTs + 1000, nowTs + 2000);
            vm.warp(nowTs + 1000);

            bytes memory proof = _proof3of5(address(pool), poolId, expected);
            pool.resolve(poolId, proof);

            BetTypes.Pool memory resolved = pool.getPool(poolId);
            assertEq(uint8(resolved.status), uint8(BetTypes.PoolStatus.RESOLVED));
            assertEq(uint256(resolved.finalOutcome), expected);
        }
    }

    // -------------------------------------------------------------------------
    // validateConfig rejections
    // -------------------------------------------------------------------------

    function test_ValidateConfigRejections() public {
        address[] memory empty = new address[](0);
        vm.expectRevert(SocialMultisigResolver.InvalidWitnessList.selector);
        resolver.validateConfig(2, 2_000, 3_000, _config(empty, 1, false, false));

        address[] memory tooMany = new address[](33);
        for (uint256 i = 0; i < 33; ++i) {
            tooMany[i] = address(uint160(0x10000 + i));
        }
        vm.expectRevert(SocialMultisigResolver.InvalidWitnessList.selector);
        resolver.validateConfig(2, 2_000, 3_000, _config(tooMany, 1, false, false));

        address[] memory withZero = _witnesses2of3();
        withZero[1] = address(0);
        vm.expectRevert(SocialMultisigResolver.InvalidWitnessList.selector);
        resolver.validateConfig(2, 2_000, 3_000, _config(withZero, 1, false, false));

        address[] memory duplicates = _witnesses2of3();
        duplicates[2] = w1;
        vm.expectRevert(SocialMultisigResolver.InvalidWitnessList.selector);
        resolver.validateConfig(2, 2_000, 3_000, _config(duplicates, 1, false, false));

        vm.expectRevert(SocialMultisigResolver.InvalidThreshold.selector);
        resolver.validateConfig(2, 2_000, 3_000, _config(_witnesses2of3(), 0, false, false));

        vm.expectRevert(SocialMultisigResolver.InvalidThreshold.selector);
        resolver.validateConfig(2, 2_000, 3_000, _config(_witnesses2of3(), 4, false, false));

        // A valid configuration must not revert.
        resolver.validateConfig(2, 2_000, 3_000, _config(_witnesses3of5(), 3, false, true));
    }

    // -------------------------------------------------------------------------
    // Duplicate signer bitmap and array validation
    // -------------------------------------------------------------------------

    function test_RejectsDuplicateSigners() public {
        bytes memory data = _config(_witnesses2of3(), 2, true, false);
        uint64 nowTs = uint64(block.timestamp);
        uint256 betId = _createLockedCoreBet(data, maker, taker, nowTs + 100, nowTs + 1000, nowTs + 2000);
        bytes32 digest = resolver.hashWitnessVote(address(core), betId, 1);
        bytes memory sig1 = _sign(PK1, digest);
        bytes memory sig2 = _sign(PK2, digest);

        address[] memory dupSigners = new address[](2);
        dupSigners[0] = w1;
        dupSigners[1] = w1;
        bytes[] memory dupSigs = new bytes[](2);
        dupSigs[0] = sig1;
        dupSigs[1] = sig1;
        vm.expectRevert(abi.encodeWithSelector(SocialMultisigResolver.DuplicateSigner.selector, w1));
        core.resolve(betId, _encodeProof(1, dupSigners, dupSigs));

        address[] memory trailingDupSigners = new address[](3);
        trailingDupSigners[0] = w1;
        trailingDupSigners[1] = w2;
        trailingDupSigners[2] = w1;
        bytes[] memory trailingDupSigs = new bytes[](3);
        trailingDupSigs[0] = sig1;
        trailingDupSigs[1] = sig2;
        trailingDupSigs[2] = sig1;
        vm.expectRevert(abi.encodeWithSelector(SocialMultisigResolver.DuplicateSigner.selector, w1));
        core.resolve(betId, _encodeProof(1, trailingDupSigners, trailingDupSigs));
    }

    function test_RejectsInsufficientSignaturesInvalidSignersAndInvalidOutcome() public {
        bytes memory data = _config(_witnesses2of3(), 2, true, false);
        uint64 nowTs = uint64(block.timestamp);
        uint256 betId = _createLockedCoreBet(data, maker, taker, nowTs + 100, nowTs + 1000, nowTs + 2000);
        bytes32 digest = resolver.hashWitnessVote(address(core), betId, 1);
        bytes memory sig1 = _sign(PK1, digest);
        bytes memory sig2 = _sign(PK2, digest);

        address[] memory twoSigners = new address[](2);
        twoSigners[0] = w1;
        twoSigners[1] = w2;

        bytes[] memory oneSig = new bytes[](1);
        oneSig[0] = sig1;
        vm.expectRevert(SocialMultisigResolver.InsufficientSignatures.selector);
        core.resolve(betId, _encodeProof(1, twoSigners, oneSig));

        address[] memory oneSigner = new address[](1);
        oneSigner[0] = w1;
        bytes[] memory oneSignerSigs = new bytes[](1);
        oneSignerSigs[0] = sig1;
        vm.expectRevert(SocialMultisigResolver.InsufficientSignatures.selector);
        core.resolve(betId, _encodeProof(1, oneSigner, oneSignerSigs));

        address[] memory attackerSigners = new address[](2);
        attackerSigners[0] = w1;
        attackerSigners[1] = attacker;
        bytes[] memory attackerSigs = new bytes[](2);
        attackerSigs[0] = sig1;
        attackerSigs[1] = _sign(PK_ATTACKER, digest);
        vm.expectRevert(abi.encodeWithSelector(SocialMultisigResolver.NotAWitness.selector, attacker));
        core.resolve(betId, _encodeProof(1, attackerSigners, attackerSigs));

        // Wrong key signs in place of W1.
        bytes[] memory wrongKeySigs = new bytes[](2);
        wrongKeySigs[0] = sig2;
        wrongKeySigs[1] = sig2;
        vm.expectRevert(abi.encodeWithSelector(SocialMultisigResolver.InvalidWitnessSignature.selector, w1));
        core.resolve(betId, _encodeProof(1, twoSigners, wrongKeySigs));

        // Corrupted signature bytes.
        bytes[] memory garbageSigs = new bytes[](2);
        garbageSigs[0] = hex"deadbeef";
        garbageSigs[1] = sig2;
        vm.expectRevert(abi.encodeWithSelector(SocialMultisigResolver.InvalidWitnessSignature.selector, w1));
        core.resolve(betId, _encodeProof(1, twoSigners, garbageSigs));

        bytes[] memory validSigs = new bytes[](2);
        validSigs[0] = sig1;
        validSigs[1] = sig2;
        vm.expectRevert(SocialMultisigResolver.InvalidOutcome.selector);
        core.resolve(betId, _encodeProof(3, twoSigners, validSigs));

        // Sanity: the same bet still resolves with the valid proof.
        core.resolve(betId, _encodeProof(1, twoSigners, validSigs));
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.RESOLVED));
    }

    // -------------------------------------------------------------------------
    // allowEarlyResolve enforcement
    // -------------------------------------------------------------------------

    function test_AllowEarlyResolveFalse_CoreAndPool() public {
        bytes memory data = _config(_witnesses2of3(), 2, false, false);
        uint64 nowTs = uint64(block.timestamp);
        uint256 betId = _createLockedCoreBet(data, maker, taker, nowTs + 100, nowTs + 1000, nowTs + 2000);
        uint256 poolId = _createPoolWithStakes(data, 2, nowTs + 100, nowTs + 1000, nowTs + 2000);
        bytes memory coreProof = _proof2of3(address(core), betId, 1);
        bytes memory poolProof = _proof2of3(address(pool), poolId, 1);

        vm.warp(nowTs + 500);
        vm.expectRevert(SocialMultisigResolver.EarlyResolveNotAllowed.selector);
        core.resolve(betId, coreProof);
        vm.expectRevert(SocialMultisigResolver.EarlyResolveNotAllowed.selector);
        pool.resolve(poolId, poolProof);

        vm.warp(nowTs + 1000);
        core.resolve(betId, coreProof);
        pool.resolve(poolId, poolProof);
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.RESOLVED));
        assertEq(uint8(pool.getPool(poolId).status), uint8(BetTypes.PoolStatus.RESOLVED));
    }

    function test_AllowEarlyResolveTrue_CoreAndPool() public {
        bytes memory data = _config(_witnesses2of3(), 2, true, false);
        uint64 nowTs = uint64(block.timestamp);
        uint256 betId = _createLockedCoreBet(data, maker, taker, nowTs + 100, nowTs + 1000, nowTs + 2000);
        uint256 poolId = _createPoolWithStakes(data, 2, nowTs + 100, nowTs + 1000, nowTs + 2000);
        bytes memory coreProof = _proof2of3(address(core), betId, 1);
        bytes memory poolProof = _proof2of3(address(pool), poolId, 1);

        // Core resolves immediately after lock, well before expiry.
        core.resolve(betId, coreProof);
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.RESOLVED));

        // Pool requires betting close first, which is still before expiry.
        vm.warp(nowTs + 100);
        assertLt(block.timestamp, uint256(nowTs + 1000));
        pool.resolve(poolId, poolProof);
        assertEq(uint8(pool.getPool(poolId).status), uint8(BetTypes.PoolStatus.RESOLVED));
        assertEq(uint256(pool.getPool(poolId).finalOutcome), 1);
    }

    // -------------------------------------------------------------------------
    // forbidStakedWitness anti-DoS
    // -------------------------------------------------------------------------

    function test_ForbidStakedWitness_PoolAntiDos() public {
        bytes memory data = _config(_witnesses2of3(), 2, false, true);
        uint64 nowTs = uint64(block.timestamp);
        uint256 poolId = _createPool(data, 2, nowTs + 100, nowTs + 1000, nowTs + 2000);
        vm.prank(bettor1);
        pool.placeBet(poolId, 1, 10 ether, 0, "");
        vm.prank(w3);
        pool.placeBet(poolId, 2, 1, 0, "");
        assertTrue(pool.hasStake(poolId, w3));

        vm.warp(nowTs + 1000);

        address[] memory signers = new address[](2);
        signers[0] = w1;
        signers[1] = w3;
        uint256[] memory pks = new uint256[](2);
        pks[0] = PK1;
        pks[1] = PK3;
        bytes memory stakedProof = _proofWithPks(address(pool), poolId, 1, signers, pks);
        vm.expectRevert(abi.encodeWithSelector(SocialMultisigResolver.StakedWitnessForbidden.selector, w3));
        pool.resolve(poolId, stakedProof);

        // Honest non-staked witnesses still reach quorum without W3.
        bytes memory honestProof = _proof2of3(address(pool), poolId, 1);
        pool.resolve(poolId, honestProof);
        BetTypes.Pool memory resolved = pool.getPool(poolId);
        assertEq(uint8(resolved.status), uint8(BetTypes.PoolStatus.RESOLVED));
        assertEq(uint256(resolved.finalOutcome), 1);
    }

    function test_ForbidStakedWitness_CoreMakerAntiDos() public {
        bytes memory data = _config(_witnesses2of3(), 2, true, true);
        uint64 nowTs = uint64(block.timestamp);
        uint256 betId = _createLockedCoreBet(data, w3, taker, nowTs + 100, nowTs + 1000, nowTs + 2000);
        assertTrue(core.hasStake(betId, w3));

        address[] memory signers = new address[](2);
        signers[0] = w1;
        signers[1] = w3;
        uint256[] memory pks = new uint256[](2);
        pks[0] = PK1;
        pks[1] = PK3;
        bytes memory stakedProof = _proofWithPks(address(core), betId, 1, signers, pks);
        vm.expectRevert(abi.encodeWithSelector(SocialMultisigResolver.StakedWitnessForbidden.selector, w3));
        core.resolve(betId, stakedProof);

        core.resolve(betId, _proof2of3(address(core), betId, 1));
        assertEq(uint256(core.getBet(betId).finalOutcome), 1);
    }

    function test_ForbidStakedWitness_CoreTakerAntiDos() public {
        bytes memory data = _config(_witnesses2of3(), 2, true, true);
        uint64 nowTs = uint64(block.timestamp);
        uint256 betId = _createLockedCoreBet(data, maker, w3, nowTs + 100, nowTs + 1000, nowTs + 2000);
        assertTrue(core.hasStake(betId, w3));

        address[] memory signers = new address[](2);
        signers[0] = w1;
        signers[1] = w3;
        uint256[] memory pks = new uint256[](2);
        pks[0] = PK1;
        pks[1] = PK3;
        bytes memory stakedProof = _proofWithPks(address(core), betId, 1, signers, pks);
        vm.expectRevert(abi.encodeWithSelector(SocialMultisigResolver.StakedWitnessForbidden.selector, w3));
        core.resolve(betId, stakedProof);

        core.resolve(betId, _proof2of3(address(core), betId, 1));
        assertEq(uint256(core.getBet(betId).finalOutcome), 1);
    }

    function test_StakedWitnessAllowedWhenForbidFalse() public {
        bytes memory data = _config(_witnesses2of3(), 2, true, false);
        uint64 nowTs = uint64(block.timestamp);

        address[] memory signers = new address[](2);
        signers[0] = w1;
        signers[1] = w3;
        uint256[] memory pks = new uint256[](2);
        pks[0] = PK1;
        pks[1] = PK3;

        uint256 betId = _createLockedCoreBet(data, w3, taker, nowTs + 100, nowTs + 1000, nowTs + 2000);
        assertTrue(core.hasStake(betId, w3));
        bytes memory coreProof = _proofWithPks(address(core), betId, 1, signers, pks);
        core.resolve(betId, coreProof);
        assertEq(uint256(core.getBet(betId).finalOutcome), 1);

        uint256 poolId = _createPool(data, 2, nowTs + 100, nowTs + 1000, nowTs + 2000);
        vm.prank(bettor1);
        pool.placeBet(poolId, 1, 10 ether, 0, "");
        vm.prank(w3);
        pool.placeBet(poolId, 2, 1, 0, "");
        assertTrue(pool.hasStake(poolId, w3));
        bytes memory poolProof = _proofWithPks(address(pool), poolId, 1, signers, pks);
        vm.warp(nowTs + 1000);
        pool.resolve(poolId, poolProof);
        assertEq(uint256(pool.getPool(poolId).finalOutcome), 1);
    }

    // -------------------------------------------------------------------------
    // ERC-1271 smart contract wallet witness
    // -------------------------------------------------------------------------

    function test_ERC1271SmartContractWalletWitness() public {
        uint256 ownerPk = 0x7001;
        uint256 wrongPk = 0x7002;
        MockERC1271Wallet wallet = new MockERC1271Wallet(vm.addr(ownerPk));

        address[] memory witnesses = new address[](3);
        witnesses[0] = w1;
        witnesses[1] = w2;
        witnesses[2] = address(wallet);
        bytes memory data = _config(witnesses, 2, true, false);

        uint64 nowTs = uint64(block.timestamp);
        BetTypes.ResolveContext memory ctx = BetTypes.ResolveContext({
            core: address(core),
            marketId: 42,
            numOutcomes: 2,
            observationStart: nowTs,
            expiry: nowTs + 1000,
            resolveDeadline: nowTs + 2000
        });

        bytes32 digest = resolver.hashWitnessVote(ctx.core, ctx.marketId, 1);
        address[] memory signers = new address[](2);
        signers[0] = w1;
        signers[1] = address(wallet);

        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _sign(PK1, digest);
        sigs[1] = _sign(ownerPk, digest);
        bytes memory proof = _encodeProof(1, signers, sigs);

        uint8 outcome = resolver.verifyResolution(ctx, data, proof);
        assertEq(uint256(outcome), 1);

        bytes[] memory wrongSigs = new bytes[](2);
        wrongSigs[0] = _sign(PK1, digest);
        wrongSigs[1] = _sign(wrongPk, digest);
        bytes memory badProof = _encodeProof(1, signers, wrongSigs);
        vm.expectRevert(
            abi.encodeWithSelector(SocialMultisigResolver.InvalidWitnessSignature.selector, address(wallet))
        );
        resolver.verifyResolution(ctx, data, badProof);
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

    function _witnesses2of3() internal view returns (address[] memory witnesses) {
        witnesses = new address[](3);
        witnesses[0] = w1;
        witnesses[1] = w2;
        witnesses[2] = w3;
    }

    function _witnesses3of5() internal view returns (address[] memory witnesses) {
        witnesses = new address[](5);
        witnesses[0] = w1;
        witnesses[1] = w2;
        witnesses[2] = w3;
        witnesses[3] = w4;
        witnesses[4] = w5;
    }

    function _config(address[] memory witnesses, uint8 threshold, bool allowEarlyResolve, bool forbidStakedWitness)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(
            BetTypes.MultisigConfig({
                witnesses: witnesses,
                threshold: threshold,
                allowEarlyResolve: allowEarlyResolve,
                forbidStakedWitness: forbidStakedWitness
            })
        );
    }

    function _encodeProof(uint8 outcome, address[] memory signers, bytes[] memory signatures)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(BetTypes.MultisigProof({outcome: outcome, signers: signers, signatures: signatures}));
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _proofWithPks(
        address coreAddr,
        uint256 marketId,
        uint8 outcome,
        address[] memory signers,
        uint256[] memory pks
    ) internal view returns (bytes memory) {
        bytes32 digest = resolver.hashWitnessVote(coreAddr, marketId, outcome);
        bytes[] memory sigs = new bytes[](signers.length);
        for (uint256 i = 0; i < signers.length; ++i) {
            sigs[i] = _sign(pks[i], digest);
        }
        return _encodeProof(outcome, signers, sigs);
    }

    function _proof2of3(address coreAddr, uint256 marketId, uint8 outcome) internal view returns (bytes memory) {
        address[] memory signers = new address[](2);
        signers[0] = w1;
        signers[1] = w2;
        uint256[] memory pks = new uint256[](2);
        pks[0] = PK1;
        pks[1] = PK2;
        return _proofWithPks(coreAddr, marketId, outcome, signers, pks);
    }

    function _proof3of5(address coreAddr, uint256 marketId, uint8 outcome) internal view returns (bytes memory) {
        address[] memory signers = new address[](3);
        signers[0] = w1;
        signers[1] = w3;
        signers[2] = w5;
        uint256[] memory pks = new uint256[](3);
        pks[0] = PK1;
        pks[1] = PK3;
        pks[2] = PK5;
        return _proofWithPks(coreAddr, marketId, outcome, signers, pks);
    }

    function _createLockedCoreBet(
        bytes memory resolverData,
        address maker_,
        address taker_,
        uint64 acceptDeadline,
        uint64 expiry,
        uint64 resolveDeadline
    ) internal returns (uint256 betId) {
        vm.prank(maker_);
        betId = core.createBet(
            IOpenBetCore.CreateBetParams({
                taker: taker_,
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
        vm.prank(taker_);
        core.acceptBet(betId);
    }

    function _createPool(
        bytes memory resolverData,
        uint8 numOutcomes,
        uint64 bettingCloseTime,
        uint64 expiry,
        uint64 resolveDeadline
    ) internal returns (uint256 poolId) {
        vm.prank(maker);
        poolId = pool.createPool(
            IOpenBetPool.CreatePoolParams({
                token: address(token),
                resolver: address(resolver),
                gateSigner: address(0),
                bettingCloseTime: bettingCloseTime,
                expiry: expiry,
                resolveDeadline: resolveDeadline,
                numOutcomes: numOutcomes,
                maxStakePerUser: 0,
                termsHash: keccak256("pool-terms"),
                resolverData: resolverData
            })
        );
    }

    function _createPoolWithStakes(
        bytes memory resolverData,
        uint8 numOutcomes,
        uint64 bettingCloseTime,
        uint64 expiry,
        uint64 resolveDeadline
    ) internal returns (uint256 poolId) {
        poolId = _createPool(resolverData, numOutcomes, bettingCloseTime, expiry, resolveDeadline);
        for (uint8 outcomeId = 1; outcomeId <= numOutcomes; ++outcomeId) {
            address bettor = outcomeId % 2 == 0 ? bettor2 : bettor1;
            vm.prank(bettor);
            pool.placeBet(poolId, outcomeId, 1 ether, 0, "");
        }
    }
}
